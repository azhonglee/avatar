import type { BusEvents } from "./bus.ts";
import type { Ctx } from "./engine.ts";
import type { NotifyKind, WorkItem } from "./ledger.ts";
import type { DoctorCheck, DoctorReport, SettingsUpdateResult, SettingsView, UsageSummary } from "./platform-types.ts";

export interface CardRenderContext {
  harnesses: string[];
  consoleBase: string;
  consoleTicket?: string;
  formatConsoleLink?: (targetPath: string) => string;
  timezone: string;
  notice?: string;
}

export interface FailureCardDescriptor {
  title: string;
  detail: string;
  impact: string;
}

/**
 * 可选平台与壳层扩展点。
 * 业务域间通信统一走 app.sync（src/sync.ts）；事件/路由/体检/CLI/守护进程生命周期统一走 app.{events,routes,doctor,cli,daemon,effects}。
 * 本文件绝不导入任何业务域类型或 src/api/types.ts。
 */
export interface Extensions {
  usage?: {
    summary(days: number): UsageSummary;
    /** 派单运行 harness 前的预算检查，返回非空字符串表示暂停 */
    checkDispatchBudget(item: Pick<WorkItem, "id" | "ref">, now?: number): string | undefined;
    /** 查询一组 work_id 的累计美元花费（来自 avatar.db.usage_records） */
    costOf(workIds: string[]): number;
  };
  settings?: {
    get(): SettingsView;
    put(patch: Record<string, unknown>): Promise<SettingsUpdateResult>;
  };
  doctor?: {
    run(): Promise<DoctorReport>;
  };
  /** 个人 Web 网关接入与状态探测（由任务交付域注册，避免 setup.ts 反向导入 src/delivery/*） */
  personalWebSetup?: {
    run(opts?: {
      gatewayConfig?: string;
      socket?: string;
      url?: string;
      readTokenFile?: string;
      noReply?: boolean;
      env?: NodeJS.ProcessEnv;
    }): Promise<{ configChanged: boolean; endpointLabel: string; envFile: string; warnings: string[] }>;
    inspect(opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<{
      personalWeb: Pick<DoctorCheck, "status" | "detail" | "fix">;
      boundary: Pick<DoctorCheck, "status" | "detail" | "fix">;
    }>;
  };
  cards?: {
    /** 处理 card.action.trigger 事件（经 inbox 投递，可重试；需幂等） */
    onAction(ev: Record<string, unknown>, ctx: Ctx): Promise<void>;
    /** 渲染引导握手测试卡 JSON（schema 2.0），用于在飞书端验证长连接与 card.action.trigger 回调 */
    setupHandshakeCard(nonce: string, verifiedAt?: number): Record<string, unknown>;
    /** 生成基础渲染上下文 */
    ctx(notice?: string): CardRenderContext;
    /** 立即发出或更新指定 key 的飞书卡片 */
    emit(key: string, card: Record<string, unknown>, kind?: NotifyKind, dedupeKey?: string): void;
    /** 去抖调度同一张卡片的刷新 */
    schedule(key: string, fn: () => unknown): void;
    /** 立即渲染指定卡片（失败时退回去抖重试一次） */
    now(key: string, fn: () => void): void;
    /** 取消挂起的去抖刷新 */
    cancel(key: string): void;
    /** 注册业务域卡片类型：按钮操作后用 render 原地刷新；表单兜底时用 target 补操作对象 */
    register(
      type: string,
      render: (id: string, notice: string, cmd: string, args: Record<string, unknown>, res: { ok: boolean; message: string; target: string }) => void,
      target?: (id: string) => Record<string, unknown>,
    ): void;
    /** 回调值未携带 card 字段时，按命令和参数反推应刷新的卡片 key */
    registerKeyResolver(fn: (cmd: string, args: Record<string, unknown>) => string | undefined): void;
    /** 注册命令在卡片提示中的中文展示名 */
    registerCommandLabels(labels: Record<string, string>): void;
    /** 注册事件在失败告警卡中的中文展示名 */
    registerEventLabels(labels: Record<string, string>): void;
    /** 注册特定 work kind 的失败告警卡片文案构造器 */
    registerFailureFormatter(kind: string, fn: (w: WorkItem) => FailureCardDescriptor | undefined): void;
    /** 注册账本变更监听器（供交付域等自行驱动派单卡片刷新） */
    registerWorkWatcher(fn: (e: BusEvents["work.changed"]) => void): void;
    /** 注册旧卡片失效判定（替代内核直接查询 dispatch 账本） */
    registerLegacyCardChecker(fn: (info: { cmd: string; key?: string }) => boolean): void;
  };
}
