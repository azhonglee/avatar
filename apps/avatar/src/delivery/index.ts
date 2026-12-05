import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  bindWorkflowFeishuCards,
  buildDispatchCardView as buildWorkflowDispatchCardView,
  type DispatchCardView,
} from "../../../../packages/workflow/src/adapters/feishu/index.ts";
import {
  availableActions,
  buildDeliveryLifecycleEvent,
  createDeliveryHandler,
  deliveryStatusOfLedger,
  Dispatcher,
  findLegacyBoardDispatches,
  latestDelivery,
  maskUrl,
  readDispatchDiffStat,
  readDispatchPatch,
  registerDeliveryCommands,
  registerDispatchCommands,
  registerScrubbedEnvKeys as registerWorkflowScrubbedEnvKeys,
  resolveProvider,
  WorkflowCommandError,
  WorkflowDatabase,
  WorkflowEngine,
  type AgentRunner,
  type CommandRegistryPort,
  type DeliveryPayload,
  type DispatchPayload,
  type NotificationSink,
  type WorkflowConfig,
  type WorkflowHandler,
  type WorkflowKvPort,
  type WorkflowLedgerPort,
  type WorkflowWorkKind,
} from "../../../../packages/workflow/src/index.ts";
import type { App } from "../app.ts";
import { CommandError } from "../commands.ts";
import type { Config } from "../config.ts";
import { notify, PermanentEffectError } from "../effects.ts";
import {
  acpxSessionRef,
  loadPrompt,
  parseAcpxSessionRef,
  retireAcpxSession,
  runHarness,
  supportsAcpxSession,
} from "../harness.ts";
import type { AuditEntry, Effect, Ledger, WorkItem, WorkKind } from "../ledger.ts";
import type { Store } from "../store.ts";
import { errMsg, expandHome, log, onScrubbedEnvKeysRegistered, truncate } from "../util.ts";
import { BotHandler, getDeliveryBot, setDeliveryBot } from "../chat/bot.ts";
import { bindChatCards } from "../chat/chat-card-binding.ts";
import {
  ChatSessionManager,
  getDeliveryChatSessions,
  registerChatSessionCommands,
  resolveRoleHarness,
  setDeliveryChatSessions,
} from "../chat/chat-sessions.ts";
import { runAskCli, runDeliveryCli, runDispatchOnce } from "./cli.ts";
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

// 将宿主动态登记的敏感环境变量（*_token_env）实时扇出到 packages/workflow，防止自包含 util 单例分裂
onScrubbedEnvKeysRegistered((keys) => registerWorkflowScrubbedEnvKeys(keys));

const dispatchers = new WeakMap<App, Dispatcher>();
const workflowDbs = new WeakMap<App, WorkflowDatabase>();
export function setDeliveryDispatcher(app: App, d: Dispatcher): void {
  dispatchers.set(app, d);
}
export function getDeliveryDispatcher(app: App): Dispatcher | undefined {
  return dispatchers.get(app);
}
/** 获取 Avatar 实例独占的 `workflow.db`（`<dataDir>/workflow.db`）。 */
export function getWorkflowDb(app: App): WorkflowDatabase | undefined {
  return workflowDbs.get(app);
}

/** 在当前 SQLite 事务内原子递增并返回 `delivery.rev` 单调修订号（兼容独立单测 Store 或 WorkflowDatabase）。 */
export function nextDeliveryRevInTx(store: Store | WorkflowDatabase): number {
  if (store instanceof WorkflowDatabase) return store.nextDeliveryRevInTx();
  const row = store.db.prepare("SELECT v FROM kv WHERE k = 'delivery.rev'").get() as { v: string } | undefined;
  const next = (Number(row?.v ?? 0) || 0) + 1;
  store.db.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('delivery.rev', ?)").run(String(next));
  return next;
}

export {
  availableActions,
  buildDeliveryLifecycleEvent,
  deliveryStatusOfLedger,
  findLegacyBoardDispatches,
  getDeliveryBot,
  getDeliveryChatSessions,
  getPersonalWebBridge,
  latestDelivery,
  maskUrl,
  readDispatchDiffStat,
  readDispatchPatch,
  resolveProvider,
};

