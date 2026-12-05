import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import type { App } from "../app.ts";
import type { Config } from "../config.ts";
import {
  acpxSessionRef,
  deleteDoubaoSession,
  isDoubaoResumed,
  loadPrompt,
  parseAcpxSessionRef,
  renameDoubaoSession,
  retireAcpxSession,
  type AcpxSessionRef,
} from "../harness.ts";
import { runAgentJob, type AgentJobOpts, type AgentJobResult, type AgentReplyMode } from "../jobs.ts";
import type { AccessContext } from "../sync.ts";
import { errMsg, log, truncate } from "../util.ts";

/**
 * 任务交付域统一对话会话管理（单轨架构，覆盖机器人私聊 / 个人 Web @自己 / 终端 pa ask）。
 *
 * 职责：
 *   - 本地仅维护 `chat_session` 映射表（chat_key ↔ local agent session，零正文存储）；
 *   - 复用代理原生持久会话（acpx 具名会话 / doubao-cli 云端会话），codex-exec 自动降级无状态；
 *   - 负责键级可中断互斥锁、角色继承与切换、空闲过期与轮数轮转、acpx LRU 淘汰与停机回收、快速冷启自愈；
 *   - 严格保持 `src/delivery/**` 零 `src/context/**` 依赖（边界 #5），`chat_session` 表归属 `src/delivery/**`（边界 #10）。
 */

export type ChatEntry = "bot" | "pw" | "cli";
export type ChatRole = "brain" | "debug" | "reviewer";
export type DispatchCommandRole = "worker";
export type GlobalCommandName = "do" | "dev" | "debug" | "review";
export type ChatBackend = "acpx" | "doubao-cli";

export interface ChatSessionRow {
  key: string;
  entry: ChatEntry;
  chat_id: string;
  thread_root: string;
  role: ChatRole;
  backend: ChatBackend;
  harness: string;
  session_id: string;
  acpx_ref: string;
  inflight: number;
  turns: number;
  overview_hash: string;
  project_hash: string;
  last_seen_ms: number;
  last_seen_ids: string;
  holder_pid: number;
  lease_until: number;
  pending_reset: number;
  created: number;
  updated: number;
}

export interface ParsedRoleCommand {
  cmd: GlobalCommandName;
  /** 去掉 /cmd 后的原始剩余文本 */
  rest: string;
  /** 可选 [harness] 覆写 */
  harness?: string;
  /** 可选 repo: 别名或路径 */
  repo?: string;
  /** 剥离 [harness] 与 repo: 后的核心任务/问题描述 */
  body: string;
}

const RESET_PREFIX_RE = /^\s*(?:\/new|新话题)(?=$|[\s:：,，])[\s:：,，]*/i;
const GLOBAL_CMD_RE = /^\s*\/(do|dev|debug|review)(?=$|\s)([\s\S]*)$/i;
const HARNESS_PREFIX_RE = /^\s*\[([\w-]+)\]\s*/;
const REPO_INLINE_RE = /\brepo\s*[:：]\s*(\S+)/i;
const SWEEP_INTERVAL_MS = 15 * 60_000;
const FAST_FALLBACK_MAX_MS = 30_000;
const DEFAULT_LEASE_MS = 90_000;
const DEFAULT_HEARTBEAT_MS = 30_000;
const MAX_LAST_SEEN_IDS = 64;

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

export function parseSeenIds(raw: string): string[] {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (typeof item === "string" && item.trim()) seen.add(item.trim());
    }
    return [...seen].slice(-MAX_LAST_SEEN_IDS);
  } catch {
    return [];
  }
}

function serializeSeenIds(ids: readonly string[]): string {
  const seen = new Set<string>();
  for (const id of ids) {
    const trimmed = id.trim();
    if (trimmed) seen.add(trimmed);
  }
  const list = [...seen].slice(-MAX_LAST_SEEN_IDS);
  return list.length ? JSON.stringify(list) : "";
}

function mergeSeenCursor(
  prevMs: number,
  prevIdsRaw: string,
  nextMs: number | undefined,
  nextIds: readonly string[] | undefined,
): { ms: number; idsJson: string } {
  const cleanNextMs = typeof nextMs === "number" && Number.isFinite(nextMs) && nextMs > 0 ? nextMs : 0;
  if (cleanNextMs <= 0 || cleanNextMs < prevMs) {
    return { ms: prevMs, idsJson: prevIdsRaw };
  }
  if (cleanNextMs > prevMs) {
    return { ms: cleanNextMs, idsJson: serializeSeenIds(nextIds ?? []) };
  }
  return {
    ms: prevMs,
    idsJson: serializeSeenIds([...parseSeenIds(prevIdsRaw), ...(nextIds ?? [])]),
  };
}

/** 推导统一会话键（个人 Web 群聊与私聊均由网关在话题内回复，首轮即以 rootId || messageId 为根键）。 */
export function chatSessionKey(input: {
  entry: ChatEntry;
  chatId?: string;
  conversationKind?: "dm" | "group";
  threadId?: string;
  rootId?: string;
  messageId?: string;
}): { key: string; chatId: string; threadRoot: string; warned?: boolean } {
  if (input.entry === "cli") {
    return { key: "cli:local", chatId: "local", threadRoot: "" };
  }
  const threadId = input.threadId?.trim() ?? "";
  const rootId = input.rootId?.trim() ?? "";
  const messageId = input.messageId?.trim() ?? "";

  if (input.entry === "bot") {
    const cid = input.chatId?.trim() || "owner";
    if (threadId) {
      if (rootId) return { key: `bot:${cid}:t:${rootId}`, chatId: cid, threadRoot: rootId };
      return { key: `bot:${cid}`, chatId: cid, threadRoot: "", warned: true };
    }
    return { key: `bot:${cid}`, chatId: cid, threadRoot: "" };
  }

  const cid = (input.chatId?.trim() || "unknown").replace(/^pw_chat:/, "");
  // 个人 Web 群聊与私聊（replyInThread 对 CHAT_KIND_P2P 返回 true）均开启以触发消息为根的话题，
  // 统一以 rootId || messageId 为键，确保首轮触发与回复话题追问命中同一 session。
  const root = rootId || messageId;
  if (root) return { key: `pw:${cid}:t:${root}`, chatId: cid, threadRoot: root };
  return { key: `pw:${cid}`, chatId: cid, threadRoot: "", ...(threadId ? { warned: true } : {}) };
}

/** 识别严格的重置前缀（/new 或 新话题 后接词边界，避免误伤「新话题功能怎么设计」）。 */
export function parseResetPrefix(text: string): { reset: boolean; rest: string } {
  const m = text.match(RESET_PREFIX_RE);
  if (!m) return { reset: false, rest: text.trim() };
  return { reset: true, rest: text.slice(m[0].length).trim() };
}

/** 解析全局角色命令（/do /dev /debug /review），支持 [harness] 覆写与 repo: 参数（保留多行正文换行）。 */
export function parseRoleCommand(text: string, knownHarnesses?: readonly string[]): ParsedRoleCommand | undefined {
  const m = text.match(GLOBAL_CMD_RE);
  if (!m) return undefined;
  const cmd = m[1].toLowerCase() as GlobalCommandName;
  const rest = m[2].trim();
  let working = rest;
  let harness: string | undefined;
  const hm = working.match(HARNESS_PREFIX_RE);
  if (hm && (!knownHarnesses || knownHarnesses.includes(hm[1]))) {
    harness = hm[1];
    working = working.slice(hm[0].length).trim();
  }
  const rm = working.match(REPO_INLINE_RE);
  const repo = rm?.[1]?.trim() || undefined;
  const rawBody = repo ? working.replace(REPO_INLINE_RE, " ") : working;
  const body = rawBody
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]{2,}/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { cmd, rest, ...(harness ? { harness } : {}), ...(repo ? { repo } : {}), body };
}

