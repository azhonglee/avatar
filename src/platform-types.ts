/**
 * 内核与平台运维共享类型（零业务域依赖）。
 * 供内核模块（commands / server / doctor / settings / usage / cards）以及业务域共同使用，
 * 避免业务域与内核互相引用 src/api/types.ts。
 */

import type { DeliveryCapabilities } from "./sync-types.ts";

export interface ApiError {
  error: { code: "unauthorized" | "not_found" | "invalid" | "conflict" | "forbidden" | "unavailable" | "internal"; message: string };
}

export interface Meta {
  version: string;
  owner: { open_id: string; timezone: string };
  harnesses: string[];
  roles: { brain: string; reviewer: string; default_harness: string };
  repos: { alias: string; path: string; verify?: string; provider?: string }[];
  providers: { name: string; type: "github" | "gitlab" | "codebase" }[];
  features: { cards: boolean; delivery: boolean; usage: boolean; settings: boolean; doctor: boolean; context: boolean };
  /** 任务交付域当前可用能力（经 DomainSync 只读查询，用于看板「交给 Agent」按钮显隐与仓库/执行者下拉） */
  delivery_capabilities?: DeliveryCapabilities;
  /** 飞书网页域名，拼任务链接用 */
  lark_web: string;
}

export interface JobView {
  name: string;
  cron: string;
  prompt: string;
  harness: string;
  notify: boolean;
  next_run: number | null;
  last: { id: string; state: string; updated: number; result: string; error: string } | null;
}

export interface HealthItem {
  id: string;
  kind: "event" | "effect" | "job" | "chat" | "delivery";
  ref: string;
  state: string;
  terminal: boolean;
  attempts: number;
  next_at: number;
  error: string;
  summary: string;
  updated: number;
  acknowledged: boolean;
}

export interface Health {
  daemon: { owner: string | null; last_heartbeat: number | null };
  retrying: HealthItem[];
  failed: HealthItem[];
  guard: { at: string; profile: string; allow: boolean; reason: string; argv: string[] }[];
}

export interface UsageSummary {
  days: number;
  total_usd: number;
  budget: { daily_usd: number; per_task_usd: number; today_usd: number; exceeded: boolean };
  by_day: { day: string; usd: number; tokens_in: number; tokens_out: number; duration_ms: number }[];
  by_harness: { harness: string; usd: number; tokens_in: number; tokens_out: number; runs: number; duration_ms: number }[];
  top_tasks: { dispatch_id: string; summary: string; usd: number }[];
  /** 是否有任何步骤拿到了 token 数（否则只有耗时） */
  metered: boolean;
}

export interface SettingsView {
  /** 当前生效的配置（敏感值已隐藏） */
  config: Record<string, unknown>;
  /** 每个顶层字段是否保存即生效（false 表示需要重启常驻进程） */
  hot_reload: Record<string, boolean>;
  file: string;
  restart_required: boolean;
}

export interface SettingsUpdateResult {
  ok: boolean;
  errors: { path: string; message: string }[];
  restart_required: boolean;
}

export interface DoctorCheck {
  id: string;
  title: string;
  status: "ok" | "warn" | "fail" | "skip";
  detail: string;
  /** 修复指引（Markdown） */
  fix: string;
}

export interface DoctorReport {
  checks: DoctorCheck[];
  ready: boolean;
}

export interface SetupEventChecklistItem {
  key: string;
  kind: "event" | "callback";
  what: string;
  enabled: boolean;
}

export interface SetupStatusView {
  events: SetupEventChecklistItem[];
  handshake: {
    mode: "card" | "notify" | "";
    last_sent_at: number | null;
    last_verified_at: number | null;
    last_nonce: string;
    verified: boolean;
  };
  context: {
    enabled: boolean;
    last_cycle: number | null;
    running: boolean;
  };
  repos_count: number;
  cards_enabled: boolean;
}

export interface AuditView {
  id: number;
  at: number;
  source: string;
  command: string;
  target: string;
  ok: boolean;
  message: string;
}

export type CommandName =
  | "dispatch.create"
  | "dispatch.cancel"
  | "dispatch.retry"
  | "dispatch.rework"
  | "dispatch.switch_harness"
  | "dispatch.send_patch"
  | "dispatch.release_session"
  | "chat.reset_session"
  | "delivery.create_pr"
  | "delivery.merge_local"
  | "delivery.discard"
  | "delivery.restore"
  | "work.retry"
  | "work.acknowledge"
  | "job.run"
  | "kb.write"
  | "kb.sync"
  | "context.refresh"
  | "context.item_done"
  | "context.item_reopen"
  | "context.item_snooze"
  | "context.item_delegate"
  | "context.item_create"
  | "context.feedback"
  | "context.project_mute"
  | "context.project_upsert"
  | "context.conv_mute"
  | "context.conv_focus"
  | "context.conflict_resolve"
  | "context.knowledge_upsert"
  | "context.knowledge_delete"
  | "context.session_reset"
  | "context.draft_create"
  | "context.draft_approve"
  | "context.draft_discard"
  | "context.weekly_report"
  | "context.project_split"
  | "setup.send_test_card"
  | "setup.verify_card";

export interface CommandResult {
  ok: boolean;
  message: string;
  /** 受影响的对象 id（如新派单 id、PR 链接） */
  target?: string;
  url?: string;
}

export type ServerEvent =
  | { type: "work"; id: string; kind: string; ref: string; state: string; terminal: boolean }
  | { type: "command"; name: string; ok: boolean; target: string }
  /** 跨进程变化（命令行等）被轮询发现：整体刷新 */
  | { type: "refresh" }
  | { type: "ping"; at: number };
