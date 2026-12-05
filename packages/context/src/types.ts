import type { DeliveryStatus, DispatchState } from "./core/shared-types.ts";

/**
 * 工作上下文（Working Context）领域类型。
 * 归左域 src/context/ 所有，供看板经 src/api/types.ts 纯类型再导出。
 */

export type CtxItemKind = "todo" | "ask_me" | "my_commitment" | "waiting_on" | "meeting_action" | "risk";
export type CtxItemStatus = "open" | "done" | "dismissed" | "snoozed";
export type CtxPriority = "high" | "medium" | "low";
export type CtxSource = "meego" | "im" | "minutes" | "task" | "calendar" | "doc" | "manual";

export interface CtxEvidenceView {
  obs_id: string;
  source: CtxSource;
  quote: string;
  time: number;
  conv_name: string;
  actor_name: string;
  is_me: boolean;
  /** 打开原文（飞书会话 / Meego 工作项 / 妙记）的链接 */
  url: string;
}

export interface CtxProjectSummary {
  id: string;
  name: string;
  description: string;
  my_role: string;
  stage: string;
  status: "active" | "legacy" | "archived";
  muted: boolean;
  health: "ok" | "risk" | "blocked" | "unknown";
  open_items: number;
  high_items: number;
  last_activity: number;
  refs: string[];
  /** 上级项目（空 = 顶层） */
  parent_id: string;
  parent_name: string;
  /** 子项目个数 */
  children: number;
}

/** 事项委托给任务交付域的历史记录（数组追加保留，防单值覆盖与乱序回退） */
export interface CtxDelegationRecord {
  dispatch_id: string;
  rev: number;
  state: DispatchState;
  delivery: DeliveryStatus;
  delivery_url: string;
  summary: string;
  updated: number;
}

export interface CtxItemView {
  id: string;
  title: string;
  kind: CtxItemKind;
  status: CtxItemStatus;
  priority: CtxPriority;
  project_id: string;
  project_name: string;
  due: number | null;
  counterpart: string;
  next_step: string;
  confidence: number;
  source: CtxSource;
  strong_key: string;
  first_seen: number;
  last_seen: number;
  closed_at: number | null;
  close_reason: string;
  snooze_until: number | null;
  /** 排序分（越高越该先处理）与原因 */
  score: number;
  why: string[];
  /** 识别把握不大，需要你确认 */
  needs_review: boolean;
  feedback: "" | "right" | "wrong" | "unimportant";
  url: string;
  /** 适合起草哪种草稿（空 = 不适合起草） */
  draft_kind: "" | CtxDraftKind;
  /** 委托到任务交付域的历史状态（最近在前，可选） */
  delegations?: CtxDelegationRecord[];
}

export interface CtxItemDetail extends CtxItemView {
  evidence: CtxEvidenceView[];
  drafts: CtxDraftView[];
  actions: string[];
}

export interface CtxKnowledgeView {
  id: string;
  project_id: string;
  project_name: string;
  kind: "decision" | "conclusion" | "doc" | "howto" | "fact";
  title: string;
  content: string;
  confidence: number;
  updated: number;
  evidence: CtxEvidenceView[];
}

export interface CtxUpdateView {
  id: string;
  project_id: string;
  project_name: string;
  time: number;
  summary: string;
  evidence: CtxEvidenceView[];
}

export interface CtxPersonView {
  id: string;
  name: string;
  relation: string;
  projects: string[];
  open_items: number;
  last_seen: number;
}

export interface CtxConflictView {
  id: string;
  project_id: string;
  project_name: string;
  topic: string;
  claims: { claim: string; quote: string; time: number; url: string }[];
  status: "open" | "resolved";
  resolution: string;
  created: number;
}

export type CtxDraftKind = "reply" | "followup" | "meego_comment" | "weekly_report" | "kb_entry";

export interface CtxDraftView {
  id: string;
  item_id: string;
  project_id: string;
  kind: CtxDraftKind;
  /** 发给谁 / 写到哪（人类可读） */
  target_label: string;
  content: string;
  status: "proposed" | "approved" | "sent" | "discarded" | "failed";
  error: string;
  created: number;
  updated: number;
  url: string;
}

export interface CtxProjectDetail extends CtxProjectSummary {
  /** 子项目（顶层项目的详情里，items / knowledge / updates / conflicts 含子项目的内容） */
  subprojects: CtxProjectSummary[];
  items: CtxItemView[];
  knowledge: CtxKnowledgeView[];
  updates: CtxUpdateView[];
  people: CtxPersonView[];
  conflicts: CtxConflictView[];
}

export interface CtxMeeting {
  start: number;
  end: number;
  summary: string;
  url: string;
}

export interface CtxToday {
  date: string;
  /** 今天最该处理的事（已排序） */
  focus: CtxItemView[];
  asks: CtxItemView[];
  commitments: CtxItemView[];
  waiting: CtxItemView[];
  risks: CtxItemView[];
  due_soon: CtxItemView[];
  needs_review: CtxItemView[];
  conflicts: CtxConflictView[];
  drafts: CtxDraftView[];
  meetings: CtxMeeting[];
  changes: CtxUpdateView[];
  projects: CtxProjectSummary[];
  status: CtxStatus;
}

export interface CtxPersonalWebStatus {
  enabled: boolean;
  logged_in: boolean;
  state: string;
  owner_id: string;
  owner_name: string;
  last_message_at: number | null;
  last_error: string;
}

export type CtxConvTier = "focus" | "digest" | "cold" | "muted";
export type CtxConvOverride = "auto" | CtxConvTier;

export interface CtxConvFocusView {
  conv: string;
  name: string;
  chat_type: "group" | "p2p" | "bot" | "other";
  /** 当前生效关注等级 */
  tier: CtxConvTier;
  /** 手动覆盖（auto = 自动计算） */
  override: CtxConvOverride;
  /** 图谱自动算出的等级 */
  auto_tier: CtxConvTier;
  /** 可解释的判定依据 */
  why: string[];
  open_items: number;
  open_conflicts: number;
  active_projects: string[];
  /** 近 14 天观测统计 */
  obs_14d: number;
  my_msgs_14d: number;
  at_me_14d: number;
  pending_obs: number;
  last_msg: number;
  last_me: number;
  /** digest 且存在等待攒批的消息时，预计下次汇总时间戳（ms） */
  next_digest_at: number | null;
}

export interface CtxSessionView {
  scope: string;
  kind: "single" | "brain" | "project" | "global";
  project_id: string;
  title: string;
  harness: string;
  session_id: string;
  turns: number;
  max_turns: number;
  created: number;
  updated: number;
  expires_at: number;
}

export interface CtxStatus {
  last_cycle: number | null;
  last_error: string;
  running: boolean;
  sources: { source: string; last_pull: number | null; last_count: number; error: string }[];
  pending_obs: number;
  deferred_convs?: number;
  totals: { projects: number; open_items: number; knowledge: number; people: number };
  understand_enabled: boolean;
  session_mode?: "single" | "project" | "ephemeral";
  sessions?: CtxSessionView[];
  personal_web?: CtxPersonalWebStatus;
}

/** 一轮采集 + 理解的结果 */
export interface CtxCycleReport {
  skipped: boolean;
  sources: { source: string; count: number; error: string }[];
  convs: number;
  created: number;
  closed: number;
  knowledge: number;
  updates: number;
  conflicts: number;
  rejected: number;
  nudged: number;
  errors: string[];
}
