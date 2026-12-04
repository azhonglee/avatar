import type { App } from "../app.ts";
import {
  button,
  buttonRow,
  card,
  esc,
  fmtDuration,
  fmtUsd,
  form,
  header,
  input,
  md,
  noticeEl,
  select,
  type ActionValue,
  type Card,
  type El,
} from "../cards/primitives.ts";
import type { WorkItem } from "../ledger.ts";
import type { CommandName } from "../platform-types.ts";
import type { DeliveryStatus } from "../sync.ts";
import { truncate } from "../util.ts";
import {
  MAX_CARD_DIFF_STAT_BYTES,
  MAX_CARD_REVIEW_BYTES,
  MAX_CARD_VERIFY_BYTES,
  MAX_DISPATCH_CARD_BYTES,
  tailUtf8,
  truncateUtf8,
} from "./attachments.ts";
import type { BotHandler } from "./bot.ts";
import { chatReplyCard, type ChatCardView } from "./chat-cards.ts";
import { resolveRoleHarness } from "./chat-sessions.ts";
import { availableActions } from "./commands.ts";
import { workerSessionReleased, type CheckResult, type DispatchPayload } from "./dispatch.ts";

/**
 * 任务交付域自包含飞书交互卡片（Schema 2.0，零 src/server/* 与 Web 派单页依赖）：
 *   - 严格控制序列化后的卡片 JSON 不超过 20 KB（MAX_DISPATCH_CARD_BYTES = 20_480）；
 *   - diff --stat 上限 2 KB、审查结论摘要上限 4 KB、校验输出尾部上限 2 KB；
 *   - 超长报告与完整 .patch 通过 file.send 以文件消息发往主人私聊，并提供「发送完整 Diff」按钮随时重发；
 *   - 零控制台 /dispatches 链接，全交付闭环在飞书消息与卡片内完成（终端可辅以 pa delivery ls/diff/log）。
 */

export interface DeliveryCardCtx {
  harnesses: string[];
  notice?: string;
}

export interface DispatchCardView {
  id: string;
  guid: string;
  summary: string;
  state: string;
  terminal: boolean;
  reason: string;
  error: string;
  harness: string;
  reviewer: string;
  round: number;
  maxRounds: number;
  attempts: number;
  cancelRequested: boolean;
  elapsedMs: number;
  /** 该任务所有派单的累计花费 */
  costUsd: number;
  /** 该任务的第几次派单（返工 / 换执行者 / 重试都会新开一次） */
  dispatchNo: number;
  /** 最近一轮验收的结果 */
  checks: CheckResult[];
  checksRound: number;
  branch: string;
  diffStat?: string;
  attachments?: string[];
  delivery: DeliveryStatus;
  deliveryUrl: string;
  deliveryError: string;
  /** 当前可执行的命令（已按注册情况过滤） */
  actions: CommandName[];
  /** 任务类型：general（/do）| dev（/dev） */
  taskKind?: "general" | "dev";
  /** 触发来源会话展示名 */
  sourceLabel?: string;
}

export interface DoFormView {
  key: string;
  harnesses: string[];
  defaultHarness: string;
  repos: string[];
  /** 提交成功后：显示结果，不再显示表单 */
  submitted?: { summary: string; message: string; dispatchId: string };
  /** 提交失败后重新显示表单时，保留已填的内容 */
  values?: { summary?: string; description?: string; harness?: string; repo?: string };
}

const isUrl = (s: string) => /^https?:\/\/[^\s()]+$/.test(s);

const STATE: Record<string, { text: string; color: string }> = {
  queued: { text: "排队中", color: "blue" },
  executing: { text: "执行中", color: "blue" },
  verifying: { text: "验收中", color: "blue" },
  accepted: { text: "已通过验收", color: "green" },
  unverified: { text: "已完成 · 未验证", color: "turquoise" },
  needs_human: { text: "需要你介入", color: "orange" },
  errored: { text: "执行出错", color: "red" },
  cancelled: { text: "已取消", color: "grey" },
};

export const REASON_TEXT: Record<string, string> = {
  passed: "校验全部通过",
  checks_failed: "校验未通过，正在返工",
  rejected: "返工轮次用完，校验仍未通过",
  verifier_error: "校验器故障（审查超时 / 无输出 / 结论无法解析，或校验命令无法运行），无法判断是否达标",
  unverified: "没有配置任何校验（无审查者、无校验命令），结果未经验证",
  errored: "执行反复失败",
  cancelled: "已取消，已有改动保留在工作目录",
  budget: "超出用量预算，已暂停",
  session_unretired: "无法确认上次的执行者会话已停止，为避免并发改动工作区未继续执行，请人工核实",
};

