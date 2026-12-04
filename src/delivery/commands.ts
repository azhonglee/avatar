import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { App } from "../app.ts";
import { CommandError, S } from "../commands.ts";
import { sendFile } from "../effects.ts";
import type { Ledger, WorkItem } from "../ledger.ts";
import type { CommandName } from "../platform-types.ts";
import type { DeliveryStatus } from "../sync.ts";
import { expandHome } from "../util.ts";
import { buildDispatchPatchAttachment } from "./attachments.ts";
import type { Dispatcher, DispatchPayload } from "./dispatch.ts";

/** 派单当前可执行的命令（飞书派单卡片按钮据此显示）。 */
export function availableActions(
  w: WorkItem<DispatchPayload>,
  o: { delivery: DeliveryStatus; providers: number; deliveryEnabled: boolean; isLatest: boolean; sessionReleased?: boolean },
): CommandName[] {
  if (!w.terminal) return w.cancel ? [] : ["dispatch.cancel"];
  if (!o.isLatest) return []; // 只能操作该任务最新的一次派单
  const acts: CommandName[] = ["dispatch.retry", "dispatch.rework", "dispatch.switch_harness"];
  // 终态仍带着无法确认已停止的执行者会话：给主人一个人工确认已结束的出口（否则重试会一直继承它）
  if (w.payload.worker_session?.inflight && !o.sessionReleased) acts.push("dispatch.release_session");
  const hasBranch = !!w.payload.branch;
  const deliverable = ["accepted", "unverified", "needs_human"].includes(w.state);
  if (hasBranch && o.delivery !== "discarded") {
    acts.push("dispatch.send_patch");
  }
  if (o.deliveryEnabled && hasBranch) {
    if (o.delivery === "discarded") acts.push("delivery.restore");
    else if (deliverable && (o.delivery === "none" || o.delivery === "failed")) {
      if (o.providers > 0) acts.push("delivery.create_pr");
      acts.push("delivery.merge_local", "delivery.discard");
    } else if (o.delivery === "pr_open") acts.push("delivery.discard");
  }
  return acts;
}

export function terminalDispatch(ledger: Ledger, id: string): WorkItem<DispatchPayload> {
  const w = ledger.get<DispatchPayload>(id);
  if (!w || w.kind !== "dispatch") throw new CommandError("not_found", `没有这项派单：${id}`);
  if (!w.terminal) throw new CommandError("conflict", "派单还在进行中，请先取消");
  const latest = ledger.latest("dispatch", w.ref);
  if (latest && latest.id !== w.id) throw new CommandError("conflict", "该任务已经有更新的派单，请操作最新的一次");
  return w;
}

