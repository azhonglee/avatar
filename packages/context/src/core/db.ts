import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ContextEffect, ContextKvPort, ContextLedgerPort, ContextWorkItem } from "./ports.ts";

interface TxState {
  depth: number;
  onCommit: Array<() => void>;
  onRollback: Array<() => void>;
}

const DB_TX_MAP = new WeakMap<DatabaseSync, TxState>();

/**
 * 同一 DatabaseSync 连接上共享的可重入事务包装器（供 ContextDatabase 与 ContextStore 共用），
 * 消除双 txDepth 导致的嵌套 BEGIN IMMEDIATE 失败及 post-commit 事件滞留/回滚误发。
 */
export function runDbTx<T>(db: DatabaseSync, fn: () => T, hooks?: { onCommit?: () => void; onRollback?: () => void }): T {
  const existing = DB_TX_MAP.get(db);
  if (existing && existing.depth > 0) {
    if (hooks?.onCommit) existing.onCommit.push(hooks.onCommit);
    if (hooks?.onRollback) existing.onRollback.push(hooks.onRollback);
    return fn();
  }
  if (db.isTransaction) {
    // 宿主裸事务（如 Avatar Ledger.tx()）：不发起嵌套 BEGIN，也不滞留未托管事件
    try {
      return fn();
    } catch (e) {
      hooks?.onRollback?.();
      throw e;
    }
  }
  db.exec("BEGIN IMMEDIATE");
  const state: TxState = { depth: 1, onCommit: [], onRollback: [] };
  if (hooks?.onCommit) state.onCommit.push(hooks.onCommit);
  if (hooks?.onRollback) state.onRollback.push(hooks.onRollback);
  DB_TX_MAP.set(db, state);
  try {
    const out = fn();
    db.exec("COMMIT");
    state.depth = 0;
    DB_TX_MAP.delete(db);
    for (const cb of state.onCommit) cb();
    return out;
  } catch (e) {
    state.depth = 0;
    DB_TX_MAP.delete(db);
    try {
      db.exec("ROLLBACK");
    } catch {
      // SQLite may already have rolled back automatically
    }
    for (const cb of state.onRollback) cb();
    throw e;
  }
}

export interface ContextAuditRow {
  id: number;
  at: number;
  source: string;
  actor: string;
  command: string;
  target: string;
  args: string;
  ok: number;
  message: string;
}

interface RawRow {
  id: string;
  kind: string;
  ref: string;
  state: string;
  terminal: number;
  outcome: string;
  reason: string;
  attempts: number;
  next_at: number;
  lease_owner: string;
  lease_until: number;
  cancel: number;
  payload: string;
  error: string;
  created: number;
  updated: number;
}

function escapeLikePrefix(prefix: string): string {
  return prefix.replace(/[\\%_]/g, "\\$&") + "%";
}

function hydrate<P>(r: RawRow): ContextWorkItem<P> {
  return {
    id: r.id,
    kind: r.kind,
    ref: r.ref,
    state: r.state,
    terminal: r.terminal === 1,
    outcome: r.outcome,
    reason: r.reason,
    attempts: r.attempts,
    next_at: r.next_at,
    lease_owner: r.lease_owner,
    lease_until: r.lease_until,
    cancel: r.cancel === 1,
    payload: JSON.parse(r.payload) as P,
    error: r.error,
    created: r.created,
    updated: r.updated,
  };
}

/**
 * 工作上下文独立 SQLite 数据库（`<dataDir>/context.db`）：
 * 承载 15 张 `ctx_*` 领域表（由 `ContextStore` 初始化）以及自包含的
 * `ctx_work`、`ctx_effect`、`ctx_kv`、`ctx_audit`，保证 `context.draft_approve` 与 outbox 在单库事务内原子提交。
 */
