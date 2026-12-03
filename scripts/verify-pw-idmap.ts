/**
 * 只读验证：个人 Web 网关里的会话 / 消息 / 话题 ID 能否可靠映射到飞书开放平台 ID（oc_ / om_ / omt_）。
 * 用于「会话记忆」设计的 P0 验证（docs/superpowers/specs/2026-12-03-conversation-memory-design.md）。
 *
 * 在运行 feishu-gateway 与 Avatar 的机器上执行（需先 `lark-cli auth login` 让用户身份可用）：
 *
 *   node --experimental-strip-types scripts/verify-pw-idmap.ts [--days 3] [--samples 12] [--events 3000] [--verbose]
 *
 * 验证三件事：
 *   1. 同一条消息在网关里的 createdAtMs 与开放平台 create_time 是否毫秒级一致（能否作为匹配键）；
 *   2. 群名能否唯一映射到 oc_；私聊能否映射；
 *   3. 用户身份能否经开放平台读到话题内的全部消息（含他人回复），与网关缓存相比覆盖如何。
 *
 * 全程只读：网关只用只读令牌（/v1/status、/v1/events、/v1/context、/v1/chats/:id）；开放平台只发 GET；
 * 不打开 Avatar 的 state.db；输出不含消息正文与会话名（只有序号、类别、计数、时间差；--verbose 额外输出 ID 的哈希前缀）。
 */
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { loadConfig, type Config } from "../src/config.ts";
import { FeishuGatewayClient } from "../src/gateway/client.ts";
import type { GatewayMessagePayload } from "../src/gateway/protocol.ts";
import { resolveGatewayClientConfig } from "../src/delivery/personal-web.ts";
import { runProcess } from "../src/util.ts";

const DAY = 86_400_000;

export interface OpenMsg {
  id: string;
  time: number;
  sender: string;
  threadId: string;
}

export type MatchResult =
  | { kind: "exact"; msg: OpenMsg; pool: number }
  | { kind: "multi"; count: number; pool: number }
  | { kind: "near"; deltaMs: number; pool: number }
  | { kind: "none"; pool: number };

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
  };
}

/** 按毫秒时间戳（可选再按发送人）在候选里找唯一匹配 */
export function matchByTime(cands: OpenMsg[], webMs: number, sender?: string): MatchResult {
  const pool = sender ? cands.filter((c) => c.sender === sender) : cands;
  const exact = pool.filter((c) => c.time === webMs);
  if (exact.length === 1) return { kind: "exact", msg: exact[0], pool: pool.length };
  if (exact.length > 1) return { kind: "multi", count: exact.length, pool: pool.length };
  if (!pool.length) return { kind: "none", pool: 0 };
  const nearest = pool.reduce((a, b) => (Math.abs(a.time - webMs) <= Math.abs(b.time - webMs) ? a : b));
  return { kind: "near", deltaMs: nearest.time - webMs, pool: pool.length };
}

export function describeMatch(m: MatchResult | undefined): string {
  if (!m) return "未尝试";
  if (m.kind === "exact") return `精确(Δ0ms，候选${m.pool})`;
  if (m.kind === "multi") return `同毫秒多条(${m.count})`;
  if (m.kind === "near") return `有偏差(Δ${m.deltaMs >= 0 ? "+" : ""}${m.deltaMs}ms，候选${m.pool})`;
  return "未找到";
}

/** 剥掉 lark-cli / 开放平台的多层信封，遇到非 0 code 或 ok:false 抛错 */
export function unwrapApi(obj: unknown): Record<string, unknown> {
  let cur = obj;
  for (let depth = 0; depth < 4; depth++) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) break;
    const o = cur as Record<string, unknown>;
    if (o.ok === false) throw new Error(JSON.stringify(o.error ?? o).slice(0, 300));
    if (typeof o.code === "number" && o.code !== 0) throw new Error(`code=${o.code} ${String(o.msg ?? "")}`.slice(0, 300));
    if ("items" in o || "message_id" in o || "chat_id" in o) return o;
    if (o.data && typeof o.data === "object") {
      cur = o.data;
      continue;
    }
    return o;
  }
  return (cur && typeof cur === "object" ? cur : {}) as Record<string, unknown>;
}

