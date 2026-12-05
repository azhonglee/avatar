import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import type { App } from "../app.ts";
import type { WorkItem } from "../ledger.ts";
import { errMsg, truncate } from "../util.ts";
import type { DispatchPayload } from "../../../../packages/workflow/src/index.ts";
import { getDeliveryChatSessions, parseResetPrefix, parseRoleCommand, type ChatRole } from "../chat/chat-sessions.ts";
import { getWorkflowDb, readDispatchDiffStat, readDispatchPatch } from "./index.ts";
import {
  CURSOR_KV_KEY,
  createGatewayClientForConfig,
  formatTokenSourceLabel,
  legacyPersonalWebArtifacts,
  resolveGatewayClientConfig,
  unbindPersonalWebAccount,
  verifyGatewayOwnerForWorkspace,
} from "./personal-web.ts";
import { runPersonalWebSetup, type SetupTokenOrigin } from "./personal-web-setup.ts";

export type DeliveryListFilter = "all" | "active" | "attention" | "review" | "done";

const ATTENTION_STATES = new Set(["needs_human", "errored"]);
const REVIEW_STATES = new Set(["accepted", "unverified"]);

const STATE_ICON: Record<string, string> = {
  queued: "⏳",
  executing: "🔄",
  verifying: "🔍",
  accepted: "✅",
  unverified: "⚪",
  needs_human: "⚠️",
  errored: "❌",
  cancelled: "⏹️",
};

function deliveryTag(app: App, dispatchId: string): string {
  const wfDb = getWorkflowDb(app);
  const rows = wfDb
    ? (wfDb.list({ kinds: ["delivery"], ref: dispatchId, limit: 20 }) as unknown as WorkItem<{ action?: string; url?: string }>[])
    : app.ledger.list<{ action?: string; url?: string }>({ kinds: ["delivery"], ref: dispatchId, limit: 20 });
  const d = rows.find((x) => x.payload.action !== "cleanup");
  if (!d) return "none";
  if (!d.terminal) return "pending";
  if (d.state !== "done") return "failed";
  if (d.payload.action === "create_pr") return d.payload.url ? `pr_open(${d.payload.url})` : "pr_open";
  if (d.payload.action === "merge_local") return "merged_local";
  if (d.payload.action === "discard") return "discarded";
  return "none";
}

function resolveDispatchWork(app: App, idOrRef: string): WorkItem<DispatchPayload> {
  const wfDb = getWorkflowDb(app);
  const exact = (wfDb ? wfDb.getWork<DispatchPayload>(idOrRef) : app.ledger.get<DispatchPayload>(idOrRef)) as
    | WorkItem<DispatchPayload>
    | undefined;
  if (exact && exact.kind === "dispatch") return exact;
  const byRef = (wfDb ? wfDb.latest<DispatchPayload>("dispatch", idOrRef) : app.ledger.latest<DispatchPayload>("dispatch", idOrRef)) as
    | WorkItem<DispatchPayload>
    | undefined;
  if (byRef) return byRef;
  throw new Error(`找不到派单：${idOrRef}（运行 pa delivery ls 查看可用派单 ID）`);
}

/** 命令行单次派单：把当前排队中的派单跑完并返回结果。 */
export async function runDispatchOnce(app: App): Promise<{ enqueued: number; items: (WorkItem<DispatchPayload> | undefined)[] }> {
  if (!app.cfg.delivery.enabled) {
    throw new Error("任务交付域未启用（config.yaml 中 delivery.enabled = false）");
  }
  const wfDb = getWorkflowDb(app);
  const before = new Set((wfDb ? wfDb.active("dispatch") : app.ledger.active("dispatch")).map((w) => w.id));
  await app.engine.drain(["dispatch", "effect"]);
  return {
    enqueued: before.size,
    items: [...before].map((id) => (wfDb ? wfDb.getWork<DispatchPayload>(id) : app.ledger.get<DispatchPayload>(id)) as WorkItem<DispatchPayload> | undefined),
  };
}

