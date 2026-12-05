/**
 * `packages/context/web` 专用的纯类型前后端契约（守卫 #6：仅做 `export type *` 引用，零运行时代码）。
 */
export type * from "./types.ts";
export type { DeliveryCapabilities, DeliveryStatus, DispatchState } from "./core/shared-types.ts";

import type { DeliveryCapabilities } from "./core/shared-types.ts";
import type { CtxConvOverride, CtxDraftKind, CtxItemKind, CtxPriority } from "./types.ts";

export interface ApiError {
  error: {
    code: "invalid" | "not_found" | "conflict" | "unavailable" | "unauthorized" | "forbidden" | "internal";
    message: string;
  };
}

export interface CommandResult {
  ok: boolean;
  message: string;
  target?: string;
  url?: string;
  data?: unknown;
}

export type ServerEvent =
  | { type: "work"; id: string; kind: string; ref: string; state: string; terminal: boolean }
  | { type: "command"; name: string; ok: boolean; target: string }
  | { type: "refresh" }
  | { type: "ping"; at: number };

export type ContextCommandName =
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
  | "context.project_split"
  | "context.conv_mute"
  | "context.conv_focus"
  | "context.conflict_resolve"
  | "context.knowledge_upsert"
  | "context.knowledge_delete"
  | "context.session_reset"
  | "context.draft_create"
  | "context.draft_approve"
  | "context.draft_discard"
  | "context.weekly_report";

export type CommandName = ContextCommandName;

export interface CommandArgs {
  "kb.write": { title: string; content: string; category?: string; filename?: string; project?: string; rescan?: boolean };
  "kb.sync": { project?: string };
  "context.refresh": Record<string, never>;
  "context.item_done": { id: string; note?: string };
  "context.item_reopen": { id: string };
  "context.item_snooze": { id: string; hours?: number; until?: string };
  "context.item_delegate": { id: string; harness?: string; repo?: string };
  "context.item_create": {
    title: string;
    kind?: CtxItemKind;
    project?: string;
    priority?: CtxPriority;
    due?: string;
    counterpart?: string;
    next_step?: string;
  };
  "context.feedback": { entity: "item" | "project" | "knowledge" | "update" | "person"; id: string; verdict: "right" | "wrong" | "unimportant"; note?: string };
  "context.project_mute": { id: string; muted: boolean };
  "context.project_upsert": {
    id?: string;
    name: string;
    parent?: string;
    description?: string;
    my_role?: string;
    stage?: string;
    health?: "ok" | "risk" | "blocked" | "unknown";
    status?: "active" | "archived";
    aliases?: string[];
    refs?: string[];
  };
  "context.conv_mute": { conv: string; muted: boolean; name?: string };
  "context.conv_focus": { conv: string; mode: CtxConvOverride; name?: string };
  "context.conflict_resolve": { id: string; choice?: number; resolution?: string };
  "context.knowledge_upsert": {
    id?: string;
    project?: string;
    kind?: "decision" | "conclusion" | "doc" | "howto" | "fact";
    title: string;
    content?: string;
  };
  "context.knowledge_delete": { id: string };
  "context.session_reset": { scope?: string };
  "context.draft_create": { item_id: string; kind?: CtxDraftKind };
  "context.draft_approve": { id: string; content?: string };
  "context.draft_discard": { id: string };
  "context.weekly_report": { days?: number };
  "context.project_split": { id: string };
}

export interface Meta {
  version: string;
  owner: { open_id: string; timezone: string };
  harnesses: string[];
  roles: { brain: string; reviewer: string; default_harness: string };
  repos: { alias: string; path: string; verify?: string; provider?: string }[];
  providers: { name: string; type: "github" | "gitlab" | "codebase" }[];
  features: {
    cards: boolean;
    delivery: boolean;
    usage: boolean;
    settings: boolean;
    doctor: boolean;
    context: boolean;
  };
  delivery_capabilities?: DeliveryCapabilities;
  lark_web: string;
}
