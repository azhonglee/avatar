import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Cron } from "croner";
import { z } from "zod";
import type { App } from "../app.ts";
import { ROOT, type ContextSchedule } from "../config.ts";
import { consoleBaseUrl, serverToken, signLoginTicket } from "../server/url.ts";
import { CommandError } from "../commands.ts";
import { card as cardEffect, notify, PermanentEffectError } from "../effects.ts";
import type { Handler } from "../engine.ts";
import { loadPrompt } from "../harness.ts";
import type { Effect, NotifyKind } from "../ledger.ts";
import { localMinutes, parseHHMM } from "../notify-prefs.ts";
import type { CommandResult } from "../platform-types.ts";
import type { AccessContext } from "../sync.ts";
import { deepFind, errMsg, log, render, runProcess, truncate } from "../util.ts";
import { draftCard, eveningCard, itemCard, KIND_LABEL, morningCard, type CtxRenderCtx } from "./cards.ts";
import {
  BRAIN_GLOBAL_SCOPE,
  BRAIN_GLOBAL_TITLE,
  buildBrainIndex,
  buildProjectContextPack,
  matchProjectsByText,
  projectScope,
  resolveConvProject,
  runContextQuery,
  scopeForConv,
  SessionManager,
  type ContextQueryArgs,
  type ScopeTarget,
} from "./brain.ts";
import { runContextCli, runKbCli } from "./cli.ts";
import { Connectors, relinkMeegoItems } from "./connectors.ts";
import { defaultDraftKind, Drafter } from "./drafts.ts";
import { FocusManager } from "./focus.ts";
import { getContextKb, KnowledgeBase, setContextKb } from "./kb.ts";
import { bestEffortSyncKnowledgeToLlmWiki, hasDueLlmWikiSync, syncContextKnowledgeToLlmWiki } from "./kb-sync.ts";
import type { GatewayAnchor } from "../gateway/protocol.ts";
import { inspectPersonalWebBoundary, inspectPersonalWebGateway, legacyPersonalWebArtifacts, PersonalWebBridge } from "./personal-web.ts";
import { ContextStore, norm, type ItemRow, type ProjectRow } from "./store.ts";
import type {
  CtxConflictView,
  CtxConvFocusView,
  CtxConvTier,
  CtxCycleReport,
  CtxDraftKind,
  CtxDraftView,
  CtxItemDetail,
  CtxItemStatus,
  CtxItemView,
  CtxKnowledgeView,
  CtxPersonView,
  CtxProjectDetail,
  CtxProjectSummary,
  CtxSessionView,
  CtxStatus,
  CtxToday,
  CtxUpdateView,
} from "./types.ts";
import { splitProject, Understander, UnderstandParseError, type SplitResult } from "./understand.ts";
import { ContextViews, startOfDay } from "./views.ts";

/**
 * 工作上下文模块：
 *   采集（Meego / 飞书任务 / 消息 / 妙记 / 日历） → 理解（模型抽取项目、事项、知识、动态、人、冲突，带证据）
 *   → 视图（今天 / 项目 / 事项 / 知识 / 动态 / 人） → 主动反馈（晨间卡、收尾卡、实时提醒）
 *   → 推进（起草回复 / 跟进 / Meego 评论 / 周报，你确认后以你本人身份执行；可选委托给 Agent）。
 *
 * 自主等级：
 *   L0 提醒（卡片）  L1 起草（需确认）  L2 只影响你自己的低风险动作（autonomy 开关）  L3 委托（dispatch.create）
 * 对外可见的动作（发消息、写 Meego、建文档）永远只在你确认草稿后发生。
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MINUTES_PER_DAY = 1440;

/**
 * 判断某个时刻（按 timeZone 的本地分钟）是否命中工作上下文的定时采集槽位：
 *   - 未配置活跃时段（起止均留空或无效/相同）：全天按 active_interval_min 运行（相对 00:00 对齐）；
 *   - 处于活跃时段 [active_start, active_end)（支持跨午夜）：相对 active_start 每 active_interval_min 分钟运行；
 *   - 处于非活跃时段 [active_end, active_start)：idle_interval_min === 0 时暂停，否则相对 active_end 每 idle_interval_min 分钟运行。
 */
export function shouldRunContextCycle(ts: number, schedule: ContextSchedule, timeZone: string): boolean {
  const m = localMinutes(ts, timeZone);
  const s = parseHHMM(schedule.active_start);
  const e = parseHHMM(schedule.active_end);

  if (s === undefined || e === undefined || s === e) {
    const interval = schedule.active_interval_min;
    return interval > 0 && m % interval === 0;
  }

  const inActive = s < e ? m >= s && m < e : m >= s || m < e;
  if (inActive) {
    const interval = schedule.active_interval_min;
    if (interval <= 0) return false;
    return ((m - s + MINUTES_PER_DAY) % MINUTES_PER_DAY) % interval === 0;
  }

  const interval = schedule.idle_interval_min;
  if (interval <= 0) return false;
  return ((m - e + MINUTES_PER_DAY) % MINUTES_PER_DAY) % interval === 0;
}

type CtxPayload =
  | { task: "cycle" }
  | { task: "draft"; item_id: string; kind?: CtxDraftKind }
  | { task: "weekly"; days: number }
  | { task: "split"; project_id: string };

export class ContextService {
  app: App;
  store: ContextStore;
  focus: FocusManager;
  sessions: SessionManager;
  connectors: Connectors;
  understander: Understander;
  views: ContextViews;
  drafter: Drafter;
  personalWeb: PersonalWebBridge;
  running = false;

  constructor(app: App, kb?: KnowledgeBase) {
    this.app = app;
    this.store = new ContextStore(app.store.db);
    this.focus = new FocusManager(app, this.store);
    this.sessions = new SessionManager(app, this.store);
    this.connectors = new Connectors(app, this.store, this.focus);
    this.understander = new Understander(app, this.store, this.sessions);
    this.views = new ContextViews(app, this.store, this.focus, this.sessions);
    this.drafter = new Drafter(app, this.store, kb);
    this.personalWeb = new PersonalWebBridge(app, this.store, {
      onAgentTrigger: (t) => {
        if (
          this.app.ledger.enqueue({
            id: `chat:pw:${t.message_id}`,
            kind: "chat",
            ref: "personal_web.agent_trigger",
            payload: t as unknown as Record<string, unknown>,
          })
        ) {
          this.app.engine.kick();
        }
      },
      onNeedsLogin: (reason) => {
        const day = this.today();
        this.app.ledger.emit(
          "context:pw-needs-login",
          [notify(`⚠️ 飞书个人 Web 独立网关不可用或登录已失效（${truncate(reason, 200)}）。请在网关侧运行 \`feishu-gateway login\` 或检查网关服务；期间工作上下文与知识库定时采集不受影响。`, "failure")],
          `pw-needs-login-${day}`,
        );
        this.app.engine.kick();
      },
    });
  }

  private get cfg() {
    return this.app.cfg;
  }

  renderCtx(notice?: string): CtxRenderCtx {
    const { cfg } = this;
    return {
      consoleBase: cfg.server.enabled ? consoleBaseUrl(cfg.server.host, cfg.server.port) : "",
      consoleTicket: cfg.server.enabled ? signLoginTicket(serverToken(this.app)) : undefined,
      timezone: cfg.owner.timezone,
      notice,
    };
  }

  cardsOn(): boolean {
    return !!this.app.ext.cards && this.cfg.cards.enabled;
  }

  private emitCard(key: string, json: Record<string, unknown>, kind?: NotifyKind, dedupe?: string): void {
    this.app.ledger.emit(`card:${key}`, [cardEffect(key, json, kind)], dedupe);
    this.app.engine.kick();
  }

  draftable(it: Pick<CtxItemView, "id">): boolean {
    const row = this.store.item(it.id);
    if (!row) return false;
    const k = defaultDraftKind(row);
    if (!k) return false;
    try {
      this.drafter.target(row, k);
      return true;
    } catch {
      return false;
    }
  }

  // ───────── 周期 ─────────

  enqueue(id: string, payload: CtxPayload): boolean {
    const added = this.app.ledger.enqueue({ id: `context:${id}`, kind: "context", ref: payload.task, payload });
    if (added) this.app.engine.kick();
    return added;
  }

