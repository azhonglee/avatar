import type { HarnessResult } from "./harness.ts";
import type {
  AccessContext,
  BrainSnapshotRequest,
  BrainSnapshotResult,
  ContextStatusSnapshot,
  ConvDenyRules,
  DelegateItemRequest,
  DelegateItemResult,
  DeliveryCapabilities,
  DeliveryLifecycleEvent,
  KbSearchOpts,
  KbSearchResult,
  KbSyncResult,
  ProposeKbEntryRequest,
  ProposeKbEntryResult,
  RecordConvAliasRequest,
} from "./sync-types.ts";
import { errMsg, log } from "./util.ts";

export type * from "./sync-types.ts";

/**
 * 唯一跨域契约（左域「工作上下文」 ↔ 右域「任务交付」）。
 *
 * 设计原则：
 *   1. 传事实、不传结论（AccessContext）：可见性与权限一律由数据所有方（context）自主判定；
 *   2. 逐方法显式降级语义：只读检索/快照降级为空；安全拦截类（isConvDenied）永远 fail-closed；
 *   3. 幂等委托（ref = "ctx:" + item_id）与单调递增修订号（rev）防止重复派单和乱序覆盖；
 *   4. 防提示注入写回通道：personal_web 路径硬拒绝写回知识库，其余路径生成待确认草稿。
 */

export interface RunBrainSessionOpts<T> {
  harness: string;
  stateless?: boolean;
  signal?: AbortSignal;
  invoke: (ctx: {
    isResume: boolean;
    resumeSessionId?: string;
    keepSession: boolean;
    lastOverviewHash: string;
    lastProjectHash: string;
  }) => Promise<HarnessResult>;
  parse: (r: HarnessResult) => T;
  sessionHashes?: () => { overviewHash?: string; projectHash?: string };
  canFallback?: (r: HarnessResult, err: string, elapsedMs: number) => boolean;
}

export interface RunBrainSessionResult<T> {
  value: T;
  result: HarnessResult;
  resumed: boolean;
  rotated: boolean;
}

export interface ContextSyncProvider {
  kbSearch?(access: AccessContext, query: string, opts?: KbSearchOpts): Promise<KbSearchResult>;
  brainSnapshot?(access: AccessContext, req: BrainSnapshotRequest): BrainSnapshotResult;
  runBrainSession?<T>(access: AccessContext, opts: RunBrainSessionOpts<T>): Promise<RunBrainSessionResult<T>>;
  isConvDenied?(convIds: string[], convName: string, chatNameResolved: boolean): boolean;
  convDenyRules?(): ConvDenyRules;
  proposeKbEntry?(access: AccessContext, req: ProposeKbEntryRequest): Promise<ProposeKbEntryResult>;
  recordConvAlias?(req: RecordConvAliasRequest): void;
  lookupConvAlias?(kind: "chat" | "chat_name" | "actor" | "open_group_name", id: string): string;
  clearConvAliases?(): void;
  contextStatus?(): ContextStatusSnapshot;
  syncKb?(project?: string): Promise<KbSyncResult>;
  createKbDoc?(req: { category: string; title: string; markdown: string; filename?: string; project?: string; rescan?: boolean }): Promise<string>;
  refreshContext?(): void;
}

export interface DeliverySyncProvider {
  capabilities(): DeliveryCapabilities;
  delegateItem(req: DelegateItemRequest): Promise<DelegateItemResult>;
  statusOf(dispatchId: string): DeliveryLifecycleEvent | undefined;
}

const EMPTY_KB: KbSearchResult = { text: "", hits: [] };
const EMPTY_BRAIN: BrainSnapshotResult = {
  globalOverview: "",
  projectContext: "",
  matchedProjectName: "",
  matchedProjectId: "",
};
const EMPTY_CAPABILITIES: DeliveryCapabilities = {
  enabled: false,
  harnesses: [],
  defaultHarness: "",
  repos: [],
};

