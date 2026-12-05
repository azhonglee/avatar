import type { z } from "zod";

/** 完整派单状态枚举（含初始态 queued） */
export type DispatchState =
  | "queued"
  | "executing"
  | "verifying"
  | "accepted"
  | "unverified"
  | "needs_human"
  | "errored"
  | "cancelled";

/** 完整交付状态枚举 */
export type DeliveryStatus = "none" | "pending" | "pr_open" | "merged_local" | "discarded" | "failed";

export type NotifyKind = "progress" | "result" | "failure" | "brief" | "nudge";

export type WorkflowWorkKind = "dispatch" | "delivery";

export type WorkflowCommandName =
  | "dispatch.create"
  | "dispatch.cancel"
  | "dispatch.retry"
  | "dispatch.release_session"
  | "dispatch.rework"
  | "dispatch.switch_harness"
  | "dispatch.send_patch"
  | "delivery.create_pr"
  | "delivery.merge_local"
  | "delivery.discard"
  | "delivery.restore";

export interface SourceRef {
  domain: "context";
  item_id: string;
  project_id?: string;
}

export interface DeliveryLifecycleEvent {
  /** 事务内单调递增修订号（源自 kv['delivery.rev']，与状态迁移同事务 +1），防乱序覆盖 */
  rev: number;
  dispatchId: string;
  sourceRef?: SourceRef;
  state: DispatchState;
  delivery: DeliveryStatus;
  deliveryUrl: string;
  summary: string;
  updated: number;
}

/** 工作流核心产出的通道无关副作用（由宿主或 NotificationSink 消费）。 */
export type WorkflowEffect =
  | { op: "notify"; args: { markdown: string; kind?: NotifyKind } }
  | { op: "file.send"; args: { rel_path: string; filename?: string; kind?: NotifyKind } };

export const wfNotify = (markdown: string, kind?: NotifyKind): WorkflowEffect => ({
  op: "notify",
  args: { markdown, kind },
});

export const wfSendFile = (rel_path: string, filename?: string, kind?: NotifyKind): WorkflowEffect => ({
  op: "file.send",
  args: { rel_path, filename, kind },
});

export interface ProviderCfg {
  type: "github" | "gitlab" | "codebase";
  remote: string;
  base_url?: string;
  token_env?: string;
}

export interface RepoSpec {
  path: string;
  verify?: string;
  provider?: string;
  target_branch?: string;
}

export type RepoEntry = string | RepoSpec;

export interface WorkflowHarnessCfg {
  type: "acpx" | "codex-exec" | "exec" | string;
  cmd?: string;
  sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  agent?: string;
  agentCommand?: string;
  model?: string;
  env?: Record<string, string>;
  extraArgs?: string[];
}

export interface WorkflowConfig {
  dataDir: string;
  timezone: string;
  applinkHost?: string;
  /** 命令行文案前缀（独立态 `workflow`，Avatar 组合态 `pa`） */
  cliPrefix?: string;
  bins: {
    acpx: string;
    bytedcli: string;
  };
  roles: {
    brain: string;
    worker: string;
    reviewer: string;
  };
  harnesses: Record<string, WorkflowHarnessCfg>;
  dispatch: {
    default_harness: string;
    max_parallel: number;
    max_attempts: number;
    timeout_sec: number;
    fix_rounds: number;
    worker_session: boolean;
    repos: Record<string, RepoEntry>;
  };
  acceptance: {
    on_unverified: "needs_human" | "review";
    verify_timeout_sec: number;
    review_timeout_sec: number;
    review_retries: number;
  };
  delivery: {
    default_provider: string;
    draft_pr: boolean;
    discard_retention_days: number;
    providers: Record<string, ProviderCfg>;
  };
  engine: {
    lease_sec: number;
    tick_ms: number;
    retry_base_ms: number;
    retry_max_ms: number;
  };
  cardsEnabled?: boolean;
}

