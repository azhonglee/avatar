import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isRealActorName, isRealConvName, realConvName } from "../util.ts";
import {
  hasSemanticReactionChange,
  isRealReactionName,
  mergeReactionNames,
  reactionCountsEqual,
  reactionSnapshotsEqual,
  snapshotFromMeta,
  withReactionSnapshot,
  type ReactionSnapshot,
} from "./reactions.ts";
import type { CtxConvOverride, CtxDraftKind, CtxItemKind, CtxItemStatus, CtxPriority, CtxSource } from "./types.ts";

export { isRealActorName, isRealConvName, realConvName };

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

const REACTION_META_KEYS = ["reactions", "reaction_counts", "reactions_truncated", "reactions_skip", "reactions_checked_at", "reaction_dirty"] as const;

function preserveReactionMeta(target: Record<string, unknown>, prev: Record<string, unknown>): Record<string, unknown> {
  const out = { ...target };
  for (const k of REACTION_META_KEYS) {
    if (out[k] === undefined && prev[k] !== undefined) out[k] = prev[k];
  }
  return out;
}

const CLEAR_REACTION_DIRTY_SQL =
  "CASE WHEN meta LIKE '%reaction_dirty%' AND json_valid(meta) THEN json_remove(meta, '$.reaction_dirty') ELSE meta END";

export type ReactionConvExcluder = (conv: string, convName: string, chatType: string) => boolean;

export interface ReactionPollUpdate {
  obsId: string;
  checkedAt: number;
  skip?: boolean;
  snapshot?: ReactionSnapshot;
}

export interface ReactionPollApplyResult {
  wokenObs: number;
  wokenConvs: number;
  updated: number;
  skipped: number;
  /** 因超过 `maxWakeupConvs` 被无损延后的观测条数 */
  deferred: number;
  /** 因超过 `maxWakeupConvs` 被无损延后的去重会话数 */
  deferredConvs: number;
}