async function larkGet(cfg: Config, apiPath: string, params: Record<string, string | number>): Promise<Record<string, unknown>> {
  const r = await runProcess(cfg.bins.lark, ["api", "GET", apiPath, "--params", JSON.stringify(params), "--as", "user", "--format", "json"], {
    cwd: cfg.dataDir,
    timeoutMs: 60_000,
  });
  const out = r.stdout.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch {
    throw new Error(`lark-cli api GET ${apiPath} 输出无法解析（exit ${r.code}）：${(r.stderr.trim() || out).slice(0, 300)}`);
  }
  if (r.code !== 0) throw new Error(`lark-cli api GET ${apiPath} 失败（exit ${r.code}）：${out.slice(0, 300)}`);
  return unwrapApi(parsed);
}

async function larkList(cfg: Config, apiPath: string, params: Record<string, string | number>, maxPages: number): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let token = "";
  for (let page = 0; page < maxPages; page++) {
    const data = await larkGet(cfg, apiPath, token ? { ...params, page_token: token } : params);
    if (Array.isArray(data.items)) items.push(...(data.items as Record<string, unknown>[]));
    token = String(data.page_token ?? "");
    if (!data.has_more || !token) break;
  }
  return items;
}

async function openMessagesAround(cfg: Config, chatId: string, ms: number): Promise<OpenMsg[]> {
  const items = await larkList(
    cfg,
    "/open-apis/im/v1/messages",
    {
      container_id_type: "chat",
      container_id: chatId,
      start_time: Math.floor((ms - 3_000) / 1000),
      end_time: Math.ceil((ms + 3_000) / 1000),
      sort_type: "ByCreateTimeAsc",
      page_size: 50,
    },
    4,
  );
  return items.map(toOpenMsg);
}

interface DmIndex {
  status: "ok" | "unsupported";
  names: Map<string, number>;
}

async function loadDmIndex(cfg: Config): Promise<DmIndex> {
  // 只用于判断「私聊能否按对方名字唯一映射」：+chat-list --types p2p 仅用户身份可用，输出结构未文档化，宽松解析
  const r = await runProcess(cfg.bins.lark, ["im", "+chat-list", "--types", "p2p", "--page-all", "--page-limit", "5", "--as", "user", "--format", "json"], {
    cwd: cfg.dataDir,
    timeoutMs: 120_000,
  });
  const names = new Map<string, number>();
  if (r.code !== 0) return { status: "unsupported", names };
  const visit = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(visit);
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if (typeof o.chat_id === "string" && typeof o.name === "string" && o.name.trim()) {
      const n = normName(o.name);
      names.set(n, (names.get(n) ?? 0) + 1);
    }
    Object.values(o).forEach(visit);
  };
  try {
    visit(JSON.parse(r.stdout));
  } catch {
    return { status: "unsupported", names };
  }
  return { status: "ok", names };
}

interface Row {
  idx: number;
  kind: "group" | "dm";
  thread: boolean;
  chatMap: "unique" | "ambiguous" | "none" | "unnamed" | "dm_unique" | "dm_ambiguous" | "dm_none" | "dm_unnamed" | "dm_unsupported" | "error";
  msg?: MatchResult;
  inChatStream?: boolean;
  threadMapped?: boolean;
  openThreadTotal?: number;
  openThreadOthers?: number;
  gwThreadCached?: number;
  reply?: MatchResult;
  error?: string;
  ids?: string;
}