function toWorkflowConfig(cfg: Config): WorkflowConfig {
  return {
    dataDir: cfg.dataDir,
    timezone: cfg.owner.timezone,
    applinkHost: cfg.applink_host,
    cliPrefix: "pa",
    bins: {
      acpx: cfg.bins.acpx,
      bytedcli: cfg.bins.bytedcli,
    },
    roles: {
      brain: cfg.roles.brain,
      worker: cfg.roles.worker,
      reviewer: cfg.roles.reviewer,
    },
    harnesses: cfg.harnesses,
    dispatch: cfg.delivery.dispatch,
    acceptance: cfg.delivery.acceptance,
    delivery: {
      default_provider: cfg.delivery.default_provider,
      draft_pr: cfg.delivery.draft_pr,
      discard_retention_days: cfg.delivery.discard_retention_days,
      providers: cfg.delivery.providers,
    },
    engine: {
      lease_sec: cfg.engine.lease_sec,
      tick_ms: cfg.engine.tick_ms,
      retry_base_ms: cfg.engine.retry_base_ms,
      retry_max_ms: cfg.engine.retry_max_ms,
    },
    cardsEnabled: cfg.cards.enabled,
  };
}

function adaptKv(store: Store): WorkflowKvPort {
  return {
    get: (k) => store.get(k),
    set: (k, v) => store.set(k, v),
    nextDeliveryRevInTx: () => nextDeliveryRevInTx(store),
  };
}

function adaptLedger(ledger: Ledger): WorkflowLedgerPort {
  return {
    tx: (fn) => ledger.tx(fn),
    get: (id) => ledger.get(id),
    latest: (kind, ref) => ledger.latest(kind, ref),
    list: (f) => ledger.list(f),
    active: (kind) => ledger.active(kind),
    enqueue: (w, effects) => ledger.enqueue(w, effects as Effect[] | undefined),
    enqueueInTx: (w, effects) => ledger.enqueueInTx(w, effects as Effect[] | undefined),
    transition: (item, patch, effects) => ledger.transition(item as WorkItem<never>, patch as never, effects as Effect[] | undefined) as never,
    transitionWith: (item, build) =>
      ledger.transitionWith(item as WorkItem<never>, () => {
        const res = build();
        return { patch: res.patch as never, effects: res.effects as Effect[] | undefined };
      }) as never,
    emit: (ref, effects, dedupe) => ledger.emit(ref, effects as Effect[], dedupe),
    requestCancel: (id) => ledger.requestCancel(id),
    isCancelled: (id) => ledger.isCancelled(id),
    notifyChanged: (id) => ledger.notifyChanged(id),
    startStep: (s) => ledger.startStep(s),
    setStepPid: (id, pid) => ledger.setStepPid(id, pid),
    setStepSession: (id, session) => ledger.setStepSession(id, session),
    endStep: (id, status, summary) => ledger.endStep(id, status, summary ?? ""),
  };
}

/** 便捷构造绑定 Avatar `workflow.db` 与 `avatar.db.usage_records` 用量统计的派单卡片视图。 */
export function buildDispatchCardView(app: App, w: WorkItem<DispatchPayload>): DispatchCardView {
  const wfDb = workflowDbs.get(app);
  return buildWorkflowDispatchCardView(
    {
      ledger: wfDb ? wfDb.ledgerPort() : adaptLedger(app.ledger),
      kv: wfDb ? wfDb.kvPort() : adaptKv(app.store),
      getHarnesses: () => Object.keys(app.cfg.harnesses),
      getDefaultHarness: () => resolveRoleHarness(app.cfg, "worker"),
      getRepos: () => Object.keys(app.cfg.delivery.dispatch.repos),
      getProviderCount: () => Object.keys(app.cfg.delivery.providers).length,
      hasCommand: (cmd) => app.commands.has(cmd),
      costOf: (ids) => app.ext.usage?.costOf(ids) ?? app.ledger.usageCostOf(ids),
    },
    w as never,
  );
}

/** 便捷构造绑定 Avatar 完整 harness 与 state.db 的 Dispatcher（供集成测试与 registerDelivery 复用）。 */
export function createAvatarDispatcher(cfg: Config, ledger: Ledger, store: Store): Dispatcher {
  return new Dispatcher(() => toWorkflowConfig(cfg), adaptLedger(ledger), adaptKv(store), adaptAgentRunner(() => cfg), {
    promptLoader: loadPrompt,
  });
}