export class DomainSync {
  private ctx?: ContextSyncProvider;
  private dlv?: DeliverySyncProvider;
  private fallbackDeny?: (convIds: string[], convName: string, chatNameResolved: boolean) => boolean;
  private lifecycleListeners = new Set<(ev: DeliveryLifecycleEvent) => void>();

  registerContextProvider(provider: ContextSyncProvider): void {
    this.ctx = provider;
  }

  registerDeliveryProvider(provider: DeliverySyncProvider): void {
    this.dlv = provider;
  }

  /** 模式 2（左域关闭）时仍由交付域注册本地 deny_chats 兜底检查，确保 isConvDenied 永远 fail-closed */
  registerFallbackConvDeny(fn: (convIds: string[], convName: string, chatNameResolved: boolean) => boolean): void {
    this.fallbackDeny = fn;
  }

  hasContext(): boolean {
    return Boolean(this.ctx?.contextStatus?.().enabled);
  }

  hasDelivery(): boolean {
    return !!this.dlv;
  }

  // ───────── 左 → 右（消费工作上下文 / 知识库 / 安全拦截） ─────────

  async kbSearch(access: AccessContext, query: string, opts?: KbSearchOpts): Promise<KbSearchResult> {
    if (!this.ctx?.kbSearch) return EMPTY_KB;
    try {
      return await this.ctx.kbSearch(access, query, opts);
    } catch (e) {
      log("warn", "跨域知识库检索失败，降级为空", { channel: access.channel, err: errMsg(e) });
      return EMPTY_KB;
    }
  }

  brainSnapshot(access: AccessContext, req: BrainSnapshotRequest): BrainSnapshotResult {
    if (!this.ctx?.brainSnapshot) return EMPTY_BRAIN;
    try {
      return this.ctx.brainSnapshot(access, req);
    } catch (e) {
      log("warn", "跨域大脑快照获取失败，降级为空", { channel: access.channel, err: errMsg(e) });
      return EMPTY_BRAIN;
    }
  }

  async runBrainSession<T>(access: AccessContext, opts: RunBrainSessionOpts<T>): Promise<RunBrainSessionResult<T>> {
    if (this.ctx?.runBrainSession) {
      return await this.ctx.runBrainSession(access, opts);
    }
    const result = await opts.invoke({
      isResume: false,
      keepSession: false,
      lastOverviewHash: "",
      lastProjectHash: "",
    });
    return { value: opts.parse(result), result, resumed: false, rotated: false };
  }

  /**
   * 安全拦截类：永远 Fail-Closed。
   * 同时检查交付域本地 deny_chats 兜底规则与工作上下文排除/静音规则；
   * 任意一侧返回 true 或抛异常均返回 true（拒绝放行）。
   */
  isConvDenied(convIds: string[], convName: string, chatNameResolved: boolean): boolean {
    try {
      if (this.fallbackDeny && this.fallbackDeny(convIds, convName, chatNameResolved)) return true;
    } catch (e) {
      log("warn", "本地会话排除检查异常，按 fail-closed 拒绝", { convName, err: errMsg(e) });
      return true;
    }
    if (this.ctx?.isConvDenied) {
      try {
        if (this.ctx.isConvDenied(convIds, convName, chatNameResolved)) return true;
      } catch (e) {
        log("warn", "工作上下文会话排除检查异常，按 fail-closed 拒绝", { convName, err: errMsg(e) });
        return true;
      }
    } else if (!this.fallbackDeny && !chatNameResolved) {
      return true;
    }
    return false;
  }

  convDenyRules(): ConvDenyRules {
    if (!this.ctx?.convDenyRules) return { rules: [], exactNames: [] };
    try {
      return this.ctx.convDenyRules();
    } catch (e) {
      log("warn", "获取工作上下文会话排除规则失败", { err: errMsg(e) });
      return { rules: [], exactNames: [] };
    }
  }

  lookupConvAlias(kind: "chat" | "chat_name" | "actor" | "open_group_name", id: string): string {
    if (!this.ctx?.lookupConvAlias || !id.trim()) return "";
    try {
      return this.ctx.lookupConvAlias(kind, id);
    } catch {
      return "";
    }
  }

