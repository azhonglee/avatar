/**
 * 控制台 API 契约（仅面向 web/ 与控制台查询层，只放类型）。
 * 业务域（src/context/** 与 src/delivery/**）禁止导入本文件：
 *   - 跨领域契约类型请从 src/sync.ts 导入
 *   - 内核与平台运维类型请从 src/platform-types.ts 导入
 *   - 工作上下文领域类型请从 src/context/types.ts 导入
 */

export type * from "../platform-types.ts";
export type * from "../sync-types.ts";
export type * from "../../../../packages/context/src/types.ts";

import type { CtxConvOverride, CtxDraftKind, CtxItemKind, CtxPriority } from "../../../../packages/context/src/types.ts";

// ───────── 命令参数映射（供 Web 前端类型安全调用） ─────────

export interface CommandArgs {
  "dispatch.create": {
    summary: string;
    description?: string;
    harness?: string;
    repo?: string;
    task_kind?: "general" | "dev";
    ref?: string;
    source_chat?: { entry: "bot" | "pw" | "cli"; chat_id: string; conv_name?: string; message_id?: string };
  };
  "dispatch.cancel": { id: string };
  "dispatch.retry": { id: string };
  "dispatch.rework": { id: string; feedback: string };
  "dispatch.switch_harness": { id: string; harness: string };
  "dispatch.send_patch": { id: string };
  "dispatch.release_session": { id: string };
  "chat.reset_session": { key?: string; all?: boolean };
  "delivery.create_pr": { id: string; title?: string; draft?: boolean };
  "delivery.merge_local": { id: string; target_branch?: string };
  "delivery.discard": { id: string };
  "delivery.restore": { id: string };
  "work.retry": { id: string };
  "work.acknowledge": { id: string };
  "job.run": { name: string };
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
  "setup.send_test_card": { nonce?: string };
  "setup.verify_card": { nonce: string };
}