function adaptAgentRunner(getCfg: () => Config): AgentRunner {
  return {
    listHarnesses: () => Object.keys(getCfg().harnesses),
    defaultHarness: (role) => resolveRoleHarness(getCfg(), role ?? "worker"),
    resolveRoleHarness: (role, explicit) => resolveRoleHarness(getCfg(), role, explicit),
    supportsNamedSession: (harness) => supportsAcpxSession(getCfg(), harness),
    prepareNamedSession: ({ harness, name, cwd }) => acpxSessionRef(getCfg(), harness, cwd, name),
    parseNamedSession: (raw) => parseAcpxSessionRef(raw),
    retireSession: (ref) => retireAcpxSession(getCfg(), ref),
    async run(req) {
      const cfg = getCfg();
      const r = await runHarness(cfg, {
        harness: req.harness,
        prompt: req.prompt,
        ...(req.session?.key ? { session: req.session.key } : {}),
        cwd: req.cwd ?? cfg.dataDir,
        tools: req.tools ?? "write",
        requireWrite: req.requireWrite,
        lark: req.guardMode === "none" ? "none" : req.guardMode === "strict" ? "readonly" : "agent",
        timeoutSec: req.timeoutSec ?? cfg.delivery.dispatch.timeout_sec,
        logFile: req.logFile ?? path.join(cfg.dataDir, "logs", `workflow-${Date.now()}.log`),
        signal: req.signal,
        onSpawn: req.onSpawn,
        stepId: req.stepId,
        workId: req.workId,
        workKind: req.workKind,
        workRef: req.workRef,
        workSummary: req.workSummary,
        stepName: req.stepName,
      });
      return {
        ok: r.ok,
        text: r.text,
        exitCode: r.exitCode,
        timedOut: r.timedOut,
        aborted: r.aborted,
        sessionClosed: r.sessionClosed,
      };
    },
  };
}

function adaptCommands(commands: App["commands"]): CommandRegistryPort {
  return {
    register(def) {
      commands.register({
        name: def.name,
        title: def.title,
        schema: def.schema,
        target: def.target,
        run: async (args) => {
          try {
            return await def.run(args);
          } catch (e) {
            if (e instanceof WorkflowCommandError) {
              throw new CommandError(e.code, e.message);
            }
            throw e;
          }
        },
      });
    },
  };
}

const codeSpan = (s: string) => "`" + s + "`";

/**
 * 任务交付域（右域）：
 *   - 独占 feishu-gateway 个人 Web 实时通道（PersonalWebBridge）与主人机器人私聊（BotHandler）；
 *   - 进程内装配 Headless `packages/workflow`（Dispatcher + 交付引擎 + 11 个校验命令），注入完整 `harness.ts` AgentRunner；
 *   - 独占自包含飞书派单/表单卡片（20 KB 预算 + .patch/超长报告文件私聊）与 `pa delivery ls/diff/log`。
 *
 * 严格零依赖 src/context/* 与 src/server/*；跨工作上下文的交互一律经 app.sync（src/sync.ts）。
 */
