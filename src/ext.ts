import type { BusEvents } from "./bus.ts";
import type { Ctx } from "./engine.ts";
import type { DoctorReport, SettingsUpdateResult, SettingsView, UsageSummary } from "./platform-types.ts";

/**
 * 个人 Web 确认表情请求参数（Phase 3 随 personal-web 迁入 src/delivery/ 后内聚）。
 */
export interface PersonalWebReactArgs {
  chat_id: string;
  message_id: string;
  reaction_type: string;
  conv_name?: string;
}

/**
 * 可选平台与壳层扩展点。
 * 业务域间通信统一走 app.sync（src/sync.ts）；事件/路由/体检/CLI/守护进程生命周期统一走 app.{events,routes,doctor,cli,daemon,effects}。
 * 本文件绝不导入任何业务域类型或 src/api/types.ts。
 */
export interface Extensions {
  usage?: {
    summary(days: number): UsageSummary;
  };
  settings?: {
    get(): SettingsView;
    put(patch: Record<string, unknown>): Promise<SettingsUpdateResult>;
  };
  doctor?: {
    run(): Promise<DoctorReport>;
  };
  cards?: {
    /** 处理 card.action.trigger 事件（经 inbox 投递，可重试；需幂等） */
    onAction(ev: Record<string, unknown>, ctx: Ctx): Promise<void>;
    /** 渲染引导握手测试卡 JSON（schema 2.0），用于在飞书端验证长连接与 card.action.trigger 回调 */
    setupHandshakeCard?(nonce: string, verifiedAt?: number): Record<string, unknown>;
    /** 注册业务域卡片类型：按钮操作后用 render 原地刷新；表单兜底时用 target 补操作对象 */
    register?(
      type: string,
      render: (id: string, notice: string, cmd: string, args: Record<string, unknown>, res: { ok: boolean; message: string; target: string }) => void,
      target?: (id: string) => Record<string, unknown>,
    ): void;
    /** 注册命令在卡片提示中的中文展示名 */
    registerCommandLabels?(labels: Record<string, string>): void;
    /** 注册事件在失败告警卡中的中文展示名 */
    registerEventLabels?(labels: Record<string, string>): void;
    /** 注册账本变更监听器（供交付域等自行驱动派单卡片刷新） */
    registerWorkWatcher?(fn: (e: BusEvents["work.changed"]) => void): void;
  };
  /** 个人 Web 实时通道临时挂点（Phase 3 迁入 src/delivery/ 后移除） */
  personalWeb?: {
    isChatDenied(chatId: string, convName?: string): boolean;
    recentContext(
      opts: { conv: string; conv_name: string; exclude_obs_id?: string; anchor?: unknown },
      signal?: AbortSignal,
    ): Promise<string>;
    react(args: PersonalWebReactArgs, signal?: AbortSignal): Promise<boolean | void>;
    clearReact(args: PersonalWebReactArgs, signal?: AbortSignal): Promise<void>;
  };
}
