/**
 * 只读验证：个人 Web 网关里的会话 / 消息 / 话题 ID 能否可靠映射到飞书开放平台 ID（oc_ / om_ / omt_）。
 * 用于「会话记忆」设计的 P0 验证。
 *
 * 在运行 feishu-gateway 与 Avatar 的机器上、Avatar 仓库根目录执行（需先 `lark-cli auth login` 让用户身份可用）：
 *
 *   node --experimental-strip-types scripts/verify-pw-idmap.ts [--days 3] [--samples 12] [--events 3000]
 *        [--skip-chat <原生会话ID>]... [--lark <真实 lark-cli 路径>] [--verbose]
 *
 * 验证三件事：
 *   1. 同一条消息在网关里的时间与开放平台 create_time 是否一致。网关时间只有秒级精度（createdAtMs = 秒 × 1000），
 *      因此按「同一秒 + 发送人」匹配，并统计同一秒内的候选数（决定能否唯一确认）；
 *   2. 群名能否唯一映射到 oc_（重名时再看时间能否唯一确认）；私聊能否按对方名字映射；
 *   3. 用户身份能否经开放平台读到话题内的消息（含他人回复），与网关缓存在同一时间窗内相比覆盖如何。
 *
 * 只读与隐私：
 *   - 网关只用只读令牌（/v1/status、/v1/events、/v1/context、/v1/chats/:id）；开放平台只发 GET / 只读 shortcut；
 *   - 不打开 Avatar 的 state.db（loadConfig 只会确保 data_dir 下的标准子目录存在，不写文件）；
 *   - 排除规则 fail-closed：delivery.gateway.deny_chats 与 context.groups_deny 合并后按交付域同一套规则评估，
 *     其中 oc_ 规则先经开放平台只读查出群名，查不出则该规则对所有个人 Web 会话生效；
 *     state.db 里的静音会话与历史别名不会被读取，需要额外排除的会话请用 --skip-chat 指定；
 *   - 输出不含消息正文、会话名与原始 ID（--verbose 只额外输出 ID 的哈希前缀）；接口错误只输出类型 / 错误码。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadConfig, type Config } from "../src/config.ts";
import { FeishuGatewayClient } from "../src/gateway/client.ts";
import { GatewayHttpError, type GatewayMessagePayload } from "../src/gateway/protocol.ts";
import { evaluateLocalGatewayDenyChats, resolveGatewayClientConfig } from "../src/delivery/personal-web.ts";
import { resolveBin } from "../src/harness.ts";
import { extractOwnerOpenId } from "../src/lark.ts";
import { realConvName, runProcess } from "../src/util.ts";

const DAY = 86_400_000;

/** 由本脚本撰写、确定不含正文 / 会话名的错误信息 */
export class SafeError extends Error {}

export interface OpenMsg {
  id: string;
  time: number;
  sender: string;
  threadId: string;
  deleted: boolean;
  msgType: string;
}

export type MatchResult =
  | { kind: "exact_ms" | "exact_sec"; msg: OpenMsg; pool: number }
  | { kind: "multi"; count: number; pool: number }
  | { kind: "near"; deltaMs: number; pool: number }
  | { kind: "none"; pool: number }
  | { kind: "sender_mismatch"; unfiltered: number };

export type ExactMatch = Extract<MatchResult, { kind: "exact_ms" | "exact_sec" }>;
export const isExact = (m: MatchResult | undefined): m is ExactMatch => !!m && (m.kind === "exact_ms" || m.kind === "exact_sec");

export const short = (s: string): string => (s ? crypto.createHash("sha256").update(s).digest("hex").slice(0, 8) : "-");
export const normName = (s: string): string => s.replace(/\s+/g, " ").trim();

/** 开放平台 create_time 可能是毫秒 / 秒字符串或 ISO 文本 */
export function parseOpenTime(v: unknown): number {
  const s = String(v ?? "").trim();
  if (/^\d{13}$/.test(s)) return Number(s);
  if (/^\d{10}$/.test(s)) return Number(s) * 1000;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : Number.NaN;
}

export function toOpenMsg(raw: Record<string, unknown>): OpenMsg {
  const sender = raw.sender && typeof raw.sender === "object" ? (raw.sender as Record<string, unknown>) : {};
  return {
    id: String(raw.message_id ?? ""),
    time: parseOpenTime(raw.create_time),
    sender: String(sender.id ?? ""),
    threadId: String(raw.thread_id ?? ""),
    deleted: raw.deleted === true,
    msgType: String(raw.msg_type ?? ""),
  };
}

/**
 * 在候选里按时间（可选再按发送人）找唯一匹配。
 * 网关时间是整秒（毫秒部分恒为 0）时按「同一秒」比较，否则按毫秒精确比较；已撤回消息不参与匹配。
 */