/** 按角色与可选覆写解析目标 harness（仅返回 cfg.harnesses 中已定义的名称，防模式 1 下缺省角色崩溃）。 */
export function resolveRoleHarness(
  cfg: Config,
  role: ChatRole | DispatchCommandRole,
  override?: string,
): string {
  const pick = (...candidates: (string | undefined)[]): string =>
    candidates.find((n) => Boolean(n && Object.hasOwn(cfg.harnesses, n))) ?? cfg.roles.brain;
  switch (role) {
    case "worker":
      return pick(override, cfg.roles.worker, cfg.delivery.dispatch.default_harness, cfg.roles.brain);
    case "debug":
      return pick(override, cfg.roles.debug, cfg.roles.brain);
    case "reviewer":
      return pick(override, cfg.roles.reviewer, cfg.roles.brain);
    default:
      return pick(override, cfg.roles.brain);
  }
}

export function isChatSessionExpired(
  row: Pick<ChatSessionRow, "thread_root" | "backend" | "turns" | "updated">,
  sCfg: Config["delivery"]["chat_session"],
  now: number,
): boolean {
  if (row.turns >= sCfg.max_turns) return true;
  const idleMs = Math.max(0, now - row.updated);
  if (row.backend === "acpx" && idleMs >= sCfg.acpx_idle_minutes * 60_000) return true;
  const logicalLimitMs = row.thread_root
    ? sCfg.thread_idle_days * 86_400_000
    : sCfg.main_idle_hours * 3_600_000;
  return idleMs >= logicalLimitMs;
}

function detectBackend(cfg: Config, harnessName: string): ChatBackend | undefined {
  const h = cfg.harnesses[harnessName];
  if (!h) return undefined;
  if (h.type === "acpx") return "acpx";
  if (h.type === "doubao-cli" && !isDoubaoResumed(h.extraArgs)) return "doubao-cli";
  return undefined;
}

function newAcpxChatSessionName(key: string): string {
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 12);
  const rand = randomBytes(3).toString("hex");
  return `chat-${digest}-${rand}`;
}

function acpxRefMatches(stored: AcpxSessionRef, current: AcpxSessionRef): boolean {
  return (
    stored.harness === current.harness &&
    stored.cwd === current.cwd &&
    stored.selector.length === current.selector.length &&
    stored.selector.every((s, i) => s === current.selector[i]) &&
    stored.fingerprint.length === current.fingerprint.length &&
    stored.fingerprint.every((f, i) => f === current.fingerprint[i])
  );
}

function doubaoSessionTitle(entry: ChatEntry, role: ChatRole, convName?: string): string {
  const roleTag = role === "brain" ? "" : ` · ${role}`;
  if (entry === "cli") return `Avatar · pa ask${roleTag}`;
  if (entry === "bot") return `Avatar · 机器人私聊${roleTag}`;
  return `Avatar · ${truncate(convName || "个人会话", 30)}${roleTag}`;
}

function rolePromptText(role: ChatRole): string | undefined {
  if (role === "debug") return loadPrompt("debug.md");
  if (role === "reviewer") return loadPrompt("review-chat.md");
  return undefined;
}

/** 可中断的键级串行互斥锁：同 key 严格串行，跨 key 并行，取消等待时只释放自身槽位且不破坏活跃持锁链。 */
export class KeyedMutex {
  private readonly locks = new Map<string, Promise<void>>();
  private readonly pending = new Map<string, number>();

  isActive(key: string): boolean {
    return (this.pending.get(key) ?? 0) > 0;
  }

  activeKeys(): string[] {
    return [...this.pending.keys()];
  }

  private dec(key: string): void {
    const n = (this.pending.get(key) ?? 1) - 1;
    if (n <= 0) {
      this.pending.delete(key);
      this.locks.delete(key);
    } else {
      this.pending.set(key, n);
    }
  }

  /** 非阻塞抢占锁：仅当 key 当前空闲时同步加锁执行 fn 并返回 true，否则立刻返回 false（避免后台清理/LRU 死锁与 TOCTOU）。 */
  async tryRun(key: string, fn: () => Promise<void>): Promise<boolean> {
    if (this.isActive(key)) return false;
    this.pending.set(key, 1);
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    this.locks.set(key, next);
    try {
      await fn();
      return true;
    } finally {
      this.dec(key);
      release();
    }
  }

  async run<T>(key: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    if (signal?.aborted) throw new Error("aborted");
    this.pending.set(key, (this.pending.get(key) ?? 0) + 1);
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const tail = prev.then(
      () => next,
      () => next,
    );
    this.locks.set(key, tail);

    let onAbort: (() => void) | undefined;
    try {
      if (signal) {
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) return reject(new Error("aborted"));
          onAbort = () => reject(new Error("aborted"));
          signal.addEventListener("abort", onAbort, { once: true });
          prev.then(
            () => resolve(),
            () => resolve(),
          );
        });
      } else {
        await prev;
      }
    } catch (e) {
      this.dec(key);
      release();
      throw e;
    } finally {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }

    if (signal?.aborted) {
      this.dec(key);
      release();
      throw new Error("aborted");
    }

    try {
      return await fn();
    } finally {
      this.dec(key);
      release();
    }
  }
}

export interface ChatSessionRunRequest {
  key: string;
  entry: ChatEntry;
  chatId: string;
  threadRoot: string;
  /** 显式指定的角色（如 /debug、/review）；缺省时延续已有会话角色或默认为 brain */
  explicitRole?: ChatRole;
  /** 显式指定的 [harness] 覆写 */
  harnessOverride?: string;
  /** 本轮带 /new 或 --new 前缀：拿到键级互斥锁后强制不继承且退役已有会话，防止并发排队时误续接前一条普通消息的新会话 */
  resetBeforeRun?: boolean;
  jobName: string;
  workId?: string;
  signal?: AbortSignal;
  access: AccessContext;
  replyMode?: AgentReplyMode;
  conv?: string;
  convName?: string;
  kbContext?: string;
  queryText: string;
  /** 根据是否续接与上次游标（时间戳 + 同秒已见消息 ID）构造本轮任务提示词与最新游标 */
  buildTask: (ctx: {
    isResume: boolean;
    lastSeenMs: number;
    lastSeenIds: string[];
    role: ChatRole;
  }) =>
    | Promise<{ task: string; latestMs?: number; latestIds?: string[] }>
    | { task: string; latestMs?: number; latestIds?: string[] };
}

export interface ChatSessionRunOutcome {
  result: AgentJobResult;
  role: ChatRole;
  harness: string;
  turns: number;
  resumed: boolean;
  elapsedMs: number;
}

export interface ChatSessionDeps {
  runJob?: (opts: AgentJobOpts) => Promise<AgentJobResult>;
  retireAcpx?: (cfg: Config, ref: AcpxSessionRef) => Promise<{ cancelled: boolean; closed: boolean }>;
  deleteDoubao?: (cfg: Config, harness: string, sessionId: string, opts?: { timeoutMs?: number }) => Promise<{ ok: boolean; detail: string }>;
  renameDoubao?: (cfg: Config, harness: string, sessionId: string, title: string) => Promise<boolean>;
  now?: () => number;
  /** 当前进程 PID（默认 process.pid，测试可注入以模拟跨进程） */
  pid?: number;
  /** 进程存活检测（默认 process.kill(pid, 0)，测试可注入） */
  isPidAlive?: (pid: number) => boolean;
  /** 跨进程租约时长（毫秒，默认 90s） */
  leaseMs?: number;
  /** 跨进程租约心跳间隔（毫秒，默认 30s） */
  heartbeatMs?: number;
}

export class ChatSessionManager {
  readonly app: App;
  readonly mutex = new KeyedMutex();
  private readonly deps: Required<ChatSessionDeps>;
  private readonly pendingResets = new Set<string>();
  private lastSweepAt = 0;

