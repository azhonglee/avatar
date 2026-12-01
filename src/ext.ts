import type {
  CandidateList,
  CtxConflictView,
  CtxConvFocusView,
  CtxConvTier,
  CtxCycleReport,
  CtxDraftView,
  CtxItemDetail,
  CtxItemView,
  CtxKnowledgeView,
  CtxPersonView,
  CtxProjectDetail,
  CtxProjectSummary,
  CtxSessionView,
  CtxStatus,
  CtxToday,
  CtxUpdateView,
  DoctorReport,
  SettingsUpdateResult,
  SettingsView,
  UsageSummary,
} from "./api/types.ts";
import type { Ctx } from "./engine.ts";
import type { GatewayAnchor } from "./gateway/protocol.ts";
import type { HarnessResult } from "./harness.ts";

/**
 * 可选模块的扩展点。每个模块在 src/modules.ts 里注册自己，填充对应字段；
 * 控制台 API 和其他模块只通过这里访问它们，没有注册时相应功能显示为未启用。
 *
 * 约定（模块之间共享的数据形状）：
 *   - 交付（delivery）：账本里 kind = "delivery" 的工作，ref = 派单 id，
 *     payload = { action: "create_pr" | "merge_local" | "discard" | "restore", dispatch_id, url?, ... }；
 *     成功落定 state = "done"，失败 state = "errored"。派单的交付状态由最新一项 delivery 工作推导（见 api/queries.ts）。
 *   - 卡片（cards）：通过 outbox 的 card.upsert 发送/原地更新，key 约定为
 *     "dispatch:<任务 guid>"（一张卡片跟随这张任务的所有派单）、"candidate:<signal id>"、"failure:<work id>"、"brief:<日期>-<mode>"。
 *   - 分诊反馈（candidates）：signals 表的 feedback 列（"" | "confirmed" | "rejected"），由该模块迁移添加。
 */
export interface Extensions {
  candidates?: {
    list(o: { days: number; feedback?: "" | "confirmed" | "rejected" | "all" }): CandidateList;
    /** 待你确认的候选任务数（概览用） */
    pendingCount(): number;
  };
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
    /** 把晨报 / 晚报的 Markdown 渲染成卡片 JSON（schema 2.0）；未提供时按私信发送 */
    brief?(mode: "morning" | "evening", text: string): Record<string, unknown>;
    /** 渲染引导握手测试卡 JSON（schema 2.0），用于在飞书端验证长连接与 card.action.trigger 回调 */
    setupHandshakeCard?(nonce: string, verifiedAt?: number): Record<string, unknown>;
    /** 注册其他模块的卡片类型：按钮操作后用 render 原地刷新；表单兜底时用 target 补操作对象 */
    register?(type: string, render: (id: string, notice: string, cmd: string, args: Record<string, unknown>, res: { ok: boolean; message: string; target: string }) => void, target?: (id: string) => Record<string, unknown>): void;
  };
  /**
   * 工作上下文（src/context）：项目 / 事项 / 知识 / 动态 / 人。
   * 存在 ctx_* 表里；账本里 kind = "context" 的工作是采集理解周期（context:cycle:*）、起草（context:draft:*）、周报（context:weekly:*）。
   */
  context?: {
    today(): CtxToday;
    projects(o: { legacy?: boolean }): CtxProjectSummary[];
    project(id: string): CtxProjectDetail | undefined;
    items(f: { status?: string; kind?: string; project?: string; q?: string }): CtxItemView[];
    item(id: string): CtxItemDetail | undefined;
    knowledge(f: { q?: string; project?: string }): CtxKnowledgeView[];
    updates(f: { days?: number; project?: string }): CtxUpdateView[];
    people(): CtxPersonView[];
    convs(f?: { tier?: CtxConvTier | "all" }): CtxConvFocusView[];
    conflicts(status?: "open" | "resolved"): CtxConflictView[];
    drafts(status?: string): CtxDraftView[];
    sessions(): CtxSessionView[];
    status(): CtxStatus;
    /** 统一只读查询（供 CLI 与 Layer 1 全局大脑按需检索） */
    query(args: {
      kind: "overview" | "projects" | "project" | "items" | "knowledge" | "updates" | "people" | "conflicts" | "convs" | "sessions";
      key?: string;
      project?: string;
      q?: string;
      status?: string;
      tier?: CtxConvTier | "all";
      days?: number;
      limit?: number;
      legacy?: boolean;
    }): { text: string; data: unknown };
    /** 为前台 Layer 1 交互大脑构建全局图谱概览 + 命中的 Layer 2 项目上下文包（非主人调用强制返回空以隔离隐私） */
    brainContext(opts: { text: string; conv?: string; conv_name?: string; trustedOwner: boolean }): {
      globalOverview: string;
      projectContext: string;
      matchedProjectName: string;
      matchedProjectId: string;
    };
    /** 通过共享 SessionManager 在 Layer 1 全局大脑滚动会话中执行调用（支持 stateless 强制隔离） */
    runBrainSession<T>(opts: {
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
    }): Promise<{ value: T; result: HarnessResult; resumed: boolean; rotated: boolean }>;
    /** 同步工作图谱知识到 LLM Wiki（仅 kb.provider = llm_wiki 时生效） */
    syncKb?(project?: string): Promise<{
      skipped: boolean;
      reason?: string;
      project_name?: string;
      written: string[];
      unchanged: number;
      removed: number;
      rescanned: boolean;
      rescan_deferred?: boolean;
    }>;
    /** 常驻进程里启动定时采集、晨间 / 收尾卡、周报草稿 */
    start(): { stop(): void };
    /** 尽快跑一轮（例如收到文档评论 @我 事件后） */
    refresh(): void;
    /** 立即跑一轮采集 + 理解（命令行用） */
    runOnce(): Promise<CtxCycleReport>;
    /** 立即把项目拆成子项目（命令行用） */
    split(key: string): Promise<{ project: string; subprojects: { id: string; name: string; moved: number }[]; left: number }>;
    /** 发晨间 / 收尾卡（命令行、定时任务用） */
    sendDigest(mode: "morning" | "evening"): void;
    /** 检查个人 Web 会话当前是否被排除或静音（防 TOCTOU） */
    isPersonalWebChatDenied?(chatId: string, convName?: string): boolean;
    /** 为个人 Web 触发的 Agent 补读并格式化最近会话背景 */
    personalWebRecentContext?(
      opts: { conv: string; conv_name: string; exclude_obs_id?: string; anchor?: GatewayAnchor },
      signal?: AbortSignal,
    ): Promise<string>;
    /** 为个人 Web 触发的消息经网关添加确认表情（返回 false 表示被本地门禁跳过） */
    personalWebReact?(args: PersonalWebReactArgs, signal?: AbortSignal): Promise<boolean | void>;
    /** 回答发出或收尾后，为个人 Web 触发的消息经网关撤回确认表情 */
    personalWebClearReact?(args: PersonalWebReactArgs, signal?: AbortSignal): Promise<void>;
  };
}

/** 个人 Web 确认表情请求参数（ext 接口、BotHandler hooks 与 PersonalWebBridge 共用） */
export interface PersonalWebReactArgs {
  chat_id: string;
  message_id: string;
  reaction_type: string;
  conv_name?: string;
}
