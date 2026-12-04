import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { App } from "../app.ts";
import { CommandError } from "../commands.ts";
import { repoSpec, type Config, type RepoSpec } from "../config.ts";
import { notify, PermanentEffectError } from "../effects.ts";
import type { Handler } from "../engine.ts";
import type { Effect, Ledger, NotifyKind, WorkItem } from "../ledger.ts";
import type { DeliveryLifecycleEvent, DeliveryStatus, DispatchState, SourceRef } from "../sync.ts";
import { errMsg, expandHome, log, truncate } from "../util.ts";
import { denyReason, prBody, prTitle, retentionText, type DeliveryAction, type DeliveryPayload } from "./body.ts";
import { BotHandler, getDeliveryBot, setDeliveryBot } from "./bot.ts";
import { bindDeliveryCards } from "./cards.ts";
import {
  ChatSessionManager,
  getDeliveryChatSessions,
  registerChatSessionCommands,
  setDeliveryChatSessions,
} from "./chat-sessions.ts";
import { runAskCli, runDeliveryCli, runDispatchOnce } from "./cli.ts";
import { availableActions, registerDispatchCommands } from "./commands.ts";
import { Dispatcher, getDeliveryDispatcher, nextDeliveryRevInTx, parseRepo, setDeliveryDispatcher, type DispatchPayload } from "./dispatch.ts";
import {
  branchExists,
  commitAll,
  currentBranch,
  diffStat,
  git,
  isAncestor,
  isClean,
  parseRemote,
  pushBranch,
  remoteDefaultBranch,
  remoteUrl,
  revParse,
  tryGit,
} from "./git.ts";
import {
  evaluateLocalGatewayDenyChats,
  getPersonalWebBridge,
  inspectPersonalWebBoundary,
  inspectPersonalWebDenyChats,
  inspectPersonalWebGateway,
  legacyPersonalWebArtifacts,
  migratePersonalWebKv,
  PersonalWebBridge,
  resolveOpenGroupNames,
  setPersonalWebBridge,
} from "./personal-web.ts";
import { runPersonalWebSetup } from "./personal-web-setup.ts";
import { DeliveryError, HttpError, makeProvider, openOrReuse, type ProviderCfg } from "./providers.ts";

export { availableActions, getDeliveryBot, getDeliveryChatSessions, getDeliveryDispatcher, getPersonalWebBridge };

/**
 * 任务交付域（右域）：
 *   - 独占 feishu-gateway 个人 Web 实时通道（PersonalWebBridge）与主人机器人私聊（BotHandler）；
 *   - 独占编码派单（Dispatcher）、验收/交叉审查、交付（PR/MR、本地快进合并、放弃与延迟清理、恢复）；
 *   - 独占自包含飞书派单/表单卡片（20 KB 预算 + .patch/超长报告文件私聊）与 `pa delivery ls/diff/log`。
 *
 * 严格零依赖 src/context/* 与 src/server/*；跨工作上下文的交互一律经 app.sync（src/sync.ts）。
 */

const DAY = 86_400_000;
const MAX_ATTEMPTS = 3;

const ACTION_TEXT: Record<DeliveryPayload["action"], string> = {
  create_pr: "创建 PR",
  merge_local: "合并到本地分支",
  discard: "放弃",
  restore: "恢复",
  cleanup: "清理",
};

type Dispatch = WorkItem<DispatchPayload>;
type Item = WorkItem<DeliveryPayload>;

/** 最新一项非清理的交付工作（清理是放弃的附属动作，不改变交付状态）。 */
export function latestDelivery(ledger: Ledger, dispatchId: string): Item | undefined {
  return ledger.list<DeliveryPayload>({ kinds: ["delivery"], ref: dispatchId, limit: 50 }).find((d) => d.payload.action !== "cleanup");
}

/** 派单的交付状态（由最新非清理的 delivery 工作推导）。 */
export function deliveryStatusOfLedger(ledger: Ledger, dispatchId: string): { status: DeliveryStatus; url: string } {
  const d = latestDelivery(ledger, dispatchId);
  if (!d) return { status: "none", url: "" };
  if (!d.terminal) return { status: "pending", url: "" };
  if (d.state !== "done") return { status: "failed", url: "" };
  const url = d.payload.url ?? "";
  switch (d.payload.action) {
    case "create_pr":
      return { status: "pr_open", url };
    case "merge_local":
      return { status: "merged_local", url };
    case "discard":
      return { status: "discarded", url };
    default:
      return { status: "none", url };
  }
}

/** 构造供 DomainSync 实时推送与重启对账共用的 DeliveryLifecycleEvent（单调 rev 取派单与最新交付修订号最大值）。 */
export function buildDeliveryLifecycleEvent(ledger: Ledger, dispatchId: string): DeliveryLifecycleEvent | undefined {
  const w = ledger.get<DispatchPayload>(dispatchId);
  if (!w || w.kind !== "dispatch") return undefined;
  const d = latestDelivery(ledger, dispatchId);
  const del = deliveryStatusOfLedger(ledger, dispatchId);
  const rev = Math.max(w.payload.delivery_rev ?? 0, d?.payload.delivery_rev ?? 0) || w.seq;
  const sourceRef: SourceRef | undefined =
    w.payload.source_ref ?? (w.ref.startsWith("ctx:") ? { domain: "context", item_id: w.ref.slice(4) } : undefined);
  return {
    rev,
    dispatchId: w.id,
    ...(sourceRef ? { sourceRef } : {}),
    state: w.state as DispatchState,
    delivery: del.status,
    deliveryUrl: del.url,
    summary: (w.payload.summary ?? "").replace(/^\s*\[[\w-]+\]\s*/, "") || w.ref,
    updated: Math.max(w.updated, d?.updated ?? 0),
  };
}