export function matchByTime(cands: OpenMsg[], webMs: number, sender?: string): MatchResult {
  const usable = cands.filter((c) => Number.isFinite(c.time) && !c.deleted);
  const secOnly = webMs % 1000 === 0;
  const same = (c: OpenMsg) => (secOnly ? Math.floor(c.time / 1000) * 1000 === webMs : c.time === webMs);
  const pool = sender ? usable.filter((c) => c.sender === sender) : usable;
  const hits = pool.filter(same);
  if (hits.length === 1) return { kind: secOnly ? "exact_sec" : "exact_ms", msg: hits[0], pool: pool.length };
  if (hits.length > 1) return { kind: "multi", count: hits.length, pool: pool.length };
  if (!pool.length) {
    const unfiltered = usable.filter(same).length;
    return sender && unfiltered ? { kind: "sender_mismatch", unfiltered } : { kind: "none", pool: 0 };
  }
  const nearest = pool.reduce((a, b) => (Math.abs(a.time - webMs) <= Math.abs(b.time - webMs) ? a : b));
  return { kind: "near", deltaMs: nearest.time - webMs, pool: pool.length };
}

export function describeMatch(m: MatchResult | undefined): string {
  if (!m) return "未测";
  if (m.kind === "exact_ms") return `毫秒一致(候选${m.pool})`;
  if (m.kind === "exact_sec") return `同秒唯一(候选${m.pool})`;
  if (m.kind === "multi") return `同秒多条(${m.count})`;
  if (m.kind === "near") return `有偏差(Δ${m.deltaMs >= 0 ? "+" : ""}${m.deltaMs}ms，候选${m.pool})`;
  if (m.kind === "sender_mismatch") return `发送人不符(同秒他人${m.unfiltered})`;
  return "未找到";
}

export type ChatDecision = "unique" | "ambiguous_resolved" | "ambiguous" | "incomplete" | "error";

export interface CandidateResult {
  oc: string;
  match?: MatchResult;
  error?: boolean;
}

/**
 * 决定会话映射：
 *   - 单一候选：直接采用（搜索不完整时标 incomplete），时间精确匹配才视为已确认；
 *   - 多个候选：搜索不完整或任一候选出错都无法排除其它同名群 → 不确认；
 *     只有「恰好一个候选精确匹配」且「没有其它候选同秒有消息（含同秒多条）」才确认；
 *     话题样本还要求匹配到的根消息带 thread_id。
 */
export function decideChat(
  cands: CandidateResult[],
  searchIncomplete: boolean,
  requireThread: boolean,
): { decision: ChatDecision; chosen?: { oc: string; match: ExactMatch }; display?: MatchResult } {
  if (cands.length === 1) {
    const c = cands[0];
    if (c.error || !c.match) return { decision: "error" };
    return {
      decision: searchIncomplete ? "incomplete" : "unique",
      chosen: isExact(c.match) ? { oc: c.oc, match: c.match } : undefined,
      display: c.match,
    };
  }
  if (searchIncomplete) return { decision: "incomplete" };
  if (cands.some((c) => c.error || !c.match)) return { decision: "ambiguous" };
  const confirmed = cands.filter((c) => isExact(c.match) && (!requireThread || (c.match as ExactMatch).msg.threadId));
  const possible = cands.filter((c) => isExact(c.match) || c.match?.kind === "multi");
  if (confirmed.length === 1 && possible.length === 1) {
    const only = confirmed[0];
    return { decision: "ambiguous_resolved", chosen: { oc: only.oc, match: only.match as ExactMatch }, display: only.match };
  }
  return { decision: "ambiguous" };
}

/** 合并交付域 deny_chats 与工作上下文 groups_deny（去空白、去重） */
export function buildDenyRules(denyChats: readonly string[], groupsDeny: readonly string[]): string[] {
  return [...new Set([...denyChats, ...groupsDeny].map((r) => r.trim()).filter(Boolean))];
}

/**
 * 样本是否应被排除（fail-closed）。名称为空且 nameResolved 为 true 时只评估 ID 类规则与未解析的 oc_ 规则，
 * 用于查询会话名之前的预筛。
 */
export function isSampleDenied(
  rules: readonly string[],
  skipChats: ReadonlySet<string>,
  convId: string,
  name: string,
  nameResolved: boolean,
  ocNames: ReadonlyMap<string, string[]>,
): boolean {
  const native = convId.trim().replace(/^pw_chat:/, "");
  if (skipChats.has(native)) return true;
  return evaluateLocalGatewayDenyChats(rules, [native, `pw_chat:${native}`], name, nameResolved, {
    resolveOpenGroupNames: (oc) => ocNames.get(oc) ?? [],
  });
}

/** 宽松解析 lark-cli 输出：先 stdout，再 stderr（lark-cli 的错误信封写在 stderr） */
export function parseLarkOutput(stdout: string, stderr: string): unknown {
  for (const text of [stdout, stderr]) {
    const t = text.trim();
    if (!t) continue;
    try {
      return JSON.parse(t);
    } catch {
      const a = t.indexOf("{");
      const b = t.lastIndexOf("}");
      if (a >= 0 && b > a) {
        try {
          return JSON.parse(t.slice(a, b + 1));
        } catch {
          // 继续尝试下一路输出
        }
      }
    }
  }
  return undefined;
}

/** 只提取错误的类型 / 码，绝不回显 message、hint 或响应正文 */
export function describeApiError(obj: unknown): string {
  if (!obj || typeof obj !== "object") return "无错误信封";
  const o = obj as Record<string, unknown>;
  const err = o.error && typeof o.error === "object" ? (o.error as Record<string, unknown>) : {};
  const parts = [
    err.type !== undefined ? `type=${String(err.type)}` : "",
    err.subtype !== undefined ? `subtype=${String(err.subtype)}` : "",
    err.code !== undefined ? `code=${String(err.code)}` : "",
    typeof o.code === "number" ? `code=${o.code}` : "",
  ].filter(Boolean);
  return parts.join(" ") || "未知错误";
}

