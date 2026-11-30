import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { CtxConvOverride, CtxDraftKind, CtxItemKind, CtxItemStatus, CtxPriority, CtxSource } from "../api/types.ts";

/**
 * 工作图谱存储：观测（原始信号）→ 项目 / 事项 / 知识 / 动态 / 人 / 冲突 / 草稿，每条事实挂证据。
 * 和账本共用一个 SQLite 文件。所有写入都是幂等的：观测按来源 ID 去重，事项按强标识（Meego 节点、飞书任务）去重。
 */

export interface Obs {
  id: string;
  source: CtxSource;
  /** 细分类型：at_me / p2p / group / mine / bot / meego_todo / meego_done / minutes / task */
  kind: string;
  /** 会话或容器：chat_id、Meego 工作项、妙记 token */
  conv: string;
  conv_name: string;
  actor_id: string;
  actor_name: string;
  is_me: boolean;
  time: number;
  text: string;
  url: string;
  meta: Record<string, unknown>;
}

export interface ProjectRow {
  id: string;
  name: string;
  aliases: string[];
  refs: string[];
  description: string;
  my_role: string;
  stage: string;
  status: "active" | "legacy" | "archived";
  muted: boolean;
  /** 用户手动设置过静音 / 状态，自动规则不再改 */
  pinned: boolean;
  health: "ok" | "risk" | "blocked" | "unknown";
  /** 上级项目（两层：产品 / 大项目 → 子项目）；空 = 顶层 */
  parent_id: string;
  created: number;
  updated: number;
  last_activity: number;
}

export interface ItemRow {
  id: string;
  title: string;
  kind: CtxItemKind;
  project_id: string;
  status: CtxItemStatus;
  priority: CtxPriority;
  due: number | null;
  counterpart: string;
  next_step: string;
  strong_key: string;
  confidence: number;
  source: CtxSource;
  first_seen: number;
  last_seen: number;
  closed_at: number | null;
  close_reason: string;
  snooze_until: number | null;
  feedback: "" | "right" | "wrong" | "unimportant";
  /** 发提醒卡片的时间（避免重复打扰） */
  nudged_at: number | null;
  /** 用户手动改过状态，模型不能再自动重开 */
  user_locked: boolean;
  meta: Record<string, unknown>;
}

export interface EvidenceRow {
  entity: string;
  entity_id: string;
  obs_id: string;
  quote: string;
  time: number;
}

export interface KnowledgeKbSnapshot {
  kind: KnowledgeRow["kind"];
  title: string;
  content: string;
  confidence: number;
  updated: number;
  /** 触发最新待确认纯 feishu-gateway 覆写的观测 ID；任一观测获 lark-cli 确认后即解冻 */
  pending_obs_ids: string[];
  /** 覆写前目标知识是否具备 KB 同步资格；为 false 表示在 pending_obs_ids 获确认前整条知识均不可同步（防仅确认旧 pw:* 泄露新 pw:* 正文） */
  eligible?: boolean;
}

export interface KnowledgeRow {
  id: string;
  project_id: string;
  kind: "decision" | "conclusion" | "doc" | "howto" | "fact";
  title: string;
  content: string;
  confidence: number;
  created: number;
  updated: number;
  /** 是否曾由人工/命令显式写入或确认（后续即使命中纯 feishu-gateway 合并，仍保持外部知识库同步资格） */
  kb_manual: boolean;
  /** 当已有可同步知识被纯 feishu-gateway 观测覆写时，冻结覆写前的已确认快照，避免未确认网关正文泄露到外部知识库 */
  kb_snapshot: KnowledgeKbSnapshot | null;
}

export interface UpsertKnowledgeOpts {
  /** 人工/命令显式写入（context.knowledge_upsert / 自定义 conflict_resolve）：置 kb_manual=1 并清空冻结快照 */
  manual?: boolean;
  /** 本次写入证据是否全部仅来自未确认的 feishu-gateway（personal_web）：仅更新本地图谱，若命中已有可同步条目则冻结旧快照 */
  pwOnly?: boolean;
  /** 与 pwOnly=true 配套：触发本次纯 feishu-gateway 覆写的观测 ID 列表 */
  pendingObsIds?: string[];
}

export interface UpdateRow {
  id: string;
  project_id: string;
  time: number;
  summary: string;
  created: number;
}

export interface PersonRow {
  id: string;
  name: string;
  relation: string;
  projects: string[];
  last_seen: number;
}

export interface ConflictRow {
  id: string;
  project_id: string;
  topic: string;
  claims: { claim: string; obs_id: string; quote: string; time: number }[];
  status: "open" | "resolved";
  resolution: string;
  created: number;
}

export interface DraftRow {
  id: string;
  item_id: string;
  project_id: string;
  kind: CtxDraftKind;
  target: Record<string, string>;
  target_label: string;
  content: string;
  status: "proposed" | "approved" | "sent" | "discarded" | "failed";
  error: string;
  created: number;
  updated: number;
}

export interface SessionRow {
  /** 会话作用域：brain:global | project:<rootId> | global */
  scope: string;
  /** 豆包侧边栏展示名，如 "Avatar · 全局大脑" / "Avatar · 方舟 Managed Agents" */
  title: string;
  harness: string;
  session_id: string;
  turns: number;
  created: number;
  updated: number;
}

type Row = Record<string, unknown>;
const j = <T>(v: unknown, d: T): T => {
  try {
    return v ? (JSON.parse(String(v)) as T) : d;
  } catch {
    return d;
  }
};

/** 名称归一：去空白、标点、大小写，用于项目 / 人的匹配 */
export function norm(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\s「」【】\[\]()（）《》<>"'“”‘’·,，.。:：;；!！?？/\\|_\-—]+/g, "")
    .trim();
}

/** 会话名未知时（只有占位名），正文至少这么长才认为是同一条消息 */
const WEAK_MERGE_MIN_CHARS = 8;

