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

/** 推导统一会话键（群聊个人 Web 主窗口直接以触发消息为根键，免除主窗口 → 话题播种）。 */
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
  if (input.conversationKind === "dm") {
    if (threadId) {
      if (rootId) return { key: `pw:${cid}:t:${rootId}`, chatId: cid, threadRoot: rootId };
      return { key: `pw:${cid}`, chatId: cid, threadRoot: "", warned: true };
    }
    return { key: `pw:${cid}`, chatId: cid, threadRoot: "" };
  }
  // 个人 Web 群聊：回复天然开启以触发消息为根的话题，首轮即用话题根键，追问天然命中同一 session
  const root = rootId || messageId;
  if (root) return { key: `pw:${cid}:t:${root}`, chatId: cid, threadRoot: root };
  return { key: `pw:${cid}`, chatId: cid, threadRoot: "" };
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
  jobName: string;
  workId?: string;
  signal?: AbortSignal;
  access: AccessContext;
  replyMode?: AgentReplyMode;
  conv?: string;
  convName?: string;
  kbContext?: string;
  queryText: string;
  /** 根据是否续接与上次游标构造本轮任务提示词与最新外部消息时间戳 */
  buildTask: (ctx: { isResume: boolean; lastSeenMs: number; role: ChatRole }) => Promise<{ task: string; latestMs?: number }> | { task: string; latestMs?: number };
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
}

export class ChatSessionManager {
  readonly app: App;
  readonly mutex = new KeyedMutex();
  private readonly deps: Required<ChatSessionDeps>;
  private lastSweepAt = 0;