function dispatchTaskUrl(cfg: Config, ref: string): string {
  if (!ref || ref.startsWith("local:") || ref.startsWith("ctx:")) return "";
  return `https://${cfg.applink_host}/client/todo/detail?guid=${encodeURIComponent(ref)}`;
}

/** 派单所在仓库（优先显式 repo_override，其次任务描述里的 `repo:`）。 */
function repoOf(cfg: Config, d: DispatchPayload): RepoSpec | undefined {
  const ref = d.repo_override?.trim() || parseRepo({ description: d.description ?? "" });
  return ref ? repoSpec(cfg, ref) : undefined;
}

/** 交付平台：仓库的 provider → delivery.default_provider → 只配置了一个时用它。 */
export function resolveProvider(cfg: Config, spec: RepoSpec): { name: string; cfg: ProviderCfg } | { error: string } {
  const all = cfg.delivery.providers;
  const names = Object.keys(all);
  const name = spec.provider || cfg.delivery.default_provider || (names.length === 1 ? names[0] : "");
  if (!name) return { error: names.length ? "没有指定交付平台：请设置 delivery.default_provider 或仓库的 provider" : "没有配置交付平台（delivery.providers）" };
  if (!all[name]) return { error: `未定义的交付平台：${name}` };
  return { name, cfg: all[name] };
}

/** 去掉文本里 URL 的账号密码（remote 地址可能内嵌令牌，git 的报错会原样带出）。 */
export function maskUrl(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^@\s/]+@/gi, "$1***@");
}

function isPermanent(e: unknown): boolean {
  return e instanceof DeliveryError || (e instanceof HttpError && e.permanent);
}

const codeSpan = (s: string) => "`" + s + "`";

/** 扫描尚未终结且使用旧版飞书看板任务 guid 作为 ref 的遗留派单（升级后提醒手动排空/取消）。 */
export function findLegacyBoardDispatches(ledger: Ledger): WorkItem<DispatchPayload>[] {
  return ledger
    .active<DispatchPayload>("dispatch")
    .filter((w) => !!w.ref && !w.ref.startsWith("local:") && !w.ref.startsWith("ctx:"));
}

