import { createHash } from "node:crypto";
import {
  button,
  buttonRow,
  card,
  esc,
  fmtDuration,
  grey,
  header,
  md,
  noticeEl,
  type ActionValue,
  type Card,
  type El,
} from "../../../../packages/feishu/src/cards/index.ts";
import { writeAttachmentFile } from "../../../../packages/feishu/src/official/index.ts";
import { truncateLine } from "../util.ts";
import { MAX_CHAT_CARD_BYTES as MAX_DISPATCH_CARD_BYTES, safeAttachmentSlug, truncateUtf8 } from "./chat-util.ts";
import type { ChatRole } from "./chat-sessions.ts";

/**
 * 对话与角色指令美化消息卡片（飞书 Schema 2.0，20 KB 字节预算控制）。
 *
 * 覆盖 5 类视觉主题：
 *   - ⏳ 进行中占位卡（blue）：先发后 patch 原地刷新为结果卡；
 *   - 💬 Brain 对话卡（wathet）：清爽正文 + 会话元信息 + 开启新话题按钮；
 *   - 🔍 /debug 排查卡（purple / orange）：根因与建议首屏直出 + 证据链折叠 + 一键转 /dev 修复；
 *   - 🧐 /review 审查卡（按严重度绿/橙/红动态配色）：总体判定 + 问题分级 + 细节折叠 + 一键转 /dev 修复；
 *   - ⚠️ 失败 / 中断 / 新话题卡（red / orange / turquoise）。
 */

/** 由卡片键派生确定性派单 ref（满足 dispatch.create 校验规则），防止重复点击「转 /dev 修复」创建重复派单。 */
export function devHandoffRef(cardKey: string): string {
  const raw = (cardKey.startsWith("chat:") ? cardKey.slice("chat:".length) : cardKey).trim();
  const clean = raw.replace(/[^A-Za-z0-9_:-]/g, "_");
  if (clean && clean === raw && clean.length <= 100) {
    return `local:card_${clean}`;
  }
  const hash = createHash("sha256").update(cardKey).digest("hex").slice(0, 12);
  const prefix = clean.slice(0, 80);
  return prefix ? `local:card_${prefix}_${hash}` : `local:card_${hash}`;
}

export const MAX_CHAT_CARD_BYTES = MAX_DISPATCH_CARD_BYTES;
const MAX_INLINE_BODY_BYTES = 11_000;
const MAX_COLLAPSED_BYTES = 4_500;

export interface ReviewMeta {
  verdict: "approve" | "changes";
  high: number;
  medium: number;
  low: number;
}

export interface ChatCardView {
  cardKey: string;
  sessionKey?: string;
  role: ChatRole;
  status: "running" | "done" | "error" | "interrupted" | "reset";
  title: string;
  harness?: string;
  turns?: number;
  elapsedMs?: number;
  resumed?: boolean;
  sourceLabel?: string;
  body?: string;
  reviewMeta?: ReviewMeta;
  attachment?: string;
  devHandoff?: { summary: string; description: string; repo?: string };
  canCreateDev?: boolean;
  notice?: string;
}

const REVIEW_META_RE = /<!--\s*review_meta\s*:\s*(\{[\s\S]*?\})\s*-->/i;

/** 从 /review 模型回复中提取可选的 review_meta 统计并剥离注释标记。 */
export function parseReviewMeta(text: string): { meta?: ReviewMeta; cleanText: string } {
  const m = text.match(REVIEW_META_RE);
  if (!m) return { cleanText: text.trim() };
  const cleanText = text.replace(REVIEW_META_RE, "").trim();
  try {
    const raw = JSON.parse(m[1]) as Record<string, unknown>;
    const v = String(raw.verdict ?? "").trim().toLowerCase();
    const verdict: ReviewMeta["verdict"] = v === "approve" ? "approve" : "changes";
    const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? Math.floor(x) : 0);
    return {
      meta: { verdict, high: num(raw.high), medium: num(raw.medium), low: num(raw.low) },
      cleanText,
    };
  } catch {
    return { cleanText };
  }
}