export function registerDelivery(app: App): void {
  const { cfg, ledger, engine, commands, effects, events, doctor, daemon, cli } = app;
  const getWfCfg = () => toWorkflowConfig(app.cfg);
  // 真实三库：dispatch / delivery / wf_steps / wf_outbox / wf_audit / wf_kv 独占 <dataDir>/workflow.db，
  // 复用 app.ledger.owner 以便 pa stop 强杀时精确匹配同一 daemon 实例名下的运行中步骤（§4.3 #4）。
  const wfDb = new WorkflowDatabase(cfg.dataDir, ledger.owner);
  workflowDbs.set(app, wfDb);
  const wfLedger = wfDb.ledgerPort();
  const wfKv = wfDb.kvPort();
  const wfRunner = adaptAgentRunner(() => app.cfg);
  const cardsOnFn = () => Boolean(app.ext.cards && app.cfg.cards.enabled);
  const costOfIds = (ids: string[]) => app.ext.usage?.costOf(ids) ?? app.ledger.usageCostOf(ids);
  const isWfOpen = () => wfDb.db.isOpen;

  // wf_outbox 幂等转发到 avatar.db.effect 队列（notify / file.send），保证零崩溃丢消息与统一免打扰门控
  const wfOutboxSink: NotificationSink = {
    notify: ({ id, workId, markdown, kind }) => {
      app.ledger.emit(workId, [notify(markdown, kind)], `wf:${id}`);
      app.engine.kick();
    },
    sendFile: ({ id, workId, relPath, filename, kind }) => {
      app.ledger.emit(workId, [{ op: "file.send", args: { rel_path: relPath, filename, kind } }], `wf:${id}`);
      app.engine.kick();
    },
  };

  // 将 workflow.db 事务提交后的变更事件广播到宿主总线（驱动派单卡片刷新、delivery 失败告警卡、SSE 推送与 DomainSync 生命周期）
  wfDb.onChange((ev) => {
    app.bus.emit("work.changed", {
      id: ev.id,
      kind: ev.kind as WorkKind,
      ref: ev.ref,
      state: ev.state,
      terminal: ev.terminal,
    });
  });

  // 注册跨库只读聚合与控制适配器（§4.3 #7/#8/#9/#10 + 审计分库 + 关闭）
  app.stores.register({
    name: "workflow",
    get: (id) => (isWfOpen() ? (wfDb.getWork(id) as unknown as WorkItem | undefined) : undefined),
    revive: (id) => (isWfOpen() ? wfDb.revive(id) : false),
    acknowledge: (id) => (isWfOpen() ? wfDb.acknowledge(id) : false),
    healthActive: () => (isWfOpen() ? (wfDb.active("delivery") as unknown as WorkItem[]) : []),
    healthFailed: (sinceMs, limit) =>
      isWfOpen()
        ? (wfDb
            .list({ kinds: ["delivery"], states: ["dead", "errored"], limit })
            .filter((w) => w.updated > sinceMs) as unknown as WorkItem[])
        : [],
    recent: (kinds, sinceMs) => {
      if (!isWfOpen()) return [];
      const wfKinds = kinds.filter((k) => k === "dispatch" || k === "delivery");
      return wfKinds.length ? (wfDb.recent(wfKinds, sinceMs) as unknown as WorkItem[]) : [];
    },
    auditLog: (limit, target) => (isWfOpen() ? (wfDb.auditLog(limit, target) as AuditEntry[]) : []),
    recordAudit: (row) => {
      if (!isWfOpen()) return false;
      if (!row.command.startsWith("dispatch.") && !row.command.startsWith("delivery.")) return false;
      wfDb.recordAudit(row);
      return true;
    },
    maxUpdated: () => (isWfOpen() ? wfDb.maxUpdated() : 0),
    close: () => {
      try {
        if (wfDb.db.isOpen) wfDb.close();
      } catch {
        // ignore
      }
    },
  });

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
  const dispatcher = new Dispatcher(getWfCfg, wfLedger, wfKv, wfRunner, { promptLoader: loadPrompt });
  dispatcher.guard = (it) => app.ext.usage?.checkDispatchBudget(it as WorkItem<DispatchPayload>);
  dispatcher.cardsEnabled = cardsOnFn;
  setDeliveryDispatcher(app, dispatcher);

  const bot = new BotHandler(cfg, app.lark, app.store, ledger, dispatcher, () => engine.kick());
  bot.sync = app.sync;
  bot.sessions = chatSessions;
  bot.commands = commands;
  bot.cardsEnabled = cardsOnFn;
  bot.stores = app.stores;
  bot.workflowQuery = {
    activeDispatches: () => (isWfOpen() ? (wfDb.active("dispatch") as unknown as WorkItem<DispatchPayload>[]) : []),
    recentDispatches: (limit) => (isWfOpen() ? (wfDb.list({ kinds: ["dispatch"], limit }) as unknown as WorkItem<DispatchPayload>[]) : []),
    deliveriesOf: (dispatchId) =>
      isWfOpen()
        ? (wfDb.list({ kinds: ["delivery"], ref: dispatchId, limit: 20 }) as unknown as WorkItem<{ action?: string; url?: string }>[])
        : [],
    costOf: costOfIds,
  };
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

  // 独立 workflow.db 子引擎（挂载到主 engine 统一协同 start / kick / drain / stop）
  const wfEngine = new WorkflowEngine(wfDb, {
    leaseMs: cfg.engine.lease_sec * 1000,
    tickMs: cfg.engine.tick_ms,
    retryBaseMs: cfg.engine.retry_base_ms,
    retryMaxMs: cfg.engine.retry_max_ms,
    sink: wfOutboxSink,
  });
  wfEngine.setGlobalLimit("dispatch", cfg.delivery.dispatch.max_parallel);
  wfEngine.register(dispatcher.handler() as unknown as WorkflowHandler<DispatchPayload>);
  wfEngine.register(
    createDeliveryHandler({ getConfig: getWfCfg, ledger: wfLedger, kv: wfKv, cardsEnabled: cardsOnFn }) as unknown as WorkflowHandler<DeliveryPayload>,
  );
  engine.addSubEngine({
    start: () => wfEngine.start(),
    kick: () => wfEngine.kick(),
    drain: async (kinds) => {
      if (!isWfOpen()) return false;
      const wfKinds = kinds.filter((k): k is WorkflowWorkKind => k === "dispatch" || k === "delivery");
      const beforeMax = wfDb.maxUpdated();
      if (wfKinds.length) {
        await wfEngine.drain(wfKinds);
      }
      let flushed = 0;
      if (wfKinds.length || kinds.includes("effect")) {
        const res = await wfDb.flushOutbox(wfOutboxSink, {
          retryBaseMs: cfg.engine.retry_base_ms,
          retryMaxMs: cfg.engine.retry_max_ms,
        });
        flushed = res.delivered;
      }
      return flushed > 0 || (wfKinds.length > 0 && wfDb.maxUpdated() > beforeMax);
    },
    stop: () => wfEngine.stop(),
  });

  // 绑定派单/表单飞书卡片（来自 packages/workflow/src/adapters/feishu）与统一对话 chat 卡片（独立 chat-card-binding.ts）
  const attachLegacyCardChecker = () => {
    app.ext.cards?.registerLegacyCardChecker(({ key }) =>
      Boolean(
        key?.startsWith("dispatch:") &&
          !key.startsWith("dispatch:local:") &&
          !key.startsWith("dispatch:ctx:") &&
          isWfOpen() &&
          !wfDb.latest("dispatch", key.slice("dispatch:".length)),
      ),
    );
  };
  attachLegacyCardChecker();
  app.bus.on("cards.registered", attachLegacyCardChecker);

  const wfCards = bindWorkflowFeishuCards({
    deps: {
      ledger: wfLedger,
      kv: wfKv,
      getHarnesses: () => Object.keys(app.cfg.harnesses),
      getDefaultHarness: () => resolveRoleHarness(app.cfg, "worker"),
      getRepos: () => Object.keys(app.cfg.delivery.dispatch.repos),
      getProviderCount: () => Object.keys(app.cfg.delivery.providers).length,
      hasCommand: (cmd) => app.commands.has(cmd),
      costOf: costOfIds,
    },
    getCards: () => app.ext.cards as never,
    onCardsRegistered: (cb) => {
      app.bus.on("cards.registered", cb);
    },
  });
  bot.doForm = wfCards.sendDoForm;
  bindChatCards(app);

  // 注册 11 个派单与交付命令
  const wfCmds = adaptCommands(commands);
  registerDispatchCommands(wfCmds, { getConfig: getWfCfg, ledger: wfLedger, dispatcher, cardsEnabled: cardsOnFn });
  registerDeliveryCommands(wfCmds, { getConfig: getWfCfg, ledger: wfLedger, kv: wfKv, cardsEnabled: cardsOnFn });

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
      const cardsOn = cardsOnFn();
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
    statusOf: (dispatchId) => (isWfOpen() ? buildDeliveryLifecycleEvent(wfLedger, dispatchId) : undefined),
  });

  // workflow.db 每次提交 dispatch / delivery 变更后，向 DomainSync 推送带单调 rev 的生命周期事件
  app.bus.on("work.changed", (e) => {
    if (!isWfOpen()) return;
    if (e.kind === "dispatch") {
      const ev = buildDeliveryLifecycleEvent(wfLedger, e.id);
      if (ev) app.sync.emitDeliveryLifecycle(ev);
    } else if (e.kind === "delivery") {
      const d = wfLedger.get<DeliveryPayload>(e.id);
      if (d?.payload.action === "cleanup") return;
      const ev = buildDeliveryLifecycleEvent(wfLedger, e.ref);
      if (ev) app.sync.emitDeliveryLifecycle(ev);
    }
  });

  // 启动前检查：发现升级前遗留的旧看板未终结派单时给出清晰手工处理指引
  daemon.addPreflight(() => {
    if (!isWfOpen()) return;
    const legacy = findLegacyBoardDispatches(wfLedger);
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
}