/** 终端 `pa ask [--new] <文字>`：由任务交付域注册（不依赖 delivery.enabled），复用 cli:local 对话会话。 */
export async function runAskCli(app: App, args: string[]): Promise<void> {
  let resetFlag = false;
  const textParts: string[] = [];
  for (const a of args) {
    if (!textParts.length && (a === "--help" || a === "-h")) {
      console.log("用法：pa ask [--new] <问题>\n\n与 superagent 对话（复用 cli:local 会话）；加 --new 或以 /new 开头可开启新会话。支持 /debug、/review 角色前缀。");
      return;
    }
    if (!textParts.length && a === "--new") {
      resetFlag = true;
      continue;
    }
    textParts.push(a);
  }
  const raw = textParts.join(" ").trim();
  const parsedReset = parseResetPrefix(raw);
  const wantReset = resetFlag || parsedReset.reset;
  const content = parsedReset.rest;

  if (wantReset) {
    const r = await app.commands.exec("chat.reset_session", { key: "cli:local" }, { source: "cli", actor: "owner" });
    if (!content) {
      console.log(`${r.ok ? "✅" : "❌"} ${r.message}`);
      return;
    }
  }
  if (!content) {
    console.log("用法：pa ask [--new] <问题>");
    return;
  }
  const sessions = getDeliveryChatSessions(app);
  if (!sessions) throw new Error("对话会话管理器尚未初始化");

  const roleCmd = parseRoleCommand(content, Object.keys(app.cfg.harnesses));
  let explicitRole: ChatRole | undefined;
  let harnessOverride: string | undefined;
  let taskBody = content;
  if (roleCmd && (roleCmd.cmd === "debug" || roleCmd.cmd === "review")) {
    explicitRole = roleCmd.cmd === "debug" ? "debug" : "reviewer";
    harnessOverride = roleCmd.harness;
    const baseBody = roleCmd.body || roleCmd.rest || content;
    taskBody = roleCmd.repo ? `${baseBody}\n\n关联仓库：${roleCmd.repo}` : baseBody;
  }

  const out = await sessions.run({
    key: "cli:local",
    entry: "cli",
    chatId: "local",
    threadRoot: "",
    explicitRole,
    harnessOverride,
    resetBeforeRun: wantReset,
    jobName: "ask",
    access: { channel: "cli", actorId: "owner" },
    queryText: taskBody,
    buildTask: () => ({ task: taskBody }),
  });
  console.log(out.result.text);
}

/** 格式化 `pa delivery ls` 输出（纯函数 + 账本只读查询，便于单测）。 */
export function formatDeliveryList(
  app: App,
  opts: { state?: DeliveryListFilter; limit?: number; json?: boolean } = {},
): string {
  const filter = opts.state ?? "all";
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 20) || 20, 1), 200);
  const wfDb = getWorkflowDb(app);
  const costOf = (id: string) => app.ext.usage?.costOf([id]) ?? app.ledger.usageCostOf([id]);
  const allRows = (
    wfDb ? wfDb.list({ kinds: ["dispatch"], limit: 500 }) : app.ledger.list<DispatchPayload>({ kinds: ["dispatch"], limit: 500 })
  ) as unknown as WorkItem<DispatchPayload>[];
  const rows = allRows
    .filter((w) => {
      switch (filter) {
        case "active":
          return !w.terminal;
        case "attention":
          return ATTENTION_STATES.has(w.state);
        case "review":
          return REVIEW_STATES.has(w.state);
        case "done":
          return w.terminal;
        default:
          return true;
      }
    })
    .slice(0, limit);

  if (opts.json) {
    return JSON.stringify(
      rows.map((w) => ({
        id: w.id,
        ref: w.ref,
        state: w.state,
        terminal: w.terminal,
        reason: w.reason,
        harness: w.payload.harness ?? "",
        branch: w.payload.branch ?? "",
        summary: (w.payload.summary ?? "").replace(/^\s*\[[\w-]+\]\s*/, "") || w.ref,
        delivery: deliveryTag(app, w.id),
        cost_usd: costOf(w.id),
        updated: w.updated,
      })),
      null,
      2,
    );
  }
  if (!rows.length) return `没有符合条件的派单（筛选：${filter}）。`;
  const lines = rows.map((w) => {
    const icon = STATE_ICON[w.state] ?? "•";
    const summary = (w.payload.summary ?? "").replace(/^\s*\[[\w-]+\]\s*/, "") || w.ref;
    const branch = w.payload.branch ? `  branch=${w.payload.branch}` : "";
    const del = deliveryTag(app, w.id);
    const delPart = del !== "none" ? `  delivery=${del}` : "";
    const cost = costOf(w.id);
    const costPart = cost > 0 ? `  $${cost < 0.01 ? cost.toFixed(4) : cost.toFixed(2)}` : "";
    return `${icon} ${w.id}  [${w.state}]  ${truncate(summary, 60)}${branch}${delPart}${costPart}`;
  });
  return `${lines.join("\n")}\n\n提示：pa delivery diff <id> 查看补丁 · pa delivery log <id> 查看步骤与日志`;
}

