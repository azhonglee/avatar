import type { Ctx } from "./engine.ts";
import type { Subscription } from "../../../packages/feishu/src/official/index.ts";
import type { AuditEntry, Effect, WorkItem, WorkKind } from "./ledger.ts";
import type { DoctorCheck, SetupEventChecklistItem } from "./platform-types.ts";
import { log } from "./util.ts";

/**
 * 极简内核插件注册表：
 * 让各业务域以声明式方式向共享内核注册事件处理器、Web 路由、体检项、CLI 子命令与守护进程生命周期，
 * 避免内核源码里硬编码业务域分支或反向导入业务域。
 */

// ───────── 开放平台事件与对话注册表 ─────────

export type EventDispatchFn = (
  ev: Record<string, unknown>,
  ctx: Ctx,
  item: WorkItem<Record<string, unknown>>,
) => Promise<void>;

export interface ChatDispatchHandler {
  run: (item: WorkItem<Record<string, unknown>>, ctx: Ctx) => Promise<Effect[] | void>;
  onExhausted?: (item: WorkItem<Record<string, unknown>>, err: string) => void;
}

export class EventRegistry {
  private subs = new Map<string, Subscription>();
  private handlers = new Map<string, EventDispatchFn[]>();
  private chats = new Map<string, ChatDispatchHandler>();
  private labels = new Map<string, string>();

  setLabel(key: string, label: string): void {
    this.labels.set(key, label);
  }

  label(key: string): string | undefined {
    return this.labels.get(key);
  }

  subscribe(sub: Subscription, fn: EventDispatchFn): void {
    this.subs.set(sub.key, sub);
    const list = this.handlers.get(sub.key) ?? [];
    list.push(fn);
    this.handlers.set(sub.key, list);
  }

  /** 仅声明需要开启开放平台长连接订阅（处理器已由内核或其他模块经 onEvent 注册） */
  addSubscription(sub: Subscription): void {
    this.subs.set(sub.key, sub);
  }

  /** 仅注册事件处理器（不强制开启订阅，如配置关闭时仍允许处理历史入队事件） */
  onEvent(key: string, fn: EventDispatchFn): void {
    const list = this.handlers.get(key) ?? [];
    list.push(fn);
    this.handlers.set(key, list);
  }

  subscriptions(): Subscription[] {
    return [...this.subs.values()];
  }

  async dispatch(item: WorkItem<Record<string, unknown>>, ctx: Ctx): Promise<boolean> {
    const list = this.handlers.get(item.ref);
    if (!list?.length) return false;
    for (const fn of list) {
      await fn(item.payload, ctx, item);
    }
    return true;
  }

  registerChat(ref: string, handler: ChatDispatchHandler): void {
    this.chats.set(ref, handler);
  }

  getChat(ref: string): ChatDispatchHandler | undefined {
    return this.chats.get(ref);
  }
}

// ───────── 控制台 HTTP 路由注册表 ─────────

export interface RouteRequest {
  method: string;
  seg: string[];
  url: URL;
  readJson: () => Promise<Record<string, unknown>>;
}

export interface RouteResponse {
  status?: number;
  body: unknown;
}

export type RouteHandler = (req: RouteRequest) => Promise<RouteResponse | undefined> | RouteResponse | undefined;

export class RouteRegistry {
  private entries: { method: string; prefix: string; handler: RouteHandler }[] = [];

  register(method: string, prefix: string, handler: RouteHandler): void {
    this.entries.push({ method: method.toUpperCase(), prefix, handler });
  }

  async dispatch(req: RouteRequest): Promise<RouteResponse | undefined> {
    const m = req.method.toUpperCase();
    const prefix = req.seg[0] ?? "";
    for (const e of this.entries) {
      if ((e.method === m || e.method === "*") && e.prefix === prefix) {
        const res = await e.handler(req);
        if (res !== undefined) return res;
      }
    }
    return undefined;
  }
}

// ───────── 体检注册表 ─────────

export type DoctorCheckResult = Omit<DoctorCheck, "id" | "title"> & { title?: string };

export interface DoctorCheckDef {
  id: string;
  title: string;
  run: () => Promise<DoctorCheckResult>;
}

export interface DoctorProviderContext {
  env: NodeJS.ProcessEnv;
  home: string;
  now: () => number;
  cmdTimeout: number;
  probe: (bin: string, args?: string[]) => Promise<{ path: string; version: string }>;
}

export type DoctorCheckProvider = (ctx: DoctorProviderContext) => DoctorCheckDef[];

export class DoctorRegistry {
  private checkProviders: DoctorCheckProvider[] = [];
  private checklistProviders: (() => SetupEventChecklistItem[])[] = [];

  addProvider(fn: DoctorCheckProvider): void {
    this.checkProviders.push(fn);
  }

  addEventChecklist(fn: () => SetupEventChecklistItem[]): void {
    this.checklistProviders.push(fn);
  }

  collect(ctx: DoctorProviderContext): DoctorCheckDef[] {
    const out: DoctorCheckDef[] = [];
    for (const p of this.checkProviders) out.push(...p(ctx));
    return out;
  }

  extraChecklist(): SetupEventChecklistItem[] {
    const out: SetupEventChecklistItem[] = [];
    for (const p of this.checklistProviders) out.push(...p());
    return out;
  }
}

