import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { CommandName, DeliveryStatus } from "./api/types.ts";
import { CommandError, S, type Commands } from "./commands.ts";
import type { Config } from "./config.ts";
import type { Board, KnowledgeBase } from "./board.ts";
import { card as cardEffect, notify } from "./effects.ts";
import type { Extensions } from "./ext.ts";
import type { Ledger, WorkItem } from "./ledger.ts";
import type { Store } from "./store.ts";
import { expandHome } from "./util.ts";
import { enqueueJob, resolveJobPrompt } from "./workflows/agent.ts";
import type { Dispatcher, DispatchPayload } from "./workflows/dispatch.ts";

/** 派单当前可执行的命令（控制台按钮、卡片按钮据此显示）。 */
export function availableActions(
  w: WorkItem<DispatchPayload>,
  o: { delivery: DeliveryStatus; providers: number; deliveryEnabled: boolean; isLatest: boolean },
): CommandName[] {
  if (!w.terminal) return w.cancel ? [] : ["dispatch.cancel"];
  if (!o.isLatest) return []; // 只能操作这张卡片最新的一次派单
  const acts: CommandName[] = ["dispatch.retry", "dispatch.rework", "dispatch.switch_harness"];
  const hasBranch = !!w.payload.branch;
  const deliverable = ["accepted", "unverified", "needs_human"].includes(w.state);
  if (o.deliveryEnabled && hasBranch) {
    if (o.delivery === "discarded") acts.push("delivery.restore");
    else if (deliverable && (o.delivery === "none" || o.delivery === "failed")) {
      if (o.providers > 0) acts.push("delivery.create_pr");
      acts.push("delivery.merge_local", "delivery.discard");
    } else if (o.delivery === "pr_open") acts.push("delivery.discard");
  }
  return acts;
}

export interface CoreDeps {
  cfg: Config;
  ledger: Ledger;
  store?: Store;
  board: Board;
  kb?: KnowledgeBase;
  dispatcher: Dispatcher;
  ext?: Extensions;
}

function terminalDispatch(ledger: Ledger, id: string): WorkItem<DispatchPayload> {
  const w = ledger.get<DispatchPayload>(id);
  if (!w || w.kind !== "dispatch") throw new CommandError("not_found", `没有这项派单：${id}`);
  if (!w.terminal) throw new CommandError("conflict", "派单还在进行中，请先取消");
  const latest = ledger.latest("dispatch", w.ref);
  if (latest && latest.id !== w.id) throw new CommandError("conflict", "这张卡片已经有更新的派单，请操作最新的一次");
  return w;
}

