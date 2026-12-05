import { randomUUID } from "node:crypto";
import os from "node:os";
import type { DatabaseSync } from "node:sqlite";
import type { Bus } from "./bus.ts";
import { isAlive } from "./util.ts";

/**
 * 账本：所有“要做的事”的唯一事实来源（docs/可靠性设计.md）。
 *
 * 一张 work 表承载七类工作，共用同一套领取 / 租约 / 重试 / 终态机制：
 *   event    —— inbox：开放平台飞书事件原样落库后才算“收到”
 *   chat     —— 机器人私聊与个人 Web `@自己` 对话（与 event 隔离，自由对话至多一次）
 *   effect   —— outbox：对外写操作意图，与状态迁移在同一事务里提交，按 ref 顺序幂等投递
 *   dispatch —— 编码派单状态机（queued → executing → verifying → 终态）
 *   delivery —— 派单交付动作（create_pr / merge_local / discard / restore / cleanup）
 *   context  —— 工作上下文后台任务（采集理解 / 起草 / 拆分子项目 / 周报）
 *   job      —— agent 作业（至多一次：中断后不重跑，而是报告）
 *
 * 领取用租约（lease_owner + lease_until）表示归属，持有者靠心跳续约；进程崩溃后租约过期或
 * 被判定持有者已死，工作会被重新领取并从最后的检查点继续。所有状态写入都以“仍持有租约”为前提
 * （fencing），失去租约的旧执行者无法覆盖新执行者的进度。
 */

export type WorkKind = "event" | "effect" | "dispatch" | "job" | "delivery" | "context" | "chat";

export interface WorkItem<P = Record<string, unknown>> {
  seq: number;
  id: string;
  kind: WorkKind;
  /** 关联对象：dispatch 是 local:<id> / ctx:<item_id>，delivery 是派单 id，event/chat 是事件键，context 是任务类型，job 是作业名，effect 是所属 work id */
  ref: string;
  state: string;
  terminal: boolean;
  outcome: string;
  reason: string;
  /** 当前状态已尝试的次数（领取时 +1，进入新状态时重置为 1） */
  attempts: number;
  next_at: number;
  lease_owner: string;
  lease_until: number;
  cancel: boolean;
  payload: P;
  error: string;
  created: number;
  updated: number;
}

export type Effect =
  | { op: "notify"; args: { markdown: string; kind?: NotifyKind } }
  /**
   * 飞书交互卡片：同一个 key 只有一张卡片——第一次发送，之后原地更新（messages patch）。
   * card 是完整的卡片 JSON（schema 2.0）；可选 reply_to / reply_in_thread 用于首次发送时直接回复指定消息或话题。
   */
  | { op: "card.upsert"; args: { key: string; card: Record<string, unknown>; kind?: NotifyKind; reply_to?: string; reply_in_thread?: boolean } }
  /** 以机器人身份给主人私聊发送文件消息（如完整 .patch 补丁或超长审查/校验报告；rel_path 相对 dataDir） */
  | { op: "file.send"; args: { rel_path: string; filename?: string; kind?: NotifyKind } }
  /** 以你本人身份回复一条消息（只在你确认草稿后产生） */
  | { op: "im.reply"; args: { message_id: string; text: string; draft_id?: string } }
  /** 以你本人身份在会话里发一条消息（只在你确认草稿后产生） */
  | { op: "im.send"; args: { chat_id: string; text: string; draft_id?: string } }
  /** 以你本人身份经个人 Web 协议回复（带发送前核验与独立回读确认；用于本人开头 `@自己` 触发后的会话回复） */
  | { op: "pw.reply"; args: { chat_id: string; message_id: string; root_id?: string; text: string; draft_id?: string } }
  /** 以你本人身份给 Meego 工作项写评论（只在你确认草稿后产生） */
  | { op: "meego.comment"; args: { project_key: string; work_item_id: string; content: string; draft_id?: string } }
  /** 以你本人身份在「我的文档库」里新建文档（周报草稿确认后） */
  | { op: "doc.create"; args: { title: string; markdown: string; draft_id?: string } }
  /** 给你自己建一条飞书任务（L2 自主动作，需在 autonomy 里开启） */
  | { op: "task.create_own"; args: { summary: string; description: string; due?: string; item_id?: string } };