/** 读取指定派单的 diff / diff --stat 输出。 */
export async function formatDeliveryDiff(app: App, idOrRef: string, opts: { stat?: boolean } = {}): Promise<string> {
  const w = resolveDispatchWork(app, idOrRef);
  const p = w.payload;
  if (!p.base || !p.cwd || !fs.existsSync(p.cwd)) {
    return `派单 ${w.id} 没有可用的 git worktree 或已被清理。`;
  }
  if (opts.stat) {
    const stat = await readDispatchDiffStat(p.cwd, p.base);
    return stat || `派单 ${w.id} 相对基线 ${p.base.slice(0, 8)} 无改动。`;
  }
  const patch = await readDispatchPatch(p.cwd, p.base);
  return patch.trim() ? patch : `派单 ${w.id} 相对基线 ${p.base.slice(0, 8)} 无改动。`;
}

/** 读取指定派单的步骤列表与日志内容（严格限定在 dataDir 下读取）。 */
export function formatDeliveryLog(app: App, idOrRef: string, opts: { step?: string; tail?: number } = {}): string {
  const w = resolveDispatchWork(app, idOrRef);
  const wfDb = getWorkflowDb(app);
  const steps = wfDb ? wfDb.stepsOf(w.id) : app.ledger.steps(w.id);
  if (!steps.length) return `派单 ${w.id} 暂无执行步骤记录。`;
  const headerLines = [
    `派单：${w.id}（state=${w.state}${w.reason ? `，reason=${w.reason}` : ""}）`,
    "步骤列表：",
    ...steps.map((s) => `  #${s.id}  ${s.name}  [${s.status}]  harness=${s.harness || "-"}  ${s.summary ? truncate(s.summary, 80) : ""}`),
  ];

  let target = steps.at(-1);
  if (opts.step) {
    const num = Number(opts.step);
    target = steps.find((s) => (Number.isInteger(num) && s.id === num) || s.name === opts.step);
    if (!target) throw new Error(`派单 ${w.id} 没有匹配的步骤：${opts.step}`);
  }
  if (!target?.log) return headerLines.join("\n");

  const root = path.resolve(app.cfg.dataDir);
  const full = path.resolve(target.log);
  if (!full.startsWith(root + path.sep) || !fs.existsSync(full)) {
    return `${headerLines.join("\n")}\n\n（步骤 #${target.id} ${target.name} 无可读日志文件）`;
  }
  const lst = fs.lstatSync(full);
  const realRoot = fs.realpathSync(root);
  const realFull = fs.realpathSync(full);
  if (lst.isSymbolicLink() || !lst.isFile() || !realFull.startsWith(realRoot + path.sep)) {
    return `${headerLines.join("\n")}\n\n（步骤 #${target.id} ${target.name} 日志路径受限，已拒绝读取）`;
  }
  let text = fs.readFileSync(realFull, "utf8");
  if (opts.tail && opts.tail > 0) {
    const trimmed = text.endsWith("\n") ? text.slice(0, -1) : text;
    const lines = trimmed.split("\n");
    text = lines.slice(-opts.tail).join("\n");
  }
  return `${headerLines.join("\n")}\n\n--- 日志：#${target.id} ${target.name} ---\n${text}`;
}

