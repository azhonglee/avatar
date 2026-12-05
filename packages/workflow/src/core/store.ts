import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  NotificationSink,
  WorkflowEffect,
  WorkflowKvPort,
  WorkflowLedgerPort,
  WorkflowOutboxRow,
  WorkflowPatch,
  WorkflowStepRow,
  WorkflowWorkItem,
  WorkflowWorkKind,
} from "../types.ts";
import { errMsg, isAlive, killGroup, log } from "./util.ts";

export class WorkflowLeaseLost extends Error {
  constructor(id: string) {
    super(`失去租约：${id}`);
    this.name = "WorkflowLeaseLost";
  }
}

export function makeWorkflowOwnerId(): string {
  return `${os.hostname()}:${process.pid}:${randomBytes(3).toString("hex")}`;
}

export function isDeadWorkflowOwner(owner: string, self: string): boolean {
  if (!owner || owner === self) return false;
  const parts = owner.split(":");
  if (parts.length < 3) return false;
  const pid = Number(parts[parts.length - 2]);
  const host = parts.slice(0, -2).join(":");
  if (host !== os.hostname() || !Number.isInteger(pid) || pid <= 0) return false;
  // 容器重启后 PID 1 复用：同 host 同 PID 但 owner 随机后缀不同，说明前任必然已退出
  if (pid === process.pid) return true;
  return !isAlive(pid);
}

function ownerHost(owner: string): string {
  const parts = owner.split(":");
  return parts.length >= 3 ? parts.slice(0, -2).join(":") : "";
}

interface RawWorkRow {
  seq: number;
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

function hydrateWork<P>(row: RawWorkRow | undefined): WorkflowWorkItem<P> | undefined {
  if (!row) return undefined;
  let payload: P;
  try {
    payload = JSON.parse(row.payload || "{}") as P;
  } catch {
    payload = {} as P;
  }
  return {
    seq: row.seq,
    id: row.id,
    kind: row.kind,
    ref: row.ref,
    state: row.state,
    terminal: row.terminal !== 0,
    outcome: row.outcome,
    reason: row.reason,
    attempts: row.attempts,
    next_at: row.next_at,
    lease_owner: row.lease_owner,
    lease_until: row.lease_until,
    cancel: row.cancel !== 0,
    payload,
    error: row.error,
    created: row.created,
    updated: row.updated,
  };
}

/**
 * 独立工作流 SQLite 数据库（`workflow.db`）：
 *   - 独占 `wf_work` / `wf_steps` / `wf_outbox` / `wf_audit` / `wf_kv`；
 *   - 状态迁移与 `wf_outbox` 在同一 SQLite 事务内提交，满足零丢失与租约 fencing；
 *   - 变更回调严格在事务提交之后触发。
 */
export class WorkflowDatabase implements WorkflowKvPort {
  db: DatabaseSync;
  owner: string;
  private txDepth = 0;
  private pendingNotify: Array<{ id: string; kind: string; ref: string; state: string; terminal: boolean }> = [];
  private changeListeners = new Set<(ev: { id: string; kind: string; ref: string; state: string; terminal: boolean }) => void>();
  private flushInFlight?: Promise<{ delivered: number; failed: number }>;