  contextStatus(): ContextStatusSnapshot {
    try {
      return this.ctx?.contextStatus?.() ?? { enabled: false, last_cycle: null, running: false };
    } catch {
      return { enabled: false, last_cycle: null, running: false };
    }
  }

  async syncKb(project?: string): Promise<KbSyncResult> {
    if (!this.ctx?.syncKb) return { skipped: true, reason: "工作上下文知识库未启用", written: [], unchanged: 0, removed: 0, rescanned: false };
    return await this.ctx.syncKb(project);
  }

  async createKbDoc(req: { category: string; title: string; markdown: string; filename?: string; project?: string; rescan?: boolean }): Promise<string> {
    if (!this.ctx?.createKbDoc) throw new Error("知识库模块未初始化");
    return await this.ctx.createKbDoc(req);
  }

  refreshContext(): void {
    try {
      this.ctx?.refreshContext?.();
    } catch (e) {
      log("warn", "触发工作上下文刷新失败", { err: errMsg(e) });
    }
  }

  // ───────── 右 → 左（委托派单 / 生命周期同步 / 知识写回 / 别名同步） ─────────

  deliveryCapabilities(): DeliveryCapabilities {
    if (!this.dlv) return EMPTY_CAPABILITIES;
    try {
      return this.dlv.capabilities();
    } catch (e) {
      log("warn", "获取交付域能力失败，降级为空", { err: errMsg(e) });
      return EMPTY_CAPABILITIES;
    }
  }

  async delegateItem(req: DelegateItemRequest): Promise<DelegateItemResult> {
    if (!this.dlv) return { ok: false, code: "unavailable", message: "任务交付域未启用" };
    try {
      return await this.dlv.delegateItem(req);
    } catch (e) {
      log("warn", "委托事项到交付域失败", { item_id: req.source_ref.item_id, err: errMsg(e) });
      return { ok: false, code: "internal", message: errMsg(e) };
    }
  }

  onDeliveryLifecycle(cb: (ev: DeliveryLifecycleEvent) => void): () => void {
    this.lifecycleListeners.add(cb);
    return () => {
      this.lifecycleListeners.delete(cb);
    };
  }

  emitDeliveryLifecycle(ev: DeliveryLifecycleEvent): void {
    for (const cb of [...this.lifecycleListeners]) {
      try {
        cb(ev);
      } catch (e) {
        log("warn", "交付生命周期监听处理失败", { dispatchId: ev.dispatchId, rev: ev.rev, err: errMsg(e) });
      }
    }
  }

  deliveryStatusOf(dispatchId: string): DeliveryLifecycleEvent | undefined {
    if (!this.dlv) return undefined;
    try {
      return this.dlv.statusOf(dispatchId);
    } catch (e) {
      log("warn", "对账查询交付状态失败", { dispatchId, err: errMsg(e) });
      return undefined;
    }
  }

  async proposeKbEntry(access: AccessContext, req: ProposeKbEntryRequest): Promise<ProposeKbEntryResult> {
    if (access.channel === "personal_web") {
      return { ok: false, code: "forbidden", message: "个人 Web 代答路径禁止写回知识库（防提示注入）" };
    }
    if (!this.ctx?.proposeKbEntry) {
      return { ok: false, code: "unavailable", message: "工作上下文域未启用" };
    }
    try {
      return await this.ctx.proposeKbEntry(access, req);
    } catch (e) {
      log("warn", "知识沉淀提案失败", { title: req.title, err: errMsg(e) });
      return { ok: false, code: "internal", message: errMsg(e) };
    }
  }

  recordConvAlias(req: RecordConvAliasRequest): void {
    if (!this.ctx?.recordConvAlias) return;
    try {
      this.ctx.recordConvAlias(req);
    } catch (e) {
      log("warn", "记录会话别名失败", { chatId: req.chatId, err: errMsg(e) });
    }
  }

  clearConvAliases(): void {
    if (!this.ctx?.clearConvAliases) return;
    try {
      this.ctx.clearConvAliases();
    } catch (e) {
      log("warn", "清理会话别名失败", { err: errMsg(e) });
    }
  }
}