export function registerDelivery(app: App): void {
  const { cfg, ledger, engine, commands, effects, events, doctor, daemon, cli } = app;
  const deps = { bytedcli: cfg.bins.bytedcli };

  // 引导/体检/CLI 始终注册（即使 delivery.enabled=false，仍允许诊断、查询历史派单或配置网关）
  app.ext.personalWebSetup = {
    run: (opts) => runPersonalWebSetup(app, opts),
    inspect: (opts) => inspectPersonalWebGateway(app, opts),
  };

  // 统一对话会话映射、重置命令与 pa ask 始终注册（即使 delivery.enabled=false，模式 1 下 pa ask [--new] 与 sessions 管理仍正常）
  const chatSessions = new ChatSessionManager(app);
  setDeliveryChatSessions(app, chatSessions);
  registerChatSessionCommands(app, chatSessions);

  cli.register("ask", (args) => runAskCli(app, args));
  cli.register("delivery", (args) => runDeliveryCli(app, args));
  cli.register("dispatch", async () => {
    const r = await runDispatchOnce(app);
    console.log(`执行派单 ${r.enqueued} 个`);
    for (const w of r.items) if (w) console.log(`- ${w.state}${w.terminal ? "" : "（未完成，常驻进程会继续）"} ${String(w.payload.summary ?? w.ref)}`);
    const pending = app.ledger.active("effect").length;
    if (pending) console.log(`⚠️ 还有 ${pending} 条飞书写入待重试，常驻进程会继续投递`);
  });

  doctor.addProvider(({ env, cmdTimeout }) => [
    {
      id: "personal_web_legacy",
      title: "旧版个人 Web 凭据残留",
      run: async () => {
        const legacy = legacyPersonalWebArtifacts(cfg, env);
        if (!legacy.files.length && !legacy.externalFiles.length && !legacy.envKeys.length) {
          return { status: "ok", detail: "未发现旧版遗留的个人 Web 会话凭据", fix: "" };
        }
        const parts = [
          ...(legacy.files.length ? [`数据目录中仍有会话凭据文件 ${legacy.files.join("、")}`] : []),
          ...(legacy.externalFiles.length ? [`环境变量指向外部凭据文件 ${legacy.externalFiles.join("、")}`] : []),
          ...(legacy.envKeys.length ? [`运行环境中仍设置了 ${legacy.envKeys.join("、")}`] : []),
        ];
        const fixes = [
          ...(legacy.files.length ? [`运行 ${codeSpan("pa delivery web-logout")} 删除数据目录内的残留文件`] : []),
          ...(legacy.externalFiles.length ? ["核实外部凭据文件是否仍被新网关使用后再决定是否手动删除"] : []),
          ...(legacy.envKeys.length ? [`从 Avatar 运行环境移除 ${legacy.envKeys.map(codeSpan).join("、")}`] : []),
        ];
        return {
          status: "warn",
          detail: `${parts.join("；")}：同一系统用户下的 worker 仍可能读到个人飞书会话`,
          fix: `${fixes.join("，")}；登录态只保留在独立网关`,
        };
      },
    },
    {
      id: "personal_web",
      title: "个人 Web 独立网关",
      run: async () => (await inspectPersonalWebGateway(app, { env, timeoutMs: Math.min(cmdTimeout, 3_000) })).personalWeb,
    },
    {
      id: "personal_web_boundary",
      title: "个人 Web 令牌隔离边界",
      run: async () => inspectPersonalWebBoundary(app, env),
    },
    {
      id: "personal_web_deny_chats",
      title: "个人 Web 排除群规则",
      run: async () => inspectPersonalWebDenyChats(app, { timeoutMs: Math.min(cmdTimeout, 3_000) }),
    },
  ]);

  // 升级兼容：将 v1 遗留的 ctx.personal_web.* / ctx.pw_gateway.* kv 键幂等迁入 pw.*（保留账号绑定与网关游标）
  migratePersonalWebKv(app.store);

  // 交付域本地 deny_chats 兜底规则：在模式 2/3 均融合解析 oc_ 别名与群名，无法解析时按 fail-closed 拒绝
  app.sync.registerFallbackConvDeny((convIds, convName, chatNameResolved) =>
    evaluateLocalGatewayDenyChats(cfg.delivery.gateway.deny_chats, convIds, convName, chatNameResolved, {
      resolveOpenId: (nativeId) => app.sync.lookupConvAlias("chat", nativeId),
      resolveOpenGroupNames: (ocId) => resolveOpenGroupNames(app.store, (id) => app.sync.lookupConvAlias("open_group_name", id), ocId),
    }),
  );

  // 构造领域核心实例（即使 delivery.enabled=false 也不注册运行时引擎/命令/订阅，保持模式 1 彻底静默）
  const dispatcher = new Dispatcher(cfg, ledger, app.store);
  dispatcher.guard = (it) => app.ext.usage?.checkDispatchBudget(it);
  dispatcher.cardsEnabled = () => Boolean(app.ext.cards && cfg.cards.enabled);
  setDeliveryDispatcher(app, dispatcher);

  const bot = new BotHandler(cfg, app.lark, app.store, ledger, dispatcher, () => engine.kick());
  bot.sync = app.sync;
  bot.sessions = chatSessions;
  bot.commands = commands;
  bot.cardsEnabled = () => Boolean(app.ext.cards && cfg.cards.enabled);
  setDeliveryBot(app, bot);

  const todayIso = () => new Intl.DateTimeFormat("en-CA", { timeZone: cfg.owner.timezone }).format(new Date());
  const pwBridge = new PersonalWebBridge(app, {
    onAgentTrigger: (t) => {
      if (
        ledger.enqueue({
          id: `chat:pw:${t.message_id}`,
          kind: "chat",
          ref: "personal_web.agent_trigger",
          payload: t as unknown as Record<string, unknown>,
        })
      ) {
        engine.kick();
      }
    },
    onNeedsLogin: (reason) => {
      const day = todayIso();
      ledger.emit(
        "delivery:pw-needs-login",
        [notify(`⚠️ 飞书个人 Web 独立网关不可用或登录已失效（${truncate(reason, 200)}）。请在网关侧运行 \`feishu-gateway login\` 或检查网关服务。`, "failure")],
        `pw-needs-login-${day}`,
      );
      engine.kick();
    },
  });
  setPersonalWebBridge(app, pwBridge);

  app.effectHooks.pwReply = async (args) => {
    await pwBridge.sendVerifiedReply(args);
  };
  app.effectHooks.pwClearReaction = async (args) => {
    await bot.clearPersonalWebAck(
      { chatId: args.chat_id, messageId: args.message_id },
      (a, s) => pwBridge.deleteReaction(a, s),
    );
  };

  const clearPwReaction = (hooks: App["effectHooks"], chatId: string, messageId: string) => {
    try {
      void hooks.pwClearReaction?.({ chat_id: chatId, message_id: messageId })?.catch(() => undefined);
    } catch {
      // best-effort 撤回确认表情
    }
  };

  effects.register(
    "pw.reply",
    async (item, { hooks }) => {
      const e = item.payload;
      if (!hooks.pwReply) throw new Error("个人 Web 回复未注册");
      const textHash = createHash("sha256").update(e.args.text.replace(/\r\n/g, "\n").trim()).digest("hex");
      const key = e.args.draft_id ? `draft:${e.args.draft_id}:${textHash}` : item.id;
      const cid = createHash("sha256").update(`avatar-pw\0${key}`).digest("hex").slice(0, 32);
      try {
        await hooks.pwReply({
          chat_id: e.args.chat_id,
          message_id: e.args.message_id,
          root_id: e.args.root_id,
          text: e.args.text,
          cid,
        });
      } catch (err) {
        if (err instanceof PermanentEffectError) {
          clearPwReaction(hooks, e.args.chat_id, e.args.message_id);
        }
        throw err;
      }
      clearPwReaction(hooks, e.args.chat_id, e.args.message_id);
    },
    (item, _err, { hooks }) => {
      clearPwReaction(hooks, item.payload.args.chat_id, item.payload.args.message_id);
    },
  );

  events.setLabel("im.message.receive_v1", "私聊机器人的消息");
  events.setLabel("personal_web.agent_trigger", "个人会话 @自己 触发");

  if (!cfg.delivery.enabled) {
    return;
  }

  daemon.setFeature("delivery", () => true);

  // 引擎注册派单处理器与并发上限
  engine.setGlobalLimit("dispatch", cfg.delivery.dispatch.max_parallel);
  engine.register(dispatcher.handler());

  // 绑定自包含飞书派单/表单卡片（含 20 KB 预算门控与后期 cards.registered 重挂）
  bindDeliveryCards(app, bot);

  // 注册派单命令（dispatch.{create,cancel,retry,rework,switch_harness,send_patch}）
  registerDispatchCommands(app, dispatcher);

  // 注册唯一右 → 左 DomainSync 提供者（能力查询、强幂等 ctx:<item_id> 委托、重启对账查询）
  app.sync.registerDeliveryProvider({
    capabilities: () => ({
      enabled: true,
      harnesses: Object.keys(cfg.harnesses),
      defaultHarness: cfg.roles.worker || cfg.delivery.dispatch.default_harness || cfg.roles.brain,
      repos: Object.entries(cfg.delivery.dispatch.repos).map(([alias, v]) =>
        typeof v === "string"
          ? { alias, hasVerify: false }
          : { alias, hasVerify: Boolean(v.verify?.trim()), ...(v.provider ? { provider: v.provider } : {}) },
      ),
    }),
    delegateItem: async (req) => {
      const summary = req.summary.trim();
      if (!summary) return { ok: false, code: "invalid", message: "请填写任务描述" };
      if (!req.source_ref?.item_id?.trim()) return { ok: false, code: "invalid", message: "缺少工作上下文事项 ID" };
      if (req.harness && !cfg.harnesses[req.harness]) {
        return { ok: false, code: "invalid", message: `未定义的执行者：${req.harness}` };
      }
      if (req.repo && !cfg.delivery.dispatch.repos[req.repo] && !fs.existsSync(path.resolve(expandHome(req.repo)))) {
        return { ok: false, code: "invalid", message: `未配置的仓库别名，且路径不存在：${req.repo}` };
      }
      const ref = `ctx:${req.source_ref.item_id.trim()}`;
      const res = dispatcher.createIdempotent({
        summary,
        description: req.description,
        harness: req.harness,
        repo: req.repo,
        ref,
        source_ref: { ...req.source_ref, item_id: req.source_ref.item_id.trim() },
      });
      engine.kick();
      const cardsOn = Boolean(app.ext.cards && cfg.cards.enabled);
      return {
        ok: true,
        dispatchId: res.id,
        reused: res.reused,
        message: res.reused
          ? "该事项已有进行中的派单，已直接复用"
          : cardsOn
            ? "已创建派单，进度与验收将通过飞书卡片更新"
            : "已创建派单，进度与验收将通过飞书私信通知",
      };
    },
    statusOf: (dispatchId) => buildDeliveryLifecycleEvent(ledger, dispatchId),
  });

  // 账本每次提交 dispatch / delivery 变更后，向 DomainSync 推送带单调 rev 的生命周期事件
  app.bus.on("work.changed", (e) => {
    if (e.kind === "dispatch") {
      const ev = buildDeliveryLifecycleEvent(ledger, e.id);
      if (ev) app.sync.emitDeliveryLifecycle(ev);
    } else if (e.kind === "delivery") {
      const d = ledger.get<DeliveryPayload>(e.id);
      if (d?.payload.action === "cleanup") return;
      const ev = buildDeliveryLifecycleEvent(ledger, e.ref);
      if (ev) app.sync.emitDeliveryLifecycle(ev);
    }
  });

  // 启动前检查：发现升级前遗留的旧看板未终结派单时给出清晰手工处理指引
  daemon.addPreflight(() => {
    const legacy = findLegacyBoardDispatches(ledger);
    if (!legacy.length) return;
    log("warn", "检测到升级前遗留的旧版看板在途派单（ref 非 local:/ctx:），建议查看进度或手动取消", {
      count: legacy.length,
      ids: legacy.map((w) => w.id),
      hint: legacy.map((w) => `pa command dispatch.cancel '{"id":"${w.id}"}'`).join(" ; "),
    });
  });

  daemon.addInit(async () => {
    const notes: string[] = [];
    if (cfg.delivery.gateway.enabled) {
      const icon: Record<string, string> = { ok: "✅", warn: "⚠️ ", fail: "❌", skip: "⏭️ " };
      try {
        const pw = await inspectPersonalWebGateway(app, { timeoutMs: 3_000 });
        notes.push(`个人 Web 网关：${icon[pw.personalWeb.status]} ${pw.personalWeb.detail}`);
        if ((pw.personalWeb.status === "warn" || pw.personalWeb.status === "fail") && pw.personalWeb.fix) {
          notes.push(`  指引：${pw.personalWeb.fix}`);
        }
        if (pw.boundary.status === "warn" || pw.boundary.status === "fail") {
          notes.push(`个人 Web 边界提醒：${icon[pw.boundary.status]} ${pw.boundary.detail}`);
          if (pw.boundary.fix) notes.push(`  指引：${pw.boundary.fix}`);
        }
      } catch (e) {
        notes.push(`个人 Web 网关：⚠️  只读检测异常（${errMsg(e)}），可稍后运行 bin/pa doctor 核查`);
      }
    } else {
      notes.push("个人 Web 网关：未启用（可选：部署独立网关后运行 bin/pa delivery web-setup 接入）");
    }
    return notes;
  });

  daemon.addService(() => {
    const legacy = legacyPersonalWebArtifacts(cfg);
    if (legacy.files.length || legacy.externalFiles.length || legacy.envKeys.length) {
      log("warn", `发现旧版遗留的个人 Web 会话凭据，同一系统用户下的 worker 仍可能读到；请清理残留文件并移除 ${legacy.envKeys.join(" / ") || "旧凭据变量"}`, {
        files: legacy.files,
        external_files: legacy.externalFiles,
        env: legacy.envKeys,
      });
    }
    return pwBridge.start();
  });

  daemon.addShutdown(async () => {
    await Promise.allSettled([bot.drainPendingAcks(3_000), chatSessions.retireAllAcpx()]);
  });

  // 注册机器人私聊与个人 Web 触发事件/对话处理器（模式 1 关闭 delivery 时不订阅 im.message.receive_v1）
  const enqueueBotChat = async (ev: Record<string, unknown>, ctx: { attempt: number }, item: WorkItem<Record<string, unknown>>) => {
    const chatPayload = ctx.attempt > 1 ? { ...ev, interrupted: true } : ev;
    const msgId = String(ev.message_id ?? "").trim() || item.id;
    if (ledger.enqueue({ id: `chat:bot:${msgId}`, kind: "chat", ref: "im.message.receive_v1", payload: chatPayload })) engine.kick();
  };
  if (cfg.events.bot_messages) {
    events.subscribe({ key: "im.message.receive_v1", as: "bot" }, enqueueBotChat);
  } else {
    events.onEvent("im.message.receive_v1", enqueueBotChat);
  }
  events.onEvent("personal_web.agent_trigger", async (ev, ctx, item) => {
    const chatPayload = ctx.attempt > 1 ? { ...ev, interrupted: true } : ev;
    const msgId = String(ev.message_id ?? "").trim() || item.id;
    if (ledger.enqueue({ id: `chat:pw:${msgId}`, kind: "chat", ref: "personal_web.agent_trigger", payload: chatPayload })) engine.kick();
  });

  events.registerChat("im.message.receive_v1", {
    run: async (item, ctx) => {
      await bot.onMessage(item.payload, ctx, item.id);
    },
    onExhausted: (item) => {
      void bot.clearBotAck(String(item.payload.message_id ?? ""));
    },
  });
  events.registerChat("personal_web.agent_trigger", {
    run: async (item, ctx) =>
      bot.onPersonalWebTrigger(item.payload, ctx, {
        workId: item.id,
        isChatDenied: (cid, name) => pwBridge.isChatDeniedWithKnownName(cid, name ?? ""),
        loadRecentContext: (opts, signal) => pwBridge.readRecentContext(opts, signal),
        react: (args, signal) => pwBridge.sendReaction(args, signal),
        clearReact: (args, signal) => pwBridge.deleteReaction(args, signal),
      }),
    onExhausted: (item) => {
      void bot.clearPersonalWebAck(
        {
          chatId: String(item.payload.chat_id ?? ""),
          messageId: String(item.payload.message_id ?? ""),
          convName: String(item.payload.conv_name ?? ""),
        },
        (a, s) => pwBridge.deleteReaction(a, s),
      );
    },
  });

  // ───────────────────────── 交付命令：校验并入队 ─────────────────────────

  /** 派单存在、已结束、是该任务最新的一次、有分支，且当前交付状态允许这个动作。 */
  function checkTarget(id: string, action: DeliveryAction): { w: Dispatch; status: DeliveryStatus } {
    const w = ledger.get<DispatchPayload>(id);
    if (!w || w.kind !== "dispatch") throw new CommandError("not_found", `没有这项派单：${id}`);
    if (!w.terminal) throw new CommandError("conflict", "派单还在进行中，结束后才能交付");
    const latest = ledger.latest("dispatch", w.ref);
    if (latest && latest.id !== w.id) throw new CommandError("conflict", "这张卡片已经有更新的派单，请操作最新的一次");
    if (!w.payload.branch) throw new CommandError("conflict", "这次派单没有在 git worktree 中执行（任务描述里没有 repo:），没有可交付的分支");
    const { status } = deliveryStatusOfLedger(ledger, id);
    const why = denyReason(action, w.state, status);
    if (why) throw new CommandError("conflict", why);
    if (action !== "discard" && !fs.existsSync(w.payload.cwd)) throw new CommandError("conflict", `worktree 已不存在：${w.payload.cwd}`);
    if (!repoOf(cfg, w.payload)) throw new CommandError("conflict", "找不到派单所在的仓库（任务描述里的 repo:）");
    return { w, status };
  }

  function enqueue(w: Dispatch, action: DeliveryAction, extra: Partial<DeliveryPayload> = {}): string {
    const id = `delivery:${w.id}:${action}:${Date.now()}`;
    const added = ledger.tx(() => {
      const rev = nextDeliveryRevInTx(app.store);
      const payload: DeliveryPayload = { action, dispatch_id: w.id, guid: w.ref || w.payload.guid || "", ...extra, delivery_rev: rev };
      return ledger.enqueueInTx({ id, kind: "delivery", ref: w.id, state: "pending", payload });
    });
    if (!added) throw new CommandError("conflict", "操作太频繁，请稍后再试");
    ledger.notifyChanged(id);
    return id;
  }

  const Id = z.string().min(1);

  commands.register({
    name: "delivery.create_pr",
    title: "推送分支并创建 PR / MR",
    schema: z.object({ id: Id, title: z.string().trim().max(250).optional(), draft: z.boolean().optional() }),
    target: (a) => a.id,
    run: async (a) => {
      const { w } = checkTarget(a.id, "create_pr");
      const p = resolveProvider(cfg, repoOf(cfg, w.payload)!);
      if ("error" in p) throw new CommandError("conflict", p.error);
      enqueue(w, "create_pr", { title: a.title || undefined, draft: a.draft ?? cfg.delivery.draft_pr, provider: p.name });
      const cardsOn = Boolean(app.ext.cards && cfg.cards.enabled);
      return {
        ok: true,
        message: `正在推送分支并创建${(a.draft ?? cfg.delivery.draft_pr) ? "草稿 " : " "}${prLabel(p.cfg.type)}，完成后会${cardsOn ? "更新派单卡片" : "通过飞书私信通知"}`,
        target: w.id,
      };
    },
  });

  commands.register({
    name: "delivery.merge_local",
    title: "快进合并到本地分支",
    schema: z.object({ id: Id, target_branch: z.string().trim().min(1).max(200).optional() }),
    target: (a) => a.id,
    run: async (a) => {
      const { w } = checkTarget(a.id, "merge_local");
      if (a.target_branch && (await tryGit(w.payload.cwd, ["check-ref-format", "--branch", a.target_branch])).code !== 0)
        throw new CommandError("invalid", `分支名不合法：${a.target_branch}`);
      enqueue(w, "merge_local", { target_branch: a.target_branch });
      return { ok: true, message: `正在快进合并到本地分支${a.target_branch ? ` ${a.target_branch}` : ""}`, target: w.id };
    },
  });

  commands.register({
    name: "delivery.discard",
    title: "放弃（保留一段时间后清理）",
    schema: z.object({ id: Id }),
    target: (a) => a.id,
    run: async (a) => {
      const { w } = checkTarget(a.id, "discard");
      enqueue(w, "discard");
      const days = cfg.delivery.discard_retention_days;
      return { ok: true, message: days ? `已放弃，worktree 与分支保留 ${days} 天，期间可以恢复` : "已放弃，worktree 与分支将立即清理", target: w.id };
    },
  });

  commands.register({
    name: "delivery.restore",
    title: "恢复已放弃的派单",
    schema: z.object({ id: Id }),
    target: (a) => a.id,
    run: async (a) => {
      const { w } = checkTarget(a.id, "restore");
      const cleanup = pendingCleanup(w.id);
      if (!cleanup) throw new CommandError("conflict", "已超过保留期，worktree 和分支已经清理，无法恢复");
      ledger.requestCancel(cleanup.id);
      enqueue(w, "restore", { cleanup_id: cleanup.id });
      return { ok: true, message: "已恢复，可以重新创建 PR 或合并", target: w.id };
    },
  });

  /** 还没执行的清理（放弃后保留期内）。 */
  function pendingCleanup(dispatchId: string): Item | undefined {
    const discard = latestDelivery(ledger, dispatchId);
    if (discard?.payload.action !== "discard" || discard.state !== "done") return undefined;
    const c = discard.payload.cleanup_id ? ledger.get<DeliveryPayload>(discard.payload.cleanup_id) : undefined;
    return c && !c.terminal ? c : undefined;
  }

  // ───────────────────────── 交付执行 ─────────────────────────

  function loadDispatch(id: string): Dispatch {
    const w = ledger.get<DispatchPayload>(id);
    if (!w || w.kind !== "dispatch") throw new DeliveryError(`派单不存在：${id}`);
    return w;
  }

  function needWorktree(d: DispatchPayload): RepoSpec {
    if (!d.branch || !d.cwd || !fs.existsSync(d.cwd)) throw new DeliveryError(`worktree 不存在：${d.cwd || "（无）"}`);
    const spec = repoOf(cfg, d);
    if (!spec) throw new DeliveryError("找不到派单所在的仓库（任务描述里的 repo:）");
    return spec;
  }

  const say = (_guid: string, text: string, kind: NotifyKind = "result"): Effect[] =>
    app.ext.cards && cfg.cards.enabled ? [] : [notify(text, kind)];

  function finish(item: Item, payload: DeliveryPayload, fx: Effect[], state = "done"): void {
    ledger.transitionWith(item, () => ({
      patch: {
        state,
        terminal: true,
        outcome: state,
        payload: payload.action === "cleanup" ? payload : { ...payload, delivery_rev: nextDeliveryRevInTx(app.store) },
      },
      effects: fx,
    }));
    log("info", "交付完成", { work: item.id, action: payload.action, state });
  }

  async function createPr(item: Item): Promise<void> {
    const p = item.payload;
    const w = loadDispatch(p.dispatch_id);
    const d = w.payload;
    const spec = needWorktree(d);
    const prov = resolveProvider(cfg, spec);
    if ("error" in prov) throw new DeliveryError(prov.error);
    const raw = await remoteUrl(d.cwd, prov.cfg.remote).catch((e) => {
      throw new DeliveryError(errMsg(e));
    });
    const remote = parseRemote(raw);
    if (!remote) throw new DeliveryError(`无法从 remote ${prov.cfg.remote} 的地址识别仓库：${maskUrl(raw)}`);
    const provider = makeProvider(prov.cfg, remote, deps);

    await commitAll(d.cwd, "pa: 交付前提交未提交的改动");
    const target = spec.target_branch || (await remoteDefaultBranch(d.cwd, prov.cfg.remote)) || (await currentBranch(spec.path)) || "main";
    if (target === d.branch) throw new DeliveryError(`目标分支与源分支相同（${target}）`);
    const pushed = await pushBranch(d.cwd, prov.cfg.remote, d.branch);
    if (!pushed.ok) {
      const msg = `推送 ${d.branch} 到 ${prov.cfg.remote} 失败：${maskUrl(pushed.message)}`;
      throw pushed.rejected ? new DeliveryError(`${msg}\n远端分支有本地没有的提交，请检查后重试。`) : new Error(msg);
    }
    const body = prBody(d, { taskUrl: dispatchTaskUrl(cfg, w.ref), dispatchId: w.id, diffStat: await diffStat(d.cwd, d.base) });
    const pr = await openOrReuse(provider, { source: d.branch, target, title: prTitle(d.summary, p.title), body, draft: !!p.draft });
    const label = prLabel(prov.cfg.type);
    const message = `已${pr.reused ? "复用已有的" : "创建"} ${label}${p.draft && !pr.reused ? "（草稿）" : ""}：${pr.url}`;
    finish(item, { ...p, provider: prov.name, url: pr.url, number: pr.number, reused: pr.reused, target_branch: target, message }, say(p.guid, `🔗 ${message}\n分支：${d.branch} → ${target}`));
  }

  async function mergeLocal(item: Item): Promise<void> {
    const p = item.payload;
    const d = loadDispatch(p.dispatch_id).payload;
    const spec = needWorktree(d);
    const repo = spec.path;
    const target = p.target_branch || spec.target_branch || (await currentBranch(repo));
    if (!target) throw new DeliveryError(`主仓库 ${repo} 处于游离 HEAD，请指定目标分支`);
    if (target === d.branch) throw new DeliveryError(`目标分支与源分支相同（${target}）`);
    if (!(await branchExists(repo, target))) throw new DeliveryError(`主仓库 ${repo} 没有本地分支 ${target}`);
    await commitAll(d.cwd, "pa: 交付前提交未提交的改动");
    const from = await revParse(repo, `refs/heads/${target}`);
    const to = await revParse(repo, `refs/heads/${d.branch}`);
    const range = `${from.slice(0, 7)}..${to.slice(0, 7)}`;
    if (from !== to) {
      if (!(await isAncestor(repo, from, to)))
        throw new DeliveryError(
          `无法快进：${target} 上有 ${d.branch} 没有的新提交。可以改用“创建 PR”，或在 worktree（${d.cwd}）里 rebase 到 ${target} 后再合并。`,
        );
      try {
        if ((await currentBranch(repo)) === target) {
          if (!(await isClean(repo))) throw new DeliveryError(`主仓库 ${repo} 当前检出了 ${target} 且有未提交的改动，为避免覆盖没有合并。请先提交或暂存后重试。`);
          await git(repo, ["merge", "--ff-only", "-q", `refs/heads/${d.branch}`]);
        } else {
          await git(repo, ["fetch", "-q", ".", `refs/heads/${d.branch}:refs/heads/${target}`]);
        }
      } catch (e) {
        if (e instanceof DeliveryError) throw e;
        throw new DeliveryError(`合并到 ${target} 失败：${errMsg(e)}`);
      }
    }
    const message = from === to ? `本地分支 ${target} 已包含这些改动` : `已快进合并到本地分支 ${target}（${range}）`;
    finish(item, { ...p, target_branch: target, from, to, message }, say(p.guid, `✅ ${message}\n仓库：${repo}`));
  }

  async function discard(item: Item): Promise<void> {
    const p = item.payload;
    const d = loadDispatch(p.dispatch_id).payload;
    const cleanupAt = item.created + cfg.delivery.discard_retention_days * DAY;
    const cleanupId = `delivery:${p.dispatch_id}:cleanup:${item.created}`;
    ledger.enqueue({
      id: cleanupId,
      kind: "delivery",
      ref: p.dispatch_id,
      state: "pending",
      next_at: cleanupAt,
      payload: { action: "cleanup", dispatch_id: p.dispatch_id, guid: p.guid, discard_id: item.id } satisfies DeliveryPayload,
    });
    const pr = ledger
      .list<DeliveryPayload>({ kinds: ["delivery"], ref: p.dispatch_id, limit: 50 })
      .find((x) => x.payload.action === "create_pr" && x.state === "done" && x.payload.url);
    const keep = cfg.delivery.discard_retention_days
      ? `worktree（${d.cwd}）和分支 ${d.branch} 保留到 ${retentionText(cleanupAt, cfg.owner.timezone)}，期间可以“恢复”。`
      : `worktree 和分支 ${d.branch} 将立即清理。`;
    const prNote = pr ? `\n已创建的 PR/MR 不会自动关闭，请到平台上处理：${pr.payload.url}` : "";
    const message = `已放弃这次派单的结果。${keep}${prNote}`;
    finish(item, { ...p, cleanup_id: cleanupId, cleanup_at: cleanupAt, message }, say(p.guid, `🗑️ ${message}`));
  }

  async function restore(item: Item): Promise<void> {
    const p = item.payload;
    const d = loadDispatch(p.dispatch_id).payload;
    const c = p.cleanup_id ? ledger.get<DeliveryPayload>(p.cleanup_id) : undefined;
    if (c?.state === "done") throw new DeliveryError("已超过保留期，worktree 和分支已经清理，无法恢复");
    if (c && !c.terminal) ledger.requestCancel(c.id);
    const message = `已恢复：worktree（${d.cwd}）和分支 ${d.branch} 继续保留，可以重新创建 PR 或合并。`;
    finish(item, { ...p, message }, say(p.guid, `↩️ ${message}`));
  }

  async function cleanup(item: Item): Promise<void> {
    const p = item.payload;
    const skip = (why: string) => finish(item, { ...p, message: why }, [], "cancelled");
    if (ledger.isCancelled(item.id)) return skip("已恢复，取消清理");
    const latest = latestDelivery(ledger, p.dispatch_id);
    if (!latest || latest.id !== p.discard_id || latest.state !== "done") return skip("放弃已被撤销，不清理");
    const w = ledger.get<DispatchPayload>(p.dispatch_id);
    if (!w) return skip("派单记录已不存在");
    const newest = ledger.latest("dispatch", w.ref);
    if (newest && newest.id !== w.id) return skip("这张卡片已重新派单，worktree 继续使用，不清理");
    const d = w.payload;
    const spec = repoOf(cfg, d);
    const removed: string[] = [];
    if (spec && fs.existsSync(spec.path)) {
      if (d.cwd && fs.existsSync(d.cwd)) {
        await git(spec.path, ["worktree", "remove", "--force", d.cwd]);
        removed.push(`worktree ${d.cwd}`);
      }
      await tryGit(spec.path, ["worktree", "prune"]);
      if (d.branch.startsWith("pa/") && (await branchExists(spec.path, d.branch))) {
        await git(spec.path, ["branch", "-D", d.branch]);
        removed.push(`本地分支 ${d.branch}`);
      }
    }
    if (w.ref) app.store.set(`worktree.${w.ref}.base`, "");
    const message = removed.length ? `已清理放弃的派单：删除${removed.join("、")}` : "放弃的派单没有需要清理的 worktree 或分支";
    finish(item, { ...p, message }, removed.length ? say(p.guid, `🧹 ${message}`) : []);
  }

  const handler: Handler<DeliveryPayload> = {
    kind: "delivery",
    concurrency: 1,
    maxAttempts: MAX_ATTEMPTS,
    async run(item) {
      const p = item.payload;
      try {
        switch (p.action) {
          case "create_pr":
            return await createPr(item);
          case "merge_local":
            return await mergeLocal(item);
          case "discard":
            return await discard(item);
          case "restore":
            return await restore(item);
          case "cleanup":
            return await cleanup(item);
          default:
            throw new DeliveryError(`未知的交付动作：${String((p as { action?: unknown }).action)}`);
        }
      } catch (e) {
        if (!isPermanent(e)) throw e;
        const msg = maskUrl(errMsg(e));
        ledger.transitionWith(item, () => ({
          patch: {
            state: "errored",
            terminal: true,
            outcome: "errored",
            error: msg,
            payload: p.action === "cleanup" ? { ...p, message: msg } : { ...p, message: msg, delivery_rev: nextDeliveryRevInTx(app.store) },
          },
          effects: say(p.guid, `❌ ${ACTION_TEXT[p.action] ?? "交付"}失败：${msg}`, "failure"),
        }));
        log("warn", "交付失败", { work: item.id, action: p.action, err: msg });
      }
    },
    onExhausted: (item, err) => ({
      patch: {
        state: "errored",
        outcome: "errored",
        payload:
          item.payload.action === "cleanup"
            ? { ...item.payload, message: maskUrl(err) }
            : { ...item.payload, message: maskUrl(err), delivery_rev: nextDeliveryRevInTx(app.store) },
      },
      effects: say(item.payload.guid, `❌ ${ACTION_TEXT[item.payload.action] ?? "交付"}失败（已尝试 ${MAX_ATTEMPTS} 次）：${maskUrl(err)}`, "failure"),
    }),
  };
  engine.register(handler);
}

function prLabel(type: ProviderCfg["type"]): string {
  return type === "github" ? "PR" : "MR";
}
