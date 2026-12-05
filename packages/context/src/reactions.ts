import { isRealActorName } from "./core/util.ts";

/**
 * 飞书 IM 表情回应（reaction）的纯函数规范化、语义变更检测与提示词格式化。
 * 仅保留用户操作（`op_type === "user"`），过滤机器人/应用自身确认表情（如 Typing / OnIt）。
 */

export interface ObsReaction {
  emoji: string;
  op_id: string;
  op_name?: string;
  op_type: "user";
  /** Unix 毫秒时间戳；缺失时为 0 */
  at: number;
}

export interface ReactionSnapshot {
  items: ObsReaction[];
  counts?: Record<string, number>;
  /** 拉取结果受单消息分页上限截断（服务端仍有 has_more） */
  truncated?: boolean;
}

/**
 * 具有业务确认 / 完成 / 认领 / 拒绝语义的飞书 `emoji_type`（统一大写比对）。
 * 仅用于决定是否唤醒理解模型重评，不作为硬编码关单条件。
 */
export const SEMANTIC_REACTION_EMOJIS: ReadonlySet<string> = new Set([
  "OK",
  "YES",
  "NO",
  "DONE",
  "THUMBSUP",
  "THUMBSDOWN",
  "GET",
  "LGTM",
  "ONIT",
  "ONESECOND",
  "CHECKMARK",
  "CROSSMARK",
  "JIAYI",
  "MINUSONE",
  "PLUSONE",
  "THANKS",
]);

const RAW_OPEN_ID_RE = /^ou_[A-Za-z0-9_-]+$/i;

export function isSemanticReaction(emoji: string): boolean {
  return SEMANTIC_REACTION_EMOJIS.has(emoji.trim().toUpperCase());
}

/** 先 trim 再校验是否为可用于展示/缓存的真实人名，排除纯空白、纯数字以及跨租户兜底返回的 `ou_*` open_id。 */
export function isRealReactionName(raw: unknown, opId = ""): boolean {
  if (typeof raw !== "string") return false;
  const nm = raw.trim();
  if (!nm || !isRealActorName(nm)) return false;
  if (opId && nm === opId.trim()) return false;
  if (RAW_OPEN_ID_RE.test(nm)) return false;
  return true;
}

function asTrimmedString(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** 飞书 `action_time` 通常为 Unix 秒字符串（偶尔为毫秒），统一转为毫秒时间戳。 */
export function parseReactionTimeMs(v: unknown): number {
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v <= 0) return 0;
    return v < 1e12 ? Math.trunc(v * 1000) : Math.trunc(v);
  }
  if (typeof v === "string") {
    const s = v.trim();
    if (!s || !/^\d+(?:\.\d+)?$/.test(s)) return 0;
    const n = Number(s);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return n < 1e12 ? Math.trunc(n * 1000) : Math.trunc(n);
  }
  return 0;
}

/** 将飞书原始 reaction 列表或已落库 `ObsReaction[]` 规范化、去重并稳定排序。 */
export function normalizeReactionItems(rawItems: unknown): ObsReaction[] {
  if (!Array.isArray(rawItems)) return [];
  const byKey = new Map<string, ObsReaction>();
  for (const raw of rawItems) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const op = r.operator && typeof r.operator === "object" ? (r.operator as Record<string, unknown>) : undefined;
    const opTypeRaw = (asTrimmedString(op?.operator_type) || asTrimmedString(r.op_type) || "user").toLowerCase();
    if (opTypeRaw !== "user") continue;
    const rt = r.reaction_type && typeof r.reaction_type === "object" ? (r.reaction_type as Record<string, unknown>) : undefined;
    const emoji = asTrimmedString(r.emoji) || asTrimmedString(r.emoji_type) || asTrimmedString(rt?.emoji_type);
    const opId = asTrimmedString(r.op_id) || asTrimmedString(op?.operator_id);
    if (!emoji || !opId) continue;
    const rawName = asTrimmedString(r.op_name) || asTrimmedString(op?.name);
    const opName = isRealReactionName(rawName, opId) ? rawName : undefined;
    const at = parseReactionTimeMs(r.at ?? r.action_time);
    const key = `${emoji.toUpperCase()}\0${opId}`;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, { emoji, op_id: opId, ...(opName ? { op_name: opName } : {}), op_type: "user", at });
    } else {
      byKey.set(key, {
        emoji: prev.emoji,
        op_id: prev.op_id,
        ...(opName ?? prev.op_name ? { op_name: opName ?? prev.op_name } : {}),
        op_type: "user",
        at: Math.max(prev.at, at),
      });
    }
  }
  return [...byKey.values()].sort((a, b) => a.emoji.localeCompare(b.emoji) || a.op_id.localeCompare(b.op_id));
}