function pickSamples(msgs: GatewayMessagePayload[], webOwner: string, n: number): GatewayMessagePayload[] {
  const recent = [...msgs].sort((a, b) => b.createdAtMs - a.createdAtMs);
  const groupMain = recent.filter((m) => m.conversationKind === "group" && !m.threadId && m.actorId === webOwner);
  const seenThreads = new Set<string>();
  const threads = recent.filter((m) => {
    if (!m.threadId || !m.rootId || seenThreads.has(m.threadId)) return false;
    seenThreads.add(m.threadId);
    return true;
  });
  const dms = recent.filter((m) => m.conversationKind === "dm" && m.actorId === webOwner);
  const third = Math.max(1, Math.floor(n / 3));
  return [...groupMain.slice(0, third), ...threads.slice(0, third), ...dms.slice(0, Math.max(1, n - 2 * third))];
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      days: { type: "string", default: "3" },
      samples: { type: "string", default: "12" },
      events: { type: "string", default: "3000" },
      verbose: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log("用法：node --experimental-strip-types scripts/verify-pw-idmap.ts [--days 3] [--samples 12] [--events 3000] [--verbose]");
    return;
  }
  const days = Math.max(1, Number(values.days) || 3);
  const sampleN = Math.max(3, Math.min(60, Number(values.samples) || 12));
  const eventWindow = Math.max(100, Math.min(20_000, Number(values.events) || 3000));

  const cfg = loadConfig();
  const ownerOpenId = cfg.owner.open_id.trim();
  if (!ownerOpenId) throw new Error("config.yaml 未配置 owner.open_id");

  const gwRes = resolveGatewayClientConfig(cfg.delivery.gateway, process.env, { dataDir: cfg.dataDir });
  if (!gwRes.socketPath && !gwRes.baseUrl) throw new Error("config.yaml 未配置 delivery.gateway.gateway_socket / gateway_url");
  if (!gwRes.readToken) throw new Error(`未找到网关只读令牌（${cfg.delivery.gateway.read_token_env}）`);
  // 只交只读令牌：本脚本绝不调用任何写接口
  const gw = new FeishuGatewayClient({ socketPath: gwRes.socketPath, baseUrl: gwRes.baseUrl, readToken: gwRes.readToken });
  const st = await gw.status();
  const webOwner = st.owner_id;
  console.log(`网关：${gwRes.endpointLabel} state=${st.state} 缓存事件=${st.cached_events} seq=${st.min_seq}..${st.latest_seq}`);

  // 1) 从网关事件缓存取最近消息
  const sinceMs = Date.now() - days * DAY;
  const msgs: GatewayMessagePayload[] = [];
  let after = Math.max(0, st.latest_seq - eventWindow);
  for (let i = 0; i < 60; i++) {
    const page = await gw.listEvents(after, 500);
    for (const ev of page.events) {
      if (ev.kind === "message" && ev.message && ev.message.createdAtMs >= sinceMs) msgs.push(ev.message);
    }
    if (!page.has_more || page.next_after <= after) break;
    after = page.next_after;
  }
  const gwThreadCount = new Map<string, number>();
  for (const m of msgs) if (m.threadId) gwThreadCount.set(m.threadId, (gwThreadCount.get(m.threadId) ?? 0) + 1);
  const samples = pickSamples(msgs, webOwner, sampleN);
  console.log(`近 ${days} 天网关缓存消息 ${msgs.length} 条（含话题消息 ${[...gwThreadCount.values()].reduce((a, b) => a + b, 0)} 条），选取样本 ${samples.length} 个\n`);
  if (!samples.length) return;

  let dmIndex: DmIndex | undefined;
  const chatSearchCache = new Map<string, string[]>();
  const rows: Row[] = [];

  for (const [i, m] of samples.entries()) {
    const row: Row = { idx: i + 1, kind: m.conversationKind === "dm" ? "dm" : "group", thread: !!m.threadId, chatMap: "error" };
    rows.push(row);
    try {
      let name = normName(m.chatName ?? "");
      if (!name) {
        try {
          name = normName((await gw.getChat(m.conversationId)).name ?? "");
        } catch {
          // 查名失败按无名处理
        }
      }
      if (row.kind === "dm") {
        dmIndex ??= await loadDmIndex(cfg);
        if (dmIndex.status !== "ok") row.chatMap = "dm_unsupported";
        else if (!name) row.chatMap = "dm_unnamed";
        else {
          const c = dmIndex.names.get(name) ?? 0;
          row.chatMap = c === 1 ? "dm_unique" : c > 1 ? "dm_ambiguous" : "dm_none";
        }
        continue; // 私聊只验证能否映射会话，不继续按消息匹配
      }
      if (!name) {
        row.chatMap = "unnamed";
        continue;
      }
      let ocIds = chatSearchCache.get(name);
      if (!ocIds) {
        const items = await larkList(cfg, "/open-apis/im/v1/chats/search", { query: name, page_size: 100 }, 3);
        ocIds = items.filter((x) => normName(String(x.name ?? "")) === name).map((x) => String(x.chat_id ?? ""));
        chatSearchCache.set(name, ocIds);
      }
      row.chatMap = ocIds.length === 1 ? "unique" : ocIds.length > 1 ? "ambiguous" : "none";
      if (ocIds.length !== 1) continue;
      const oc = ocIds[0];

      const senderOf = (actorId: string) => (actorId && actorId === webOwner ? ownerOpenId : undefined);
      if (!m.threadId) {
        row.msg = matchByTime(await openMessagesAround(cfg, oc, m.createdAtMs), m.createdAtMs, senderOf(m.actorId));
        if (values.verbose && row.msg.kind === "exact") row.ids = `web=${short(m.id)} om=${short(row.msg.msg.id)}`;
        continue;
      }

      // 话题样本：先经网关拿到话题根消息，再在会话消息流里按时间匹配根消息 → om_ → thread_id
      row.gwThreadCached = gwThreadCount.get(m.threadId) ?? 0;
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
      if (!root) {
        row.error = "网关未返回话题根消息";
        continue;
      }
      row.msg = matchByTime(await openMessagesAround(cfg, oc, root.createdAtMs), root.createdAtMs, senderOf(root.actorId));
      // 话题回复本身是否出现在会话消息流里（决定能否只靠会话列表接口）
      row.inChatStream = matchByTime(await openMessagesAround(cfg, oc, m.createdAtMs), m.createdAtMs, senderOf(m.actorId)).kind === "exact";
      if (row.msg.kind !== "exact") continue;
      const detail = await larkGet(cfg, `/open-apis/im/v1/messages/${encodeURIComponent(row.msg.msg.id)}`, {});
      const first = Array.isArray(detail.items) ? (detail.items[0] as Record<string, unknown>) : detail;
      const omt = String(first?.thread_id ?? row.msg.msg.threadId ?? "");
      row.threadMapped = !!omt;
      if (!omt) continue;
      const threadItems = (
        await larkList(cfg, "/open-apis/im/v1/messages", { container_id_type: "thread", container_id: omt, sort_type: "ByCreateTimeAsc", page_size: 50 }, 10)
      ).map(toOpenMsg);
      row.openThreadTotal = threadItems.length;
      row.openThreadOthers = threadItems.filter((x) => x.sender && x.sender !== ownerOpenId).length;
      row.reply = matchByTime(threadItems, m.createdAtMs, senderOf(m.actorId));
      if (values.verbose) row.ids = `web_root=${short(root.id)} om_root=${short(row.msg.msg.id)} omt=${short(omt)}`;
    } catch (e) {
      row.error = (e instanceof Error ? e.message : String(e)).slice(0, 200);
    }
  }

  // 2) 逐条输出（不含正文 / 会话名）
  const CHAT_TEXT: Record<Row["chatMap"], string> = {
    unique: "群名唯一",
    ambiguous: "群名重名",
    none: "群名未找到",
    unnamed: "群无名",
    dm_unique: "私聊名唯一",
    dm_ambiguous: "私聊名重名",
    dm_none: "私聊名未找到",
    dm_unnamed: "私聊无名",
    dm_unsupported: "私聊列表不可用",
    error: "出错",
  };
  for (const r of rows) {
    const parts = [`[样本 ${r.idx}] ${r.kind === "dm" ? "私聊" : "群聊"}${r.thread ? "·话题" : "·主窗口"}`, `会话映射=${CHAT_TEXT[r.chatMap]}`];
    if (r.kind === "group" && !r.thread && r.msg) parts.push(`消息=${describeMatch(r.msg)}`);
    if (r.thread && r.msg) {
      parts.push(`话题根=${describeMatch(r.msg)}`);
      parts.push(`回复在会话流=${r.inChatStream ? "是" : "否"}`);
      if (r.threadMapped !== undefined) parts.push(`thread_id=${r.threadMapped ? "有" : "无"}`);
      if (r.openThreadTotal !== undefined) parts.push(`开放平台话题消息=${r.openThreadTotal}（他人${r.openThreadOthers}）`);
      if (r.gwThreadCached !== undefined) parts.push(`网关缓存话题消息=${r.gwThreadCached}`);
      if (r.reply) parts.push(`话题回复=${describeMatch(r.reply)}`);
    }
    if (r.error) parts.push(`错误=${r.error}`);
    if (r.ids) parts.push(r.ids);
    console.log(parts.join("  "));
  }

  // 3) 汇总
  const count = (f: (r: Row) => boolean) => rows.filter(f).length;
  const matched = rows.filter((r) => r.msg);
  const deltas = matched.flatMap((r) => (r.msg?.kind === "near" ? [r.msg.deltaMs] : []));
  const threadRows = rows.filter((r) => r.thread && r.openThreadTotal !== undefined);
  console.log("\n== 汇总 ==");
  console.log(
    `群会话映射：唯一 ${count((r) => r.chatMap === "unique")} / 重名 ${count((r) => r.chatMap === "ambiguous")} / 未找到 ${count((r) => r.chatMap === "none")} / 无名 ${count((r) => r.chatMap === "unnamed")}`,
  );
  console.log(
    `私聊会话映射：唯一 ${count((r) => r.chatMap === "dm_unique")} / 重名 ${count((r) => r.chatMap === "dm_ambiguous")} / 未找到 ${count((r) => r.chatMap === "dm_none")} / 无名 ${count((r) => r.chatMap === "dm_unnamed")} / 列表不可用 ${count((r) => r.chatMap === "dm_unsupported")}`,
  );
  console.log(
    `消息时间匹配：精确 ${count((r) => r.msg?.kind === "exact")} / 同毫秒多条 ${count((r) => r.msg?.kind === "multi")} / 有偏差 ${deltas.length}${deltas.length ? `（Δ=${deltas.join(",")}ms）` : ""} / 未找到 ${count((r) => r.msg?.kind === "none")}`,
  );
  if (threadRows.length) {
    const cachedRatio = threadRows.map((r) => `${r.gwThreadCached}/${r.openThreadTotal}`).join(" ");
    console.log(
      `话题：映射成功 ${count((r) => r.thread && r.threadMapped === true)}/${count((r) => r.thread)}；回复在会话流 ${count((r) => r.thread && r.inChatStream === true)}；话题回复精确 ${count((r) => r.reply?.kind === "exact")}；网关缓存/开放平台话题消息数 ${cachedRatio}`,
    );
  } else {
    console.log(`话题：无可用样本（映射成功 ${count((r) => r.thread && r.threadMapped === true)}/${count((r) => r.thread)}）`);
  }
  console.log(`出错 ${count((r) => !!r.error)} 个`);
}

const invokedPath = process.argv[1];
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  main().catch((e: unknown) => {
    console.error(`验证失败：${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  });
}