/** 剥掉 lark-cli / 开放平台的多层信封，遇到非 0 code 或 ok:false 抛 SafeError（只含错误码） */
export function unwrapApi(obj: unknown): Record<string, unknown> {
  let cur = obj;
  for (let depth = 0; depth < 4; depth++) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) break;
    const o = cur as Record<string, unknown>;
    if (o.ok === false || (typeof o.code === "number" && o.code !== 0)) throw new SafeError(`开放平台返回错误：${describeApiError(o)}`);
    if ("items" in o || "message_id" in o || "chat_id" in o) return o;
    if (o.data && typeof o.data === "object") {
      cur = o.data;
      continue;
    }
    return o;
  }
  return (cur && typeof cur === "object" ? cur : {}) as Record<string, unknown>;
}

const field = (obj: unknown, ...keys: string[]): unknown => {
  let cur = obj;
  for (const k of keys) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
};

/** 分页信息只在信封的固定位置读取（顶层 / data / data.data / meta.pagination），不深搜条目内部 */
export function pageInfo(parsed: unknown): { hasMore: boolean; complete?: boolean; token: string } {
  const hasMore = [field(parsed, "has_more"), field(parsed, "data", "has_more"), field(parsed, "data", "data", "has_more")].some((v) => v === true);
  const completeRaw = [field(parsed, "meta", "pagination", "complete"), field(parsed, "data", "meta", "pagination", "complete")].find(
    (v) => typeof v === "boolean",
  );
  const token = [field(parsed, "page_token"), field(parsed, "data", "page_token"), field(parsed, "data", "data", "page_token")].find(
    (v) => typeof v === "string" && v,
  );
  return { hasMore, complete: typeof completeRaw === "boolean" ? completeRaw : undefined, token: typeof token === "string" ? token : "" };
}

/** 有明确的 meta.pagination.complete 时以它为准，否则看 has_more */
export const listIncomplete = (parsed: unknown): boolean => {
  const p = pageInfo(parsed);
  return p.complete !== undefined ? !p.complete : p.hasMore;
};

/** lark-cli 用户身份是否可用（ready 或可自动刷新的 needs_refresh） */
export function userIdentity(status: unknown): { usable: boolean; status: string; openId: string } {
  const user = field(status, "identities", "user") ?? field(status, "data", "identities", "user");
  const u = user && typeof user === "object" ? (user as Record<string, unknown>) : {};
  const st = String(u.status ?? "");
  const usable = u.available !== false && (st === "ready" || st === "needs_refresh");
  const root = status && typeof status === "object" ? ((field(status, "data") as Record<string, unknown> | undefined) ?? (status as Record<string, unknown>)) : {};
  const openId = typeof u.openId === "string" ? u.openId : typeof u.open_id === "string" ? u.open_id : extractOwnerOpenId(root);
  return { usable, status: st, openId };
}

/** 可安全打印的错误摘要 */
export function safeErr(e: unknown): string {
  if (e instanceof SafeError) return e.message;
  if (e instanceof GatewayHttpError) return `网关错误 status=${e.statusCode} code=${e.code}`;
  const code = e && typeof e === "object" && typeof (e as { code?: unknown }).code === "string" ? ` code=${(e as { code: string }).code}` : "";
  return `${e instanceof Error ? e.name : typeof e}${code}（详情已隐藏）`;
}

/**
 * 可执行文件 / 网关连接等启动步骤：错误信息不含会话数据，带上步骤名输出（截断）。
 * showDetail=false 时只输出错误类型与系统错误码（如读取配置：YAML 解析错误会摘录原文行，可能含 deny_chats 里的会话名）。
 */
async function setupStep<T>(label: string, fn: () => T | Promise<T>, showDetail = true): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof SafeError) throw e;
    const code = e && typeof e === "object" && typeof (e as { code?: unknown }).code === "string" ? `（${(e as { code: string }).code}）` : "";
    if (!showDetail) throw new SafeError(`${label}失败${code}：${e instanceof Error ? e.name : typeof e}（详情已隐藏，请直接用 pa doctor 检查）`);
    const msg = e instanceof GatewayHttpError ? `status=${e.statusCode} code=${e.code}` : e instanceof Error ? e.message.slice(0, 300) : String(e);
    throw new SafeError(`${label}失败${code}：${msg}`);
  }
}

interface Ctx {
  cfg: Config;
  lark: string;
}

async function larkJson(c: Ctx, args: string[], timeoutMs = 60_000): Promise<unknown> {
  const r = await runProcess(c.lark, [...args, "--as", "user", "--format", "json"], { cwd: c.cfg.dataDir, timeoutMs });
  const what = `lark-cli ${args[0]} ${args[1] ?? ""}`.trim();
  // 失败时错误信封可能在 stderr；成功时只认 stdout，避免把 stderr 上的提示当成结果
  if (r.code !== 0 || r.timedOut) {
    throw new SafeError(`${what} 失败（exit ${r.code}${r.timedOut ? "，超时" : ""}，${describeApiError(parseLarkOutput(r.stdout, r.stderr))}）`);
  }
  const parsed = parseLarkOutput(r.stdout, "");
  if (parsed === undefined) throw new SafeError(`${what} 输出无法解析（输出 ${r.stdout.trim().length} 字节）`);
  return parsed;
}