/** 规范化飞书 `reaction_count` / `counts` 数组或已落库计数对象；先取整再过滤 `<= 0`，无正整数项时返回 undefined。 */
export function normalizeReactionCounts(rawCounts: unknown): Record<string, number> | undefined {
  const map = new Map<string, number>();
  if (Array.isArray(rawCounts)) {
    for (const raw of rawCounts) {
      if (!raw || typeof raw !== "object") continue;
      const r = raw as Record<string, unknown>;
      const emoji = asTrimmedString(r.reaction_type) || asTrimmedString(r.emoji_type) || asTrimmedString(r.emoji);
      const rawNum = Number(r.count);
      if (!emoji || !Number.isFinite(rawNum)) continue;
      const cnt = Math.trunc(rawNum);
      if (cnt <= 0) continue;
      map.set(emoji, cnt);
    }
  } else if (rawCounts && typeof rawCounts === "object") {
    for (const [k, v] of Object.entries(rawCounts as Record<string, unknown>)) {
      const emoji = k.trim();
      const rawNum = Number(v);
      if (!emoji || !Number.isFinite(rawNum)) continue;
      const cnt = Math.trunc(rawNum);
      if (cnt <= 0) continue;
      map.set(emoji, cnt);
    }
  }
  if (!map.size) return undefined;
  const out: Record<string, number> = {};
  for (const k of [...map.keys()].sort((a, b) => a.localeCompare(b))) out[k] = map.get(k)!;
  return out;
}

/**
 * 从 `lark-cli` 快捷消息接口（`+messages-search` / `+chat-messages-list` / `+messages-mget`）的 `m.reactions` 提取快照。
 * 字段缺失或不含 `details` 数组时返回 `undefined`（不能区分“无表情”与“未启用富集”，避免误清历史快照）。
 */