/** 通知类型，对应 config.notify.types，用于免打扰与开关 */
export type NotifyKind = "progress" | "result" | "failure" | "brief" | "nudge";

export interface Patch<P> {
  state?: string;
  terminal?: boolean;
  outcome?: string;
  reason?: string;
  payload?: P;
  next_at?: number;
  error?: string;
}

export interface Step {
  id: number;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  duration_ms: number;
  work_id: string;
  name: string;
  harness: string;
  status: "running" | "ok" | "failed" | "interrupted";
  owner: string;
  pid: number;
  log: string;
  summary: string;
  started: number;
  ended: number | null;
  /** 外部 agent 会话（JSON；旧库迁移后为空串） */
  session?: string;
}

/** 是否为草稿系统托管的对外写入 effect（由草稿卡片与草稿状态机负责重试/丢弃，不得经通用 failure 卡片或 work.retry 绕过）。 */
export function isDraftManagedEffect(w: WorkItem): boolean {
  if (w.kind !== "effect") return false;
  const e = w.payload as unknown as Partial<Effect>;
  const args = e.args as Record<string, unknown> | undefined;
  return (typeof args?.draft_id === "string" && args.draft_id.trim().length > 0) || w.ref.startsWith("ctx-draft:");
}

export class LeaseLost extends Error {
  constructor(id: string) {
    super(`已失去 ${id} 的租约（可能被其他进程接管），放弃本次写入`);
  }
}

type Row = Record<string, unknown>;

function toItem<P>(r: Row): WorkItem<P> {
  return {
    ...(r as unknown as WorkItem<P>),
    terminal: !!r.terminal,
    cancel: !!r.cancel,
    payload: JSON.parse(String(r.payload ?? "{}")) as P,
  };
}