  constructor(app: App, deps: ChatSessionDeps = {}) {
    this.app = app;
    this.deps = {
      runJob: deps.runJob ?? ((opts) => runAgentJob(app.cfg, app.store, app.ledger, opts)),
      retireAcpx: deps.retireAcpx ?? retireAcpxSession,
      deleteDoubao: deps.deleteDoubao ?? deleteDoubaoSession,
      renameDoubao: deps.renameDoubao ?? renameDoubaoSession,
      now: deps.now ?? Date.now,
      pid: deps.pid ?? process.pid,
      isPidAlive: deps.isPidAlive ?? defaultIsPidAlive,
      leaseMs: deps.leaseMs ?? DEFAULT_LEASE_MS,
      heartbeatMs: deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
    };
    this.ensureSchema();
  }

  private get db() {
    return this.app.store.db;
  }

  private get cfg() {
    return this.app.cfg;
  }

  private ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chat_session (
        key TEXT PRIMARY KEY,
        entry TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        thread_root TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL DEFAULT 'brain',
        backend TEXT NOT NULL,
        harness TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '',
        acpx_ref TEXT NOT NULL DEFAULT '',
        inflight INTEGER NOT NULL DEFAULT 0,
        turns INTEGER NOT NULL DEFAULT 0,
        overview_hash TEXT NOT NULL DEFAULT '',
        project_hash TEXT NOT NULL DEFAULT '',
        last_seen_ms INTEGER NOT NULL DEFAULT 0,
        last_seen_ids TEXT NOT NULL DEFAULT '',
        holder_pid INTEGER NOT NULL DEFAULT 0,
        lease_until INTEGER NOT NULL DEFAULT 0,
        pending_reset INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chat_session_chat ON chat_session(entry, chat_id);
      CREATE INDEX IF NOT EXISTS idx_chat_session_lru  ON chat_session(backend, updated);
    `);
    const cols = new Set(
      (this.db.prepare("PRAGMA table_info(chat_session)").all() as unknown as Array<{ name: string }>).map((c) => c.name),
    );
    const migrations: ReadonlyArray<readonly [string, string]> = [
      ["last_seen_ids", "TEXT NOT NULL DEFAULT ''"],
      ["holder_pid", "INTEGER NOT NULL DEFAULT 0"],
      ["lease_until", "INTEGER NOT NULL DEFAULT 0"],
      ["pending_reset", "INTEGER NOT NULL DEFAULT 0"],
    ];
    for (const [col, def] of migrations) {
      if (!cols.has(col)) {
        this.db.exec(`ALTER TABLE chat_session ADD COLUMN ${col} ${def}`);
      }
    }
  }

  get(key: string): ChatSessionRow | undefined {
    const row = this.db.prepare("SELECT * FROM chat_session WHERE key = ?").get(key) as ChatSessionRow | undefined;
    return row ? { ...row } : undefined;
  }

  list(): ChatSessionRow[] {
    return (this.db.prepare("SELECT * FROM chat_session ORDER BY updated DESC").all() as unknown as ChatSessionRow[]).map((r) => ({ ...r }));
  }

  /** 判断某行当前是否正由另一个存活进程持有未过期租约（防守护进程与 CLI 跨进程误杀）。 */
  private isHeldByOtherProcess(row: Pick<ChatSessionRow, "holder_pid" | "lease_until">, now = this.deps.now()): boolean {
    if (row.holder_pid <= 0 || row.holder_pid === this.deps.pid) return false;
    if (!this.deps.isPidAlive(row.holder_pid)) return false;
    return row.lease_until >= now;
  }

  private tryInsertInflightRow(row: ChatSessionRow): boolean {
    const r = this.db
      .prepare(
        `INSERT OR IGNORE INTO chat_session (
          key, entry, chat_id, thread_root, role, backend, harness, session_id, acpx_ref,
          inflight, turns, overview_hash, project_hash, last_seen_ms, last_seen_ids,
          holder_pid, lease_until, pending_reset, created, updated
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.key,
        row.entry,
        row.chat_id,
        row.thread_root,
        row.role,
        row.backend,
        row.harness,
        row.session_id,
        row.acpx_ref,
        row.inflight,
        row.turns,
        row.overview_hash,
        row.project_hash,
        row.last_seen_ms,
        row.last_seen_ids,
        row.holder_pid,
        row.lease_until,
        row.pending_reset,
        row.created,
        row.updated,
      );
    return Number(r.changes) > 0;
  }

  /**
   * 原子抢占已有行的跨进程租约（空闲、本进程重入、租约已过期或原持有进程已死亡时成功）。
   * 支持 `expectedUpdated`（防快照 TOCTOU）与 `requireIdle`（续接时原子校验 `inflight = 0 AND pending_reset = 0`）；
   * 死进程接管分支额外校验 `lease_until = ?` 防 PID 复用 ABA。
   */
  private tryClaimExistingRow(
    key: string,
    now = this.deps.now(),
    opts: { expectedUpdated?: number; requireIdle?: boolean } = {},
  ): boolean {
    const leaseUntil = now + this.deps.leaseMs;
    const extraClauses: string[] = [];
    const extraParams: (string | number)[] = [];
    if (opts.expectedUpdated !== undefined) {
      extraClauses.push("updated = ?");
      extraParams.push(opts.expectedUpdated);
    }
    if (opts.requireIdle) {
      extraClauses.push("inflight = 0", "pending_reset = 0");
    }
    const extraSql = extraClauses.length ? ` AND ${extraClauses.join(" AND ")}` : "";
    const claimed = this.db
      .prepare(
        `UPDATE chat_session
         SET inflight = 1, holder_pid = ?, lease_until = ?
         WHERE key = ?${extraSql} AND (holder_pid = 0 OR holder_pid = ? OR lease_until < ?)`,
      )
      .run(this.deps.pid, leaseUntil, key, ...extraParams, this.deps.pid, now);
    if (Number(claimed.changes) > 0) return true;
    const cur = this.get(key);
    if (!cur || this.isHeldByOtherProcess(cur, now)) return false;
    if (opts.expectedUpdated !== undefined && cur.updated !== opts.expectedUpdated) return false;
    if (opts.requireIdle && (cur.inflight !== 0 || cur.pending_reset !== 0)) return false;
    const stolen = this.db
      .prepare(
        `UPDATE chat_session
         SET inflight = 1, holder_pid = ?, lease_until = ?
         WHERE key = ?${extraSql} AND holder_pid = ? AND lease_until = ?`,
      )
      .run(this.deps.pid, leaseUntil, key, ...extraParams, cur.holder_pid, cur.lease_until);
    return Number(stolen.changes) > 0;
  }