  constructor(dataDirOrDb: string | DatabaseSync, owner = makeWorkflowOwnerId()) {
    this.owner = owner;
    if (typeof dataDirOrDb === "string") {
      fs.mkdirSync(dataDirOrDb, { recursive: true });
      this.db = new DatabaseSync(path.join(dataDirOrDb, "workflow.db"));
      this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
    } else {
      this.db = dataDirOrDb;
    }
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS wf_kv (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS wf_work (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        ref TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL,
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
      CREATE INDEX IF NOT EXISTS wf_work_runnable ON wf_work (kind, terminal, next_at);
      CREATE INDEX IF NOT EXISTS wf_work_ref ON wf_work (kind, ref);
      CREATE UNIQUE INDEX IF NOT EXISTS wf_work_one_active_dispatch
        ON wf_work (ref) WHERE kind = 'dispatch' AND terminal = 0 AND ref != '';
      CREATE TABLE IF NOT EXISTS wf_steps (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        work_id TEXT NOT NULL,
        name TEXT NOT NULL,
        harness TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        owner TEXT NOT NULL DEFAULT '',
        pid INTEGER NOT NULL DEFAULT 0,
        log TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        started INTEGER NOT NULL,
        ended INTEGER,
        session TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS wf_steps_work ON wf_steps (work_id);
      CREATE TABLE IF NOT EXISTS wf_outbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        work_id TEXT NOT NULL,
        op TEXT NOT NULL,
        payload TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL DEFAULT 0,
        error TEXT NOT NULL DEFAULT '',
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS wf_audit (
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
    // 幂等增量迁移：确保早期 wf_outbox 具备 next_at 列后再建索引
    const cols = this.db.prepare("PRAGMA table_info(wf_outbox)").all() as unknown as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "next_at")) {
      this.db.exec("ALTER TABLE wf_outbox ADD COLUMN next_at INTEGER NOT NULL DEFAULT 0");
      this.db.exec("DROP INDEX IF EXISTS wf_outbox_pending");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS wf_outbox_pending ON wf_outbox (state, next_at, seq)");
  }

  close(): void {
    this.db.close();
  }

  onChange(cb: (ev: { id: string; kind: string; ref: string; state: string; terminal: boolean }) => void): () => void {
    this.changeListeners.add(cb);
    return () => {
      this.changeListeners.delete(cb);
    };
  }

  private queueNotify(id: string): void {
    const w = this.getWork(id);
    if (!w) return;
    const ev = { id: w.id, kind: w.kind, ref: w.ref, state: w.state, terminal: w.terminal };
    if (this.txDepth > 0) this.pendingNotify.push(ev);
    else this.emitEvents([ev]);
  }

  private emitEvents(evs: Array<{ id: string; kind: string; ref: string; state: string; terminal: boolean }>): void {
    for (const ev of evs) {
      for (const cb of [...this.changeListeners]) {
        try {
          cb(ev);
        } catch (e) {
          log("warn", "workflow 变更监听异常", { id: ev.id, err: errMsg(e) });
        }
      }
    }
  }

  get(key: string): string | undefined {
    const r = this.db.prepare("SELECT v FROM wf_kv WHERE k = ?").get(key) as { v: string } | undefined;
    return r?.v;
  }

  set(key: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO wf_kv (k, v) VALUES (?, ?)").run(key, value);
  }

  nextDeliveryRevInTx(): number {
    const row = this.db.prepare("SELECT v FROM wf_kv WHERE k = 'delivery.rev'").get() as { v: string } | undefined;
    const next = (Number(row?.v ?? 0) || 0) + 1;
    this.db.prepare("INSERT OR REPLACE INTO wf_kv (k, v) VALUES ('delivery.rev', ?)").run(String(next));
    return next;
  }

  tx<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.txDepth++;
    try {
      const res = fn();
      this.db.exec("COMMIT");
      this.txDepth--;
      const toEmit = this.pendingNotify.splice(0);
      this.emitEvents(toEmit);
      return res;
    } catch (e) {
      this.txDepth--;
      this.pendingNotify.length = 0;
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw e;
    }
  }

  private insertOutboxInTx(workId: string, effects: WorkflowEffect[], dedupe?: string): number {
    if (!effects.length) return 0;
    const now = Date.now();
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO wf_outbox (id, work_id, op, payload, state, attempts, next_at, error, created, updated)
       VALUES (?, ?, ?, ?, 'pending', 0, 0, '', ?, ?)`,
    );
    let added = 0;
    for (let i = 0; i < effects.length; i++) {
      const fx = effects[i]!;
      const raw = JSON.stringify(fx);
      // 无 dedupe 时使用 randomUUID()，避免同毫秒两条相同内容副作用被 INSERT OR IGNORE 静默丢弃
      const id = dedupe ? `outbox:${dedupe}:${i}` : `outbox:${workId}:${randomUUID()}`;
      const r = stmt.run(id, workId, fx.op, raw, now, now);
      if (Number(r.changes) > 0) added++;
    }
    return added;
  }

  enqueueInTx(
    w: { id: string; kind: WorkflowWorkKind; ref?: string; state?: string; payload?: unknown; next_at?: number },
    effects: WorkflowEffect[] = [],
  ): boolean {
    const now = Date.now();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO wf_work
          (id, kind, ref, state, terminal, outcome, reason, attempts, next_at, lease_owner, lease_until, cancel, payload, error, created, updated)
         VALUES (?, ?, ?, ?, 0, '', '', 0, ?, '', 0, 0, ?, '', ?, ?)`,
      )
      .run(w.id, w.kind, w.ref ?? "", w.state ?? "pending", w.next_at ?? 0, JSON.stringify(w.payload ?? {}), now, now);
    const added = Number(res.changes) > 0;
    if (added && effects.length) this.insertOutboxInTx(w.id, effects);
    return added;
  }

  enqueue(
    w: { id: string; kind: WorkflowWorkKind; ref?: string; state?: string; payload?: unknown; next_at?: number },
    effects: WorkflowEffect[] = [],
  ): boolean {
    const added = this.tx(() => this.enqueueInTx(w, effects));
    if (added) this.queueNotify(w.id);
    return added;
  }

  getWork<P = Record<string, unknown>>(id: string): WorkflowWorkItem<P> | undefined {
    const row = this.db.prepare("SELECT * FROM wf_work WHERE id = ?").get(id) as RawWorkRow | undefined;
    return hydrateWork<P>(row);
  }

  kvPort(): WorkflowKvPort {
    return {
      get: (k) => this.get(k),
      set: (k, v) => this.set(k, v),
      nextDeliveryRevInTx: () => this.nextDeliveryRevInTx(),
    };
  }

  ledgerPort(): WorkflowLedgerPort {
    return {
      tx: (fn) => this.tx(fn),
      get: (id) => this.getWork(id),
      latest: (kind, ref) => this.latest(kind, ref),
      list: (f) => this.list(f),
      active: (kind) => this.active(kind),
      enqueue: (w, fx) => this.enqueue(w, fx),
      enqueueInTx: (w, fx) => this.enqueueInTx(w, fx),
      transition: (it, p, fx) => this.transition(it, p, fx),
      transitionWith: (it, b) => this.transitionWith(it, b),
      emit: (ref, fx, d) => this.emit(ref, fx, d),
      requestCancel: (id) => this.requestCancel(id),
      isCancelled: (id) => this.isCancelled(id),
      notifyChanged: (id) => this.notifyChanged(id),
      startStep: (s) => this.startStep(s),
      setStepPid: (id, pid) => this.setStepPid(id, pid),
      setStepSession: (id, s) => this.setStepSession(id, s),
      endStep: (id, st, sum) => this.endStep(id, st, sum),
      stepsOf: (workId) => this.stepsOf(workId),
    };
  }

  latest<P = Record<string, unknown>>(kind: WorkflowWorkKind, ref: string): WorkflowWorkItem<P> | undefined {
    const row = this.db
      .prepare("SELECT * FROM wf_work WHERE kind = ? AND ref = ? ORDER BY seq DESC LIMIT 1")
      .get(kind, ref) as RawWorkRow | undefined;
    return hydrateWork<P>(row);
  }

  list<P = Record<string, unknown>>(f: {
    kinds: WorkflowWorkKind[];
    states?: string[];
    ref?: string;
    limit?: number;
    before?: number;
  }): WorkflowWorkItem<P>[] {
    if (!f.kinds.length) return [];
    const conds = [`kind IN (${f.kinds.map(() => "?").join(",")})`];
    const params: Array<string | number> = [...f.kinds];
    if (f.states?.length) {
      conds.push(`state IN (${f.states.map(() => "?").join(",")})`);
      params.push(...f.states);
    }
    if (f.ref !== undefined) {
      conds.push("ref = ?");
      params.push(f.ref);
    }
    if (f.before !== undefined) {
      conds.push("seq < ?");
      params.push(f.before);
    }
    const limit = Math.max(1, Math.min(f.limit ?? 100, 1000));
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM wf_work WHERE ${conds.join(" AND ")} ORDER BY seq DESC LIMIT ?`)
      .all(...params) as unknown as RawWorkRow[];
    return rows.map((r) => hydrateWork<P>(r)!);
  }

  active<P = Record<string, unknown>>(kind: WorkflowWorkKind): WorkflowWorkItem<P>[] {
    const rows = this.db
      .prepare("SELECT * FROM wf_work WHERE kind = ? AND terminal = 0 ORDER BY seq ASC")
      .all(kind) as unknown as RawWorkRow[];
    return rows.map((r) => hydrateWork<P>(r)!);
  }

  leasedCount(kind: WorkflowWorkKind): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM wf_work WHERE kind = ? AND terminal = 0 AND lease_until >= ?")
      .get(kind, Date.now()) as { n: number };
    return row.n;
  }

  reapDeadOwners(): number {
    const owners = this.db
      .prepare("SELECT DISTINCT lease_owner FROM wf_work WHERE terminal = 0 AND lease_until >= ? AND lease_owner != ''")
      .all(Date.now()) as unknown as Array<{ lease_owner: string }>;
    let n = 0;
    for (const { lease_owner } of owners) {
      if (!isDeadWorkflowOwner(lease_owner, this.owner)) continue;
      n += Number(
        this.db.prepare("UPDATE wf_work SET lease_until = 0 WHERE lease_owner = ? AND terminal = 0").run(lease_owner).changes,
      );
    }
    return n;
  }

  /** 接管重入前清理前任遗留的同机 `status='running'` 步骤进程组，防止双执行者并发写 worktree。 */
  interruptOrphanSteps(workId: string): number {
    const rows = this.db
      .prepare("SELECT * FROM wf_steps WHERE work_id = ? AND status = 'running'")
      .all(workId) as unknown as WorkflowStepRow[];
    const myHost = os.hostname();
    const now = Date.now();
    let count = 0;
    for (const s of rows) {
      if (s.owner === this.owner) continue;
      if (s.pid > 0 && ownerHost(s.owner) === myHost && s.pid !== process.pid && isAlive(s.pid)) {
        killGroup(s.pid, "SIGTERM");
        const pgid = s.pid;
        setTimeout(() => {
          if (isAlive(pgid)) killGroup(pgid, "SIGKILL");
        }, 5_000).unref?.();
      }
      const r = this.db
        .prepare("UPDATE wf_steps SET status = 'interrupted', summary = '前任崩溃或失租中断', ended = ? WHERE id = ? AND status = 'running'")
        .run(now, s.id);
      if (Number(r.changes) > 0) count++;
    }
    return count;
  }

  claim<P = Record<string, unknown>>(kind: WorkflowWorkKind, leaseMs: number): WorkflowWorkItem<P> | undefined {
    const now = Date.now();
    return this.tx(() => {
      const row = this.db
        .prepare(
          `SELECT * FROM wf_work
           WHERE kind = ? AND terminal = 0 AND next_at <= ? AND lease_until < ?
           ORDER BY seq ASC LIMIT 1`,
        )
        .get(kind, now, now) as RawWorkRow | undefined;
      if (!row) return undefined;
      const r = this.db
        .prepare(
          `UPDATE wf_work
           SET lease_owner = ?, lease_until = ?, attempts = attempts + 1, updated = ?
           WHERE id = ? AND terminal = 0 AND lease_until < ?`,
        )
        .run(this.owner, now + leaseMs, now, row.id, now);
      if (Number(r.changes) !== 1) return undefined;
      return this.getWork<P>(row.id);
    });
  }

  renew(id: string, leaseMs: number): boolean {
    const now = Date.now();
    const r = this.db
      .prepare("UPDATE wf_work SET lease_until = ? WHERE id = ? AND terminal = 0 AND lease_owner = ? AND lease_until >= ?")
      .run(now + leaseMs, id, this.owner, now);
    return Number(r.changes) === 1;
  }

  release(id: string, opts: { nextAt?: number; error?: string; refund?: boolean } = {}): boolean {
    const now = Date.now();
    const r = this.db
      .prepare(
        `UPDATE wf_work
         SET lease_owner = '',
             lease_until = 0,
             next_at = COALESCE(?, next_at),
             error = COALESCE(?, error),
             attempts = CASE WHEN ? = 1 AND attempts > 0 THEN attempts - 1 ELSE attempts END,
             updated = ?
         WHERE id = ? AND terminal = 0 AND lease_owner = ? AND lease_until >= ?`,
      )
      .run(opts.nextAt ?? null, opts.error ?? null, opts.refund ? 1 : 0, now, id, this.owner, now);
    return Number(r.changes) === 1;
  }

  transitionWith<P>(
    item: WorkflowWorkItem<P>,
    build: () => { patch: WorkflowPatch<P>; effects?: WorkflowEffect[] },
  ): WorkflowWorkItem<P> {
    return this.tx(() => {
      const cur = this.getWork<P>(item.id);
      if (!cur || cur.terminal || cur.lease_owner !== this.owner || cur.lease_until < Date.now()) {
        throw new WorkflowLeaseLost(item.id);
      }
      const { patch, effects = [] } = build();
      const now = Date.now();
      const nextState = patch.state ?? cur.state;
      const stateChanged = nextState !== cur.state;
      const terminal = patch.terminal ? 1 : 0;
      const nextError = patch.error !== undefined ? patch.error : stateChanged ? "" : cur.error;
      // 切入新状态时当前执行即第 1 次尝试（attempts = 1，与 src/ledger.ts 对齐，防止多跑 1 轮）
      const res = this.db
        .prepare(
          `UPDATE wf_work
           SET state = ?, terminal = ?, outcome = ?, reason = ?, payload = ?, next_at = ?, error = ?,
               attempts = CASE WHEN ? = 1 THEN 1 ELSE attempts END,
               lease_owner = CASE WHEN ? = 1 THEN '' ELSE lease_owner END,
               lease_until = CASE WHEN ? = 1 THEN 0 ELSE lease_until END,
               updated = ?
           WHERE id = ? AND terminal = 0 AND lease_owner = ?`,
        )
        .run(
          nextState,
          terminal,
          patch.outcome ?? cur.outcome,
          patch.reason ?? cur.reason,
          JSON.stringify(patch.payload !== undefined ? patch.payload : cur.payload),
          patch.next_at ?? (stateChanged ? 0 : cur.next_at),
          nextError,
          stateChanged && !terminal ? 1 : 0,
          terminal,
          terminal,
          now,
          item.id,
          this.owner,
        );
      if (Number(res.changes) !== 1) throw new WorkflowLeaseLost(item.id);
      if (effects.length) this.insertOutboxInTx(item.id, effects);
      this.queueNotify(item.id);
      return this.getWork<P>(item.id)!;
    });
  }

  transition<P>(item: WorkflowWorkItem<P>, patch: WorkflowPatch<P>, effects: WorkflowEffect[] = []): WorkflowWorkItem<P> {
    return this.transitionWith(item, () => ({ patch, effects }));
  }

  emit(ref: string, effects: WorkflowEffect[], dedupe?: string): number {
    return this.tx(() => this.insertOutboxInTx(ref, effects, dedupe));
  }

  requestCancel(id: string): boolean {
    const now = Date.now();
    // 立即归零 next_at，使退避中的派单或延迟 cleanup 能立刻被领取收尾
    const r = this.db.prepare("UPDATE wf_work SET cancel = 1, next_at = 0, updated = ? WHERE id = ? AND terminal = 0").run(now, id);
    const ok = Number(r.changes) > 0;
    if (ok) this.queueNotify(id);
    return ok;
  }

  isCancelled(id: string): boolean {
    const r = this.db.prepare("SELECT cancel FROM wf_work WHERE id = ?").get(id) as { cancel: number } | undefined;
    return !!r && r.cancel !== 0;
  }

  notifyChanged(id: string): void {
    this.queueNotify(id);
  }

  startStep(s: { work_id: string; name: string; harness?: string; log?: string }): number {
    const r = this.db
      .prepare(
        `INSERT INTO wf_steps (work_id, name, harness, status, owner, pid, log, summary, started, ended, session)
         VALUES (?, ?, ?, 'running', ?, 0, ?, '', ?, NULL, '')`,
      )
      .run(s.work_id, s.name, s.harness ?? "", this.owner, s.log ?? "", Date.now());
    return Number(r.lastInsertRowid);
  }

  setStepPid(id: number, pid: number): void {
    this.db.prepare("UPDATE wf_steps SET pid = ? WHERE id = ? AND status = 'running'").run(pid, id);
  }

  setStepSession(id: number, session: string): void {
    this.db.prepare("UPDATE wf_steps SET session = ? WHERE id = ? AND status = 'running'").run(session, id);
  }

  endStep(id: number, status: "ok" | "failed", summary = ""): void {
    this.db
      .prepare("UPDATE wf_steps SET status = ?, summary = ?, ended = ? WHERE id = ? AND status = 'running'")
      .run(status, summary, Date.now(), id);
  }

  stepsOf(workId: string): WorkflowStepRow[] {
    return this.db
      .prepare("SELECT * FROM wf_steps WHERE work_id = ? ORDER BY id ASC")
      .all(workId) as unknown as WorkflowStepRow[];
  }

  runningSteps(): WorkflowStepRow[] {
    return this.db
      .prepare("SELECT * FROM wf_steps WHERE status = 'running' ORDER BY id ASC")
      .all() as unknown as WorkflowStepRow[];
  }

  recordAudit(a: {
    source: string;
    actor?: string;
    command: string;
    target?: string;
    args?: unknown;
    ok: boolean;
    message?: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO wf_audit (at, source, actor, command, target, args, ok, message)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(Date.now(), a.source, a.actor ?? "", a.command, a.target ?? "", JSON.stringify(a.args ?? {}), a.ok ? 1 : 0, a.message ?? "");
  }

  auditLog(
    limit = 50,
    target?: string,
  ): Array<{ id: number; at: number; source: string; actor: string; command: string; target: string; args: string; ok: number; message: string }> {
    type Row = { id: number; at: number; source: string; actor: string; command: string; target: string; args: string; ok: number; message: string };
    if (target) {
      return this.db
        .prepare("SELECT * FROM wf_audit WHERE target = ? ORDER BY at DESC, id DESC LIMIT ?")
        .all(target, limit) as unknown as Row[];
    }
    return this.db.prepare("SELECT * FROM wf_audit ORDER BY at DESC, id DESC LIMIT ?").all(limit) as unknown as Row[];
  }

  recent(kinds: string[], since: number): WorkflowWorkItem[] {
    if (!kinds.length) return [];
    const ph = kinds.map(() => "?").join(",");
    const rows = this.db
      .prepare(`SELECT * FROM wf_work WHERE kind IN (${ph}) AND (terminal = 0 OR updated >= ?) ORDER BY updated ASC`)
      .all(...kinds, since) as unknown as RawWorkRow[];
    return rows.map((r) => hydrateWork(r)!);
  }

  revive(id: string): boolean {
    return this.tx(() => {
      const r = this.db
        .prepare(
          `UPDATE wf_work
           SET state = 'pending', terminal = 0, outcome = '', reason = '', attempts = 0, next_at = 0,
               lease_owner = '', lease_until = 0, cancel = 0, error = '', updated = ?
           WHERE id = ? AND terminal = 1 AND state IN ('dead', 'errored')`,
        )
        .run(Date.now(), id);
      if (Number(r.changes) === 1) {
        this.queueNotify(id);
        return true;
      }
      return false;
    });
  }

  acknowledge(id: string): boolean {
    return this.tx(() => {
      const r = this.db
        .prepare(
          `UPDATE wf_work SET outcome = 'acknowledged', updated = ?
           WHERE id = ? AND terminal = 1 AND state IN ('dead', 'errored')`,
        )
        .run(Date.now(), id);
      if (Number(r.changes) === 1) {
        this.queueNotify(id);
        return true;
      }
      return false;
    });
  }

  maxUpdated(): number {
    const r = this.db.prepare("SELECT COALESCE(MAX(updated), 0) AS m FROM wf_work").get() as { m?: number } | undefined;
    return Number(r?.m ?? 0) || 0;
  }

  pendingOutbox(limit = 100, now?: number): WorkflowOutboxRow[] {
    if (now === undefined) {
      return this.db
        .prepare("SELECT * FROM wf_outbox WHERE state = 'pending' ORDER BY seq ASC LIMIT ?")
        .all(limit) as unknown as WorkflowOutboxRow[];
    }
    return this.db
      .prepare("SELECT * FROM wf_outbox WHERE state = 'pending' AND next_at <= ? ORDER BY seq ASC LIMIT ?")
      .all(now, limit) as unknown as WorkflowOutboxRow[];
  }

  allOutbox(workId?: string | string[]): WorkflowOutboxRow[] {
    if (typeof workId === "string") {
      return this.db.prepare("SELECT * FROM wf_outbox WHERE work_id = ? ORDER BY seq ASC").all(workId) as unknown as WorkflowOutboxRow[];
    }
    if (Array.isArray(workId)) {
      if (!workId.length) return [];
      return this.db
        .prepare(`SELECT * FROM wf_outbox WHERE work_id IN (${workId.map(() => "?").join(",")}) ORDER BY seq ASC`)
        .all(...workId) as unknown as WorkflowOutboxRow[];
    }
    return this.db.prepare("SELECT * FROM wf_outbox ORDER BY seq ASC").all() as unknown as WorkflowOutboxRow[];
  }

  /**
   * 进程内单飞串行投递 `wf_outbox`：
   *   - 仅当 `sink` 实现了对应回调且执行成功后才标记 `delivered`（缺失回调保持 `pending` 不静默丢弃）；
   *   - 未知 `op` 立即标 `failed`；
   *   - 失败按指数退避更新 `next_at`，原子递增 `attempts = attempts + 1`。
   */
  flushOutbox(
    sink: NotificationSink | undefined,
    opts: { maxAttempts?: number; retryBaseMs?: number; retryMaxMs?: number; ignoreBackoff?: boolean } = {},
  ): Promise<{ delivered: number; failed: number }> {
    if (!sink) return Promise.resolve({ delivered: 0, failed: 0 });
    const run = async () => this.doFlushOutbox(sink, opts);
    const prev = this.flushInFlight;
    const next = prev ? prev.catch(() => ({ delivered: 0, failed: 0 })).then(run) : run();
    this.flushInFlight = next;
    const clear = () => {
      if (this.flushInFlight === next) this.flushInFlight = undefined;
    };
    next.then(clear, clear);
    return next;
  }

  private async doFlushOutbox(
    sink: NotificationSink,
    opts: { maxAttempts?: number; retryBaseMs?: number; retryMaxMs?: number; ignoreBackoff?: boolean },
  ): Promise<{ delivered: number; failed: number }> {
    const maxAttempts = opts.maxAttempts ?? 10;
    const retryBaseMs = opts.retryBaseMs ?? 5_000;
    const retryMaxMs = opts.retryMaxMs ?? 300_000;
    const rows = this.pendingOutbox(100, opts.ignoreBackoff ? undefined : Date.now());
    let delivered = 0;
    let failed = 0;
    for (const row of rows) {
      const now = Date.now();
      let fx: WorkflowEffect;
      try {
        fx = JSON.parse(row.payload) as WorkflowEffect;
      } catch {
        this.db
          .prepare("UPDATE wf_outbox SET state = 'failed', error = 'payload JSON 损坏', updated = ? WHERE id = ? AND state = 'pending'")
          .run(now, row.id);
        failed++;
        continue;
      }
      if (fx.op === "notify") {
        if (!sink.notify) continue; // 未注册回调：保持 pending，不静默丢弃
      } else if (fx.op === "file.send") {
        if (!sink.sendFile) continue; // 未注册回调：保持 pending，不静默丢弃
      } else {
        this.db
          .prepare("UPDATE wf_outbox SET state = 'failed', error = ?, updated = ? WHERE id = ? AND state = 'pending'")
          .run(`未知 outbox op：${String((fx as { op?: unknown }).op)}`, now, row.id);
        failed++;
        continue;
      }
      try {
        if (fx.op === "notify") {
          await sink.notify!({ id: row.id, workId: row.work_id, markdown: fx.args.markdown, kind: fx.args.kind });
        } else {
          await sink.sendFile!({
            id: row.id,
            workId: row.work_id,
            relPath: fx.args.rel_path,
            filename: fx.args.filename,
            kind: fx.args.kind,
          });
        }
        this.db.prepare("UPDATE wf_outbox SET state = 'delivered', error = '', updated = ? WHERE id = ? AND state = 'pending'").run(now, row.id);
        delivered++;
      } catch (e) {
        const delay = Math.min(retryBaseMs * Math.pow(2, row.attempts), retryMaxMs);
        this.db
          .prepare(
            `UPDATE wf_outbox
             SET attempts = attempts + 1,
                 state = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE 'pending' END,
                 next_at = CASE WHEN attempts + 1 >= ? THEN next_at ELSE ? END,
                 error = ?,
                 updated = ?
             WHERE id = ? AND state = 'pending'`,
          )
          .run(maxAttempts, maxAttempts, now + delay, errMsg(e).slice(0, 500), now, row.id);
        failed++;
      }
    }
    return { delivered, failed };
  }
}