export interface ReactionPollCandidateOpts {
  force?: boolean;
  excludeConv?: ReactionConvExcluder;
  recentWindowMs?: number;
  recentIntervalMs?: number;
  staleIntervalMs?: number;
  activeDirectWindowMs?: number;
  freshIngestGraceMs?: number;
  staleLimit?: number;
  activeDirectLimit?: number;
  maxTotal?: number;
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

export interface KnowledgeRow {
  id: string;
  project_id: string;
  kind: "decision" | "conclusion" | "doc" | "howto" | "fact";
  title: string;
  content: string;
  confidence: number;
  created: number;
  updated: number;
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

/** 单会话模式下逻辑作用域（brain:global / global / project:<rootId>）在共享会话中的预热状态 */
export interface SessionScopeRow {
  scope: string;
  /** 预热时的共享云端会话 ID；与当前共享会话不一致即视为未预热（轮转后自动失效） */
  session_id: string;
  updated: number;
  overview_hash: string;
  project_hash: string;
}

export interface SessionRow {
  /** 会话作用域：single | brain:global | project:<rootId> | global */
  scope: string;
  /** 豆包侧边栏展示名，如 "Avatar · 全局大脑" / "Avatar · 方舟 Managed Agents" */
  title: string;
  harness: string;
  session_id: string;
  turns: number;
  created: number;
  updated: number;
  /** 上次成功注入该滚动会话的 Layer 1 索引指纹（用于续接去重） */
  overview_hash?: string;
  /** 上次成功注入该滚动会话的 Layer 2 项目上下文指纹（用于续接去重） */
  project_hash?: string;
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

/** 提取真实会话名：剥离 "私聊：" 前缀后排除占位名（空 / "私聊" / "本人" / 纯数字）；群聊排除 "群聊" / "群聊(...)" */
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
      CREATE INDEX IF NOT EXISTS ctx_obs_actor ON ctx_obs (actor_id, ingested DESC);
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
        confidence REAL NOT NULL DEFAULT 0.7, created INTEGER NOT NULL, updated INTEGER NOT NULL);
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
        session_id TEXT NOT NULL, turns INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL, updated INTEGER NOT NULL,
        overview_hash TEXT NOT NULL DEFAULT '', project_hash TEXT NOT NULL DEFAULT '');
      -- 单会话模式：各逻辑作用域在共享云端会话中的预热状态（session_id 与当前共享会话一致才算已预热）
      CREATE TABLE IF NOT EXISTS ctx_session_scope (
        scope TEXT PRIMARY KEY, session_id TEXT NOT NULL, updated INTEGER NOT NULL,
        overview_hash TEXT NOT NULL DEFAULT '', project_hash TEXT NOT NULL DEFAULT '');
    `);
    // 迁移：子项目
    const cols = new Set((db.prepare("PRAGMA table_info(ctx_project)").all() as { name: string }[]).map((c) => c.name));
    if (!cols.has("parent_id")) db.exec("ALTER TABLE ctx_project ADD COLUMN parent_id TEXT NOT NULL DEFAULT ''");
    // 迁移：滚动会话上下文指纹（续接去重）
    const sessionCols = new Set((db.prepare("PRAGMA table_info(ctx_session)").all() as { name: string }[]).map((c) => c.name));
    if (!sessionCols.has("overview_hash")) db.exec("ALTER TABLE ctx_session ADD COLUMN overview_hash TEXT NOT NULL DEFAULT ''");
    if (!sessionCols.has("project_hash")) db.exec("ALTER TABLE ctx_session ADD COLUMN project_hash TEXT NOT NULL DEFAULT ''");
    // 迁移：个人 Web 实时通道不再进入工作上下文，将升级前遗留的未处理 pw:* / pw_chat:* 观测标为已处理背景，避免与定时 lark-cli 采集重复理解
    db.exec("UPDATE ctx_obs SET processed = 1 WHERE processed = 0 AND (id LIKE 'pw:%' OR conv LIKE 'pw_chat:%')");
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
   * 幂等写入观测；同 ID 已存在且内容变化（消息被编辑）或后经 --is-at-me 补齐 @我 标记时更新并重新标为待处理。
   * 返回新增或变化的数量。
   */
  addObs(list: Obs[]): number {
    const now = Date.now();
    const get = this.db.prepare("SELECT text, kind, meta, processed FROM ctx_obs WHERE id = ?");
    const ins = this.db.prepare(
      `INSERT INTO ctx_obs (id, source, kind, conv, conv_name, actor_id, actor_name, is_me, time, text, url, meta, ingested, processed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    );
    const upd = this.db.prepare("UPDATE ctx_obs SET text = ?, meta = ?, processed = 0 WHERE id = ?");
    const updMetaOnly = this.db.prepare("UPDATE ctx_obs SET meta = ? WHERE id = ?");
    let n = 0;
    this.tx(() => {
      for (const o of list) {
        if (!o.id || !o.time) continue;
        const cur = get.get(o.id) as { text: string; kind: string; meta: string; processed: number } | undefined;
        const incomingMeta = o.meta ?? {};
        const incomingAtMe = o.kind === "at_me" || incomingMeta.at_me === true;
        if (!cur) {
          ins.run(o.id, o.source, o.kind, o.conv, o.conv_name, o.actor_id, o.actor_name, o.is_me ? 1 : 0, o.time, o.text, o.url, JSON.stringify(incomingMeta), now);
          n++;
        } else {
          const curMeta = j<Record<string, unknown>>(cur.meta, {});
          const curAtMe = cur.kind === "at_me" || curMeta.at_me === true;
          const hasIncomingReactions = Array.isArray(incomingMeta.reactions);
          let nextSnap: ReactionSnapshot | undefined;
          let semanticChanged = false;
          let snapChanged = false;
          let isTruncatedDowngrade = false;
          let invalidateCheckedAt = false;
          if (hasIncomingReactions) {
            const prevHasReactions = Array.isArray(curMeta.reactions);
            const prevSnap = snapshotFromMeta(curMeta);
            const inSnap = snapshotFromMeta(incomingMeta);
            isTruncatedDowngrade =
              prevHasReactions &&
              prevSnap.items.length > 0 &&
              inSnap.truncated === true &&
              (!prevSnap.truncated || inSnap.items.length < prevSnap.items.length);
            if (isTruncatedDowngrade) {
              // 不允许单页截断快照降级覆盖已拉齐的更完整快照；若 counts 变化则清掉冷却，交给随后的 batch_query 完整翻页
              invalidateCheckedAt = !reactionCountsEqual(prevSnap.counts, inSnap.counts);
            } else {
              nextSnap = { ...inSnap, items: mergeReactionNames(inSnap.items, prevSnap.items) };
              semanticChanged = hasSemanticReactionChange(prevSnap.items, nextSnap.items);
              snapChanged = !reactionSnapshotsEqual(prevSnap, nextSnap);
            }
          }
          const applyReactionUpdate = (base: Record<string, unknown>): Record<string, unknown> => {
            if (!hasIncomingReactions) return base;
            if (isTruncatedDowngrade) {
              const out = { ...base };
              delete out.reactions_skip;
              if (invalidateCheckedAt) delete out.reactions_checked_at;
              return out;
            }
            const out = withReactionSnapshot(base, nextSnap!);
            delete out.reactions_skip;
            return out;
          };
          if (cur.text !== o.text) {
            const strippedIncoming = isTruncatedDowngrade
              ? (() => {
                  const copy = { ...incomingMeta };
                  delete copy.reactions;
                  delete copy.reaction_counts;
                  delete copy.reactions_truncated;
                  return copy;
                })()
              : incomingMeta;
            const base = applyReactionUpdate(preserveReactionMeta(strippedIncoming, curMeta));
            if (curAtMe || incomingAtMe) base.at_me = true;
            delete base.reaction_dirty;
            upd.run(o.text, JSON.stringify(base), o.id);
            n++;
          } else if (incomingAtMe && !curAtMe) {
            // 同 ID 消息之前以普通群/机器人消息入库（可能已被跳为背景），后经 --is-at-me 补齐 @我 标记时重新进入待处理
            const base = applyReactionUpdate(curMeta);
            base.at_me = true;
            delete base.reaction_dirty;
            upd.run(cur.text, JSON.stringify(base), o.id);
            n++;
          } else if (hasIncomingReactions && (snapChanged || invalidateCheckedAt || curMeta.reactions_skip === true)) {
            const base = applyReactionUpdate(curMeta);
            if (!isTruncatedDowngrade && semanticChanged && cur.processed === 1) {
              base.reaction_dirty = true;
              upd.run(cur.text, JSON.stringify(base), o.id);
              n++;
            } else {
              updMetaOnly.run(JSON.stringify(base), o.id);
            }
          }
        }
      }
    });
    return n;
  }

  /**
   * 选出本轮需要通过 `im.reactions.batch_query` 回查表情回应的 `im:om_*` 观测：
   *   1) 近 30 天内 open/snoozed 非隐藏事项的最新 2 条证据消息（按未查优先 / 最久未查轮转）；
   *   2) 超过 30 天的 open/snoozed 非隐藏事项最新 1 条证据消息（低频 24h 一次，限量）；
   *   3) 近 24h 内活跃直接消息（p2p / at_me / mine），避免表情点在证据的相邻补充消息上。
   */
  reactionPollCandidates(now = Date.now(), opts: ReactionPollCandidateOpts = {}): Obs[] {
    const DAY = 86_400_000;
    const force = opts.force === true;
    const excludeConv = opts.excludeConv;
    const recentWindowMs = opts.recentWindowMs ?? 30 * DAY;
    const recentIntervalMs = force ? 0 : (opts.recentIntervalMs ?? 5 * 60_000);
    const staleIntervalMs = force ? 0 : (opts.staleIntervalMs ?? 24 * 3_600_000);
    const activeDirectWindowMs = opts.activeDirectWindowMs ?? 24 * 3_600_000;
    const freshIngestGraceMs = force ? 0 : (opts.freshIngestGraceMs ?? 30_000);
    const staleLimit = Math.max(0, opts.staleLimit ?? 20);
    const activeDirectLimit = Math.max(0, opts.activeDirectLimit ?? 40);
    const maxTotal = Math.max(0, opts.maxTotal ?? 160);
    if (maxTotal === 0) return [];

    const projCache = new Map<string, boolean>();
    const isHiddenProject = (projectId: string): boolean => {
      if (!projectId) return false;
      const hit = projCache.get(projectId);
      if (hit !== undefined) return hit;
      const h = this.hidden(this.project(projectId));
      projCache.set(projectId, h);
      return h;
    };

    const rowToObs = (r: Row): Obs =>
      this.toObs({
        id: r.id,
        source: r.source,
        kind: r.kind,
        conv: r.conv,
        conv_name: r.conv_name,
        actor_id: r.actor_id,
        actor_name: r.actor_name,
        is_me: r.is_me,
        time: r.time,
        text: r.text,
        url: r.url,
        meta: r.meta,
      });

    const isExcluded = (o: Obs): boolean =>
      !!excludeConv && excludeConv(o.conv, o.conv_name, typeof o.meta.chat_type === "string" ? o.meta.chat_type : "");

    const out: Obs[] = [];
    const seen = new Set<string>();
    const pushObs = (o: Obs): boolean => {
      if (!o.id || seen.has(o.id) || out.length >= maxTotal) return false;
      seen.add(o.id);
      out.push(o);
      return true;
    };

    // 将 ctx_obs 关联及 source/mute/skip/GLOB 过滤前置到 CTE，确保 rn=1/2 始终指向有效可查证据
    const evRows = this.db
      .prepare(
        `WITH ranked AS (
           SELECT i.project_id AS _project_id, e.time AS _ev_time,
                  ROW_NUMBER() OVER (PARTITION BY i.id ORDER BY e.time DESC, e.id DESC) AS _rn,
                  o.id, o.source, o.kind, o.conv, o.conv_name, o.actor_id, o.actor_name, o.is_me,
                  o.time, o.text, o.url, o.meta, o.ingested,
                  COALESCE(CAST(json_extract(o.meta, '$.reactions_checked_at') AS INTEGER), 0) AS _checked_at
           FROM ctx_item i
           JOIN ctx_evidence e ON e.entity = 'item' AND e.entity_id = i.id
           JOIN ctx_obs o ON o.id = e.obs_id
           WHERE i.status IN ('open', 'snoozed')
             AND COALESCE(json_extract(i.meta, '$.legacy'), 0) = 0
             AND i.feedback != 'wrong'
             AND o.source = 'im'
             AND o.id GLOB 'im:om_*'
             AND length(o.id) > 6
             AND o.conv NOT IN (SELECT conv FROM ctx_mute_conv)
             AND COALESCE(json_extract(o.meta, '$.reactions_skip'), 0) = 0
         )
         SELECT * FROM ranked
         ORDER BY _checked_at ASC, _ev_time DESC`,
      )
      .all() as (Row & { _project_id: string; _rn: number; _ev_time: number; _checked_at: number })[];

    const visibleEvIds = new Set<string>();
    const hiddenEvIds = new Set<string>();
    const recentSeen = new Set<string>();
    const staleSeen = new Set<string>();
    const recentCandidates: Obs[] = [];
    const staleCandidates: Obs[] = [];

    for (const r of evRows) {
      const id = String(r.id ?? "");
      if (!id) continue;
      if (isHiddenProject(String(r._project_id ?? ""))) {
        hiddenEvIds.add(id);
        continue;
      }
      visibleEvIds.add(id);
      const rn = Number(r._rn);
      if (rn > 2) continue;
      const ageAnchor = Math.max(Number(r.time ?? 0), Number(r.ingested ?? 0));
      const checkedAt = Number(r._checked_at ?? 0);
      if (ageAnchor >= now - recentWindowMs) {
        if (!recentSeen.has(id) && (checkedAt === 0 || now - checkedAt >= recentIntervalMs)) {
          const o = rowToObs(r);
          if (!isExcluded(o)) {
            recentSeen.add(id);
            recentCandidates.push(o);
          }
        }
      } else if (rn === 1 && !staleSeen.has(id) && (checkedAt === 0 || now - checkedAt >= staleIntervalMs)) {
        const o = rowToObs(r);
        if (!isExcluded(o)) {
          staleSeen.add(id);
          staleCandidates.push(o);
        }
      }
    }

    // 为 stale 与 activeDirect 预留配额，防止 recent 证据 >= maxTotal 时永久饿死其余两桶；未用满的配额再回填给 recent
    const staleReserve = Math.min(staleLimit, Math.floor(maxTotal / 4));
    const directReserve = Math.min(activeDirectLimit, Math.floor(maxTotal / 4));
    const recentPrimaryLimit = Math.max(0, maxTotal - staleReserve - directReserve);

    const recentOverflow: Obs[] = [];
    let recentAdded = 0;
    for (const o of recentCandidates) {
      if (recentAdded < recentPrimaryLimit) {
        if (pushObs(o)) recentAdded++;
      } else {
        recentOverflow.push(o);
      }
    }

    let staleAdded = 0;
    for (const o of staleCandidates) {
      if (staleAdded >= staleLimit || out.length >= maxTotal) break;
      if (pushObs(o)) staleAdded++;
    }

    if (out.length < maxTotal && activeDirectLimit > 0) {
      const directCutoff = now - activeDirectWindowMs;
      const PAGE = 200;
      const MAX_SCAN = 2000;
      const stmt = this.db.prepare(
        `SELECT o.id, o.source, o.kind, o.conv, o.conv_name, o.actor_id, o.actor_name, o.is_me,
                o.time, o.text, o.url, o.meta,
                COALESCE(CAST(json_extract(o.meta, '$.reactions_checked_at') AS INTEGER), 0) AS _checked_at
         FROM ctx_obs o
         WHERE o.source = 'im'
           AND o.id GLOB 'im:om_*'
           AND length(o.id) > 6
           AND o.conv NOT IN (SELECT conv FROM ctx_mute_conv)
           AND COALESCE(json_extract(o.meta, '$.reactions_skip'), 0) = 0
           AND MAX(o.time, o.ingested) >= ?
           AND (o.kind IN ('p2p', 'at_me', 'mine') OR o.is_me = 1 OR COALESCE(json_extract(o.meta, '$.at_me'), 0) != 0)
           AND (? = 1 OR o.ingested <= ?)
           AND (? = 1 OR COALESCE(CAST(json_extract(o.meta, '$.reactions_checked_at') AS INTEGER), 0) = 0
                OR ? - COALESCE(CAST(json_extract(o.meta, '$.reactions_checked_at') AS INTEGER), 0) >= ?)
         ORDER BY _checked_at ASC, o.time DESC
         LIMIT ? OFFSET ?`,
      );
      let directAdded = 0;
      for (let offset = 0; offset < MAX_SCAN && directAdded < activeDirectLimit && out.length < maxTotal; offset += PAGE) {
        const pageRows = stmt.all(
          directCutoff,
          force ? 1 : 0,
          now - freshIngestGraceMs,
          force ? 1 : 0,
          now,
          recentIntervalMs,
          PAGE,
          offset,
        ) as Row[];
        for (const r of pageRows) {
          if (directAdded >= activeDirectLimit || out.length >= maxTotal) break;
          const id = String(r.id ?? "");
          if (!id || seen.has(id)) continue;
          if (hiddenEvIds.has(id) && !visibleEvIds.has(id)) continue;
          const o = rowToObs(r);
          if (isExcluded(o)) continue;
          if (pushObs(o)) directAdded++;
        }
        if (pageRows.length < PAGE) break;
      }
    }

    for (const o of recentOverflow) {
      if (out.length >= maxTotal) break;
      pushObs(o);
    }

    return out;
  }

  /** 从本地 `ctx_person` 与 `ctx_obs` 批量反查已知 `open_id -> 姓名`（先 trim，排除占位/纯数字/`ou_*`）。 */
  knownActorNames(openIds: string[]): Map<string, string> {
    const out = new Map<string, string>();
    const uniq = [...new Set(openIds.map((x) => x.trim()).filter(Boolean))];
    if (!uniq.length) return out;
    const CHUNK = 200;
    for (let i = 0; i < uniq.length; i += CHUNK) {
      const part = uniq.slice(i, i + CHUNK);
      const ph = part.map(() => "?").join(",");
      const pRows = this.db.prepare(`SELECT id, name FROM ctx_person WHERE id IN (${ph}) AND name != ''`).all(...part) as { id: string; name: string }[];
      for (const r of pRows) {
        const nm = r.name.trim();
        if (isRealReactionName(nm, r.id)) out.set(r.id, nm);
      }
      const missing = part.filter((id) => !out.has(id));
      if (!missing.length) continue;
      const mph = missing.map(() => "?").join(",");
      const oRows = this.db
        .prepare(`SELECT actor_id, actor_name FROM ctx_obs WHERE actor_id IN (${mph}) AND actor_name != '' ORDER BY ingested DESC`)
        .all(...missing) as { actor_id: string; actor_name: string }[];
      for (const r of oRows) {
        const nm = r.actor_name.trim();
        if (!out.has(r.actor_id) && isRealReactionName(nm, r.actor_id)) out.set(r.actor_id, nm);
      }
    }
    return out;
  }

  /**
   * 原子写入批量表情回查结果。
   * - 跳过过期乱序写（`u.checkedAt < reactions_checked_at`）与跨 `await` 后已静音/排除的会话；
   * - 超过 `maxWakeupConvs` 的语义变更会话**不覆盖快照也不推进 `reactions_checked_at`**，
   *   以便下个周期继续优先捕获、平滑消化存量波峰而不丢变更。
   */
  applyReactionPollUpdates(
    updates: ReactionPollUpdate[],
    opts: { maxWakeupConvs?: number; isConvExcluded?: ReactionConvExcluder } = {},
  ): ReactionPollApplyResult {
    const maxWakeupConvs = Math.max(0, opts.maxWakeupConvs ?? 12);
    const isConvExcluded = opts.isConvExcluded;
    const get = this.db.prepare("SELECT id, conv, conv_name, meta, processed FROM ctx_obs WHERE id = ?");
    const updWake = this.db.prepare("UPDATE ctx_obs SET meta = ?, processed = 0 WHERE id = ?");
    const updMeta = this.db.prepare("UPDATE ctx_obs SET meta = ? WHERE id = ?");
    const wokenConvs = new Set<string>();
    const deferredConvSet = new Set<string>();
    let wokenObs = 0;
    let updated = 0;
    let skipped = 0;
    let deferred = 0;

    this.tx(() => {
      for (const u of updates) {
        const cur = get.get(u.obsId) as { id: string; conv: string; conv_name: string; meta: string; processed: number } | undefined;
        if (!cur) continue;
        const curMeta = j<Record<string, unknown>>(cur.meta, {});
        const curCheckedAt = Number(curMeta.reactions_checked_at ?? 0);
        if (Number.isFinite(curCheckedAt) && curCheckedAt > u.checkedAt) continue;
        if (this.isConvMuted(cur.conv) || isConvExcluded?.(cur.conv, cur.conv_name, typeof curMeta.chat_type === "string" ? curMeta.chat_type : "")) {
          continue;
        }
        if (u.skip) {
          updMeta.run(JSON.stringify({ ...curMeta, reactions_skip: true, reactions_checked_at: u.checkedAt }), cur.id);
          skipped++;
          continue;
        }
        if (!u.snapshot) continue;
        const prev = snapshotFromMeta(curMeta);
        const nextSnap: ReactionSnapshot = {
          ...u.snapshot,
          items: mergeReactionNames(u.snapshot.items, prev.items),
        };
        const semanticChanged = hasSemanticReactionChange(prev.items, nextSnap.items);
        const snapChanged = !reactionSnapshotsEqual(prev, nextSnap);
        if (semanticChanged && cur.processed === 1) {
          if (!wokenConvs.has(cur.conv) && wokenConvs.size >= maxWakeupConvs) {
            deferred++;
            deferredConvSet.add(cur.conv);
            continue;
          }
          wokenConvs.add(cur.conv);
          const nextMeta = withReactionSnapshot(curMeta, nextSnap);
          delete nextMeta.reactions_skip;
          nextMeta.reactions_checked_at = u.checkedAt;
          nextMeta.reaction_dirty = true;
          updWake.run(JSON.stringify(nextMeta), cur.id);
          wokenObs++;
        } else {
          const nextMeta = snapChanged ? withReactionSnapshot(curMeta, nextSnap) : { ...curMeta };
          delete nextMeta.reactions_skip;
          nextMeta.reactions_checked_at = u.checkedAt;
          updMeta.run(JSON.stringify(nextMeta), cur.id);
          if (snapChanged) updated++;
        }
      }
    });

    return { wokenObs, wokenConvs: wokenConvs.size, updated, skipped, deferred, deferredConvs: deferredConvSet.size };
  }

  /** 删除指定观测（用于消息撤回或编辑清空时移除本地旧正文）。 */
  deleteObs(id: string): boolean {
    const r = this.db.prepare("DELETE FROM ctx_obs WHERE id = ?").run(id);
    return Number(r.changes ?? 0) > 0;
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
  convWindow(conv: string, maxFresh = 60, context = 12, afterContext = 8): Obs[] {
    const fresh = this.db
      .prepare("SELECT rowid AS _rowid, id, source, kind, conv, conv_name, actor_id, actor_name, is_me, time, text, url, meta FROM ctx_obs WHERE conv = ? AND processed = 0 ORDER BY time ASC, rowid ASC LIMIT ?")
      .all(conv, maxFresh) as (Row & { _rowid: number })[];
    if (!fresh.length) return [];
    const t0 = Number(fresh[0].time);
    const before = this.db
      .prepare("SELECT rowid AS _rowid, id, source, kind, conv, conv_name, actor_id, actor_name, is_me, time, text, url, meta FROM ctx_obs WHERE conv = ? AND processed = 1 AND time <= ? ORDER BY time DESC, rowid DESC LIMIT ?")
      .all(conv, t0, context) as (Row & { _rowid: number })[];
    const stripRowid = (r: Row & { _rowid: number }): { rowid: number; obs: Obs } => {
      const { _rowid, ...rest } = r;
      return { rowid: Number(_rowid), obs: this.toObs(rest) };
    };
    const freshEntries = fresh.map(stripRowid);
    const hasReactionDirty = freshEntries.some((e) => e.obs.meta.reaction_dirty === true);
    let afterEntries: { rowid: number; obs: Obs }[] = [];
    if (hasReactionDirty && afterContext > 0) {
      // 旧消息因事后补点/撤销表情重开时，补上 t0 之后最近的已处理背景，防止模型基于过时上下文误判
      const after = this.db
        .prepare("SELECT rowid AS _rowid, id, source, kind, conv, conv_name, actor_id, actor_name, is_me, time, text, url, meta FROM ctx_obs WHERE conv = ? AND processed = 1 AND time > ? ORDER BY time DESC, rowid DESC LIMIT ?")
        .all(conv, t0, afterContext) as (Row & { _rowid: number })[];
      afterEntries = after.reverse().map(stripRowid);
    }
    const merged = [...before.reverse().map(stripRowid), ...freshEntries, ...afterEntries];
    if (!afterEntries.length) return merged.map((e) => e.obs);
    const seen = new Set<string>();
    return merged
      .filter((e) => {
        if (seen.has(e.obs.id)) return false;
        seen.add(e.obs.id);
        return true;
      })
      .sort((a, b) => a.obs.time - b.obs.time || a.rowid - b.rowid || a.obs.id.localeCompare(b.obs.id))
      .map((e) => e.obs);
  }

  convObs(conv: string, since: number, limit = 80): Obs[] {
    const rows = this.db.prepare("SELECT * FROM ctx_obs WHERE conv = ? AND time >= ? ORDER BY time DESC LIMIT ?").all(conv, since, limit) as Row[];
    return rows.map((r) => this.toObs(r)).reverse();
  }

  markProcessed(ids: string[]): void {
    const st = this.db.prepare(`UPDATE ctx_obs SET processed = 1, meta = ${CLEAR_REACTION_DIRTY_SQL} WHERE id = ?`);
    this.tx(() => ids.forEach((id) => st.run(id)));
  }

  muteConv(conv: string, name: string, muted: boolean): void {
    this.tx(() => {
      if (muted) {
        this.db.prepare("DELETE FROM ctx_conv_pref WHERE conv = ?").run(conv);
        this.db.prepare("INSERT OR REPLACE INTO ctx_mute_conv (conv, name, at) VALUES (?, ?, ?)").run(conv, name, Date.now());
        this.db.prepare(`UPDATE ctx_obs SET processed = 1, meta = ${CLEAR_REACTION_DIRTY_SQL} WHERE conv = ?`).run(conv);
      } else {
        this.db.prepare("DELETE FROM ctx_mute_conv WHERE conv = ?").run(conv);
      }
    });
  }

  mutedConvs(): { conv: string; name: string }[] {
    return this.db.prepare("SELECT conv, name FROM ctx_mute_conv").all() as { conv: string; name: string }[];
  }

  isConvMuted(conv: string): boolean {
    return this.db.prepare("SELECT 1 FROM ctx_mute_conv WHERE conv = ?").get(conv) != null;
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
           AND COALESCE(json_extract(meta, '$.at_me'), 0) = 0
           AND COALESCE(json_extract(meta, '$.reaction_dirty'), 0) = 0`,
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
   * 个人 Web 原生 ID 与名称/开放平台 ID 缓存（含兼容读取旧库遗留的 chat / actor 别名）：
   *   - `chat_name`：原生会话 ID → 已学到的真实会话/私聊对端名（用于排除/静音核对与背景展示）
   *   - `chat` / `actor` / `msg`：保留表结构兼容历史库记录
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
          p.health && p.health !== "unknown" ? p.health : hit.health,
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

  /** 按 Meego 工作项 ID 精确查找系统同步事项（全状态无截断，优先返回未关闭项） */
  findMeegoItemByWorkItemId(wid: string): ItemRow | undefined {
    const clean = wid.trim();
    if (!clean) return undefined;
    const r = this.db
      .prepare(
        `SELECT * FROM ctx_item
         WHERE source = 'meego' AND (strong_key LIKE ? OR json_extract(meta, '$.work_item_id') = ?)
         ORDER BY CASE WHEN status IN ('open', 'snoozed') THEN 0 ELSE 1 END, last_seen DESC
         LIMIT 1`,
      )
      .get(`meego:${clean}:%`, clean) as Row | undefined;
    return r ? this.toItem(r) : undefined;
  }

  /** 同一项目里标题相近的未关闭非系统事项（去重用；跳过 meego/task 及强标识事项防覆写） */
  similarOpenItem(projectId: string, title: string, kind?: CtxItemKind): ItemRow | undefined {
    const cands = this.items({ status: ["open", "snoozed"], project_id: projectId, limit: 300 }).filter(
      (it) => it.source !== "meego" && it.source !== "task" && !it.strong_key,
    );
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

  /** 查询带委托记录（meta.delegations[] 非空）的事项，供工作上下文周期对账使用。 */
  itemsWithDelegations(limit = 500): ItemRow[] {
    const rows = this.db
      .prepare("SELECT * FROM ctx_item WHERE json_type(meta, '$.delegations') = 'array' AND json_array_length(meta, '$.delegations') > 0 ORDER BY last_seen DESC LIMIT ?")
      .all(limit) as Row[];
    return rows.map((r) => this.toItem(r));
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

  /** 事项最近一次证据所在的会话（起草回复时用） */
  lastEvidenceObs(entity: string, entityId: string, filter?: (o: Obs) => boolean): Obs | undefined {
    for (const e of this.evidence(entity, entityId, 50)) {
      const o = this.obs(e.obs_id);
      if (o && (!filter || filter(o))) return o;
    }
    return undefined;
  }

  // ───────── 知识 / 动态 / 人 ─────────

  private static readonly KNOWLEDGE_COLS = "id, project_id, kind, title, content, confidence, created, updated";

  upsertKnowledge(k: Omit<KnowledgeRow, "id" | "created" | "updated"> & { id?: string }): KnowledgeRow {
    const now = Date.now();
    const byId = k.id ? this.knowledgeById(k.id) : undefined;
    if (byId) {
      const nextTitle = k.title.trim() || byId.title;
      const nextContent = k.content.trim() ? k.content : byId.content;
      this.db
        .prepare("UPDATE ctx_knowledge SET project_id = ?, kind = ?, title = ?, content = ?, confidence = ?, updated = ? WHERE id = ?")
        .run(k.project_id, k.kind, nextTitle, nextContent, Math.max(byId.confidence, k.confidence), now, byId.id);
      return { ...byId, project_id: k.project_id, kind: k.kind, title: nextTitle, content: nextContent, confidence: Math.max(byId.confidence, k.confidence), updated: now };
    }
    const same = (
      this.db.prepare(`SELECT ${ContextStore.KNOWLEDGE_COLS} FROM ctx_knowledge WHERE project_id = ?`).all(k.project_id) as unknown as KnowledgeRow[]
    ).find((x) => similarity(x.title, k.title) >= 0.6);
    if (same) {
      const nextContent = k.content.trim() ? k.content : same.content;
      this.db.prepare("UPDATE ctx_knowledge SET content = ?, kind = ?, confidence = ?, updated = ? WHERE id = ?").run(nextContent, k.kind, Math.max(same.confidence, k.confidence), now, same.id);
      return { ...same, content: nextContent, kind: k.kind, confidence: Math.max(same.confidence, k.confidence), updated: now };
    }
    const id = k.id || newId("knw");
    this.db.prepare("INSERT INTO ctx_knowledge (id, project_id, kind, title, content, confidence, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(id, k.project_id, k.kind, k.title, k.content, k.confidence, now, now);
    return { ...k, id, created: now, updated: now };
  }

  knowledgeById(id: string): KnowledgeRow | undefined {
    return this.db.prepare(`SELECT ${ContextStore.KNOWLEDGE_COLS} FROM ctx_knowledge WHERE id = ?`).get(id) as unknown as KnowledgeRow | undefined;
  }

  knowledge(f: { project_id?: string; q?: string; limit?: number } = {}): KnowledgeRow[] {
    let rows = (f.project_id
      ? this.db.prepare(`SELECT ${ContextStore.KNOWLEDGE_COLS} FROM ctx_knowledge WHERE project_id = ? ORDER BY updated DESC`).all(f.project_id)
      : this.db.prepare(`SELECT ${ContextStore.KNOWLEDGE_COLS} FROM ctx_knowledge ORDER BY updated DESC`).all()) as unknown as KnowledgeRow[];
    if (f.q) {
      const q = f.q.toLowerCase();
      rows = rows.filter((k) => `${k.title} ${k.content}`.toLowerCase().includes(q));
    }
    return rows.slice(0, f.limit ?? 500);
  }

  addUpdate(u: { project_id: string; time: number; summary: string }): UpdateRow | undefined {
    const recent = this.db.prepare("SELECT * FROM ctx_update WHERE project_id = ? AND time >= ?").all(u.project_id, u.time - 2 * 86_400_000) as unknown as UpdateRow[];
    if (recent.some((x) => similarity(x.summary, u.summary) >= 0.6)) return undefined;
    const id = newId("upd");
    const created = Date.now();
    const activityAt = Math.min(u.time, created);
    this.tx(() => {
      this.db.prepare("INSERT INTO ctx_update (id, project_id, time, summary, created) VALUES (?, ?, ?, ?, ?)").run(id, u.project_id, u.time, u.summary, created);
      if (u.project_id) {
        this.db.prepare("UPDATE ctx_project SET last_activity = MAX(last_activity, ?) WHERE id = ?").run(activityAt, u.project_id);
      }
    });
    return { id, ...u, created };
  }

  /** 按确定性主键（如 `dlv:<dispatchId>:<milestone>`）幂等写入项目动态，重复事件与对账绝不重复落库。 */
  addDedupUpdate(id: string, u: { project_id: string; time: number; summary: string }): boolean {
    const created = Date.now();
    const activityAt = Math.min(u.time, created);
    return this.tx(() => {
      const r = this.db
        .prepare("INSERT OR IGNORE INTO ctx_update (id, project_id, time, summary, created) VALUES (?, ?, ?, ?, ?)")
        .run(id, u.project_id, u.time, u.summary, created);
      const inserted = Number(r.changes ?? 0) > 0;
      if (inserted && u.project_id) {
        this.db.prepare("UPDATE ctx_project SET last_activity = MAX(last_activity, ?) WHERE id = ?").run(activityAt, u.project_id);
      }
      return inserted;
    });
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
    if (f.status && !f.status.length) return [];
    // 先按条件过滤再取最近 200 条：否则较早的「已确认」草稿会被更新的草稿挤出对账范围
    const where: string[] = [];
    const args: string[] = [];
    if (f.status) {
      where.push(`status IN (${f.status.map(() => "?").join(",")})`);
      args.push(...f.status);
    }
    if (f.item_id) {
      where.push("item_id = ?");
      args.push(f.item_id);
    }
    const rows = this.db.prepare(`SELECT * FROM ctx_draft ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY updated DESC LIMIT 200`).all(...args) as Row[];
    return rows.map((r) => this.toDraft(r));
  }

  /** 查找同一来源与标题尚未确认的知识沉淀提案草稿（幂等防重）。 */
  findProposedKbDraft(provenanceRef: string, title: string): DraftRow | undefined {
    return this.drafts({ status: ["proposed"] }).find(
      (d) => d.kind === "kb_entry" && d.target.provenance_ref === provenanceRef && norm(d.target.title ?? "") === norm(title),
    );
  }

  setDraft(id: string, patch: { status?: DraftRow["status"]; content?: string; error?: string; target?: Record<string, string>; target_label?: string }): void {
    const d = this.draft(id);
    if (!d) return;
    this.db
      .prepare("UPDATE ctx_draft SET status = ?, content = ?, error = ?, target = ?, target_label = ?, updated = ? WHERE id = ?")
      .run(
        patch.status ?? d.status,
        patch.content ?? d.content,
        patch.error ?? d.error,
        JSON.stringify(patch.target ?? d.target),
        patch.target_label ?? d.target_label,
        Date.now(),
        id,
      );
  }

  /** 草稿状态的比较并交换：只有当前状态在 from 里才改（卡片和控制台同时操作只有一次生效） */
  casDraft(id: string, from: DraftRow["status"][], to: DraftRow["status"], content?: string, error = ""): boolean {
    const r = this.db
      .prepare(`UPDATE ctx_draft SET status = ?, content = COALESCE(?, content), error = ?, updated = ? WHERE id = ? AND status IN (${from.map(() => "?").join(",")})`)
      .run(to, content ?? null, error, Date.now(), id, ...from);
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
    return Number(this.db.prepare(`UPDATE ctx_obs SET processed = 1, meta = ${CLEAR_REACTION_DIRTY_SQL} WHERE conv = ? AND processed = 0`).run(conv).changes);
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
      overview_hash: String(r.overview_hash ?? ""),
      project_hash: String(r.project_hash ?? ""),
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
      overview_hash: String(r.overview_hash ?? ""),
      project_hash: String(r.project_hash ?? ""),
    }));
  }

  upsertSession(s: SessionRow): SessionRow {
    const overviewHash = s.overview_hash ?? "";
    const projectHash = s.project_hash ?? "";
    this.db
      .prepare(
        `INSERT INTO ctx_session (scope, title, harness, session_id, turns, created, updated, overview_hash, project_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope) DO UPDATE SET title = excluded.title, harness = excluded.harness, session_id = excluded.session_id,
           turns = excluded.turns, created = excluded.created, updated = excluded.updated,
           overview_hash = excluded.overview_hash, project_hash = excluded.project_hash`,
      )
      .run(s.scope, s.title, s.harness, s.session_id, s.turns, s.created, s.updated, overviewHash, projectHash);
    return { ...s, overview_hash: overviewHash, project_hash: projectHash };
  }

  deleteSession(scope: string): boolean {
    return Number(this.db.prepare("DELETE FROM ctx_session WHERE scope = ?").run(scope).changes) > 0;
  }

  /** 单会话模式：某逻辑作用域在共享云端会话中的预热记录 */
  sessionScope(scope: string): SessionScopeRow | undefined {
    const r = this.db.prepare("SELECT * FROM ctx_session_scope WHERE scope = ?").get(scope) as Row | undefined;
    if (!r) return undefined;
    return {
      scope: String(r.scope),
      session_id: String(r.session_id),
      updated: Number(r.updated ?? 0),
      overview_hash: String(r.overview_hash ?? ""),
      project_hash: String(r.project_hash ?? ""),
    };
  }

  upsertSessionScope(s: SessionScopeRow): void {
    this.db
      .prepare(
        `INSERT INTO ctx_session_scope (scope, session_id, updated, overview_hash, project_hash) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(scope) DO UPDATE SET session_id = excluded.session_id, updated = excluded.updated,
           overview_hash = excluded.overview_hash, project_hash = excluded.project_hash`,
      )
      .run(s.scope, s.session_id, s.updated, s.overview_hash, s.project_hash);
  }

  /** 删除单个逻辑作用域的预热记录；不传 scope 时清空全部 */
  deleteSessionScope(scope?: string): number {
    const r =
      scope !== undefined
        ? this.db.prepare("DELETE FROM ctx_session_scope WHERE scope = ?").run(scope)
        : this.db.prepare("DELETE FROM ctx_session_scope").run();
    return Number(r.changes);
  }

  /** 共享会话续接派生出新云端会话时，把预热记录整体迁移到新会话 */
  rebindSessionScopes(oldSessionId: string, newSessionId: string): number {
    return Number(this.db.prepare("UPDATE ctx_session_scope SET session_id = ? WHERE session_id = ?").run(newSessionId, oldSessionId).changes);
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