const DELIVERY_TEXT: Record<DeliveryStatus, string> = {
  none: "",
  pending: "⏳ 正在交付…",
  pr_open: "🔗 PR 已创建",
  merged_local: "✅ 已合并到本地分支",
  discarded: "🗑️ 已放弃（保留期内可恢复）",
  failed: "❌ 交付失败",
};

const DELIVERY_ACTION_TEXT: Record<string, string> = {
  create_pr: "创建 PR",
  merge_local: "合并到本地分支",
  discard: "放弃",
  restore: "恢复",
  cleanup: "清理",
};

const DELIVERY_CMD_LABELS: Record<string, string> = {
  "dispatch.create": "新建派单",
  "dispatch.cancel": "取消",
  "dispatch.retry": "重试",
  "dispatch.rework": "带意见返工",
  "dispatch.switch_harness": "换执行者重试",
  "dispatch.send_patch": "发送完整 Diff",
  "dispatch.release_session": "确认执行者会话已结束",
  "chat.reset_session": "开启新话题",
  "delivery.create_pr": "创建 PR",
  "delivery.merge_local": "合并到本地分支",
  "delivery.discard": "放弃",
  "delivery.restore": "恢复",
};

/** 阶段条：准备 → 执行 → 验收。 */
export function stageLine(v: Pick<DispatchCardView, "state" | "terminal" | "harness" | "checks">): string {
  const names = ["准备", "执行", "验收"];
  let at: number;
  let mark: string;
  if (!v.terminal) {
    at = { queued: 0, executing: 1, verifying: 2 }[v.state] ?? 0;
    mark = "🔄";
  } else if (["accepted", "unverified"].includes(v.state)) {
    at = 3;
    mark = "";
  } else if (v.state === "needs_human") {
    at = 2;
    mark = "⚠️";
  } else {
    at = v.checks.length ? 2 : v.harness ? 1 : 0;
    mark = v.state === "cancelled" ? "⏹️" : "❌";
  }
  return names.map((n, i) => `${i < at ? "✅" : i === at ? mark : "⚪"} ${n}`).join("  →  ");
}

const CHECK_ICON = { pass: "✅", fail: "❌", error: "⚠️" } as const;
const CHECK_TEXT = { pass: "通过", fail: "需修改", error: "故障" } as const;