/** 进程身份：主机 + pid + 随机串（容器里 pid 会复用，随机串用来区分同 pid 的前世今生）。 */
export function makeOwnerId(): string {
  return `${os.hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
}

/** 租约持有者是否确定已经不在了。只在同一台机器上能判断；其他机器上的持有者只能等租约过期。 */
export function isDeadOwner(owner: string, self: string): boolean {
  if (!owner || owner === self) return false;
  const [host, pidStr] = owner.split(":");
  if (host !== os.hostname()) return false;
  const pid = Number(pidStr);
  if (pid === process.pid) return true; // 同 pid 但随机串不同：上一个同 pid 的进程已经没了
  return !isAlive(pid);
}

export interface AuditEntry {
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

export class Ledger {
  db: DatabaseSync;
  owner: string;
  /** 可选：进程内事件总线，状态变化时发出 work.changed（刷新控制台、更新卡片） */
  bus?: Bus;
  constructor(db: DatabaseSync, owner = makeOwnerId()) {
    this.db = db;
    this.owner = owner;
    db.exec(`
      CREATE TABLE IF NOT EXISTS work (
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
        updated INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS work_runnable ON work (kind, terminal, next_at);
      CREATE INDEX IF NOT EXISTS work_ref ON work (kind, ref);
      -- 不变量：同一 ref 同时至多一项未终结的派单（防并发命令/委托重复派单）
      CREATE UNIQUE INDEX IF NOT EXISTS work_one_active_dispatch ON work (ref) WHERE kind = 'dispatch' AND terminal = 0 AND ref != '';
      CREATE TABLE IF NOT EXISTS steps (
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
        ended INTEGER);
      CREATE INDEX IF NOT EXISTS steps_work ON steps (work_id);
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        source TEXT NOT NULL,
        actor TEXT NOT NULL DEFAULT '',
        command TEXT NOT NULL,
        target TEXT NOT NULL DEFAULT '',
        args TEXT NOT NULL DEFAULT '{}',
        ok INTEGER NOT NULL,
        message TEXT NOT NULL DEFAULT '');
      -- 全域反范式用量记录（承载 avatar / workflow / context 三库所有 harness 调用，消除跨库 JOIN）
      CREATE TABLE IF NOT EXISTS usage_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        work_id TEXT NOT NULL,
        work_kind TEXT NOT NULL DEFAULT '',
        work_ref TEXT NOT NULL DEFAULT '',
        work_summary TEXT NOT NULL DEFAULT '',
        step_id INTEGER,
        step_name TEXT NOT NULL DEFAULT '',
        harness TEXT NOT NULL,
        tokens_in INTEGER NOT NULL DEFAULT 0,
        tokens_out INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS usage_records_at ON usage_records (at);
      CREATE INDEX IF NOT EXISTS usage_records_work ON usage_records (work_id);
      CREATE INDEX IF NOT EXISTS usage_records_kind_ref ON usage_records (work_kind, work_ref);
    `);
    // 迁移：用量列（旧库没有）
    for (const [col, def] of [
      ["tokens_in", "INTEGER NOT NULL DEFAULT 0"],
      ["tokens_out", "INTEGER NOT NULL DEFAULT 0"],
      ["cost_usd", "REAL NOT NULL DEFAULT 0"],
      ["duration_ms", "INTEGER NOT NULL DEFAULT 0"],
      // 本步骤使用的外部 agent 会话（JSON，如 acpx 具名会话身份）；强制停机时据此结束进程组清理覆盖不到的会话执行者
      ["session", "TEXT NOT NULL DEFAULT ''"],
    ] as const) {
      const cols = db.prepare("PRAGMA table_info(steps)").all() as { name: string }[];
      if (!cols.some((c) => c.name === col)) db.exec(`ALTER TABLE steps ADD COLUMN ${col} ${def}`);
    }
  }

  /** 通知总线（在事务提交之后调用）。 */
  private changed(id: string): void {
    if (!this.bus) return;
    const w = this.get(id);
    if (w) this.bus.emit("work.changed", { id: w.id, kind: w.kind, ref: w.ref, state: w.state, terminal: w.terminal });
  }

  /** 在外部事务提交后显式触发 work.changed（配合 enqueueInTx 使用）。 */
  notifyChanged(id: string): void {
    this.changed(id);
  }

  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  /** 在调用方已开启的 tx() 事务内幂等入队（不自动发 bus，调用方须在提交后按需调用 notifyChanged）。 */
  enqueueInTx(
    w: { id: string; kind: WorkKind; ref?: string; state?: string; payload?: unknown; next_at?: number },
    effects: Effect[] = [],
  ): boolean {
    const now = Date.now();
    const r = this.db
      .prepare(
        "INSERT OR IGNORE INTO work (id, kind, ref, state, payload, next_at, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(w.id, w.kind, w.ref ?? "", w.state ?? "pending", JSON.stringify(w.payload ?? {}), w.next_at ?? 0, now, now);
    if (r.changes > 0) this.insertEffects(w.id, effects, now);
    return r.changes > 0;
  }

  /** 幂等入队：同一 id 只会插入一次（事件去重、作业按时间槽去重都靠它）。返回是否新插入。 */
  enqueue(w: { id: string; kind: WorkKind; ref?: string; state?: string; payload?: unknown; next_at?: number }, effects: Effect[] = []): boolean {
    const added = this.tx(() => this.enqueueInTx(w, effects));
    if (added && w.kind !== "effect") this.changed(w.id);
    return added;
  }

  get<P = Record<string, unknown>>(id: string): WorkItem<P> | undefined {
    const r = this.db.prepare("SELECT * FROM work WHERE id = ?").get(id) as Row | undefined;
    return r ? toItem<P>(r) : undefined;
  }

  /**
   * 领取一项可运行的工作：未终结、到了重试时间、没有有效租约。原子地写入租约并把 attempts +1。
   * effect 额外要求同一 ref 下更早的 effect 已经落定，保证同一父工作的多条副作用按顺序投递。
   */
  claim<P = Record<string, unknown>>(kind: WorkKind, leaseMs: number): WorkItem<P> | undefined {
    const now = Date.now();
    const order =
      kind === "effect"
        ? `AND NOT EXISTS (SELECT 1 FROM work e WHERE e.kind = 'effect' AND e.ref = w.ref AND e.seq < w.seq AND e.terminal = 0)`
        : "";
    const r = this.db
      .prepare(
        `UPDATE work SET lease_owner = ?, lease_until = ?, attempts = attempts + 1, updated = ?
         WHERE seq = (SELECT seq FROM work w WHERE kind = ? AND terminal = 0 AND next_at <= ? AND lease_until < ? ${order}
                      ORDER BY next_at, seq LIMIT 1)
         RETURNING *`,
      )
      .get(this.owner, now + leaseMs, now, kind, now, now) as Row | undefined;
    return r ? toItem<P>(r) : undefined;
  }

  /** 续约。返回已经失去租约的 id（被他人接管或已被释放）。 */
  heartbeat(ids: string[], leaseMs: number): string[] {
    const lost: string[] = [];
    const stmt = this.db.prepare("UPDATE work SET lease_until = ? WHERE id = ? AND lease_owner = ? AND terminal = 0");
    for (const id of ids) if (stmt.run(Date.now() + leaseMs, id, this.owner).changes === 0) lost.push(id);
    return lost;
  }

  /** 释放租约（不改变状态）：失败后按 nextAt 重试；refund 用于优雅退出时不计入尝试次数。 */
  release(id: string, o: { nextAt?: number; error?: string; refund?: boolean } = {}): void {
    this.db
      .prepare(
        `UPDATE work SET lease_owner = '', lease_until = 0, next_at = COALESCE(?, next_at), error = COALESCE(?, error),
           attempts = attempts - ?, updated = ? WHERE id = ? AND lease_owner = ?`,
      )
      .run(o.nextAt ?? null, o.error ?? null, o.refund ? 1 : 0, Date.now(), id, this.owner);
  }

  /**
   * 状态迁移 + 副作用意图，在同一事务里提交；以仍持有租约为前提（否则抛 LeaseLost，什么都不写）。
   * 进入新状态时 attempts 重置为 1（当前这次就是新状态的第 1 次尝试）；进入终态时同时释放租约。
   */
  transition<P>(item: WorkItem<P>, patch: Patch<P>, effects: Effect[] = []): WorkItem<P> {
    return this.transitionWith(item, () => ({ patch, effects }));
  }

  /**
   * 在同一事务内执行 build()（例如原子递增 kv 单调修订号），随后持租约提交状态迁移与副作用；
   * 事务提交之后再触发总线事件。
   */
  transitionWith<P>(item: WorkItem<P>, build: () => { patch: Patch<P>; effects?: Effect[] }): WorkItem<P> {
    const w = this.tx(() => {
      const cur = this.db.prepare("SELECT * FROM work WHERE id = ?").get(item.id) as Row | undefined;
      if (!cur || cur.lease_owner !== this.owner || Number(cur.terminal)) throw new LeaseLost(item.id);
      const { patch, effects = [] } = build();
      const now = Date.now();
      const terminal = patch.terminal ?? false;
      const stateChanged = patch.state !== undefined && patch.state !== cur.state;
      this.db
        .prepare(
          `UPDATE work SET state = ?, terminal = ?, outcome = ?, reason = ?, payload = ?, next_at = ?, error = ?,
             attempts = ?, lease_owner = ?, lease_until = ?, updated = ? WHERE id = ?`,
        )
        .run(
          patch.state ?? String(cur.state),
          terminal ? 1 : 0,
          patch.outcome ?? String(cur.outcome),
          patch.reason ?? String(cur.reason),
          patch.payload !== undefined ? JSON.stringify(patch.payload) : String(cur.payload),
          patch.next_at ?? Number(cur.next_at),
          patch.error ?? (stateChanged ? "" : String(cur.error)),
          stateChanged ? 1 : Number(cur.attempts),
          terminal ? "" : this.owner,
          terminal ? 0 : Number(cur.lease_until),
          now,
          item.id,
        );
      this.insertEffects(item.id, effects, now);
      return toItem<P>(this.db.prepare("SELECT * FROM work WHERE id = ?").get(item.id) as Row);
    });
    if (w.kind !== "effect") this.changed(w.id);
    else if (w.terminal) this.bus?.emit("effect.settled", { id: w.id, ref: w.ref, state: w.state });
    return w;
  }

  /** 不伴随状态迁移的副作用（例如晨报私信），同样落库后由发布器投递。key 用于去重。 */
  emit(parent: string, effects: Effect[], key?: string): void {
    this.tx(() => {
      this.emitInTx(parent, effects, key);
    });
  }

  /** 在调用方已开启的 tx() 事务内原子写入副作用（禁止嵌套 BEGIN IMMEDIATE）。 */
  emitInTx(parent: string, effects: Effect[], key?: string): void {
    if (key) {
      const exists = this.db.prepare("SELECT 1 FROM work WHERE id = ?").get(`fx:${key}`);
      if (exists) return;
    }
    this.insertEffects(parent, effects, Date.now(), key);
  }

  private insertEffects(parent: string, effects: Effect[], now: number, key?: string): void {
    const stmt = this.db.prepare(
      "INSERT INTO work (id, kind, ref, state, payload, created, updated) VALUES (?, 'effect', ?, 'pending', ?, ?, ?)",
    );
    effects.forEach((e, i) => {
      const id = key ? `fx:${key}${i ? `:${i}` : ""}` : `fx:${randomUUID()}`;
      stmt.run(id, parent, JSON.stringify(e), now, now);
    });
  }

  /** 请求取消（如卡片按钮或命令触发 `dispatch.cancel`）。执行者在步骤边界或心跳时看到后自行收尾。 */
  requestCancel(id: string): boolean {
    const n = this.db.prepare("UPDATE work SET cancel = 1, next_at = 0, updated = ? WHERE id = ? AND terminal = 0").run(Date.now(), id).changes;
    if (n) this.changed(id);
    return n > 0;
  }

  /**
   * 重新激活一项失败落定的工作（event / effect / job 的 dead / errored）：回到 pending，清零尝试次数，立即可领取。
   * 只允许没有被他人持有的终态工作。返回是否成功。
   */
  revive(id: string): boolean {
    const n = this.db
      .prepare(
        `UPDATE work SET terminal = 0, state = 'pending', outcome = '', reason = '', attempts = 0, next_at = 0, error = '',
           lease_owner = '', lease_until = 0, cancel = 0, updated = ? WHERE id = ? AND terminal = 1 AND state IN ('dead', 'errored')`,
      )
      .run(Date.now(), id).changes;
    if (n) this.changed(id);
    return n > 0;
  }

  /** 确认知晓一项失败（不再在健康页 / 晨报里提示）。 */
  acknowledge(id: string): boolean {
    const n = this.db
      .prepare("UPDATE work SET outcome = 'acknowledged', updated = ? WHERE id = ? AND terminal = 1 AND state IN ('dead', 'errored')")
      .run(Date.now(), id).changes;
    if (n) this.changed(id);
    return n > 0;
  }

  /** 列出工作（控制台用）。 */
  list<P = Record<string, unknown>>(f: { kinds: WorkKind[]; states?: string[]; ref?: string; limit?: number; before?: number }): WorkItem<P>[] {
    const where = [`kind IN (${f.kinds.map(() => "?").join(",")})`];
    const args: (string | number)[] = [...f.kinds];
    if (f.states?.length) {
      where.push(`state IN (${f.states.map(() => "?").join(",")})`);
      args.push(...f.states);
    }
    if (f.ref) {
      where.push("ref = ?");
      args.push(f.ref);
    }
    if (f.before) {
      where.push("seq < ?");
      args.push(f.before);
    }
    const q = `SELECT * FROM work WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT ?`;
    return (this.db.prepare(q).all(...args, f.limit ?? 100) as Row[]).map((r) => toItem<P>(r));
  }

  /** 某项工作产生的副作用（含已投递的），按顺序。 */
  effectsOf(parent: string): WorkItem<Effect>[] {
    return (this.db.prepare("SELECT * FROM work WHERE kind = 'effect' AND ref = ? ORDER BY seq").all(parent) as Row[]).map((r) => toItem<Effect>(r));
  }

  // ── 审计：所有命令（控制台、卡片、私聊、CLI）都记一条 ──

  audit(e: { source: string; actor: string; command: string; target: string; args: unknown; ok: boolean; message: string }): void {
    this.db
      .prepare("INSERT INTO audit (at, source, actor, command, target, args, ok, message) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(Date.now(), e.source, e.actor, e.command, e.target, JSON.stringify(e.args ?? {}), e.ok ? 1 : 0, e.message);
  }

  auditLog(limit = 100, target?: string): AuditEntry[] {
    if (target) return this.db.prepare("SELECT * FROM audit WHERE target = ? ORDER BY id DESC LIMIT ?").all(target, limit) as unknown as AuditEntry[];
    return this.db.prepare("SELECT * FROM audit ORDER BY id DESC LIMIT ?").all(limit) as unknown as AuditEntry[];
  }

  isCancelled(id: string): boolean {
    return !!(this.db.prepare("SELECT cancel FROM work WHERE id = ?").get(id) as { cancel: number } | undefined)?.cancel;
  }

  active<P = Record<string, unknown>>(kind: WorkKind): WorkItem<P>[] {
    return (this.db.prepare("SELECT * FROM work WHERE kind = ? AND terminal = 0 ORDER BY seq").all(kind) as Row[]).map((r) => toItem<P>(r));
  }

  latest<P = Record<string, unknown>>(kind: WorkKind, ref: string): WorkItem<P> | undefined {
    const r = this.db.prepare("SELECT * FROM work WHERE kind = ? AND ref = ? ORDER BY seq DESC LIMIT 1").get(kind, ref) as Row | undefined;
    return r ? toItem<P>(r) : undefined;
  }

  /** 某项工作还有多少副作用尚未投递落定。 */
  pendingEffects(parent: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM work WHERE kind = 'effect' AND ref = ? AND terminal = 0").get(parent) as { n: number }).n;
  }

  /** 有效租约数（含其他进程持有的），用于全局并发上限。 */
  leasedCount(kind: WorkKind): number {
    return (
      this.db.prepare("SELECT COUNT(*) AS n FROM work WHERE kind = ? AND terminal = 0 AND lease_until >= ?").get(kind, Date.now()) as { n: number }
    ).n;
  }

  /** 清掉确定已死的持有者的租约，让工作立即可被重新领取（不必等租约过期）。 */
  reapDeadOwners(): number {
    const owners = this.db
      .prepare("SELECT DISTINCT lease_owner FROM work WHERE terminal = 0 AND lease_until >= ? AND lease_owner != ''")
      .all(Date.now()) as { lease_owner: string }[];
    let n = 0;
    for (const { lease_owner } of owners) {
      if (!isDeadOwner(lease_owner, this.owner)) continue;
      n += Number(this.db.prepare("UPDATE work SET lease_until = 0 WHERE lease_owner = ? AND terminal = 0").run(lease_owner).changes);
    }
    return n;
  }

  // ── 步骤审计：每次 harness / 校验命令的执行都记一条 ──

  startStep(s: { work_id: string; name: string; harness?: string; log?: string }): number {
    const r = this.db
      .prepare("INSERT INTO steps (work_id, name, harness, status, owner, log, started) VALUES (?, ?, ?, 'running', ?, ?, ?)")
      .run(s.work_id, s.name, s.harness ?? "", this.owner, s.log ?? "", Date.now());
    return Number(r.lastInsertRowid);
  }

  setStepPid(id: number, pid: number): void {
    this.db.prepare("UPDATE steps SET pid = ? WHERE id = ?").run(pid, id);
  }

  /** 登记本步骤使用的外部 agent 会话（JSON）。 */
  setStepSession(id: number, session: string): void {
    this.db.prepare("UPDATE steps SET session = ? WHERE id = ?").run(session, id);
  }

  endStep(id: number, status: "ok" | "failed", summary: string): void {
    this.db
      .prepare("UPDATE steps SET status = ?, summary = ?, ended = ?, duration_ms = ? - started WHERE id = ? AND status = 'running'")
      .run(status, summary, Date.now(), Date.now(), id);
  }

  /** 记录一步的用量（token 与费用；拿不到时保持 0），并同步 upsert 到全域 usage_records。 */
  setStepUsage(
    id: number,
    u: { tokens_in?: number; tokens_out?: number; cost_usd?: number },
    meta?: { workKind?: string; workRef?: string; workSummary?: string },
  ): void {
    const tin = u.tokens_in ?? 0;
    const tout = u.tokens_out ?? 0;
    const cost = u.cost_usd ?? 0;
    this.db
      .prepare("UPDATE steps SET tokens_in = ?, tokens_out = ?, cost_usd = ? WHERE id = ?")
      .run(tin, tout, cost, id);
    const s = this.step(id);
    if (!s || !s.harness) return;
    const w = this.get<{ summary?: string }>(s.work_id);
    const existing = this.db
      .prepare("SELECT id FROM usage_records WHERE step_id = ? AND work_id = ? LIMIT 1")
      .get(id, s.work_id) as { id: number } | undefined;
    if (existing) {
      this.db
        .prepare("UPDATE usage_records SET tokens_in = ?, tokens_out = ?, cost_usd = ?, duration_ms = MAX(duration_ms, ?) WHERE id = ?")
        .run(tin, tout, cost, s.duration_ms || (s.ended ? Math.max(0, s.ended - s.started) : 0), existing.id);
    } else {
      this.recordUsageRow({
        work_id: s.work_id,
        work_kind: meta?.workKind ?? w?.kind ?? "",
        work_ref: meta?.workRef ?? w?.ref ?? "",
        work_summary: meta?.workSummary ?? (typeof w?.payload?.summary === "string" ? w.payload.summary : ""),
        step_id: id,
        step_name: s.name,
        harness: s.harness,
        tokens_in: tin,
        tokens_out: tout,
        cost_usd: cost,
        duration_ms: s.duration_ms || (s.ended ? Math.max(0, s.ended - s.started) : 0),
        at: s.started,
      });
    }
  }

  /** 写入一条全域反范式用量记录（供 avatar / workflow / context 三库 AgentRunner 统一记账，无需跨库 JOIN）。 */
  recordUsageRow(rec: {
    work_id: string;
    work_kind?: string;
    work_ref?: string;
    work_summary?: string;
    step_id?: number;
    step_name?: string;
    harness: string;
    tokens_in?: number;
    tokens_out?: number;
    cost_usd?: number;
    duration_ms?: number;
    at?: number;
  }): number {
    const r = this.db
      .prepare(
        `INSERT INTO usage_records
           (work_id, work_kind, work_ref, work_summary, step_id, step_name, harness, tokens_in, tokens_out, cost_usd, duration_ms, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.work_id,
        rec.work_kind ?? "",
        rec.work_ref ?? "",
        rec.work_summary ?? "",
        rec.step_id ?? null,
        rec.step_name ?? "",
        rec.harness,
        rec.tokens_in ?? 0,
        rec.tokens_out ?? 0,
        rec.cost_usd ?? 0,
        rec.duration_ms ?? 0,
        rec.at ?? Date.now(),
      );
    return Number(r.lastInsertRowid);
  }

  /** 一组工作（如同一 ref 下的历次派单）累计花费（优先查全域 usage_records）。 */
  usageCostOf(workIds: string[]): number {
    if (!workIds.length) return 0;
    const r = this.db
      .prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS c FROM usage_records WHERE work_id IN (${workIds.map(() => "?").join(",")})`)
      .get(...workIds) as { c: number };
    return r.c;
  }

  /** 按 work_kind + work_ref 合计累计花费（支持跨库 dispatch per_task_usd 预算守卫）。 */
  usageCostOfRef(kind: string, ref: string): number {
    if (!ref) return 0;
    const r = this.db
      .prepare("SELECT COALESCE(SUM(cost_usd), 0) AS c FROM usage_records WHERE work_kind = ? AND work_ref = ?")
      .get(kind, ref) as { c: number };
    return r.c;
  }

  /** 时间段内的全域总花费（横跨 avatar / workflow / context 三库）。 */
  usageCostSince(since: number): number {
    return (this.db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS c FROM usage_records WHERE at >= ?").get(since) as { c: number }).c;
  }

  step(id: number): Step | undefined {
    return this.db.prepare("SELECT * FROM steps WHERE id = ?").get(id) as unknown as Step | undefined;
  }

  /** 一组工作（如同一 ref 下的历次派单）累计花费。 */
  costOf(workIds: string[]): number {
    if (!workIds.length) return 0;
    const r = this.db
      .prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS c FROM steps WHERE work_id IN (${workIds.map(() => "?").join(",")})`)
      .get(...workIds) as { c: number };
    return r.c;
  }

  /** 时间段内的总花费。 */
  costSince(since: number): number {
    return (this.db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS c FROM steps WHERE started >= ?").get(since) as { c: number }).c;
  }

  /** 接管一项工作时，把前任遗留的 running 步骤标为中断并返回（调用方据此清理遗留进程组）。 */
  interruptSteps(workId: string): Step[] {
    const rows = this.db
      .prepare("SELECT * FROM steps WHERE work_id = ? AND status = 'running' AND owner != ?")
      .all(workId, this.owner) as unknown as Step[];
    if (rows.length)
      this.db
        .prepare("UPDATE steps SET status = 'interrupted', ended = ?, summary = '执行者中断' WHERE work_id = ? AND status = 'running' AND owner != ?")
        .run(Date.now(), workId, this.owner);
    return rows;
  }

  steps(workId: string): Step[] {
    return this.db.prepare("SELECT * FROM steps WHERE work_id = ? ORDER BY id").all(workId) as unknown as Step[];
  }

  // ── 汇总与清理 ──

  recent(kinds: WorkKind[], since: number): WorkItem[] {
    const q = `SELECT * FROM work WHERE kind IN (${kinds.map(() => "?").join(",")}) AND (terminal = 0 OR updated >= ?) ORDER BY updated`;
    return (this.db.prepare(q).all(...kinds, since) as Row[]).map((r) => toItem(r));
  }

  /** 失败落定（dead/errored）的数量，按种类。 */
  failuresSince(since: number): Record<string, number> {
    const rows = this.db
      .prepare("SELECT kind, COUNT(*) AS n FROM work WHERE terminal = 1 AND state IN ('dead', 'errored') AND updated >= ? GROUP BY kind")
      .all(since) as { kind: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.kind, r.n]));
  }

  prune(days = 30): void {
    const cutoff = Date.now() - days * 86_400_000;
    this.tx(() => {
      this.db.prepare("DELETE FROM steps WHERE work_id IN (SELECT id FROM work WHERE terminal = 1 AND updated < ?)").run(cutoff);
      this.db.prepare("DELETE FROM work WHERE terminal = 1 AND updated < ?").run(cutoff);
    });
  }
}