  /** 一轮：唤醒稍后事项 → 采集 → 理解 → 挂接 → 提醒 / 自主动作 */
  async cycle(workId: string, signal?: AbortSignal): Promise<CtxCycleReport> {
    const rep: CtxCycleReport = { skipped: false, sources: [], convs: 0, created: 0, closed: 0, knowledge: 0, updates: 0, conflicts: 0, rejected: 0, nudged: 0, errors: [] };
    if (this.running) return { ...rep, skipped: true };
    this.running = true;
    const kv = this.app.store;
    try {
      this.store.wakeSnoozed();
      rep.sources = await this.connectors.pullAll();
      for (const s of rep.sources) if (s.error) rep.errors.push(`${s.source}: ${s.error}`);
      await this.ensureOwnerName();
      const created: ItemRow[] = [];
      if (this.cfg.context.understand) {
        // 每轮最多理解 max_convs_per_cycle 个会话批次；按图谱关注分级（直接信号 / focus 优先，digest 到点再批处理，cold 跳过）
        let budget = this.cfg.context.max_convs_per_cycle;
        const par = this.cfg.context.understand_parallel;
        const failedInCycle = new Set<string>();
        while (budget > 0 && !signal?.aborted) {
          const plan = this.focus.planPending(Date.now(), true);
          const candidates = plan.ready.filter((c) => !failedInCycle.has(c.conv));
          if (!candidates.length) break;
          // 按顶层项目作用域归组：同项目跨群进入同一项目滚动会话（串行连贯），不同项目之间仍可并行
          const byScope = new Map<string, { target: ScopeTarget; convs: typeof candidates }>();
          for (const c of candidates) {
            const target = scopeForConv(this.store, this.focus, c.conv, c.conv_name);
            const cur = byScope.get(target.scope);
            if (cur) cur.convs.push(c);
            else byScope.set(target.scope, { target, convs: [c] });
          }
          const rolling = this.sessions.isRollingEnabled(this.cfg.context.harness || this.cfg.roles.brain);
          const groups: { target: ScopeTarget; convs: typeof candidates }[] = [];
          let pickBudget = budget;
          if (rolling) {
            for (const g of byScope.values()) {
              if (groups.length >= par || pickBudget <= 0) break;
              const slice = g.convs.slice(0, Math.min(8, pickBudget));
              if (!slice.length) continue;
              groups.push({ target: g.target, convs: slice });
              pickBudget -= slice.length;
            }
          } else {
            for (const g of byScope.values()) {
              for (let i = 0; i < g.convs.length && groups.length < par && pickBudget > 0; i += 8) {
                const slice = g.convs.slice(i, i + Math.min(8, pickBudget));
                if (!slice.length) continue;
                groups.push({ target: g.target, convs: slice });
                pickBudget -= slice.length;
              }
            }
          }
          if (!groups.length) break;
          const results = await Promise.allSettled(groups.map((g) => this.understander.runBatch(workId, g.convs, signal, g.target)));
          if (signal?.aborted) throw new Error("aborted");
          let progress = 0;
          results.forEach((res, gi) => {
            if (res.status === "fulfilled") {
              const r = res.value;
              progress += r.fresh;
              budget -= Math.max(1, r.convs.length);
              rep.convs += r.convs.length;
              rep.created += r.created.length;
              rep.closed += r.closed.length;
              rep.knowledge += r.knowledge;
              rep.updates += r.updates;
              rep.conflicts += r.conflicts;
              rep.rejected += r.rejected;
              created.push(...r.created);
              for (const c of r.convs) kv.db.prepare("DELETE FROM kv WHERE k = ?").run(`ctx.fail.${c}`);
              return;
            }
            const failedConvs = groups[gi].convs;
            budget -= failedConvs.length;
            for (const c of failedConvs) failedInCycle.add(c.conv);
            const reason = truncate(errMsg(res.reason), 300);
            rep.errors.push(`理解失败：${reason}`);
            log("warn", "理解批次失败", { err: reason, scope: groups[gi].target.scope, convs: failedConvs.map((c) => c.conv_name) });
            // 只在模型输出无法解析时按会话累计失败并在第 3 次跳过；spawn ENOENT / 超时 / 无输出等环境故障保留待处理，修复后继续跑
            if (res.reason instanceof UnderstandParseError) {
              for (const c of failedConvs) {
                const n = Number(kv.get(`ctx.fail.${c.conv}`) ?? 0) + 1;
                kv.set(`ctx.fail.${c.conv}`, String(n));
                if (n >= 3) {
                  const skipped = this.store.skipConv(c.conv);
                  log("warn", "会话理解连续失败，已跳过", { conv: c.conv_name, skipped, err: reason });
                }
              }
            }
          });
          if (!progress) break; // 本轮全部失败或没有进展：等下一轮
        }
      }
      relinkMeegoItems(this.store);
      this.store.mergeConflicts();
      this.markNotImportant();
      this.syncDrafts();
      rep.nudged = this.nudge(created);
      this.autonomy(created);
      if (
        rep.knowledge > 0 ||
        rep.updates > 0 ||
        (getContextKb(this.app)?.isLlmWiki() && this.cfg.kb.llm_wiki.sync_context && hasDueLlmWikiSync(this.app.store, this.cfg.kb.llm_wiki.rescan_cooldown_min))
      ) {
        await bestEffortSyncKnowledgeToLlmWiki(this.app, this.store);
      }
      kv.set("ctx.last_cycle", String(Date.now()));
      kv.set("ctx.last_error", rep.errors.join("\n").slice(0, 1000));
      kv.set("ctx.last_report", JSON.stringify(rep));
      return rep;
    } catch (e) {
      kv.set("ctx.last_error", truncate(errMsg(e), 1000));
      throw e;
    } finally {
      this.running = false;
    }
  }

  /** 为个人 Web 触发的 Agent 按需经网关读取并格式化最近会话背景（纯内存读取，不落库 ctx_obs）。 */
  async personalWebRecentContext(
    opts: { conv: string; conv_name: string; exclude_obs_id?: string; anchor?: GatewayAnchor },
    signal?: AbortSignal,
  ): Promise<string> {
    return this.personalWeb.readRecentContext(opts, signal);
  }

  private async ensureOwnerName(): Promise<void> {
    if (this.app.store.get("ctx.owner_name")) return;
    try {
      const st = await this.app.lark.authStatus();
      const ids = (st.identities ?? {}) as Record<string, { userName?: string; user_name?: string } | undefined>;
      const name = String(ids.user?.userName ?? ids.user?.user_name ?? deepFind(st, "userName") ?? deepFind(st, "user_name") ?? deepFind(st, "name") ?? "");
      if (name) this.app.store.set("ctx.owner_name", name);
    } catch (e) {
      log("warn", "取不到你的飞书名字", { err: errMsg(e) });
    }
  }

  /** 你说不重要的类型（context.not_important）：标题匹配的未关闭事项自动降为不重要 */
  markNotImportant(): number {
    const res = this.cfg.context.not_important.flatMap((p) => {
      try {
        return [new RegExp(p, "i")];
      } catch {
        return [];
      }
    });
    if (!res.length) return 0;
    let n = 0;
    for (const it of this.store.items({ status: ["open", "snoozed"], limit: 5000 })) {
      if (it.feedback || !res.some((re) => re.test(it.title))) continue;
      this.store.setItemField(it.id, { feedback: "unimportant", meta: { auto_unimportant: true } });
      n++;
    }
    return n;
  }

  /** 实时提醒：新出现的、近期的、高优先级的请求 / 风险 / 快到期的承诺。每轮最多 3 条。 */
  nudge(created: ItemRow[], now = Date.now()): number {
    if (!this.cfg.context.nudge) return 0;
    const picks = created
      .map((c) => this.store.item(c.id))
      .filter((it): it is ItemRow => !!it && it.status === "open" && !it.nudged_at && !it.meta.needs_review && !it.meta.legacy && !it.feedback && it.last_seen >= now - 6 * HOUR)
      .filter((it) => {
        const p = this.store.project(it.project_id);
        if (this.store.hidden(p)) return false;
        const urgent = (it.kind === "ask_me" || it.kind === "risk") && it.priority === "high";
        const dueSoon = !!it.due && it.due < now + 2 * DAY && (it.kind === "ask_me" || it.kind === "my_commitment");
        return urgent || dueSoon;
      })
      .slice(0, 3);
    for (const it of picks) {
      this.store.setItemField(it.id, { nudged_at: now });
      this.sendItem(it.id, undefined, "nudge", `ctx-nudge-${it.id}`);
    }
    return picks.length;
  }

  sendItem(id: string, notice?: string, kind?: NotifyKind, dedupe?: string): void {
    const d = this.views.itemDetail(id, []);
    if (!d) return;
    if (this.cardsOn()) return this.emitCard(`ctx-item:${id}`, itemCard(d, this.renderCtx(notice), this.draftable(d)), kind, dedupe);
    if (notice) return; // 没启用卡片时，操作结果不再私信
    const ev = d.evidence[0];
    const text = `**${KIND_LABEL[d.kind] ?? "提醒"}：${d.title}**\n${[d.project_name, d.counterpart && `对方 ${d.counterpart}`, d.next_step && `建议：${d.next_step}`].filter(Boolean).join(" ｜ ")}${ev ? `\n> ${truncate(ev.quote, 120)}` : ""}`;
    this.app.ledger.emit(`context:item:${id}`, [notify(text, kind)], dedupe);
    this.app.engine.kick();
  }

  /** L2：只影响你自己的低风险动作 */
  autonomy(created: ItemRow[]): void {
    if (!this.cfg.context.autonomy.create_own_todo) return;
    for (const it of created) {
      const cur = this.store.item(it.id);
      if (!cur || cur.kind !== "my_commitment" || cur.status !== "open" || cur.meta.needs_review || cur.meta.own_task) continue;
      const ev = this.store.lastEvidenceObs("item", cur.id);
      const e: Effect = {
        op: "task.create_own",
        args: { summary: cur.title, description: `${cur.next_step ? `下一步：${cur.next_step}\n` : ""}${ev?.url ? `来源：${ev.url}` : ""}`.trim() || cur.title, due: cur.due ? new Date(cur.due).toISOString() : undefined, item_id: cur.id },
      };
      this.store.setItemField(cur.id, { meta: { own_task: true } });
      this.app.ledger.emit(`context:own-todo:${cur.id}`, [e], `ctx-own-${cur.id}`);
    }
  }

  // ───────── 晨间 / 收尾 ─────────

  today(): string {
    return new Intl.DateTimeFormat("en-CA", { timeZone: this.cfg.owner.timezone }).format(new Date());
  }

  renderMorning(date: string, notice?: string, dedupe?: string): void {
    const t = { ...this.views.today(this.running), date };
    const draftable = (it: CtxItemView) => this.draftable(it);
    this.emitCard(`ctx-morning:${date}`, morningCard(t, this.renderCtx(notice), draftable), notice ? undefined : "brief", dedupe);
  }