function buildDispatchCardRaw(
  v: DispatchCardView,
  ctx: DeliveryCardCtx,
  budgets: { diffStatBytes: number; reviewBytes: number; verifyBytes: number; includeDetails: boolean; errorBytes: number; noticeBytes: number },
): Card {
  const key = `dispatch:${v.guid}`;
  const st = STATE[v.state] ?? { text: v.state, color: "grey" };
  const stateText = v.cancelRequested && !v.terminal ? "正在取消…" : st.text;
  const val = (cmd: CommandName, args: Record<string, unknown> = {}): ActionValue => ({ cmd, args: { id: v.id, ...args }, card: key });

  const facts = [
    `**进度**　${stageLine(v)}`,
    [
      v.taskKind ? `**类型**　${v.taskKind === "dev" ? "开发任务 /dev" : "通用任务 /do"}` : "",
      v.sourceLabel ? `**来源**　${esc(v.sourceLabel)}` : "",
    ]
      .filter(Boolean)
      .join("　　"),
    [
      v.maxRounds ? `**轮次**　${v.round || 1}/${v.maxRounds}` : "",
      v.harness ? `**执行者**　${esc(v.harness)}` : "",
      v.reviewer ? `**审查**　${esc(v.reviewer)}` : "",
    ]
      .filter(Boolean)
      .join("　　"),
    `**用时**　${fmtDuration(v.elapsedMs)}　　**费用**　${fmtUsd(v.costUsd)}${v.dispatchNo > 1 ? `（${v.dispatchNo} 次派单累计）` : ""}`,
  ].filter(Boolean);
  const elements: El[] = [md(facts.join("\n"))];

  if (!v.terminal && v.attempts > 1 && v.error) {
    elements.push(md(`<font color='orange'>第 ${v.attempts} 次尝试，上次失败：${esc(truncateUtf8(v.error, budgets.errorBytes))}</font>`));
  }
  if (v.checks.length) {
    const lines = v.checks.map((c) => `${CHECK_ICON[c.status]} ${esc(c.name)}：${CHECK_TEXT[c.status]}`);
    elements.push(md(`**第 ${v.checksRound} 轮验收**\n${lines.join("\n")}`));
    const details = v.checks.filter((c) => c.status !== "pass" || c.kind === "review").filter((c) => c.detail && c.detail !== "通过");
    if (details.length) {
      if (budgets.includeDetails) {
        const detailEls = details.map((c) => {
          const text =
            c.kind === "review"
              ? truncateUtf8(c.detail, budgets.reviewBytes, "\n…（审查结论较长已截断，完整内容见私聊文件或 `pa delivery log`）")
              : tailUtf8(c.detail, budgets.verifyBytes, "…（校验输出较长，仅展示尾部；完整内容见私聊文件或 `pa delivery log`）\n");
          return md(`**${esc(c.name)}**\n${esc(text)}`);
        });
        elements.push({
          tag: "collapsible_panel",
          expanded: false,
          header: { title: md("**审查与校验详情**") },
          elements: detailEls,
        });
      } else {
        elements.push(md(`*审查与校验详情较长，已自动以文件形式发送到私聊，或运行 \`pa delivery log ${esc(v.id)}\` 查看。*`));
      }
    }
  }
  if (v.terminal) {
    const why = REASON_TEXT[v.reason] ?? v.reason;
    const lines = [why ? `**结论**　${why}` : ""];
    if (v.state === "errored" && v.error) lines.push(`**最后的错误**　${esc(truncateUtf8(v.error, budgets.errorBytes))}`);
    if (v.branch) lines.push(`**分支**　${esc(v.branch)}`);
    if (v.delivery !== "none") {
      const d = DELIVERY_TEXT[v.delivery];
      lines.push(
        `**交付**　${isUrl(v.deliveryUrl) ? `[${d}](${v.deliveryUrl})` : d}${v.delivery === "failed" && v.deliveryError ? `：${esc(truncateUtf8(v.deliveryError, budgets.errorBytes))}` : ""}`,
      );
    }
    if (v.attachments?.length) {
      lines.push(`**私聊附件**　${v.attachments.map((f) => `\`${esc(f)}\``).join("、")}`);
    }
    if (v.branch) {
      lines.push(`**终端审阅**　\`pa delivery diff ${esc(v.id)}\` · \`pa delivery log ${esc(v.id)}\``);
    }
    elements.push(md(lines.filter(Boolean).join("\n")));

    if (v.diffStat?.trim()) {
      if (budgets.diffStatBytes > 0) {
        const clipped = truncateUtf8(v.diffStat.trim(), budgets.diffStatBytes, "\n…（变更统计已截断，点下方「发送完整 Diff」查看）");
        elements.push(md(`**变更统计**\n\`\`\`\n${clipped.replace(/```/g, "'''")}\n\`\`\``));
      } else {
        elements.push(md("**变更统计**　变更文件较多，请查看私聊 `.patch` 文件或点击「发送完整 Diff」。"));
      }
    }
  }

  // 操作：按钮一行；需要输入的（返工意见、换执行者）各一个表单
  const has = (c: CommandName) => v.actions.includes(c);
  const buttons: El[] = [];
  if (has("delivery.create_pr")) buttons.push(button("创建 PR", val("delivery.create_pr")));
  if (has("delivery.merge_local"))
    buttons.push(
      button("合并到本地分支", val("delivery.merge_local"), {
        confirm: { title: "合并到本地分支？", text: `会把 ${v.branch || "派单分支"} 合并进仓库的当前分支，建议先审阅私聊里的 .patch 文件；此操作不能自动撤销。` },
      }),
    );
  if (has("dispatch.send_patch")) buttons.push(button("发送完整 Diff", val("dispatch.send_patch")));
  if (has("dispatch.release_session"))
    buttons.push(
      button("已确认会话已结束", val("dispatch.release_session"), {
        type: "danger",
        confirm: {
          title: "确认旧执行者会话已结束？",
          text: "仅在你已确认该会话的 acpx 进程已经结束、不会再改动工作目录时使用。确认后重试将不再尝试关闭它，直接在当前工作区继续。",
        },
      }),
    );
  if (has("dispatch.retry")) buttons.push(button("重试", val("dispatch.retry")));
  if (has("delivery.restore")) buttons.push(button("恢复", val("delivery.restore")));
  if (has("delivery.discard"))
    buttons.push(
      button("放弃", val("delivery.discard"), {
        type: "danger",
        confirm: { title: "放弃这次结果？", text: "worktree 与分支会保留一段时间，期间可以恢复；之后会被清理。" },
      }),
    );
  if (has("dispatch.cancel"))
    buttons.push(button("取消", val("dispatch.cancel"), { type: "danger", confirm: { title: "取消这次派单？", text: "正在运行的执行者会被结束，已有改动保留在工作目录。" } }));
  if (buttons.length) elements.push(buttonRow(buttons));

  if (has("dispatch.rework")) {
    elements.push(
      form("f_rework", [input("feedback", { placeholder: "写下返工意见，例如：补上单元测试、改用现有的工具函数", required: true, multiline: true, maxLength: 1000 })], {
        text: "带意见返工",
        name: "btn_rework",
        value: val("dispatch.rework"),
      }),
    );
  }
  const others = ctx.harnesses.filter((h) => h !== v.harness);
  if (has("dispatch.switch_harness") && others.length) {
    elements.push(
      form("f_switch", [select("harness", others.map((h) => ({ label: h, value: h })), { placeholder: "换一个执行者", required: true })], {
        text: "换执行者重试",
        name: "btn_switch",
        value: val("dispatch.switch_harness"),
        type: "default",
      }),
    );
  }
  const clippedNotice = ctx.notice ? truncateUtf8(ctx.notice, budgets.noticeBytes) : undefined;
  elements.push(...noticeEl(clippedNotice));

  const kindTag = v.taskKind === "dev" ? "开发 /dev" : v.taskKind === "general" ? "任务 /do" : "";
  const subtitle = [kindTag, stateText, v.dispatchNo > 1 ? `第 ${v.dispatchNo} 次派单` : ""].filter(Boolean).join(" · ");
  return card(header(v.summary || "派单", st.color, subtitle, { text: stateText, color: st.color }), elements, `派单 · ${stateText}：${v.summary}`);
}