/** 注册不依赖可选模块的核心命令。 */
export function registerCoreCommands(commands: Commands, d: CoreDeps): void {
  const { cfg, ledger, board, dispatcher } = d;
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
        .refine((r) => !!cfg.dispatch.repos[r] || fs.existsSync(path.resolve(expandHome(r))), { message: "未配置的仓库别名，且路径不存在" })
        .optional(),
    }),
    target: (a) => a.summary,
    run: async (a) => {
      const summary = `${a.harness ? `[${a.harness}] ` : ""}${a.summary}`;
      const description = [a.description ?? "", a.repo ? `repo: ${a.repo}` : ""].filter(Boolean).join("\n");
      const guid = await board.createTask({ summary, description, section: "dispatch" });
      await dispatcher.reconcile();
      const w = ledger.latest("dispatch", guid);
      return { ok: true, message: "已创建派单，进度会实时更新", target: w?.id ?? guid };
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
    name: "work.retry",
    title: "重试失败的事件 / 飞书写入 / 作业",
    schema: S.id,
    target: (a) => a.id,
    run: async (a) => {
      const w = ledger.get(a.id);
      if (!w) throw new CommandError("not_found", `没有这项工作：${a.id}`);
      if (w.kind === "dispatch") throw new CommandError("invalid", "派单请用“重试”或“返工”");
      if (!ledger.revive(a.id)) throw new CommandError("conflict", "只有失败落定的工作可以重试");
      return { ok: true, message: "已重新排队", target: a.id };
    },
  });

  commands.register({
    name: "work.acknowledge",
    title: "忽略这条失败",
    schema: S.id,
    target: (a) => a.id,
    run: async (a) => {
      if (!ledger.acknowledge(a.id)) throw new CommandError("conflict", "只有失败落定的工作可以忽略");
      return { ok: true, message: "已忽略", target: a.id };
    },
  });

  commands.register({
    name: "job.run",
    title: "立即运行作业",
    schema: z.object({ name: z.string().refine((n) => !!cfg.jobs[n], { message: "未定义的作业" }) }),
    target: (a) => a.name,
    run: async (a) => {
      const j = cfg.jobs[a.name];
      const id = `${a.name}:manual-${Date.now()}`;
      enqueueJob(ledger, id, { name: a.name, task: resolveJobPrompt(cfg, j.prompt), harness: j.harness, notify: j.notify });
      return { ok: true, message: "作业已排队", target: `job:${id}` };
    },
  });

  commands.register({
    name: "kb.write",
    title: "写入文档到知识库（LLM Wiki 源文档或飞书个人知识库）",
    schema: z.object({
      title: z.string().trim().min(1, "请填写文档标题").max(200),
      content: z.string().min(1, "请填写文档内容").max(200_000),
      category: z.string().trim().min(1).max(80).optional(),
      filename: z.string().trim().min(1).max(120).optional(),
      project: z.string().trim().min(1).max(200).optional(),
      rescan: z.boolean().default(true),
    }),
    target: (a) => a.title,
    run: async (a) => {
      if (!cfg.kb.enabled) throw new CommandError("unavailable", "知识库未启用（kb.enabled = false）");
      if (!d.kb) throw new CommandError("unavailable", "知识库模块未初始化");
      const category = a.category ?? (d.kb.isLlmWiki() ? "notes" : (cfg.kb.nodes[0] ?? "00 Inbox"));
      const loc = await d.kb.createDoc(category, a.title, a.content, {
        filename: a.filename,
        project: a.project,
        rescan: a.rescan,
      });
      const isUrl = /^https?:\/\//i.test(loc);
      return {
        ok: true,
        message: d.kb.isLlmWiki() ? `已写入 LLM Wiki 源文件：${loc}` : `已写入知识库：${a.title}`,
        target: loc,
        ...(isUrl ? { url: loc } : {}),
      };
    },
  });

  commands.register({
    name: "kb.sync",
    title: "同步工作图谱知识到 LLM Wiki 并触发索引",
    schema: z.object({ project: z.string().trim().min(1).max(200).optional() }),
    target: (a) => a.project ?? cfg.kb.llm_wiki.project,
    run: async (a) => {
      if (!cfg.kb.enabled || cfg.kb.provider !== "llm_wiki") {
        throw new CommandError("unavailable", "当前知识库不是 llm_wiki（请在 config.yaml 设置 kb.provider: llm_wiki）");
      }
      if (!d.ext?.context?.syncKb) throw new CommandError("unavailable", "工作上下文未启用，无法同步图谱知识");
      const r = await d.ext.context.syncKb(a.project);
      if (r.skipped) return { ok: true, message: r.reason ?? "已跳过同步", target: a.project ?? "" };
      if (r.rescan_deferred) {
        return {
          ok: true,
          message: `LLM Wiki「${r.project_name}」当前处于同步冷却窗口，已延后批量落盘与编织`,
          target: r.project_name ?? "",
        };
      }
      const rescanNote = r.rescanned ? "（已触发重新索引）" : "";
      return {
        ok: true,
        message: `已同步到 LLM Wiki「${r.project_name}」：更新 ${r.written.length} 份、无变化 ${r.unchanged} 份${r.removed ? `、清理 ${r.removed} 份` : ""}${rescanNote}`,
        target: r.project_name ?? "",
      };
    },
  });

  const nonceSchema = z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9_-]{4,64}$/, "nonce 格式无效");

  commands.register({
    name: "setup.send_test_card",
    title: "发送飞书联通测试卡",
    schema: z.object({ nonce: nonceSchema.optional() }),
    target: (a) => a.nonce ?? "handshake",
    run: async (a) => {
      if (!cfg.owner.open_id) {
        throw new CommandError("conflict", "尚未初始化主人 open_id，请先完成飞书登录并运行 bin/pa init");
      }
      const nonce = a.nonce ?? `hs_${randomBytes(6).toString("hex")}`;
      const now = Date.now();
      const cardJson = d.ext?.cards?.setupHandshakeCard?.(nonce);
      const effect = cardJson
        ? cardEffect(`setup:${nonce}`, cardJson)
        : notify("✅ Avatar 飞书私信通道已连通（当前未启用交互卡片，跳过卡片回调验证）。");

      ledger.tx(() => {
        if (d.store) {
          d.store.set("setup.handshake.mode", cardJson ? "card" : "notify");
          d.store.set("setup.handshake.nonce", cardJson ? nonce : "");
          d.store.set("setup.handshake.sent_at", String(now));
        }
        ledger.emitInTx(cardJson ? `card:setup:${nonce}` : `setup:${nonce}`, [effect], `setup-handshake-${nonce}`);
      });

      return {
        ok: true,
        message: cardJson ? "已发送飞书联通测试卡，请在飞书点击卡片按钮完成验证" : "已发送飞书联通测试私信",
        target: nonce,
      };
    },
  });

  commands.register({
    name: "setup.verify_card",
    title: "验证飞书卡片回调",
    schema: z.object({ nonce: nonceSchema }),
    target: (a) => a.nonce,
    run: async (a) => {
      const now = Date.now();
      ledger.tx(() => {
        if (d.store) {
          const latestNonce = d.store.get("setup.handshake.nonce") ?? "";
          const prevVerifiedNonce = d.store.get("setup.handshake.verified_nonce") ?? "";
          d.store.set("setup.handshake.verified_at", String(now));
          // 若当前最新发送的测试卡已被验证，点击更早的旧卡不得把 verified_nonce 回退为旧值
          if (!latestNonce || a.nonce === latestNonce || prevVerifiedNonce !== latestNonce) {
            d.store.set("setup.handshake.verified_nonce", a.nonce);
          }
        }
      });
      return {
        ok: true,
        message: "飞书长连接与卡片回调已打通",
        target: a.nonce,
      };
    },
  });
}