const SECONDARY_HEADING_RE = /^###\s+(?:证据链路|亮点与改进建议|详细日志|附录|参考依据)(?=$|\s|[:：])/m;
const NEXT_H3_RE = /^##{1,2}\s+/m;

/** 仅抽取 /debug 或 /review 长文中匹配的次级 ### 小节进折叠面板，保留后续 ### 小节（如「修复建议」）在首屏直出。 */
export function splitCardBody(
  body: string,
  role: ChatRole,
): { primary: string; collapsedTitle?: string; collapsed?: string } {
  const trimmed = body.trim();
  if (!trimmed || role === "brain" || trimmed.length < 1_000) {
    return { primary: trimmed };
  }
  const m = SECONDARY_HEADING_RE.exec(trimmed);
  if (!m || m.index < 60) return { primary: trimmed };
  const before = trimmed.slice(0, m.index).trim();
  const rest = trimmed.slice(m.index);
  const nl = rest.indexOf("\n");
  if (nl < 0) return { primary: trimmed };
  const headingLine = rest.slice(0, nl).replace(/^#+\s*/, "").trim() || "查看详情";
  const afterHeading = rest.slice(nl + 1);
  const nextHeading = NEXT_H3_RE.exec(afterHeading);
  const collapsed = (nextHeading ? afterHeading.slice(0, nextHeading.index) : afterHeading).trim();
  const trailing = nextHeading ? afterHeading.slice(nextHeading.index).trim() : "";
  if (!collapsed || collapsed.length < 120) return { primary: trimmed };
  const primary = [before, trailing].filter(Boolean).join("\n\n");
  return { primary, collapsedTitle: headingLine, collapsed };
}

function roleDisplay(role: ChatRole): { icon: string; name: string; action: string } {
  switch (role) {
    case "debug":
      return { icon: "🔍", name: "Debug", action: "正在排查" };
    case "reviewer":
      return { icon: "🧐", name: "Review", action: "正在审查" };
    default:
      return { icon: "💬", name: "对话", action: "正在思考" };
  }
}

function headerStyle(v: ChatCardView): { title: string; template: string; tag: { text: string; color: string }; summary: string } {
  const r = roleDisplay(v.role);
  const cleanTitle = truncateLine((v.title || "").replace(/\s+/g, " ").trim() || r.name, 54);
  if (v.status === "running") {
    return {
      title: `⏳ ${r.action}：${cleanTitle}`,
      template: "blue",
      tag: { text: r.name, color: "blue" },
      summary: `${r.action}：${cleanTitle}`,
    };
  }
  if (v.status === "reset") {
    return {
      title: "✨ 已开启新话题",
      template: "turquoise",
      tag: { text: "新会话", color: "turquoise" },
      summary: "已开启新话题",
    };
  }
  if (v.status === "error") {
    return {
      title: `⚠️ ${r.name}未完成：${cleanTitle}`,
      template: "red",
      tag: { text: "失败", color: "red" },
      summary: `${r.name}失败：${cleanTitle}`,
    };
  }
  if (v.status === "interrupted") {
    return {
      title: `⚠️ ${r.name}已中断：${cleanTitle}`,
      template: "orange",
      tag: { text: "已中断", color: "orange" },
      summary: `${r.name}已中断：${cleanTitle}`,
    };
  }
  if (v.role === "debug") {
    return {
      title: `🔍 排查结论：${cleanTitle}`,
      template: "purple",
      tag: { text: "Debug", color: "purple" },
      summary: `排查结论：${cleanTitle}`,
    };
  }
  if (v.role === "reviewer") {
    const rm = v.reviewMeta;
    if (rm) {
      const severe = rm.high > 0;
      const warn = rm.medium > 0 || rm.verdict === "changes";
      const color = severe ? "red" : warn ? "orange" : "green";
      const tagText = rm.high + rm.medium + rm.low === 0 && rm.verdict === "approve" ? "通过" : `高 ${rm.high} · 中 ${rm.medium} · 低 ${rm.low}`;
      return {
        title: `🧐 审查报告：${cleanTitle}`,
        template: color,
        tag: { text: tagText, color },
        summary: `审查报告（${tagText}）：${cleanTitle}`,
      };
    }
    return {
      title: `🧐 审查报告：${cleanTitle}`,
      template: "indigo",
      tag: { text: "Review", color: "indigo" },
      summary: `审查报告：${cleanTitle}`,
    };
  }
  const tagText = v.turns && v.turns > 1 ? `第 ${v.turns} 轮` : "对话";
  return {
    title: `💬 ${cleanTitle}`,
    template: "wathet",
    tag: { text: tagText, color: v.turns && v.turns > 1 ? "blue" : "wathet" },
    summary: cleanTitle,
  };
}

function buildSubtitle(v: ChatCardView): string {
  const parts: string[] = [];
  if (v.harness) parts.push(v.harness);
  if (v.status === "done" && typeof v.elapsedMs === "number" && v.elapsedMs > 0) parts.push(fmtDuration(v.elapsedMs));
  if (v.resumed) parts.push("续接会话");
  if (v.sourceLabel) parts.push(v.sourceLabel);
  return parts.join(" · ");
}

function buildChatCardRaw(
  v: ChatCardView,
  budgets: { bodyBytes: number; collapsedBytes: number; includeCollapsed: boolean; noticeBytes: number },
): { card: Card; truncated: boolean } {
  const st = headerStyle(v);
  const subtitle = buildSubtitle(v);
  const elements: El[] = [];
  let truncated = false;

  // 顶部元信息条（仅当有额外维度时展示）
  const metaParts: string[] = [];
  if (v.sourceLabel) metaParts.push(`来源：${esc(v.sourceLabel)}`);
  if (v.harness) metaParts.push(`执行：${esc(v.harness)}`);
  if (v.turns && v.turns > 0) metaParts.push(`轮次：第 ${v.turns} 轮`);
  if (v.status === "done" && typeof v.elapsedMs === "number" && v.elapsedMs > 0) metaParts.push(`耗时：${fmtDuration(v.elapsedMs)}`);
  if (metaParts.length) {
    elements.push(md(grey(metaParts.join("　·　")), { text_size: "notation" }));
  }

  const rawBody = (v.body ?? "").trim();
  if (v.status === "running") {
    elements.push({ tag: "hr" });
    elements.push(md(rawBody ? truncateUtf8(rawBody, Math.min(budgets.bodyBytes, 1_000)) : "正在拉取上下文并调用代理执行，完成后将原地更新此卡片…"));
  } else if (v.status === "reset") {
    elements.push({ tag: "hr" });
    elements.push(md(rawBody || "旧会话上下文已清空，下一条消息将从全新会话开始。"));
  } else if (rawBody) {
    elements.push({ tag: "hr" });
    const split = splitCardBody(rawBody, v.role);
    const truncNote = v.attachment
      ? `\n\n…（内容较长已截断，完整内容见私聊文件 \`${esc(v.attachment)}\`）`
      : "\n\n…（内容较长已截断）";
    if (Buffer.byteLength(split.primary, "utf8") > budgets.bodyBytes) truncated = true;
    const primaryText = truncateUtf8(split.primary, budgets.bodyBytes, truncNote);
    elements.push(md(primaryText));
    if (split.collapsed) {
      if (budgets.includeCollapsed && budgets.collapsedBytes > 0) {
        if (Buffer.byteLength(split.collapsed, "utf8") > budgets.collapsedBytes) truncated = true;
        elements.push({
          tag: "collapsible_panel",
          expanded: false,
          header: { title: md(`**${esc(split.collapsedTitle || "展开详情")}**`) },
          elements: [md(truncateUtf8(split.collapsed, budgets.collapsedBytes, truncNote))],
        });
      } else {
        truncated = true;
        if (v.attachment) {
          elements.push(md(grey(`更多详情已作为文件 \`${esc(v.attachment)}\` 发送到私聊。`), { text_size: "notation" }));
        }
      }
    }
  }

  if (v.attachment) {
    elements.push(md(grey(`📎 完整报告附件：\`${esc(v.attachment)}\``), { text_size: "notation" }));
  }

  // 底部交互操作按钮
  const actions: El[] = [];
  if (v.status === "done" && v.canCreateDev && v.devHandoff && (v.role === "debug" || v.role === "reviewer")) {
    const devArgs: Record<string, unknown> = {
      summary: truncateLine(v.devHandoff.summary, 180),
      description: truncateUtf8(v.devHandoff.description, 3_600, "\n…"),
      task_kind: "dev",
      ref: devHandoffRef(v.cardKey),
      ...(v.devHandoff.repo ? { repo: v.devHandoff.repo } : {}),
    };
    const devVal: ActionValue = { cmd: "dispatch.create", args: devArgs, card: v.cardKey };
    actions.push(button(v.role === "debug" ? "🛠️ 转 /dev 修复" : "🛠️ 按审查转 /dev 修复", devVal, { type: "primary_filled" }));
  }
  if (v.status !== "running" && v.status !== "reset" && v.sessionKey) {
    const resetVal: ActionValue = { cmd: "chat.reset_session", args: { key: v.sessionKey }, card: v.cardKey };
    actions.push(button("🔄 开启新话题", resetVal, { type: "default" }));
  }
  if (actions.length) {
    elements.push({ tag: "hr" });
    elements.push(buttonRow(actions));
  }

  const noticeText = v.notice ? truncateUtf8(v.notice, budgets.noticeBytes, "…") : undefined;
  elements.push(...noticeEl(noticeText));

  return { card: card(header(st.title, st.template, subtitle || undefined, st.tag), elements, st.summary), truncated };
}

/** 渲染美化对话/角色卡片，并严格控制在 20 KB 安全预算以内。 */
export function chatReplyCard(v: ChatCardView): { card: Card; truncated: boolean } {
  const attempts: { bodyBytes: number; collapsedBytes: number; includeCollapsed: boolean; noticeBytes: number }[] = [
    { bodyBytes: MAX_INLINE_BODY_BYTES, collapsedBytes: MAX_COLLAPSED_BYTES, includeCollapsed: true, noticeBytes: 600 },
    { bodyBytes: 8_000, collapsedBytes: 2_500, includeCollapsed: true, noticeBytes: 400 },
    { bodyBytes: 6_000, collapsedBytes: 0, includeCollapsed: false, noticeBytes: 300 },
    { bodyBytes: 3_000, collapsedBytes: 0, includeCollapsed: false, noticeBytes: 200 },
    { bodyBytes: 1_200, collapsedBytes: 0, includeCollapsed: false, noticeBytes: 120 },
  ];
  for (let i = 0; i < attempts.length; i++) {
    const built = buildChatCardRaw(v, attempts[i]);
    if (Buffer.byteLength(JSON.stringify(built.card), "utf8") <= MAX_CHAT_CARD_BYTES) {
      return { card: built.card, truncated: built.truncated };
    }
  }
  const minimal = buildChatCardRaw({ ...v, devHandoff: undefined, notice: undefined }, {
    bodyBytes: 800,
    collapsedBytes: 0,
    includeCollapsed: false,
    noticeBytes: 0,
  });
  return { card: minimal.card, truncated: minimal.truncated };
}

/** 超长回复写入 `<dataDir>/attachments/` 并返回相对路径，供随卡片补发完整 `.md` 文件。 */
export function writeChatOverflowAttachment(dataDir: string, cardKey: string, markdown: string): { relPath: string; filename: string } {
  const filename = `${safeAttachmentSlug(cardKey)}-report.md`;
  const relPath = writeAttachmentFile(dataDir, filename, markdown);
  return { relPath, filename };
}