  eveningView(date: string) {
    const sod = startOfDay(this.cfg.owner.timezone);
    const open = this.views.openItems();
    return {
      date,
      closed: this.store.closedSince(sod).map((i) => this.views.itemView(i)),
      asks: open.filter((i) => i.kind === "ask_me"),
      tomorrow: open.filter((i) => !i.needs_review).slice(0, 3),
      changes: this.store.updates({ since: sod, limit: 20 }).map((u) => this.views.updateView(u)),
    };
  }

  renderEvening(date: string, notice?: string, dedupe?: string): void {
    this.emitCard(`ctx-evening:${date}`, eveningCard(this.eveningView(date), this.renderCtx(notice)), notice ? undefined : "brief", dedupe);
  }

  sendDigest(mode: "morning" | "evening"): void {
    const date = this.today();
    if (this.cardsOn()) {
      if (mode === "morning") this.renderMorning(date, undefined, `ctx-morning-${date}`);
      else this.renderEvening(date, undefined, `ctx-evening-${date}`);
      return;
    }
    this.app.ledger.emit("context:digest", [notify(this.digestText(mode), "brief")], `ctx-${mode}-${date}`);
    this.app.engine.kick();
  }

  digestText(mode: "morning" | "evening"): string {
    const tz = this.cfg.owner.timezone;
    if (mode === "morning") {
      const t = this.views.today(this.running);
      const lines = [`**今天 · ${t.date}**`];
      if (t.focus.length) lines.push("**先做这几件**", ...t.focus.slice(0, 6).map((i, n) => `${n + 1}. 【${KIND_LABEL[i.kind]}】${i.title}${i.project_name ? `（${i.project_name}）` : ""}`));
      if (t.conflicts.length) lines.push("**需要你判断**", ...t.conflicts.slice(0, 3).map((c) => `- ${c.topic}`));
      if (t.meetings.length) lines.push("**今天的会**", ...t.meetings.map((m) => `- ${new Date(m.start).toLocaleTimeString("zh-CN", { timeZone: tz, hour: "2-digit", minute: "2-digit" })} ${m.summary}`));
      return lines.join("\n");
    }
    const v = this.eveningView(this.today());
    return [`**收尾 · ${v.date}**`, `今天关掉 ${v.closed.length} 件，还欠着别人 ${v.asks.length} 件。`, ...v.tomorrow.map((i, n) => `${n + 1}. ${i.title}`)].join("\n");
  }

  // ───────── 草稿 ─────────

  renderDraft(id: string, notice?: string): void {
    const d = this.store.draft(id);
    if (!d || !this.cardsOn()) return;
    const it = d.item_id ? this.store.item(d.item_id) : undefined;
    this.emitCard(`ctx-draft:${id}`, draftCard(this.views.draftView(d), this.renderCtx(notice), it?.title ?? ""));
  }

  /**
   * 草稿对应的对外动作落定后，回写草稿状态。状态从 outbox 推导（总线只是提示）：
   * 落定事件、每轮周期、每次读取草稿列表时都会对一遍，进程中途退出也不会卡在“发送中”。
   */
  syncDraft(id: string, render = true): void {
    const d = this.store.draft(id);
    if (!d || d.status !== "approved") return;
    const fx = this.app.ledger.effectsOf(`ctx-draft:${id}`).at(-1);
    if (!fx || !fx.terminal) return;
    if (fx.state === "done") {
      const url = this.app.store.get(`effect.result.${fx.id}`);
      this.store.setDraft(d.id, { status: "sent", error: "", ...(url ? { target: { ...d.target, url } } : {}) });
      // 回复 / 评论发出去了：记一笔，不自动关闭事项，等下一轮证据（对方确认等）
      if (d.item_id) this.store.setItemField(d.item_id, { meta: { replied_at: Date.now() } });
    } else {
      this.store.setDraft(d.id, { status: "failed", error: fx.error || `发送失败（${fx.state}）` });
    }
    if (render) this.renderDraft(d.id);
  }

  syncDrafts(): void {
    for (const d of this.store.drafts({ status: ["approved"] })) this.syncDraft(d.id);
  }

  // ───────── 引擎 ─────────

  handler(): Handler<CtxPayload> {
    return {
      kind: "context",
      concurrency: 2,
      maxAttempts: 2,
      run: async (item, ctx) => {
        const p = item.payload;
        if (p.task === "cycle") {
          const r = await this.cycle(item.id, ctx.signal);
          this.app.ledger.transition(item, { state: r.skipped ? "skipped" : "done", terminal: true, payload: { ...p, report: r } as never });
          return;
        }
        if (p.task === "draft") {
          const d = await this.drafter.forItem(p.item_id, p.kind);
          this.app.ledger.transition(item, { state: "done", terminal: true, payload: { ...p, draft_id: d.id } as never });
          this.renderDraft(d.id);
          return;
        }
        if (p.task === "split") {
          const r = await splitProject(this.understander, item.id, p.project_id, ctx.signal);
          this.app.ledger.transition(item, { state: "done", terminal: true, payload: { ...p, result: r } as never });
          await bestEffortSyncKnowledgeToLlmWiki(this.app, this.store);
          return;
        }
        if (p.task === "weekly") {
          const d = await this.drafter.weekly(p.days);
          this.app.ledger.transition(item, { state: "done", terminal: true, payload: { ...p, draft_id: d.id } as never });
          this.renderDraft(d.id);
          return;
        }
        this.app.ledger.transition(item, { state: "skipped", terminal: true });
      },
      onExhausted: (item, err) => {
        const p = item.payload;
        if (p.task === "cycle") return { patch: { state: "errored" } };
        const what = p.task === "draft" ? "起草" : p.task === "split" ? "拆分子项目" : "周报草稿";
        return { patch: { state: "errored" }, effects: [notify(`⚠️ ${what}没有成功：${truncate(err, 300)}`, "failure")] };
      },
    };
  }

  /** 常驻进程的定时任务 */
  start(): { stop(): void } {
    const c = this.cfg.context;
    const legacy = legacyPersonalWebArtifacts(this.cfg);
    if (legacy.files.length || legacy.externalFiles.length || legacy.envKeys.length) {
      log("warn", `发现旧版遗留的个人 Web 会话凭据，同一系统用户下的 worker 仍可能读到；请清理残留文件并移除 ${legacy.envKeys.join(" / ") || "旧凭据变量"}`, {
        files: legacy.files,
        external_files: legacy.externalFiles,
        env: legacy.envKeys,
      });
    }
    const opts = { timezone: this.cfg.owner.timezone, protect: true };
    const slot = (cr: Cron) => (cr.currentRun() ?? new Date()).toISOString().slice(0, 16);
    const guard = (name: string, fn: (cr: Cron) => void) => (cr: Cron) => {
      try {
        fn(cr);
      } catch (e) {
        log("error", `${name} 失败`, { err: errMsg(e) });
      }
    };
    const crons = [
      // 使用 UTC 分钟边界驱动 tick，避免 croner 在 DST 回拨重复小时内跳小时或陷入紧循环；
      // 活跃/非活跃时段判断在 shouldRunContextCycle 内按 owner.timezone 实时换算。
      new Cron(
        "* * * * *",
        { timezone: "UTC", protect: true },
        guard("工作上下文采集", (cr) => {
          const at = cr.currentRun() ?? new Date();
          if (shouldRunContextCycle(at.getTime(), this.cfg.context.schedule, this.cfg.owner.timezone)) {
            void this.enqueue(`cycle:${at.toISOString().slice(0, 16)}`, { task: "cycle" });
          }
        }),
      ),
      new Cron(c.morning, opts, guard("晨间卡", () => this.sendDigest("morning"))),
      new Cron(c.evening, opts, guard("收尾卡", () => this.sendDigest("evening"))),
      new Cron(c.weekly, opts, guard("周报草稿", (cr) => void this.enqueue(`weekly:${slot(cr)}`, { task: "weekly", days: 7 }))),
    ];
    // 启动后先跑一轮（停机期间的消息）
    const t = setTimeout(() => this.enqueue(`cycle:start-${Date.now()}`, { task: "cycle" }), 5000);
    const pw = this.personalWeb.start();
    return {
      stop: () => {
        clearTimeout(t);
        pw.stop();
        crons.forEach((x) => x.stop());
      },
    };
  }

  /** 为前台 Layer 1 大脑构建全局工作图谱概览 + 自动命中的 Layer 2 项目上下文包（非主人调用返回空，严守隐私隔离） */
  brainContext(opts: { text: string; conv?: string; conv_name?: string; trustedOwner: boolean }): {
    globalOverview: string;
    projectContext: string;
    matchedProjectName: string;
    matchedProjectId: string;
  } {
    if (!opts.trustedOwner) {
      return { globalOverview: "", projectContext: "", matchedProjectName: "", matchedProjectId: "" };
    }
    const tz = this.cfg.owner.timezone;
    const globalOverview = buildBrainIndex(this.store, this.views);
    // 单轮直通路由：提问命中唯一项目 -> 预加载该项目；显式命中 2+ 个顶层项目 -> 保持全局对比，不回退到单一群项目；0 命中 -> 按所在会话归属回退
    const textMatches = matchProjectsByText(this.store, opts.text);
    const matched =
      textMatches.length === 1
        ? textMatches[0]
        : textMatches.length > 1
          ? undefined
          : opts.conv
            ? resolveConvProject(this.store, this.focus, opts.conv, opts.conv_name ?? "")
            : undefined;
    const projectContext = matched
      ? buildProjectContextPack(this.store, matched.id, tz, { days: 14, includeEvidence: true, maxChars: 6000 })
      : "";
    return {
      globalOverview,
      projectContext,
      matchedProjectName: matched?.name ?? "",
      matchedProjectId: matched?.id ?? "",
    };
  }

  /** 统一只读查询入口（供 CLI 与 Layer 1 大脑工具调用） */
  query(args: ContextQueryArgs): { text: string; data: unknown } {
    return runContextQuery(this.store, this.views, this.focus, this.sessions, this.cfg.owner.timezone, args);
  }