/**
 * 渲染自包含派单卡片，严格门控序列化 JSON 不超过 20 KB（MAX_DISPATCH_CARD_BYTES）。
 * 超出时按优先级渐进收敛：先裁剪 diff --stat → 收紧审查/校验摘要 → 折叠详情降级提示 → 裁剪错误/提示文本。
 */
export function dispatchCard(v: DispatchCardView, ctx: DeliveryCardCtx): Card {
  const tiers: Parameters<typeof buildDispatchCardRaw>[2][] = [
    { diffStatBytes: MAX_CARD_DIFF_STAT_BYTES, reviewBytes: MAX_CARD_REVIEW_BYTES, verifyBytes: MAX_CARD_VERIFY_BYTES, includeDetails: true, errorBytes: 600, noticeBytes: 400 },
    { diffStatBytes: 1_024, reviewBytes: 2_048, verifyBytes: 1_024, includeDetails: true, errorBytes: 500, noticeBytes: 300 },
    { diffStatBytes: 512, reviewBytes: 800, verifyBytes: 512, includeDetails: true, errorBytes: 400, noticeBytes: 240 },
    { diffStatBytes: 0, reviewBytes: 0, verifyBytes: 0, includeDetails: false, errorBytes: 300, noticeBytes: 200 },
    { diffStatBytes: 0, reviewBytes: 0, verifyBytes: 0, includeDetails: false, errorBytes: 120, noticeBytes: 100 },
  ];
  let out: Card = {};
  for (const tier of tiers) {
    out = buildDispatchCardRaw(v, ctx, tier);
    if (Buffer.byteLength(JSON.stringify(out), "utf8") <= MAX_DISPATCH_CARD_BYTES) return out;
  }
  // 极端兜底（例如 50 个校验项列表本身超出预算）：仅保留核心结论与操作按钮
  return buildDispatchCardRaw(
    { ...v, checks: v.checks.slice(-5), diffStat: "", attachments: v.attachments?.slice(0, 3) },
    ctx,
    { diffStatBytes: 0, reviewBytes: 0, verifyBytes: 0, includeDetails: false, errorBytes: 120, noticeBytes: 100 },
  );
}

