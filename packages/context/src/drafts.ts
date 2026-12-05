import path from "node:path";
import type { ContextEffect as Effect, ContextHost as App } from "./core/ports.ts";
import { errMsg, log, render, truncate } from "./core/util.ts";
import type { CtxDraftKind } from "./types.ts";
import type { ContextStore, DraftRow, ItemRow, Obs } from "./store.ts";
import { getContextKb, type KnowledgeBase } from "./kb.ts";

/**
 * 草稿（M3 推进）：为事项起草回复 / 跟进 / Meego 评论，或按周起草项目周报。
 * 草稿只是建议：你确认后才变成 outbox 里的对外动作（以你本人身份执行）。
 */

const DAY = 86_400_000;

const fmt = (ms: number, tz: string) =>
  new Intl.DateTimeFormat("zh-CN", { timeZone: tz, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ms));

/** 事项默认适合哪种草稿 */
export function defaultDraftKind(it: ItemRow): CtxDraftKind | undefined {
  if (it.source === "meego" && it.meta.work_item_id) return "meego_comment";
  if (it.kind === "waiting_on") return "followup";
  if (["ask_me", "my_commitment", "risk", "meeting_action", "todo"].includes(it.kind) && it.source === "im") return "reply";
  return undefined;
}

export class Drafter {
  app: App;
  store: ContextStore;
  kb?: KnowledgeBase;
  constructor(app: App, store: ContextStore, kb?: KnowledgeBase) {
    this.app = app;
    this.store = store;
    this.kb = kb;
  }
  private get cfg() {
    return this.app.cfg;
  }

  /** 草稿的发送目标：回复哪条消息 / 发到哪个会话 / 评论哪个 Meego 工作项 */
  target(it: ItemRow, kind: CtxDraftKind): { target: Record<string, string>; label: string; conv?: Obs } {
    if (kind === "meego_comment") {
      const key = String(it.meta.project_key ?? "");
      const id = String(it.meta.work_item_id ?? "");
      if (!key || !id) throw new Error("这个事项没有关联 Meego 工作项");
      return { target: { project_key: key, work_item_id: id, url: String(it.meta.url ?? "") }, label: `Meego #${id} 评论` };
    }
    const isOpenIm = (o: Obs) => o.source === "im" && o.meta.transport !== "personal_web" && !o.id.startsWith("pw:");
    const fromOther = this.store.lastEvidenceObs("item", it.id, (o) => isOpenIm(o) && !o.is_me);
    const any = fromOther ?? this.store.lastEvidenceObs("item", it.id, isOpenIm);
    if (!any) throw new Error("找不到这个事项对应的飞书会话，没法起草消息");
    if (kind === "reply" && fromOther) {
      return {
        target: {
          message_id: String(fromOther.meta.message_id ?? fromOther.id.replace(/^im:/, "")),
          chat_id: fromOther.conv,
          url: fromOther.url,
        },
        label: `回复 ${fromOther.actor_name || "对方"}（${fromOther.conv_name}）`,
        conv: fromOther,
      };
    }
    return {
      target: { chat_id: any.conv, url: any.url },
      label: `${kind === "followup" ? "跟进" : "发到"} ${any.conv_name}${it.counterpart ? `（${it.counterpart}）` : ""}`,
      conv: any,
    };
  }

  private async llm(prompt: string, name: string): Promise<string> {
    const harness = this.cfg.context.harness || this.cfg.roles.brain;
    const logFile = path.join(this.cfg.dataDir, "runs", `draft-${name}-${Date.now()}.log`);
    const r = await this.app.runner.run({
      harness,
      role: "brain",
      prompt,
      cwd: path.join(this.cfg.dataDir, "workspace", "context"),
      tools: "write",
      guardMode: "agent",
      timeoutSec: 300,
      logFile,
      workKind: "context",
      workRef: `draft:${name}`,
      stepName: `draft:${name}`,
    });
    const text = r.text.replace(/^```[\w]*\n?|```$/g, "").trim();
    if (!text) throw new Error(`起草失败（exit ${r.exitCode}${r.timedOut ? "，超时" : ""}）`);
    return text;
  }