  /** 立即拆分一个项目（命令行用） */
  async splitNow(key: string): Promise<SplitResult> {
    const p = this.store.findProject(key);
    if (!p) throw new Error(`没有找到项目：${key}`);
    const id = `split:${p.id}:${Date.now()}`;
    this.enqueue(id, { task: "split", project_id: p.id });
    await this.app.engine.drain(["context"]);
    const w = this.app.ledger.get<{ result?: SplitResult }>(`context:${id}`);
    if (w?.payload.result) return w.payload.result;
    throw new Error(`拆分没有完成：${w?.state ?? "未知"}${w?.error ? `（${w.error}）` : ""}`);
  }

  async runOnce(): Promise<CtxCycleReport> {
    const id = `cycle:manual-${Date.now()}`;
    this.enqueue(id, { task: "cycle" });
    await this.app.engine.drain(["context", "effect"]);
    const w = this.app.ledger.get<{ report?: CtxCycleReport }>(`context:${id}`);
    if (w?.payload.report) return w.payload.report;
    throw new Error(`采集没有完成：${w?.state ?? "未知"}${w?.error ? `（${w.error}）` : ""}`);
  }

  // ───────── 查询 ─────────

  items(f: { status?: string; kind?: string; project?: string; q?: string }): CtxItemView[] {
    let list: CtxItemView[];
    if (!f.status || f.status === "open") list = this.views.openItems();
    else if (f.status === "review") list = this.views.openItems().filter((i) => i.needs_review);
    else {
      const status = f.status === "all" ? undefined : ([f.status] as CtxItemStatus[]);
      list = this.store.items({ status, limit: 1000 }).map((i) => this.views.itemView(i));
    }
    if (f.kind) list = list.filter((i) => i.kind === f.kind);
    if (f.project) list = list.filter((i) => i.project_id === f.project);
    if (f.q) {
      const q = f.q.toLowerCase();
      list = list.filter((i) => `${i.title} ${i.counterpart} ${i.project_name} ${i.next_step}`.toLowerCase().includes(q));
    }
    return list.slice(0, 500);
  }

  itemActions(id: string): string[] {
    const it = this.store.item(id);
    if (!it) return [];
    const a: string[] = it.status === "open" ? ["context.item_done", "context.item_snooze", "context.feedback"] : ["context.item_reopen"];
    if (it.status === "open" && this.draftable(it)) a.push("context.draft_create");
    if (it.status === "open" && this.app.commands.has("dispatch.create")) a.push("context.item_delegate");
    return a;
  }
}

export interface ContextApi {
  today(): CtxToday;
  projects(o: { legacy?: boolean }): CtxProjectSummary[];
  project(id: string): CtxProjectDetail | undefined;
  items(f: { status?: string; kind?: string; project?: string; q?: string }): CtxItemView[];
  item(id: string): CtxItemDetail | undefined;
  knowledge(f: { q?: string; project?: string }): CtxKnowledgeView[];
  updates(f: { days?: number; project?: string }): CtxUpdateView[];
  people(): CtxPersonView[];
  convs(f?: { tier?: CtxConvTier | "all" }): CtxConvFocusView[];
  conflicts(status?: "open" | "resolved"): CtxConflictView[];
  drafts(status?: string): CtxDraftView[];
  sessions(): CtxSessionView[];
  status(): CtxStatus;
  query(args: ContextQueryArgs): { text: string; data: unknown };
  brainContext(opts: { text: string; conv?: string; conv_name?: string; trustedOwner: boolean }): {
    globalOverview: string;
    projectContext: string;
    matchedProjectName: string;
    matchedProjectId: string;
  };
  runOnce(): Promise<CtxCycleReport>;
  split(key: string): Promise<SplitResult>;
  sendDigest(mode: "morning" | "evening"): void;
  refresh(): void;
  syncKb(project?: string): Promise<Awaited<ReturnType<typeof syncContextKnowledgeToLlmWiki>>>;
  service: ContextService;
}

const CONTEXT_API_MAP = new WeakMap<App, ContextApi>();

export function getContextApi(app: App): ContextApi | undefined {
  return CONTEXT_API_MAP.get(app);
}

export { getContextKb };

const id = z.string().min(1);
const codeSpan = (s: string) => "`" + s + "`";

