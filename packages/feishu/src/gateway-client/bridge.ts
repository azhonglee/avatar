import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { KvStore } from "../kv.ts";
import { errMsg, expandHome, isRealConvName, log, realConvName, truncate } from "../official/util.ts";
import { FeishuGatewayClient } from "./client.ts";
import {
  ENV_NAME_RE,
  GATEWAY_USER_SENDER_TYPE,
  GatewayHttpError,
  MAX_CLIENT_DENY_RULE_LEN,
  MAX_CLIENT_DENY_RULES,
  type GatewayAnchor,
  type GatewayEvent,
  type GatewayListenerState,
  type GatewayMention,
  type GatewayMessagePayload,
  type GatewayReactionRequest,
  type GatewayReplyResult,
  type GatewayStatus,
} from "./protocol.ts";

/** 确定不可重试的个人 Web 回复失败（宿主适配器可映射为 PermanentEffectError）。 */
export class PermanentGatewayReplyError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "PermanentGatewayReplyError";
  }
}

/** 超过该时效的历史重放或积压消息不再自动触发个人 Web Agent 回复 */
export const MAX_AGENT_TRIGGER_AGE_MS = 10 * 60_000;

export interface PersonalWebReactArgs {
  chat_id: string;
  message_id: string;
  reaction_type: string;
  conv_name?: string;
}

const PW_REPLY_MARK = "AI 代答，未经本人确认，仅供参考。";
const PW_EXACT_DIVIDER_LINE_RE = /^[ \t]*─{8,}[ \t]*$/;

/**
 * 判断消息末尾是否带有个人 Web 代答的精确尾标（`─{8,}` 分隔线 + 精确 `AI 代答，未经本人确认，仅供参考。`）。
 * 用作 SSE 回流早于 `sendVerifiedReply` 返回时的纵深防自触发校验。
 */
export function hasTrailingPwDisclaimer(text: string): boolean {
  const lines = text.replace(/\r\n/g, "\n").trim().split("\n");
  while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop();
  if (lines.length === 0 || lines[lines.length - 1].trim() !== PW_REPLY_MARK) return false;
  lines.pop();
  while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop();
  return lines.length > 0 && PW_EXACT_DIVIDER_LINE_RE.test(lines[lines.length - 1]);
}

export interface GatewayBridgeConfig {
  enabled: boolean;
  gateway_socket: string;
  gateway_url: string;
  read_token_env: string;
  reply_token_env: string;
  agent_trigger: boolean;
  send_replies: boolean;
  deny_chats: string[];
}

export interface PersonalWebHostConfig {
  dataDir: string;
  timezone: string;
  deliveryEnabled: boolean;
  gateway: GatewayBridgeConfig;
  threadContextLimit?: number;
}

export interface PersonalWebSyncPort {
  isConvDenied(convIds: string[], convName: string, chatNameResolved: boolean): boolean;
  convDenyRules(): { rules: string[]; exactNames: string[] };
  lookupConvAlias(kind: "chat" | "chat_name" | "actor" | "open_group_name", id: string): string;
  recordConvAlias(info: { chatId: string; name: string; chatType?: "p2p" | "group" | "bot" | "other" }): void;
  clearConvAliases(): void;
}

export interface PersonalWebHost {
  getConfig(): PersonalWebHostConfig;
  kv: KvStore;
  getChatName?: (openChatId: string, opts?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<string>;
  sync?: PersonalWebSyncPort;
  onAlert?: (ev: { key: string; markdown: string; dedupe?: string }) => void;
}

/**
 * 个人 Web 协议网关客户端桥接层（归任务交付域 `src/delivery/` 独占；零密钥 / 零 Cookie / 零 `src/context/` 依赖）。
 *
 * 职责：
 *   1. 通过独立部署的 feishu-gateway（Unix Socket 或回环 HTTP）订阅 SSE 事件流，按持久化游标消费；
 *   2. 监听私聊 / 群聊中本人消息开头 `@自己`，经 DomainSync fail-closed 黑名单/静音核验与新鲜度校验后触发 Agent；
 *   3. 触发 Agent 时按需通过网关只读接口在内存中拉取最近会话背景（绝不写入工作上下文）；
 *   4. 使用独立 reply_token 向网关提交带固定 cid 幂等键的受控回复请求与确认表情。
 */

export const BOUND_OWNER_KV_KEY = "pw.bound_owner_id";
export const CURSOR_KV_KEY = "pw.gateway.cursor";
/** 与游标配套保存的网关事件库实例标识：变化说明网关库被重建，游标必须重置 */
export const EPOCH_KV_KEY = "pw.gateway.db_epoch";
export const STATE_KV_KEY = "pw.state";
export const SENT_REPLY_IDS_KV_KEY = "pw.sent_reply_ids";
const REPLY_STARTED_PREFIX = "pw.reply_started.";
const ALIAS_CHAT_NAME_PREFIX = "pw.alias.chat_name.";
const ALIAS_ACTOR_PREFIX = "pw.alias.actor.";
export const ALIAS_OPEN_GROUP_PREFIX = "pw.alias.open_group.";

/** v1 个人 Web 持久化 kv 键名（解耦重构前归在 ctx.* 命名空间，启动/解绑前须幂等迁移） */
const LEGACY_PW_KV_MAP: ReadonlyArray<readonly [string, string]> = [
  ["ctx.personal_web.bound_owner_id", BOUND_OWNER_KV_KEY],
  ["ctx.pw_gateway.cursor", CURSOR_KV_KEY],
  ["ctx.pw_gateway.db_epoch", EPOCH_KV_KEY],
  ["ctx.personal_web.state", STATE_KV_KEY],
];
const LEGACY_REPLY_STARTED_PREFIX = "ctx.pw_reply_started.";
const LEGACY_SPOKEN_GROUPS_KV_KEY = "ctx.personal_web.spoken_groups";

export const OPEN_GROUP_CACHE_TTL_MS = 10 * 60_000;
const OPEN_GROUP_FAIL_COOLDOWN_MS = 60_000;

export function readCachedOpenGroup(kv: Pick<KvStore, "get">, ocId: string): { name: string; at: number } | undefined {
  const raw = kv.get(`${ALIAS_OPEN_GROUP_PREFIX}${ocId}`);
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { name?: unknown; at?: unknown };
      const name = typeof parsed.name === "string" ? realConvName(parsed.name) : "";
      const at = typeof parsed.at === "number" && Number.isFinite(parsed.at) ? parsed.at : 0;
      return name ? { name, at } : undefined;
    } catch {
      return undefined;
    }
  }
  const name = realConvName(trimmed);
  return name ? { name, at: 0 } : undefined;
}

/**
 * 解析 `oc_*` 群的候选真实群名（融合工作上下文最新观测群名与带 TTL 的本地 lark-cli 缓存）：
 * 两者均存在且不同时同时返回，避免缓存陈旧遮蔽改名或上下文陈旧遮蔽实时改名。
 */
export function resolveOpenGroupNames(
  kv: Pick<KvStore, "get">,
  lookupContextOpenGroupName: (ocId: string) => string,
  ocId: string,
): string[] {
  const out: string[] = [];
  const syncName = realConvName(lookupContextOpenGroupName(ocId));
  if (syncName) out.push(syncName);
  const cached = readCachedOpenGroup(kv, ocId);
  if (cached?.name && !out.includes(cached.name)) out.push(cached.name);
  return out;
}

/**
 * 将 v1 遗留在 kv 表中的 `ctx.personal_web.*` / `ctx.pw_gateway.*` / `ctx.pw_reply_started.*` 幂等迁移至 `pw.*`。
 * 保留既有绑定账号、网关游标与 db_epoch；先做只读快路径判断避免热路径争抢写锁；已存在非空新键时不覆盖，同时清理旧键避免解绑后幽灵复活。
 */
export function migratePersonalWebKv(kv: KvStore): number {
  const hasFixed =
    LEGACY_PW_KV_MAP.some(([oldKey]) => kv.get(oldKey) !== undefined) ||
    kv.get(LEGACY_SPOKEN_GROUPS_KV_KEY) !== undefined;
  const legacyStarted = kv.listPrefix(LEGACY_REPLY_STARTED_PREFIX);
  if (!hasFixed && !legacyStarted.length) return 0;

  let migrated = 0;
  kv.tx(() => {
    for (const [oldKey, newKey] of LEGACY_PW_KV_MAP) {
      const oldVal = kv.get(oldKey);
      if (oldVal === undefined) continue;
      const newVal = kv.get(newKey);
      if (!newVal && oldVal) {
        kv.set(newKey, oldVal);
        migrated++;
      }
      kv.delete(oldKey);
    }

    for (const row of kv.listPrefix(LEGACY_REPLY_STARTED_PREFIX)) {
      const suffix = row.key.slice(LEGACY_REPLY_STARTED_PREFIX.length);
      if (suffix) {
        const newKey = `${REPLY_STARTED_PREFIX}${suffix}`;
        const existing = kv.get(newKey);
        if (existing === undefined && row.value) {
          kv.set(newKey, row.value);
          migrated++;
        }
      }
      kv.delete(row.key);
    }

    kv.delete(LEGACY_SPOKEN_GROUPS_KV_KEY);
  });
  return migrated;
}
const WATCH_INTERVAL_MS = 3_000;
const LAST_MSG_PERSIST_INTERVAL_MS = 30_000;
const MAX_SEEN_TRIGGER_IDS = 1_000;
const MAX_SENT_REPLY_IDS = 500;
const PENDING_REPLY_TTL_MS = 60_000;
/** 个人 Web 非话题主窗口单次拉取背景条数上限（避免 thread_context_limit 默认 30 放大主窗口上下文） */
const MAIN_WINDOW_CONTEXT_LIMIT = 12;

function normalizeReplyFingerprint(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}
/** 超过该时效的历史重放消息不再自动触发个人 Web Agent 回复，避免停机或重置游标时误回旧消息 */

export interface PersonalWebStatus {
  enabled: boolean;
  logged_in: boolean;
  state: GatewayListenerState;
  owner_id: string;
  owner_name: string;
  last_message_at: number | null;
  last_error: string;
}

export type PersonalWebAgentTriggerKind = "self_mention" | "command";

export interface PersonalWebAgentMatch {
  trigger_kind: PersonalWebAgentTriggerKind;
  prompt: string;
}

export interface PersonalWebAgentTrigger {
  trigger_kind: PersonalWebAgentTriggerKind;
  /** 去掉 @本人（以及可选 /pa 前缀）后的指令或提问正文，或主人直接发送的全局角色命令 */
  prompt: string;
  raw_text: string;
  conv: string;
  conv_name: string;
  conversation_kind: "dm" | "group";
  chat_id: string;
  message_id: string;
  root_id: string;
  actor_id: string;
  actor_name: string;
  is_me: boolean;
  anchor: GatewayAnchor;
}

interface TextSpan {
  start: number;
  end: number;
}

const PA_PREFIX_RE = /^\/pa(?=$|\s)/i;
const PA_AFTER_MENTION_RE = /^(\s*\/pa)(?=$|\s)/i;
const GLOBAL_ROLE_CMD_RE = /^\s*\/(do|dev|debug|review)(?=$|\s)/i;

function mergeSpans(spans: readonly TextSpan[]): TextSpan[] {
  if (!spans.length) return [];
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: TextSpan[] = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = sorted[i];
    if (cur.start <= prev.end) prev.end = Math.max(prev.end, cur.end);
    else merged.push({ ...cur });
  }
  return merged;
}