/** 提取真实会话名：剥离 "私聊：" 前缀后排除占位名（空 / "私聊" / "本人" / 纯数字）；群聊排除 "群聊" / "群聊(...)" */
export function realConvName(s: string): string {
  const t = s.trim();
  if (!t) return "";
  if (t.startsWith("私聊：")) {
    const rest = t.slice("私聊：".length).trim();
    if (!rest || rest === "私聊" || rest === "本人" || !isRealActorName(rest)) return "";
    return rest;
  }
  if (/^(群聊|私聊)($|\()/.test(t)) return "";
  return t;
}

/** 占位会话名（个人 Web 未查到名称时的“群聊(…)”/“私聊：数字”，或 lark-cli 缺 chat_name 时的“群聊”/“私聊”）不能证明是同一会话 */
export function isRealConvName(s: string): boolean {
  return !!realConvName(s);
}

/** 个人 Web 拿不到姓名时 actor_name 是原生数字 ID，不能用来比对 */
export function isRealActorName(s: string): boolean {
  return !!s && !/^\d+$/.test(s);
}

/**
 * 判断一条观测是否仅来自 feishu-gateway（personal_web）实时通道且尚未被 lark-cli 定时采集确认。
 * 当 lark-cli 定时采集随后拉到同一条消息时：
 *   - 强匹配合并会回填 open_message_id；
 *   - 弱匹配（会话名未知）在严格不回填 open_chat_id/open_message_id 的前提下会打上 lark_confirmed=true；
 * 两者均视为已被 lark-cli 确认。
 */
export function isPersonalWebOnlyObs(o: Pick<Obs, "id" | "meta">): boolean {
  const isPw = o.id.startsWith("pw:") || o.meta?.transport === "personal_web";
  if (!isPw) return false;
  const openMsgId = typeof o.meta?.open_message_id === "string" ? o.meta.open_message_id.trim() : "";
  if (openMsgId || o.meta?.lark_confirmed === true) return false;
  return true;
}

/** 判断单条证据是否仅来自 feishu-gateway（personal_web）且未被 lark-cli 确认；原观测缺失时对 pw:* 按 fail-closed 视为仅网关来源。 */
export function isPersonalWebOnlyEvidence(store: Pick<ContextStore, "obs">, obsId: string): boolean {
  const o = store.obs(obsId);
  if (!o) return obsId.startsWith("pw:");
  return isPersonalWebOnlyObs(o);
}

/** 冻结快照是否仍然有效（即触发覆写的纯 feishu-gateway 观测尚未获得 lark-cli 确认）。 */
export function isKnowledgeSnapshotActive(store: Pick<ContextStore, "obs">, snap: KnowledgeKbSnapshot | null): boolean {
  if (!snap) return false;
  if (!snap.pending_obs_ids.length) return true;
  return !snap.pending_obs_ids.some((id) => !isPersonalWebOnlyEvidence(store, id));
}

/** 跨通道判断两条观测是否同一条消息：会话名或发送人明确不同 → none；已确认同一会话（别名命中或真实会话名一致）→ strong；否则 weak。 */
function crossMatch(a: Row, b: Pick<Obs, "conv_name" | "actor_name">, sameChatAlias = false): "strong" | "weak" | "none" {
  const aActor = String(a.actor_name ?? "");
  if (isRealActorName(aActor) && isRealActorName(b.actor_name) && aActor !== b.actor_name) return "none";
  if (sameChatAlias) return "strong";
  const aConv = realConvName(String(a.conv_name ?? ""));
  const bConv = realConvName(b.conv_name);
  const convKnown = !!aConv && !!bConv;
  if (convKnown && aConv !== bConv) return "none";
  return convKnown ? "strong" : "weak";
}

function grams(s: string): Set<string> {
  const n = norm(s);
  const g = new Set<string>();
  for (let i = 0; i < n.length - 1; i++) g.add(n.slice(i, i + 2));
  if (n.length === 1) g.add(n);
  return g;
}

/** 重合度（字符二元组 交集 / 较短一方）：长句换个说法时比 Jaccard 更稳，用于冲突去重 */
export function overlap(a: string, b: string): number {
  const x = grams(a);
  const y = grams(b);
  if (!x.size || !y.size) return 0;
  let inter = 0;
  for (const g of x) if (y.has(g)) inter++;
  return inter / Math.min(x.size, y.size);
}

/** 两个冲突是不是同一个问题：同一项目，且话题高度重合或引用了同一条消息 */
export function sameConflict(a: { project_id: string; topic: string; claims: { obs_id: string }[] }, b: { project_id: string; topic: string; claims: { obs_id: string }[] }): boolean {
  if (a.project_id !== b.project_id) return false;
  if (a.claims.some((x) => x.obs_id && b.claims.some((y) => y.obs_id === x.obs_id))) return true;
  return similarity(a.topic, b.topic) >= 0.5 || overlap(a.topic, b.topic) >= 0.5;
}

/** 标题相似度（字符二元组 Jaccard），中文友好 */
export function similarity(a: string, b: string): number {
  const grams = (s: string) => {
    const n = norm(s);
    const g = new Set<string>();
    for (let i = 0; i < n.length - 1; i++) g.add(n.slice(i, i + 2));
    if (n.length === 1) g.add(n);
    return g;
  };
  const x = grams(a);
  const y = grams(b);
  if (!x.size || !y.size) return 0;
  let inter = 0;
  for (const g of x) if (y.has(g)) inter++;
  return inter / (x.size + y.size - inter);
}

const newId = (prefix: string) => `${prefix}_${randomUUID().slice(0, 12)}`;
export const hashId = (prefix: string, s: string) => `${prefix}_${createHash("sha1").update(s).digest("hex").slice(0, 16)}`;

export class ContextStore {
  db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS ctx_obs (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, kind TEXT NOT NULL, conv TEXT NOT NULL DEFAULT '', conv_name TEXT NOT NULL DEFAULT '',
        actor_id TEXT NOT NULL DEFAULT '', actor_name TEXT NOT NULL DEFAULT '', is_me INTEGER NOT NULL DEFAULT 0, time INTEGER NOT NULL,
        text TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '', meta TEXT NOT NULL DEFAULT '{}',
        ingested INTEGER NOT NULL, processed INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS ctx_obs_pending ON ctx_obs (processed, conv, time);
      CREATE INDEX IF NOT EXISTS ctx_obs_conv ON ctx_obs (conv, time);
      CREATE TABLE IF NOT EXISTS ctx_project (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, aliases TEXT NOT NULL DEFAULT '[]', refs TEXT NOT NULL DEFAULT '[]',
        description TEXT NOT NULL DEFAULT '', my_role TEXT NOT NULL DEFAULT '', stage TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active', muted INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0,
        health TEXT NOT NULL DEFAULT 'unknown', created INTEGER NOT NULL, updated INTEGER NOT NULL, last_activity INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS ctx_item (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL, project_id TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open',
        priority TEXT NOT NULL DEFAULT 'medium', due INTEGER, counterpart TEXT NOT NULL DEFAULT '', next_step TEXT NOT NULL DEFAULT '',
        strong_key TEXT, confidence REAL NOT NULL DEFAULT 0.7, source TEXT NOT NULL DEFAULT 'im',
        first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, closed_at INTEGER, close_reason TEXT NOT NULL DEFAULT '',
        snooze_until INTEGER, feedback TEXT NOT NULL DEFAULT '', nudged_at INTEGER, user_locked INTEGER NOT NULL DEFAULT 0,
        meta TEXT NOT NULL DEFAULT '{}');
      CREATE UNIQUE INDEX IF NOT EXISTS ctx_item_strong ON ctx_item (strong_key) WHERE strong_key IS NOT NULL AND strong_key != '';
      CREATE INDEX IF NOT EXISTS ctx_item_status ON ctx_item (status, project_id);
      CREATE TABLE IF NOT EXISTS ctx_evidence (
        id INTEGER PRIMARY KEY AUTOINCREMENT, entity TEXT NOT NULL, entity_id TEXT NOT NULL, obs_id TEXT NOT NULL,
        quote TEXT NOT NULL DEFAULT '', time INTEGER NOT NULL DEFAULT 0, UNIQUE (entity, entity_id, obs_id));
      CREATE INDEX IF NOT EXISTS ctx_evidence_entity ON ctx_evidence (entity, entity_id);
      CREATE INDEX IF NOT EXISTS ctx_evidence_obs ON ctx_evidence (obs_id);
      CREATE TABLE IF NOT EXISTS ctx_knowledge (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL,
        confidence REAL NOT NULL DEFAULT 0.7, created INTEGER NOT NULL, updated INTEGER NOT NULL,
        kb_manual INTEGER NOT NULL DEFAULT 0, kb_snapshot TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS ctx_update (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT '', time INTEGER NOT NULL, summary TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS ctx_update_time ON ctx_update (time);
      CREATE TABLE IF NOT EXISTS ctx_person (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, relation TEXT NOT NULL DEFAULT '', projects TEXT NOT NULL DEFAULT '[]', last_seen INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS ctx_conflict (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT '', topic TEXT NOT NULL, claims TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'open', resolution TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ctx_feedback (
        id INTEGER PRIMARY KEY AUTOINCREMENT, entity TEXT NOT NULL, entity_id TEXT NOT NULL, verdict TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '', snapshot TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ctx_draft (
        id TEXT PRIMARY KEY, item_id TEXT NOT NULL DEFAULT '', project_id TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL,
        target TEXT NOT NULL DEFAULT '{}', target_label TEXT NOT NULL DEFAULT '', content TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'proposed', error TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ctx_mute_conv (conv TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ctx_conv_pref (conv TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', mode TEXT NOT NULL, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ctx_pw_alias (kind TEXT NOT NULL, native_id TEXT NOT NULL, value TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (kind, native_id));
      CREATE TABLE IF NOT EXISTS ctx_session (
        scope TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', harness TEXT NOT NULL DEFAULT '',
        session_id TEXT NOT NULL, turns INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL, updated INTEGER NOT NULL);
    `);
    // 迁移：子项目
    const cols = new Set((db.prepare("PRAGMA table_info(ctx_project)").all() as { name: string }[]).map((c) => c.name));
    if (!cols.has("parent_id")) db.exec("ALTER TABLE ctx_project ADD COLUMN parent_id TEXT NOT NULL DEFAULT ''");
    // 迁移：知识库来源保护（手工标记 + 纯 feishu-gateway 覆写冻结快照）
    const knwCols = new Set((db.prepare("PRAGMA table_info(ctx_knowledge)").all() as { name: string }[]).map((c) => c.name));
    if (!knwCols.has("kb_manual")) {
      db.exec("ALTER TABLE ctx_knowledge ADD COLUMN kb_manual INTEGER NOT NULL DEFAULT 0");
      db.exec(
        "UPDATE ctx_knowledge SET kb_manual = 1 WHERE NOT EXISTS (SELECT 1 FROM ctx_evidence e WHERE e.entity = 'knowledge' AND e.entity_id = ctx_knowledge.id)",
      );
    }
    if (!knwCols.has("kb_snapshot")) {
      db.exec("ALTER TABLE ctx_knowledge ADD COLUMN kb_snapshot TEXT NOT NULL DEFAULT ''");
    }
  }

  private txDepth = 0;
  /** 事务（可嵌套：内层直接并入外层） */
  tx<T>(fn: () => T): T {
    if (this.txDepth) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.txDepth++;
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // SQLite may already have rolled back automatically
      }
      throw e;
    } finally {
      this.txDepth--;
    }
  }

  // ───────── 观测 ─────────

  /**
   * 幂等写入观测；同 ID 已存在且内容变化（消息被编辑）时更新并重新标为待处理。
   * 当飞书定时采集（im:*）与个人 Web 实时推送（pw:*）先后收到同一条消息时，按「同说话人 + 同会话类型 + 15 秒内 + 正文规范化一致」
   * 自动合并，并把开放平台 message_id / chat_id / 群名 / 姓名回填到既有观测，避免重复理解。
   * 返回新增或变化的数量。
   * 注意：当本方法嵌套在外层 `store.tx()` 内执行时，`opts.onLarkConfirm` 会在外层事务提交前触发，
   * 调用方应仅收集 ID，并在外层事务提交后再执行外部副作用。
   */
  addObs(list: Obs[], opts?: { onLarkConfirm?: (obsId: string) => void }): number {
    const now = Date.now();
    const get = this.db.prepare("SELECT text, kind, meta FROM ctx_obs WHERE id = ?");
    const nearIm = this.db.prepare(
      `SELECT id, conv, conv_name, actor_id, actor_name, text, url, meta FROM ctx_obs
       WHERE source = 'im' AND is_me = ? AND time BETWEEN ? AND ? AND id LIKE ? LIMIT 30`,
    );
    const enrich = this.db.prepare("UPDATE ctx_obs SET conv_name = ?, actor_name = ?, url = ?, meta = ? WHERE id = ?");
    const enrichMetaOnly = this.db.prepare("UPDATE ctx_obs SET meta = ? WHERE id = ?");
    const ins = this.db.prepare(
      `INSERT INTO ctx_obs (id, source, kind, conv, conv_name, actor_id, actor_name, is_me, time, text, url, meta, ingested, processed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    );
    const upd = this.db.prepare("UPDATE ctx_obs SET text = ?, meta = ?, processed = 0 WHERE id = ?");
    let n = 0;
    const larkConfirmedIds: string[] = [];
    this.tx(() => {
      for (const o of list) {
        if (!o.id || !o.time) continue;
        const cur = get.get(o.id) as { text: string; kind: string; meta: string } | undefined;
        const incomingAtMe = o.kind === "at_me" || o.meta?.at_me === true;
        if (!cur) {
          if (o.source === "im" && (o.id.startsWith("im:") || o.id.startsWith("pw:"))) {
            const nt = norm(o.text);
            if (nt.length >= 2) {
              const otherPrefix = o.id.startsWith("im:") ? "pw:%" : "im:%";
              const inChatType = String(o.meta.chat_type ?? "");
              const cands = nearIm.all(o.is_me ? 1 : 0, o.time - 15_000, o.time + 15_000, otherPrefix) as Row[];
              let strong = false;
              const hit = cands.find((c) => {
                if (norm(String(c.text ?? "")) !== nt) return false;
                const cMeta = j<Record<string, unknown>>(c.meta, {});
                const cChatType = String(cMeta.chat_type ?? "");
                if (inChatType && cChatType && inChatType !== cChatType) return false;
                const isIncomingLark = o.id.startsWith("im:");
                const nativeChat = String(isIncomingLark ? (cMeta.native_chat_id ?? "") : (o.meta.native_chat_id ?? ""));
                const openChat = isIncomingLark ? o.conv : String(c.conv ?? "");
                const mappedOpen = nativeChat ? this.pwAlias("chat", nativeChat) : undefined;
                if (mappedOpen && openChat.startsWith("oc_") && mappedOpen !== openChat) return false;
                const sameChatAlias = !!mappedOpen && mappedOpen === openChat;
                const m = crossMatch(c, o, sameChatAlias);
                if (m === "none" || (m === "weak" && nt.length < WEAK_MERGE_MIN_CHARS)) return false;
                strong = m === "strong";
                return true;
              });
              // 弱匹配（会话名未知）只丢弃重复观测、记录原生消息 ID → 既有观测 ID 以支持撤回联动删除；
              // 不回填 chat/actor 别名或 open_chat_id/open_message_id，防止回复路由跨会话串线；
              // 若入库方是 lark-cli（im:*），仅在 hit.meta 打上独立的 lark_confirmed 标记用于知识库来源判定。
              if (hit && !strong) {
                if (o.id.startsWith("pw:")) {
                  const nativeMsg = String(o.meta.native_message_id ?? o.id.slice(3));
                  if (nativeMsg) this.setPwAlias("msg", nativeMsg, String(hit.id));
                } else if (o.id.startsWith("im:")) {
                  const hitMeta = j<Record<string, unknown>>(hit.meta, {});
                  if (isPersonalWebOnlyObs({ id: String(hit.id), meta: hitMeta })) {
                    enrichMetaOnly.run(JSON.stringify({ ...hitMeta, lark_confirmed: true }), String(hit.id));
                    larkConfirmedIds.push(String(hit.id));
                  }
                }
                continue;
              }
              if (hit) {
                const hitMeta = j<Record<string, unknown>>(hit.meta, {});
                const isIncomingLark = o.id.startsWith("im:");
                const wasPwOnly = isPersonalWebOnlyObs({ id: String(hit.id), meta: hitMeta });
                const nativeChat = String(isIncomingLark ? (hitMeta.native_chat_id ?? "") : (o.meta.native_chat_id ?? ""));
                const openChat = isIncomingLark ? o.conv : String(hit.conv ?? "");
                if (nativeChat && openChat.startsWith("oc_")) this.setPwAlias("chat", nativeChat, openChat);
                const learnedChatName =
                  realConvName(isIncomingLark ? o.conv_name : String(hit.conv_name ?? "")) ||
                  realConvName(isIncomingLark ? String(hit.conv_name ?? "") : o.conv_name);
                if (nativeChat && learnedChatName) this.setPwAlias("chat_name", nativeChat, learnedChatName);
                const nativeActor = isIncomingLark ? String(hit.actor_id ?? "") : o.actor_id;
                const larkActorName = isIncomingLark ? o.actor_name : String(hit.actor_name ?? "");
                if (!o.is_me && nativeActor && isRealActorName(larkActorName)) this.setPwAlias("actor", nativeActor, larkActorName);
                const nativeMsg = isIncomingLark ? "" : String(o.meta.native_message_id ?? o.id.slice(3));
                if (nativeMsg) this.setPwAlias("msg", nativeMsg, String(hit.id));
                const openMessageId = isIncomingLark ? String(o.meta.message_id || o.id.slice(3)).trim() : "";
                const mergedMeta = isIncomingLark
                  ? {
                      ...hitMeta,
                      open_message_id: openMessageId,
                      open_chat_id: o.conv,
                      open_actor_id: o.actor_id,
                      ...(incomingAtMe ? { at_me: true } : {}),
                    }
                  : {
                      ...hitMeta,
                      native_message_id: nativeMsg,
                      native_chat_id: String(o.meta.native_chat_id ?? ""),
                      native_root_id: String(o.meta.native_root_id ?? ""),
                      ...(incomingAtMe ? { at_me: true } : {}),
                    };
                const curConvName = String(hit.conv_name ?? "");
                const betterConv = isIncomingLark && isRealConvName(o.conv_name) && !isRealConvName(curConvName) ? o.conv_name : curConvName;
                const curActorName = String(hit.actor_name ?? "");
                const betterActor =
                  isIncomingLark && o.actor_name && (!curActorName || /^\d+$/.test(curActorName)) ? o.actor_name : curActorName;
                const betterUrl = String(hit.url ?? "") || o.url;
                enrich.run(betterConv, betterActor, betterUrl, JSON.stringify(mergedMeta), String(hit.id));
                if (isIncomingLark && wasPwOnly && openMessageId) larkConfirmedIds.push(String(hit.id));
                continue;
              }
            }
          }
          ins.run(o.id, o.source, o.kind, o.conv, o.conv_name, o.actor_id, o.actor_name, o.is_me ? 1 : 0, o.time, o.text, o.url, JSON.stringify(o.meta ?? {}), now);
          n++;
        } else {
          const curMeta = j<Record<string, unknown>>(cur.meta, {});
          const curAtMe = cur.kind === "at_me" || curMeta.at_me === true;
          if (cur.text !== o.text) {
            // 编辑更新时保留已学到的 open_chat_id / open_actor_id，但对 pw:* 清除 open_message_id / lark_confirmed（fail-closed：新正文未经 lark-cli 确认）
            const preservedOpen: Record<string, unknown> = {};
            if (typeof curMeta.open_chat_id === "string" && curMeta.open_chat_id) preservedOpen.open_chat_id = curMeta.open_chat_id;
            if (typeof curMeta.open_actor_id === "string" && curMeta.open_actor_id) preservedOpen.open_actor_id = curMeta.open_actor_id;
            const nextMeta: Record<string, unknown> = {
              ...preservedOpen,
              ...(o.meta ?? {}),
              ...(curAtMe || incomingAtMe ? { at_me: true } : {}),
            };
            if (o.id.startsWith("pw:") || nextMeta.transport === "personal_web") {
              delete nextMeta.open_message_id;
              delete nextMeta.lark_confirmed;
            }
            upd.run(o.text, JSON.stringify(nextMeta), o.id);
            n++;
          } else if (incomingAtMe && !curAtMe) {
            // 同 ID 消息之前以普通群/机器人消息入库（可能已被跳为背景），后经 --is-at-me 补齐 @我 标记时重新进入待处理
            upd.run(cur.text, JSON.stringify({ ...curMeta, at_me: true }), o.id);
            n++;
          }
        }
      }
    });
    if (opts?.onLarkConfirm && larkConfirmedIds.length) {
      for (const id of larkConfirmedIds) opts.onLarkConfirm(id);
    }
    return n;
  }

  /** 写入背景历史观测（只插未出现过且未跨通道命中的记录，直接标为已处理，供 convWindow 作为上下文背景） */
  addBackgroundObs(list: Obs[]): number {
    const now = Date.now();
    const get = this.db.prepare("SELECT 1 FROM ctx_obs WHERE id = ?");
    const nearIm = this.db.prepare(
      `SELECT id, conv, text, conv_name, actor_name, meta FROM ctx_obs
       WHERE source = 'im' AND is_me = ? AND time BETWEEN ? AND ? AND id LIKE ? LIMIT 30`,
    );
    const ins = this.db.prepare(
      `INSERT INTO ctx_obs (id, source, kind, conv, conv_name, actor_id, actor_name, is_me, time, text, url, meta, ingested, processed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    );
    let n = 0;
    this.tx(() => {
      for (const o of list) {
        if (!o.id || !o.time) continue;
        if (get.get(o.id)) continue;
        const nt = norm(o.text);
        if (o.source === "im" && (o.id.startsWith("im:") || o.id.startsWith("pw:")) && nt.length >= 2) {
          const otherPrefix = o.id.startsWith("im:") ? "pw:%" : "im:%";
          const inChatType = String(o.meta.chat_type ?? "");
          const cands = nearIm.all(o.is_me ? 1 : 0, o.time - 15_000, o.time + 15_000, otherPrefix) as Row[];
          const dup = cands.find((c) => {
            if (norm(String(c.text ?? "")) !== nt) return false;
            const cMeta = j<Record<string, unknown>>(c.meta, {});
            const cChatType = String(cMeta.chat_type ?? "");
            if (inChatType && cChatType && inChatType !== cChatType) return false;
            const isIncomingLark = o.id.startsWith("im:");
            const nativeChat = String(isIncomingLark ? (cMeta.native_chat_id ?? "") : (o.meta.native_chat_id ?? ""));
            const openChat = isIncomingLark ? o.conv : String(c.conv ?? "");
            const mappedOpen = nativeChat ? this.pwAlias("chat", nativeChat) : undefined;
            if (mappedOpen && openChat.startsWith("oc_") && mappedOpen !== openChat) return false;
            const sameChatAlias = !!mappedOpen && mappedOpen === openChat;
            const m = crossMatch(c, o, sameChatAlias);
            return m === "strong" || (m === "weak" && nt.length >= WEAK_MERGE_MIN_CHARS);
          });
          if (dup) {
            const nativeMsg = o.id.startsWith("pw:") ? String(o.meta.native_message_id ?? o.id.slice(3)) : "";
            if (nativeMsg) this.setPwAlias("msg", nativeMsg, String(dup.id));
            continue;
          }
        }
        ins.run(o.id, o.source, o.kind, o.conv, o.conv_name, o.actor_id, o.actor_name, o.is_me ? 1 : 0, o.time, o.text, o.url, JSON.stringify(o.meta ?? {}), now);
        n++;
      }
    });
    return n;
  }

  /** 删除指定观测（用于消息撤回或编辑清空时移除本地旧正文）。 */
  deleteObs(id: string): boolean {
    const r = this.db.prepare("DELETE FROM ctx_obs WHERE id = ?").run(id);
    return Number(r.changes ?? 0) > 0;
  }

  /**
   * 按个人 Web 原生消息 ID 删掉所有对应本地观测（用于撤回/编辑清空联动删除）：
   * 同时覆盖直接入库的 `pw:<id>`、跨通道强匹配回填 `meta.native_message_id` 的 `im:*`，
   * 以及弱匹配/背景去重时记在 `ctx_pw_alias('msg', id)` 的 `im:*`。
   */
  deleteByNativeMessageId(nativeId: string): number {
    const id = nativeId.trim();
    if (!id) return 0;
    let deleted = 0;
    this.tx(() => {
      const r1 = this.db.prepare("DELETE FROM ctx_obs WHERE id = ?").run(`pw:${id}`);
      deleted += Number(r1.changes ?? 0);
      const mapped = this.pwAlias("msg", id);
      if (mapped && mapped !== `pw:${id}`) {
        const r2 = this.db.prepare("DELETE FROM ctx_obs WHERE id = ?").run(mapped);
        deleted += Number(r2.changes ?? 0);
      }
      const r3 = this.db
        .prepare("DELETE FROM ctx_obs WHERE source = 'im' AND json_extract(meta, '$.native_message_id') = ?")
        .run(id);
      deleted += Number(r3.changes ?? 0);
      this.db.prepare("DELETE FROM ctx_pw_alias WHERE kind = 'msg' AND native_id = ?").run(id);
    });
    return deleted;
  }

  obs(id: string): Obs | undefined {
    const r = this.db.prepare("SELECT * FROM ctx_obs WHERE id = ?").get(id) as Row | undefined;
    return r ? this.toObs(r) : undefined;
  }

  private toObs(r: Row): Obs {
    return { ...(r as unknown as Obs), is_me: !!r.is_me, meta: j(r.meta, {}) };
  }

  /** 待理解的会话（按最早未处理观测排序），排除静音会话 */
  pendingConvs(limit: number, sources: string[] = ["im", "minutes", "doc"]): { conv: string; conv_name: string; n: number }[] {
    const q = `SELECT conv, MAX(conv_name) AS conv_name, COUNT(*) AS n, MIN(time) AS t FROM ctx_obs
               WHERE processed = 0 AND source IN (${sources.map(() => "?").join(",")}) AND conv NOT IN (SELECT conv FROM ctx_mute_conv)
               GROUP BY conv ORDER BY t LIMIT ?`;
    return this.db.prepare(q).all(...sources, limit) as { conv: string; conv_name: string; n: number }[];
  }

  pendingCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM ctx_obs WHERE processed = 0 AND source IN ('im','minutes','doc')").get() as { n: number }).n;
  }

  /** 一个会话最近的观测（包含已处理的作为背景） */
  /**
   * 理解窗口：这个会话最早的一批待处理观测（按时间正序，最多 maxFresh 条）+ 它们之前的若干条已处理观测作为背景。
   * 从最早的待处理开始，保证大群 / 停机后积压的消息分几批都能处理到，不会因为只取最近 N 条而永远卡住。
   */
  convWindow(conv: string, maxFresh = 60, context = 12): Obs[] {
    const fresh = this.db.prepare("SELECT * FROM ctx_obs WHERE conv = ? AND processed = 0 ORDER BY time ASC LIMIT ?").all(conv, maxFresh) as Row[];
    if (!fresh.length) return [];
    const t0 = Number(fresh[0].time);
    const before = this.db.prepare("SELECT * FROM ctx_obs WHERE conv = ? AND processed = 1 AND time <= ? ORDER BY time DESC LIMIT ?").all(conv, t0, context) as Row[];
    return [...before.reverse(), ...fresh].map((r) => this.toObs(r));
  }

  convObs(conv: string, since: number, limit = 80): Obs[] {
    const rows = this.db.prepare("SELECT * FROM ctx_obs WHERE conv = ? AND time >= ? ORDER BY time DESC LIMIT ?").all(conv, since, limit) as Row[];
    return rows.map((r) => this.toObs(r)).reverse();
  }

  markProcessed(ids: string[]): void {
    const st = this.db.prepare("UPDATE ctx_obs SET processed = 1 WHERE id = ?");
    this.tx(() => ids.forEach((id) => st.run(id)));
  }

  muteConv(conv: string, name: string, muted: boolean): void {
    this.tx(() => {
      if (muted) {
        this.db.prepare("DELETE FROM ctx_conv_pref WHERE conv = ?").run(conv);
        this.db.prepare("INSERT OR REPLACE INTO ctx_mute_conv (conv, name, at) VALUES (?, ?, ?)").run(conv, name, Date.now());
        this.db.prepare("UPDATE ctx_obs SET processed = 1 WHERE conv = ?").run(conv);
      } else {
        this.db.prepare("DELETE FROM ctx_mute_conv WHERE conv = ?").run(conv);
      }
    });
  }

  mutedConvs(): { conv: string; name: string }[] {
    return this.db.prepare("SELECT conv, name FROM ctx_mute_conv").all() as { conv: string; name: string }[];
  }

  /** 设置会话关注覆盖模式：muted 统一写 ctx_mute_conv，auto 清空覆盖，focus / digest / cold 写 ctx_conv_pref。 */
  setConvPref(conv: string, name: string, mode: CtxConvOverride): void {
    this.tx(() => {
      if (mode === "muted") {
        this.muteConv(conv, name, true);
        return;
      }
      this.db.prepare("DELETE FROM ctx_mute_conv WHERE conv = ?").run(conv);
      if (mode === "auto") {
        this.db.prepare("DELETE FROM ctx_conv_pref WHERE conv = ?").run(conv);
        return;
      }
      this.db
        .prepare("INSERT OR REPLACE INTO ctx_conv_pref (conv, name, mode, updated) VALUES (?, ?, ?, ?)")
        .run(conv, name, mode, Date.now());
      if (mode === "cold") this.markConvNonDirectProcessed(conv);
    });
  }

  convPref(conv: string): { conv: string; name: string; mode: "focus" | "digest" | "cold"; updated: number } | undefined {
    const r = this.db.prepare("SELECT conv, name, mode, updated FROM ctx_conv_pref WHERE conv = ?").get(conv) as
      | { conv: string; name: string; mode: "focus" | "digest" | "cold"; updated: number }
      | undefined;
    return r;
  }

  convPrefs(): { conv: string; name: string; mode: "focus" | "digest" | "cold"; updated: number }[] {
    return this.db.prepare("SELECT conv, name, mode, updated FROM ctx_conv_pref").all() as {
      conv: string;
      name: string;
      mode: "focus" | "digest" | "cold";
      updated: number;
    }[];
  }

  /** 将某个会话中非直接信号（非 @我、非我发言）的待处理观测标为已处理背景，避免冷群堆积阻塞窗口。 */
  markConvNonDirectProcessed(conv: string): number {
    const r = this.db
      .prepare(
        `UPDATE ctx_obs
         SET processed = 1
         WHERE conv = ? AND processed = 0 AND source = 'im'
           AND is_me = 0 AND kind != 'at_me'
           AND COALESCE(json_extract(meta, '$.at_me'), 0) = 0`,
      )
      .run(conv);
    return Number(r.changes ?? 0);
  }

  allPwChatAliases(): { native_id: string; open_id: string }[] {
    return this.db.prepare("SELECT native_id, value AS open_id FROM ctx_pw_alias WHERE kind = 'chat'").all() as {
      native_id: string;
      open_id: string;
    }[];
  }

  allPwChatNames(): { native_id: string; name: string }[] {
    return this.db.prepare("SELECT native_id, value AS name FROM ctx_pw_alias WHERE kind = 'chat_name'").all() as {
      native_id: string;
      name: string;
    }[];
  }

  /** 返回该会话最近一次出现的非占位真实名称（依次回查 ctx_obs 与 ctx_mute_conv） */
  latestRealConvName(conv: string): string {
    const rows = this.db
      .prepare("SELECT conv_name, MAX(time) AS t FROM ctx_obs WHERE conv = ? AND conv_name != '' GROUP BY conv_name ORDER BY t DESC LIMIT 10")
      .all(conv) as { conv_name: string }[];
    for (const r of rows) {
      if (realConvName(r.conv_name)) return r.conv_name;
    }
    const muted = this.db.prepare("SELECT name FROM ctx_mute_conv WHERE conv = ?").get(conv) as { name?: string } | undefined;
    if (muted?.name && realConvName(muted.name)) return muted.name;
    return "";
  }

  /** 同连接写计数 + 跨进程数据版本戳，用于缓存失效判定（零陈旧、无需手动埋点）。 */
  dbChangeStamp(): string {
    const tc = (this.db.prepare("SELECT total_changes() AS tc").get() as { tc: number }).tc;
    const dv = (this.db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
    return `${tc}:${dv}`;
  }

  /**
   * 个人 Web 原生 ID 与本地/开放平台的对应：
   *   - `chat`：原生会话 ID → 开放平台 `oc_` ID（跨通道强匹配）
   *   - `actor`：原生用户 ID → 真实姓名（跨通道强匹配）
   *   - `chat_name`：原生会话 ID → 已学到的真实会话/私聊对端名（供私聊本人发言与发送前排除核对）
   *   - `msg`：原生消息 ID → 已合并的 `ctx_obs.id`（供撤回墓碑联动删除 `im:*` 观测）
   */
  setPwAlias(kind: "chat" | "actor" | "chat_name" | "msg", nativeId: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO ctx_pw_alias (kind, native_id, value, at) VALUES (?, ?, ?, ?)").run(kind, nativeId, value, Date.now());
  }

  pwAlias(kind: "chat" | "actor" | "chat_name" | "msg", nativeId: string): string {
    const r = this.db.prepare("SELECT value FROM ctx_pw_alias WHERE kind = ? AND native_id = ?").get(kind, nativeId) as { value: string } | undefined;
    return r?.value ?? "";
  }

  // ───────── 项目 ─────────

  private toProject(r: Row): ProjectRow {
    return { ...(r as unknown as ProjectRow), aliases: j(r.aliases, []), refs: j(r.refs, []), muted: !!r.muted, pinned: !!r.pinned, parent_id: String(r.parent_id ?? "") };
  }

  projects(o: { includeLegacy?: boolean } = {}): ProjectRow[] {
    const rows = this.db.prepare("SELECT * FROM ctx_project ORDER BY last_activity DESC").all() as Row[];
    return rows.map((r) => this.toProject(r)).filter((p) => o.includeLegacy || (p.status === "active" && !p.muted));
  }

  project(id: string): ProjectRow | undefined {
    const r = this.db.prepare("SELECT * FROM ctx_project WHERE id = ?").get(id) as Row | undefined;
    return r ? this.toProject(r) : undefined;
  }

  /** 按 ID、名称、别名、引用（如 story#123）找项目 */
  findProject(key: string): ProjectRow | undefined {
    if (!key) return undefined;
    const byId = this.project(key);
    if (byId) return byId;
    const k = norm(key);
    const all = this.projects({ includeLegacy: true });
    return (
      all.find((p) => norm(p.name) === k || p.aliases.some((a) => norm(a) === k) || p.refs.some((r) => norm(r) === k)) ??
      // 模糊匹配只用于模型识别出的项目；系统项目（Meego 空间、飞书任务，id 以 sys_ 开头）只按精确名称匹配
      all.find((p) => !p.id.startsWith("sys_") && k.length >= 4 && (norm(p.name).includes(k) || k.includes(norm(p.name))) && similarity(p.name, key) > 0.5)
    );
  }

  /** 创建或合并项目（名称 / 别名 / 引用任一命中即合并） */
  upsertProject(p: Partial<ProjectRow> & { name: string }, activityAt = Date.now()): ProjectRow {
    const now = Date.now();
    // 指定了 sys_ 开头的 id：只按 id 匹配（不存在就用这个 id 新建），避免和名字相近的项目合并
    const hit = p.id?.startsWith("sys_")
      ? this.project(p.id)
      : (p.id && this.project(p.id)) || this.findProject(p.name) || (p.refs ?? []).map((r) => this.findProject(r)).find(Boolean) || (p.aliases ?? []).map((a) => this.findProject(a)).find(Boolean);
    if (hit) {
      const aliases = [...new Set([...hit.aliases, ...(p.aliases ?? []), ...(norm(p.name) !== norm(hit.name) ? [p.name] : [])])].slice(0, 20);
      const refs = [...new Set([...hit.refs, ...(p.refs ?? [])])].slice(0, 50);
      this.db
        .prepare(
          `UPDATE ctx_project SET aliases = ?, refs = ?, description = ?, my_role = ?, stage = ?, health = ?, status = ?, parent_id = ?, updated = ?, last_activity = MAX(last_activity, ?) WHERE id = ?`,
        )
        .run(
          JSON.stringify(aliases),
          JSON.stringify(refs),
          p.description || hit.description,
          p.my_role || hit.my_role,
          p.stage || hit.stage,
          p.health || hit.health,
          hit.pinned ? hit.status : (p.status ?? hit.status),
          p.parent_id !== undefined && p.parent_id !== hit.id && !hit.pinned ? p.parent_id : hit.parent_id,
          now,
          activityAt,
          hit.id,
        );
      return this.project(hit.id)!;
    }
    const id = p.id || newId("prj");
    this.db
      .prepare(
        `INSERT INTO ctx_project (id, name, aliases, refs, description, my_role, stage, status, muted, health, parent_id, created, updated, last_activity)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, p.name, JSON.stringify(p.aliases ?? []), JSON.stringify(p.refs ?? []), p.description ?? "", p.my_role ?? "", p.stage ?? "", p.status ?? "active", p.muted ? 1 : 0, p.health ?? "unknown", p.parent_id ?? "", now, now, activityAt);
    return this.project(id)!;
  }

  setProject(id: string, patch: { status?: ProjectRow["status"]; muted?: boolean; pinned?: boolean; health?: ProjectRow["health"]; parent_id?: string }): void {
    const p = this.project(id);
    if (!p) return;
    this.db
      .prepare("UPDATE ctx_project SET status = ?, muted = ?, pinned = ?, health = ?, parent_id = ?, updated = ? WHERE id = ?")
      .run(patch.status ?? p.status, (patch.muted ?? p.muted) ? 1 : 0, (patch.pinned ?? p.pinned) ? 1 : 0, patch.health ?? p.health, patch.parent_id ?? p.parent_id, Date.now(), id);
  }

  /** 子项目 */
  children(id: string): ProjectRow[] {
    return (this.db.prepare("SELECT * FROM ctx_project WHERE parent_id = ? ORDER BY last_activity DESC").all(id) as Row[]).map((r) => this.toProject(r));
  }

  /** 项目实际是否可见：自己或上级被静音 / 不再活跃都算隐藏 */
  hidden(p: ProjectRow | undefined): boolean {
    if (!p) return false;
    if (p.muted || p.status !== "active") return true;
    const parent = p.parent_id ? this.project(p.parent_id) : undefined;
    return !!parent && (parent.muted || parent.status !== "active");
  }

  /** 把事项 / 知识 / 动态 / 冲突挪到另一个项目（拆分子项目用） */
  moveTo(projectId: string, ids: { items?: string[]; knowledge?: string[]; updates?: string[]; conflicts?: string[] }): number {
    let n = 0;
    const run = (table: string, list: string[] = []) => {
      const st = this.db.prepare(`UPDATE ${table} SET project_id = ? WHERE id = ?`);
      for (const id of list) n += Number(st.run(projectId, id).changes);
    };
    this.tx(() => {
      run("ctx_item", ids.items);
      run("ctx_knowledge", ids.knowledge);
      run("ctx_update", ids.updates);
      run("ctx_conflict", ids.conflicts);
    });
    return n;
  }

  // ───────── 事项 ─────────

  private toItem(r: Row): ItemRow {
    return { ...(r as unknown as ItemRow), user_locked: !!r.user_locked, meta: j(r.meta, {}), strong_key: String(r.strong_key ?? "") };
  }

  item(id: string): ItemRow | undefined {
    const r = this.db.prepare("SELECT * FROM ctx_item WHERE id = ?").get(id) as Row | undefined;
    return r ? this.toItem(r) : undefined;
  }

  itemByKey(key: string): ItemRow | undefined {
    const r = this.db.prepare("SELECT * FROM ctx_item WHERE strong_key = ?").get(key) as Row | undefined;
    return r ? this.toItem(r) : undefined;
  }

  items(f: { status?: CtxItemStatus[]; project_id?: string; source?: CtxSource; kinds?: CtxItemKind[]; limit?: number } = {}): ItemRow[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (f.status?.length) {
      where.push(`status IN (${f.status.map(() => "?").join(",")})`);
      args.push(...f.status);
    }
    if (f.kinds?.length) {
      where.push(`kind IN (${f.kinds.map(() => "?").join(",")})`);
      args.push(...f.kinds);
    }
    if (f.project_id) {
      where.push("project_id = ?");
      args.push(f.project_id);
    }
    if (f.source) {
      where.push("source = ?");
      args.push(f.source);
    }
    const q = `SELECT * FROM ctx_item ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY last_seen DESC LIMIT ?`;
    return (this.db.prepare(q).all(...args, f.limit ?? 1000) as Row[]).map((r) => this.toItem(r));
  }

  /** 同一项目里标题相近的未关闭事项（去重用） */
  similarOpenItem(projectId: string, title: string, kind?: CtxItemKind): ItemRow | undefined {
    const cands = this.items({ status: ["open", "snoozed"], project_id: projectId, limit: 300 });
    let best: { it: ItemRow; s: number } | undefined;
    for (const it of cands) {
      const s = similarity(it.title, title) + (kind && it.kind === kind ? 0.05 : 0);
      if (s >= 0.55 && (!best || s > best.s)) best = { it, s };
    }
    return best?.it;
  }

  /**
   * 创建或更新事项。优先按强标识合并，其次按 ID，再其次按同项目相似标题。
   * 用户锁定（手动完成 / 驳回）的事项不会被模型重新打开。
   */
  upsertItem(p: Partial<ItemRow> & { title: string; kind: CtxItemKind }, seenAt = Date.now()): { item: ItemRow; created: boolean } {
    const now = Date.now();
    const hit =
      (p.strong_key && this.itemByKey(p.strong_key)) ||
      (p.id && this.item(p.id)) ||
      // 有强标识（Meego 节点、飞书任务）的事项只按强标识合并：标题相近的不同工作项不能合成一件
      (!p.strong_key && p.project_id && this.similarOpenItem(p.project_id, p.title, p.kind)) ||
      undefined;
    if (hit) {
      let status = p.status ?? hit.status;
      if (hit.user_locked && (hit.status === "done" || hit.status === "dismissed")) status = hit.status;
      const closing = (status === "done" || status === "dismissed") && hit.status !== status;
      this.db
        .prepare(
          `UPDATE ctx_item SET title = ?, kind = ?, project_id = ?, status = ?, priority = ?, due = ?, counterpart = ?, next_step = ?,
             confidence = ?, last_seen = MAX(last_seen, ?), closed_at = ?, close_reason = ?, meta = ? WHERE id = ?`,
        )
        .run(
          p.title || hit.title,
          p.kind || hit.kind,
          p.project_id || hit.project_id,
          status,
          p.priority ?? hit.priority,
          p.due !== undefined ? p.due : hit.due,
          p.counterpart || hit.counterpart,
          p.next_step || hit.next_step,
          Math.max(hit.confidence, p.confidence ?? 0),
          seenAt,
          closing ? now : status === "open" ? null : hit.closed_at,
          closing ? (p.close_reason ?? "") : status === "open" ? "" : hit.close_reason,
          JSON.stringify({ ...hit.meta, ...(p.meta ?? {}) }),
          hit.id,
        );
      return { item: this.item(hit.id)!, created: false };
    }
    const id = p.id || newId("itm");
    this.db
      .prepare(
        `INSERT INTO ctx_item (id, title, kind, project_id, status, priority, due, counterpart, next_step, strong_key, confidence, source,
           first_seen, last_seen, closed_at, close_reason, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        p.title,
        p.kind,
        p.project_id ?? "",
        p.status ?? "open",
        p.priority ?? "medium",
        p.due ?? null,
        p.counterpart ?? "",
        p.next_step ?? "",
        p.strong_key || null,
        p.confidence ?? 0.7,
        p.source ?? "im",
        seenAt,
        seenAt,
        p.status === "done" || p.status === "dismissed" ? now : null,
        p.close_reason ?? "",
        JSON.stringify(p.meta ?? {}),
      );
    return { item: this.item(id)!, created: true };
  }

  /** 用户操作事项状态（锁定，模型不再自动改回） */
  setItemStatus(id: string, status: CtxItemStatus, o: { reason?: string; snoozeUntil?: number | null; lock?: boolean } = {}): ItemRow | undefined {
    const it = this.item(id);
    if (!it) return undefined;
    const closed = status === "done" || status === "dismissed";
    this.db
      .prepare("UPDATE ctx_item SET status = ?, closed_at = ?, close_reason = ?, snooze_until = ?, user_locked = ? WHERE id = ?")
      .run(status, closed ? Date.now() : null, o.reason ?? "", status === "snoozed" ? (o.snoozeUntil ?? null) : null, (o.lock ?? true) ? 1 : 0, id);
    return this.item(id);
  }

  setItemField(id: string, patch: { nudged_at?: number; feedback?: ItemRow["feedback"]; project_id?: string; meta?: Record<string, unknown> }): void {
    const it = this.item(id);
    if (!it) return;
    this.db
      .prepare("UPDATE ctx_item SET nudged_at = ?, feedback = ?, project_id = ?, meta = ? WHERE id = ?")
      .run(patch.nudged_at ?? it.nudged_at, patch.feedback ?? it.feedback, patch.project_id ?? it.project_id, JSON.stringify({ ...it.meta, ...(patch.meta ?? {}) }), id);
  }

  /** 到期的稍后事项回到 open */
  wakeSnoozed(now = Date.now()): number {
    return Number(this.db.prepare("UPDATE ctx_item SET status = 'open', snooze_until = NULL WHERE status = 'snoozed' AND snooze_until IS NOT NULL AND snooze_until <= ?").run(now).changes);
  }

  // ───────── 证据 ─────────

  addEvidence(entity: string, entityId: string, obsId: string, quote: string, time: number): void {
    this.db
      .prepare("INSERT OR IGNORE INTO ctx_evidence (entity, entity_id, obs_id, quote, time) VALUES (?, ?, ?, ?, ?)")
      .run(entity, entityId, obsId, quote.slice(0, 300), time);
  }

  evidence(entity: string, entityId: string, limit = 20): EvidenceRow[] {
    return this.db.prepare("SELECT * FROM ctx_evidence WHERE entity = ? AND entity_id = ? ORDER BY time DESC LIMIT ?").all(entity, entityId, limit) as unknown as EvidenceRow[];
  }

  /** 读取实体的全量证据（不截断条数，用于知识库同步来源判定） */
  allEvidence(entity: string, entityId: string): EvidenceRow[] {
    return this.db.prepare("SELECT * FROM ctx_evidence WHERE entity = ? AND entity_id = ? ORDER BY time DESC").all(entity, entityId) as unknown as EvidenceRow[];
  }

  /** 统计给定观测 ID 中有多少条已被知识或动态引用为证据（用于 lark-cli 补齐确认 pw:* 观测后触发知识库同步） */
  countKbEvidenceObs(obsIds: string[]): number {
    const uniq = [...new Set(obsIds.filter(Boolean))];
    if (!uniq.length) return 0;
    let total = 0;
    for (let i = 0; i < uniq.length; i += 200) {
      const chunk = uniq.slice(i, i + 200);
      const ph = chunk.map(() => "?").join(",");
      const row = this.db
        .prepare(`SELECT COUNT(DISTINCT obs_id) AS n FROM ctx_evidence WHERE entity IN ('knowledge', 'update') AND obs_id IN (${ph})`)
        .get(...chunk) as { n: number };
      total += Number(row?.n ?? 0);
    }
    return total;
  }

  /** 事项最近一次证据所在的会话（起草回复时用） */
  lastEvidenceObs(entity: string, entityId: string, filter?: (o: Obs) => boolean): Obs | undefined {
    for (const e of this.evidence(entity, entityId, 50)) {
      const o = this.obs(e.obs_id);
      if (o && (!filter || filter(o))) return o;
    }
    return undefined;
  }

  // ───────── 知识 / 动态 / 人 ─────────

  private toKnowledge(r: Row): KnowledgeRow {
    let snap: KnowledgeKbSnapshot | null = null;
    if (typeof r.kb_snapshot === "string" && r.kb_snapshot.trim()) {
      try {
        const parsed = JSON.parse(r.kb_snapshot) as Partial<KnowledgeKbSnapshot>;
        if (parsed && typeof parsed === "object" && typeof parsed.title === "string" && typeof parsed.content === "string") {
          snap = {
            kind: (parsed.kind as KnowledgeRow["kind"]) || (String(r.kind) as KnowledgeRow["kind"]),
            title: parsed.title,
            content: parsed.content,
            confidence: Number.isFinite(Number(parsed.confidence)) ? Number(parsed.confidence) : Number(r.confidence ?? 0.7),
            updated: Number.isFinite(Number(parsed.updated)) ? Number(parsed.updated) : Number(r.updated ?? 0),
            pending_obs_ids: Array.isArray(parsed.pending_obs_ids) ? parsed.pending_obs_ids.filter((x): x is string => typeof x === "string" && !!x) : [],
            ...(parsed.eligible === false ? { eligible: false } : {}),
          };
        }
      } catch {
        snap = null;
      }
    }
    return {
      id: String(r.id),
      project_id: String(r.project_id ?? ""),
      kind: String(r.kind) as KnowledgeRow["kind"],
      title: String(r.title ?? ""),
      content: String(r.content ?? ""),
      confidence: Number(r.confidence ?? 0.7),
      created: Number(r.created ?? 0),
      updated: Number(r.updated ?? 0),
      kb_manual: Boolean(r.kb_manual),
      kb_snapshot: snap,
    };
  }

  private nextKnowledgeKbMeta(
    target: KnowledgeRow,
    incomingContent: string,
    opts: UpsertKnowledgeOpts,
  ): { nextManual: boolean; nextSnapshot: KnowledgeKbSnapshot | null } {
    if (opts.manual) return { nextManual: true, nextSnapshot: null };
    if (!opts.pwOnly) return { nextManual: target.kb_manual, nextSnapshot: null };
    // 纯 feishu-gateway 覆写：
    //   - 目标条目原先具备外部知识库同步资格：冻结覆写前已确认快照；
    //   - 目标条目原先未获确认（如由另一条未确认 pw:* 新建）：冻结 eligible=false 快照跟踪最新 pending_obs_ids，
    //     避免后续仅确认旧 pw:* 观测时将新 pw:* 的未确认正文泄露进外部知识库。
    const prevEvs = this.allEvidence("knowledge", target.id);
    const wasManual = target.kb_manual || prevEvs.length === 0;
    const activePrevSnap = target.kb_snapshot && isKnowledgeSnapshotActive(this, target.kb_snapshot) ? target.kb_snapshot : null;
    const wasEligible =
      !(activePrevSnap?.eligible === false) &&
      (wasManual || prevEvs.some((e) => !isPersonalWebOnlyEvidence(this, e.obs_id)));
    const pending = [...new Set((opts.pendingObsIds ?? []).filter(Boolean))];
    if (activePrevSnap) {
      const nextPending = incomingContent.trim() ? pending : activePrevSnap.pending_obs_ids;
      return {
        nextManual: wasManual,
        nextSnapshot: { ...activePrevSnap, pending_obs_ids: nextPending },
      };
    }
    if (!wasEligible && !pending.length) return { nextManual: false, nextSnapshot: null };
    return {
      nextManual: wasManual,
      nextSnapshot: {
        kind: target.kind,
        title: target.title,
        content: target.content,
        confidence: target.confidence,
        updated: target.updated,
        pending_obs_ids: pending,
        ...(wasEligible ? {} : { eligible: false }),
      },
    };
  }

  upsertKnowledge(
    k: Omit<KnowledgeRow, "id" | "created" | "updated" | "kb_manual" | "kb_snapshot"> & { id?: string },
    opts: UpsertKnowledgeOpts = {},
  ): KnowledgeRow {
    const now = Date.now();
    const byId = k.id ? this.knowledgeById(k.id) : undefined;
    if (byId) {
      const nextTitle = k.title.trim() || byId.title;
      const nextContent = k.content.trim() ? k.content : byId.content;
      const nextConf = Math.max(byId.confidence, k.confidence);
      const { nextManual, nextSnapshot } = this.nextKnowledgeKbMeta(byId, k.content, opts);
      this.db
        .prepare("UPDATE ctx_knowledge SET project_id = ?, kind = ?, title = ?, content = ?, confidence = ?, updated = ?, kb_manual = ?, kb_snapshot = ? WHERE id = ?")
        .run(k.project_id, k.kind, nextTitle, nextContent, nextConf, now, nextManual ? 1 : 0, nextSnapshot ? JSON.stringify(nextSnapshot) : "", byId.id);
      return {
        ...byId,
        project_id: k.project_id,
        kind: k.kind,
        title: nextTitle,
        content: nextContent,
        confidence: nextConf,
        updated: now,
        kb_manual: nextManual,
        kb_snapshot: nextSnapshot,
      };
    }
    const same = (this.db.prepare("SELECT * FROM ctx_knowledge WHERE project_id = ?").all(k.project_id) as Row[])
      .map((r) => this.toKnowledge(r))
      .find((x) => similarity(x.title, k.title) >= 0.6);
    if (same) {
      const nextContent = k.content.trim() ? k.content : same.content;
      const nextConf = Math.max(same.confidence, k.confidence);
      const { nextManual, nextSnapshot } = this.nextKnowledgeKbMeta(same, k.content, opts);
      this.db
        .prepare("UPDATE ctx_knowledge SET content = ?, kind = ?, confidence = ?, updated = ?, kb_manual = ?, kb_snapshot = ? WHERE id = ?")
        .run(nextContent, k.kind, nextConf, now, nextManual ? 1 : 0, nextSnapshot ? JSON.stringify(nextSnapshot) : "", same.id);
      return {
        ...same,
        content: nextContent,
        kind: k.kind,
        confidence: nextConf,
        updated: now,
        kb_manual: nextManual,
        kb_snapshot: nextSnapshot,
      };
    }
    const id = k.id || newId("knw");
    const kbManual = Boolean(opts.manual);
    this.db
      .prepare("INSERT INTO ctx_knowledge (id, project_id, kind, title, content, confidence, created, updated, kb_manual, kb_snapshot) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '')")
      .run(id, k.project_id, k.kind, k.title, k.content, k.confidence, now, now, kbManual ? 1 : 0);
    return { ...k, id, created: now, updated: now, kb_manual: kbManual, kb_snapshot: null };
  }

  knowledgeById(id: string): KnowledgeRow | undefined {
    const r = this.db.prepare("SELECT * FROM ctx_knowledge WHERE id = ?").get(id) as Row | undefined;
    return r ? this.toKnowledge(r) : undefined;
  }

  knowledge(f: { project_id?: string; q?: string; limit?: number } = {}): KnowledgeRow[] {
    let rows = (
      f.project_id
        ? this.db.prepare("SELECT * FROM ctx_knowledge WHERE project_id = ? ORDER BY updated DESC").all(f.project_id)
        : this.db.prepare("SELECT * FROM ctx_knowledge ORDER BY updated DESC").all()
    ) as Row[];
    let out = rows.map((r) => this.toKnowledge(r));
    if (f.q) {
      const q = f.q.toLowerCase();
      out = out.filter((k) => `${k.title} ${k.content}`.toLowerCase().includes(q));
    }
    return out.slice(0, f.limit ?? 500);
  }

  addUpdate(u: { project_id: string; time: number; summary: string }, opts?: { onDuplicate?: (existing: UpdateRow) => void }): UpdateRow | undefined {
    const recent = this.db.prepare("SELECT * FROM ctx_update WHERE project_id = ? AND time >= ?").all(u.project_id, u.time - 2 * 86_400_000) as unknown as UpdateRow[];
    const dup = recent.find((x) => similarity(x.summary, u.summary) >= 0.6);
    if (dup) {
      opts?.onDuplicate?.(dup);
      return undefined;
    }
    const id = newId("upd");
    this.db.prepare("INSERT INTO ctx_update (id, project_id, time, summary, created) VALUES (?, ?, ?, ?, ?)").run(id, u.project_id, u.time, u.summary, Date.now());
    return { id, ...u, created: Date.now() };
  }

  /** 更新已有动态摘要（用于纯 feishu-gateway 动态首次获得非网关证据晋升时替换为非网关文案） */
  setUpdateSummary(id: string, summary: string): void {
    this.db.prepare("UPDATE ctx_update SET summary = ? WHERE id = ?").run(summary, id);
  }

  updates(f: { since?: number; project_id?: string; limit?: number } = {}): UpdateRow[] {
    const rows = (f.project_id
      ? this.db.prepare("SELECT * FROM ctx_update WHERE project_id = ? AND time >= ? ORDER BY time DESC LIMIT ?").all(f.project_id, f.since ?? 0, f.limit ?? 200)
      : this.db.prepare("SELECT * FROM ctx_update WHERE time >= ? ORDER BY time DESC LIMIT ?").all(f.since ?? 0, f.limit ?? 200)) as unknown as UpdateRow[];
    return rows;
  }

  upsertPerson(p: { id?: string; name: string; relation?: string; projects?: string[] }, seenAt = Date.now()): PersonRow {
    const id = p.id || hashId("psn", norm(p.name));
    const cur = this.db.prepare("SELECT * FROM ctx_person WHERE id = ? OR name = ?").get(id, p.name) as Row | undefined;
    if (cur) {
      const projects = [...new Set([...j<string[]>(cur.projects, []), ...(p.projects ?? [])])];
      this.db
        .prepare("UPDATE ctx_person SET relation = ?, projects = ?, last_seen = MAX(last_seen, ?) WHERE id = ?")
        .run(p.relation || String(cur.relation), JSON.stringify(projects), seenAt, String(cur.id));
      return { id: String(cur.id), name: String(cur.name), relation: p.relation || String(cur.relation), projects, last_seen: seenAt };
    }
    this.db.prepare("INSERT INTO ctx_person (id, name, relation, projects, last_seen) VALUES (?, ?, ?, ?, ?)").run(id, p.name, p.relation ?? "", JSON.stringify(p.projects ?? []), seenAt);
    return { id, name: p.name, relation: p.relation ?? "", projects: p.projects ?? [], last_seen: seenAt };
  }

  people(): PersonRow[] {
    return (this.db.prepare("SELECT * FROM ctx_person ORDER BY last_seen DESC").all() as Row[]).map((r) => ({ ...(r as unknown as PersonRow), projects: j(r.projects, []) }));
  }

  // ───────── 冲突 ─────────

  addConflict(c: { project_id: string; topic: string; claims: ConflictRow["claims"]; ref?: string }): ConflictRow {
    const byRef = c.ref ? this.conflicts("open").find((x) => x.id === c.ref) : undefined;
    const open = byRef ?? this.conflicts("open").find((x) => sameConflict(x, c));
    if (open) {
      const claims = [...open.claims];
      for (const cl of c.claims) if (!claims.some((x) => x.obs_id === cl.obs_id)) claims.push(cl);
      this.db.prepare("UPDATE ctx_conflict SET claims = ? WHERE id = ?").run(JSON.stringify(claims), open.id);
      return { ...open, claims };
    }
    const id = newId("cfl");
    this.db.prepare("INSERT INTO ctx_conflict (id, project_id, topic, claims, status, created) VALUES (?, ?, ?, ?, 'open', ?)").run(id, c.project_id, c.topic, JSON.stringify(c.claims), Date.now());
    return { id, ...c, status: "open", resolution: "", created: Date.now() };
  }

  conflicts(status?: "open" | "resolved"): ConflictRow[] {
    const rows = (status ? this.db.prepare("SELECT * FROM ctx_conflict WHERE status = ? ORDER BY created DESC").all(status) : this.db.prepare("SELECT * FROM ctx_conflict ORDER BY created DESC").all()) as Row[];
    return rows.map((r) => ({ ...(r as unknown as ConflictRow), claims: j(r.claims, []) }));
  }

  conflict(id: string): ConflictRow | undefined {
    return this.conflicts().find((c) => c.id === id);
  }

  /** 合并说的是同一件事的未解决冲突（说法并到最早的那条），返回合并掉的条数 */
  mergeConflicts(): number {
    const open = this.conflicts("open").sort((a, b) => a.created - b.created);
    const gone = new Set<string>();
    for (let i = 0; i < open.length; i++) {
      const keep = open[i];
      if (gone.has(keep.id)) continue;
      for (let k = i + 1; k < open.length; k++) {
        const dup = open[k];
        if (gone.has(dup.id) || !sameConflict(keep, dup)) continue;
        for (const cl of dup.claims) if (!keep.claims.some((x) => x.obs_id === cl.obs_id && x.claim === cl.claim)) keep.claims.push(cl);
        this.db.prepare("UPDATE ctx_conflict SET claims = ? WHERE id = ?").run(JSON.stringify(keep.claims), keep.id);
        this.db.prepare("DELETE FROM ctx_conflict WHERE id = ?").run(dup.id);
        gone.add(dup.id);
      }
    }
    return gone.size;
  }

  resolveConflict(id: string, resolution: string): void {
    this.db.prepare("UPDATE ctx_conflict SET status = 'resolved', resolution = ? WHERE id = ?").run(resolution, id);
  }

  // ───────── 反馈 ─────────

  addFeedback(entity: string, entityId: string, verdict: string, note: string, snapshot: string): void {
    this.db.prepare("INSERT INTO ctx_feedback (entity, entity_id, verdict, note, snapshot, at) VALUES (?, ?, ?, ?, ?, ?)").run(entity, entityId, verdict, note, snapshot, Date.now());
  }

  recentFeedback(limit = 12): { entity: string; verdict: string; note: string; snapshot: string; at: number }[] {
    return this.db.prepare("SELECT entity, verdict, note, snapshot, at FROM ctx_feedback ORDER BY at DESC LIMIT ?").all(limit) as never;
  }

  feedbackStats(sinceMs: number): { right: number; wrong: number; unimportant: number } {
    const rows = this.db.prepare("SELECT verdict, COUNT(*) AS n FROM ctx_feedback WHERE at >= ? GROUP BY verdict").all(sinceMs) as { verdict: string; n: number }[];
    const m = Object.fromEntries(rows.map((r) => [r.verdict, r.n]));
    return { right: m.right ?? 0, wrong: m.wrong ?? 0, unimportant: m.unimportant ?? 0 };
  }

  // ───────── 草稿 ─────────

  private toDraft(r: Row): DraftRow {
    return { ...(r as unknown as DraftRow), target: j(r.target, {}) };
  }

  addDraft(d: Omit<DraftRow, "id" | "created" | "updated" | "status" | "error">): DraftRow {
    const now = Date.now();
    // 同一事项同一类型只保留一份待确认草稿
    const old = this.db.prepare("SELECT id FROM ctx_draft WHERE item_id = ? AND kind = ? AND status = 'proposed'").get(d.item_id, d.kind) as { id: string } | undefined;
    if (old && d.item_id) {
      this.db.prepare("UPDATE ctx_draft SET content = ?, target = ?, target_label = ?, updated = ? WHERE id = ?").run(d.content, JSON.stringify(d.target), d.target_label, now, old.id);
      return this.draft(old.id)!;
    }
    const id = newId("drf");
    this.db
      .prepare("INSERT INTO ctx_draft (id, item_id, project_id, kind, target, target_label, content, status, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?)")
      .run(id, d.item_id, d.project_id, d.kind, JSON.stringify(d.target), d.target_label, d.content, now, now);
    return this.draft(id)!;
  }

  draft(id: string): DraftRow | undefined {
    const r = this.db.prepare("SELECT * FROM ctx_draft WHERE id = ?").get(id) as Row | undefined;
    return r ? this.toDraft(r) : undefined;
  }

  drafts(f: { status?: DraftRow["status"][]; item_id?: string } = {}): DraftRow[] {
    const rows = this.db.prepare("SELECT * FROM ctx_draft ORDER BY updated DESC LIMIT 200").all() as Row[];
    return rows.map((r) => this.toDraft(r)).filter((d) => (!f.status || f.status.includes(d.status)) && (!f.item_id || d.item_id === f.item_id));
  }

  setDraft(id: string, patch: { status?: DraftRow["status"]; content?: string; error?: string; target?: Record<string, string> }): void {
    const d = this.draft(id);
    if (!d) return;
    this.db
      .prepare("UPDATE ctx_draft SET status = ?, content = ?, error = ?, target = ?, updated = ? WHERE id = ?")
      .run(patch.status ?? d.status, patch.content ?? d.content, patch.error ?? d.error, JSON.stringify(patch.target ?? d.target), Date.now(), id);
  }

  /** 草稿状态的比较并交换：只有当前状态在 from 里才改（卡片和控制台同时操作只有一次生效） */
  casDraft(id: string, from: DraftRow["status"][], to: DraftRow["status"], content?: string): boolean {
    const r = this.db
      .prepare(`UPDATE ctx_draft SET status = ?, content = COALESCE(?, content), error = '', updated = ? WHERE id = ? AND status IN (${from.map(() => "?").join(",")})`)
      .run(to, content ?? null, Date.now(), id, ...from);
    return Number(r.changes) > 0;
  }

  /** 删除被你判为错误的知识 / 动态（连同证据） */
  deleteEntity(entity: "knowledge" | "update", id: string): void {
    const table = entity === "knowledge" ? "ctx_knowledge" : "ctx_update";
    this.tx(() => {
      this.db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
      this.db.prepare("DELETE FROM ctx_evidence WHERE entity = ? AND entity_id = ?").run(entity, id);
    });
  }

  /** 某会话所有待处理观测标为已处理（理解反复失败时跳过） */
  skipConv(conv: string): number {
    return Number(this.db.prepare("UPDATE ctx_obs SET processed = 1 WHERE conv = ? AND processed = 0").run(conv).changes);
  }

  /** 今天（since 之后）关闭的事项 */
  closedSince(since: number): ItemRow[] {
    return (this.db.prepare("SELECT * FROM ctx_item WHERE status = 'done' AND closed_at >= ? ORDER BY closed_at DESC LIMIT 100").all(since) as Row[]).map((r) => this.toItem(r));
  }

  // ───────── 滚动会话（Brain / 项目级上下文） ─────────

  session(scope: string): SessionRow | undefined {
    const r = this.db.prepare("SELECT * FROM ctx_session WHERE scope = ?").get(scope) as Row | undefined;
    if (!r) return undefined;
    return {
      scope: String(r.scope),
      title: String(r.title ?? ""),
      harness: String(r.harness ?? ""),
      session_id: String(r.session_id),
      turns: Number(r.turns ?? 1),
      created: Number(r.created ?? 0),
      updated: Number(r.updated ?? 0),
    };
  }

  sessions(): SessionRow[] {
    return (this.db.prepare("SELECT * FROM ctx_session ORDER BY updated DESC").all() as Row[]).map((r) => ({
      scope: String(r.scope),
      title: String(r.title ?? ""),
      harness: String(r.harness ?? ""),
      session_id: String(r.session_id),
      turns: Number(r.turns ?? 1),
      created: Number(r.created ?? 0),
      updated: Number(r.updated ?? 0),
    }));
  }

  upsertSession(s: SessionRow): SessionRow {
    this.db
      .prepare(
        `INSERT INTO ctx_session (scope, title, harness, session_id, turns, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope) DO UPDATE SET title = excluded.title, harness = excluded.harness, session_id = excluded.session_id,
           turns = excluded.turns, created = excluded.created, updated = excluded.updated`,
      )
      .run(s.scope, s.title, s.harness, s.session_id, s.turns, s.created, s.updated);
    return s;
  }

  deleteSession(scope: string): boolean {
    return Number(this.db.prepare("DELETE FROM ctx_session WHERE scope = ?").run(scope).changes) > 0;
  }

  totals(): { projects: number; open_items: number; knowledge: number; people: number } {
    const one = (q: string) => (this.db.prepare(q).get() as { n: number }).n;
    return {
      projects: one("SELECT COUNT(*) AS n FROM ctx_project WHERE status = 'active' AND muted = 0"),
      open_items: one("SELECT COUNT(*) AS n FROM ctx_item WHERE status = 'open'"),
      knowledge: one("SELECT COUNT(*) AS n FROM ctx_knowledge"),
      people: one("SELECT COUNT(*) AS n FROM ctx_person"),
    };
  }
}