function registerKbAndSharedInfra(app: App, kb: KnowledgeBase, getSvc: () => ContextService | undefined): void {
  const { cfg, commands, effects, doctor, daemon, cli } = app;
  setContextKb(app, kb);

  daemon.addInit(async () => {
    await kb.init();
    const notes: string[] = [];
    if (cfg.context.enabled && cfg.context.personal_web.enabled) {
      const icon: Record<string, string> = { ok: "✅", warn: "⚠️ ", fail: "❌", skip: "⏭️ " };
      try {
        const pw = await inspectPersonalWebGateway(app, { timeoutMs: 3_000 });
        notes.push(`个人 Web 网关：${icon[pw.personalWeb.status]} ${pw.personalWeb.detail}`);
        if ((pw.personalWeb.status === "warn" || pw.personalWeb.status === "fail") && pw.personalWeb.fix) {
          notes.push(`  指引：${pw.personalWeb.fix}`);
        }
        if (pw.boundary.status === "warn" || pw.boundary.status === "fail") {
          notes.push(`个人 Web 边界提醒：${icon[pw.boundary.status]} ${pw.boundary.detail}`);
          if (pw.boundary.fix) notes.push(`  指引：${pw.boundary.fix}`);
        }
      } catch (e) {
        notes.push(`个人 Web 网关：⚠️  只读检测异常（${errMsg(e)}），可稍后运行 bin/pa doctor 核查`);
      }
    } else if (cfg.context.enabled) {
      notes.push("个人 Web 网关：未启用（可选：部署独立网关后运行 bin/pa context web-setup 接入）");
    }
    return notes;
  });

  app.events.setLabel("drive.notice.comment_add_v1", "文档评论");
  app.events.setLabel("minutes.minute.generated_v1", "会议妙记");
  app.ext.cards?.registerEventLabels?.({
    "drive.notice.comment_add_v1": "文档评论",
    "minutes.minute.generated_v1": "会议妙记",
  });

  // 知识库写/同步命令归左域所有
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
      const category = a.category ?? (kb.isLlmWiki() ? "notes" : (cfg.kb.nodes[0] ?? "00 Inbox"));
      const loc = await kb.createDoc(category, a.title, a.content, {
        filename: a.filename,
        project: a.project,
        rescan: a.rescan,
      });
      const isUrl = /^https?:\/\//i.test(loc);
      return {
        ok: true,
        message: kb.isLlmWiki() ? `已写入 LLM Wiki 源文件：${loc}` : `已写入知识库：${a.title}`,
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
      const svc = getSvc();
      if (!svc) throw new CommandError("unavailable", "工作上下文未启用，无法同步图谱知识");
      const r = await syncContextKnowledgeToLlmWiki(app, svc.store, { project: a.project, forceRescan: true });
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

  // 草稿与个人 Web 副作用处理器通过 EffectRegistry 声明式注册（内核不再硬编码业务域 op）
  effects.register("im.reply", async (item, { lark }) => {
    const e = item.payload;
    await lark.run(["im", "+messages-reply", "--message-id", e.args.message_id, "--text", "-", "--idempotency-key", item.id.slice(0, 50)], {
      as: "user",
      input: e.args.text,
    });
  });

  effects.register("im.send", async (item, { lark }) => {
    const e = item.payload;
    await lark.run(["im", "+messages-send", "--chat-id", e.args.chat_id, "--text", "-", "--idempotency-key", item.id.slice(0, 50)], {
      as: "user",
      input: e.args.text,
    });
  });

  effects.register("meego.comment", async (item, { cfg: c }) => {
    const e = item.payload;
    const r = await runProcess(
      c.bins.bytedcli,
      ["meego", "comment", "create", "--project-key", e.args.project_key, "--work-item-id", e.args.work_item_id, "--content", e.args.content, "--json"],
      { timeoutMs: 60_000 },
    );
    if (r.code !== 0) throw new Error(`Meego 评论失败：${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  });

  effects.register("doc.create", async (item, { lark, store, hooks }) => {
    const e = item.payload;
    if (hooks.createDoc) {
      const loc = await hooks.createDoc({ title: e.args.title, markdown: e.args.markdown, category: "weekly" });
      if (loc) store.set(`effect.result.${item.id}`, loc);
      return;
    }
    if (kb.isLlmWiki()) {
      const loc = await kb.createDoc("weekly", e.args.title, e.args.markdown);
      if (loc) store.set(`effect.result.${item.id}`, loc);
      return;
    }
    const out = await lark.run(["docs", "+create", "--doc-format", "markdown", "--title", e.args.title, "--parent-position", "my_library", "--content", "-"], {
      as: "user",
      input: e.args.markdown,
    });
    const url = String(deepFind(out, "url") ?? "");
    if (url) store.set(`effect.result.${item.id}`, url);
  });

  effects.register("task.create_own", async (item, { cfg: c, lark, store }) => {
    const e = item.payload;
    await store.once(`task.create_own.${e.args.item_id ?? item.id}`, async () => {
      const args = ["task", "+create", "--summary", e.args.summary, "--description", e.args.description, "--assignee", c.owner.open_id];
      if (e.args.due) args.push("--due", e.args.due);
      const out = await lark.run(args, { as: "user" });
      return String(deepFind(out, "guid") ?? "created");
    });
  });

  const clearPwReaction = (hooks: App["effectHooks"], chatId: string, messageId: string) => {
    try {
      void hooks.pwClearReaction?.({ chat_id: chatId, message_id: messageId })?.catch(() => undefined);
    } catch {
      // best-effort 撤回确认表情
    }
  };

  // Phase 2 过渡：个人 Web 回复 op 经 EffectRegistry 注册；Phase 3 随 personal-web 迁入 src/delivery/
  effects.register(
    "pw.reply",
    async (item, { hooks }) => {
      const e = item.payload;
      if (!hooks.pwReply) throw new Error("个人 Web 回复未注册");
      const textHash = createHash("sha256").update(e.args.text.replace(/\r\n/g, "\n").trim()).digest("hex");
      const key = e.args.draft_id ? `draft:${e.args.draft_id}:${textHash}` : item.id;
      const cid = createHash("sha256").update(`avatar-pw\0${key}`).digest("hex").slice(0, 32);
      try {
        await hooks.pwReply({
          chat_id: e.args.chat_id,
          message_id: e.args.message_id,
          root_id: e.args.root_id,
          text: e.args.text,
          cid,
        });
      } catch (err) {
        if (err instanceof PermanentEffectError) {
          clearPwReaction(hooks, e.args.chat_id, e.args.message_id);
        }
        throw err;
      }
      clearPwReaction(hooks, e.args.chat_id, e.args.message_id);
    },
    (item, _err, { hooks }) => {
      clearPwReaction(hooks, item.payload.args.chat_id, item.payload.args.message_id);
    },
  );

  // 体检项：知识库 + 个人 Web（个人 Web 检查项于 Phase 3 迁入 src/delivery/）
  doctor.addProvider(({ env, cmdTimeout }) => [
    {
      id: "kb",
      title: "个人知识库",
      run: async () => {
        if (!cfg.kb.enabled) return { status: "skip", detail: "知识库未启用（kb.enabled = false）", fix: "" };
        if (cfg.kb.provider === "llm_wiki") {
          try {
            const health = await kb.llmWiki.health();
            if (!health.enabled) {
              return { status: "warn", detail: `LLM Wiki 本地 API 未开启（${cfg.kb.llm_wiki.url}）`, fix: "在 LLM Wiki 中打开 Settings → API Server 并启用本地 HTTP API" };
            }
            if (health.authRequired && !health.authConfigured) {
              return { status: "warn", detail: "LLM Wiki 本地 API 尚未配置令牌", fix: "在 LLM Wiki 中打开 Settings → API Server → Generate new token" };
            }
            const projects = await kb.llmWiki.projects();
            if (!projects.length) {
              return {
                status: "warn",
                detail: `LLM Wiki 已连接（v${health.version || "未知"}，${cfg.kb.llm_wiki.url}），但尚未打开任何知识库项目`,
                fix: "请在 LLM Wiki 应用中新建或打开一个知识库项目后重试",
              };
            }
            const proj = kb.llmWiki.selectProject(projects);
            if (!proj.path || !fs.existsSync(proj.path)) {
              return {
                status: "warn",
                detail: `LLM Wiki 项目「${proj.name}」路径不存在：${proj.path || "（空）"}`,
                fix: "请确认 LLM Wiki 项目所在目录在本机存在且可访问",
              };
            }
            try {
              fs.accessSync(proj.path, fs.constants.W_OK);
            } catch (e) {
              return {
                status: "warn",
                detail: `LLM Wiki 项目「${proj.name}」路径不可写（${proj.path}）：${errMsg(e)}`,
                fix: "请检查该知识库目录的文件系统写权限",
              };
            }
            return { status: "ok", detail: `LLM Wiki「${proj.name}」（v${health.version || "未知"} · ${proj.path} · 同步目录 raw/sources/${cfg.kb.llm_wiki.source_subdir}/）`, fix: "" };
          } catch (e) {
            return {
              status: "warn",
              detail: `LLM Wiki 暂不可用：${errMsg(e)}`,
              fix: `请确认本机 LLM Wiki 正在运行并监听 ${codeSpan(cfg.kb.llm_wiki.url)}，令牌文件位于 ${codeSpan(cfg.kb.llm_wiki.token_file)}`,
            };
          }
        }
        const space = app.store.get("kb.space");
        if (!space) return { status: "warn", detail: "知识空间尚未创建：会议纪要整理、知识库作业会失败", fix: `运行 ${codeSpan("bin/pa init")}` };
        const missing = cfg.kb.nodes.filter((n) => !app.store.get(`kb.node.${n}`));
        if (missing.length) return { status: "warn", detail: `缺少节点：${missing.join("、")}`, fix: `运行 ${codeSpan("bin/pa init")} 补建` };
        const root = app.store.get("kb.root");
        return { status: "ok", detail: root ? `「${cfg.kb.space_name}」（我的文档库 ${space} / 节点 ${root}）` : `「${cfg.kb.space_name}」（${space}）`, fix: "" };
      },
    },
    {
      id: "personal_web_legacy",
      title: "旧版个人 Web 凭据残留",
      run: async () => {
        const legacy = legacyPersonalWebArtifacts(cfg, env);
        if (!legacy.files.length && !legacy.externalFiles.length && !legacy.envKeys.length) {
          return { status: "ok", detail: "未发现旧版遗留的个人 Web 会话凭据", fix: "" };
        }
        const parts = [
          ...(legacy.files.length ? [`数据目录中仍有会话凭据文件 ${legacy.files.join("、")}`] : []),
          ...(legacy.externalFiles.length ? [`环境变量指向外部凭据文件 ${legacy.externalFiles.join("、")}`] : []),
          ...(legacy.envKeys.length ? [`运行环境中仍设置了 ${legacy.envKeys.join("、")}`] : []),
        ];
        const fixes = [
          ...(legacy.files.length ? [`运行 ${codeSpan("pa context web-logout")} 删除数据目录内的残留文件`] : []),
          ...(legacy.externalFiles.length ? ["核实外部凭据文件是否仍被新网关使用后再决定是否手动删除"] : []),
          ...(legacy.envKeys.length ? [`从 Avatar 运行环境移除 ${legacy.envKeys.map(codeSpan).join("、")}`] : []),
        ];
        return {
          status: "warn",
          detail: `${parts.join("；")}：同一系统用户下的 worker 仍可能读到个人飞书会话`,
          fix: `${fixes.join("，")}；登录态只保留在独立网关`,
        };
      },
    },
    {
      id: "personal_web",
      title: "个人 Web 独立网关",
      run: async () => (await inspectPersonalWebGateway(app, { env, timeoutMs: Math.min(cmdTimeout, 3_000) })).personalWeb,
    },
    {
      id: "personal_web_boundary",
      title: "个人 Web 令牌隔离边界",
      run: async () => inspectPersonalWebBoundary(app, env),
    },
  ]);

  cli.register("kb", (args) => runKbCli(app, kb, args));
}

export function registerContext(app: App): ContextService | undefined {
  const kb = new KnowledgeBase(app.cfg, app.lark, app.store);
  let svcRef: ContextService | undefined;
  registerKbAndSharedInfra(app, kb, () => svcRef);

  const triggerMinutesJob = (ev: Record<string, unknown>) => {
    const token = String(ev.minute_token ?? "");
    if (!app.cfg.kb.enabled || !app.cfg.kb.minutes_notes || !token) return;
    const promptFile = app.cfg.kb.provider === "llm_wiki" ? "kb-minutes-llm-wiki.md" : "kb-minutes.md";
    const task = render(loadPrompt(promptFile), {
      minute_token: token,
      title: String(ev.title ?? ""),
      pa_bin: path.join(ROOT, "bin", "pa"),
    });
    if (app.ledger.enqueue({ id: `job:kb-minutes:${token}`, kind: "job", ref: "kb-minutes", payload: { name: "kb-minutes", task, notify: false } })) {
      app.engine.kick();
    }
  };

  if (!app.cfg.context.enabled) {
    app.cli.register("context", (args) => runContextCli(app, undefined, args));
    if (app.cfg.events.minutes && app.cfg.kb.enabled && app.cfg.kb.minutes_notes) {
      app.events.subscribe({ key: "minutes.minute.generated_v1", as: "user" }, async (ev) => {
        triggerMinutesJob(ev);
      });
    } else if (app.cfg.kb.enabled && app.cfg.kb.minutes_notes) {
      app.events.onEvent("minutes.minute.generated_v1", async (ev) => {
        triggerMinutesJob(ev);
      });
    }
    if (app.cfg.kb.enabled) {
      app.sync.registerContextProvider({
        kbSearch: (access, query, opts) => kb.searchForAccess(access, query, opts),
        createKbDoc: (req) =>
          kb.createDoc(req.category, req.title, req.markdown, {
            filename: req.filename,
            project: req.project,
            rescan: req.rescan,
          }),
        contextStatus: () => ({ enabled: false, last_cycle: null, running: false }),
      });
    }
    return undefined;
  }

  const svc = new ContextService(app, kb);
  svcRef = svc;
  const { commands, ledger, bus } = app;
  app.effectHooks.pwReply = async (args) => {
    await svc.personalWeb.sendVerifiedReply(args);
  };
  app.engine.register(svc.handler());
  bus.on("effect.settled", (e) => {
    if (e.ref.startsWith("ctx-draft:")) svc.syncDraft(e.ref.slice("ctx-draft:".length));
  });

  const ok = (message: string, target = ""): CommandResult => ({ ok: true, message, target });
  const needItem = (itemId: string) => {
    const it = svc.store.item(itemId);
    if (!it) throw new CommandError("not_found", `没有这个事项：${itemId}`);
    return it;
  };
  const snapshot = (it: ItemRow) => `${it.kind}｜${it.title}｜${svc.store.lastEvidenceObs("item", it.id)?.text.slice(0, 160) ?? ""}`;

  commands.register({
    name: "context.refresh",
    title: "立即采集并理解最新的消息与待办",
    schema: z.object({}).strict() as never,
    target: () => "context",
    run: async () => {
      if (svc.running) return ok("正在采集中，稍后自动刷新");
      svc.enqueue(`cycle:manual-${Date.now()}`, { task: "cycle" });
      return ok("开始采集，完成后页面会自动刷新");
    },
  });

  commands.register({
    name: "context.item_done",
    title: "把事项标为完成",
    schema: z.object({ id, note: z.string().max(500).optional() }),
    target: (a) => a.id,
    run: async (a) => {
      const it = needItem(a.id);
      if (it.status === "done") throw new CommandError("conflict", "已经是完成状态");
      svc.store.setItemStatus(it.id, "done", { reason: a.note || "你标记完成" });
      svc.store.addFeedback("item", it.id, "right", "done", snapshot(it));
      return ok("已完成", it.id);
    },
  });

  commands.register({
    name: "context.item_reopen",
    title: "重新打开事项",
    schema: z.object({ id }),
    target: (a) => a.id,
    run: async (a) => {
      const it = needItem(a.id);
      if (it.status === "open") throw new CommandError("conflict", "事项本来就是打开的");
      svc.store.setItemStatus(it.id, "open", { lock: false });
      if (it.feedback === "wrong") svc.store.setItemField(it.id, { feedback: "" });
      return ok("已重新打开", it.id);
    },
  });

  commands.register({
    name: "context.item_snooze",
    title: "稍后再提醒",
    schema: z.object({ id, hours: z.coerce.number().min(0.25).max(24 * 30).optional(), until: z.string().optional() }),
    target: (a) => a.id,
    run: async (a) => {
      const it = needItem(a.id);
      const until = a.until ? Date.parse(a.until) : Date.now() + (a.hours ?? 4) * HOUR;
      if (Number.isNaN(until) || until <= Date.now()) throw new CommandError("invalid", "提醒时间不对");
      svc.store.setItemStatus(it.id, "snoozed", { snoozeUntil: until, lock: false });
      const when = new Date(until).toLocaleString("zh-CN", { timeZone: app.cfg.owner.timezone, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
      return ok(`${when} 再提醒你`, it.id);
    },
  });

  commands.register({
    name: "context.item_delegate",
    title: "把事项交给 Agent 执行（新建派单）",
    schema: z.object({ id, harness: z.string().optional(), repo: z.string().optional() }),
    target: (a) => a.id,
    run: async (a, ctx) => {
      const it = needItem(a.id);
      if (!commands.has("dispatch.create")) throw new CommandError("unavailable", "派单功能未启用");
      const ev = svc.views.evidence("item", it.id, 5);
      const description = [
        it.next_step ? `目标：${it.next_step}` : "",
        it.counterpart ? `相关的人：${it.counterpart}` : "",
        ev.length ? `背景（来自工作上下文）：\n${ev.map((e) => `- ${e.actor_name}${e.conv_name ? `@${e.conv_name}` : ""}：${e.quote}${e.url ? ` ${e.url}` : ""}`).join("\n")}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      const r = await commands.exec("dispatch.create", { summary: it.title.slice(0, 120), description, harness: a.harness, repo: a.repo }, ctx);
      svc.store.setItemField(it.id, { meta: { delegated: r.target ?? "" } });
      return { ...r, message: `已交给 Agent：${r.message}` };
    },
  });

  commands.register({
    name: "context.feedback",
    title: "告诉我识别得对不对",
    schema: z.object({ entity: z.enum(["item", "project", "knowledge", "update", "person"]), id, verdict: z.enum(["right", "wrong", "unimportant"]), note: z.string().max(500).optional() }),
    target: (a) => a.id,
    run: async (a) => {
      const note = a.note ?? "";
      switch (a.entity) {
        case "item": {
          const it = needItem(a.id);
          svc.store.addFeedback("item", it.id, a.verdict, note, snapshot(it));
          svc.store.setItemField(it.id, { feedback: a.verdict });
          if (a.verdict === "wrong") svc.store.setItemStatus(it.id, "dismissed", { reason: note || "你说识别错了" });
          return ok(a.verdict === "wrong" ? "已移除，之后会参考这次判断" : a.verdict === "unimportant" ? "已降低优先级" : "收到，识别正确", it.id);
        }
        case "project": {
          const p = svc.store.project(a.id);
          if (!p) throw new CommandError("not_found", "没有这个项目");
          svc.store.addFeedback("project", p.id, a.verdict, note, `项目｜${p.name}`);
          if (a.verdict === "wrong") svc.store.setProject(p.id, { status: "archived", muted: true, pinned: true });
          if (a.verdict === "unimportant") svc.store.setProject(p.id, { muted: true, pinned: true });
          if (a.verdict !== "right" && !p.parent_id) await svc.sessions.reset(projectScope(p.id));
          if (a.verdict !== "right") await bestEffortSyncKnowledgeToLlmWiki(app, svc.store);
          return ok("收到", p.id);
        }
        case "knowledge":
        case "update": {
          svc.store.addFeedback(a.entity, a.id, a.verdict, note, "");
          if (a.verdict === "wrong") {
            svc.store.deleteEntity(a.entity, a.id);
            await bestEffortSyncKnowledgeToLlmWiki(app, svc.store);
          }
          return ok(a.verdict === "wrong" ? "已删除" : "收到", a.id);
        }
        case "person":
          svc.store.addFeedback("person", a.id, a.verdict, note, "");
          return ok("收到", a.id);
      }
    },
  });

  commands.register({
    name: "context.project_mute",
    title: "静音 / 取消静音项目",
    schema: z.object({ id, muted: z.boolean() }),
    target: (a) => a.id,
    run: async (a) => {
      const p = svc.store.project(a.id);
      if (!p) throw new CommandError("not_found", "没有这个项目");
      svc.store.setProject(p.id, a.muted ? { muted: true, pinned: true } : { muted: false, status: "active", pinned: true });
      if (a.muted && !p.parent_id) await svc.sessions.reset(projectScope(p.id));
      await bestEffortSyncKnowledgeToLlmWiki(app, svc.store);
      return ok(a.muted ? `已静音「${p.name}」，它的事项不再出现在今天` : `已恢复「${p.name}」`, p.id);
    },
  });

  commands.register({
    name: "context.project_split",
    title: "把项目拆成子项目",
    schema: z.object({ id }),
    target: (a) => a.id,
    run: async (a) => {
      const p = svc.store.project(a.id);
      if (!p) throw new CommandError("not_found", "没有这个项目");
      if (p.parent_id) throw new CommandError("invalid", "只能拆分顶层项目");
      const busy = ledger.list({ kinds: ["context"], states: ["pending"], ref: "split", limit: 20 }).some((w) => (w.payload as { project_id?: string }).project_id === p.id && !w.terminal);
      if (busy) return ok("正在拆分中", p.id);
      svc.enqueue(`split:${p.id}:${Date.now()}`, { task: "split", project_id: p.id });
      return ok(`正在把「${p.name}」拆成子项目，完成后页面会自动刷新`, p.id);
    },
  });

  commands.register({
    name: "context.conv_mute",
    title: "不再读取某个会话",
    schema: z.object({ conv: id, muted: z.boolean(), name: z.string().max(200).optional() }),
    target: (a) => a.conv,
    run: async (a) => {
      const ids = svc.focus.aliasesOf(a.conv);
      svc.store.tx(() => {
        for (const cid of ids) svc.store.muteConv(cid, a.name ?? "", a.muted);
      });
      return ok(a.muted ? "这个会话之后不再读取" : "已恢复读取", a.conv);
    },
  });

  const CONV_MODE_MSG: Record<"auto" | "focus" | "digest" | "cold" | "muted", string> = {
    auto: "已恢复自动分级",
    focus: "已固定为重点关注",
    digest: "已设为低频汇总",
    cold: "已设为仅 @我 / 我发言时关注",
    muted: "已静音，之后不再读取",
  };
  commands.register({
    name: "context.conv_focus",
    title: "调整会话关注等级",
    schema: z.object({ conv: id, mode: z.enum(["auto", "focus", "digest", "cold", "muted"]), name: z.string().max(200).optional() }),
    target: (a) => a.conv,
    run: async (a) => {
      if (svc.focus.isConfigDenied(a.conv, a.name ?? "")) {
        throw new CommandError("conflict", "该会话命中了配置排除规则（groups_deny），请先在设置或 config.yaml 中移除后再调整");
      }
      const ids = svc.focus.aliasesOf(a.conv);
      svc.store.tx(() => {
        for (const cid of ids) svc.store.setConvPref(cid, a.name ?? "", a.mode);
      });
      return ok(CONV_MODE_MSG[a.mode], a.conv);
    },
  });

  commands.register({
    name: "context.conflict_resolve",
    title: "确认冲突的结论",
    schema: z.object({ id, choice: z.coerce.number().int().min(0).optional(), resolution: z.string().max(1000).optional() }),
    target: (a) => a.id,
    run: async (a) => {
      const c = svc.store.conflict(a.id);
      if (!c) throw new CommandError("not_found", "没有这个冲突");
      if (c.status === "resolved") throw new CommandError("conflict", "已经确认过了");
      const customResolution = a.resolution?.trim() ?? "";
      const chosen = a.choice !== undefined ? c.claims[a.choice] : undefined;
      const resolution = customResolution || chosen?.claim;
      if (!resolution) throw new CommandError("invalid", "请选择一个说法或写下结论");
      svc.store.resolveConflict(c.id, resolution);
      const k = svc.store.upsertKnowledge({ project_id: c.project_id, kind: "decision", title: c.topic, content: resolution, confidence: 1 });
      if (!customResolution && chosen && chosen.obs_id) svc.store.addEvidence("knowledge", k.id, chosen.obs_id, chosen.quote, chosen.time);
      await bestEffortSyncKnowledgeToLlmWiki(app, svc.store);
      return ok(`已确认：${truncate(resolution, 60)}`, c.id);
    },
  });

  commands.register({
    name: "context.draft_create",
    title: "为事项起草回复 / 跟进 / Meego 评论",
    schema: z.object({ item_id: id, kind: z.enum(["reply", "followup", "meego_comment"]).optional() }),
    target: (a) => a.item_id,
    run: async (a) => {
      const it = needItem(a.item_id);
      const k = a.kind ?? defaultDraftKind(it);
      if (!k) throw new CommandError("invalid", "这个事项没有合适的草稿类型");
      try {
        svc.drafter.target(it, k);
      } catch (e) {
        throw new CommandError("invalid", errMsg(e));
      }
      const running = ledger.list({ kinds: ["context"], states: ["pending"], ref: "draft", limit: 50 }).some((w) => (w.payload as { item_id?: string }).item_id === it.id && !w.terminal);
      if (running) return ok("正在起草中", it.id);
      svc.enqueue(`draft:${it.id}:${k}:${Date.now()}`, { task: "draft", item_id: it.id, kind: k });
      return ok(svc.cardsOn() ? "正在起草，好了会发草稿卡片给你确认" : "正在起草，好了会出现在草稿列表", it.id);
    },
  });

  commands.register({
    name: "context.draft_approve",
    title: "确认草稿并以你本人身份发送",
    schema: z.object({ id, content: z.string().max(8000).optional() }),
    target: (a) => a.id,
    run: async (a) => {
      const d = svc.store.draft(a.id);
      if (!d) throw new CommandError("not_found", "没有这份草稿");
      const content = a.content?.trim() || d.content;
      if (!content.trim()) throw new CommandError("invalid", "内容不能为空");
      let effect: Effect;
      try {
        effect = svc.drafter.effectFor(d, content);
      } catch (e) {
        throw new CommandError("invalid", errMsg(e));
      }
      if (!svc.store.casDraft(d.id, ["proposed", "failed"], "approved", content)) {
        throw new CommandError("conflict", d.status === "sent" ? "已经发送过了" : d.status === "discarded" ? "草稿已丢弃" : "正在发送中");
      }
      ledger.emit(`ctx-draft:${d.id}`, [effect], `ctx-draft-${d.id}-${Date.now()}`);
      return ok(d.kind === "weekly_report" ? "正在新建文档" : "正在以你的身份发送", d.id);
    },
  });

  commands.register({
    name: "context.draft_discard",
    title: "丢弃草稿",
    schema: z.object({ id }),
    target: (a) => a.id,
    run: async (a) => {
      if (!svc.store.casDraft(a.id, ["proposed", "failed"], "discarded")) throw new CommandError("conflict", "这份草稿已经处理过了");
      return ok("已丢弃", a.id);
    },
  });

  commands.register({
    name: "context.weekly_report",
    title: "起草周报",
    schema: z.object({ days: z.coerce.number().int().min(1).max(31).optional() }),
    target: () => "weekly",
    run: async (a) => {
      svc.enqueue(`weekly:manual-${Date.now()}`, { task: "weekly", days: a.days ?? 7 });
      return ok("正在起草周报，好了会出现在草稿里");
    },
  });

  commands.register({
    name: "context.knowledge_upsert",
    title: "新增或更新一条工作知识/决策",
    schema: z.object({
      id: z.string().trim().min(1).optional(),
      project: z.string().trim().max(200).optional(),
      kind: z.enum(["decision", "conclusion", "doc", "howto", "fact"]).optional(),
      title: z.string().trim().min(1, "请填写知识标题").max(200),
      content: z.string().max(4000).optional(),
    }),
    target: (a) => a.id ?? a.title,
    run: async (a) => {
      const prev = a.id ? svc.store.knowledgeById(a.id) : undefined;
      if (a.id && !prev) throw new CommandError("not_found", `未找到知识：${a.id}`);
      let projectId = prev?.project_id ?? "";
      if (a.project !== undefined) {
        if (!a.project) {
          projectId = "";
        } else {
          const p = svc.store.findProject(a.project);
          if (!p) throw new CommandError("not_found", `未找到项目：${a.project}`);
          projectId = p.id;
        }
      }
      const row = svc.store.upsertKnowledge({
        id: prev?.id,
        project_id: projectId,
        kind: a.kind ?? prev?.kind ?? "fact",
        title: a.title,
        content: a.content ?? prev?.content ?? "",
        confidence: 1,
      });
      await bestEffortSyncKnowledgeToLlmWiki(app, svc.store);
      return ok(`已保存知识「${truncate(row.title, 50)}」`, row.id);
    },
  });

  commands.register({
    name: "context.knowledge_delete",
    title: "删除一条工作知识",
    schema: z.object({ id }),
    target: (a) => a.id,
    run: async (a) => {
      const prev = svc.store.knowledgeById(a.id);
      if (!prev) throw new CommandError("not_found", `未找到知识：${a.id}`);
      svc.store.deleteEntity("knowledge", prev.id);
      await bestEffortSyncKnowledgeToLlmWiki(app, svc.store);
      return ok(`已删除知识「${truncate(prev.title, 50)}」`, prev.id);
    },
  });

  commands.register({
    name: "context.project_upsert",
    title: "新建或更新项目信息",
    schema: z.object({
      id: z.string().trim().min(1).optional(),
      name: z.string().trim().min(1, "请填写项目名称").max(120),
      parent: z.string().trim().max(120).optional(),
      description: z.string().max(1000).optional(),
      my_role: z.string().max(100).optional(),
      stage: z.string().max(200).optional(),
      health: z.enum(["ok", "risk", "blocked", "unknown"]).optional(),
      status: z.enum(["active", "archived"]).optional(),
      aliases: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
      refs: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
    }),
    target: (a) => a.id ?? a.name,
    run: async (a) => {
      const existing = a.id ? svc.store.project(a.id) : svc.store.findProject(a.name);
      if (a.id && !existing) throw new CommandError("not_found", `未找到项目：${a.id}`);
      let parentId: string | undefined;
      if (a.parent) {
        const parent = svc.store.findProject(a.parent);
        if (!parent) throw new CommandError("not_found", `未找到上级项目：${a.parent}`);
        const resolvedParent = parent.parent_id || parent.id;
        if ((existing && resolvedParent === existing.id) || (!existing && norm(parent.name) === norm(a.name))) {
          throw new CommandError("invalid", "不能把项目设为自己的上级项目");
        }
        if (existing && svc.store.children(existing.id).length > 0) {
          throw new CommandError("invalid", "该项目已有子项目，不能再设为其他项目的子项目（最多支持两层）");
        }
        parentId = resolvedParent;
      }
      const wasTop = existing ? !existing.parent_id : false;
      const row = svc.store.upsertProject(
        {
          id: existing?.id,
          name: a.name,
          aliases: a.aliases,
          refs: a.refs,
          description: a.description,
          my_role: a.my_role,
          stage: a.stage,
          health: a.health as ProjectRow["health"] | undefined,
          status: a.status,
          ...(parentId ? { parent_id: parentId } : {}),
        },
        Date.now(),
      );
      if (parentId !== undefined && parentId !== row.id && row.parent_id !== parentId) {
        svc.store.setProject(row.id, { parent_id: parentId });
      }
      const effectiveParentId = parentId !== undefined && parentId !== row.id ? parentId : row.parent_id;
      if (wasTop && effectiveParentId) {
        await svc.sessions.reset(projectScope(row.id));
      }
      if (a.status === "archived") {
        svc.store.setProject(row.id, { status: "archived", pinned: true });
        if (!effectiveParentId) await svc.sessions.reset(projectScope(row.id));
      } else if (a.status === "active" && existing && (existing.status !== "active" || existing.muted)) {
        svc.store.setProject(row.id, { status: "active", muted: false, pinned: true });
      }
      await bestEffortSyncKnowledgeToLlmWiki(app, svc.store);
      return ok(`已更新项目「${row.name}」`, row.id);
    },
  });

  commands.register({
    name: "context.item_create",
    title: "手动记一条工作事项",
    schema: z.object({
      title: z.string().trim().min(1, "请填写事项标题").max(200),
      kind: z.enum(["todo", "ask_me", "my_commitment", "waiting_on", "meeting_action", "risk"]).default("todo"),
      project: z.string().trim().max(200).optional(),
      priority: z.enum(["high", "medium", "low"]).default("medium"),
      due: z.string().trim().max(64).optional(),
      counterpart: z.string().trim().max(100).default(""),
      next_step: z.string().trim().max(500).default(""),
    }),
    target: (a) => a.title,
    run: async (a) => {
      let projectId = "";
      if (a.project) {
        const p = svc.store.findProject(a.project);
        if (!p) throw new CommandError("not_found", `未找到项目：${a.project}`);
        projectId = p.id;
      }
      let due: number | undefined;
      if (a.due) {
        const parsed = Date.parse(a.due);
        if (Number.isNaN(parsed)) throw new CommandError("invalid", `无效的截止时间：${a.due}`);
        due = parsed;
      }
      const { item } = svc.store.upsertItem(
        {
          title: a.title,
          kind: a.kind ?? "todo",
          project_id: projectId,
          status: "open",
          priority: a.priority ?? "medium",
          ...(due !== undefined ? { due } : {}),
          counterpart: a.counterpart ?? "",
          next_step: a.next_step ?? "",
          confidence: 1,
          source: "manual",
          close_reason: "",
          meta: { manual: true },
        },
        Date.now(),
      );
      return ok(`已记录事项「${truncate(item.title, 50)}」`, item.id);
    },
  });

  commands.register({
    name: "context.session_reset",
    title: "重置工作上下文 / 大脑滚动会话",
    schema: z.object({ scope: z.string().trim().min(1).max(120).optional() }),
    target: (a) => a.scope ?? "all",
    run: async (a) => {
      const r = await svc.sessions.reset(a.scope);
      if (!r.count) return ok(a.scope ? `当前没有活跃会话：${a.scope}` : "当前没有活跃滚动会话", a.scope ?? "all");
      return ok(`已重置 ${r.count} 个滚动会话${r.deletedCloud ? `（同步清理云端 ${r.deletedCloud} 个）` : ""}`, a.scope ?? "all");
    },
  });

  // 卡片：操作后原地刷新 + 动态注册命令与事件中文展示名
  const cards = app.ext.cards;
  if (cards?.register) {
    cards.register("ctx-item", (itemId, notice) => svc.sendItem(itemId, notice), (itemId) => ({ id: itemId }));
    cards.register("ctx-draft", (draftId, notice) => svc.renderDraft(draftId, notice), (draftId) => ({ id: draftId }));
    cards.register("ctx-morning", (date, notice) => svc.renderMorning(date, notice));
    cards.register("ctx-evening", (date, notice) => svc.renderEvening(date, notice));
  }
  cards?.registerCommandLabels?.({
    "context.item_done": "完成",
    "context.item_reopen": "重新打开",
    "context.item_snooze": "稍后提醒",
    "context.item_delegate": "交给 Agent",
    "context.feedback": "反馈",
    "context.conflict_resolve": "确认结论",
    "context.draft_create": "起草",
    "context.draft_approve": "确认发送",
    "context.draft_discard": "丢弃草稿",
    "context.project_mute": "静音项目",
    "context.conv_mute": "静音会话",
    "context.conv_focus": "调整会话关注",
    "context.weekly_report": "起草周报",
    "context.refresh": "刷新",
    "context.project_split": "拆分子项目",
  });
  cards?.registerEventLabels?.({
    "drive.notice.comment_add_v1": "文档评论",
    "minutes.minute.generated_v1": "会议妙记",
  });

  // 开放平台事件：文档评论与会议妙记直写 ctx_obs，并 5s 去抖唤醒采集周期
  let refreshTimer: NodeJS.Timeout | undefined;
  const refreshSoon = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      void svc.enqueue(`cycle:hint-${Math.floor(Date.now() / 60_000)}`, { task: "cycle" });
    }, 5_000);
    refreshTimer.unref();
  };
  const onDocComment = async (ev: Record<string, unknown>) => {
    if (await svc.connectors.ingestCommentEvent(ev)) refreshSoon();
  };
  if (app.cfg.events.doc_comments) {
    app.events.subscribe({ key: "drive.notice.comment_add_v1", as: "user" }, onDocComment);
  } else {
    app.events.onEvent("drive.notice.comment_add_v1", onDocComment);
  }
  const onMinutes = async (ev: Record<string, unknown>) => {
    if (await svc.connectors.ingestMinutesEvent(ev)) refreshSoon();
    triggerMinutesJob(ev);
  };
  if (app.cfg.events.minutes) {
    app.events.subscribe({ key: "minutes.minute.generated_v1", as: "user" }, onMinutes);
  } else {
    app.events.onEvent("minutes.minute.generated_v1", onMinutes);
  }

  const api: ContextApi = {
    today: () => (svc.syncDrafts(), svc.views.today(svc.running, svc.personalWeb.status())),
    projects: (o) => svc.views.projects(!!o.legacy),
    project: (pid) => svc.views.projectDetail(pid),
    items: (f) => svc.items(f),
    item: (iid) => svc.views.itemDetail(iid, svc.itemActions(iid)),
    knowledge: (f) => svc.store.knowledge({ q: f.q, project_id: f.project }).map((k) => svc.views.knowledgeView(k)),
    updates: (f) => svc.store.updates({ since: Date.now() - (f.days ?? 7) * DAY, project_id: f.project, limit: 300 }).map((u) => svc.views.updateView(u)),
    people: () => svc.views.people(),
    convs: (f) => svc.focus.listConvs(f),
    conflicts: (status) => svc.store.conflicts(status).map((c) => svc.views.conflictView(c)),
    drafts: (status) => (svc.syncDrafts(), svc.store).drafts(status ? { status: status.split(",") as never } : {}).map((d) => svc.views.draftView(d)),
    sessions: () => svc.sessions.views(),
    status: () => svc.views.status(svc.running, svc.personalWeb.status()),
    query: (args) => svc.query(args),
    brainContext: (opts) => svc.brainContext(opts),
    runOnce: () => svc.runOnce(),
    split: (key) => svc.splitNow(key),
    sendDigest: (mode) => svc.sendDigest(mode),
    refresh: () => void svc.enqueue(`cycle:hint-${Math.floor(Date.now() / 60_000)}`, { task: "cycle" }),
    syncKb: (project) => syncContextKnowledgeToLlmWiki(app, svc.store, { project, forceRescan: true }),
    service: svc,
  };
  CONTEXT_API_MAP.set(app, api);

  // Web 看板 HTTP 路由（单向投影）
  app.routes.register("GET", "context", ({ seg, url }) => {
    const q = (k: string) => url.searchParams.get(k) ?? undefined;
    const need = <T>(v: T | undefined, what: string): T => {
      if (v === undefined) throw new CommandError("not_found", `${what}不存在`);
      return v;
    };
    switch (seg[1]) {
      case "today":
        return { body: api.today() };
      case "projects":
        if (seg[2]) return { body: need(api.project(seg[2]), "项目") };
        return { body: api.projects({ legacy: q("legacy") === "1" }) };
      case "items":
        if (seg[2]) return { body: need(api.item(seg[2]), "事项") };
        return { body: api.items({ status: q("status"), kind: q("kind"), project: q("project"), q: q("q") }) };
      case "knowledge":
        return { body: api.knowledge({ q: q("q"), project: q("project") }) };
      case "updates":
        return { body: api.updates({ days: Number(q("days") ?? 7) || 7, project: q("project") }) };
      case "people":
        return { body: api.people() };
      case "convs": {
        const rawTier = q("tier");
        const tier =
          rawTier === "focus" || rawTier === "digest" || rawTier === "cold" || rawTier === "muted" || rawTier === "all"
            ? (rawTier as CtxConvTier | "all")
            : undefined;
        return { body: api.convs({ tier }) };
      }
      case "conflicts":
        return { body: api.conflicts((q("status") as "open" | "resolved" | undefined) ?? undefined) };
      case "drafts":
        return { body: api.drafts(q("status")) };
      case "sessions":
        return { body: api.sessions() };
      case "status":
        return { body: api.status() };
      default:
        return undefined;
    }
  });

  app.cli.register("context", (args) => runContextCli(app, api, args));
  app.daemon.setFeature("context", () => true);
  app.daemon.addService(() => {
    const handle = svc.start();
    return {
      stop: () => {
        clearTimeout(refreshTimer);
        handle.stop();
      },
    };
  });

  // 注册唯一跨域同步提供者（传事实 AccessContext，由工作上下文自主验权）
  const isTrustedAccess = (access: AccessContext): boolean =>
    access.channel === "cli" ||
    (access.channel === "owner_dm" && (!app.cfg.owner.open_id || access.actorId === app.cfg.owner.open_id));

  app.sync.registerContextProvider({
    kbSearch: (access, query, opts) => kb.searchForAccess(access, query, opts),
    brainSnapshot: (access, req) =>
      svc.brainContext({
        text: req.text,
        conv: req.conv,
        conv_name: req.convName,
        trustedOwner: isTrustedAccess(access),
      }),
    runBrainSession: (access, opts) =>
      svc.sessions.run({
        scope: BRAIN_GLOBAL_SCOPE,
        title: BRAIN_GLOBAL_TITLE,
        harness: opts.harness,
        stateless: opts.stateless || !isTrustedAccess(access),
        signal: opts.signal,
        invoke: opts.invoke,
        parse: opts.parse,
        sessionHashes: opts.sessionHashes,
        canFallback: opts.canFallback,
      }),
    isConvDenied: (convIds, convName, chatNameResolved) => {
      for (const cid of convIds) {
        const cleanId = cid.startsWith("pw_chat:") ? cid.slice("pw_chat:".length) : cid;
        if (svc.personalWeb.isChatDeniedWithKnownName(cleanId, convName)) return true;
        if (svc.focus.isConfigDenied(cid, convName) || svc.store.isConvMuted(cid)) return true;
      }
      if (!chatNameResolved && app.cfg.context.groups_deny.length > 0) return true;
      return false;
    },
    contextStatus: () => {
      const st = api.status();
      return { enabled: true, last_cycle: st.last_cycle, running: st.running };
    },
    syncKb: (project) => api.syncKb(project),
    createKbDoc: (req) =>
      kb.createDoc(req.category, req.title, req.markdown, {
        filename: req.filename,
        project: req.project,
        rescan: req.rescan,
      }),
    refreshContext: () => api.refresh(),
  });

  // Phase 2 过渡挂点：Phase 3 随 personal-web 迁入 src/delivery/ 后移除
  app.ext.personalWeb = {
    isChatDenied: (chatId, convName = "") => svc.personalWeb.isChatDeniedWithKnownName(chatId, convName),
    recentContext: (opts, signal) => svc.personalWebRecentContext(opts as { conv: string; conv_name: string; exclude_obs_id?: string; anchor?: GatewayAnchor }, signal),
    react: (args, signal) => svc.personalWeb.sendReaction(args, signal),
    clearReact: (args, signal) => svc.personalWeb.deleteReaction(args, signal),
  };

  return svc;
}