function stripSpans(src: string, spans: readonly TextSpan[]): string {
  const merged = mergeSpans(spans);
  if (!merged.length) return src.trim();
  let out = "";
  let pos = 0;
  for (const s of merged) {
    out += src.slice(pos, s.start);
    let nextPos = s.end;
    const prevCh = out.length > 0 ? out[out.length - 1] : "";
    const nextCh = nextPos < src.length ? src[nextPos] : "";
    if (prevCh && nextCh && !/\s/.test(prevCh) && !/\s/.test(nextCh)) {
      out += " ";
    } else if (!prevCh || /[ \t\r\n]/.test(prevCh)) {
      while (nextPos < src.length && (src[nextPos] === " " || src[nextPos] === "\t")) nextPos++;
    }
    pos = nextPos;
  }
  out += src.slice(pos);
  return out.trim();
}

function mentionMatchesSlice(slice: string, name: string): boolean {
  if (name) return slice === (name.startsWith("@") ? name : `@${name}`) || slice === name;
  return slice.startsWith("@");
}

function findNextFallbackSpan(text: string, token: string, claimed: readonly TextSpan[]): TextSpan | undefined {
  if (!token) return undefined;
  let from = 0;
  while (from <= text.length - token.length) {
    const idx = text.indexOf(token, from);
    if (idx < 0) return undefined;
    const end = idx + token.length;
    const overlaps = claimed.some((s) => idx < s.end && end > s.start);
    if (!overlaps) return { start: idx, end };
    from = idx + 1;
  }
  return undefined;
}

/**
 * 解析个人 Web 会话消息是否命中 Agent 触发条件：
 *   - 仅本人发送（isMe=true）时允许触发，他人发送（isMe=false）一律不触发；
 *   - 触发方式 1（command）：消息开头为全局角色命令 `/do`、`/dev`、`/debug`、`/review`（无需 `@自己`）；
 *   - 触发方式 2（self_mention）：消息开头（允许前导空白）包含指向本人的真实 @mention，顺手剥离可选 `/pa` 前缀；
 *   - 若剥离后正文为空（如仅发送 `@自己` 或 `@自己 /pa`）则不触发。
 */
export function matchPersonalWebAgentTrigger(
  text: string,
  mentions: readonly GatewayMention[],
  ownerId: string,
  isMe: boolean,
): PersonalWebAgentMatch | undefined {
  if (!isMe || !ownerId) return undefined;
  const trimmed = text.trim();
  if (GLOBAL_ROLE_CMD_RE.test(trimmed)) {
    return { trigger_kind: "command", prompt: trimmed };
  }
  const ownerMentions = mentions.filter((m) => m.id === ownerId);
  if (!ownerMentions.length) return undefined;

  const ownerSpans: TextSpan[] = [];
  const fallbackMentions: GatewayMention[] = [];
  for (const m of ownerMentions) {
    if (
      Number.isInteger(m.start) &&
      Number.isInteger(m.end) &&
      m.start >= 0 &&
      m.end > m.start &&
      m.end <= text.length &&
      mentionMatchesSlice(text.slice(m.start, m.end), m.name)
    ) {
      ownerSpans.push({ start: m.start, end: m.end });
    } else {
      fallbackMentions.push(m);
    }
  }
  for (const m of fallbackMentions) {
    if (!m.name) continue;
    const token = m.name.startsWith("@") ? m.name : `@${m.name}`;
    const span = findNextFallbackSpan(text, token, ownerSpans);
    if (span) ownerSpans.push(span);
  }
  const mergedOwnerSpans = mergeSpans(ownerSpans);
  if (mergedOwnerSpans.length === 0 || text.slice(0, mergedOwnerSpans[0].start).trim() !== "") {
    return undefined;
  }
  const withoutOwner = stripSpans(text, mergedOwnerSpans);

  let hasPa = false;
  let promptWithoutPa = withoutOwner;
  if (PA_PREFIX_RE.test(withoutOwner)) {
    hasPa = true;
    promptWithoutPa = withoutOwner.replace(PA_PREFIX_RE, "").trim();
  } else {
    for (const span of mergedOwnerSpans) {
      const m = text.slice(span.end).match(PA_AFTER_MENTION_RE);
      if (m) {
        hasPa = true;
        promptWithoutPa = stripSpans(text, [...mergedOwnerSpans, { start: span.end, end: span.end + m[1].length }]);
        break;
      }
    }
  }

  const prompt = (hasPa ? promptWithoutPa : withoutOwner).trim();
  if (!prompt) return undefined;
  return { trigger_kind: "self_mention", prompt };
}

export interface LocalGatewayDenyResolvers {
  /** 原生数字 chat_id → 已学到的开放平台 oc_* ID */
  resolveOpenId?: (nativeId: string) => string;
  /** 开放平台 oc_* 群 ID → 真实群名称列表（融合工作上下文历史映射与 lark-cli 缓存） */
  resolveOpenGroupNames?: (ocId: string) => string[];
}

/**
 * 评估交付域本地 `delivery.gateway.deny_chats` 规则（并作为模式 2 关闭工作上下文时的 fail-closed 兜底拦截）：
 *   - 精确 ID（原生 ID / `pw_chat:<id>` / 经别名展开的 `oc_*`）命中即拒；
 *   - `oc_*` 规则支持按已解析群名精确匹配；若为个人 Web 原生会话（`convIds` 无 `oc_*`）且该 `oc_*` 尚未解析出群名，
 *     按 fail-closed 保守拒绝，绝不放任 `oc_*` 规则失效；
 *   - 群名关键字子串或规范化私聊对端名一致即拒；
 *   - 会话名未解析（`chatNameResolved === false` 且规范化真实群名为空）且存在按名称规则（含已解析群名的 `oc_*`）时 fail-closed 返回 true。
 */
export function evaluateLocalGatewayDenyChats(
  denyChats: readonly string[],
  convIds: readonly string[],
  convName: string,
  chatNameResolved: boolean,
  resolvers?: LocalGatewayDenyResolvers,
): boolean {
  const idSet = new Set<string>();
  for (const raw of convIds) {
    const c = raw.trim();
    if (!c) continue;
    idSet.add(c);
    const native = c.startsWith("pw_chat:") ? c.slice("pw_chat:".length) : c;
    if (c.startsWith("pw_chat:")) idSet.add(native);
    else if (/^\d+$/.test(c)) idSet.add(`pw_chat:${c}`);
    if (native && !native.startsWith("oc_")) {
      const openId = resolvers?.resolveOpenId?.(native)?.trim();
      if (openId) idSet.add(openId);
    }
  }
  const hasOpenId = [...idSet].some((id) => id.startsWith("oc_"));
  const trimmedName = convName.trim();
  const normName = realConvName(trimmedName);
  let hasNameRule = false;
  for (const raw of denyChats) {
    const r = raw.trim();
    if (!r) continue;
    if (idSet.has(r)) return true;
    if (r.startsWith("oc_")) {
      const ocNames = (resolvers?.resolveOpenGroupNames?.(r) ?? []).map((n) => realConvName(n)).filter(Boolean);
      if (ocNames.length) {
        hasNameRule = true;
        if (trimmedName && ocNames.some((ocName) => trimmedName === ocName || (normName && normName === ocName))) return true;
      } else if (!hasOpenId) {
        // 个人 Web 原生会话无法确认自身对应的 oc_ ID，且规则 oc_ 尚未解析出群名：fail-closed 拒绝
        return true;
      }
      continue;
    }
    const isIdOnly = r.startsWith("pw_chat:") || /^\d+$/.test(r);
    if (!isIdOnly) hasNameRule = true;
    if (trimmedName) {
      if (trimmedName.includes(r)) return true;
      const normR = realConvName(r);
      if (normR && normName && normName === normR) return true;
    }
  }
  if (!chatNameResolved && !normName && hasNameRule) return true;
  return false;
}

interface PersistedState {
  state: GatewayListenerState;
  logged_in: boolean;
  owner_id: string;
  owner_name: string;
  since: number;
  last_message_at: number | null;
  last_error: string;
}

export interface PersonalWebBridgeHooks {
  onAgentTrigger?: (t: PersonalWebAgentTrigger) => void;
  onNeedsLogin: (reason: string) => void;
  /** 网关推送消息撤回/删除事件（宿主据此清理按话题根绑定的会话） */
  onMessageDeleted?: (ev: { chatId: string; messageId: string }) => void | Promise<void>;
  /** 收到命中排除/静音规则的会话消息（宿主据此退役该会话） */
  onChatDenied?: (ev: { chatId: string }) => void | Promise<void>;
  /** 告警通知钩子（如 oc_ 排除群名无法解析导致 fail-closed 暂停代答） */
  onAlert?: (ev: { key: string; markdown: string; dedupe?: string }) => void;
  /** 仅测试注入：替换默认按 config 构造的网关客户端 */
  gatewayClient?: FeishuGatewayClient;
  watchIntervalMs?: number;
  streamIdleTimeoutMs?: number;
  /** 仅测试注入：时钟源 */
  now?: () => number;
}

export const GATEWAY_ENV_FILENAME = "gateway.env";
const MAX_GATEWAY_ENV_BYTES = 64 * 1024;

export type GatewayTokenSource = "env" | "credential" | "env_file" | "none";
export type GatewayEnvUnsafeKind = "file_type" | "owner" | "mode";

export interface GatewayEnvFileReadResult {
  status: "ok" | "missing" | "unsafe" | "error";
  file: string;
  values: Record<string, string>;
  unsafeKind?: GatewayEnvUnsafeKind;
  error?: string;
}

export interface ResolvedGatewayClientConfig {
  socketPath?: string;
  baseUrl?: string;
  readToken: string;
  replyToken: string;
  readTokenSource: GatewayTokenSource;
  replyTokenSource: GatewayTokenSource;
  envFilePath?: string;
  envFileError?: string;
  envFileUnsafeKind?: GatewayEnvUnsafeKind;
  endpointLabel: string;
}

export function gatewayEnvFilePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), GATEWAY_ENV_FILENAME);
}

export function formatTokenSourceLabel(src: GatewayTokenSource): string {
  switch (src) {
    case "env":
      return "环境变量";
    case "credential":
      return "systemd 凭据";
    case "env_file":
      return "gateway.env";
    case "none":
      return "未配置";
  }
}

/** 解析受限的 KEY=VALUE 凭据文件文本（支持 # 注释、可选 export 前缀、单双引号）。 */
export function parseGatewayEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const body = trimmed.startsWith("export ") ? trimmed.slice("export ".length).trim() : trimmed;
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    if (!ENV_NAME_RE.test(key)) continue;
    const rawVal = body.slice(eq + 1).trim();
    let val = rawVal;
    if (rawVal.length >= 2 && rawVal.startsWith("'") && rawVal.endsWith("'")) {
      val = rawVal.slice(1, -1);
    } else if (rawVal.length >= 2 && rawVal.startsWith('"') && rawVal.endsWith('"')) {
      val = rawVal.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
    }
    if (!val || /[\r\n\0]/.test(val)) continue;
    out[key] = val;
  }
  return out;
}