/** 将派单结论通过 DomainSync.proposeKbEntry 提交为待主人确认的知识沉淀草稿（绝不直接写知识库）。 */
export async function proposeDispatchKb(
  app: App,
  idOrRef: string,
  opts: { title?: string; content?: string; kind?: "decision" | "conclusion" | "doc" | "howto" | "fact"; project?: string } = {},
) {
  const w = resolveDispatchWork(app, idOrRef);
  const p = w.payload;
  const cleanSummary = String(p.summary ?? "").replace(/^\s*\[[\w-]+\]\s*/, "").trim();
  const title = (opts.title?.trim() || cleanSummary || w.id).slice(0, 120);
  const content = (opts.content?.trim() || p.report?.trim() || p.description?.trim() || "").trim();
  if (!content) {
    throw new Error(`派单 ${w.id} 尚无结论报告，请通过 --content 指定要沉淀的内容`);
  }
  return await app.sync.proposeKbEntry(
    { channel: "cli", actorId: "owner" },
    {
      project_id: opts.project?.trim() || p.source_ref?.project_id || undefined,
      kind: opts.kind ?? "conclusion",
      title,
      content,
      provenance: {
        source: "dispatch",
        refId: w.id,
        ...(p.harness ? { harness: p.harness } : {}),
      },
    },
  );
}

/**
 * 任务交付域 CLI 子命令（`pa delivery ...`）：
 *   - 派单查询、审阅与结论沉淀：ls / diff / log / propose-kb
 *   - 个人 Web 网关接入与诊断：web-setup / web-status / web-unbind / web-logout
 */