export interface WorkflowWorkItem<P = Record<string, unknown>> {
  seq: number;
  id: string;
  kind: string;
  ref: string;
  state: string;
  terminal: boolean;
  outcome: string;
  reason: string;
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

export interface WorkflowPatch<P = Record<string, unknown>> {
  state?: string;
  terminal?: boolean;
  outcome?: string;
  reason?: string;
  payload?: P;
  next_at?: number;
  error?: string;
}

export interface WorkflowStepRow {
  id: number;
  work_id: string;
  name: string;
  harness: string;
  status: string;
  owner: string;
  pid: number;
  log: string;
  summary: string;
  started: number;
  ended: number | null;
  session: string;
}

export interface WorkflowOutboxRow {
  id: string;
  work_id: string;
  op: string;
  payload: string;
  state: "pending" | "delivered" | "failed";
  attempts: number;
  next_at: number;
  error: string;
  created: number;
  updated: number;
}

export interface WorkflowCtx {
  signal: AbortSignal;
  attempt: number;
  maxAttempts?: number;
}

export interface WorkflowHandler<P = Record<string, unknown>> {
  kind: WorkflowWorkKind;
  concurrency: number;
  maxAttempts: number;
  run(item: WorkflowWorkItem<P>, ctx: WorkflowCtx): Promise<void>;
  refundOnStop?: boolean;
  onExhausted(item: WorkflowWorkItem<P>, lastError: string): { patch: WorkflowPatch<P>; effects?: WorkflowEffect[] };
  beforeExhausted?(item: WorkflowWorkItem<P>): Promise<void>;
}

/** 轻量键值端口（支持 workflow.db 的 wf_kv 与过渡期共享 state.db 的 kv）。 */
export interface WorkflowKvPort {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  /** 在当前 SQLite 事务内原子递增并返回 delivery.rev 单调修订号 */
  nextDeliveryRevInTx(): number;
}

/** 账本端口（支持独立 WorkflowLedger 与过渡期宿主 Ledger 适配）。 */
export interface WorkflowLedgerPort {
  tx<T>(fn: () => T): T;
  get<P = Record<string, unknown>>(id: string): WorkflowWorkItem<P> | undefined;
  latest<P = Record<string, unknown>>(kind: WorkflowWorkKind, ref: string): WorkflowWorkItem<P> | undefined;
  list<P = Record<string, unknown>>(f: {
    kinds: WorkflowWorkKind[];
    states?: string[];
    ref?: string;
    limit?: number;
    before?: number;
  }): WorkflowWorkItem<P>[];
  active<P = Record<string, unknown>>(kind: WorkflowWorkKind): WorkflowWorkItem<P>[];
  enqueue(
    w: { id: string; kind: WorkflowWorkKind; ref?: string; state?: string; payload?: unknown; next_at?: number },
    effects?: WorkflowEffect[],
  ): boolean;
  enqueueInTx(
    w: { id: string; kind: WorkflowWorkKind; ref?: string; state?: string; payload?: unknown; next_at?: number },
    effects?: WorkflowEffect[],
  ): boolean;
  transition<P>(item: WorkflowWorkItem<P>, patch: WorkflowPatch<P>, effects?: WorkflowEffect[]): WorkflowWorkItem<P>;
  transitionWith<P>(
    item: WorkflowWorkItem<P>,
    build: () => { patch: WorkflowPatch<P>; effects?: WorkflowEffect[] },
  ): WorkflowWorkItem<P>;
  emit(ref: string, effects: WorkflowEffect[], dedupe?: string): number | void;
  requestCancel(id: string): boolean;
  isCancelled(id: string): boolean;
  notifyChanged(id: string): void;
  startStep(s: { work_id: string; name: string; harness?: string; log?: string }): number;
  setStepPid(id: number, pid: number): void;
  setStepSession(id: number, session: string): void;
  endStep(id: number, status: "ok" | "failed", summary?: string): void;
  stepsOf?(workId: string): WorkflowStepRow[];
}

export interface AcpxSessionRef {
  harness: string;
  name: string;
  cwd: string;
  selector: string[];
  fingerprint: string[];
}

export interface AgentRunRequest {
  harness: string;
  role?: "brain" | "worker" | "reviewer" | "debug";
  prompt: string;
  cwd?: string;
  tools?: "none" | "read" | "write";
  requireWrite?: boolean;
  guardMode?: "none" | "agent" | "strict";
  session?: {
    key?: string;
    ref?: string;
    resumeId?: string;
    mode?: "named" | "ephemeral";
  };
  timeoutSec?: number;
  logFile?: string;
  signal?: AbortSignal;
  onSpawn?: (pid: number) => void;
  stepId?: number;
  workId?: string;
  workKind?: "context" | "dispatch" | "chat" | "job";
  workRef?: string;
  workSummary?: string;
  stepName?: string;
}

export interface AgentRunResult {
  ok: boolean;
  text: string;
  exitCode: number;
  timedOut: boolean;
  aborted?: boolean;
  sessionId?: string;
  resumed?: boolean;
  sessionRef?: string;
  sessionClosed?: boolean;
  usage?: {
    tokensIn?: number;
    tokensOut?: number;
    costUsd?: number;
    durationMs: number;
  };
}

/** 依赖反转的本地 Agent 执行器契约（单跑用内置 CliAgentRunner，组合态由宿主注入完整 harness）。 */
export interface AgentRunner {
  run(req: AgentRunRequest): Promise<AgentRunResult>;
  listHarnesses?(): string[];
  defaultHarness?(role?: AgentRunRequest["role"]): string;
  resolveRoleHarness?(role: "brain" | "worker" | "reviewer" | "debug", explicit?: string): string;
  supportsNamedSession?(harness: string): boolean;
  prepareNamedSession?(req: { harness: string; name: string; cwd: string }): AcpxSessionRef | undefined;
  parseNamedSession?(raw: unknown): AcpxSessionRef | undefined;
  /** fail-closed：仅 closed === true 时调用方才允许标记释放/重置 */
  retireSession?(ref: AcpxSessionRef): Promise<{ cancelled: boolean; closed: boolean }>;
  supportsCloudSession?(harness: string): boolean;
  renameSession?(harness: string, sessionId: string, title: string): Promise<void>;
  deleteSession?(
    harness: string,
    sessionId: string,
    opts?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
  ): Promise<{ ok: boolean; detail: string }>;
}

/** 通道无关通知/附件/生命周期输出端口（由 wf_outbox 幂等投递）。 */
export interface NotificationSink {
  notify?(ev: { id: string; workId: string; markdown: string; kind?: NotifyKind }): Promise<void> | void;
  sendFile?(ev: { id: string; workId: string; relPath: string; filename?: string; kind?: NotifyKind }): Promise<void> | void;
  onLifecycle?(ev: DeliveryLifecycleEvent): Promise<void> | void;
}

export type WorkflowErrorCode = "invalid" | "not_found" | "conflict" | "internal";

export class WorkflowCommandError extends Error {
  code: WorkflowErrorCode;
  constructor(code: WorkflowErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = "WorkflowCommandError";
  }
}

export interface WorkflowCommandResult {
  ok: boolean;
  message: string;
  target?: string;
  data?: unknown;
}

export interface WorkflowCommandDef<A = unknown> {
  name: WorkflowCommandName;
  title: string;
  schema: z.ZodType<A>;
  target: (args: A) => string;
  run: (args: A) => Promise<WorkflowCommandResult>;
}

export interface CommandRegistryPort {
  register<A>(def: WorkflowCommandDef<A>): void;
}

export class WorkflowAborted extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "WorkflowAborted";
  }
}

export function wfCheckpoint(ctx: WorkflowCtx): void {
  if (ctx.signal.aborted) throw new WorkflowAborted(String(ctx.signal.reason ?? "中止"));
}