function formatEnvValue(val: string): string {
  if (/[\r\n\0]/.test(val)) {
    throw new Error("令牌值包含非法控制字符（换行或空字节）");
  }
  if (!val.includes("'")) return `'${val}'`;
  const escaped = val.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$").replace(/`/g, "\\`");
  return `"${escaped}"`;
}

/**
 * 读取 `<data_dir>/gateway.env` 受限凭据文件（单 fd 打开后 `fstatSync` 校验，消除 TOCTOU）。
 */
export function readGatewayEnvFile(dataDir: string): GatewayEnvFileReadResult {
  const file = gatewayEnvFilePath(dataDir);
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(file, openFlags);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { status: "missing", file, values: {} };
    }
    if (code === "ELOOP" || code === "EISDIR") {
      return {
        status: "unsafe",
        file,
        values: {},
        unsafeKind: "file_type",
        error: `${file} 必须是普通文件（拒绝符号链接或目录）`,
      };
    }
    return { status: "error", file, values: {}, error: `无法访问 ${file}：${errMsg(e)}` };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return {
        status: "unsafe",
        file,
        values: {},
        unsafeKind: "file_type",
        error: `${file} 必须是普通文件（拒绝符号链接、目录或特殊文件）`,
      };
    }
    if (st.size > MAX_GATEWAY_ENV_BYTES) {
      return { status: "error", file, values: {}, error: `${file} 体积超过上限（${MAX_GATEWAY_ENV_BYTES} 字节），已拒绝加载` };
    }
    if (process.platform !== "win32") {
      if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
        return {
          status: "unsafe",
          file,
          values: {},
          unsafeKind: "owner",
          error: `${file} 属主与当前运行用户不一致，拒绝加载`,
        };
      }
      const perm = st.mode & 0o777;
      if ((perm & 0o077) !== 0) {
        return {
          status: "unsafe",
          file,
          values: {},
          unsafeKind: "mode",
          error: `${file} 权限过于宽松（当前 ${perm.toString(8).padStart(4, "0")}，必须为 0600），已拒绝加载`,
        };
      }
    }
    const raw = fs.readFileSync(fd, "utf8");
    return { status: "ok", file, values: parseGatewayEnvText(raw) };
  } catch (e) {
    return { status: "error", file, values: {}, error: `读取 ${file} 失败：${errMsg(e)}` };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
  }
}

/** 原子写入 `0600` 权限的 `<data_dir>/gateway.env`（`O_EXCL | O_NOFOLLOW` + 随机临时名 + `fchmodSync`，零宽松权限窗口）。 */
export function writeGatewayEnvFile(dataDir: string, entries: Record<string, string>): string {
  const dir = path.resolve(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = gatewayEnvFilePath(dir);
  try {
    const existing = fs.lstatSync(file);
    if (existing.isSymbolicLink()) throw new Error(`${file} 是符号链接，拒绝覆盖写入`);
    if (!existing.isFile()) throw new Error(`${file} 不是普通文件，拒绝覆盖写入`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }

  const lines = ["# Avatar 个人 Web 网关凭据文件（由 pa delivery web-setup 维护，权限固定 0600，请勿提交到版本库）"];
  for (const [key, rawVal] of Object.entries(entries)) {
    const k = key.trim();
    const v = rawVal.trim();
    if (!ENV_NAME_RE.test(k)) throw new Error(`无效的环境变量名：${key}`);
    if (!v) throw new Error(`环境变量 ${k} 的值不能为空`);
    lines.push(`${k}=${formatEnvValue(v)}`);
  }
  const content = lines.join("\n") + "\n";
  const rand = crypto.randomBytes(6).toString("hex");
  const tmp = path.join(dir, `.${GATEWAY_ENV_FILENAME}.${process.pid}.${Date.now()}.${rand}.tmp`);
  const createFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, createFlags, 0o600);
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  return file;
}

function readSystemdCredential(names: string[], env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.CREDENTIALS_DIRECTORY?.trim();
  if (!dir) return "";
  for (const name of names) {
    try {
      const v = fs.readFileSync(path.join(dir, name), "utf8").trim();
      if (v) return v;
    } catch {
      // absent
    }
  }
  return "";
}

/**
 * 从配置指定的环境变量、systemd LoadCredential 或 `<data_dir>/gateway.env`（0600）解析网关地址与读写分离双令牌。
 * 优先级：显式环境变量 > systemd LoadCredential > `<data_dir>/gateway.env`。
 */
export function resolveGatewayClientConfig(
  gwCfg: GatewayBridgeConfig,
  env: NodeJS.ProcessEnv = process.env,
  opts: { dataDir?: string } = {},
): ResolvedGatewayClientConfig {
  const socketRaw = gwCfg.gateway_socket.trim();
  const urlRaw = gwCfg.gateway_url.trim();
  const socketPath = socketRaw ? path.resolve(expandHome(socketRaw)) : undefined;
  const baseUrl = urlRaw || undefined;
  const readEnvName = gwCfg.read_token_env.trim();
  const replyEnvName = gwCfg.reply_token_env.trim();

  const envFile = opts.dataDir ? readGatewayEnvFile(opts.dataDir) : undefined;
  const envFilePath = envFile?.file;
  const envFileError = envFile && (envFile.status === "unsafe" || envFile.status === "error") ? envFile.error : undefined;
  const envFileUnsafeKind = envFile?.status === "unsafe" ? envFile.unsafeKind : undefined;

  const pickToken = (envName: string, credNames: string[]): { value: string; source: GatewayTokenSource } => {
    const fromEnv = envName ? env[envName]?.trim() : "";
    if (fromEnv) return { value: fromEnv, source: "env" };
    const fromCred = readSystemdCredential(credNames, env);
    if (fromCred) return { value: fromCred, source: "credential" };
    const fromFile = envName && envFile?.status === "ok" ? envFile.values[envName]?.trim() : "";
    if (fromFile) return { value: fromFile, source: "env_file" };
    return { value: "", source: "none" };
  };

  const read = pickToken(readEnvName, ["feishu-gw-read-token", "read-token"]);
  const reply = pickToken(replyEnvName, ["feishu-gw-reply-token", "reply-token"]);

  const endpointLabel = socketPath ? `unix://${socketPath}` : (baseUrl ?? "(未配置)");
  return {
    socketPath,
    baseUrl,
    readToken: read.value,
    replyToken: reply.value,
    readTokenSource: read.source,
    replyTokenSource: reply.source,
    envFilePath,
    envFileError,
    envFileUnsafeKind,
    endpointLabel,
  };
}

