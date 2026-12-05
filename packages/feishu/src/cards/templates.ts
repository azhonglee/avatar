import { truncate } from "../official/util.ts";
import {
  button,
  buttonRow,
  card,
  esc,
  fmtTime,
  grey,
  header,
  linkButton,
  md,
  noticeEl,
  type ActionValue,
  type Card,
  type El,
  type RenderCtx,
} from "./primitives.ts";

function safeConsoleNextPath(raw: string): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || raw.startsWith("/\\") || /[\x00-\x1f\x7f]/.test(raw)) return "/";
  try {
    const u = new URL(raw, "http://local.invalid");
    if (u.origin !== "http://local.invalid") return "/";
    return `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return "/";
  }
}

export function resolveConsoleLink(
  ctx: Pick<RenderCtx, "consoleBase" | "consoleTicket" | "formatConsoleLink">,
  targetPath: string,
): string {
  if (ctx.formatConsoleLink) return ctx.formatConsoleLink(targetPath);
  const base = ctx.consoleBase.trim().replace(/\/+$/, "");
  if (!base) return "";
  const next = safeConsoleNextPath(targetPath);
  if (!ctx.consoleTicket) return `${base}${next}`;
  const qs = new URLSearchParams({ ticket: ctx.consoleTicket });
  if (next !== "/") qs.set("next", next);
  return `${base}/login?${qs.toString()}`;
}

export {
  button,
  buttonRow,
  card,
  esc,
  fmtDuration,
  fmtTime,
  fmtUsd,
  form,
  FORM_SUBMIT,
  grey,
  header,
  input,
  INPUT_MAX_LENGTH,
  linkButton,
  md,
  noticeEl,
  pt,
  select,
} from "./primitives.ts";
export type { ActionValue, BtnType, Card, Confirm, El, RenderCtx } from "./primitives.ts";

// ───────── 失败告警卡片（内核） ─────────

export interface FailureCardView {
  id: string;
  kind: string;
  state: string;
  terminal: boolean;
  acknowledged: boolean;
  /** 是什么失败了 */
  title: string;
  /** 补充说明（对象、影响） */
  detail: string;
  impact: string;
  error: string;
  attempts: number;
  updated: number;
  canRetry: boolean;
  canAcknowledge: boolean;
}

export function failureCard(v: FailureCardView, ctx: RenderCtx): Card {
  const key = `failure:${v.id}`;
  const failed = v.terminal && ["dead", "errored"].includes(v.state);
  const status = !failed
    ? v.terminal
      ? { text: "已恢复", color: "green" }
      : { text: "已重新排队", color: "blue" }
    : v.acknowledged
      ? { text: "已忽略", color: "grey" }
      : { text: "需要处理", color: "red" };
  const lines = [
    v.detail ? `**对象**　${esc(v.detail)}` : "",
    v.impact ? `**影响**　${v.impact}` : "",
    `**尝试次数**　${v.attempts}　　**时间**　${fmtTime(v.updated, ctx.timezone)}`,
  ].filter(Boolean);
  const elements: El[] = [md(lines.join("\n"))];
  if (v.error) elements.push(md(`**最后的错误**\n${grey(esc(truncate(v.error, 600)))}`));
  if (!failed) elements.push(md(v.terminal ? "✅ 重试已成功" : "🔁 已重新排队，正在重试"));
  const buttons: El[] = [];
  const val = (cmd: string): ActionValue => ({ cmd, args: { id: v.id }, card: key });
  if (failed && !v.acknowledged) {
    if (v.canRetry) buttons.push(button("重试", val("work.retry")));
    if (v.canAcknowledge) buttons.push(button("忽略", val("work.acknowledge")));
  }
  const url = resolveConsoleLink(ctx, "/health");
  if (url) buttons.push(linkButton("查看详情", url));
  if (buttons.length) elements.push(buttonRow(buttons));
  elements.push(...noticeEl(ctx.notice));
  return card(header(v.title, status.color, "失败告警", { text: status.text, color: status.color }), elements, `⚠️ ${v.title}`);
}

// ───────── 引导握手测试卡（内核） ─────────

export interface SetupHandshakeCardView {
  nonce: string;
  verifiedAt?: number;
}

export function setupHandshakeCard(
  v: SetupHandshakeCardView,
  ctx: Pick<RenderCtx, "consoleBase" | "consoleTicket" | "formatConsoleLink" | "timezone" | "notice">,
): Card {
  const key = `setup:${v.nonce}`;
  const url = resolveConsoleLink(ctx, "/setup");
  if (v.verifiedAt) {
    const elements: El[] = [
      md(
        `✅ **飞书长连接与卡片回调已全部打通**（${fmtTime(v.verifiedAt, ctx.timezone)}）\n\n飞书交互卡片与控制台均可正常使用。后续的晨间卡、实时提醒与草稿都会发到这里。`,
      ),
    ];
    if (url) elements.push(buttonRow([linkButton("打开 Web 控制台", url, "primary_filled")]));
    elements.push(...noticeEl(ctx.notice));
    return card(header("Avatar 双向通信已打通", "green", "引导联通测试通过", { text: "已验证", color: "green" }), elements, "✅ Avatar 飞书联通测试已通过");
  }
  const elements: El[] = [
    md(
      "这是 Avatar 引导启动发出的联通测试卡片。\n\n点击下方按钮即可立即验证：**长连接事件** 与 **`card.action.trigger` 回调** 已在飞书开发者后台配置生效。",
    ),
  ];
  const buttons: El[] = [
    button("点我验证长连接回调", { cmd: "setup.verify_card", args: { nonce: v.nonce }, card: key }, { type: "primary_filled" }),
  ];
  if (url) buttons.push(linkButton("打开控制台", url));
  elements.push(buttonRow(buttons), ...noticeEl(ctx.notice));
  return card(header("Avatar 已上线 · 飞书联通测试", "blue", "请点击按钮确认卡片回调正常", { text: "待验证", color: "blue" }), elements, "Avatar 飞书联通测试：请点击按钮确认回调");
}