  /** 起草前做一次有界只读的 LLM Wiki 检索（短超时、最佳努力，绝不阻断起草，也不向起草模型暴露写权限）。 */
  async wikiBackground(query: string, maxHits = 3): Promise<string> {
    const kb = this.kb ?? getContextKb(this.app);
    if (!kb?.isLlmWiki()) return "";
    const q = query.trim();
    if (!q) return "";
    try {
      const res = await kb.llmWiki.search(q, { topK: maxHits, includeContent: false, timeoutMs: 5_000 });
      if (!res.results.length) return "";
      const lines = res.results.slice(0, maxHits).map((h) => {
        const safePath = truncate((h.path || "").replace(/\s+/g, " ").trim(), 120);
        const safeTitle = truncate((h.title || "").replace(/\s+/g, " ").trim(), 80);
        const snip = truncate((h.snippet || "").replace(/\s+/g, " ").trim(), 160);
        return `- [${safePath}] ${safeTitle}${snip ? `：${snip}` : ""}`;
      });
      return `LLM Wiki 相关知识（只读参考）：\n${lines.join("\n")}`;
    } catch (e) {
      log("warn", "起草前检索 LLM Wiki 背景失败，仅使用工作图谱上下文", { err: errMsg(e) });
      return "";
    }
  }

  async forItem(itemId: string, kind?: CtxDraftKind): Promise<DraftRow> {
    const it = this.store.item(itemId);
    if (!it) throw new Error(`没有这个事项：${itemId}`);
    const k = kind ?? defaultDraftKind(it);
    if (!k || k === "weekly_report" || k === "kb_entry") throw new Error("这个事项没有合适的草稿类型");
    const { target, label, conv } = this.target(it, k);
    const tz = this.cfg.owner.timezone;
    const p = this.store.project(it.project_id);
    const parent = p?.parent_id ? this.store.project(p.parent_id) : undefined;
    const convText = conv
      ? this.store
          .convObs(conv.conv, Date.now() - 7 * DAY, 30)
          .map((o) => `${fmt(o.time, tz)} ${o.is_me ? "【我】" : o.actor_name}: ${truncate(o.text, 300)}`)
          .join("\n")
      : "（无）";
    const task = {
      reply: `回复 ${target.message_id ? "对方最近的这条消息" : "对方"}，就「${it.title}」给出答复或进展。`,
      followup: `礼貌地跟进「${it.title}」，询问对方（${it.counterpart || "相关同事"}）的进展或预计时间。`,
      meego_comment: `为 Meego 工作项写一条进展评论：说明「${it.title}」当前的实际进展、下一步和预计时间。`,
    }[k];
    const projParts: string[] = [];
    if (p) {
      const headerName = parent ? `${parent.name} / ${p.name}` : p.name;
      const knw = [
        ...this.store.knowledge({ project_id: p.id, limit: 5 }),
        ...(parent ? this.store.knowledge({ project_id: parent.id, limit: 2 }) : []),
      ];
      projParts.push(
        `${headerName}：${p.stage || p.description || ""}`,
        ...knw.map((x) => `- ${x.title}：${truncate(x.content, 120)}`),
      );
    }
    const wikiQuery = [p?.name, it.title]
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);
    const wikiBg = await this.wikiBackground(wikiQuery, 3);
    if (wikiBg) projParts.push("", wikiBg);