export class ContextDatabase {
  readonly db: DatabaseSync;
  readonly file: string;
  readonly owner: string;
  private stepSeq = 0;
  private readonly settledListeners = new Set<(ev: { id: string; ref: string; op?: string; state: string; error?: string }) => void>();
  private readonly changedListeners = new Set<(ev: { id: string; kind: string; ref: string; state: string; terminal: boolean }) => void>();
  private readonly pendingSettled: Array<{ id: string; ref: string; op: string; state: string; error: string }> = [];
  private readonly pendingChanged: Array<{ id: string; kind: string; ref: string; state: string; terminal: boolean }> = [];

  constructor(dataDir: string, filename = "context.db", owner = `${os.hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`) {
    const dir = path.resolve(dataDir);
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, filename);
    this.owner = owner;
    this.db = new DatabaseSync(this.file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 10000;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS ctx_kv (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ctx_work (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        ref TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL DEFAULT 'pending',
        terminal INTEGER NOT NULL DEFAULT 0,
        outcome TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT '',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL DEFAULT 0,
        lease_owner TEXT NOT NULL DEFAULT '',
        lease_until INTEGER NOT NULL DEFAULT 0,
        cancel INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL DEFAULT '{}',
        error TEXT NOT NULL DEFAULT '',
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ctx_work_claim ON ctx_work (kind, terminal, next_at, seq);
      CREATE INDEX IF NOT EXISTS ctx_work_ref ON ctx_work (kind, ref, seq);

      CREATE TABLE IF NOT EXISTS ctx_effect (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        ref TEXT NOT NULL DEFAULT '',
        op TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        terminal INTEGER NOT NULL DEFAULT 0,
        outcome TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT '',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL DEFAULT 0,
        lease_owner TEXT NOT NULL DEFAULT '',
        lease_until INTEGER NOT NULL DEFAULT 0,
        cancel INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL DEFAULT '{}',
        error TEXT NOT NULL DEFAULT '',
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ctx_effect_claim ON ctx_effect (terminal, next_at, seq);
      CREATE INDEX IF NOT EXISTS ctx_effect_ref ON ctx_effect (ref, seq);

      CREATE TABLE IF NOT EXISTS ctx_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        source TEXT NOT NULL,
        actor TEXT NOT NULL DEFAULT '',
        command TEXT NOT NULL,
        target TEXT NOT NULL DEFAULT '',
        args TEXT NOT NULL DEFAULT '{}',
        ok INTEGER NOT NULL,
        message TEXT NOT NULL DEFAULT ''
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  onWorkChanged(cb: (ev: { id: string; kind: string; ref: string; state: string; terminal: boolean }) => void): () => void {
    this.changedListeners.add(cb);
    return () => this.changedListeners.delete(cb);
  }

  onEffectSettled(cb: (ev: { id: string; ref: string; op?: string; state: string; error?: string }) => void): () => void {
    this.settledListeners.add(cb);
    return () => this.settledListeners.delete(cb);
  }

  private clearPendingEvents(): void {
    this.pendingChanged.length = 0;
    this.pendingSettled.length = 0;
  }

  private flushPostCommit(): void {
    const ch = this.pendingChanged.splice(0);
    const st = this.pendingSettled.splice(0);
    for (const ev of ch) {
      for (const cb of [...this.changedListeners]) {
        try {
          cb(ev);
        } catch {
          // ignore listener errors
        }
      }
    }
    for (const ev of st) {
      for (const cb of [...this.settledListeners]) {
        try {
          cb(ev);
        } catch {
          // ignore listener errors
        }
      }
    }
  }

  private queueChanged(ev: { id: string; kind: string; ref: string; state: string; terminal: boolean }): void {
    if (DB_TX_MAP.has(this.db)) this.pendingChanged.push(ev);
  }

  private queueSettled(ev: { id: string; ref: string; op: string; state: string; error: string }): void {
    if (DB_TX_MAP.has(this.db)) this.pendingSettled.push(ev);
  }

  tx<T>(fn: () => T): T {
    return runDbTx(this.db, fn, {
      onCommit: () => this.flushPostCommit(),
      onRollback: () => this.clearPendingEvents(),
    });
  }

  get(k: string): string | undefined {
    const r = this.db.prepare("SELECT v FROM ctx_kv WHERE k = ?").get(k) as { v: string } | undefined;
    return r?.v;
  }

  set(k: string, v: string): void {
    this.db.prepare("INSERT OR REPLACE INTO ctx_kv (k, v) VALUES (?, ?)").run(k, v);
  }

  delete(k: string): void {
    this.db.prepare("DELETE FROM ctx_kv WHERE k = ?").run(k);
  }

  deletePrefix(prefix: string): number {
    return Number(this.db.prepare("DELETE FROM ctx_kv WHERE k LIKE ? ESCAPE '\\'").run(escapeLikePrefix(prefix)).changes);
  }

  listPrefix(prefix: string): Array<{ key: string; value: string }> {
    const rows = this.db
      .prepare("SELECT k, v FROM ctx_kv WHERE k LIKE ? ESCAPE '\\' ORDER BY k ASC")
      .all(escapeLikePrefix(prefix)) as Array<{ k: string; v: string }>;
    return rows.map((r) => ({ key: r.k, value: r.v }));
  }

  findKeyByValue(prefix: string, value: string): string | undefined {
    const r = this.db
      .prepare("SELECT k FROM ctx_kv WHERE k LIKE ? ESCAPE '\\' AND v = ? LIMIT 1")
      .get(escapeLikePrefix(prefix), value) as { k: string } | undefined;
    return r?.k;
  }

  async once(key: string, create: () => Promise<string>): Promise<string> {
    const k = `op.${key}`;
    const prev = this.get(k);
    if (prev) return prev;
    const val = await create();
    this.set(k, val);
    return val;
  }

  recordAudit(rec: { source: string; actor?: string; command: string; target?: string; args?: unknown; ok: boolean; message: string }): void {
    this.db
      .prepare("INSERT INTO ctx_audit (at, source, actor, command, target, args, ok, message) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(Date.now(), rec.source, rec.actor ?? "", rec.command, rec.target ?? "", JSON.stringify(rec.args ?? {}), rec.ok ? 1 : 0, rec.message);
  }

  auditLog(limit = 100, target?: string): ContextAuditRow[] {
    if (target) {
      return this.db.prepare("SELECT * FROM ctx_audit WHERE target = ? ORDER BY id DESC LIMIT ?").all(target, limit) as unknown as ContextAuditRow[];
    }
    return this.db.prepare("SELECT * FROM ctx_audit ORDER BY id DESC LIMIT ?").all(limit) as unknown as ContextAuditRow[];
  }

  private insertEffectsInTx(ref: string, effects: ContextEffect[], dedupe?: string): number {
    if (!effects.length) return 0;
    const now = Date.now();
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO ctx_effect
         (id, ref, op, state, terminal, outcome, reason, attempts, next_at, lease_owner, lease_until, cancel, payload, error, created, updated)
       VALUES (?, ?, ?, 'pending', 0, '', '', 0, 0, '', 0, 0, ?, '', ?, ?)`,
    );
    let added = 0;
    for (let i = 0; i < effects.length; i++) {
      const fx = effects[i]!;
      const id = dedupe ? `fx:${dedupe}${i ? `:${i}` : ""}` : `fx:${randomUUID()}`;
      const r = stmt.run(id, ref, fx.op, JSON.stringify(fx), now, now);
      if (Number(r.changes) > 0) added++;
    }
    return added;
  }

  getWork<P = Record<string, unknown>>(id: string): ContextWorkItem<P> | undefined {
    const w = this.db.prepare("SELECT * FROM ctx_work WHERE id = ?").get(id) as RawRow | undefined;
    if (w) return hydrate<P>(w);
    const fx = this.db.prepare("SELECT *, 'effect' AS kind FROM ctx_effect WHERE id = ?").get(id) as RawRow | undefined;
    return fx ? hydrate<P>(fx) : undefined;
  }

  effectsOf(ref: string): ContextWorkItem<ContextEffect>[] {
    const rows = this.db.prepare("SELECT *, 'effect' AS kind FROM ctx_effect WHERE ref = ? ORDER BY seq ASC").all(ref) as unknown as RawRow[];
    return rows.map((r) => hydrate<ContextEffect>(r));
  }

  pendingEffects(limit = 100, now = Date.now(), excludedOps: string[] = []): ContextWorkItem<ContextEffect>[] {
    const excludeClause = excludedOps.length ? `AND e.op NOT IN (${excludedOps.map(() => "?").join(",")})` : "";
    const rows = this.db
      .prepare(
        `SELECT e.*, 'effect' AS kind FROM ctx_effect e
         WHERE e.terminal = 0 AND e.next_at <= ? ${excludeClause}
           AND (e.lease_owner = '' OR e.lease_until < ?)
           AND NOT EXISTS (
             SELECT 1 FROM ctx_effect prev
             WHERE prev.ref = e.ref AND prev.terminal = 0 AND prev.seq < e.seq
           )
         ORDER BY e.seq ASC LIMIT ?`,
      )
      .all(now, ...excludedOps, now, limit) as unknown as RawRow[];
    return rows.map((r) => hydrate<ContextEffect>(r));
  }

  /** 原子领取下一条到期且无有效租约的 ctx_work（递增 attempts 并写入 lease_owner / lease_until）。 */
  claimNextWork<P = Record<string, unknown>>(kinds: string[], leaseMs = 60_000, now = Date.now()): ContextWorkItem<P> | undefined {
    if (!kinds.length) return undefined;
    return this.tx(() => {
      const placeholders = kinds.map(() => "?").join(",");
      const row = this.db
        .prepare(
          `SELECT * FROM ctx_work
           WHERE terminal = 0 AND next_at <= ? AND kind IN (${placeholders})
             AND (lease_owner = '' OR lease_until < ?)
           ORDER BY seq ASC LIMIT 1`,
        )
        .get(now, ...kinds, now) as RawRow | undefined;
      if (!row) return undefined;
      const leaseUntil = now + leaseMs;
      const r = this.db
        .prepare(
          `UPDATE ctx_work
           SET attempts = attempts + 1, lease_owner = ?, lease_until = ?, updated = ?
           WHERE id = ? AND terminal = 0 AND (lease_owner = '' OR lease_until < ?)`,
        )
        .run(this.owner, leaseUntil, now, row.id, now);
      if (Number(r.changes) !== 1) return undefined;
      return hydrate<P>({ ...row, attempts: row.attempts + 1, lease_owner: this.owner, lease_until: leaseUntil, updated: now });
    });
  }

  /**
   * 原子领取下一条到期、无有效租约、非 excludedOps 且满足同 ref 严格 FIFO 的 ctx_effect。
   * excludedOps 用于跳过当前无投递目标的 notify / card.upsert，防止队头饥饿阻塞业务草稿外发。
   */
  claimNextEffect(excludedOps: string[] = [], leaseMs = 60_000, now = Date.now()): ContextWorkItem<ContextEffect> | undefined {
    return this.tx(() => {
      const excludeClause = excludedOps.length ? `AND e.op NOT IN (${excludedOps.map(() => "?").join(",")})` : "";
      const row = this.db
        .prepare(
          `SELECT e.*, 'effect' AS kind FROM ctx_effect e
           WHERE e.terminal = 0 AND e.next_at <= ? ${excludeClause}
             AND (e.lease_owner = '' OR e.lease_until < ?)
             AND NOT EXISTS (
               SELECT 1 FROM ctx_effect prev
               WHERE prev.ref = e.ref AND prev.terminal = 0 AND prev.seq < e.seq
             )
           ORDER BY e.seq ASC LIMIT 1`,
        )
        .get(now, ...excludedOps, now) as RawRow | undefined;
      if (!row) return undefined;
      const leaseUntil = now + leaseMs;
      const r = this.db
        .prepare(
          `UPDATE ctx_effect
           SET lease_owner = ?, lease_until = ?, updated = ?
           WHERE id = ? AND terminal = 0 AND (lease_owner = '' OR lease_until < ?)`,
        )
        .run(this.owner, leaseUntil, now, row.id, now);
      if (Number(r.changes) !== 1) return undefined;
      return hydrate<ContextEffect>({ ...row, lease_owner: this.owner, lease_until: leaseUntil, updated: now });
    });
  }

  renewLease(table: "ctx_work" | "ctx_effect", id: string, leaseMs = 60_000, now = Date.now()): boolean {
    const r = this.db
      .prepare(`UPDATE ${table} SET lease_until = ? WHERE id = ? AND lease_owner = ? AND terminal = 0`)
      .run(now + leaseMs, id, this.owner);
    return Number(r.changes) === 1;
  }

  releaseWork(id: string, patch: { error?: string; next_at?: number; state?: string } = {}): boolean {
    return this.tx(() => {
      const now = Date.now();
      const cur = this.db.prepare("SELECT * FROM ctx_work WHERE id = ?").get(id) as RawRow | undefined;
      if (!cur || cur.terminal === 1 || cur.lease_owner !== this.owner) return false;
      const r = this.db
        .prepare(
          `UPDATE ctx_work
           SET state = ?, error = ?, next_at = ?, lease_owner = '', lease_until = 0, updated = ?
           WHERE id = ? AND terminal = 0 AND lease_owner = ?`,
        )
        .run(patch.state ?? cur.state, patch.error ?? cur.error, patch.next_at ?? cur.next_at, now, id, this.owner);
      return Number(r.changes) === 1;
    });
  }

  maxUpdated(): number {
    const r = this.db
      .prepare(
        `SELECT MAX(ts) AS m FROM (
           SELECT COALESCE(MAX(updated), 0) AS ts FROM ctx_work
           UNION ALL
           SELECT COALESCE(MAX(updated), 0) AS ts FROM ctx_effect
           UNION ALL
           SELECT COALESCE(MAX(at), 0) AS ts FROM ctx_audit
         )`,
      )
      .get() as { m?: number } | undefined;
    return Number(r?.m ?? 0) || 0;
  }

  recentEffects(since: number): ContextWorkItem<ContextEffect>[] {
    const rows = this.db
      .prepare("SELECT *, 'effect' AS kind FROM ctx_effect WHERE (terminal = 0 OR updated >= ?) ORDER BY updated ASC")
      .all(since) as unknown as RawRow[];
    return rows.map((r) => hydrate<ContextEffect>(r));
  }

  revive(id: string): boolean {
    return this.tx(() => {
      const now = Date.now();
      const fx = this.db.prepare("SELECT *, 'effect' AS kind FROM ctx_effect WHERE id = ?").get(id) as RawRow | undefined;
      if (fx) {
        const r = this.db
          .prepare(
            `UPDATE ctx_effect
             SET state = 'pending', terminal = 0, outcome = '', reason = '', attempts = 0, next_at = 0,
                 lease_owner = '', lease_until = 0, cancel = 0, error = '', updated = ?
             WHERE id = ? AND terminal = 1 AND state IN ('dead', 'errored')`,
          )
          .run(now, id);
        if (Number(r.changes) === 1) {
          this.queueChanged({ id, kind: "effect", ref: fx.ref, state: "pending", terminal: false });
          return true;
        }
        return false;
      }
      const w = this.db.prepare("SELECT * FROM ctx_work WHERE id = ?").get(id) as RawRow | undefined;
      if (!w) return false;
      const r = this.db
        .prepare(
          `UPDATE ctx_work
           SET state = 'pending', terminal = 0, outcome = '', reason = '', attempts = 0, next_at = 0,
               lease_owner = '', lease_until = 0, cancel = 0, error = '', updated = ?
           WHERE id = ? AND terminal = 1 AND state IN ('dead', 'errored')`,
        )
        .run(now, id);
      if (Number(r.changes) === 1) {
        this.queueChanged({ id, kind: w.kind, ref: w.ref, state: "pending", terminal: false });
        return true;
      }
      return false;
    });
  }

  acknowledge(id: string): boolean {
    return this.tx(() => {
      const now = Date.now();
      const fx = this.db.prepare("SELECT *, 'effect' AS kind FROM ctx_effect WHERE id = ?").get(id) as RawRow | undefined;
      if (fx) {
        const r = this.db
          .prepare(
            `UPDATE ctx_effect SET outcome = 'acknowledged', updated = ?
             WHERE id = ? AND terminal = 1 AND state IN ('dead', 'errored')`,
          )
          .run(now, id);
        if (Number(r.changes) === 1) {
          this.queueChanged({ id, kind: "effect", ref: fx.ref, state: fx.state, terminal: true });
          return true;
        }
        return false;
      }
      const w = this.db.prepare("SELECT * FROM ctx_work WHERE id = ?").get(id) as RawRow | undefined;
      if (!w) return false;
      const r = this.db
        .prepare(
          `UPDATE ctx_work SET outcome = 'acknowledged', updated = ?
           WHERE id = ? AND terminal = 1 AND state IN ('dead', 'errored')`,
        )
        .run(now, id);
      if (Number(r.changes) === 1) {
        this.queueChanged({ id, kind: w.kind, ref: w.ref, state: w.state, terminal: true });
        return true;
      }
      return false;
    });
  }

  settleEffect(
    id: string,
    patch: { state: string; terminal?: boolean; outcome?: string; reason?: string; error?: string; next_at?: number; bumpAttempts?: boolean },
    expectedOwner = this.owner,
    requireLease = false,
  ): boolean {
    const now = Date.now();
    return this.tx(() => {
      const cur = this.db.prepare("SELECT *, 'effect' AS kind FROM ctx_effect WHERE id = ?").get(id) as RawRow | undefined;
      if (!cur || cur.terminal === 1) return false;
      if (requireLease ? cur.lease_owner !== expectedOwner : cur.lease_owner !== "" && cur.lease_owner !== expectedOwner) return false;
      const terminal = patch.terminal ? 1 : 0;
      const attempts = patch.bumpAttempts ? cur.attempts + 1 : cur.attempts;
      const leaseGuard = requireLease ? "lease_owner = ?" : "(lease_owner = '' OR lease_owner = ?)";
      const r = this.db
        .prepare(
          `UPDATE ctx_effect
           SET state = ?, terminal = ?, outcome = ?, reason = ?, error = ?, next_at = ?, attempts = ?, lease_owner = '', lease_until = 0, updated = ?
           WHERE id = ? AND terminal = 0 AND ${leaseGuard}`,
        )
        .run(
          patch.state,
          terminal,
          patch.outcome ?? cur.outcome,
          patch.reason ?? cur.reason,
          patch.error ?? "",
          patch.next_at ?? 0,
          attempts,
          now,
          id,
          expectedOwner,
        );
      if (Number(r.changes) !== 1) return false;
      if (terminal === 1) {
        const fx = JSON.parse(cur.payload) as { op?: string };
        this.queueSettled({ id, ref: cur.ref, op: String(fx.op ?? ""), state: patch.state, error: patch.error ?? "" });
      }
      return true;
    });
  }

  kvPort(): ContextKvPort {
    return {
      db: this.db,
      get: (k) => this.get(k),
      set: (k, v) => this.set(k, v),
      delete: (k) => this.delete(k),
      once: (k, fn) => this.once(k, fn),
    };
  }

  ledgerPort(): ContextLedgerPort {
    return {
      db: this.db,
      tx: (fn) => this.tx(fn),
      get: (id) => this.getWork(id),
      list: <P = Record<string, unknown>>(f: { kinds?: string[]; states?: string[]; terminal?: boolean; ref?: string; limit?: number } = {}) => {
        const limit = f.limit ?? 100;
        const wantEffect = !f.kinds || f.kinds.includes("effect");
        const wantOther = !f.kinds || f.kinds.some((k) => k !== "effect");
        const out: ContextWorkItem<P>[] = [];
        if (wantOther) {
          const conds: string[] = [];
          const params: Array<string | number> = [];
          if (f.kinds?.length) {
            const ks = f.kinds.filter((k) => k !== "effect");
            conds.push(`kind IN (${ks.map(() => "?").join(",")})`);
            params.push(...ks);
          }
          if (f.states?.length) {
            conds.push(`state IN (${f.states.map(() => "?").join(",")})`);
            params.push(...f.states);
          }
          if (f.terminal !== undefined) {
            conds.push("terminal = ?");
            params.push(f.terminal ? 1 : 0);
          }
          if (f.ref !== undefined) {
            conds.push("ref = ?");
            params.push(f.ref);
          }
          const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
          const rows = this.db.prepare(`SELECT * FROM ctx_work ${where} ORDER BY seq DESC LIMIT ?`).all(...params, limit) as unknown as RawRow[];
          out.push(...rows.map((r) => hydrate<P>(r)));
        }
        if (wantEffect) {
          const conds: string[] = [];
          const params: Array<string | number> = [];
          if (f.states?.length) {
            conds.push(`state IN (${f.states.map(() => "?").join(",")})`);
            params.push(...f.states);
          }
          if (f.terminal !== undefined) {
            conds.push("terminal = ?");
            params.push(f.terminal ? 1 : 0);
          }
          if (f.ref !== undefined) {
            conds.push("ref = ?");
            params.push(f.ref);
          }
          const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
          const rows = this.db
            .prepare(`SELECT *, 'effect' AS kind FROM ctx_effect ${where} ORDER BY seq DESC LIMIT ?`)
            .all(...params, limit) as unknown as RawRow[];
          out.push(...rows.map((r) => hydrate<P>(r)));
        }
        out.sort((a, b) => b.updated - a.updated);
        return out.slice(0, limit);
      },
      active: (kind?: string) => {
        if (kind === "effect") {
          return (this.db.prepare("SELECT *, 'effect' AS kind FROM ctx_effect WHERE terminal = 0 ORDER BY seq ASC").all() as unknown as RawRow[]).map((r) => hydrate(r));
        }
        const rows = kind
          ? (this.db.prepare("SELECT * FROM ctx_work WHERE kind = ? AND terminal = 0 ORDER BY seq ASC").all(kind) as unknown as RawRow[])
          : (this.db.prepare("SELECT * FROM ctx_work WHERE terminal = 0 ORDER BY seq ASC").all() as unknown as RawRow[]);
        return rows.map((r) => hydrate(r));
      },
      enqueue: (w, effects = []) =>
        this.tx(() => {
          const now = Date.now();
          const r = this.db
            .prepare(
              `INSERT OR IGNORE INTO ctx_work
                (id, kind, ref, state, terminal, outcome, reason, attempts, next_at, lease_owner, lease_until, cancel, payload, error, created, updated)
               VALUES (?, ?, ?, ?, 0, '', '', 0, ?, '', 0, 0, ?, '', ?, ?)`,
            )
            .run(w.id, w.kind, w.ref ?? "", w.state ?? "pending", w.next_at ?? 0, JSON.stringify(w.payload ?? {}), now, now);
          const added = Number(r.changes) > 0;
          if (added) {
            if (effects.length) this.insertEffectsInTx(w.id, effects);
            this.queueChanged({ id: w.id, kind: w.kind, ref: w.ref ?? "", state: w.state ?? "pending", terminal: false });
          }
          return added;
        }),
      transition: <P>(
        item: ContextWorkItem<P>,
        patch: Partial<Pick<ContextWorkItem<P>, "state" | "terminal" | "outcome" | "reason" | "payload" | "error" | "next_at">>,
        effects: ContextEffect[] = [],
      ) =>
        this.tx(() => {
          const now = Date.now();
          const isEffect = item.kind === "effect";
          const table = isEffect ? "ctx_effect" : "ctx_work";
          const curRaw = this.db
            .prepare(isEffect ? "SELECT *, 'effect' AS kind FROM ctx_effect WHERE id = ?" : "SELECT * FROM ctx_work WHERE id = ?")
            .get(item.id) as RawRow | undefined;
          if (!curRaw || curRaw.terminal === 1) {
            throw new Error(`工作项不存在或已终结，拒绝状态迁移：${item.id}`);
          }
          const cur = hydrate<P>(curRaw);
          if (item.lease_owner) {
            if (cur.lease_owner !== this.owner) {
              throw new Error(`租约已失（期望 ${this.owner}，实际 ${cur.lease_owner || "无"}），拒绝状态迁移：${item.id}`);
            }
          } else if (cur.lease_owner !== "" && cur.lease_owner !== this.owner) {
            throw new Error(`工作项正由其他持有者 ${cur.lease_owner} 执行，拒绝状态迁移：${item.id}`);
          }
          const nextState = patch.state ?? cur.state;
          const nextTerminal = patch.terminal ?? cur.terminal;
          const nextOutcome = patch.outcome ?? cur.outcome;
          const nextReason = patch.reason ?? cur.reason;
          const nextPayload = patch.payload !== undefined ? patch.payload : cur.payload;
          const nextError = patch.error ?? (patch.state && patch.state !== cur.state ? "" : cur.error);
          const nextAt = patch.next_at ?? cur.next_at;
          const leaseGuard = item.lease_owner ? "lease_owner = ?" : "(lease_owner = '' OR lease_owner = ?)";
          const r = this.db
            .prepare(
              `UPDATE ${table}
               SET state = ?, terminal = ?, outcome = ?, reason = ?, payload = ?, error = ?, next_at = ?,
                   lease_owner = CASE WHEN ? = 1 THEN '' ELSE lease_owner END,
                   lease_until = CASE WHEN ? = 1 THEN 0 ELSE lease_until END,
                   updated = ?
               WHERE id = ? AND terminal = 0 AND ${leaseGuard}`,
            )
            .run(
              nextState,
              nextTerminal ? 1 : 0,
              nextOutcome,
              nextReason,
              JSON.stringify(nextPayload),
              nextError,
              nextAt,
              nextTerminal ? 1 : 0,
              nextTerminal ? 1 : 0,
              now,
              item.id,
              this.owner,
            );
          if (Number(r.changes) !== 1) {
            throw new Error(`租约 fencing 校验失败，拒绝状态迁移：${item.id}`);
          }
          if (effects.length) this.insertEffectsInTx(item.id, effects);
          if (isEffect && nextTerminal) {
            const op = String((nextPayload as { op?: unknown })?.op ?? "");
            this.queueSettled({ id: item.id, ref: cur.ref, op, state: nextState, error: nextError });
          } else if (!isEffect) {
            this.queueChanged({ id: item.id, kind: cur.kind, ref: cur.ref, state: nextState, terminal: nextTerminal });
          }
          return {
            ...cur,
            state: nextState,
            terminal: nextTerminal,
            outcome: nextOutcome,
            reason: nextReason,
            payload: nextPayload,
            error: nextError,
            next_at: nextAt,
            lease_owner: nextTerminal ? "" : cur.lease_owner,
            lease_until: nextTerminal ? 0 : cur.lease_until,
            updated: now,
          };
        }),
      emit: (ref, effects, dedupe) => this.tx(() => this.insertEffectsInTx(ref, effects, dedupe)),
      emitInTx: (ref, effects, dedupe) => this.insertEffectsInTx(ref, effects, dedupe),
      effectsOf: (ref) => this.effectsOf(ref),
      startStep: () => ++this.stepSeq,
      setStepPid: () => undefined,
      endStep: () => undefined,
    };
  }
}
