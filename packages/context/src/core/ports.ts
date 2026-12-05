import type { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import type { Card, CardActionResult, CardNotifyKind } from "../../../feishu/src/cards/index.ts";
import type { Identity, Lark, Subscription } from "../../../feishu/src/official/index.ts";

import type { DeliveryCapabilities, DeliveryStatus, DispatchState } from "./shared-types.ts";
export type { DeliveryCapabilities, DeliveryStatus, DispatchState } from "./shared-types.ts";

export type NotifyKind = CardNotifyKind;

export type AccessContext =
  | { channel: "cli"; actorId: "owner" }
  | { channel: "owner_dm"; actorId: string }
  | { channel: "personal_web"; chatKind: "dm" | "group"; chatId: string; chatName?: string; actorId: string };

export interface KbSearchOpts {
  topK?: number;
  maxChars?: number;
  includeContent?: boolean;
  signal?: AbortSignal;
}

export interface KbSearchHit {
  path: string;
  title: string;
  snippet: string;
  content?: string;
  score?: number;
  rootProjectId?: string;
}

export interface KbSearchResult {
  text: string;
  hits: KbSearchHit[];
}

export interface KbSummary {
  initialized: boolean;
  enabled: boolean;
  provider: "feishu" | "llm_wiki";
  spaceId?: string;
  rootToken?: string;
  nodes?: Record<string, string | undefined>;
  llmWikiUrl?: string;
  llmWikiProject?: string;
  llmWikiProjectName?: string;
  llmWikiSourceSubdir?: string;
}

export interface BrainSnapshotRequest {
  text: string;
  conv?: string;
  convName?: string;
}

export interface BrainSnapshotResult {
  globalOverview: string;
  projectContext: string;
  matchedProjectName: string;
  matchedProjectId: string;
}

export interface ConvDenyRules {
  rules: string[];
  exactNames: string[];
}

export interface RecordConvAliasRequest {
  chatId: string;
  name: string;
  chatType?: "group" | "p2p" | "bot" | "other";
}

export interface ProposeKbEntryRequest {
  project_id?: string;
  kind?: "decision" | "conclusion" | "doc" | "howto" | "fact";
  title: string;
  content: string;
  provenance: {
    source: "dispatch" | "owner_dm";
    refId: string;
    harness?: string;
  };
}

export interface ProposeKbEntryResult {
  ok: boolean;
  draftId?: string;
  code?: "forbidden" | "invalid" | "unavailable" | "internal";
  message: string;
}

export interface SourceRef {
  domain: "context";
  item_id: string;
  project_id?: string;
}

export interface DelegateItemRequest {
  summary: string;
  description?: string;
  harness?: string;
  repo?: string;
  source_ref: SourceRef;
}

export interface DelegateItemResult {
  ok: boolean;
  dispatchId?: string;
  reused?: boolean;
  code?: "invalid" | "unavailable" | "conflict" | "internal";
  message: string;
}

export interface DeliveryLifecycleEvent {
  rev: number;
  dispatchId: string;
  sourceRef?: SourceRef;
  state: DispatchState;
  delivery: DeliveryStatus;
  deliveryUrl: string;
  summary: string;
  updated: number;
}

export interface KbSyncResult {
  skipped: boolean;
  reason?: string;
  project_name?: string;
  written: string[];
  unchanged: number;
  removed: number;
  rescanned: boolean;
  rescan_deferred?: boolean;
}

export interface ContextStatusSnapshot {
  enabled: boolean;
  last_cycle: number | null;
  running: boolean;
}

export type ContextCommandCode = "invalid" | "not_found" | "conflict" | "unavailable" | "forbidden" | "internal";

export class ContextCommandError extends Error {
  code: ContextCommandCode;
  constructor(code: ContextCommandCode, message: string) {
    super(message);
    this.code = code;
    this.name = "ContextCommandError";
  }
}

export interface ContextCommandResult {
  ok: boolean;
  message: string;
  target?: string;
  url?: string;
  data?: unknown;
}

export interface ContextSchedule {
  active_start: string;
  active_end: string;
  active_interval_min: number;
  idle_interval_min: number;
}

export interface ContextKbConfig {
  enabled: boolean;
  provider: "feishu" | "llm_wiki";
  space_id: string;
  space_name: string;
  nodes: string[];
  minutes_notes: boolean;
  external_scope: "shared_projects_and_manual" | "manual_only" | "off";
  llm_wiki: {
    url: string;
    project: string;
    token_env: string;
    token_file: string;
    source_subdir: string;
    sync_context: boolean;
    sync_min_confidence: number;
    rescan_cooldown_min: number;
  };
}

export interface ContextSectionConfig {
  enabled: boolean;
  harness: string;
  understand: boolean;
  lookback_days: number;
  schedule: ContextSchedule;
  sources: {
    meego: boolean;
    im: boolean;
    minutes: boolean;
    calendar: boolean;
    tasks: boolean;
    docs: boolean;
  };
  groups: "smart" | "spoken" | "allowlist";
  focus: {
    spoken_watch_hours: number;
    digest_interval_min: number;
  };
  session: {
    mode: "single" | "project" | "ephemeral";
    max_turns: number;
    max_age_hours: number;
    delete_rotated: boolean;
  };
  groups_allow: string[];
  groups_deny: string[];
  max_groups: number;
  bot_allow: string[];
  legacy_days: number;
  min_confidence: number;
  max_convs_per_cycle: number;
  not_important: string[];
  understand_parallel: number;
  proactive: {
    morning: string;
    evening: string;
    weekly: string;
    nudge: boolean;
    autonomy: {
      auto_close: boolean;
      mute_legacy: boolean;
      create_own_todo: boolean;
    };
  };
  kb: ContextKbConfig;
}

export interface ContextHarnessConfig {
  type: "acpx" | "codex-exec" | "doubao-cli" | "exec";
  cmd?: string;
  sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  agent?: string;
  agentCommand?: string;
  model?: string;
  ephemeral?: boolean;
  env?: Record<string, string>;
  extraArgs?: string[];
}

export interface ContextHostConfig {
  file?: string;
  dataDir: string;
  owner: { open_id: string; timezone: string };
  bins: { lark: string; acpx: string; bytedcli: string };
  applink_host: string;
  lark_web: string;
  harnesses: Record<string, ContextHarnessConfig>;
  roles: { brain: string; worker?: string; debug?: string; reviewer?: string };
  server: { enabled: boolean; host: string; port: number };
  cards: { enabled: boolean };
  events: { minutes: boolean; doc_comments: boolean };
  context: ContextSectionConfig;
}

export interface ContextAgentRunRequest {
  harness: string;
  role?: "brain" | "worker" | "reviewer" | "debug";
  prompt: string;
  cwd: string;
  tools?: "none" | "read" | "write";
  guardMode?: "none" | "agent" | "strict";
  timeoutSec: number;
  logFile: string;
  signal?: AbortSignal;
  onSpawn?: (pid: number) => void;
  stepId?: number;
  resumeSessionId?: string;
  keepSession?: boolean;
  workId?: string;
  workKind?: "context" | "job";
  workRef?: string;
  workSummary?: string;
  stepName?: string;
}

export interface ContextAgentRunResult {
  ok: boolean;
  exitCode: number;
  text: string;
  timedOut: boolean;
  aborted: boolean;
  sessionId?: string;
  stderrSummary?: string;
}

/** 依赖反转后的 AgentRunner 契约（含可选云端滚动会话钩子，消除 brain.ts 对 doubao-cli 的硬编码依赖）。 */
export interface ContextAgentRunner {
  run(req: ContextAgentRunRequest): Promise<ContextAgentRunResult>;
  supportsCloudSession?(harness: string): boolean;
  renameSession?(harness: string, sessionId: string, title: string): Promise<void>;
  deleteSession?(
    harness: string,
    sessionId: string,
    opts?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
  ): Promise<{ ok: boolean; detail: string }>;
}

export type ContextEffect =
  | { op: "notify"; args: { markdown: string; kind?: NotifyKind } }
  | { op: "card.upsert"; args: { key: string; card: Record<string, unknown>; kind?: NotifyKind; reply_to?: string; reply_in_thread?: boolean } }
  | { op: "im.reply"; args: { message_id: string; text: string; draft_id?: string } }
  | { op: "im.send"; args: { chat_id: string; text: string; draft_id?: string } }
  | { op: "meego.comment"; args: { project_key: string; work_item_id: string; content: string; draft_id?: string } }
  | { op: "doc.create"; args: { title: string; markdown: string; category?: string; draft_id?: string } }
  | { op: "task.create_own"; args: { summary: string; description: string; due?: string; item_id?: string } };

export const ctxNotify = (markdown: string, kind?: NotifyKind): ContextEffect => ({ op: "notify", args: { markdown, kind } });
export const ctxCard = (key: string, c: Record<string, unknown>, kind?: NotifyKind): ContextEffect => ({
  op: "card.upsert",
  args: { key, card: c, kind },
});

export interface ContextWorkItem<P = Record<string, unknown>> {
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

export interface ContextKvPort {
  db: DatabaseSync;
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete?(key: string): void;
  once(key: string, create: () => Promise<string>): Promise<string>;
}

export interface ContextLedgerPort {
  db: DatabaseSync;
  tx<T>(fn: () => T): T;
  get<P = Record<string, unknown>>(id: string): ContextWorkItem<P> | undefined;
  list<P = Record<string, unknown>>(f?: { kinds?: string[]; states?: string[]; terminal?: boolean; ref?: string; limit?: number }): ContextWorkItem<P>[];
  active(kind?: string): ContextWorkItem[];
  enqueue(w: { id: string; kind: string; ref?: string; state?: string; payload?: unknown; next_at?: number }, effects?: ContextEffect[]): boolean;
  transition<P>(item: ContextWorkItem<P>, patch: Partial<Pick<ContextWorkItem<P>, "state" | "terminal" | "outcome" | "reason" | "payload" | "error" | "next_at">>, effects?: ContextEffect[]): ContextWorkItem<P>;
  emit(ref: string, effects: ContextEffect[], dedupe?: string): number | void;
  emitInTx(ref: string, effects: ContextEffect[], dedupe?: string): number | void;
  effectsOf(ref: string): ContextWorkItem<ContextEffect>[];
  startStep(s: { work_id: string; name: string; harness: string; log: string }): number;
  setStepPid(id: number, pid: number): void;
  endStep(id: number, status: "ok" | "failed", summary?: string): void;
}

export interface ContextSyncProvider {
  kbSearch?(access: AccessContext, query: string, opts?: KbSearchOpts): Promise<KbSearchResult>;
  kbSummary?(): KbSummary;
  brainSnapshot?(access: AccessContext, req: BrainSnapshotRequest): BrainSnapshotResult;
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

/** 可选的任务交付桥接端口（未注入时 Web 看板自动隐藏「交给 Agent」入口）。 */
export interface DeliveryBridge {
  deliveryCapabilities(): DeliveryCapabilities;
  delegateItem(req: DelegateItemRequest): Promise<DelegateItemResult>;
  onDeliveryLifecycle(cb: (ev: DeliveryLifecycleEvent) => void): () => void;
  deliveryStatusOf(dispatchId: string): DeliveryLifecycleEvent | undefined;
}

export interface ContextSyncPort extends DeliveryBridge {
  registerContextProvider(provider: ContextSyncProvider): void;
  kbSummary?(): KbSummary;
  hasDelivery?(): boolean;
}

export interface ContextCardExt {
  ctx(notice?: string): { consoleBase: string; consoleTicket?: string; formatConsoleLink?: (p: string) => string; timezone: string; notice?: string };
  emit(key: string, json: Card, kind?: NotifyKind, dedupeKey?: string): void;
  schedule(key: string, fn: () => unknown): void;
  now(key: string, fn: () => void): void;
  cancel(key: string): void;
  register(type: string, render: (id: string, notice: string, cmd: string, args: Record<string, unknown>, res: CardActionResult) => void, target?: (id: string) => Record<string, unknown>): void;
  registerKeyResolver(fn: (cmd: string, args: Record<string, unknown>) => string | undefined): void;
  registerCommandLabels(labels: Record<string, string>): void;
  registerEventLabels(labels: Record<string, string>): void;
  registerFailureFormatter(kind: string, fn: (w: ContextWorkItem) => { title: string; detail: string; impact: string } | undefined): void;
  registerWorkWatcher(fn: (e: { id: string; kind: string; ref: string; state: string; terminal: boolean }) => void): void;
}

export interface ContextRouteRequest {
  method: string;
  seg: string[];
  url: URL;
  readJson: () => Promise<Record<string, unknown>>;
}

export interface ContextRouteResponse {
  status?: number;
  body: unknown;
}

export type ContextRouteHandler = (
  req: ContextRouteRequest,
) => Promise<ContextRouteResponse | undefined> | ContextRouteResponse | undefined;

export interface ContextRouteDef {
  method: string;
  prefix: string;
  handler: ContextRouteHandler;
}

export interface ContextDoctorCheck {
  id: string;
  title: string;
  run: () => Promise<{ status: "ok" | "warn" | "fail" | "skip"; detail: string; fix: string }>;
}

export interface ConsoleUrlInfo {
  consoleBase: string;
  consoleTicket?: string;
  formatConsoleLink?: (targetPath: string) => string;
}

export interface ContextBusPort {
  on(ev: "effect.settled", cb: (e: { id: string; ref: string; op?: string; state: string; error?: string }) => void): () => void;
  on(ev: "cards.registered", cb: (e: Record<string, never>) => void): () => void;
  on(ev: "config.reloaded", cb: (e: { changed: string[] }) => void): () => void;
  emit(ev: "work.changed", e: { id: string; kind: string; ref: string; state: string; terminal: boolean }): void;
  emit(ev: "config.reloaded", e: { changed: string[] }): void;
}

export interface ContextHost {
  cfg: ContextHostConfig;
  store: ContextKvPort;
  ledger: ContextLedgerPort;
  lark: Lark;
  runner: ContextAgentRunner;
  loadPrompt(name: string): string;
  consoleUrl(): ConsoleUrlInfo;
  cliBin: string;
  jobEnqueuer?: (req: { id: string; name: string; task: string; notify?: boolean }) => boolean;
  engine: {
    kick(): void;
    register<P>(h: {
      kind: string;
      concurrency: number;
      maxAttempts: number;
      run: (item: ContextWorkItem<P>, ctx: { signal: AbortSignal; attempt: number }) => Promise<void>;
      onExhausted: (item: ContextWorkItem<P>, err: string) => { patch: Partial<ContextWorkItem<P>>; effects?: ContextEffect[] } | void;
    }): void;
    drain(kinds?: string[]): Promise<void>;
  };
  bus: ContextBusPort;
  sync: ContextSyncPort;
  commands: {
    register<S extends z.ZodType>(def: {
      name: string;
      title: string;
      schema: S;
      target: (args: z.infer<S>) => string;
      run: (args: z.infer<S>) => Promise<ContextCommandResult>;
    }): void;
    exec(name: string, rawArgs: unknown, meta?: { source?: string; actor?: string }): Promise<ContextCommandResult>;
  };
  effects: {
    register<O extends ContextEffect["op"]>(
      op: O,
      handler: (item: ContextWorkItem<Extract<ContextEffect, { op: O }>>, ctx: { hooks: { createDoc?: (args: { title: string; markdown: string; category?: string }) => Promise<string> }; lark: Lark; store: ContextKvPort; cfg: ContextHostConfig }) => Promise<void>,
    ): void;
  };
  effectHooks: {
    createDoc?: (args: { title: string; markdown: string; category?: string }) => Promise<string>;
  };
  events: {
    setLabel(key: string, label: string): void;
    subscribe(sub: Subscription, fn: (ev: Record<string, unknown>, ctx: { attempt: number; signal: AbortSignal }, item: ContextWorkItem<Record<string, unknown>>) => Promise<void>): void;
    onEvent(key: string, fn: (ev: Record<string, unknown>, ctx: { attempt: number; signal: AbortSignal }, item: ContextWorkItem<Record<string, unknown>>) => Promise<void>): void;
    addSubscription?(sub: { key: string; as: Identity }): void;
  };
  routes: {
    register(method: string, prefix: string, handler: ContextRouteHandler): void;
  };
  doctor: {
    addProvider(fn: (ctx: { env: NodeJS.ProcessEnv; cmdTimeout: number }) => ContextDoctorCheck[]): void;
  };
  daemon: {
    setFeature(name: string, fn: () => boolean): void;
    addInit(fn: () => Promise<string[] | void> | string[] | void): void;
    addService(fn: () => { stop: () => void | Promise<void> }): void;
    addShutdown(fn: () => Promise<void> | void): void;
  };
  cli: {
    register(name: string, fn: (args: string[]) => Promise<void>): void;
  };
  ext: {
    cards?: ContextCardExt;
    context?: unknown;
  };
}