export function extractMessageReactions(raw: unknown): ReactionSnapshot | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const o = raw as Record<string, unknown>;
  if (!Array.isArray(o.details)) return undefined;
  const items = normalizeReactionItems(o.details);
  const counts = normalizeReactionCounts(o.counts);
  const totalCount = counts ? Object.values(counts).reduce((a, b) => a + b, 0) : 0;
  const truncated = totalCount > o.details.length;
  return {
    items,
    ...(counts ? { counts } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}

export function snapshotFromMeta(meta: Record<string, unknown> | undefined): ReactionSnapshot {
  if (!meta) return { items: [] };
  const items = normalizeReactionItems(meta.reactions);
  const counts = normalizeReactionCounts(meta.reaction_counts);
  const truncated = meta.reactions_truncated === true;
  return {
    items,
    ...(counts ? { counts } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}

/** 复用旧快照中已解析的真实 `op_name`，避免后续拉取覆盖已缓存的人名。 */
export function mergeReactionNames(nextItems: ObsReaction[], prevItems: ObsReaction[]): ObsReaction[] {
  if (!nextItems.length || !prevItems.length) return nextItems;
  const names = new Map<string, string>();
  for (const r of prevItems) if (isRealReactionName(r.op_name, r.op_id)) names.set(r.op_id, r.op_name!.trim());
  if (!names.size) return nextItems;
  return nextItems.map((r) => {
    if (isRealReactionName(r.op_name, r.op_id)) return r;
    const known = names.get(r.op_id);
    return known ? { ...r, op_name: known } : r;
  });
}

export function reactionCountsEqual(a: Record<string, number> | undefined, b: Record<string, number> | undefined): boolean {
  const ak = a ? Object.keys(a) : [];
  const bk = b ? Object.keys(b) : [];
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i++) {
    if (ak[i] !== bk[i] || a![ak[i]] !== b![bk[i]]) return false;
  }
  return true;
}

export function reactionSnapshotsEqual(a: ReactionSnapshot, b: ReactionSnapshot): boolean {
  if (Boolean(a.truncated) !== Boolean(b.truncated)) return false;
  if (a.items.length !== b.items.length) return false;
  for (let i = 0; i < a.items.length; i++) {
    const x = a.items[i];
    const y = b.items[i];
    if (x.emoji !== y.emoji || x.op_id !== y.op_id || (x.op_name ?? "") !== (y.op_name ?? "")) return false;
  }
  return reactionCountsEqual(a.counts, b.counts);
}

/** 仅当具有业务语义的 `(emoji, op_id)` 集合发生新增或撤销时返回 true（忽略纯情绪表情与人名/时间戳抖动）。 */
export function hasSemanticReactionChange(prevItems: ObsReaction[], nextItems: ObsReaction[]): boolean {
  const prev = new Set<string>();
  for (const r of prevItems) if (isSemanticReaction(r.emoji)) prev.add(`${r.emoji.toUpperCase()}\0${r.op_id}`);
  const next = new Set<string>();
  for (const r of nextItems) if (isSemanticReaction(r.emoji)) next.add(`${r.emoji.toUpperCase()}\0${r.op_id}`);
  if (prev.size !== next.size) return true;
  for (const k of prev) if (!next.has(k)) return true;
  return false;
}

/** 清洗将嵌入提示词单行的不可信文本（非本人姓名 / 表情标识），防止换行、括号或 `【我】` 仿冒。 */
function sanitizeInline(s: string): string {
  return s
    .replace(/[\r\n\[\]<>【】,()\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 32);
}

/**
 * 渲染单条观测末尾的 `[回应: ...]` 片段；无表情且非撤销脏标时返回空串。
 * 展示前按「本人+语义 > 他人+语义 > 本人+非语义 > 其余」优先排序，避免 `slice(0, maxDisplay)` 隐藏触发唤醒的关键回应。
 */
export function formatObsReactions(meta: Record<string, unknown> | undefined, ownerOpenId: string, maxDisplay = 15): string {
  const snap = snapshotFromMeta(meta);
  if (!snap.items.length) {
    return meta?.reaction_dirty === true ? " [回应: 无（已撤销）]" : "";
  }
  const rank = (r: ObsReaction): number => {
    const isMe = !!ownerOpenId && r.op_id === ownerOpenId;
    const isSem = isSemanticReaction(r.emoji);
    if (isMe && isSem) return 0;
    if (isSem) return 1;
    if (isMe) return 2;
    return 3;
  };
  const prioritized = [...snap.items].sort(
    (a, b) => rank(a) - rank(b) || a.emoji.localeCompare(b.emoji) || a.op_id.localeCompare(b.op_id),
  );
  const parts = prioritized.slice(0, maxDisplay).map((r) => {
    const who =
      ownerOpenId && r.op_id === ownerOpenId
        ? "【我】"
        : (isRealReactionName(r.op_name, r.op_id) ? sanitizeInline(r.op_name!) : "") || sanitizeInline(r.op_id) || "user";
    const emoji = sanitizeInline(r.emoji) || "unknown";
    return `${who} ${emoji}`;
  });
  let tail = "";
  if (snap.items.length > maxDisplay || snap.truncated) {
    const countTotal = snap.counts ? Object.values(snap.counts).reduce((a, b) => a + b, 0) : 0;
    const total = Math.max(snap.items.length, countTotal);
    const summary = snap.counts
      ? `（${Object.entries(snap.counts)
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 4)
          .map(([k, v]) => `${sanitizeInline(k) || "unknown"}×${v}`)
          .join(" ")}）`
      : "";
    tail = `，等共 ${total} 条${summary}`;
  }
  return ` [回应: ${parts.join(", ")}${tail}]`;
}

/** 把 `ReactionSnapshot` 写入观测 `meta` 副本，清理已失效的可选字段。 */
export function withReactionSnapshot(meta: Record<string, unknown>, snap: ReactionSnapshot): Record<string, unknown> {
  const next: Record<string, unknown> = { ...meta, reactions: snap.items };
  if (snap.counts && Object.keys(snap.counts).length) next.reaction_counts = snap.counts;
  else delete next.reaction_counts;
  if (snap.truncated) next.reactions_truncated = true;
  else delete next.reactions_truncated;
  return next;
}