/** 注册任务交付域派单命令（仅 delivery.enabled=true 时调用）。 */
export function registerDispatchCommands(app: App, dispatcher: Dispatcher): void {
  const { cfg, ledger, commands } = app;
  const harnessName = z.string().refine((h) => !!cfg.harnesses[h], { message: "未定义的执行者" });

  commands.register({
    name: "dispatch.create",
    title: "新建派单",
    schema: z.object({
      summary: z.string().trim().min(1, "请填写任务描述").max(200),
      description: z.string().max(5000).optional(),
      harness: harnessName.optional(),
      repo: z
        .string()
        .refine((r) => !!cfg.delivery.dispatch.repos[r] || fs.existsSync(path.resolve(expandHome(r))), { message: "未配置的仓库别名，且路径不存在" })
        .optional(),
      task_kind: z.enum(["general", "dev"]).optional(),
      ref: z
        .string()
        .trim()
        .regex(/^(?:local|ctx):[A-Za-z0-9_:-]{1,120}$/, "ref 格式无效")
        .optional(),
      source_chat: z
        .object({
          entry: z.enum(["bot", "pw", "cli"]),
          chat_id: z.string().trim().min(1).max(120),
          conv_name: z.string().trim().max(200).optional(),
          message_id: z.string().trim().max(120).optional(),
        })
        .optional(),
    }),
    target: (a) => a.summary,
    run: async (a) => {
      const created = dispatcher.createIdempotent({
        summary: a.summary,
        description: a.description,
        harness: a.harness,
        repo: a.repo,
        task_kind: a.task_kind,
        ref: a.ref,
        source_chat: a.source_chat,
      });
      const cardsOn = Boolean(app.ext.cards && cfg.cards.enabled);
      return {
        ok: true,
        message: created.reused
          ? "该任务已有进行中的派单，已直接复用"
          : cardsOn
            ? `已创建${a.task_kind === "dev" ? "开发" : ""}派单，进度会通过飞书卡片实时更新`
            : `已创建${a.task_kind === "dev" ? "开发" : ""}派单，进度与结果会通过飞书私信通知`,
        target: created.id,
      };
    },
  });

  commands.register({
    name: "dispatch.cancel",
    title: "取消派单",
    schema: S.id,
    target: (a) => a.id,
    run: async (a) => {
      const w = ledger.get(a.id);
      if (!w || w.kind !== "dispatch") throw new CommandError("not_found", `没有这项派单：${a.id}`);
      if (w.terminal) throw new CommandError("conflict", "派单已经结束");
      ledger.requestCancel(a.id);
      return { ok: true, message: "已请求取消，正在结束执行中的进程", target: a.id };
    },
  });

  commands.register({
    name: "dispatch.retry",
    title: "重试（同一执行者）",
    schema: S.id,
    target: (a) => a.id,
    run: async (a) => {
      const w = terminalDispatch(ledger, a.id);
      const id = dispatcher.redispatch(w.ref, { reason: "手动重试", harness: w.payload.harness || undefined, from: w.id });
      return { ok: true, message: "已重新派单", target: id };
    },
  });

  commands.register({
    name: "dispatch.release_session",
    title: "确认执行者会话已结束",
    schema: S.id,
    target: (a) => a.id,
    run: async (a) => {
      const w = terminalDispatch(ledger, a.id);
      if (!w.payload.worker_session?.inflight) throw new CommandError("conflict", "该派单没有未确认停止的执行者会话");
      const name = dispatcher.releaseWorkerSession(w);
      return { ok: true, message: `已登记执行者会话 ${name} 由你确认已结束；重试将直接在当前工作区继续，不再尝试关闭它`, target: a.id };
    },
  });

  commands.register({
    name: "dispatch.rework",
    title: "带意见返工",
    schema: z.object({ id: z.string().min(1), feedback: z.string().trim().min(1, "请写下返工意见").max(5000) }),
    target: (a) => a.id,
    run: async (a) => {
      const w = terminalDispatch(ledger, a.id);
      const id = dispatcher.redispatch(w.ref, { reason: "带意见返工", feedback: a.feedback, harness: w.payload.harness || undefined, from: w.id });
      return { ok: true, message: "已带着你的意见重新派单", target: id };
    },
  });

  commands.register({
    name: "dispatch.switch_harness",
    title: "换执行者重试",
    schema: z.object({ id: z.string().min(1), harness: harnessName }),
    target: (a) => a.id,
    run: async (a) => {
      const w = terminalDispatch(ledger, a.id);
      const id = dispatcher.redispatch(w.ref, { reason: `换执行者为 ${a.harness}`, harness: a.harness, from: w.id });
      return { ok: true, message: `已改由 ${a.harness} 重新执行`, target: id };
    },
  });

  commands.register({
    name: "dispatch.send_patch",
    title: "发送完整 Diff 补丁文件",
    schema: S.id,
    target: (a) => a.id,
    run: async (a) => {
      const w = ledger.get<DispatchPayload>(a.id);
      if (!w || w.kind !== "dispatch") throw new CommandError("not_found", `没有这项派单：${a.id}`);
      const p = w.payload;
      if (!p.base || !p.cwd || !fs.existsSync(p.cwd)) {
        throw new CommandError("conflict", "该派单没有可用的 git worktree 或已被清理，无法生成补丁");
      }
      const patch = await buildDispatchPatchAttachment(cfg.dataDir, w.id, p.cwd, p.base, `-manual-${Date.now()}`);
      if (!patch) {
        return { ok: true, message: "当前相对基线没有代码改动（diff 为空）", target: w.id };
      }
      ledger.emit(`patch:${w.id}`, [sendFile(patch.relPath, patch.filename)]);
      return {
        ok: true,
        message: patch.truncated
          ? `已发送补丁文件 ${patch.filename}（超 2 MiB 已截断，完整内容请运行 pa delivery diff ${w.id}）`
          : `已发送完整补丁文件 ${patch.filename} 到私聊`,
        target: w.id,
      };
    },
  });
}
