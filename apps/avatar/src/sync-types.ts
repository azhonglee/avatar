/**
 * 跨领域共享纯类型（零运行时、零 Node 依赖，可被前端 web/ 经 src/api/types.ts 纯类型再导出）。
 */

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

/** 传事实、不传布尔结论：是否可信与数据可见范围由数据所有方（context）自主判定 */
export type AccessContext =
  | { channel: "cli"; actorId: "owner" }
  | { channel: "owner_dm"; actorId: string }
  | { channel: "personal_web"; chatKind: "dm" | "group"; chatId: string; chatName?: string; actorId: string };

/** 供网关发送前二次核验的排除/静音规则集合（由工作上下文与交付域合并提供） */
export interface ConvDenyRules {
  /** 子串关键字或原生/pw_chat ID */
  rules: string[];
  /** 精确匹配的会话/私聊真实名（避免静音“张三”误拦“张三的评审群”） */
  exactNames: string[];
}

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

export interface DeliveryCapabilities {
  enabled: boolean;
  harnesses: string[];
  defaultHarness: string;
  repos: { alias: string; hasVerify: boolean; provider?: string }[];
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

export interface KbSearchOpts {
  topK?: number;
  maxChars?: number;
  includeContent?: boolean;
  signal?: AbortSignal;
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
  code?: "unavailable" | "invalid" | "conflict" | "internal";
  message: string;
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
  code?: "forbidden" | "unavailable" | "invalid" | "internal";
  message: string;
}

export interface RecordConvAliasRequest {
  chatId: string;
  name: string;
  chatType?: "group" | "p2p" | "bot" | "other";
}

export interface ContextStatusSnapshot {
  enabled: boolean;
  last_cycle: number | null;
  running: boolean;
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