  constructor(app: App, deps: ChatSessionDeps = {}) {
    this.app = app;
    this.deps = {
      runJob: deps.runJob ?? ((opts) => runAgentJob(app.cfg, app.store, app.ledger, opts)),
      retireAcpx: deps.retireAcpx ?? retireAcpxSession,
      deleteDoubao: deps.deleteDoubao ?? deleteDoubaoSession,
      renameDoubao: deps.renameDoubao ?? renameDoubaoSession,
      now: deps.now ?? Date.now,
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
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chat_session_chat ON chat_session(entry, chat_id);
      CREATE INDEX IF NOT EXISTS idx_chat_session_lru  ON chat_session(backend, updated);
    `);
  }

  get(key: string): ChatSessionRow | undefined {
    const row = this.db.prepare("SELECT * FROM chat_session WHERE key = ?").get(key) as ChatSessionRow | undefined;
    return row ? { ...row } : undefined;
  }

  list(): ChatSessionRow[] {
    return (this.db.prepare("SELECT * FROM chat_session ORDER BY updated DESC").all() as unknown as ChatSessionRow[]).map((r) => ({ ...r }));
  }

  private upsertRow(row: ChatSessionRow): void {
    this.db
      .prepare(
        `INSERT INTO chat_session (
          key, entry, chat_id, thread_root, role, backend, harness, session_id, acpx_ref,
          inflight, turns, overview_hash, project_hash, last_seen_ms, created, updated
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          entry = excluded.entry,
          chat_id = excluded.chat_id,
          thread_root = excluded.thread_root,
          role = excluded.role,
          backend = excluded.backend,
          harness = excluded.harness,
          session_id = excluded.session_id,
          acpx_ref = excluded.acpx_ref,
          inflight = excluded.inflight,
          turns = excluded.turns,
          overview_hash = excluded.overview_hash,
          project_hash = excluded.project_hash,
          last_seen_ms = excluded.last_seen_ms,
          created = excluded.created,
          updated = excluded.updated`,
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
        row.created,
        row.updated,
      );
  }

  private deleteRow(key: string): void {
    this.db.prepare("DELETE FROM chat_session WHERE key = ?").run(key);
  }

  private markInflight(key: string, inflight: number): void {
    this.db.prepare("UPDATE chat_session SET inflight = ?, updated = ? WHERE key = ?").run(inflight, this.deps.now(), key);
  }

  /** 退役单条映射对应的底层会话；acpx 关不掉时保留行并标 inflight=1（fail-closed）。 */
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
        this.deleteRow(row.key);
        return { retired: true, removed: true };
      }
      const res = await this.deps.retireAcpx(this.cfg, ref);
      if (res.closed) {
        this.deleteRow(row.key);
        return { retired: true, removed: true };
      }
      this.markInflight(row.key, 1);
      return { retired: false, removed: false };
    }
    this.deleteRow(row.key);
    if (row.backend === "doubao-cli" && deleteCloud && row.session_id) {
      await this.deps.deleteDoubao(this.cfg, row.harness, row.session_id);
    }
    return { retired: true, removed: true };
  }

  /** 重置指定会话或全部会话并回收底层进程 / 云端会话（按 key 串行等待在途轮次完成，防止写回复活）。 */
  async reset(key?: string): Promise<{ count: number; retired: number }> {
    const keys = key ? [key] : [...new Set(this.list().map((r) => r.key))];
    let count = 0;
    let retired = 0;
    for (const k of keys) {
      await this.mutex.run(k, undefined, async () => {
        const cur = this.get(k);
        if (!cur) return;
        count++;
        const r = await this.retireRow(cur);
        if (r.retired) retired++;
      });
    }
    return { count, retired };
  }

  /** 按入口 + 会话 ID 回收所有关联会话（排除 / 静音 / 撤回清理；持键级锁等待在途轮次结束后退役）。 */
  async retireByChat(entry: ChatEntry, chatId: string): Promise<number> {
    const cid = chatId.trim().replace(/^pw_chat:/, "");
    if (!cid) return 0;
    const rows = this.db
      .prepare("SELECT key FROM chat_session WHERE entry = ? AND chat_id = ?")
      .all(entry, cid) as unknown as { key: string }[];
    let count = 0;
    for (const { key } of rows) {
      await this.mutex.run(key, undefined, async () => {
        const cur = this.get(key);
        if (!cur) return;
        const r = await this.retireRow(cur);
        if (r.removed) count++;
      });
    }
    return count;
  }

  /** 按入口回收所有会话（如 pa delivery web-unbind 换号解绑；持键级锁防止竞态）。 */
  async retireByEntry(entry: ChatEntry): Promise<number> {
    const rows = this.db.prepare("SELECT key FROM chat_session WHERE entry = ?").all(entry) as unknown as { key: string }[];
    let count = 0;
    for (const { key } of rows) {
      await this.mutex.run(key, undefined, async () => {
        const cur = this.get(key);
        if (!cur) return;
        const r = await this.retireRow(cur);
        if (r.removed) count++;
      });
    }
    return count;
  }

  /** 优雅停机时并发关闭全部未退役的 acpx 对话会话，防止脱离的 queue owner 残留。 */
  async retireAllAcpx(): Promise<void> {
    const rows = this.db.prepare("SELECT * FROM chat_session WHERE backend = 'acpx'").all() as unknown as ChatSessionRow[];
    if (!rows.length) return;
    await Promise.allSettled(rows.map((row) => this.retireRow(row)));
  }

  /** 清理过期会话与未关闭的 inflight acpx 会话（以非阻塞键级锁保护退役全过程，杜绝 TOCTOU 删掉新建活会话）。 */
  async sweep(now = this.deps.now(), excludeKey?: string): Promise<number> {
    const sCfg = this.cfg.delivery.chat_session;
    const rows = this.list();
    let cleaned = 0;
    for (const row of rows) {
      if (row.key === excludeKey) continue;
      if (row.inflight !== 1 && !isChatSessionExpired(row, sCfg, now)) continue;
      await this.mutex.tryRun(row.key, async () => {
        const cur = this.get(row.key);
        if (!cur) return;
        if (cur.inflight !== 1 && !isChatSessionExpired(cur, sCfg, now)) return;
        const r = await this.retireRow(cur);
        if (r.removed) cleaned++;
      });
    }
    return cleaned;
  }

  /** 保障 acpx 活跃会话数不超过 max_acpx_sessions（以非阻塞键级锁保护淘汰全过程，防跨键死锁与 TOCTOU）。 */
  private async evictAcpxIfNeeded(excludeKey: string): Promise<void> {
    const limit = Math.max(1, this.cfg.delivery.chat_session.max_acpx_sessions);
    const rows = this.db
      .prepare("SELECT * FROM chat_session WHERE backend = 'acpx' AND key != ? ORDER BY updated ASC")
      .all(excludeKey) as unknown as ChatSessionRow[];
    let remaining = rows.length;
    for (const row of rows) {
      if (remaining < limit) break;
      await this.mutex.tryRun(row.key, async () => {
        const cur = this.get(row.key);
        if (!cur || cur.backend !== "acpx") return;
        const r = await this.retireRow(cur);
        if (r.removed) remaining--;
      });
    }
  }

  /** 在统一 chat_session 生命周期下执行一轮对话调用。 */
  async run(req: ChatSessionRunRequest): Promise<ChatSessionRunOutcome> {
    return await this.mutex.run(req.key, req.signal, async () => {
      const startedAt = this.deps.now();
      if (startedAt - this.lastSweepAt >= SWEEP_INTERVAL_MS) {
        this.lastSweepAt = startedAt;
        void this.sweep(startedAt, req.key).catch((e) => log("warn", "周期清理 chat_session 失败（忽略）", { err: errMsg(e) }));
      }
      const sCfg = this.cfg.delivery.chat_session;
      const existing = this.get(req.key);
      const role: ChatRole = req.explicitRole ?? existing?.role ?? "brain";
      const harness = resolveRoleHarness(this.cfg, role, req.harnessOverride);
      const backend = sCfg.enabled ? detectBackend(this.cfg, harness) : undefined;
      const effectiveJobName = role === "debug" ? "debug" : role === "reviewer" ? "review" : req.jobName;
      const cwdDirName = req.entry === "pw" ? `pw-${effectiveJobName}` : effectiveJobName;
      const cwd = path.join(this.cfg.dataDir, "workspace", "jobs", cwdDirName);
      const isPersonalWeb =
        req.entry === "pw" || req.replyMode === "personal_web_chat" || req.replyMode === "personal_web_dm_card";
      const effectiveReplyMode = req.replyMode ?? (req.entry === "pw" ? "personal_web_chat" : undefined);
      const exposePaConfig = !isPersonalWeb;
      const rolePrompt = rolePromptText(role);

      const runStateless = async (): Promise<ChatSessionRunOutcome> => {
        const built = await req.buildTask({ isResume: false, lastSeenMs: 0, role });
        const result = await this.deps.runJob({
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
          session: { isResume: false, rolePrompt, role, cwd },
        });
        return { result, role, harness, turns: 1, resumed: false, elapsedMs: this.deps.now() - startedAt };
      };

      if (!backend) {
        if (existing) await this.retireRow(existing);
        return await runStateless();
      }

      // 校验 acpx 会话身份是否可安全还原，否则降级无状态
      let currentAcpxProbe: AcpxSessionRef | undefined;
      if (backend === "acpx") {
        currentAcpxProbe = parseAcpxSessionRef(acpxSessionRef(this.cfg, harness, cwd, "chat-probe", { exposePaConfig }));
        if (!currentAcpxProbe) {
          log("warn", "对话 harness 的 acpx 会话身份无法安全还原，降级无状态调用", { key: req.key, harness });
          if (existing) await this.retireRow(existing);
          return await runStateless();
        }
      }

      // 检查已有映射是否可续接；不可续接则先退役
      let reusable: ChatSessionRow | undefined;
      if (existing) {
        const sameConfig =
          existing.backend === backend &&
          existing.harness === harness &&
          existing.role === role &&
          existing.inflight === 0 &&
          !isChatSessionExpired(existing, sCfg, this.deps.now());
        let acpxOk = true;
        if (sameConfig && backend === "acpx") {
          try {
            const parsed = existing.acpx_ref ? parseAcpxSessionRef(JSON.parse(existing.acpx_ref)) : undefined;
            acpxOk = Boolean(parsed && currentAcpxProbe && acpxRefMatches(parsed, currentAcpxProbe));
          } catch {
            acpxOk = false;
          }
        }
        const doubaoOk = backend !== "doubao-cli" || Boolean(existing.session_id);
        if (sameConfig && acpxOk && doubaoOk) {
          reusable = existing;
        } else {
          const retired = await this.retireRow(existing);
          if (!retired.removed) {
            log("warn", "旧 acpx 对话会话未能确认关闭，本次降级无状态一次性执行", { key: req.key, harness: existing.harness });
            return await runStateless();
          }
        }
      }

      // 1) 续接已有会话
      if (reusable) {
        const built = await req.buildTask({ isResume: true, lastSeenMs: reusable.last_seen_ms, role });
        const resumeStart = this.deps.now();
        let acpxName: string | undefined;
        if (backend === "acpx") {
          const parsed = parseAcpxSessionRef(JSON.parse(reusable.acpx_ref))!;
          acpxName = parsed.name;
          this.markInflight(reusable.key, 1);
        }
        const r = await this.deps.runJob({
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
        const resumeElapsed = this.deps.now() - resumeStart;
        if (req.signal?.aborted || r.aborted) {
          if (backend === "acpx") {
            if (r.sessionClosed) this.deleteRow(reusable.key);
            else this.markInflight(reusable.key, 1);
          } else if (backend === "doubao-cli" && r.sessionId && r.sessionId !== reusable.session_id) {
            await this.deps.deleteDoubao(this.cfg, harness, r.sessionId, { timeoutMs: 5_000 });
          }
          throw new Error("aborted");
        }
        if (r.ok && !r.empty) {
          const updatedAt = this.deps.now();
          let finalSessionId = reusable.session_id;
          if (backend === "doubao-cli") {
            const sid = r.sessionId || reusable.session_id;
            const forked = Boolean(sid && sid !== reusable.session_id);
            finalSessionId = sid;
            if (forked) {
              await this.deps.renameDoubao(this.cfg, harness, sid, doubaoSessionTitle(req.entry, role, req.convName));
              if (sCfg.delete_rotated && reusable.session_id) {
                await this.deps.deleteDoubao(this.cfg, reusable.harness, reusable.session_id);
              }
            }
          }
          const nextTurns = reusable.turns + 1;
          this.upsertRow({
            ...reusable,
            session_id: finalSessionId,
            inflight: 0,
            turns: nextTurns,
            overview_hash: r.overviewHash ?? reusable.overview_hash,
            project_hash: r.projectHash ?? reusable.project_hash,
            last_seen_ms: Math.max(reusable.last_seen_ms, built.latestMs ?? 0),
            updated: updatedAt,
          });
          return { result: r, role, harness, turns: nextTurns, resumed: true, elapsedMs: updatedAt - startedAt };
        }

        // 续接失败：仅在未超时、无输出且快速失败时冷启自愈一次（acpx 需确认已关闭）
        const canColdHeal =
          !r.timedOut &&
          !r.aborted &&
          r.empty &&
          resumeElapsed < FAST_FALLBACK_MAX_MS &&
          (backend !== "acpx" || r.sessionClosed === true);
        if (backend === "acpx") {
          if (r.sessionClosed) this.deleteRow(reusable.key);
          else this.markInflight(reusable.key, 1);
        } else {
          if (r.sessionId && r.sessionId !== reusable.session_id) {
            await this.deps.deleteDoubao(this.cfg, harness, r.sessionId);
          }
          if (canColdHeal) {
            this.deleteRow(reusable.key);
            if (sCfg.delete_rotated && reusable.session_id) {
              await this.deps.deleteDoubao(this.cfg, reusable.harness, reusable.session_id);
            }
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

      // 2) 冷启动新建会话
      const built = await req.buildTask({ isResume: false, lastSeenMs: 0, role });
      let acpxName: string | undefined;
      let acpxRefJson = "";
      const coldCreated = this.deps.now();
      if (backend === "acpx") {
        await this.evictAcpxIfNeeded(req.key);
        acpxName = newAcpxChatSessionName(req.key);
        const ref = acpxSessionRef(this.cfg, harness, cwd, acpxName, { exposePaConfig });
        acpxRefJson = JSON.stringify(ref);
        this.upsertRow({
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
          created: coldCreated,
          updated: coldCreated,
        });
      }

      const cold = await this.deps.runJob({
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
      if (req.signal?.aborted || cold.aborted) {
        if (backend === "acpx") {
          if (cold.sessionClosed) this.deleteRow(req.key);
          else this.markInflight(req.key, 1);
        } else if (backend === "doubao-cli" && cold.sessionId) {
          await this.deps.deleteDoubao(this.cfg, harness, cold.sessionId, { timeoutMs: 5_000 });
        }
        throw new Error("aborted");
      }
      if (!cold.ok || cold.empty) {
        if (backend === "acpx") {
          if (cold.sessionClosed) this.deleteRow(req.key);
          else this.markInflight(req.key, 1);
        } else if (backend === "doubao-cli" && cold.sessionId) {
          await this.deps.deleteDoubao(this.cfg, harness, cold.sessionId);
        }
        return { result: cold, role, harness, turns: 0, resumed: false, elapsedMs: this.deps.now() - startedAt };
      }

      const updatedAt = this.deps.now();
      if (backend === "doubao-cli") {
        if (cold.sessionId) {
          this.upsertRow({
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
            last_seen_ms: built.latestMs ?? 0,
            created: coldCreated,
            updated: updatedAt,
          });
          await this.deps.renameDoubao(this.cfg, harness, cold.sessionId, doubaoSessionTitle(req.entry, role, req.convName));
        }
      } else {
        this.upsertRow({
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
          last_seen_ms: built.latestMs ?? 0,
          created: coldCreated,
          updated: updatedAt,
        });
      }
      return { result: cold, role, harness, turns: 1, resumed: false, elapsedMs: updatedAt - startedAt };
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
