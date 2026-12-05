import type { NotificationSink, WorkflowHandler, WorkflowWorkItem, WorkflowWorkKind } from "../types.ts";
import { WorkflowAborted } from "../types.ts";
import { WorkflowLeaseLost, type WorkflowDatabase } from "./store.ts";
import { errMsg, log } from "./util.ts";

export interface WorkflowEngineOpts {
  leaseMs: number;
  retryBaseMs: number;
  retryMaxMs: number;
  tickMs: number;
  globalLimit?: Partial<Record<WorkflowWorkKind, number>>;
  sink?: NotificationSink;
}

interface Running {
  item: WorkflowWorkItem;
  ctrl: AbortController;
  promise: Promise<void>;
}

/**
 * 独立工作流轻量调度引擎：
 *   - 显式 `started` 守卫：未调用 `start()` 时 `kick()` 为空操作（CLI 仅入队命令绝不抢领执行）；
 *   - `start()` 与 `drain()` 均维持周期心跳续约与取消中止检测；
 *   - 接管重入前 reap 已死 owner 并终止前任同机孤儿进程组；
 *   - `attempts > maxAttempts` 入口即落终态，杜绝丢租约无限循环。
 */
export class WorkflowEngine {
  db: WorkflowDatabase;
  opts: WorkflowEngineOpts;
  private handlers = new Map<WorkflowWorkKind, WorkflowHandler<never>>();
  private running = new Map<string, Running>();
  private timer?: NodeJS.Timeout;
  private beat?: NodeJS.Timeout;
  private started = false;
  private stopping = false;
  private ticking = false;
  private again = false;
  private lastReapAt = 0;

  constructor(db: WorkflowDatabase, opts: WorkflowEngineOpts) {
    this.db = db;
    this.opts = opts;
  }

  register<P>(h: WorkflowHandler<P>): void {
    this.handlers.set(h.kind, h as unknown as WorkflowHandler<never>);
  }

  setGlobalLimit(kind: WorkflowWorkKind, limit: number): void {
    this.opts.globalLimit = { ...this.opts.globalLimit, [kind]: limit };
  }

  private heartbeatIntervalMs(): number {
    return Math.max(200, Math.min(30_000, Math.floor(this.opts.leaseMs / 3)));
  }

  start(): void {
    if (this.started) return;
    this.stopping = false;
    this.started = true;
    this.reapIfDue(true);
    this.timer = setInterval(() => this.kick(), this.opts.tickMs);
    this.beat = setInterval(() => this.heartbeat(), this.heartbeatIntervalMs());
    this.timer.unref?.();
    this.beat.unref?.();
    this.kick();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.started = false;
    if (this.timer) clearInterval(this.timer);
    if (this.beat) clearInterval(this.beat);
    this.timer = undefined;
    this.beat = undefined;
    for (const r of this.running.values()) r.ctrl.abort("stopping");
    await Promise.allSettled([...this.running.values()].map((r) => r.promise));
    await this.db
      .flushOutbox(this.opts.sink, { retryBaseMs: this.opts.retryBaseMs, retryMaxMs: this.opts.retryMaxMs })
      .catch(() => undefined);
  }

  kick(): void {
    if (!this.started || this.stopping) return;
    if (this.ticking) {
      this.again = true;
      return;
    }
    this.ticking = true;
    void (async () => {
      try {
        do {
          this.again = false;
          this.reapIfDue(false);
          this.fill();
          await this.db
            .flushOutbox(this.opts.sink, { retryBaseMs: this.opts.retryBaseMs, retryMaxMs: this.opts.retryMaxMs })
            .catch((e) => log("warn", "wf_outbox 投递失败", { err: errMsg(e) }));
        } while (this.again && this.started && !this.stopping);
      } finally {
        this.ticking = false;
      }
    })();
  }

  /** 单次排空指定种类（托管临时心跳续约，结束后自动清理，且不触发未指定的其他种类）。 */
  async drain(kinds?: WorkflowWorkKind[]): Promise<void> {
    const filter = kinds ? new Set(kinds) : undefined;
    this.reapIfDue(true);
    const tempBeat = this.beat ? undefined : setInterval(() => this.heartbeat(), this.heartbeatIntervalMs());
    tempBeat?.unref?.();
    try {
      for (;;) {
        this.reapIfDue(false);
        this.fill(filter);
        const active = [...this.running.values()].filter((r) => !filter || filter.has(r.item.kind as WorkflowWorkKind));
        if (!active.length) break;
        await Promise.allSettled(active.map((r) => r.promise));
      }
      await this.db.flushOutbox(this.opts.sink, { retryBaseMs: this.opts.retryBaseMs, retryMaxMs: this.opts.retryMaxMs });
    } finally {
      if (tempBeat) clearInterval(tempBeat);
    }
  }