async function larkGet(c: Ctx, apiPath: string, params: Record<string, string>): Promise<{ data: Record<string, unknown>; raw: unknown }> {
  const raw = await larkJson(c, ["api", "GET", apiPath, "--params", JSON.stringify(params)]);
  return { data: unwrapApi(raw), raw };
}

/** 分页读取；stopWhen 返回 true 时提前结束（视为已完整覆盖所需范围） */
async function larkList(
  c: Ctx,
  apiPath: string,
  params: Record<string, string>,
  maxPages: number,
  stopWhen?: (pageItems: Record<string, unknown>[]) => boolean,
): Promise<{ items: Record<string, unknown>[]; truncated: boolean }> {
  const items: Record<string, unknown>[] = [];
  let token = "";
  for (let page = 0; page < maxPages; page++) {
    const { data, raw } = await larkGet(c, apiPath, token ? { ...params, page_token: token } : params);
    const pageItems = Array.isArray(data.items) ? (data.items as Record<string, unknown>[]) : [];
    items.push(...pageItems);
    const info = pageInfo(raw);
    token = typeof data.page_token === "string" && data.page_token ? data.page_token : info.token;
    const hasMore = data.has_more === true || info.hasMore;
    if (!hasMore || !token || stopWhen?.(pageItems)) return { items, truncated: false };
  }
  return { items, truncated: true };
}

/** 从 shortcut 输出里宽松收集 { chat_id, name } 对象 */
export function collectChats(parsed: unknown): { id: string; name: string }[] {
  const out: { id: string; name: string }[] = [];
  const visit = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(visit);
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if (typeof o.chat_id === "string" && typeof o.name === "string") out.push({ id: o.chat_id, name: o.name });
    Object.values(o).forEach(visit);
  };
  visit(parsed);
  return out;
}

async function openMessagesAround(c: Ctx, chatId: string, ms: number): Promise<OpenMsg[]> {
  const r = await larkList(
    c,
    "/open-apis/im/v1/messages",
    {
      container_id_type: "chat",
      container_id: chatId,
      start_time: String(Math.floor((ms - 3_000) / 1000)),
      end_time: String(Math.ceil((ms + 3_000) / 1000)),
      sort_type: "ByCreateTimeAsc",
      page_size: "50",
    },
    4,
  );
  return r.items.map(toOpenMsg);
}

/**
 * 话题消息按时间倒序读，读到早于 stopBeforeMs 的一页即停（避免长话题被截断时丢掉最新、恰在窗口内的消息）。
 * 返回全部已读消息与窗口内消息：前者用于匹配样本自身（样本可能早于窗口起点），后者用于和网关缓存同口径计数。
 */
async function openThreadMessages(
  c: Ctx,
  omt: string,
  startMs: number,
  endMs: number,
  stopBeforeMs: number,
): Promise<{ all: OpenMsg[]; inWindow: OpenMsg[]; truncated: boolean }> {
  const r = await larkList(
    c,
    "/open-apis/im/v1/messages",
    { container_id_type: "thread", container_id: omt, sort_type: "ByCreateTimeDesc", page_size: "50" },
    20,
    (page) => page.map(toOpenMsg).some((x) => Number.isFinite(x.time) && x.time < stopBeforeMs),
  );
  const all = r.items.map(toOpenMsg);
  return { all, inWindow: all.filter((x) => x.time >= startMs && x.time <= endMs), truncated: r.truncated };
}

type GroupSearch = { status: "ok" | "incomplete" | "too_long"; ids: string[] };

async function searchGroups(c: Ctx, name: string): Promise<GroupSearch> {
  if (name.length > 64) return { status: "too_long", ids: [] };
  const parsed = await larkJson(
    c,
    ["im", "+chat-search", "--query", name, "--disable-search-by-user", "--search-types", "private,public_joined,external", "--page-size", "100", "--page-all", "--page-limit", "5"],
    120_000,
  );
  const ids = [...new Set(collectChats(parsed).filter((x) => normName(x.name) === name).map((x) => x.id))];
  return { status: listIncomplete(parsed) ? "incomplete" : "ok", ids };
}

interface DmIndex {
  status: "ok" | "incomplete" | "unsupported";
  detail: string;
  names: Map<string, number>;
}

async function loadDmIndex(c: Ctx): Promise<DmIndex> {
  const names = new Map<string, number>();
  let parsed: unknown;
  try {
    parsed = await larkJson(c, ["im", "+chat-list", "--types", "p2p", "--sort", "active_time", "--page-size", "100", "--page-all", "--page-limit", "50"], 300_000);
  } catch (e) {
    return { status: "unsupported", detail: safeErr(e), names };
  }
  for (const x of collectChats(parsed)) {
    const n = normName(x.name);
    if (n) names.set(n, (names.get(n) ?? 0) + 1);
  }
  return { status: listIncomplete(parsed) ? "incomplete" : "ok", detail: "", names };
}

/** 只读查出 oc_ 规则对应的群名；查不出的规则保持未解析（评估时 fail-closed） */
async function resolveOcRuleNames(c: Ctx, rules: readonly string[]): Promise<{ names: Map<string, string[]>; unresolved: number }> {
  const names = new Map<string, string[]>();
  let unresolved = 0;
  for (const oc of rules.filter((r) => r.startsWith("oc_"))) {
    try {
      const { data } = await larkGet(c, `/open-apis/im/v1/chats/${encodeURIComponent(oc)}`, {});
      const n = realConvName(String(data.name ?? ""));
      if (n) names.set(oc, [n]);
      else unresolved++;
    } catch {
      unresolved++;
    }
  }
  return { names, unresolved };
}