export function createGatewayClientForConfig(
  gwCfg: GatewayBridgeConfig,
  env: NodeJS.ProcessEnv = process.env,
  opts: { dataDir?: string } = {},
): FeishuGatewayClient {
  const resolved = resolveGatewayClientConfig(gwCfg, env, opts);
  if (resolved.readToken && resolved.replyToken && resolved.readToken === resolved.replyToken) {
    throw new Error("安全约束违规：read_token 与 reply_token 的值不能相同，请为读写配置不同令牌");
  }
  return new FeishuGatewayClient({
    socketPath: resolved.socketPath,
    baseUrl: resolved.baseUrl,
    readToken: resolved.readToken,
    replyToken: resolved.replyToken,
  });
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isInsideDir(filePath: string, dir: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(filePath));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * 旧版（进程内个人 Web）遗留在 Avatar 侧的会话凭据：
 *   - `files`：仅包含 `cfg.dataDir` 内的普通文件（`feishu-web.json` 及其锁文件），可由 `pa delivery web-logout` 安全自动清理；
 *   - `externalFiles`：位于 `cfg.dataDir` 外的 `PA_FEISHU_WEB_CRED_FILE` 路径（只提示不自动删）；
 *   - `envKeys`：运行环境中仍设置的旧环境变量名。
 */
export function legacyPersonalWebArtifacts(
  cfg: { dataDir: string },
  env: NodeJS.ProcessEnv = process.env,
): { files: string[]; externalFiles: string[]; envKeys: string[] } {
  const suffixes = (f: string) => [f, `${f}.lock`, `${f}.lock.db`, `${f}.lock.db-journal`];
  const localBase = path.join(cfg.dataDir, "feishu-web.json");
  const files = new Set<string>();
  const externalFiles = new Set<string>();

  for (const f of suffixes(localBase)) {
    if (isRegularFile(f)) files.add(f);
  }
  const extRaw = env.PA_FEISHU_WEB_CRED_FILE?.trim();
  if (extRaw) {
    const extResolved = path.resolve(extRaw);
    for (const f of suffixes(extResolved)) {
      if (!isRegularFile(f)) continue;
      if (isInsideDir(f, cfg.dataDir)) files.add(f);
      else externalFiles.add(f);
    }
  }
  const envKeys = ["PA_FEISHU_WEB_KEY", "PA_FEISHU_WEB_CRED_FILE"].filter((k) => !!env[k]?.trim());
  return { files: [...files], externalFiles: [...externalFiles], envKeys };
}

/** 核验网关上报的个人账号与当前工作区的绑定关系，防止指向错误网关实例导致跨账号混库。 */
export function verifyGatewayOwnerForWorkspace(kv: KvStore, ownerId: string): void {
  migratePersonalWebKv(kv);
  const id = ownerId.trim();
  if (!id) return;
  const bound = (kv.get(BOUND_OWNER_KV_KEY) ?? "").trim();
  if (bound && bound !== id) {
    throw new Error(`当前工作区已绑定个人 Web 账号 ${bound}，与网关当前账号 ${id} 不一致，拒绝混入消息（如确需切换账号，请先执行 pa delivery web-unbind）`);
  }
}

/** 解除当前工作区与个人 Web 账号的绑定，并清空本地网关游标、db_epoch、状态与别名缓存（含遗留旧键）。 */
export function unbindPersonalWebAccount(kv: KvStore, onUnbound?: () => void): { previousOwnerId: string } {
  migratePersonalWebKv(kv);
  const previousOwnerId = (kv.get(BOUND_OWNER_KV_KEY) ?? "").trim();
  const keys = [
    BOUND_OWNER_KV_KEY,
    CURSOR_KV_KEY,
    EPOCH_KV_KEY,
    STATE_KV_KEY,
    SENT_REPLY_IDS_KV_KEY,
    LEGACY_SPOKEN_GROUPS_KV_KEY,
    ...LEGACY_PW_KV_MAP.map(([oldKey]) => oldKey),
  ];
  kv.tx(() => {
    for (const k of keys) kv.delete(k);
    kv.deletePrefix("pw.alias.");
    kv.deletePrefix(REPLY_STARTED_PREFIX);
    kv.deletePrefix(LEGACY_REPLY_STARTED_PREFIX);
  });
  onUnbound?.();
  return { previousOwnerId };
}

export interface PersonalWebCheckResult {
  status: "ok" | "warn" | "fail" | "skip";
  detail: string;
  fix: string;
}

export interface PersonalWebInspection {
  personalWeb: PersonalWebCheckResult;
  boundary: PersonalWebCheckResult;
  resolved?: ResolvedGatewayClientConfig;
}

const backtick = (s: string) => "`" + s + "`";

function formatEnvFileFixHint(resolved: ResolvedGatewayClientConfig, envFileLabel: string): string {
  if (!resolved.envFileError) return "";
  if (resolved.envFileUnsafeKind === "mode") {
    return `执行 ${backtick(`chmod 600 ${envFileLabel}`)} 修复权限`;
  }
  if (resolved.envFileUnsafeKind === "file_type") {
    return `移除异常的符号链接/非普通文件 ${backtick(envFileLabel)} 后重新运行 ${backtick("bin/pa delivery web-setup")}`;
  }
  if (resolved.envFileUnsafeKind === "owner") {
    return `核对 ${backtick(envFileLabel)} 文件属主或删除后重新运行 ${backtick("bin/pa delivery web-setup")}`;
  }
  return `检查或重新生成 ${backtick(envFileLabel)}`;
}

/** 检查 `delivery.gateway.deny_chats` 中的 `oc_*` 开放平台群规则是否均可解析群名，避免静默 fail-closed 暂停代答。 */
export async function inspectPersonalWebDenyChats(
  host: PersonalWebHost,
  opts: { timeoutMs?: number } = {},
): Promise<PersonalWebCheckResult> {
  const cfg = host.getConfig();
  const gwCfg = cfg.gateway;
  if (!cfg.deliveryEnabled || !gwCfg.enabled) {
    return { status: "skip", detail: "个人 Web 通道未启用", fix: "" };
  }
  const ocRules = [...new Set(gwCfg.deny_chats.map((r) => r.trim()).filter((r) => r.startsWith("oc_")))];
  if (!ocRules.length) {
    return { status: "skip", detail: "未配置 oc_ 形式的排除群规则", fix: "" };
  }
  const timeoutMs = opts.timeoutMs ?? 3_000;
  const unresolved: string[] = [];
  for (const ocId of ocRules) {
    const known = resolveOpenGroupNames(host.kv, (id) => host.sync?.lookupConvAlias("open_group_name", id) ?? "", ocId);
    if (known.length) continue;
    const live = host.getChatName ? realConvName(await host.getChatName(ocId, { timeoutMs }).catch(() => "")) : "";
    if (live) {
      host.kv.set(`${ALIAS_OPEN_GROUP_PREFIX}${ocId}`, JSON.stringify({ name: live, at: Date.now() }));
      continue;
    }
    unresolved.push(ocId);
  }
  if (unresolved.length) {
    return {
      status: "warn",
      detail: `${backtick("delivery.gateway.deny_chats")} 中有 ${unresolved.length} 条 ${backtick("oc_")} 规则无法解析群名（${unresolved.join("、")}），当前已按 fail-closed 拦截个人 Web 代答`,
      fix: `核对群 ID 是否拼写正确、确认本人或机器人仍在群内且 ${backtick("lark-cli")} 具备 ${backtick("im chats get")} 权限，或改用群名称关键字写入 ${backtick("delivery.gateway.deny_chats")}`,
    };
  }
  return { status: "ok", detail: `已解析全部 ${ocRules.length} 条 oc_ 排除群规则`, fix: "" };
}

/** 个人 Web 令牌隔离边界同步检查（独立于网络探测，供 `doctor` 与 `inspectPersonalWebGateway` 共用）。 */
export function inspectPersonalWebBoundary(
  host: Pick<PersonalWebHost, "getConfig">,
  env: NodeJS.ProcessEnv = process.env,
  preResolved?: ResolvedGatewayClientConfig,
): PersonalWebCheckResult {
  const cfg = host.getConfig();
  const gwCfg = cfg.gateway;
  if (!cfg.deliveryEnabled || !gwCfg.enabled) {
    return { status: "skip", detail: "个人 Web 通道未启用", fix: "" };
  }
  const resolved = preResolved ?? resolveGatewayClientConfig(gwCfg, env, { dataDir: cfg.dataDir });
  const replyEnv = gwCfg.reply_token_env.trim() || "FEISHU_GW_REPLY_TOKEN";
  const envFileLabel = resolved.envFilePath ?? gatewayEnvFilePath(cfg.dataDir);
  if (gwCfg.send_replies) {
    return {
      status: "warn",
      detail: `已开启 delivery.gateway.send_replies：与 Avatar 同 OS 用户运行的 --approve-all worker 可从 /proc/<pid>/environ、$CREDENTIALS_DIRECTORY 或 ${GATEWAY_ENV_FILENAME} 读取 reply_token，在网关 allow_reply=true 时能以本人身份回复消息`,
      fix: `如不需要经个人 Web 自动发送回复，运行 ${backtick("bin/pa delivery web-setup --no-reply")}（或将 ${backtick("delivery.gateway.send_replies")} 设为 false 并移除 ${backtick(replyEnv)}）；如需保留，请将派单 worker 隔离在独立 OS 用户或容器中运行`,
    };
  }
  if (resolved.replyToken) {
    return {
      status: "warn",
      detail: `delivery.gateway.send_replies 已关闭，但 Avatar 仍存在 reply_token（${replyEnv}，来源：${formatTokenSourceLabel(resolved.replyTokenSource)}）：同 OS 用户的 --approve-all worker 仍可读取该令牌并在网关 allow_reply=true 时直接调用回复接口`,
      fix:
        resolved.replyTokenSource === "env_file"
          ? `运行 ${backtick("bin/pa delivery web-setup --no-reply")} 从 ${backtick(envFileLabel)} 中清理 ${backtick(replyEnv)}，仅保留只读令牌`
          : `从 Avatar 运行环境或 systemd LoadCredential 中移除 ${backtick(replyEnv)}（reply-token），仅保留只读令牌`,
    };
  }
  return {
    status: "ok",
    detail: "个人 Web 回复已关闭且未向 Avatar 暴露 reply_token（仅使用只读通道；如需对 read_token 做强隔离，仍建议以独立 OS 用户或容器运行 worker）",
    fix: "",
  };
}

/**
 * 个人 Web 独立网关只读检测（供 `pa doctor` 与 `pa init` 共用）。
 */
export async function inspectPersonalWebGateway(
  host: PersonalWebHost,
  opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<PersonalWebInspection> {
  migratePersonalWebKv(host.kv);
  const cfg = host.getConfig();
  const env = opts.env ?? process.env;
  const timeoutMs = opts.timeoutMs ?? 3_000;
  const gwCfg = cfg.gateway;

  if (!cfg.deliveryEnabled || !gwCfg.enabled) {
    return {
      personalWeb: {
        status: "skip",
        detail: "未启用（当前仅走开放平台长连接与定时采集）",
        fix: `如需在个人会话通过开头 @自己 触发 Agent 并回复消息，请先以独立进程/用户部署 ${backtick("bin/feishu-gateway")}（${backtick("feishu-gateway init")} + ${backtick("login")} + ${backtick("run")}），再运行 ${backtick("bin/pa delivery web-setup")} 自动接入，或手动在 ${backtick("config.yaml")} 中配置 ${backtick("delivery.gateway.gateway_socket")}（或 ${backtick("gateway_url")}）并将 ${backtick("enabled")} 设为 true`,
      },
      boundary: inspectPersonalWebBoundary(host, env),
    };
  }

  const resolved = resolveGatewayClientConfig(gwCfg, env, { dataDir: cfg.dataDir });
  const readEnvRaw = gwCfg.read_token_env.trim();
  const replyEnvRaw = gwCfg.reply_token_env.trim();
  const readEnv = readEnvRaw || "FEISHU_GW_READ_TOKEN";
  const replyEnv = replyEnvRaw || "FEISHU_GW_REPLY_TOKEN";
  const envFileLabel = resolved.envFilePath ?? gatewayEnvFilePath(cfg.dataDir);
  const boundary = inspectPersonalWebBoundary(host, env, resolved);

  if (!resolved.socketPath && !resolved.baseUrl) {
    return {
      personalWeb: {
        status: "fail",
        detail: "已启用个人 Web 通道但未配置网关地址",
        fix: `运行 ${backtick("bin/pa delivery web-setup")} 自动写入，或在 ${backtick("config.yaml")} 中配置 ${backtick("delivery.gateway.gateway_socket")} 或回环 ${backtick("gateway_url")}`,
      },
      boundary,
      resolved,
    };
  }

  if (!resolved.readToken) {
    const fileWarn = resolved.envFileError ? `；且 ${resolved.envFileError}` : "";
    const fileHint = formatEnvFileFixHint(resolved, envFileLabel);
    const prefixHint = fileHint ? `${fileHint}；或` : "";
    const envNameDesc = readEnvRaw
      ? `环境变量 ${readEnv}、systemd 凭据与 ${GATEWAY_ENV_FILENAME} 均未提供有效令牌`
      : `config.yaml 中 read_token_env 为空且 systemd 凭据未提供只读令牌`;
    return {
      personalWeb: {
        status: "fail",
        detail: `缺少网关只读令牌（${envNameDesc}${fileWarn}）`,
        fix: `${prefixHint}单机部署运行 ${backtick("bin/pa delivery web-setup")} 自动配置并同步只读令牌到 ${backtick(envFileLabel)}（或运行 ${backtick("bin/feishu-gateway tokens")} 获取 read_token）；systemd ${backtick("LoadCredential")} 部署请查看 ${backtick("/etc/feishu-gateway/secrets/read-token")} 并在运行 Avatar 前导出环境变量 ${backtick(readEnv)}`,
      },
      boundary,
      resolved,
    };
  }

  if (resolved.replyToken && resolved.readToken === resolved.replyToken) {
    return {
      personalWeb: {
        status: "fail",
        detail: "安全约束违规：read_token 与 reply_token 相同",
        fix: `为 ${backtick(readEnv)} 与 ${backtick(replyEnv)} 配置各自独立的令牌`,
      },
      boundary,
      resolved,
    };
  }

  if (gwCfg.send_replies && !resolved.replyToken) {
    const fileWarn = resolved.envFileError ? `；且 ${resolved.envFileError}` : "";
    const fileHint = formatEnvFileFixHint(resolved, envFileLabel);
    const prefixHint = fileHint ? `${fileHint}；或` : "";
    const replyNameDesc = replyEnvRaw
      ? `${replyEnv} 未在环境变量、systemd 凭据或 ${GATEWAY_ENV_FILENAME} 中配置`
      : `config.yaml 中 reply_token_env 为空且 systemd 凭据未提供回复令牌`;
    return {
      personalWeb: {
        status: "fail",
        detail: `已开启 send_replies 但缺少回复令牌（${replyNameDesc}${fileWarn}）`,
        fix: `${prefixHint}运行 ${backtick("bin/pa delivery web-setup --with-reply")} 同步回复令牌，或在运行 Avatar 前导出 ${backtick(replyEnv)}（文件模式来自 ${backtick("bin/feishu-gateway tokens")}，systemd 部署见 ${backtick("/etc/feishu-gateway/secrets/reply-token")}），或关闭 ${backtick("delivery.gateway.send_replies")}`,
      },
      boundary,
      resolved,
    };
  }

  let client: FeishuGatewayClient;
  try {
    client = createGatewayClientForConfig(gwCfg, env, { dataDir: cfg.dataDir });
  } catch (e) {
    return {
      personalWeb: {
        status: "fail",
        detail: `个人 Web 网关配置无效：${errMsg(e)}`,
        fix: `检查 ${backtick("config.yaml")} 中的 ${backtick("delivery.gateway")} 地址与令牌配置`,
      },
      boundary,
      resolved,
    };
  }

  const tokenSourceDesc = `令牌来源：${formatTokenSourceLabel(resolved.readTokenSource)}`;
  try {
    const st = await client.status({ timeoutMs });
    if (st.owner_id) {
      try {
        verifyGatewayOwnerForWorkspace(host.kv, st.owner_id);
      } catch (e) {
        return {
          personalWeb: {
            status: "fail",
            detail: errMsg(e),
            fix: `确认 ${resolved.endpointLabel} 指向正确的网关实例；如网关已通过 ${backtick("--force-switch-account")} 切换账号，请运行 ${backtick("pa delivery web-unbind")} 解除当前工作区旧绑定`,
          },
          boundary,
          resolved,
        };
      }
    }
    if (st.credential_status === "missing_key") {
      return {
        personalWeb: {
          status: "fail",
          detail: `网关缺少凭据解密密钥（${resolved.endpointLabel}${st.last_error ? `：${st.last_error}` : ""}）`,
          fix: `在网关侧运行 ${backtick("bin/feishu-gateway init")} 生成 0600 密钥文件，或配置 ${backtick("FEISHU_GW_KEY")} / systemd ${backtick("LoadCredential=feishu-gw-key:...")} 并重启网关`,
        },
        boundary,
        resolved,
      };
    }
    if (st.credential_status === "plaintext_rejected" || st.credential_status === "invalid") {
      return {
        personalWeb: {
          status: "fail",
          detail: `网关凭据异常（${st.credential_status}）：${st.last_error || "解密失败"}`,
          fix: `在网关侧核对加密密钥（${backtick("gw.key")} / ${backtick("FEISHU_GW_KEY")} / ${backtick("LoadCredential")}）或重新运行 ${backtick("bin/feishu-gateway login")}`,
        },
        boundary,
        resolved,
      };
    }
    if (!st.logged_in || st.state === "needs_login") {
      return {
        personalWeb: {
          status: "warn",
          detail: `网关在线但尚未登录或会话已失效（${st.last_error || st.credential_status}）`,
          fix: `在网关侧运行 ${backtick("bin/feishu-gateway login")} 使用本人飞书 App 扫码登录`,
        },
        boundary,
        resolved,
      };
    }
    if (gwCfg.agent_trigger && !gwCfg.send_replies) {
      return {
        personalWeb: {
          status: "warn",
          detail: `网关已连接（${st.owner_name || st.owner_id}，${st.state}），已开启个人会话触发 Agent（agent_trigger），但未开启 send_replies，触发后的回复无法发回原会话`,
          fix: `运行 ${backtick("bin/pa delivery web-setup --with-reply")} 开启 ${backtick("send_replies")} 并同步回复令牌，同时在网关 ${backtick("gateway.yaml")} 中显式设置 ${backtick("allow_reply: true")} 并重启网关`,
        },
        boundary,
        resolved,
      };
    }
    if (gwCfg.send_replies && !st.allow_reply) {
      return {
        personalWeb: {
          status: "warn",
          detail: `网关已连接（${st.owner_name || st.owner_id}，${st.state}），但网关侧 allow_reply 为 false，无法发送回复`,
          fix: `如需走个人 Web 发送回复，请在网关 ${backtick("gateway.yaml")} 中显式设置 ${backtick("allow_reply: true")} 并重启网关`,
        },
        boundary,
        resolved,
      };
    }
    if (resolved.envFileError) {
      const fixHint = formatEnvFileFixHint(resolved, envFileLabel);
      return {
        personalWeb: {
          status: "warn",
          detail: `${st.owner_name || st.owner_id}（${resolved.endpointLabel}，${tokenSourceDesc}，状态：${st.state}），但本地凭据文件异常：${resolved.envFileError}`,
          fix: `${fixHint}，或删除不需要的 ${backtick(envFileLabel)}`,
        },
        boundary,
        resolved,
      };
    }
    return {
      personalWeb: {
        status: "ok",
        detail: `${st.owner_name || st.owner_id}（${resolved.endpointLabel}，${tokenSourceDesc}，状态：${st.state}，缓存 seq ${st.latest_seq}）`,
        fix: "",
      },
      boundary,
      resolved,
    };
  } catch (e) {
    if (e instanceof GatewayHttpError && (e.statusCode === 401 || e.statusCode === 403)) {
      return {
        personalWeb: {
          status: "fail",
          detail: `网关鉴权失败（${e.code}，${tokenSourceDesc}）：${e.message}`,
          fix: `运行 ${backtick("bin/pa delivery web-setup")} 同步最新 read_token，或核对 ${backtick(readEnv)} 是否与网关当前生效的 read_token 一致（文件模式运行 ${backtick("bin/feishu-gateway tokens")}，systemd ${backtick("LoadCredential")} 部署请核对 ${backtick("/etc/feishu-gateway/secrets/read-token")}）`,
        },
        boundary,
        resolved,
      };
    }
    return {
      personalWeb: {
        status: "warn",
        detail: `无法连接到个人 Web 网关 ${resolved.endpointLabel}（${tokenSourceDesc}）：${errMsg(e)}`,
        fix: `确认独立网关正在运行（${backtick("bin/feishu-gateway run")}）且当前用户对 socket 有访问权限`,
      },
      boundary,
      resolved,
    };
  }
}

export class PersonalWebBridge {
  private readonly host: PersonalWebHost;
  private readonly hooks: PersonalWebBridgeHooks;
  private stopCtrl: AbortController | undefined;
  private readonly seenTriggerMsgIds = new Set<string>();
  private readonly sentReplyMsgIds = new Set<string>();
  private readonly pendingReplies = new Map<string, { chatId: string; text: string; expiresAt: number }>();
  private readonly openGroupInflight = new Map<string, Promise<void>>();
  private readonly openGroupFailedAt = new Map<string, number>();
  private lastMsgPersistedAt = 0;
  private state: PersistedState;

  constructor(host: PersonalWebHost, hooks: PersonalWebBridgeHooks) {
    this.host = host;
    this.hooks = hooks;
    migratePersonalWebKv(host.kv);
    this.loadSentReplyIds();
    const saved = this.loadSavedState();
    this.state = saved ?? {
      state: "idle",
      logged_in: false,
      owner_id: "",
      owner_name: "",
      since: 0,
      last_message_at: null,
      last_error: "",
    };
  }

  private get kv(): KvStore {
    return this.host.kv;
  }

  private get cfg(): PersonalWebHostConfig {
    return this.host.getConfig();
  }

  private getClient(): FeishuGatewayClient {
    if (this.hooks.gatewayClient) return this.hooks.gatewayClient;
    return createGatewayClientForConfig(this.cfg.gateway, process.env, { dataDir: this.cfg.dataDir });
  }

  cursor(): number {
    const raw = this.kv.get(CURSOR_KV_KEY);
    const n = raw ? Number.parseInt(raw, 10) : 0;
    return Number.isFinite(n) && n >= 0 ? n : 0;
  }

  private setCursor(seq: number): void {
    if (!Number.isFinite(seq) || seq < 0) return;
    if (seq > this.cursor()) {
      this.kv.set(CURSOR_KV_KEY, String(Math.floor(seq)));
    }
  }

  private resetCursor(seq = 0): void {
    this.kv.set(CURSOR_KV_KEY, String(Math.max(0, Math.floor(seq))));
  }

  private loadSavedState(): PersistedState | undefined {
    const raw = this.kv.get(STATE_KV_KEY);
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as PersistedState;
    } catch {
      return undefined;
    }
  }

  private persistState(patch: Partial<PersistedState>): void {
    this.state = { ...this.state, ...patch };
    try {
      this.kv.set(STATE_KV_KEY, JSON.stringify(this.state));
    } catch {
      // ignore storage errors while reporting state
    }
  }

  status(): PersonalWebStatus {
    const saved = this.loadSavedState() ?? this.state;
    const enabled = this.cfg.deliveryEnabled && this.cfg.gateway.enabled;
    if (!enabled) {
      return {
        enabled: false,
        logged_in: false,
        state: "idle",
        owner_id: saved.owner_id,
        owner_name: saved.owner_name,
        last_message_at: saved.last_message_at,
        last_error: "",
      };
    }
    return {
      enabled: true,
      logged_in: saved.logged_in,
      state: saved.state,
      owner_id: saved.owner_id,
      owner_name: saved.owner_name,
      last_message_at: saved.last_message_at,
      last_error: saved.last_error,
    };
  }

  /** 启动网关 SSE 订阅循环（异步后台运行，不阻塞常驻进程启动）。 */
  start(): { stop(): void } {
    if (!this.cfg.deliveryEnabled || !this.cfg.gateway.enabled) return { stop: () => undefined };
    this.stop();
    const ctrl = new AbortController();
    this.stopCtrl = ctrl;
    void this.runSupervisor(ctrl.signal);
    return { stop: () => this.stop() };
  }

  stop(): void {
    this.stopCtrl?.abort();
    this.stopCtrl = undefined;
  }

  private async runSupervisor(signal: AbortSignal): Promise<void> {
    const watchMs = this.hooks.watchIntervalMs ?? WATCH_INTERVAL_MS;
    let reconnectDelayMs = 1_000;
    let everConnected = false;
    let notifiedNeedsLogin = false;

    const applyGatewayStatus = (st: GatewayStatus) => {
      if (st.owner_id) {
        verifyGatewayOwnerForWorkspace(this.kv, st.owner_id);
        if (!this.kv.get(BOUND_OWNER_KV_KEY)) {
          this.kv.set(BOUND_OWNER_KV_KEY, st.owner_id);
        }
      }
      if (st.state === "listening") {
        notifiedNeedsLogin = false;
        everConnected = true;
      }
      const ownerChanged = !!st.owner_id && !!this.state.owner_id && st.owner_id !== this.state.owner_id;
      this.persistState({
        state: st.state,
        logged_in: st.logged_in,
        owner_id: st.owner_id || this.state.owner_id,
        owner_name: ownerChanged ? st.owner_name : st.owner_name || this.state.owner_name,
        since: st.since || Date.now(),
        last_message_at: ownerChanged ? st.last_message_at : (st.last_message_at ?? this.state.last_message_at),
        last_error: st.state === "listening" || st.state === "stopped" ? "" : st.last_error,
      });
      if (st.state === "needs_login" && !notifiedNeedsLogin) {
        notifiedNeedsLogin = true;
        this.hooks.onNeedsLogin(st.last_error || "个人 Web 网关会话已失效，请在网关侧运行 `feishu-gateway login` 重新扫码");
      }
    };

    while (!signal.aborted) {
      await this.refreshOpenGroupDenyNames(signal).catch(() => undefined);
      let client: FeishuGatewayClient;
      try {
        client = this.getClient();
      } catch (err) {
        const msg = errMsg(err);
        this.persistState({ state: "needs_login", logged_in: false, since: Date.now(), last_error: msg });
        if (!notifiedNeedsLogin) {
          notifiedNeedsLogin = true;
          this.hooks.onNeedsLogin(msg);
        }
        await waitAbortable(watchMs, signal);
        continue;
      }

      if (!this.hooks.gatewayClient) {
        const resolved = resolveGatewayClientConfig(this.cfg.gateway, process.env, { dataDir: this.cfg.dataDir });
        if (!resolved.readToken) {
          const extra = resolved.envFileError ? `；${resolved.envFileError}` : "";
          const msg = `缺少网关只读令牌（请运行 pa delivery web-setup，或设置环境变量 ${this.cfg.gateway.read_token_env || "FEISHU_GW_READ_TOKEN"} / systemd LoadCredential${extra}）`;
          this.persistState({ state: "needs_login", logged_in: false, since: Date.now(), last_error: msg });
          if (!notifiedNeedsLogin) {
            notifiedNeedsLogin = true;
            this.hooks.onNeedsLogin(msg);
          }
          await waitAbortable(watchMs, signal);
          continue;
        }
      }

      const streamCtrl = new AbortController();
      const onOuterAbort = () => streamCtrl.abort();
      signal.addEventListener("abort", onOuterAbort, { once: true });
      let accountMismatch = false;
      let cursorResetReconnect = false;

      try {
        if (!everConnected) {
          this.persistState({ state: "connecting", since: Date.now(), last_error: "" });
        }
        await client.streamEvents({
          after: this.cursor(),
          signal: streamCtrl.signal,
          idleTimeoutMs: this.hooks.streamIdleTimeoutMs,
          onStatus: (st) => {
            try {
              applyGatewayStatus(st);
              reconnectDelayMs = 1_000;
              const savedEpoch = this.kv.get(EPOCH_KV_KEY) ?? "";
              if (st.db_epoch && savedEpoch && savedEpoch !== st.db_epoch) {
                log("warn", "网关事件库实例已变化（网关数据库被重建），重置本地游标并重新订阅", {
                  local_cursor: this.cursor(),
                  saved_epoch: savedEpoch,
                  gateway_epoch: st.db_epoch,
                });
                this.resetCursor(0);
                this.kv.set(EPOCH_KV_KEY, st.db_epoch);
                cursorResetReconnect = true;
                streamCtrl.abort();
                return;
              }
              if (st.db_epoch && !savedEpoch) this.kv.set(EPOCH_KV_KEY, st.db_epoch);
              if (this.cursor() > st.latest_seq) {
                log("warn", "检测到网关事件游标回退（网关数据库可能已重建），重置本地游标并重新订阅", {
                  local_cursor: this.cursor(),
                  gateway_latest_seq: st.latest_seq,
                });
                this.resetCursor(0);
                cursorResetReconnect = true;
                streamCtrl.abort();
              }
            } catch (err) {
              accountMismatch = true;
              const msg = errMsg(err);
              this.persistState({ state: "needs_login", logged_in: false, since: Date.now(), last_error: msg });
              if (!notifiedNeedsLogin) {
                notifiedNeedsLogin = true;
                this.hooks.onNeedsLogin(msg);
              }
              streamCtrl.abort();
            }
          },
          onGap: (gap) => {
            log("warn", "个人 Web 网关缓存已滚动淘汰或重置", {
              after: gap.after,
              min_seq: gap.min_seq,
              latest_seq: gap.latest_seq,
            });
            if (gap.after > gap.latest_seq) {
              this.resetCursor(0);
            }
          },
          onEvent: async (ev) => {
            if (ev.kind === "message" && ev.message.ownerId) {
              try {
                verifyGatewayOwnerForWorkspace(this.kv, ev.message.ownerId);
              } catch (err) {
                accountMismatch = true;
                const msg = errMsg(err);
                this.persistState({ state: "needs_login", logged_in: false, since: Date.now(), last_error: msg });
                if (!notifiedNeedsLogin) {
                  notifiedNeedsLogin = true;
                  this.hooks.onNeedsLogin(msg);
                }
                streamCtrl.abort();
                return;
              }
            }
            await this.handleGatewayEvent(ev);
            this.setCursor(ev.seq);
            reconnectDelayMs = 1_000;
          },
        });
      } catch (err) {
        if (signal.aborted) return;
        const msg = errMsg(err);
        if (err instanceof GatewayHttpError && (err.statusCode === 401 || err.statusCode === 403)) {
          this.persistState({
            state: "needs_login",
            logged_in: false,
            since: Date.now(),
            last_error: `网关鉴权失败（${err.code}）：${msg}`,
          });
          if (!notifiedNeedsLogin) {
            notifiedNeedsLogin = true;
            this.hooks.onNeedsLogin(`个人 Web 网关鉴权失败：${msg}`);
          }
          await waitAbortable(Math.max(watchMs, 5_000), signal);
        } else {
          this.persistState({
            state: "reconnecting",
            since: Date.now(),
            last_error: `连接个人 Web 网关失败：${msg}`,
          });
          await waitAbortable(reconnectDelayMs, signal);
          reconnectDelayMs = Math.min(reconnectDelayMs * 2, 15_000);
        }
      } finally {
        signal.removeEventListener("abort", onOuterAbort);
      }

      if (cursorResetReconnect && !signal.aborted) {
        continue;
      }
      if (accountMismatch && !signal.aborted) {
        await waitAbortable(Math.max(watchMs, 5_000), signal);
      }
    }
    this.persistState({ state: "stopped", since: Date.now(), last_error: "" });
  }

  /** 核验会话是否被排除或静音（优先经宿主 sync，未注入时回退本地 deny_chats 并对未解析群名 fail-closed）。 */
  isDeniedChat(chatId: string, chatName: string, chatNameResolved = true): boolean {
    const ids = [chatId, `pw_chat:${chatId}`];
    if (this.host.sync) return this.host.sync.isConvDenied(ids, chatName, chatNameResolved);
    return evaluateLocalGatewayDenyChats(this.cfg.gateway.deny_chats, ids, chatName, chatNameResolved, {
      resolveOpenGroupNames: (ocId) => this.resolveOpenGroupNamesFor(ocId),
    });
  }

  /** 综合传入会话名与当前已知真实会话名核验排除/静音规则（防占位名 TOCTOU 漏检）。 */
  isChatDeniedWithKnownName(chatId: string, convName = ""): boolean {
    if (this.isDeniedChat(chatId, convName, true)) return true;
    const known = this.knownChatName(chatId);
    return !!known && known !== convName && this.isDeniedChat(chatId, known, true);
  }

  private resolveOpenGroupNamesFor(ocId: string): string[] {
    return resolveOpenGroupNames(this.kv, (id) => this.host.sync?.lookupConvAlias("open_group_name", id) ?? "", ocId);
  }

  private needsOcDenyRefresh(): boolean {
    const now = (this.hooks.now ?? Date.now)();
    for (const raw of this.cfg.gateway.deny_chats) {
      const ocId = raw.trim();
      if (!ocId.startsWith("oc_")) continue;
      if (this.openGroupInflight.has(ocId)) return true;
      const cached = readCachedOpenGroup(this.kv, ocId);
      const fresh = Boolean(cached && now - cached.at < OPEN_GROUP_CACHE_TTL_MS);
      if (fresh) continue;
      const failedAt = this.openGroupFailedAt.get(ocId) ?? 0;
      if (now - failedAt >= OPEN_GROUP_FAIL_COOLDOWN_MS) return true;
    }
    return false;
  }

  /**
   * 预解析并按 TTL（10 分钟）刷新 `delivery.gateway.deny_chats` 中的 `oc_*` 群名至本地 kv（`pw.alias.open_group.*`）。
   * 按 `ocId` 合并并发请求（不绑定单一调用方的 AbortSignal），避免并发抢占冷却导致误判 fail-closed / 死信；
   * 临时失败保留上次已知群名并设 60s 退避，从未解析成功时交由 fail-closed 兜底拒绝。
   */
  async refreshOpenGroupDenyNames(signal?: AbortSignal): Promise<void> {
    const ocRules = [...new Set(this.cfg.gateway.deny_chats.map((r) => r.trim()).filter((r) => r.startsWith("oc_")))];
    if (!ocRules.length) return;
    const nowFn = this.hooks.now ?? Date.now;
    const waits: Promise<void>[] = [];
    for (const ocId of ocRules) {
      let inflight = this.openGroupInflight.get(ocId);
      if (!inflight) {
        const now = nowFn();
        const cached = readCachedOpenGroup(this.kv, ocId);
        if (cached && now - cached.at < OPEN_GROUP_CACHE_TTL_MS) continue;
        const failedAt = this.openGroupFailedAt.get(ocId) ?? 0;
        if (now - failedAt < OPEN_GROUP_FAIL_COOLDOWN_MS) continue;
        inflight = (async () => {
          const name = this.host.getChatName ? realConvName(await this.host.getChatName(ocId).catch(() => "")) : "";
          const doneAt = nowFn();
          try {
            if (name) {
              this.kv.set(`${ALIAS_OPEN_GROUP_PREFIX}${ocId}`, JSON.stringify({ name, at: doneAt }));
              this.openGroupFailedAt.delete(ocId);
            } else {
              this.openGroupFailedAt.set(ocId, doneAt);
              if (!this.resolveOpenGroupNamesFor(ocId).length) {
                log("warn", "无法解析 delivery.gateway.deny_chats 中的 oc_ 群名，已按 fail-closed 拦截个人 Web 代答", {
                  open_chat_id: ocId,
                });
                const day = new Intl.DateTimeFormat("en-CA", { timeZone: this.cfg.timezone }).format(new Date(doneAt));
                const ocHash = crypto.createHash("sha256").update(ocId).digest("hex").slice(0, 12);
                const alertFn = this.hooks.onAlert ?? this.host.onAlert;
                alertFn?.({
                  key: `pw.deny_oc_unresolved:${ocId}`,
                  markdown: `⚠️ \`delivery.gateway.deny_chats\` 中的群 ID \`${ocId}\` 无法解析群名，为防误答敏感群当前已按 fail-closed 暂停个人 Web 代答。\n请核对群 ID 是否有效、确认账号或机器人仍在群内且 \`lark-cli\` 具备 \`im chats get\` 权限，或改用群名称关键字写入配置；可运行 \`pa doctor\` 查看详情。`,
                  dedupe: `pw-deny-oc:${day}:${ocHash}`,
                });
              }
            }
          } catch {
            // 停机关闭数据库时忽略脱钩后台写入，避免未捕获拒绝
          }
        })().finally(() => {
          if (this.openGroupInflight.get(ocId) === inflight) this.openGroupInflight.delete(ocId);
        });
        this.openGroupInflight.set(ocId, inflight);
      }
      waits.push(inflight);
    }
    if (!waits.length) return;
    const all = Promise.all(waits).then(() => undefined);
    if (!signal) {
      await all;
      return;
    }
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const onAbort = () => resolve();
      signal.addEventListener("abort", onAbort, { once: true });
      all.finally(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      });
    });
  }

  /** 合并本地 delivery.gateway.deny_chats 与工作上下文排除/静音规则，交给网关发送前实时二次核验。 */
  private clientDenyRules(): { rules: string[]; exactNames: string[] } {
    const rules = new Set<string>();
    const exactNames = new Set<string>();
    for (const raw of this.cfg.gateway.deny_chats) {
      const r = raw.trim();
      if (!r) continue;
      if (r.startsWith("oc_")) {
        for (const ocName of this.resolveOpenGroupNamesFor(r)) exactNames.add(ocName);
      } else {
        rules.add(r);
      }
    }
    const ctxRules = this.host.sync?.convDenyRules() ?? { rules: [], exactNames: [] };
    for (const r of ctxRules.rules) if (r.trim()) rules.add(r.trim());
    for (const n of ctxRules.exactNames) if (n.trim()) exactNames.add(n.trim());
    return {
      rules: [...rules].filter((r) => r.length <= MAX_CLIENT_DENY_RULE_LEN).slice(0, MAX_CLIENT_DENY_RULES),
      exactNames: [...exactNames].filter((r) => r.length <= MAX_CLIENT_DENY_RULE_LEN).slice(0, MAX_CLIENT_DENY_RULES),
    };
  }

  /** 解析个人 Web 会话已知真实名称（优先实时返回名，次选本地 kv 与宿主只读别名）。 */
  private knownChatName(chatId: string, liveName = ""): string {
    const live = liveName.trim();
    if (live) return live;
    return this.kv.get(`${ALIAS_CHAT_NAME_PREFIX}${chatId}`) || this.host.sync?.lookupConvAlias("chat_name", chatId) || "";
  }

  private knownActorName(actorId: string): string {
    if (!actorId) return "";
    return this.kv.get(`${ALIAS_ACTOR_PREFIX}${actorId}`) || this.host.sync?.lookupConvAlias("actor", actorId) || "";
  }

  private loadSentReplyIds(): void {
    const raw = this.kv.get(SENT_REPLY_IDS_KV_KEY);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const item of parsed.slice(-MAX_SENT_REPLY_IDS)) {
        if (typeof item === "string" && item.trim()) this.sentReplyMsgIds.add(item.trim());
      }
    } catch {
      // 忽略损坏的历史记录
    }
  }

  private recordSentReplyId(replyId: string): void {
    const id = replyId.trim();
    if (!id) return;
    if (this.sentReplyMsgIds.has(id)) {
      this.sentReplyMsgIds.delete(id);
    }
    this.sentReplyMsgIds.add(id);
    while (this.sentReplyMsgIds.size > MAX_SENT_REPLY_IDS) {
      const oldest = this.sentReplyMsgIds.values().next().value;
      if (oldest === undefined) break;
      this.sentReplyMsgIds.delete(oldest);
    }
    try {
      this.kv.set(SENT_REPLY_IDS_KV_KEY, JSON.stringify([...this.sentReplyMsgIds]));
    } catch {
      // 停机关闭数据库时忽略
    }
  }

  /**
   * 过滤 Avatar 自己经个人 Web 网关发出的回复回流（防以 /do /dev /debug /review 开头自触发）：
   *   1. 持久化 `pw.sent_reply_ids` 精确匹配 `replyId`（跨重启有效）；
   *   2. 在途 `pendingReplies` 精确匹配 `(chat_id, normalized text)`（覆盖 SSE 回流早于 HTTP 响应返回的竞态）；
   *   3. 本人消息末尾携带标准代答分隔线与免责尾标（纵深兜底富文本渲染后的竞态回流）。
   */
  private isOwnEchoedReply(msg: GatewayMessagePayload, isMe: boolean, nowMs: number): "reply_id" | "disclaimer" | "pending" | undefined {
    if (this.sentReplyMsgIds.has(msg.id)) return "reply_id";
    if (!isMe) return undefined;
    if (hasTrailingPwDisclaimer(msg.text)) return "disclaimer";
    if (this.pendingReplies.size > 0) {
      const fp = normalizeReplyFingerprint(msg.text);
      for (const [cid, entry] of this.pendingReplies) {
        if (entry.expiresAt < nowMs) {
          this.pendingReplies.delete(cid);
          continue;
        }
        if (entry.chatId === msg.conversationId && entry.text === fp) {
          return "pending";
        }
      }
    }
    return undefined;
  }

  private recordTriggeredMsgId(id: string): void {
    this.seenTriggerMsgIds.add(id);
    if (this.seenTriggerMsgIds.size > MAX_SEEN_TRIGGER_IDS) {
      const oldest = this.seenTriggerMsgIds.values().next().value;
      if (oldest !== undefined) this.seenTriggerMsgIds.delete(oldest);
    }
  }

  private cacheChatName(chatId: string, name: string, chatType?: "group" | "p2p" | "bot" | "other"): void {
    const normalized = realConvName(name);
    if (!normalized) return;
    const kvKey = `${ALIAS_CHAT_NAME_PREFIX}${chatId}`;
    if (this.kv.get(kvKey) !== normalized) {
      this.kv.set(kvKey, normalized);
    }
    this.host.sync?.recordConvAlias({ chatId, name: normalized, chatType });
  }

  /** 处理单条来自独立网关的事件（仅用于 IM 实时 Agent 触发与按话题根精准清理，绝不写入工作上下文）。 */
  async handleGatewayEvent(ev: GatewayEvent): Promise<void> {
    if (ev.kind === "delete") {
      if (ev.chat_id && ev.message_id && this.hooks.onMessageDeleted) {
        try {
          void Promise.resolve(this.hooks.onMessageDeleted({ chatId: ev.chat_id, messageId: ev.message_id })).catch(() => undefined);
        } catch {
          // 忽略同步回调异常
        }
      }
      return;
    }
    if (ev.kind !== "message") return;
    if (this.needsOcDenyRefresh()) await this.refreshOpenGroupDenyNames();
    this.handleGatewayMessage(ev.message);
  }

  /** 校验单条来自独立网关的消息是否满足 Agent 触发条件。 */
  handleGatewayMessage(msg: GatewayMessagePayload): void {
    const text = msg.text.trim();
    if (!text) return;

    const ownerId = msg.ownerId || this.state.owner_id;
    const isMe = !!ownerId && msg.actorId === ownerId;
    const unresolved = msg.chatNameResolved === false && !msg.chatName.trim();
    const rawChatName = unresolved ? "" : this.knownChatName(msg.conversationId, msg.chatName);
    const dmPeerName =
      !rawChatName && msg.chatNameResolved !== false && msg.conversationKind === "dm" && !isMe
        ? this.knownActorName(msg.actorId)
        : "";
    const chatName = rawChatName || dmPeerName;
    if (chatName) {
      this.cacheChatName(msg.conversationId, chatName, msg.conversationKind === "dm" ? "p2p" : "group");
    }

    if (this.isDeniedChat(msg.conversationId, chatName, !unresolved)) {
      if (this.hooks.onChatDenied) {
        try {
          void Promise.resolve(this.hooks.onChatDenied({ chatId: msg.conversationId })).catch(() => undefined);
        } catch {
          // 忽略同步回调异常
        }
      }
      if (!chatName && unresolved) {
        log("warn", "个人 Web 网关未能解析会话名，无法核对按名称的排除规则，已丢弃", {
          chat_id: msg.conversationId,
          message_id: msg.id,
        });
      }
      return;
    }

    const nowMs = (this.hooks.now ?? Date.now)();
    this.state = { ...this.state, last_message_at: nowMs };
    if (nowMs < this.lastMsgPersistedAt || nowMs - this.lastMsgPersistedAt >= LAST_MSG_PERSIST_INTERVAL_MS) {
      this.lastMsgPersistedAt = nowMs;
      this.persistState({ last_message_at: nowMs });
    }

    const gwCfg = this.cfg.gateway;
    const isHuman = msg.senderType === GATEWAY_USER_SENDER_TYPE;
    if (!this.cfg.deliveryEnabled || !gwCfg.agent_trigger || !isHuman) return;
    if (msg.conversationKind !== "dm" && msg.conversationKind !== "group") return;
    if (this.seenTriggerMsgIds.has(msg.id)) return;
    const echoReason = this.isOwnEchoedReply(msg, isMe, nowMs);
    if (echoReason) {
      this.recordTriggeredMsgId(msg.id);
      if (echoReason !== "reply_id") {
        log("info", "已跳过疑似 Avatar 自身个人 Web 回复回流（防自触发）", {
          chat_id: msg.conversationId,
          message_id: msg.id,
          reason: echoReason,
        });
      }
      return;
    }

    const freshEnough = Number.isFinite(msg.createdAtMs) && msg.createdAtMs > 0 && nowMs - msg.createdAtMs <= MAX_AGENT_TRIGGER_AGE_MS;
    if (!freshEnough) return;

    const ownerName = msg.ownerName || this.state.owner_name || "我";
    const matched = matchPersonalWebAgentTrigger(msg.text, msg.mentions, ownerId, isMe);
    if (!matched) return;

    const conv = `pw_chat:${msg.conversationId}`;
    const actorName = isMe
      ? ownerName
      : msg.conversationKind === "dm" && isRealConvName(chatName)
        ? chatName
        : this.knownActorName(msg.actorId) || msg.actorId;
    const convName =
      chatName || (msg.conversationKind === "dm" ? `私聊：${isMe ? "本人" : actorName}` : `群聊(${msg.conversationId.slice(-6)})`);

    this.recordTriggeredMsgId(msg.id);
    this.hooks.onAgentTrigger?.({
      trigger_kind: matched.trigger_kind,
      prompt: matched.prompt,
      raw_text: text.slice(0, 4000),
      conv,
      conv_name: convName,
      conversation_kind: msg.conversationKind,
      chat_id: msg.conversationId,
      message_id: msg.id,
      root_id: msg.rootId || msg.id,
      actor_id: msg.actorId,
      actor_name: actorName,
      is_me: isMe,
      anchor: {
        id: msg.id,
        conversationId: msg.conversationId,
        rootId: msg.rootId,
        parentId: msg.parentId,
        threadId: msg.threadId,
        position: msg.position,
        createdAtMs: msg.createdAtMs,
      },
    });
  }

  /** 为个人 Web 触发的 Agent 按需经网关只读接口拉取并格式化最近会话背景（纯内存读取；支持按 sinceMs + sinceIds 增量过滤，主窗口上限 12，始终保留显式引用消息）。 */
  async readRecentContext(
    opts: {
      conv: string;
      conv_name: string;
      exclude_obs_id?: string;
      anchor?: GatewayAnchor;
      sinceMs?: number;
      sinceIds?: readonly string[];
      onLatestMs?: (ms: number, ids?: string[]) => void;
    },
    signal?: AbortSignal,
  ): Promise<string> {
    const nativeChatId = opts.anchor?.conversationId || (opts.conv.startsWith("pw_chat:") ? opts.conv.slice("pw_chat:".length) : "");
    const effectiveConvName = isRealConvName(opts.conv_name)
      ? opts.conv_name
      : (nativeChatId ? this.knownChatName(nativeChatId) : "") || opts.conv_name;
    if (nativeChatId && this.isChatDeniedWithKnownName(nativeChatId, effectiveConvName)) return "";
    if (!opts.anchor) return "";

    let client: FeishuGatewayClient;
    try {
      client = this.getClient();
    } catch {
      return "";
    }
    try {
      const parentId = (opts.anchor.parentId ?? "").trim();
      const rootId = (opts.anchor.rootId ?? "").trim();
      const anchorId = (opts.anchor.id ?? "").trim();
      const quotedCandidate = parentId || rootId;
      const quotedId = quotedCandidate && quotedCandidate !== anchorId ? quotedCandidate : "";
      const isThread = Boolean(opts.anchor.threadId?.trim() || (rootId && rootId !== anchorId));
      const threadLimit = Math.max(0, Math.floor(this.cfg.threadContextLimit ?? 30));
      const maxContextLines = isThread ? threadLimit : Math.min(MAIN_WINDOW_CONTEXT_LIMIT, threadLimit);
      const anchorTs = typeof opts.anchor.createdAtMs === "number" && Number.isFinite(opts.anchor.createdAtMs) && opts.anchor.createdAtMs > 0
        ? opts.anchor.createdAtMs
        : 0;
      if (maxContextLines <= 0 && !quotedId) {
        if (anchorTs > 0) opts.onLatestMs?.(anchorTs, anchorId ? [anchorId] : []);
        return "";
      }
      const fetchLimit = Math.max(15, maxContextLines + 3);
      const resp = await client.readContext({ anchor: opts.anchor, limit: fetchLimit }, signal);
      if (resp.owner_id) {
        verifyGatewayOwnerForWorkspace(this.kv, resp.owner_id);
      }
      if (!resp.messages.length) {
        if (anchorTs > 0) opts.onLatestMs?.(anchorTs, anchorId ? [anchorId] : []);
        return "";
      }
      const ownerId = resp.owner_id || this.state.owner_id;
      const ownerName = resp.owner_name || this.state.owner_name || "我";
      const liveRespChatName = realConvName(resp.chat_name);
      let resolvedConvName = liveRespChatName ? resp.chat_name.trim() : effectiveConvName;
      if (nativeChatId && liveRespChatName) {
        this.cacheChatName(nativeChatId, liveRespChatName);
      }
      let anyUnresolvedName = false;
      for (const m of resp.messages) {
        const msgUnresolved = m.chatNameResolved === false && !m.chatName.trim();
        if (msgUnresolved) anyUnresolvedName = true;
        const isPeerDm = m.conversationKind === "dm" && (!ownerId || m.actorId !== ownerId);
        const peerAlias = isPeerDm ? this.knownActorName(m.actorId) : "";
        const candidate = msgUnresolved ? peerAlias : this.knownChatName(m.conversationId, m.chatName) || peerAlias;
        const real = realConvName(candidate);
        if (real) {
          if (!realConvName(resolvedConvName)) resolvedConvName = candidate;
          this.cacheChatName(m.conversationId, real, m.conversationKind === "dm" ? "p2p" : "group");
        }
        if (this.isDeniedChat(m.conversationId, candidate || (msgUnresolved ? "" : resolvedConvName), !msgUnresolved)) {
          return "";
        }
      }
      if (nativeChatId && this.isChatDeniedWithKnownName(nativeChatId, resolvedConvName)) return "";
      if (anyUnresolvedName && !liveRespChatName && this.isDeniedChat(nativeChatId || opts.conv, "", false)) return "";
      const excludeMsgId = opts.exclude_obs_id?.startsWith("pw:") ? opts.exclude_obs_id.slice("pw:".length) : (opts.exclude_obs_id ?? "");
      const fmt = new Intl.DateTimeFormat("zh-CN", {
        timeZone: this.cfg.timezone,
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
      const sinceMs = typeof opts.sinceMs === "number" && Number.isFinite(opts.sinceMs) && opts.sinceMs > 0 ? opts.sinceMs : 0;
      const seenIdSet = new Set((opts.sinceIds ?? []).map((id) => id.trim()).filter(Boolean));
      const ordered = [...resp.messages].sort(
        (a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0) || (a.position || 0) - (b.position || 0),
      );
      let latestMs = anchorTs;
      const latestIdSet = new Set<string>(anchorTs > 0 && anchorId ? [anchorId] : []);
      const visibleMsgs: Array<{ id: string; line: string }> = [];
      for (const m of ordered) {
        const text = m.text.trim();
        if (!m.id || !text || m.id === excludeMsgId) continue;
        const msgChatName = this.knownChatName(m.conversationId, m.chatName || resolvedConvName);
        if (this.isDeniedChat(m.conversationId, msgChatName, true)) continue;
        const msgTs = typeof m.createdAtMs === "number" && Number.isFinite(m.createdAtMs) && m.createdAtMs > 0 ? m.createdAtMs : 0;
        const isQuoted = !!quotedId && m.id === quotedId;
        if (maxContextLines > 0 && msgTs > 0) {
          if (msgTs > latestMs) {
            latestMs = msgTs;
            latestIdSet.clear();
            latestIdSet.add(m.id);
          } else if (msgTs === latestMs) {
            latestIdSet.add(m.id);
          }
        }
        if (maxContextLines <= 0 && !isQuoted) continue;
        // 网关 createdAtMs 为秒级精度：仅跳过严格早于 sinceMs 的消息，或同秒且已出现在 sinceIds 中的消息
        if (sinceMs > 0 && !isQuoted && (msgTs < sinceMs || (msgTs === sinceMs && seenIdSet.has(m.id)))) continue;
        const isMe = !!ownerId && m.actorId === ownerId;
        const displayName = msgChatName || resolvedConvName;
        const actorName = isMe
          ? ownerName
          : m.conversationKind === "dm" && isRealConvName(displayName)
            ? displayName
            : this.knownActorName(m.actorId) || m.actorId;
        visibleMsgs.push({
          id: m.id,
          line: `[${fmt.format(new Date(m.createdAtMs || Date.now()))}] {{QUOTE_TAG}}${isMe ? "【我】" : actorName}: ${truncate(text, 300)}`,
        });
      }
      if (latestMs > 0) opts.onLatestMs?.(latestMs, [...latestIdSet]);
      const formatted = visibleMsgs.map((m) => {
        const isQuoted = !!quotedId && m.id === quotedId;
        return { isQuoted, line: m.line.replace("{{QUOTE_TAG}}", isQuoted ? "【被引用】" : "") };
      });
      if (maxContextLines <= 0) {
        const quotedEntry = formatted.find((x) => x.isQuoted);
        return quotedEntry ? quotedEntry.line : "";
      }
      if (formatted.length <= maxContextLines) return formatted.map((x) => x.line).join("\n");
      const tail = formatted.slice(-maxContextLines);
      if (tail.some((x) => x.isQuoted)) return tail.map((x) => x.line).join("\n");
      const quotedEntry = formatted.find((x) => x.isQuoted);
      if (!quotedEntry) return tail.map((x) => x.line).join("\n");
      if (maxContextLines === 1) return quotedEntry.line;
      return [quotedEntry, ...formatted.slice(-(maxContextLines - 1))].map((x) => x.line).join("\n");
    } catch (e) {
      log("warn", "个人 Web 触发 Agent 经网关读取会话背景失败（继续执行 Agent）", { conv: opts.conv, err: errMsg(e) });
      return "";
    }
  }

  /**
   * 个人 Web 触发 Agent 后经独立网关发送受控回复。
   */
  async sendVerifiedReply(args: {
    chat_id: string;
    message_id: string;
    root_id?: string;
    text: string;
    cid: string;
  }): Promise<GatewayReplyResult> {
    if (this.needsOcDenyRefresh()) await this.refreshOpenGroupDenyNames();
    const knownConvName = this.knownChatName(args.chat_id);
    if (this.isDeniedChat(args.chat_id, knownConvName, true)) {
      throw new PermanentGatewayReplyError(`目标会话「${knownConvName || args.chat_id}」已被排除或静音，拒绝发送个人 Web 回复`);
    }

    const startedKey = `${REPLY_STARTED_PREFIX}${args.cid}`;
    const alreadyStarted = !!this.kv.get(startedKey);
    const readbackOnly = !this.cfg.gateway.send_replies;
    if (readbackOnly && !alreadyStarted) {
      throw new PermanentGatewayReplyError("未开启个人 Web 回复（需在配置中设置 delivery.gateway.send_replies: true）");
    }

    let client: FeishuGatewayClient;
    try {
      client = this.getClient();
    } catch (err) {
      throw new PermanentGatewayReplyError(`个人 Web 网关客户端未就绪：${errMsg(err)}`, err);
    }

    const expectedOwner = (this.kv.get(BOUND_OWNER_KV_KEY) ?? "").trim() || undefined;
    const deny = this.clientDenyRules();
    const nowFn = this.hooks.now ?? Date.now;
    this.kv.set(startedKey, String(nowFn()));
    this.pendingReplies.set(args.cid, {
      chatId: args.chat_id,
      text: normalizeReplyFingerprint(args.text),
      expiresAt: Number.POSITIVE_INFINITY,
    });
    try {
      const res = await client.sendReply({
        chat_id: args.chat_id,
        message_id: args.message_id,
        root_id: args.root_id,
        text: args.text,
        cid: args.cid,
        ...(expectedOwner ? { expected_owner_id: expectedOwner } : {}),
        ...(readbackOnly ? { readback_only: true } : {}),
        client_deny: deny.rules,
        ...(deny.exactNames.length ? { client_deny_exact: deny.exactNames } : {}),
      });
      if (res.replyId?.trim()) {
        this.recordSentReplyId(res.replyId);
        this.pendingReplies.delete(args.cid);
      } else {
        // 网关未返回 replyId 时保留短 TTL 指纹，防延迟回流自触发
        this.pendingReplies.set(args.cid, {
          chatId: args.chat_id,
          text: normalizeReplyFingerprint(args.text),
          expiresAt: nowFn() + PENDING_REPLY_TTL_MS,
        });
      }
      this.kv.delete(startedKey);
      return res;
    } catch (err) {
      if (isDefinitePreSendGatewayError(err)) {
        this.pendingReplies.delete(args.cid);
        this.kv.delete(startedKey);
      } else {
        // 歧义失败（如超时）：飞书侧可能已发出并回流，保留短窗口指纹防自触发
        this.pendingReplies.set(args.cid, {
          chatId: args.chat_id,
          text: normalizeReplyFingerprint(args.text),
          expiresAt: nowFn() + PENDING_REPLY_TTL_MS,
        });
      }
      if (err instanceof GatewayHttpError && err.permanent) {
        throw new PermanentGatewayReplyError(err.message, err);
      }
      throw err;
    }
  }

  private prepareReactionCall(
    args: PersonalWebReactArgs,
  ): { client: FeishuGatewayClient; req: GatewayReactionRequest } | undefined {
    if (!this.cfg.deliveryEnabled || !this.cfg.gateway.enabled || !this.cfg.gateway.send_replies) {
      return undefined;
    }
    if (this.isChatDeniedWithKnownName(args.chat_id, args.conv_name ?? "")) {
      return undefined;
    }
    const client = this.getClient();
    const expectedOwner = (this.kv.get(BOUND_OWNER_KV_KEY) ?? "").trim() || undefined;
    const deny = this.clientDenyRules();
    return {
      client,
      req: {
        chat_id: args.chat_id,
        message_id: args.message_id,
        reaction_type: args.reaction_type,
        ...(expectedOwner ? { expected_owner_id: expectedOwner } : {}),
        client_deny: deny.rules,
        ...(deny.exactNames.length ? { client_deny_exact: deny.exactNames } : {}),
      },
    };
  }

  async sendReaction(args: PersonalWebReactArgs, signal?: AbortSignal): Promise<boolean> {
    if (this.needsOcDenyRefresh()) await this.refreshOpenGroupDenyNames(signal);
    const call = this.prepareReactionCall(args);
    if (!call) return false;
    await call.client.sendReaction(call.req, signal);
    return true;
  }

  async deleteReaction(args: PersonalWebReactArgs, signal?: AbortSignal): Promise<void> {
    if (this.needsOcDenyRefresh()) await this.refreshOpenGroupDenyNames(signal);
    const call = this.prepareReactionCall(args);
    if (!call) return;
    await call.client.deleteReaction(call.req, signal);
  }
}

const PRE_SEND_GATEWAY_ERROR_CODES = new Set([
  "missing_reply_token",
  "unauthorized",
  "insufficient_scope",
  "reply_disabled",
  "chat_denied",
  "invalid_request",
  "text_too_large",
  "invalid_cid",
  "unusable_original",
  "needs_login",
  "account_mismatch",
  "gateway_connect_failed",
  "upstream_rejected",
]);

const PRE_SEND_NET_CODES = new Set(["ECONNREFUSED", "ENOENT", "EACCES", "ENOTFOUND"]);

/** 确定未向飞书发出消息的客户端/网关前置错误：允许清理本地 started 标记，避免热关闭 send_replies 被绕过。 */
function isDefinitePreSendGatewayError(err: unknown): boolean {
  if (err instanceof GatewayHttpError) return PRE_SEND_GATEWAY_ERROR_CODES.has(err.code);
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && PRE_SEND_NET_CODES.has(code);
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    t.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