  private reapIfDue(force: boolean): void {
    const now = Date.now();
    if (!force && now - this.lastReapAt < 5_000) return;
    this.lastReapAt = now;
    this.db.reapDeadOwners();
  }

  private heartbeat(): void {
    for (const [id, r] of this.running) {
      if (this.db.isCancelled(id)) {
        r.ctrl.abort("cancelled");
        continue;
      }
      if (!this.db.renew(id, this.opts.leaseMs)) {
        r.ctrl.abort("lease_lost");
      }
    }
  }

  private fill(filter?: Set<WorkflowWorkKind>): void {
    for (const [kind, handler] of this.handlers) {
      if (filter && !filter.has(kind)) continue;
      let local = 0;
      for (const r of this.running.values()) if (r.item.kind === kind) local++;
      const globalCap = this.opts.globalLimit?.[kind];
      while (local < handler.concurrency && !this.stopping) {
        if (globalCap !== undefined && this.db.leasedCount(kind) >= globalCap) break;
        const item = this.db.claim(kind, this.opts.leaseMs);
        if (!item) break;
        local++;
        const ctrl = new AbortController();
        const promise = this.runOne(handler, item, ctrl)
          .catch((err) => log("error", "workflow 引擎未预期异常", { id: item.id, err: errMsg(err) }))
          .finally(() => {
            this.running.delete(item.id);
            if (this.started && !this.stopping) this.kick();
          });
        this.running.set(item.id, { item, ctrl, promise });
      }
    }
  }

  private async exhaust(handler: WorkflowHandler<never>, item: WorkflowWorkItem, lastError: string): Promise<void> {
    if (handler.beforeExhausted) {
      try {
        await handler.beforeExhausted(item as never);
      } catch (be) {
        log("warn", "workflow beforeExhausted 失败", { id: item.id, err: errMsg(be) });
      }
    }
    const refreshed = this.db.getWork(item.id);
    if (!refreshed || refreshed.terminal || refreshed.lease_owner !== this.db.owner) return;
    try {
      this.db.transitionWith(refreshed, () => {
        const ex = handler.onExhausted(refreshed as never, lastError);
        return {
          patch: { ...ex.patch, terminal: true, error: ex.patch.error ?? lastError },
          effects: ex.effects ?? [],
        };
      });
    } catch (e) {
      if (e instanceof WorkflowLeaseLost) {
        log("warn", "workflow 落终态前失去租约，放弃写入", { id: item.id });
        return;
      }
      throw e;
    }
  }

  private async runOne(handler: WorkflowHandler<never>, item: WorkflowWorkItem, ctrl: AbortController): Promise<void> {
    // 清理前任崩溃/失租遗留的同机孤儿进程组，防止并发改写同一 worktree
    this.db.interruptOrphanSteps(item.id);

    // 崩溃/失租重启后若已超过尝试上限，直接落终态（避免多跑一轮或无限循环）
    if (item.attempts > handler.maxAttempts && !this.db.isCancelled(item.id)) {
      await this.exhaust(handler, item, item.error || `超过最大尝试次数（${handler.maxAttempts}）`);
      return;
    }

    try {
      await handler.run(item as never, {
        signal: ctrl.signal,
        attempt: item.attempts,
        maxAttempts: handler.maxAttempts,
      });
      const latest = this.db.getWork(item.id);
      if (latest && !latest.terminal && latest.lease_owner === this.db.owner) {
        this.db.release(item.id, { refund: true });
      }
    } catch (e) {
      if (e instanceof WorkflowLeaseLost) return;
      const aborted = ctrl.signal.aborted || e instanceof WorkflowAborted;
      const latest = this.db.getWork(item.id);
      if (!latest || latest.terminal) return;
      if (aborted) {
        if (this.stopping) {
          this.db.release(item.id, { nextAt: 0, refund: handler.refundOnStop !== false });
        } else if (this.db.isCancelled(item.id)) {
          this.db.release(item.id, { nextAt: 0, refund: true });
        }
        // lease_lost 等其他中止：绝不释放/重试/调 beforeExhausted，交由新持有者处理
        return;
      }
      const msg = errMsg(e);
      if (latest.attempts >= handler.maxAttempts) {
        await this.exhaust(handler, latest, msg);
        return;
      }
      const delay = Math.min(this.opts.retryBaseMs * Math.pow(2, Math.max(0, latest.attempts - 1)), this.opts.retryMaxMs);
      this.db.release(item.id, { nextAt: Date.now() + delay, error: msg });
    }
  }
}