type ChatMap =
  | ChatDecision
  | "none"
  | "unnamed"
  | "too_long"
  | "denied"
  | "dm_unique"
  | "dm_ambiguous"
  | "dm_none"
  | "dm_unnamed"
  | "dm_incomplete"
  | "dm_unsupported";

interface Row {
  idx: number;
  kind: "group" | "dm";
  thread: boolean;
  wholeSecond: boolean;
  chatMap: ChatMap;
  msg?: MatchResult;
  inChatStream?: boolean;
  threadMapped?: boolean;
  openThreadInWindow?: number;
  openThreadOthers?: number;
  openThreadTruncated?: boolean;
  gwThreadCached?: number;
  reply?: MatchResult;
  error?: string;
  ids?: string;
}

export function pickSamples(msgs: GatewayMessagePayload[], webOwner: string, n: number): GatewayMessagePayload[] {
  const recent = [...msgs].sort((a, b) => b.createdAtMs - a.createdAtMs);
  const groupMain = recent.filter((m) => m.conversationKind === "group" && !m.threadId && m.actorId === webOwner);
  const seenThreads = new Set<string>();
  const threads = recent.filter((m) => {
    if (m.conversationKind !== "group" || !m.threadId || !m.rootId || seenThreads.has(m.threadId)) return false;
    seenThreads.add(m.threadId);
    return true;
  });
  const dms = recent.filter((m) => m.conversationKind === "dm" && m.actorId === webOwner);
  const third = Math.max(1, Math.floor(n / 3));
  const picked = [...groupMain.slice(0, third), ...threads.slice(0, third), ...dms.slice(0, Math.max(1, n - 2 * third))];
  const seen = new Set<string>();
  return picked.filter((m) => !seen.has(m.id) && !!seen.add(m.id));
}