// ───────── CLI 子命令注册表 ─────────

export type CliCommandHandler = (args: string[]) => Promise<void>;

export class CliRegistry {
  private handlers = new Map<string, CliCommandHandler>();

  register(name: string, fn: CliCommandHandler): void {
    this.handlers.set(name, fn);
  }

  get(name: string): CliCommandHandler | undefined {
    return this.handlers.get(name);
  }
}

// ───────── 守护进程生命周期 / 初始化 / 特性标记注册表 ─────────

export interface Stoppable {
  stop(): void | Promise<void>;
}

export class DaemonRegistry {
  private preflights: (() => Promise<void> | void)[] = [];
  private inits: (() => Promise<string[] | void> | string[] | void)[] = [];
  private starters: (() => Stoppable | undefined)[] = [];
  private shutdowns: (() => Promise<void> | void)[] = [];
  private features = new Map<string, () => boolean>();

  addPreflight(fn: () => Promise<void> | void): void {
    this.preflights.push(fn);
  }

  addInit(fn: () => Promise<string[] | void> | string[] | void): void {
    this.inits.push(fn);
  }

  addService(fn: () => Stoppable | undefined): void {
    this.starters.push(fn);
  }

  addShutdown(fn: () => Promise<void> | void): void {
    this.shutdowns.push(fn);
  }

  setFeature(name: string, enabled: () => boolean): void {
    this.features.set(name, enabled);
  }

  hasFeature(name: string): boolean {
    const fn = this.features.get(name);
    return fn ? fn() : false;
  }

  async runPreflights(): Promise<void> {
    for (const fn of this.preflights) await fn();
  }

  async runInits(): Promise<string[]> {
    const notes: string[] = [];
    for (const fn of this.inits) {
      const out = await fn();
      if (Array.isArray(out)) notes.push(...out);
    }
    return notes;
  }

  startServices(): Stoppable[] {
    const started: Stoppable[] = [];
    for (const fn of this.starters) {
      try {
        const s = fn();
        if (s) started.push(s);
      } catch (e) {
        log("error", "启动域服务失败", { err: e instanceof Error ? e.message : String(e) });
        throw e;
      }
    }
    return started;
  }

  async runShutdowns(): Promise<void> {
    await Promise.allSettled(this.shutdowns.map((fn) => Promise.resolve(fn())));
  }
}

// ───────── 跨库只读聚合与控制注册表（零业务域反向导入，统一支撑三库健康/审计/状态/重试/SSE/关闭） ─────────

export interface DomainStoreAdapter {
  name: string;
  get?(id: string): WorkItem | undefined;
  revive?(id: string): boolean;
  acknowledge?(id: string): boolean;
  healthActive?(): WorkItem[];
  healthFailed?(sinceMs: number, limit: number): WorkItem[];
  recent?(kinds: WorkKind[], sinceMs: number): WorkItem[];
  auditLog?(limit: number, target?: string): AuditEntry[];
  /** 若该命令归属本域（如 dispatch.* / delivery.* / context.* / kb.*），写入本域审计表并返回 true。 */
  recordAudit?(row: { source: string; actor: string; command: string; target: string; args: unknown; ok: boolean; message: string }): boolean;
  maxUpdated?(): number;
  close?(): void;
}

export class DomainStoreRegistry {
  private adapters: DomainStoreAdapter[] = [];

  register(adapter: DomainStoreAdapter): void {
    this.adapters.push(adapter);
  }

  get(id: string): WorkItem | undefined {
    for (const a of this.adapters) {
      const w = a.get?.(id);
      if (w) return w;
    }
    return undefined;
  }

  revive(id: string): boolean {
    for (const a of this.adapters) {
      if (a.get?.(id)) return Boolean(a.revive?.(id));
    }
    return false;
  }

  acknowledge(id: string): boolean {
    for (const a of this.adapters) {
      if (a.get?.(id)) return Boolean(a.acknowledge?.(id));
    }
    return false;
  }

  healthActive(): WorkItem[] {
    return this.adapters.flatMap((a) => a.healthActive?.() ?? []);
  }

  healthFailed(sinceMs: number, limit: number): WorkItem[] {
    return this.adapters.flatMap((a) => a.healthFailed?.(sinceMs, limit) ?? []);
  }

  recent(kinds: WorkKind[], sinceMs: number): WorkItem[] {
    return this.adapters.flatMap((a) => a.recent?.(kinds, sinceMs) ?? []);
  }

  auditLog(limit: number, target?: string): AuditEntry[] {
    return this.adapters.flatMap((a) => a.auditLog?.(limit, target) ?? []);
  }

  recordAudit(row: { source: string; actor: string; command: string; target: string; args: unknown; ok: boolean; message: string }): boolean {
    for (const a of this.adapters) {
      if (a.recordAudit?.(row)) return true;
    }
    return false;
  }

  maxUpdated(): number {
    let m = 0;
    for (const a of this.adapters) {
      const v = a.maxUpdated?.() ?? 0;
      if (v > m) m = v;
    }
    return m;
  }

  closeAll(): void {
    for (const a of this.adapters) {
      try {
        a.close?.();
      } catch {
        // best-effort close
      }
    }
  }
}