  private startLeaseHeartbeat(key: string): () => void {
    const intervalMs = Math.max(50, this.deps.heartbeatMs);
    const timer = setInterval(() => {
      try {
        const leaseUntil = this.deps.now() + this.deps.leaseMs;
        this.db
          .prepare("UPDATE chat_session SET lease_until = ? WHERE key = ? AND holder_pid = ?")
          .run(leaseUntil, key, this.deps.pid);
      } catch {
        // 停机或测试关闭数据库时忽略心跳写入错误
      }
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  private markPendingResetInDb(key: string): boolean {
    const r = this.db.prepare("UPDATE chat_session SET pending_reset = 1 WHERE key = ?").run(key);
    return Number(r.changes) > 0;
  }

  /** 严格按 holder_pid fencing 删除当前进程持有的行，绝不误删失租后由他进程重建/释放的活行。 */
  private deleteRowOwned(key: string): boolean {
    const r = this.db.prepare("DELETE FROM chat_session WHERE key = ? AND holder_pid = ?").run(key, this.deps.pid);
    return Number(r.changes) > 0;
  }

  private releaseLeaseIdle(key: string): void {
    this.db
      .prepare("UPDATE chat_session SET inflight = 0, holder_pid = 0, lease_until = 0 WHERE key = ? AND holder_pid = ?")
      .run(key, this.deps.pid);
  }

  /** 严格按 holder_pid fencing 标记孤立未关闭状态并释放当前进程租约，便于后续 sweep 重试关闭。 */
  private markInflight(key: string, inflight: number): void {
    this.db
      .prepare("UPDATE chat_session SET inflight = ?, holder_pid = 0, lease_until = 0, updated = ? WHERE key = ? AND holder_pid = ?")
      .run(inflight, this.deps.now(), key, this.deps.pid);
  }

  /**
   * 严格按 holder_pid fencing 提交成功轮次并原子释放租约：
   *   - 若期间失租（`changes === 0`），绝不写/删 DB 行（避免覆盖他进程新会话），仅回收本轮自身未发布的孤儿底层会话；
   *   - 若期间收到同进程或跨进程 `pending_reset`，则立刻退役并返回 `retiredByReset: true`。
   */
  private async saveTurnAndRelease(
    row: ChatSessionRow,
    opts: { newDoubaoSessionId?: string } = {},
  ): Promise<{ retiredByReset: boolean; lostLease: boolean }> {
    const upd = this.db
      .prepare(
        `UPDATE chat_session SET
          entry = ?,
          chat_id = ?,
          thread_root = ?,
          role = ?,
          backend = ?,
          harness = ?,
          session_id = ?,
          acpx_ref = ?,
          inflight = 0,
          turns = ?,
          overview_hash = ?,
          project_hash = ?,
          last_seen_ms = ?,
          last_seen_ids = ?,
          lease_until = ?,
          pending_reset = CASE WHEN pending_reset = 1 THEN 1 ELSE ? END,
          updated = ?
        WHERE key = ? AND holder_pid = ?`,
      )
      .run(
        row.entry,
        row.chat_id,
        row.thread_root,
        row.role,
        row.backend,
        row.harness,
        row.session_id,
        row.acpx_ref,
        row.turns,
        row.overview_hash,
        row.project_hash,
        row.last_seen_ms,
        row.last_seen_ids,
        row.updated + this.deps.leaseMs,
        row.pending_reset,
        row.updated,
        row.key,
        this.deps.pid,
      );
    if (Number(upd.changes) === 0) {
      this.pendingResets.delete(row.key);
      log("warn", "对话会话提交时租约已失效，放弃写库以避免覆盖其他进程状态", { key: row.key, pid: this.deps.pid });
      if (row.backend === "acpx" && row.acpx_ref) {
        try {
          const ref = parseAcpxSessionRef(JSON.parse(row.acpx_ref));
          if (ref) await this.deps.retireAcpx(this.cfg, ref).catch(() => undefined);
        } catch {
          // 忽略损坏 ref
        }
      } else if (row.backend === "doubao-cli" && opts.newDoubaoSessionId && this.cfg.delivery.chat_session.delete_rotated) {
        await this.deps.deleteDoubao(this.cfg, row.harness, opts.newDoubaoSessionId).catch(() => undefined);
      }
      return { retiredByReset: false, lostLease: true };
    }

    const inMemReset = this.pendingResets.delete(row.key);
    if (!inMemReset) {
      const released = this.db
        .prepare("UPDATE chat_session SET inflight = 0, holder_pid = 0, lease_until = 0 WHERE key = ? AND holder_pid = ? AND pending_reset = 0")
        .run(row.key, this.deps.pid);
      if (Number(released.changes) > 0) return { retiredByReset: false, lostLease: false };
    }
    const cur = this.get(row.key);
    if (cur && cur.holder_pid === this.deps.pid) {
      await this.retireRow(cur);
      return { retiredByReset: true, lostLease: false };
    }
    return { retiredByReset: false, lostLease: true };
  }

  /** 在 `renameDoubao` / `deleteDoubao` 等释租后、仍持 `mutex` 的收尾窗口内收到重置请求时，立即抢占并退役避免泄漏 `pendingResets`。 */
  private async drainLateReset(key: string): Promise<void> {
    if (!this.pendingResets.delete(key)) return;
    const now = this.deps.now();
    const cur = this.get(key);
    if (!cur) return;
    if (this.isHeldByOtherProcess(cur, now)) {
      this.markPendingResetInDb(key);
      return;
    }
    if (this.tryClaimExistingRow(key, now, { expectedUpdated: cur.updated })) {
      const claimed = this.get(key);
      if (claimed) await this.retireRow(claimed);
    }
  }

  /** 退役当前进程已持有租约的单条映射；`retireAcpx` 失败或抛错时 fenced 标 `inflight=1` 并释放 `holder_pid` 供 `sweep` 重试。 */
  private async retireRow(row: ChatSessionRow, opts: { deleteCloud?: boolean } = {}): Promise<{ retired: boolean; removed: boolean }> {
    const deleteCloud = opts.deleteCloud ?? this.cfg.delivery.chat_session.delete_rotated;
    if (row.backend === "acpx") {
      let ref: AcpxSessionRef | undefined;
      try {
        ref = row.acpx_ref ? parseAcpxSessionRef(JSON.parse(row.acpx_ref)) : undefined;
      } catch {
        ref = undefined;
      }
      if (!ref) {
        const removed = this.deleteRowOwned(row.key);
        return { retired: removed, removed };
      }
      let res: { cancelled: boolean; closed: boolean };
      try {
        res = await this.deps.retireAcpx(this.cfg, ref);
      } catch (e) {
        log("warn", "退役 acpx 对话会话异常，已释放租约并保留 inflight=1 等待重试", {
          key: row.key,
          err: errMsg(e),
        });
        this.markInflight(row.key, 1);
        return { retired: false, removed: false };
      }
      if (res.closed) {
        const removed = this.deleteRowOwned(row.key);
        return { retired: true, removed };
      }
      this.markInflight(row.key, 1);
      return { retired: false, removed: false };
    }
    const removed = this.deleteRowOwned(row.key);
    if (removed && row.backend === "doubao-cli" && deleteCloud && row.session_id) {
      await this.deps.deleteDoubao(this.cfg, row.harness, row.session_id);
    }
    return { retired: removed, removed };
  }

  /** 非阻塞退役单个 key：空闲且无他进程持有时立刻退役；在途时仅标记待重置由持有轮次收尾退役（绝不阻塞卡片 event 队列或误杀他进程）。 */
  private async retireKeyNonBlocking(key: string): Promise<"none" | "retired" | "failed" | "deferred"> {
    let outcome: "none" | "retired" | "failed" | "deferred" = "none";
    const acquired = await this.mutex.tryRun(key, async () => {
      try {
        const now = this.deps.now();
        const cur = this.get(key);
        if (!cur) return;
        if (this.isHeldByOtherProcess(cur, now) || !this.tryClaimExistingRow(key, now)) {
          outcome = this.markPendingResetInDb(key) ? "deferred" : "none";
          return;
        }
        const claimed = this.get(key);
        if (!claimed || claimed.holder_pid !== this.deps.pid) {
          outcome = "none";
          return;
        }
        const r = await this.retireRow(claimed);
        outcome = r.retired ? "retired" : "failed";
      } finally {
        // 本进程无在途 run(key)：退役期间并发落入 pendingResets 的双击重置已由本次退役或 DB pending_reset 承接，避免泄漏销毁下一轮新会话
        this.pendingResets.delete(key);
      }
    });
    if (!acquired) {
      this.pendingResets.add(key);
      this.markPendingResetInDb(key);
      return "deferred";
    }
    return outcome;
  }

  /** 非阻塞重置指定会话或全部会话：空闲会话立刻回收，执行中（同进程或他进程）标记待退役并于本轮结束后自动清理。 */
  async reset(key?: string): Promise<{ count: number; retired: number; deferred: number }> {
    const keys = key ? [key] : [...new Set([...this.list().map((r) => r.key), ...this.mutex.activeKeys()])];
    let count = 0;
    let retired = 0;
    let deferred = 0;
    for (const k of keys) {
      const status = await this.retireKeyNonBlocking(k);
      if (status === "none") continue;
      count++;
      if (status === "retired") retired++;
      else if (status === "deferred") deferred++;
    }
    return { count, retired, deferred };
  }

  /** 按入口 + 会话 ID 非阻塞回收所有关联会话（排除 / 静音清理；在途轮次标待退役于结束后清理）。 */
  async retireByChat(entry: ChatEntry, chatId: string): Promise<number> {
    const cid = chatId.trim().replace(/^pw_chat:/, "");
    if (!cid) return 0;
    const rows = this.db
      .prepare("SELECT key FROM chat_session WHERE entry = ? AND chat_id = ?")
      .all(entry, cid) as unknown as { key: string }[];
    const prefix = `${entry}:${cid}`;
    const keys = new Set<string>(rows.map((r) => r.key));
    for (const k of this.mutex.activeKeys()) {
      if (k === prefix || k.startsWith(`${prefix}:`)) keys.add(k);
    }
    let count = 0;
    for (const key of keys) {
      const status = await this.retireKeyNonBlocking(key);
      if (status === "retired") count++;
    }
    return count;
  }

  /** 按入口 + 会话 ID + 话题根消息 ID 精准回收关联会话（用于个人 Web 撤回事件，避免误伤同群其他话题）。 */
  async retireByThreadRoot(entry: ChatEntry, chatId: string, threadRoot: string): Promise<number> {
    const cid = chatId.trim().replace(/^pw_chat:/, "");
    const root = threadRoot.trim();
    if (!cid || !root) return 0;
    const rows = this.db
      .prepare("SELECT key FROM chat_session WHERE entry = ? AND chat_id = ? AND thread_root = ?")
      .all(entry, cid, root) as unknown as { key: string }[];
    const prefix = `${entry}:${cid}:t:${root}`;
    const keys = new Set<string>(rows.map((r) => r.key));
    for (const k of this.mutex.activeKeys()) {
      if (k === prefix || k.startsWith(`${prefix}:`)) keys.add(k);
    }
    let count = 0;
    for (const key of keys) {
      const status = await this.retireKeyNonBlocking(key);
      if (status === "retired") count++;
    }
    return count;
  }

  /** 按入口回收所有会话（如 pa delivery web-unbind 换号解绑；非阻塞且不误杀他进程在途轮次）。 */
  async retireByEntry(entry: ChatEntry): Promise<number> {
    const rows = this.db.prepare("SELECT key FROM chat_session WHERE entry = ?").all(entry) as unknown as { key: string }[];
    const prefix = `${entry}:`;
    const keys = new Set<string>(rows.map((r) => r.key));
    for (const k of this.mutex.activeKeys()) {
      if (k.startsWith(prefix)) keys.add(k);
    }
    let count = 0;
    for (const key of keys) {
      const status = await this.retireKeyNonBlocking(key);
      if (status === "retired") count++;
    }
    return count;
  }

  /** 优雅停机时并发关闭全部未由其他存活进程持有的 acpx 对话会话，防止脱离的 queue owner 残留。 */
  async retireAllAcpx(): Promise<void> {
    const rows = this.db.prepare("SELECT key FROM chat_session WHERE backend = 'acpx'").all() as unknown as { key: string }[];
    if (!rows.length) return;
    await Promise.allSettled(
      rows.map(({ key }) =>
        this.mutex.tryRun(key, async () => {
          try {
            const now = this.deps.now();
            const cur = this.get(key);
            if (!cur || cur.backend !== "acpx") return;
            if (this.isHeldByOtherProcess(cur, now)) return;
            if (!this.tryClaimExistingRow(key, now, { expectedUpdated: cur.updated })) return;
            const claimed = this.get(key);
            if (!claimed || claimed.holder_pid !== this.deps.pid) return;
            if (claimed.backend !== "acpx") {
              this.releaseLeaseIdle(key);
              return;
            }
            await this.retireRow(claimed);
          } finally {
            this.pendingResets.delete(key);
          }
        }),
      ),
    );
  }

  /** 清理过期、待重置与遗留 inflight 会话（非阻塞键级锁 + 跨进程存活租约与 updated CAS 保护，绝不误杀在途 pa ask 或并发活会话）。 */
  async sweep(now = this.deps.now(), excludeKey?: string): Promise<number> {
    const sCfg = this.cfg.delivery.chat_session;
    const needsCleanup = (r: ChatSessionRow) =>
      r.inflight === 1 || r.pending_reset === 1 || isChatSessionExpired(r, sCfg, now);
    const rows = this.list();
    let cleaned = 0;
    for (const row of rows) {
      if (row.key === excludeKey) continue;
      if (!needsCleanup(row) || this.isHeldByOtherProcess(row, now)) continue;
      await this.mutex.tryRun(row.key, async () => {
        try {
          const cur = this.get(row.key);
          if (!cur || !needsCleanup(cur) || this.isHeldByOtherProcess(cur, now)) return;
          if (!this.tryClaimExistingRow(row.key, now, { expectedUpdated: cur.updated })) return;
          const claimed = this.get(row.key);
          if (!claimed || claimed.holder_pid !== this.deps.pid) return;
          const r = await this.retireRow(claimed);
          if (r.removed) cleaned++;
        } finally {
          this.pendingResets.delete(row.key);
        }
      });
    }
    return cleaned;
  }

  /** 保障 acpx 活跃会话数不超过 max_acpx_sessions（非阻塞键级锁 + 跨进程租约与 updated CAS 保护）。 */
  private async evictAcpxIfNeeded(excludeKey: string): Promise<void> {
    const limit = Math.max(1, this.cfg.delivery.chat_session.max_acpx_sessions);
    const rows = this.db
      .prepare("SELECT * FROM chat_session WHERE backend = 'acpx' AND key != ? ORDER BY updated ASC")
      .all(excludeKey) as unknown as ChatSessionRow[];
    let remaining = rows.length;
    for (const row of rows) {
      if (remaining < limit) break;
      const now = this.deps.now();
      if (this.isHeldByOtherProcess(row, now)) continue;
      await this.mutex.tryRun(row.key, async () => {
        try {
          const innerNow = this.deps.now();
          const cur = this.get(row.key);
          if (!cur || cur.backend !== "acpx" || this.isHeldByOtherProcess(cur, innerNow)) return;
          if (!this.tryClaimExistingRow(row.key, innerNow, { expectedUpdated: cur.updated })) return;
          const claimed = this.get(row.key);
          if (!claimed || claimed.holder_pid !== this.deps.pid) return;
          if (claimed.backend !== "acpx") {
            this.releaseLeaseIdle(row.key);
            return;
          }
          const r = await this.retireRow(claimed);
          if (r.removed) remaining--;
        } finally {
          this.pendingResets.delete(row.key);
        }
      });
    }
  }

  /** 统一计算有效角色与 harness（仅在 chat_session 启用、非强制重置、未过期、未待重置且未被他进程持有时继承）。 */
  private resolveEffectiveRoleHarness(
    existing: ChatSessionRow | undefined,
    explicitRole: ChatRole | undefined,
    harnessOverride: string | undefined,
    now: number,
    resetBeforeRun = false,
  ): { role: ChatRole; harness: string } {
    const sCfg = this.cfg.delivery.chat_session;
    const reusableState = Boolean(
      sCfg.enabled &&
        !resetBeforeRun &&
        existing &&
        !this.isHeldByOtherProcess(existing, now) &&
        existing.inflight === 0 &&
        existing.pending_reset === 0 &&
        !isChatSessionExpired(existing, sCfg, now),
    );
    const role: ChatRole = explicitRole ?? (reusableState ? existing?.role : undefined) ?? "brain";
    const inheritedHarness =
      !harnessOverride &&
      reusableState &&
      existing &&
      existing.role === role &&
      Object.hasOwn(this.cfg.harnesses, existing.harness)
        ? existing.harness
        : undefined;
    return { role, harness: resolveRoleHarness(this.cfg, role, harnessOverride ?? inheritedHarness) };
  }

  /** 预测当前未过期可复用会话的有效角色与 harness（供占位卡展示与 run 复用）。 */
  peekEffectiveRoleHarness(
    key: string,
    explicitRole?: ChatRole,
    harnessOverride?: string,
    now = this.deps.now(),
  ): { role: ChatRole; harness: string } {
    return this.resolveEffectiveRoleHarness(this.get(key), explicitRole, harnessOverride, now, false);
  }

  /** 在统一 chat_session 生命周期下执行一轮对话调用。 */
  async run(req: ChatSessionRunRequest): Promise<ChatSessionRunOutcome> {
    return await this.mutex.run(req.key, req.signal, async () => {
      try {
        const startedAt = this.deps.now();
        if (startedAt - this.lastSweepAt >= SWEEP_INTERVAL_MS) {
          this.lastSweepAt = startedAt;
          void this.sweep(startedAt, req.key).catch((e) => log("warn", "周期清理 chat_session 失败（忽略）", { err: errMsg(e) }));
        }
        const sCfg = this.cfg.delivery.chat_session;
        const existing = this.get(req.key);
        const heldByOther = Boolean(existing && this.isHeldByOtherProcess(existing, startedAt));
        const { role, harness } = this.resolveEffectiveRoleHarness(
          existing,
          req.explicitRole,
          req.harnessOverride,
          startedAt,
          Boolean(req.resetBeforeRun),
        );
        const backend = sCfg.enabled ? detectBackend(this.cfg, harness) : undefined;
        const effectiveJobName = role === "debug" ? "debug" : role === "reviewer" ? "review" : req.jobName;
        const cwdDirName = req.entry === "pw" ? `pw-${effectiveJobName}` : effectiveJobName;
        const cwd = path.join(this.cfg.dataDir, "workspace", "jobs", cwdDirName);
        const isPersonalWeb =
          req.entry === "pw" || req.replyMode === "personal_web_chat" || req.replyMode === "personal_web_dm_card";
        const effectiveReplyMode = req.replyMode ?? (req.entry === "pw" ? "personal_web_chat" : undefined);
        const exposePaConfig = !isPersonalWeb;
        const rolePrompt = rolePromptText(role);

        const runStateless = async (
          prebuiltTask?: string,
          override?: { role: ChatRole; harness: string },
        ): Promise<ChatSessionRunOutcome> => {
          const effRole = override?.role ?? role;
          const effHarness = override?.harness ?? harness;
          const effJob = effRole === "debug" ? "debug" : effRole === "reviewer" ? "review" : req.jobName;
          const effCwd = path.join(this.cfg.dataDir, "workspace", "jobs", req.entry === "pw" ? `pw-${effJob}` : effJob);
          const task =
            prebuiltTask ?? (await req.buildTask({ isResume: false, lastSeenMs: 0, lastSeenIds: [], role: effRole })).task;
          const result = await this.deps.runJob({
            name: effJob,
            task,
            harness: effHarness,
            workId: req.workId,
            signal: req.signal,
            sync: isPersonalWeb ? undefined : this.app.sync,
            access: req.access,
            trustedOwner: true,
            queryText: req.queryText,
            conv: req.conv,
            convName: req.convName,
            replyMode: effectiveReplyMode,
            kbContext: req.kbContext,
            session: { isResume: false, rolePrompt: rolePromptText(effRole), role: effRole, cwd: effCwd },
          });
          return { result, role: effRole, harness: effHarness, turns: 1, resumed: false, elapsedMs: this.deps.now() - startedAt };
        };

        if (heldByOther) {
          if (req.resetBeforeRun) this.markPendingResetInDb(req.key);
          log("warn", "对话会话正由其他存活进程持有，本次降级无状态一次性执行", {
            key: req.key,
            holder_pid: existing!.holder_pid,
          });
          return await runStateless();
        }

        if (!backend) {
          if (existing && this.tryClaimExistingRow(existing.key, this.deps.now(), { expectedUpdated: existing.updated })) {
            const claimed = this.get(existing.key);
            if (claimed && claimed.holder_pid === this.deps.pid) await this.retireRow(claimed);
          }
          return await runStateless();
        }

        // 校验 acpx 会话身份是否可安全还原，否则降级无状态
        let currentAcpxProbe: AcpxSessionRef | undefined;
        if (backend === "acpx") {
          currentAcpxProbe = parseAcpxSessionRef(acpxSessionRef(this.cfg, harness, cwd, "chat-probe", { exposePaConfig }));
          if (!currentAcpxProbe) {
            log("warn", "对话 harness 的 acpx 会话身份无法安全还原，降级无状态调用", { key: req.key, harness });
            if (existing && this.tryClaimExistingRow(existing.key, this.deps.now(), { expectedUpdated: existing.updated })) {
              const claimed = this.get(existing.key);
              if (claimed && claimed.holder_pid === this.deps.pid) await this.retireRow(claimed);
            }
            return await runStateless();
          }
        }

        const matchesReusableConfig = (row: ChatSessionRow, at: number): boolean => {
          if (req.resetBeforeRun) return false;
          if (
            row.backend !== backend ||
            row.harness !== harness ||
            row.role !== role ||
            row.pending_reset !== 0 ||
            isChatSessionExpired(row, sCfg, at)
          ) {
            return false;
          }
          if (backend === "acpx") {
            try {
              const parsed = row.acpx_ref ? parseAcpxSessionRef(JSON.parse(row.acpx_ref)) : undefined;
              return Boolean(parsed && currentAcpxProbe && acpxRefMatches(parsed, currentAcpxProbe));
            } catch {
              return false;
            }
          }
          return Boolean(row.session_id);
        };

        // 检查已有映射是否可续接；不可续接（或 req.resetBeforeRun）则按 updated CAS 抢占租约并退役最新快照
        let reusable: ChatSessionRow | undefined;
        if (existing) {
          const checkNow = this.deps.now();
          if (existing.inflight === 0 && matchesReusableConfig(existing, checkNow)) {
            const claimedOk = this.tryClaimExistingRow(existing.key, checkNow, {
              expectedUpdated: existing.updated,
              requireIdle: true,
            });
            if (!claimedOk) {
              // 可能刚被他进程抢占、更新或标 pending_reset=1；若已标 pending_reset 且空闲则清理后按默认角色无状态执行
              const latest = this.get(existing.key);
              if (latest && latest.pending_reset === 1 && !this.isHeldByOtherProcess(latest, checkNow)) {
                if (this.tryClaimExistingRow(latest.key, checkNow, { expectedUpdated: latest.updated })) {
                  const c2 = this.get(latest.key);
                  if (c2 && c2.holder_pid === this.deps.pid) await this.retireRow(c2);
                }
                const freshRole: ChatRole = req.explicitRole ?? "brain";
                return await runStateless(undefined, {
                  role: freshRole,
                  harness: resolveRoleHarness(this.cfg, freshRole, req.harnessOverride),
                });
              }
              log("warn", "对话会话刚被其他进程修改或抢占，本次降级无状态一次性执行", { key: req.key });
              return await runStateless();
            }
            // 抢占后重读最新行并复核全部续接条件（防同毫秒 updated 变更）
            const claimed = this.get(existing.key);
            if (!claimed || claimed.holder_pid !== this.deps.pid) {
              log("warn", "对话会话抢占后状态变化，本次降级无状态一次性执行", { key: req.key });
              return await runStateless();
            }
            if (!matchesReusableConfig(claimed, this.deps.now())) {
              const retired = await this.retireRow(claimed);
              if (!retired.removed || claimed.pending_reset === 1) {
                const freshRole: ChatRole = req.explicitRole ?? "brain";
                return await runStateless(undefined, {
                  role: freshRole,
                  harness: resolveRoleHarness(this.cfg, freshRole, req.harnessOverride),
                });
              }
            } else {
              reusable = claimed;
            }
          } else {
            if (!this.tryClaimExistingRow(existing.key, checkNow, { expectedUpdated: existing.updated })) {
              if (req.resetBeforeRun) this.markPendingResetInDb(existing.key);
              log("warn", "旧对话会话正由其他进程持有或刚被更新，本次降级无状态一次性执行", { key: req.key });
              return await runStateless();
            }
            const claimed = this.get(existing.key);
            if (claimed && claimed.holder_pid === this.deps.pid) {
              const retired = await this.retireRow(claimed);
              if (!retired.removed) {
                log("warn", "旧 acpx 对话会话未能确认关闭，本次降级无状态一次性执行", { key: req.key, harness: claimed.harness });
                return await runStateless();
              }
            }
          }
        }

        // 若续接快失败触发冷启自愈，需把本轮期间收到的 pending_reset / pendingResets 透传到冷启行，兑现延迟重置承诺
        let preservePendingReset = false;

        // 1) 续接已有会话（此时已持有跨进程租约）
        if (reusable) {
          let built: { task: string; latestMs?: number; latestIds?: string[] };
          try {
            built = await req.buildTask({
              isResume: true,
              lastSeenMs: reusable.last_seen_ms,
              lastSeenIds: parseSeenIds(reusable.last_seen_ids),
              role,
            });
          } catch (err) {
            const cur = this.get(reusable.key);
            const wantReset = this.pendingResets.delete(reusable.key) || (cur?.pending_reset ?? 0) === 1;
            if (wantReset && cur && cur.holder_pid === this.deps.pid) {
              await this.retireRow(cur).catch(() => this.releaseLeaseIdle(reusable.key));
            } else {
              this.releaseLeaseIdle(reusable.key);
            }
            throw err;
          }
          const resumeStart = this.deps.now();
          let acpxName: string | undefined;
          if (backend === "acpx") {
            const parsed = parseAcpxSessionRef(JSON.parse(reusable.acpx_ref))!;
            acpxName = parsed.name;
          }
          const stopResumeHb = this.startLeaseHeartbeat(reusable.key);
          let r: AgentJobResult;
          try {
            r = await this.deps.runJob({
              name: effectiveJobName,
              task: built.task,
              harness,
              workId: req.workId,
              signal: req.signal,
              sync: isPersonalWeb ? undefined : this.app.sync,
              access: req.access,
              trustedOwner: true,
              queryText: req.queryText,
              conv: req.conv,
              convName: req.convName,
              replyMode: effectiveReplyMode,
              kbContext: req.kbContext,
              session: {
                isResume: true,
                ...(acpxName ? { acpxSession: acpxName } : { resumeSessionId: reusable.session_id, keepSession: true }),
                role,
                lastOverviewHash: reusable.overview_hash,
                lastProjectHash: reusable.project_hash,
                cwd,
              },
            });
          } catch (err) {
            stopResumeHb();
            if (backend === "acpx") {
              this.pendingResets.delete(reusable.key);
              this.markInflight(reusable.key, 1);
            } else {
              const cur = this.get(reusable.key);
              const wantReset = this.pendingResets.delete(reusable.key) || (cur?.pending_reset ?? 0) === 1;
              if (wantReset && cur && cur.holder_pid === this.deps.pid) {
                await this.retireRow(cur).catch(() => this.releaseLeaseIdle(reusable.key));
              } else {
                this.releaseLeaseIdle(reusable.key);
              }
            }
            throw err;
          }
          stopResumeHb();

          const resumeElapsed = this.deps.now() - resumeStart;
          if (req.signal?.aborted || r.aborted) {
            const cur = this.get(reusable.key);
            const wantReset = this.pendingResets.delete(reusable.key) || (cur?.pending_reset ?? 0) === 1;
            if (backend === "acpx") {
              if (r.sessionClosed) this.deleteRowOwned(reusable.key);
              else this.markInflight(reusable.key, 1);
            } else {
              if (r.sessionId && r.sessionId !== reusable.session_id) {
                await this.deps.deleteDoubao(this.cfg, harness, r.sessionId, { timeoutMs: 5_000 });
              }
              if (wantReset && cur && cur.holder_pid === this.deps.pid) await this.retireRow(cur);
              else this.releaseLeaseIdle(reusable.key);
            }
            throw new Error("aborted");
          }
          if (r.ok && !r.empty) {
            const updatedAt = this.deps.now();
            let finalSessionId = reusable.session_id;
            let forked = false;
            if (backend === "doubao-cli") {
              const sid = r.sessionId || reusable.session_id;
              forked = Boolean(sid && sid !== reusable.session_id);
              finalSessionId = sid;
            }
            const nextTurns = reusable.turns + 1;
            const cursor = mergeSeenCursor(reusable.last_seen_ms, reusable.last_seen_ids, built.latestMs, built.latestIds);
            const saved = await this.saveTurnAndRelease(
              {
                ...reusable,
                session_id: finalSessionId,
                inflight: 0,
                turns: nextTurns,
                overview_hash: r.overviewHash ?? reusable.overview_hash,
                project_hash: r.projectHash ?? reusable.project_hash,
                last_seen_ms: cursor.ms,
                last_seen_ids: cursor.idsJson,
                holder_pid: this.deps.pid,
                lease_until: updatedAt + this.deps.leaseMs,
                pending_reset: 0,
                updated: updatedAt,
              },
              { ...(forked ? { newDoubaoSessionId: finalSessionId } : {}) },
            );
            if (backend === "doubao-cli" && forked) {
              if (!saved.retiredByReset && !saved.lostLease) {
                await this.deps.renameDoubao(this.cfg, harness, finalSessionId, doubaoSessionTitle(req.entry, role, req.convName));
              }
              if (!saved.lostLease && sCfg.delete_rotated && reusable.session_id) {
                await this.deps.deleteDoubao(this.cfg, reusable.harness, reusable.session_id);
              }
              if (!saved.retiredByReset && !saved.lostLease) {
                await this.drainLateReset(req.key);
              }
            }
            return { result: r, role, harness, turns: nextTurns, resumed: true, elapsedMs: updatedAt - startedAt };
          }

          // 续接失败：仅在未超时、无输出且快速失败时冷启自愈一次（acpx 需确认已关闭）
          const canColdHeal =
            !r.timedOut &&
            !r.aborted &&
            r.empty &&
            resumeElapsed < FAST_FALLBACK_MAX_MS &&
            (backend !== "acpx" || r.sessionClosed === true);
          const curAfterFail = this.get(reusable.key);
          if (canColdHeal) {
            preservePendingReset =
              this.pendingResets.has(reusable.key) ||
              (curAfterFail?.holder_pid === this.deps.pid && curAfterFail.pending_reset === 1);
          }
          if (backend === "acpx") {
            if (r.sessionClosed) {
              this.deleteRowOwned(reusable.key);
              if (!canColdHeal) this.pendingResets.delete(reusable.key);
            } else {
              this.pendingResets.delete(reusable.key);
              this.markInflight(reusable.key, 1);
            }
          } else {
            if (r.sessionId && r.sessionId !== reusable.session_id) {
              await this.deps.deleteDoubao(this.cfg, harness, r.sessionId);
            }
            if (canColdHeal) {
              const removed = this.deleteRowOwned(reusable.key);
              if (removed && sCfg.delete_rotated && reusable.session_id) {
                await this.deps.deleteDoubao(this.cfg, reusable.harness, reusable.session_id);
              }
            } else {
              const wantReset = this.pendingResets.delete(reusable.key) || (curAfterFail?.pending_reset ?? 0) === 1;
              if (wantReset && curAfterFail && curAfterFail.holder_pid === this.deps.pid) await this.retireRow(curAfterFail);
              else this.releaseLeaseIdle(reusable.key);
            }
          }
          if (!canColdHeal) {
            return { result: r, role, harness, turns: reusable.turns, resumed: true, elapsedMs: this.deps.now() - startedAt };
          }
          log("warn", "对话会话续接快速失败，自动冷启动重建一次", {
            key: req.key,
            backend,
            harness,
            err: truncate(r.stderrSummary || r.text, 200),
          });
        }

        // 2) 冷启动新建会话（acpx 与 doubao-cli 均先登记 inflight + holder_pid 租约防跨进程竞态）
        const built = await req.buildTask({ isResume: false, lastSeenMs: 0, lastSeenIds: [], role });
        let acpxName: string | undefined;
        let acpxRefJson = "";
        const coldCreated = this.deps.now();
        if (backend === "acpx") {
          await this.evictAcpxIfNeeded(req.key);
          acpxName = newAcpxChatSessionName(req.key);
          const ref = acpxSessionRef(this.cfg, harness, cwd, acpxName, { exposePaConfig });
          acpxRefJson = JSON.stringify(ref);
        }
        const inserted = this.tryInsertInflightRow({
          key: req.key,
          entry: req.entry,
          chat_id: req.chatId,
          thread_root: req.threadRoot,
          role,
          backend,
          harness,
          session_id: "",
          acpx_ref: acpxRefJson,
          inflight: 1,
          turns: 0,
          overview_hash: "",
          project_hash: "",
          last_seen_ms: 0,
          last_seen_ids: "",
          holder_pid: this.deps.pid,
          lease_until: coldCreated + this.deps.leaseMs,
          pending_reset: preservePendingReset ? 1 : 0,
          created: coldCreated,
          updated: coldCreated,
        });
        if (!inserted) {
          log("warn", "冷启动登记对话会话遇到并发竞争，本次降级无状态一次性执行", { key: req.key });
          return await runStateless(built.task);
        }

        const stopColdHb = this.startLeaseHeartbeat(req.key);
        let cold: AgentJobResult;
        try {
          cold = await this.deps.runJob({
            name: effectiveJobName,
            task: built.task,
            harness,
            workId: req.workId,
            signal: req.signal,
            sync: isPersonalWeb ? undefined : this.app.sync,
            access: req.access,
            trustedOwner: true,
            queryText: req.queryText,
            conv: req.conv,
            convName: req.convName,
            replyMode: effectiveReplyMode,
            kbContext: req.kbContext,
            session: {
              isResume: false,
              ...(acpxName ? { acpxSession: acpxName } : { keepSession: true }),
              rolePrompt,
              role,
              cwd,
            },
          });
        } catch (err) {
          stopColdHb();
          if (backend === "acpx") this.markInflight(req.key, 1);
          else this.deleteRowOwned(req.key);
          throw err;
        }
        stopColdHb();

        if (req.signal?.aborted || cold.aborted) {
          if (backend === "acpx") {
            if (cold.sessionClosed) this.deleteRowOwned(req.key);
            else this.markInflight(req.key, 1);
          } else {
            this.deleteRowOwned(req.key);
            if (cold.sessionId) {
              await this.deps.deleteDoubao(this.cfg, harness, cold.sessionId, { timeoutMs: 5_000 });
            }
          }
          throw new Error("aborted");
        }
        if (!cold.ok || cold.empty) {
          if (backend === "acpx") {
            if (cold.sessionClosed) this.deleteRowOwned(req.key);
            else this.markInflight(req.key, 1);
          } else {
            this.deleteRowOwned(req.key);
            if (cold.sessionId) {
              await this.deps.deleteDoubao(this.cfg, harness, cold.sessionId);
            }
          }
          return { result: cold, role, harness, turns: 0, resumed: false, elapsedMs: this.deps.now() - startedAt };
        }

        const updatedAt = this.deps.now();
        const cursor = mergeSeenCursor(0, "", built.latestMs, built.latestIds);
        if (backend === "doubao-cli") {
          if (cold.sessionId) {
            const saved = await this.saveTurnAndRelease(
              {
                key: req.key,
                entry: req.entry,
                chat_id: req.chatId,
                thread_root: req.threadRoot,
                role,
                backend,
                harness,
                session_id: cold.sessionId,
                acpx_ref: "",
                inflight: 0,
                turns: 1,
                overview_hash: cold.overviewHash ?? "",
                project_hash: cold.projectHash ?? "",
                last_seen_ms: cursor.ms,
                last_seen_ids: cursor.idsJson,
                holder_pid: this.deps.pid,
                lease_until: updatedAt + this.deps.leaseMs,
                pending_reset: preservePendingReset ? 1 : 0,
                created: coldCreated,
                updated: updatedAt,
              },
              { newDoubaoSessionId: cold.sessionId },
            );
            if (!saved.retiredByReset && !saved.lostLease) {
              await this.deps.renameDoubao(this.cfg, harness, cold.sessionId, doubaoSessionTitle(req.entry, role, req.convName));
              await this.drainLateReset(req.key);
            }
          } else {
            this.deleteRowOwned(req.key);
          }
        } else {
          await this.saveTurnAndRelease({
            key: req.key,
            entry: req.entry,
            chat_id: req.chatId,
            thread_root: req.threadRoot,
            role,
            backend,
            harness,
            session_id: "",
            acpx_ref: acpxRefJson,
            inflight: 0,
            turns: 1,
            overview_hash: cold.overviewHash ?? "",
            project_hash: cold.projectHash ?? "",
            last_seen_ms: cursor.ms,
            last_seen_ids: cursor.idsJson,
            holder_pid: this.deps.pid,
            lease_until: updatedAt + this.deps.leaseMs,
            pending_reset: preservePendingReset ? 1 : 0,
            created: coldCreated,
            updated: updatedAt,
          });
        }
        return { result: cold, role, harness, turns: 1, resumed: false, elapsedMs: updatedAt - startedAt };
      } finally {
        // 统一兜底清理本轮可能残留的同进程 pendingResets（如 buildTask/evict/deleteDoubao 抛错或中止窗口），绝不误毁下一轮新会话
        this.pendingResets.delete(req.key);
      }
    });
  }
}

/** 注册对话重置命令（无论 delivery.enabled 是否开启均可用，保证 pa ask --new 与 sessions reset 正常）。 */
export function registerChatSessionCommands(app: App, sessions: ChatSessionManager): void {
  app.commands.register({
    name: "chat.reset_session",
    title: "重置对话会话",
    schema: z
      .object({
        key: z
          .string()
          .trim()
          .regex(/^(bot|pw|cli):.+/, "会话键必须以 bot: / pw: / cli: 开头")
          .max(200)
          .optional(),
        all: z.boolean().optional(),
      })
      .refine((v) => Boolean(v.key) || v.all === true, { message: "请指定会话键 key 或设置 all: true" }),
    target: (a) => a.key ?? "all",
    run: async (a) => {
      const r = await sessions.reset(a.all ? undefined : a.key);
      if (!r.count) {
        return {
          ok: true,
          message: a.key ? `当前没有活跃对话会话：${a.key}` : "当前没有活跃对话会话",
          target: a.key ?? "all",
        };
      }
      if (r.deferred > 0 && r.count === r.deferred) {
        return {
          ok: true,
          message:
            r.deferred === 1
              ? "会话正在执行中，已标记重置：本轮结束后将自动清空上下文"
              : `已标记 ${r.deferred} 个执行中的对话会话在本轮结束后自动重置`,
          target: a.key ?? "all",
        };
      }
      if (r.deferred > 0) {
        return {
          ok: true,
          message: `已重置 ${r.count - r.deferred} 个对话会话（已回收 ${r.retired} 个底层会话），另有 ${r.deferred} 个执行中已标记本轮结束后重置`,
          target: a.key ?? "all",
        };
      }
      return {
        ok: true,
        message: `已重置 ${r.count} 个对话会话（已回收 ${r.retired} 个底层会话）`,
        target: a.key ?? "all",
      };
    },
  });
}

const CHAT_SESSIONS_BY_APP = new WeakMap<App, ChatSessionManager>();

export function setDeliveryChatSessions(app: App, sessions: ChatSessionManager): void {
  CHAT_SESSIONS_BY_APP.set(app, sessions);
}

export function getDeliveryChatSessions(app: App): ChatSessionManager | undefined {
  return CHAT_SESSIONS_BY_APP.get(app);
}