    const prompt = render(this.app.loadPrompt("context-draft.md"), {
      owner_name: this.app.store.get("ctx.owner_name") ?? "主人",
      now: new Date().toLocaleString("zh-CN", { timeZone: tz }),
      task,
      item: `${it.title}（类型 ${it.kind}，对方 ${it.counterpart || "-"}，建议下一步：${it.next_step || "-"}）`,
      project: projParts.join("\n").trim() || "（无）",
      conversation: convText,
      format: k === "meego_comment" ? "3~6 行，可用「进展 / 下一步 / 风险」分行。" : "1~4 句话，不超过 200 字。",
    });
    const content = await this.llm(prompt, k);
    return this.store.addDraft({ item_id: it.id, project_id: it.project_id, kind: k, target, target_label: label, content });
  }

  /** 周报草稿：按项目汇总这段时间的动态、知识、关闭和打开的事项 */
  async weekly(days = 7): Promise<DraftRow> {
    const since = Date.now() - days * DAY;
    const tz = this.cfg.owner.timezone;
    const projects = this.store.projects();
    const lines: string[] = [];
    for (const p of projects) {
      const ups = this.store.updates({ project_id: p.id, since, limit: 10 });
      const done = this.store.items({ status: ["done"], project_id: p.id, limit: 50 }).filter((i) => (i.closed_at ?? 0) >= since);
      const open = this.store.items({ status: ["open"], project_id: p.id, limit: 50 }).filter((i) => !i.meta.legacy);
      if (!ups.length && !done.length) continue;
      lines.push(`## ${p.name}（${p.stage || "阶段未知"}）`);
      for (const u of ups) lines.push(`- 动态 ${fmt(u.time, tz)}：${u.summary}`);
      for (const i of done.slice(0, 10)) lines.push(`- 完成：${i.title}`);
      for (const i of open.filter((x) => x.priority === "high" || x.kind === "risk").slice(0, 6)) lines.push(`- 进行中/风险：${i.title}`);
    }
    if (!lines.length) throw new Error("这段时间没有可写进周报的进展");
    const prompt = render(this.app.loadPrompt("context-draft.md"), {
      owner_name: this.app.store.get("ctx.owner_name") ?? "主人",
      now: new Date().toLocaleString("zh-CN", { timeZone: tz }),
      task: `根据下面整理好的素材，写一份最近 ${days} 天的个人工作周报。`,
      item: "（见项目背景）",
      project: lines.join("\n"),
      conversation: "（无）",
      format: "Markdown：按项目分节，每节 2~5 条要点（本周进展 / 风险 / 下周计划），开头一句总述。",
    });
    const content = await this.llm(prompt, "weekly");
    const date = new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date());
    const labelPrefix = this.cfg.context.kb.enabled && this.cfg.context.kb.provider === "llm_wiki" ? "LLM Wiki" : "我的文档库";
    return this.store.addDraft({ item_id: "", project_id: "", kind: "weekly_report", target: { title: `周报 ${date}` }, target_label: `${labelPrefix} · 周报 ${date}`, content });
  }

  /** 确认草稿：变成对外动作（outbox） */
  effectFor(d: DraftRow, content: string): Effect {
    switch (d.kind) {
      case "reply":
        if (d.target.transport === "personal_web") {
          throw new Error("该历史草稿来自旧版个人 Web 通道且缺少开放平台会话 ID，请丢弃后重新起草");
        }
        if (d.target.message_id) return { op: "im.reply", args: { message_id: d.target.message_id, text: content, draft_id: d.id } };
        if (d.target.chat_id) return { op: "im.send", args: { chat_id: d.target.chat_id, text: content, draft_id: d.id } };
        throw new Error("草稿缺少有效的飞书消息或会话目标，请丢弃后重新起草");
      case "followup":
        if (d.target.transport === "personal_web" || !d.target.chat_id) {
          throw new Error("该草稿缺少有效的飞书开放平台会话 ID，请丢弃后重新起草");
        }
        return { op: "im.send", args: { chat_id: d.target.chat_id, text: content, draft_id: d.id } };
      case "meego_comment":
        if (!d.target.project_key || !d.target.work_item_id) throw new Error("草稿缺少有效的 Meego 工作项信息");
        return { op: "meego.comment", args: { project_key: d.target.project_key, work_item_id: d.target.work_item_id, content, draft_id: d.id } };
      case "weekly_report":
        return { op: "doc.create", args: { title: d.target.title || "周报", markdown: content, draft_id: d.id } };
      case "kb_entry":
        throw new Error("知识沉淀草稿直接写入工作图谱与知识库，不走飞书 outbox");
    }
  }
}