/** /do 派单表单卡片（纯飞书内闭环，无 Web 控制台派单链接）。 */
export function doFormCard(v: DoFormView, ctx: Pick<DeliveryCardCtx, "notice">): Card {
  if (v.submitted) {
    const idLine = v.submitted.dispatchId ? `\n**派单编号**　\`${esc(v.submitted.dispatchId)}\`` : "";
    const elements: El[] = [md(`**任务**　${esc(v.submitted.summary)}\n${esc(v.submitted.message)}${idLine}`)];
    return card(header("已创建派单", "green", "进度会以单独的卡片实时更新"), elements, `已创建派单：${v.submitted.summary}`);
  }
  const val: ActionValue = { cmd: "dispatch.create", args: {}, card: v.key };
  const pre = v.values ?? {};
  const fields: El[] = [
    input("summary", { label: "要做什么", placeholder: "一句话描述任务，例如：修复登录页在 Safari 下的报错", required: true, maxLength: 200, value: pre.summary }),
    input("description", { label: "补充说明（可选）", placeholder: "背景、验收标准、注意事项", multiline: true, maxLength: 1000, value: pre.description }),
    select("harness", v.harnesses.map((h) => ({ label: h, value: h })), { placeholder: "执行者", initial: pre.harness || v.defaultHarness }),
  ];
  if (v.repos.length)
    fields.push(select("repo", v.repos.map((r) => ({ label: r, value: r })), { placeholder: "仓库（可不选，不选则在独立空目录里执行）", initial: pre.repo }));
  const elements: El[] = [form("f_do", fields, { text: "派单", name: "btn_do", value: val, type: "primary_filled" }), ...noticeEl(ctx.notice)];
  return card(header("新建派单", "blue", "填好后点「派单」，进度会实时更新"), elements, "新建派单");
}