export async function runDeliveryCli(app: App, rest: string[]): Promise<void> {
  const [sub, ...more] = rest;

  if (sub === "ls" || sub === "list") {
    const { values } = parseArgs({
      args: more,
      options: {
        state: { type: "string" },
        limit: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: false,
    });
    if (values.help) {
      console.log("用法：pa delivery ls [--state all|active|attention|review|done] [--limit N] [--json]");
      return;
    }
    const state = (values.state ?? "all") as DeliveryListFilter;
    if (!["all", "active", "attention", "review", "done"].includes(state)) {
      throw new Error(`无效的 --state：${state}（可选：all | active | attention | review | done）`);
    }
    console.log(formatDeliveryList(app, { state, limit: values.limit ? Number(values.limit) : 20, json: values.json }));
    return;
  }

  if (sub === "diff") {
    const { values, positionals } = parseArgs({
      args: more,
      options: {
        stat: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
    });
    if (values.help || !positionals[0]) {
      console.log("用法：pa delivery diff <dispatchId|ref> [--stat]");
      return;
    }
    console.log(await formatDeliveryDiff(app, positionals[0], { stat: values.stat }));
    return;
  }

  if (sub === "log") {
    const { values, positionals } = parseArgs({
      args: more,
      options: {
        step: { type: "string" },
        tail: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
    });
    if (values.help || !positionals[0]) {
      console.log("用法：pa delivery log <dispatchId|ref> [--step <步骤ID或名称>] [--tail N]");
      return;
    }
    console.log(formatDeliveryLog(app, positionals[0], { step: values.step, tail: values.tail ? Number(values.tail) : undefined }));
    return;
  }

  if (sub === "propose-kb") {
    const { values, positionals } = parseArgs({
      args: more,
      options: {
        title: { type: "string" },
        content: { type: "string" },
        kind: { type: "string" },
        project: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
    });
    if (values.help || !positionals[0]) {
      console.log("用法：pa delivery propose-kb <dispatchId|ref> [--title <标题>] [--content <正文>] [--kind decision|conclusion|doc|howto|fact] [--project <项目>]");
      return;
    }
    const kind = values.kind as "decision" | "conclusion" | "doc" | "howto" | "fact" | undefined;
    if (kind && !["decision", "conclusion", "doc", "howto", "fact"].includes(kind)) {
      throw new Error(`无效的 --kind：${kind}`);
    }
    const res = await proposeDispatchKb(app, positionals[0], {
      title: values.title,
      content: values.content,
      kind,
      project: values.project,
    });
    if (!res.ok) throw new Error(res.message);
    console.log(`✅ ${res.message}${res.draftId ? `（${res.draftId}）` : ""}`);
    return;
  }

  if (sub === "web-logout") {
    const legacy = legacyPersonalWebArtifacts(app.cfg);
    const removed: string[] = [];
    const failed: string[] = [];
    for (const f of legacy.files) {
      try {
        fs.rmSync(f, { force: true });
        removed.push(f);
      } catch (e) {
        failed.push(`${f}（${errMsg(e)}）`);
      }
    }
    console.log(removed.length ? `已删除数据目录内的旧版个人 Web 凭据：\n${removed.map((f) => `  ${f}`).join("\n")}` : "数据目录内未发现旧版个人 Web 凭据文件。");
    if (failed.length) {
      console.log(`⚠️ 以下文件删除失败，请检查权限后手动删除：\n${failed.map((f) => `  ${f}`).join("\n")}`);
    }
    if (legacy.externalFiles.length) {
      console.log(
        `⚠️ 检测到数据目录外的 PA_FEISHU_WEB_CRED_FILE 文件（为避免误删独立网关凭据未自动删除，请核实后再手动处理）：\n${legacy.externalFiles.map((f) => `  ${f}`).join("\n")}`,
      );
    }
    if (legacy.envKeys.length) {
      console.log(
        `请从 Avatar 的运行环境（shell / systemd 单元）中移除：${legacy.envKeys.join("、")}，然后重启常驻进程（后台模式：\`bin/pa stop && bin/pa run\`；systemd：\`systemctl --user restart personal-agent\`）。`,
      );
    }
    console.log("旧会话在飞书侧仍可能有效：请在飞书 App 的登录设备管理中移除对应的网页登录；网关的登录/登出请使用 feishu-gateway login / logout。");
    return;
  }

  if (sub === "sessions") {
    const action = more[0] ?? "ls";
    const sessions = getDeliveryChatSessions(app);
    if (!sessions) throw new Error("对话会话管理器尚未初始化");
    if (action === "--help" || action === "-h" || action === "help") {
      console.log("用法：pa delivery sessions ls [--json] | reset <key> | reset --all");
      return;
    }
    if (action === "ls") {
      const rows = sessions.list();
      if (more.includes("--json")) {
        console.log(JSON.stringify(rows, null, 2));
        return;
      }
      if (!rows.length) {
        console.log("当前没有活跃的对话代理会话。");
        return;
      }
      const fmt = new Intl.DateTimeFormat("zh-CN", {
        timeZone: app.cfg.owner.timezone,
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
      console.log(`活跃对话代理会话（共 ${rows.length} 个）：`);
      for (const r of rows) {
        const flags = [
          r.inflight ? "⚠️ inflight" : "",
          r.pending_reset ? "🔄 pending-reset" : "",
        ].filter(Boolean);
        const flag = flags.length ? ` ${flags.join(" ")}` : "";
        console.log(`- ${r.key}  [${r.entry}/${r.role}]  ${r.backend}:${r.harness}  轮数=${r.turns}  最近=${fmt.format(new Date(r.updated))}${flag}`);
      }
      return;
    }
    if (action === "reset") {
      const target = more[1] ?? "";
      const isAll = target === "--all" || more.includes("--all");
      if (!isAll && !target) {
        throw new Error("用法：pa delivery sessions reset <key> | pa delivery sessions reset --all");
      }
      const res = await app.commands.exec(
        "chat.reset_session",
        isAll ? { all: true } : { key: target },
        { source: "cli", actor: "owner" },
      );
      console.log(`${res.ok ? "✅" : "❌"} ${res.message}`);
      return;
    }
    throw new Error("用法：pa delivery sessions ls [--json] | reset <key> | reset --all");
  }

  if (sub === "web-unbind") {
    const { previousOwnerId } = unbindPersonalWebAccount(app);
    const retired = await getDeliveryChatSessions(app)?.retireByEntry("pw");
    console.log(
      previousOwnerId
        ? `已解除当前工作区与个人 Web 账号 ${previousOwnerId} 的绑定，并重置网关游标与状态缓存${retired ? `（清理 ${retired} 个个人会话记忆）` : ""}。`
        : `当前工作区尚未绑定个人 Web 账号，已重置网关游标与状态缓存${retired ? `（清理 ${retired} 个个人会话记忆）` : ""}。`,
    );
    console.log("下次连接个人 Web 网关时将自动绑定网关当前账号并从新事件库重新同步。");
    return;
  }

  if (sub === "web-setup") {
    if (more.includes("--help") || more.includes("-h")) {
      console.log(
        `用法：pa delivery web-setup [选项]

  --gateway-config <file>    指定网关 gateway.yaml 路径（缺省查找 FEISHU_GW_CONFIG 或仓库根目录 gateway.yaml）
  --socket <path>            显式指定网关 Unix Socket 路径（与 --url 二选一）
  --url <http://127.0.0.1:…> 显式指定网关回环 HTTP 地址（与 --socket 二选一）
  --read-token-file <path>   从文件读取只读令牌（如 /etc/feishu-gateway/secrets/read-token，推荐用于跨用户部署）
  --read-token <token>       显式传入只读令牌
  --with-reply               显式开启 send_replies 并同步回复令牌（需网关侧同时开启 allow_reply）
  --reply-token-file <path>  配合 --with-reply 从文件读取回复令牌
  --reply-token <token>      配合 --with-reply 显式传入回复令牌
  --no-reply                 显式关闭 send_replies 并从 gateway.env 清理回复令牌
  --verify                   额外执行飞书在线会话核验（GET /v1/status?verify=1）
  --no-verify                跳过网关连通性与鉴权探测，仅校验格式并写入文件`,
      );
      return;
    }
    const { values } = parseArgs({
      args: more,
      options: {
        "gateway-config": { type: "string" },
        socket: { type: "string" },
        url: { type: "string" },
        "read-token": { type: "string" },
        "read-token-file": { type: "string" },
        "with-reply": { type: "boolean" },
        "no-reply": { type: "boolean" },
        "reply-token": { type: "string" },
        "reply-token-file": { type: "string" },
        verify: { type: "boolean" },
        "no-verify": { type: "boolean" },
      },
      allowPositionals: false,
    });
    const res = await runPersonalWebSetup(app, {
      gatewayConfig: values["gateway-config"],
      socket: values.socket,
      url: values.url,
      readToken: values["read-token"],
      readTokenFile: values["read-token-file"],
      withReply: values["with-reply"],
      noReply: values["no-reply"],
      replyToken: values["reply-token"],
      replyTokenFile: values["reply-token-file"],
      verify: values.verify,
      noVerify: values["no-verify"],
    });
    const originLabel = (o: SetupTokenOrigin): string => {
      switch (o) {
        case "gateway_tokens":
          return "本地网关 tokens.json";
        case "file":
          return "指定令牌文件";
        case "arg":
          return "命令行参数";
        case "env":
          return "环境变量";
        case "credential":
          return "systemd 凭据";
        case "env_file":
          return "已有 gateway.env";
      }
    };
    console.log("✅ 个人 Web 网关配置已完成");
    console.log(`配置文件：${res.configFile}${res.configChanged ? "（已更新，原文件备份为 .bak）" : "（无变化）"}`);
    console.log(`凭据文件：${res.envFile}（权限 0600）`);
    console.log(`网关地址：${res.endpointLabel}`);
    console.log(`只读令牌：${res.readTokenEnv}（来源：${originLabel(res.readTokenOrigin)}）`);
    console.log(
      `回复通道：${res.sendReplies ? "已开启" : "已关闭"}（回复令牌：${res.replyTokenStored ? `${res.replyTokenEnv} 已同步` : res.removedReplyTokenFromEnvFile ? "已从 gateway.env 清理" : "未写入"}）`,
    );
    if (res.reachable && res.gatewayStatus) {
      const st = res.gatewayStatus;
      console.log(
        `网关状态：${st.logged_in ? `${st.owner_name || st.owner_id}（ID: ${st.owner_id}）` : `未登录（${st.credential_status}）`}，state=${st.state}，allow_reply=${st.allow_reply}，缓存事件 ${st.cached_events} 条（seq ${st.min_seq}..${st.latest_seq}）`,
      );
      if (res.verifiedOnline) {
        console.log(`✅ 飞书在线会话核验通过：${st.owner_name || st.owner_id}（ID: ${st.owner_id}）`);
      }
    }
    for (const w of res.warnings) console.log(`⚠️  ${w}`);
    if (res.daemonRunning) {
      console.log(
        "提示：检测到 Avatar 常驻进程正在运行，请重启以使新配置生效（后台模式：`bin/pa stop && bin/pa run`；systemd：`systemctl --user restart personal-agent`）。",
      );
    }
    return;
  }

  if (sub === "web-status") {
    const verify = more.includes("--verify");
    const gwCfg = app.cfg.delivery.gateway;
    const resolved = resolveGatewayClientConfig(gwCfg, process.env, { dataDir: app.cfg.dataDir });
    const fmtTok = (has: boolean, src: typeof resolved.readTokenSource) => (has ? `已配置（${formatTokenSourceLabel(src)}）` : "未配置");
    console.log(
      `启用状态：${app.cfg.delivery.enabled && gwCfg.enabled ? "已启用" : "未启用"}（delivery.enabled=${app.cfg.delivery.enabled}，send_replies=${gwCfg.send_replies}，agent_trigger=${gwCfg.agent_trigger}）`,
    );
    console.log(
      `网关地址：${resolved.endpointLabel}（只读令牌：${fmtTok(!!resolved.readToken, resolved.readTokenSource)}，回复令牌：${fmtTok(!!resolved.replyToken, resolved.replyTokenSource)}）`,
    );
    if (resolved.envFileError) console.log(`⚠️  凭据文件异常：${resolved.envFileError}`);
    if (!resolved.socketPath && !resolved.baseUrl) {
      if (verify) throw new Error("未配置 delivery.gateway.gateway_socket 或 gateway_url");
      return;
    }
    const client = createGatewayClientForConfig(gwCfg, process.env, { dataDir: app.cfg.dataDir });
    const st = await client.status({ verify });
    if (st.owner_id) verifyGatewayOwnerForWorkspace(app, st.owner_id);
    console.log(`网关账号：${st.logged_in ? `${st.owner_name || st.owner_id}（ID: ${st.owner_id}）` : `未登录（${st.credential_status}）`}`);
    console.log(`运行状态：${st.state}，网关回复开关 allow_reply=${st.allow_reply}，缓存事件 ${st.cached_events} 条（seq ${st.min_seq}..${st.latest_seq}）`);
    console.log(`本地游标：seq=${app.store.get(CURSOR_KV_KEY) ?? "0"}`);
    if (st.last_message_at) {
      console.log(`最近消息：${new Date(st.last_message_at).toLocaleString("zh-CN", { timeZone: app.cfg.owner.timezone, hour12: false })}`);
    }
    if (st.last_error) console.log(`最近错误：${st.last_error}`);
    if (verify) {
      console.log(`✅ 网关在线核验通过：${st.owner_name || st.owner_id}（ID: ${st.owner_id}）`);
    }
    return;
  }

  throw new Error(
    "用法：pa delivery ls [--state <过滤>] [--limit N] | diff <id> [--stat] | log <id> [--step <步骤>] | propose-kb <id> [选项] | sessions ls|reset | web-setup [选项] | web-status [--verify] | web-unbind | web-logout",
  );
}