/** 网关侧话题消息集合：只计窗口内、按 ID 去重，且不含话题根（与开放平台侧同口径） */
export function gatewayThreadSets(msgs: GatewayMessagePayload[], startMs: number, endMs: number): Map<string, Set<string>> {
  // 话题根自身的 rootId 通常为空，不能靠 id === rootId 识别：先从话题回复里收集根消息 ID
  const rootIds = new Set(msgs.filter((x) => x.threadId && x.rootId).map((x) => x.rootId));
  const out = new Map<string, Set<string>>();
  for (const m of msgs) {
    if (!m.threadId || rootIds.has(m.id) || m.id === m.rootId || m.createdAtMs < startMs || m.createdAtMs > endMs) continue;
    const set = out.get(m.threadId) ?? new Set<string>();
    set.add(m.id);
    out.set(m.threadId, set);
  }
  return out;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      days: { type: "string", default: "3" },
      samples: { type: "string", default: "12" },
      events: { type: "string", default: "3000" },
      "skip-chat": { type: "string", multiple: true, default: [] },
      lark: { type: "string" },
      verbose: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(
      "用法：node --experimental-strip-types scripts/verify-pw-idmap.ts [--days 3] [--samples 12] [--events 3000] [--skip-chat <原生会话ID>]... [--lark <真实 lark-cli 路径>] [--verbose]",
    );
    return;
  }
  const days = Math.max(1, Number(values.days) || 3);
  const sampleN = Math.max(3, Math.min(60, Number(values.samples) || 12));
  const eventWindow = Math.max(100, Math.min(20_000, Number(values.events) || 3000));
  const skipChats = new Set((values["skip-chat"] ?? []).map((s) => s.trim().replace(/^pw_chat:/, "")).filter(Boolean));

  const cfg = await setupStep("读取配置", () => loadConfig(), false);
  const ownerOpenId = cfg.owner.open_id.trim();
  if (!ownerOpenId) throw new SafeError("config.yaml 未配置 owner.open_id");
  // resolveBin 会跳过仓库内的 lark-cli 守卫包装器（守卫会拒绝 api GET 并把参数写入审计日志）
  const c: Ctx = { cfg, lark: await setupStep("查找 lark-cli", () => resolveBin(values.lark?.trim() || cfg.bins.lark)) };

  const auth = await setupStep("检查 lark-cli 登录状态", async () => {
    const r = await runProcess(c.lark, ["auth", "status", "--json"], { cwd: cfg.dataDir, timeoutMs: 30_000 });
    const parsed = parseLarkOutput(r.stdout, r.stderr);
    if (parsed === undefined) throw new SafeError(`lark-cli auth status 输出无法解析（exit ${r.code}）`);
    return userIdentity(parsed);
  });
  if (!auth.usable) throw new SafeError(`lark-cli 用户身份不可用（status=${auth.status || "未知"}），请先运行 lark-cli auth login`);
  if (auth.openId && auth.openId !== ownerOpenId) throw new SafeError("lark-cli 用户身份与 config.yaml 的 owner.open_id 不是同一人，发送人匹配会全部失效");
  if (!auth.openId) console.log("提示：lark-cli auth status 未给出用户 open_id，无法预先核对与 owner.open_id 是否一致");

  const denyRules = buildDenyRules(cfg.delivery.gateway.deny_chats, cfg.context.groups_deny);
  const oc = await resolveOcRuleNames(c, denyRules);
  if (oc.unresolved) console.log(`提示：${oc.unresolved} 条 oc_ 排除规则查不出群名，按 fail-closed 对所有个人 Web 会话生效（样本会全部被跳过）`);

  const gwRes = await setupStep("解析网关配置", () => resolveGatewayClientConfig(cfg.delivery.gateway, process.env, { dataDir: cfg.dataDir }));
  if (!gwRes.socketPath && !gwRes.baseUrl) throw new SafeError("config.yaml 未配置 delivery.gateway.gateway_socket / gateway_url");
  if (!gwRes.readToken) throw new SafeError(`未找到网关只读令牌（${cfg.delivery.gateway.read_token_env}）`);
  // 只交只读令牌：本脚本绝不调用任何写接口
  const gw = new FeishuGatewayClient({ socketPath: gwRes.socketPath, baseUrl: gwRes.baseUrl, readToken: gwRes.readToken });
  const st = await setupStep("连接网关", () => gw.status());
  const webOwner = st.owner_id;
  console.log(`网关：state=${st.state} logged_in=${st.logged_in} 缓存事件=${st.cached_events} seq=${st.min_seq}..${st.latest_seq}`);
  if (!st.logged_in) console.log("提示：网关未登录或未连接，/v1/context 会失败，话题样本将无法验证");

  // 1) 从网关事件缓存取最近消息（按消息 ID 去重，保留最后一次推送）；记录网关实际覆盖的时间窗
  const sinceMs = Date.now() - days * DAY;
  const byId = new Map<string, GatewayMessagePayload>();
  let firstEventAt = Number.POSITIVE_INFINITY;
  let after = Math.max(0, st.latest_seq - eventWindow);
  for (let i = 0; i < 60; i++) {
    const page = await setupStep("读取网关事件", () => gw.listEvents(after, 500));
    for (const ev of page.events) {
      firstEventAt = Math.min(firstEventAt, ev.created_at);
      if (ev.kind === "message" && ev.message && ev.message.createdAtMs >= sinceMs) byId.set(ev.message.id, ev.message);
    }
    if (!page.has_more || page.next_after <= after) break;
    after = page.next_after;
  }
  const scanEndMs = Date.now();
  // 窗口起点取网关事件入库时间（编辑 / 重投会带着很早的消息时间重新入库，不能用消息时间），并对齐到整秒
  const windowStartMs = Math.floor(Math.max(sinceMs, Number.isFinite(firstEventAt) ? firstEventAt : sinceMs) / 1000) * 1000;
  const msgs = [...byId.values()];
  const gwThreads = gatewayThreadSets(msgs, windowStartMs, scanEndMs);
  const samples = pickSamples(msgs, webOwner, sampleN);
  const wholeSec = msgs.filter((m) => m.createdAtMs % 1000 === 0).length;
  console.log(
    `近 ${days} 天网关缓存消息 ${msgs.length} 条（整秒时间戳 ${wholeSec} 条；话题 ${gwThreads.size} 个），选取样本 ${samples.length} 个\n`,
  );
  if (!samples.length) return;

  let dmIndex: DmIndex | undefined;
  const searchCache = new Map<string, GroupSearch>();
  const rows: Row[] = [];

  for (const [i, m] of samples.entries()) {
    const row: Row = { idx: i + 1, kind: m.conversationKind === "dm" ? "dm" : "group", thread: !!m.threadId, wholeSecond: m.createdAtMs % 1000 === 0, chatMap: "error" };
    rows.push(row);
    try {
      // 预筛：ID 类规则 / --skip-chat / 未解析的 oc_ 规则命中时，连网关查名都不做
      if (isSampleDenied(denyRules, skipChats, m.conversationId, "", true, oc.names)) {
        row.chatMap = "denied";
        continue;
      }
      // 优先用网关实时会话名（群可能改名），失败再回退到事件里的缓存名；排除规则对两个名字都评估（改名前的旧名命中也排除）
      let liveName = "";
      let liveOk = false;
      try {
        liveName = normName(realConvName((await gw.getChat(m.conversationId)).name ?? ""));
        liveOk = true;
      } catch {
        // 查名失败按缓存名 / 无名处理
      }
      const cachedName = normName(realConvName(m.chatName ?? ""));
      const name = liveName || cachedName;
      const resolvedFlag = liveOk || m.chatNameResolved !== false;
      if (
        isSampleDenied(denyRules, skipChats, m.conversationId, name, resolvedFlag, oc.names) ||
        (!!cachedName && cachedName !== name && isSampleDenied(denyRules, skipChats, m.conversationId, cachedName, true, oc.names))
      ) {
        row.chatMap = "denied";
        continue;
      }

      if (row.kind === "dm") {
        if (!name) {
          row.chatMap = "dm_unnamed";
          continue;
        }
        dmIndex ??= await loadDmIndex(c);
        if (dmIndex.status === "unsupported") {
          row.chatMap = "dm_unsupported";
          row.error = dmIndex.detail;
        } else if (dmIndex.status === "incomplete") row.chatMap = "dm_incomplete";
        else {
          const n = dmIndex.names.get(name) ?? 0;
          row.chatMap = n === 1 ? "dm_unique" : n > 1 ? "dm_ambiguous" : "dm_none";
        }
        continue; // 私聊只验证能否映射会话
      }
      if (!name) {
        row.chatMap = "unnamed";
        continue;
      }
      let found = searchCache.get(name);
      if (!found) {
        found = await searchGroups(c, name);
        searchCache.set(name, found);
      }
      if (found.status === "too_long") {
        row.chatMap = "too_long";
        continue;
      }
      if (!found.ids.length) {
        row.chatMap = found.status === "incomplete" ? "incomplete" : "none";
        continue;
      }
      if (found.ids.length > 5) {
        row.chatMap = "ambiguous";
        continue;
      }

      const senderOf = (actorId: string) => (actorId && actorId === webOwner ? ownerOpenId : undefined);
      // 主窗口样本匹配自身；话题样本先经网关拿到话题根消息，再匹配根消息
      let anchorMs = m.createdAtMs;
      let anchorSender = senderOf(m.actorId);
      if (m.threadId) {
        row.gwThreadCached = gwThreads.get(m.threadId)?.size ?? 0;
        const ctx = await gw.readContext({
          anchor: {
            id: m.id,
            conversationId: m.conversationId,
            rootId: m.rootId,
            parentId: m.parentId,
            threadId: m.threadId,
            position: m.position,
            createdAtMs: m.createdAtMs,
          },
          limit: 5,
        });
        const root = ctx.messages.find((x) => x.id === m.rootId);
        if (!root) throw new SafeError("网关未返回话题根消息");
        anchorMs = root.createdAtMs;
        anchorSender = senderOf(root.actorId);
      }

      // 候选 oc_ 本身在排除规则里：整行按排除处理（不读它的消息）
      if (found.ids.some((id) => denyRules.includes(id))) {
        row.chatMap = "denied";
        continue;
      }
      // 逐个候选群按时间确认；单个候选出错只影响该候选
      const cands: CandidateResult[] = [];
      let candErrors = 0;
      for (const ocId of found.ids) {
        try {
          cands.push({ oc: ocId, match: matchByTime(await openMessagesAround(c, ocId, anchorMs), anchorMs, anchorSender) });
        } catch (e) {
          cands.push({ oc: ocId, error: true });
          candErrors++;
          if (found.ids.length === 1) row.error = safeErr(e);
        }
      }
      if (candErrors && found.ids.length > 1) row.error = `${candErrors}/${found.ids.length} 个同名候选查询出错`;
      const d = decideChat(cands, found.status === "incomplete", !!m.threadId);
      row.chatMap = d.decision;
      row.msg = d.display;
      if (!d.chosen) continue;
      const ocId = d.chosen.oc;
      const rootMatch = d.chosen.match;
      if (values.verbose) row.ids = `web=${short(m.id)} om=${short(rootMatch.msg.id)} oc=${short(ocId)}`;
      if (!m.threadId) continue;

      let omt = rootMatch.msg.threadId;
      if (!omt) {
        const { data } = await larkGet(c, `/open-apis/im/v1/messages/${encodeURIComponent(rootMatch.msg.id)}`, {});
        const first = Array.isArray(data.items) ? (data.items[0] as Record<string, unknown> | undefined) : data;
        omt = String(first?.thread_id ?? "");
      }
      row.threadMapped = !!omt;
      if (!omt) continue;
      // 话题回复本身是否出现在会话消息流里（须是同一话题的那条消息，而不只是同一秒的任意消息）
      const inStream = matchByTime(await openMessagesAround(c, ocId, m.createdAtMs), m.createdAtMs, senderOf(m.actorId));
      row.inChatStream = isExact(inStream) && inStream.msg.threadId === omt;
      // 与网关缓存同口径：同一时间窗、未撤回、非系统消息、不含话题根
      const thread = await openThreadMessages(c, omt, windowStartMs, scanEndMs, Math.min(windowStartMs, Math.floor(m.createdAtMs / 1000) * 1000));
      const keep = (x: OpenMsg) => !x.deleted && x.msgType !== "system" && x.id !== rootMatch.msg.id;
      const counted = thread.inWindow.filter(keep);
      row.openThreadInWindow = counted.length;
      row.openThreadOthers = counted.filter((x) => x.sender && x.sender !== ownerOpenId).length;
      row.openThreadTruncated = thread.truncated;
      // 样本本身可能早于窗口起点（重投把旧消息带进扫描范围），按全部已读消息匹配
      row.reply = matchByTime(thread.all.filter(keep), m.createdAtMs, senderOf(m.actorId));
      if (values.verbose) row.ids += ` omt=${short(omt)}`;
    } catch (e) {
      row.error = safeErr(e);
    }
  }

  // 2) 逐条输出（不含正文 / 会话名 / 原始 ID）
  const CHAT_TEXT: Record<ChatMap, string> = {
    unique: "群名唯一",
    ambiguous_resolved: "重名但时间唯一确认",
    ambiguous: "重名无法确认",
    incomplete: "搜索结果不完整",
    error: "出错",
    none: "群名未找到",
    unnamed: "群无名",
    too_long: "群名超长未查",
    denied: "排除规则跳过",
    dm_unique: "私聊名唯一",
    dm_ambiguous: "私聊名重名",
    dm_none: "私聊名未找到",
    dm_unnamed: "私聊无名",
    dm_incomplete: "私聊列表不完整",
    dm_unsupported: "私聊列表不可用",
  };
  for (const r of rows) {
    const parts = [`[样本 ${r.idx}] ${r.kind === "dm" ? "私聊" : "群聊"}${r.thread ? "·话题" : "·主窗口"}${r.wholeSecond ? "" : "（毫秒时间戳）"}`, `会话映射=${CHAT_TEXT[r.chatMap]}`];
    if (r.kind === "group" && r.msg) parts.push(`${r.thread ? "话题根" : "消息"}=${describeMatch(r.msg)}`);
    if (r.threadMapped !== undefined) {
      parts.push(`thread_id=${r.threadMapped ? "有" : "无"}`);
      parts.push(`回复在会话流=${r.inChatStream === undefined ? "未测" : r.inChatStream ? "是" : "否"}`);
    }
    if (r.openThreadInWindow !== undefined) {
      parts.push(`开放平台话题消息(同窗口)=${r.openThreadInWindow}${r.openThreadTruncated ? "+" : ""}（他人${r.openThreadOthers}）`);
      parts.push(`网关缓存话题消息=${r.gwThreadCached}`);
      parts.push(`话题回复=${describeMatch(r.reply)}`);
    }
    if (r.error) parts.push(`错误=${r.error}`);
    if (r.ids) parts.push(r.ids);
    console.log(parts.join("  "));
  }

  // 3) 汇总
  const count = (f: (r: Row) => boolean) => rows.filter(f).length;
  const kinds = (sel: Row[]) => {
    const ms = sel.map((r) => r.msg).filter((x): x is MatchResult => !!x);
    const deltas = ms.flatMap((x) => (x.kind === "near" ? [x.deltaMs] : []));
    return `毫秒一致 ${ms.filter((x) => x.kind === "exact_ms").length} / 同秒唯一 ${ms.filter((x) => x.kind === "exact_sec").length} / 同秒多条 ${ms.filter((x) => x.kind === "multi").length} / 有偏差 ${deltas.length}${deltas.length ? `（Δ=${deltas.join(",")}ms）` : ""} / 发送人不符 ${ms.filter((x) => x.kind === "sender_mismatch").length} / 未找到 ${ms.filter((x) => x.kind === "none").length}`;
  };
  const groupRows = rows.filter((r) => r.kind === "group");
  const groupThreadRows = groupRows.filter((r) => r.thread);
  const threadDone = groupThreadRows.filter((r) => r.openThreadInWindow !== undefined);
  const streamTested = groupThreadRows.filter((r) => r.inChatStream !== undefined);
  console.log("\n== 汇总 ==");
  console.log(`样本时间戳：整秒 ${count((r) => r.wholeSecond)} / ${rows.length}（网关时间只有秒级精度时只能按「同一秒 + 发送人」匹配）`);
  console.log(
    `群会话映射：唯一 ${count((r) => r.chatMap === "unique")}（其中时间确认 ${count((r) => r.chatMap === "unique" && isExact(r.msg))}）/ 重名但时间确认 ${count((r) => r.chatMap === "ambiguous_resolved")} / 重名无法确认 ${count((r) => r.chatMap === "ambiguous")} / 搜索不完整 ${count((r) => r.chatMap === "incomplete")} / 未找到 ${count((r) => r.chatMap === "none")} / 无名 ${count((r) => r.chatMap === "unnamed")} / 超长 ${count((r) => r.chatMap === "too_long")} / 排除 ${count((r) => r.kind === "group" && r.chatMap === "denied")} / 出错 ${count((r) => r.kind === "group" && r.chatMap === "error")}`,
  );
  console.log(
    `私聊会话映射：唯一 ${count((r) => r.chatMap === "dm_unique")} / 重名 ${count((r) => r.chatMap === "dm_ambiguous")} / 未找到 ${count((r) => r.chatMap === "dm_none")} / 无名 ${count((r) => r.chatMap === "dm_unnamed")} / 列表不完整 ${count((r) => r.chatMap === "dm_incomplete")} / 列表不可用 ${count((r) => r.chatMap === "dm_unsupported")} / 排除 ${count((r) => r.kind === "dm" && r.chatMap === "denied")}`,
  );
  console.log(`群主窗口消息匹配：${kinds(groupRows.filter((r) => !r.thread))}`);
  console.log(`话题根消息匹配：${kinds(groupThreadRows)}`);
  console.log(
    `话题（群）：thread_id 映射成功 ${count((r) => r.kind === "group" && r.thread && r.threadMapped === true)}/${groupThreadRows.length}；回复在会话流 ${streamTested.filter((r) => r.inChatStream).length}/${streamTested.length}；话题回复唯一确认 ${threadDone.filter((r) => isExact(r.reply)).length}/${threadDone.length}；开放平台/网关缓存（同窗口）${threadDone.map((r) => `${r.openThreadInWindow}${r.openThreadTruncated ? "+" : ""}/${r.gwThreadCached}`).join(" ") || "-"}`,
  );
  console.log(`出错 ${count((r) => !!r.error)} 个`);
}

let invokedDirectly = false;
try {
  invokedDirectly = !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
} catch {
  invokedDirectly = false;
}
if (invokedDirectly) {
  main().catch((e: unknown) => {
    console.error(`验证失败：${safeErr(e)}`);
    process.exitCode = 1;
  });
}