function deliveryOfLedger(app: App, dispatchId: string): { status: DeliveryStatus; url: string } {
  const d = app.ledger
    .list<{ action?: string; url?: string }>({ kinds: ["delivery"], ref: dispatchId, limit: 50 })
    .find((x) => x.payload.action !== "cleanup");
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

export function buildDispatchCardView(app: App, w: WorkItem<DispatchPayload>): DispatchCardView {
  const p = w.payload;
  const del = deliveryOfLedger(app, w.id);
  const all = app.ledger.list<DispatchPayload>({ kinds: ["dispatch"], ref: w.ref, limit: 100 });
  const last = (p.history ?? []).at(-1);
  const latest = app.ledger.latest("dispatch", w.ref);
  const actions = availableActions(w, {
    delivery: del.status,
    providers: Object.keys(app.cfg.delivery.providers).length,
    deliveryEnabled: app.commands.has("delivery.merge_local"),
    isLatest: latest?.id === w.id,
    sessionReleased: !!p.worker_session && workerSessionReleased(app.store, p.worker_session.name),
  }).filter((a) => app.commands.has(a));
  return {
    id: w.id,
    guid: w.ref,
    summary: (p.summary ?? "").replace(/^\s*\[[\w-]+\]\s*/, "") || w.ref,
    state: w.state,
    terminal: w.terminal,
    reason: w.reason,
    error: w.error,
    harness: p.harness ?? "",
    reviewer: p.reviewer ?? "",
    round: p.round ?? 0,
    maxRounds: p.maxRounds ?? 0,
    attempts: w.attempts,
    cancelRequested: w.cancel,
    elapsedMs: (w.terminal ? w.updated : Date.now()) - w.created,
    costUsd: app.ledger.costOf(all.map((x) => x.id)),
    dispatchNo: all.findIndex((x) => x.id === w.id) >= 0 ? all.length - all.findIndex((x) => x.id === w.id) : all.length,
    checks: last?.checks ?? [],
    checksRound: last?.round ?? 0,
    branch: p.branch ?? "",
    diffStat: p.diff_stat,
    attachments: p.attachments,
    delivery: del.status,
    deliveryUrl: del.url,
    deliveryError: del.status === "failed" ? (app.ledger.latest("delivery", w.id)?.error ?? "") : "",
    actions,
    taskKind: p.task_kind,
    sourceLabel: p.source_chat?.conv_name || (p.source_chat?.entry === "bot" ? "机器人私聊" : undefined),
  };
}

function buildDoView(app: App, key: string, extra: Partial<DoFormView> = {}): DoFormView {
  const { cfg } = app;
  return {
    key,
    harnesses: Object.keys(cfg.harnesses),
    defaultHarness: resolveRoleHarness(cfg, "worker"),
    repos: Object.keys(cfg.delivery.dispatch.repos),
    ...extra,
  };
}

/**
 * 将任务交付域卡片能力（dispatch 进度/验收卡、/do 表单卡、交付失败告警文案、账本变更监听）挂载到内核 CardService。
 * 同时监听 bus 的 `cards.registered` 事件，确保无论模块装配顺序或测试后注册卡片服务都能正确挂载。
 */
export function bindDeliveryCards(app: App, bot: BotHandler): void {
  let boundCardsRef: App["ext"]["cards"] | undefined;

  const renderDispatch = (guid: string, notice?: string): void => {
    const cards = app.ext.cards;
    if (!cards) return;
    const w = app.ledger.latest<DispatchPayload>("dispatch", guid);
    if (!w) return;
    const view = buildDispatchCardView(app, w);
    const json = dispatchCard(view, { harnesses: Object.keys(app.cfg.harnesses), notice });
    cards.emit(`dispatch:${guid}`, json, w.terminal ? "result" : "progress");
  };

  const queueDispatch = (guid: string, immediate: boolean): void => {
    const cards = app.ext.cards;
    if (!cards || !guid) return;
    const key = `dispatch:${guid}`;
    const fn = () => renderDispatch(guid);
    if (immediate) cards.now(key, fn);
    else cards.schedule(key, fn);
  };

  const sendDoForm = (messageId: string): boolean => {
    const cards = app.ext.cards;
    if (!cards) return false;
    const key = `do:${messageId}`;
    cards.emit(key, doFormCard(buildDoView(app, key), {}), undefined, `card-do-${messageId}`);
    return true;
  };

  bot.doForm = sendDoForm;

  const attach = (): void => {
    const cards = app.ext.cards;
    if (!cards || boundCardsRef === cards) return;
    boundCardsRef = cards;

    cards.registerCommandLabels(DELIVERY_CMD_LABELS);
    cards.registerEventLabels({
      "im.message.receive_v1": "私聊机器人的消息",
      "personal_web.agent_trigger": "个人会话 @自己 触发",
    });

    cards.register(
      "dispatch",
      (guid, notice) => renderDispatch(guid, notice),
      (guid) => {
        const w = app.ledger.latest("dispatch", guid);
        return w ? { id: w.id } : {};
      },
    );

    cards.register("chat", (id, notice, cmd, _args, res) => {
      const cardKey = `chat:${id}`;
      const raw = app.store.get(`chat.card.${id}`);
      if (!raw) return;
      try {
        const saved = JSON.parse(raw) as ChatCardView;
        const next: ChatCardView = { ...saved, cardKey };
        if (cmd === "dispatch.create" && res.ok) {
          next.canCreateDev = false;
          next.devHandoff = undefined;
          try {
            app.store.set(`chat.card.${id}`, JSON.stringify(next));
          } catch {
            // 忽略
          }
        }
        const { card: rebuilt } = chatReplyCard({ ...next, notice });
        cards.emit(cardKey, rebuilt);
      } catch {
        // 忽略损坏快照
      }
    });

    cards.register("do", (msgId, notice, _cmd, args, res) => {
      const key = `do:${msgId}`;
      const values = {
        summary: String(args.summary ?? ""),
        description: String(args.description ?? ""),
        harness: String(args.harness ?? ""),
        repo: String(args.repo ?? ""),
      };
      const view = res.ok
        ? buildDoView(app, key, { submitted: { summary: values.summary, message: res.message, dispatchId: res.target } })
        : buildDoView(app, key, { values });
      cards.emit(key, doFormCard(view, { notice: res.ok ? undefined : notice }));
    });

    cards.registerKeyResolver((cmd, args) => {
      const id = typeof args.id === "string" ? args.id : "";
      if ((cmd.startsWith("dispatch.") || cmd.startsWith("delivery.")) && id) {
        const w = app.ledger.get(id);
        return w?.kind === "dispatch" ? `dispatch:${w.ref}` : undefined;
      }
      return undefined;
    });

    cards.registerFailureFormatter("delivery", (w) => {
      const p = w.payload as Record<string, unknown>;
      const d = app.ledger.get<DispatchPayload>(w.ref);
      return {
        title: `交付失败：${DELIVERY_ACTION_TEXT[String(p.action ?? "")] ?? String(p.action ?? "")}`,
        detail: d ? (d.payload.summary ?? "").replace(/^\s*\[[\w-]+\]\s*/, "") || d.ref : w.ref,
        impact: "派单结果还没有交付；可以重试，或在派单卡片上换一种交付方式",
      };
    });

    cards.registerWorkWatcher((e) => {
      if (e.kind === "dispatch") queueDispatch(e.ref, e.terminal);
      else if (e.kind === "delivery") {
        const d = app.ledger.get(e.ref);
        if (d?.kind === "dispatch") queueDispatch(d.ref, e.terminal);
      }
    });
  };

  attach();
  app.bus.on("cards.registered", attach);
}
