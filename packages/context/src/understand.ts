import path from "node:path";
import { z } from "zod";
import type { ContextHost as App } from "./core/ports.ts";
import { errMsg, log, render, truncate } from "./core/util.ts";
import type { CtxItemKind, CtxPriority } from "./types.ts";
import {
  buildUnderstandProjectMemory,
  GRAPH_GLOBAL_SCOPE,
  GRAPH_GLOBAL_TITLE,
  projectFamilyIds,
  SessionManager,
  type ScopeTarget,
} from "./brain.ts";
import { extractMeegoRefsFromText, parseTime } from "./connectors.ts";
import { formatObsReactions } from "./reactions.ts";
import type { ContextStore, ItemRow, KnowledgeRow, Obs, ProjectRow } from "./store.ts";

/**
 * 理解层：把待处理的会话观测交给模型，得到结构化的图谱更新（项目 / 事项 / 知识 / 动态 / 人 / 冲突），
 * 校验证据后写入。开放工具调用（含 bytedcli）与飞书 agent 级守卫，最终输出结构化 JSON。
 */

const DAY = 86_400_000;
const Ev = z.object({ obs_id: z.string(), quote: z.string().default("") });
const lowerEnum = <T extends [string, ...string[]]>(vals: T, d: T[number]) =>
  z.preprocess((v) => (typeof v === "string" ? v.trim().toLowerCase() : v), z.enum(vals).catch(d));

export const UnderstandOut = z.object({
  projects: z
    .array(
      z.object({
        ref: z.string().default(""),
        name: z.string(),
        aliases: z.array(z.string()).default([]),
        refs: z.array(z.string()).default([]),
        description: z.string().default(""),
        my_role: z.string().default(""),
        stage: z.string().default(""),
        health: lowerEnum(["ok", "risk", "blocked", "unknown"], "unknown"),
        /** 上级项目（名称或 ID）；顶层项目留空 */
        parent: z.string().default(""),
        /** archived：明确停止 / 结束的项目 */
        status: lowerEnum(["active", "archived"], "active"),
      }),
    )
    .default([]),
  items: z
    .array(
      z.object({
        ref: z.string().default(""),
        title: z.string(),
        kind: lowerEnum(["todo", "ask_me", "my_commitment", "waiting_on", "meeting_action", "risk"], "todo"),
        project: z.string().default(""),
        status: lowerEnum(["open", "done"], "open"),
        priority: lowerEnum(["high", "medium", "low"], "medium"),
        due: z.string().nullable().default(null),
        counterpart: z.string().default(""),
        next_step: z.string().default(""),
        confidence: z.number().min(0).max(1).catch(0.6).default(0.6),
        close_reason: z.string().default(""),
        evidence: z.array(Ev).default([]),
      }),
    )
    .default([]),
  knowledge: z
    .array(
      z.object({
        project: z.string().default(""),
        kind: lowerEnum(["decision", "conclusion", "doc", "howto", "fact"], "fact"),
        title: z.string(),
        content: z.string().default(""),
        confidence: z.number().min(0).max(1).catch(0.6).default(0.6),
        evidence: z.array(Ev).default([]),
      }),
    )
    .default([]),
  updates: z.array(z.object({ project: z.string().default(""), time: z.string().default(""), summary: z.string(), evidence: z.array(Ev).default([]) })).default([]),
  people: z.array(z.object({ name: z.string(), open_id: z.string().default(""), relation: z.string().default(""), projects: z.array(z.string()).default([]) })).default([]),
  conflicts: z
    .array(z.object({ ref: z.string().default(""), project: z.string().default(""), topic: z.string(), claims: z.array(z.object({ claim: z.string(), obs_id: z.string().default(""), quote: z.string().default("") })).default([]) }))
    .default([]),
});
export type UnderstandOut = z.infer<typeof UnderstandOut>;

/** 模型有输出但不是合法 JSON / 校验不通过：属于会话内容或格式问题，多次失败可跳过；与进程启动失败 / 超时等环境故障区分。 */
export class UnderstandParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnderstandParseError";
  }
}

/** 从模型回复里取 JSON 对象（容忍代码块和前后文字）；validate 不通过时试下一个候选 */
export function extractJson(text: string, validate: (v: unknown) => unknown = (v) => v): unknown {
  const blocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]).reverse();
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first >= 0 && last > first) blocks.push(text.slice(first, last + 1));
  for (const b of blocks) {
    try {
      return validate(JSON.parse(b));
    } catch {
      // 试下一个
    }
  }
  throw new UnderstandParseError(`模型输出不是合法的 JSON：${truncate(text, 300)}`);
}

export function parseUnderstand(text: string): UnderstandOut {
  return extractJson(text, (v) => UnderstandOut.parse(v)) as UnderstandOut;
}

export interface ApplyResult {
  projects: number;
  created: ItemRow[];
  closed: ItemRow[];
  updated: number;
  knowledge: number;
  updates: number;
  people: number;
  conflicts: number;
  rejected: number;
}

const fmt = (ms: number, tz: string) =>
  new Intl.DateTimeFormat("zh-CN", { timeZone: tz, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ms));

export interface SelectedBatch {
  sections: string[];
  obs: Obs[];
  fresh: string[];
  convs: string[];
}

export class Understander {
  app: App;
  store: ContextStore;
  sessions: SessionManager;
  constructor(app: App, store: ContextStore, sessions?: SessionManager) {
    this.app = app;
    this.store = store;
    this.sessions = sessions ?? new SessionManager(app, store);
  }

  private get cfg() {
    return this.app.cfg;
  }

  /** 按字符预算截取一批待理解的会话窗口与新鲜观测，供冷启动 / 续接提示词共享同一份观测集 */
  selectBatch(convs: { conv: string; conv_name: string }[], maxChars = 24_000): SelectedBatch {
    this.processedCache.clear();
    const tz = this.cfg.owner.timezone;
    const ownerOpenId = this.cfg.owner.open_id;
    const sections: string[] = [];
    const all: Obs[] = [];
    const fresh: string[] = [];
    const used: string[] = [];
    let size = 0;
    for (const c of convs) {
      const list = this.store.convWindow(c.conv);
      if (!list.length) continue;
      const lines = list.map((o) => {
        const isNew = !this.isProcessed(o.id);
        const rxDirty = isNew && o.meta.reaction_dirty === true;
        const rxText = formatObsReactions(o.meta, ownerOpenId);
        const tag = !isNew ? "" : rxDirty ? " (回应更新)" : " (新)";
        return `[${o.id}] ${fmt(o.time, tz)} ${o.is_me ? "【我】" : o.actor_name || o.actor_id}: ${truncate(o.text, 500)}${rxText}${tag}`;
      });
      const block = `<conv id="${c.conv}" name="${(c.conv_name || list[0].conv_name).replace(/"/g, "'")}">\n${lines.join("\n")}\n</conv>`;
      if (size && size + block.length > maxChars) break;
      size += block.length;
      sections.push(block);
      used.push(c.conv);
      for (const o of list) {
        all.push(o);
        if (!this.isProcessed(o.id)) fresh.push(o.id);
      }
    }
    return { sections, obs: all, fresh, convs: used };
  }

  /** 渲染冷启动或增量续接提示词（统一以本地 SQLite 权威状态校准） */
  renderPrompt(selected: SelectedBatch, opts: { scope?: ScopeTarget; isResume?: boolean } = {}): string {
    const tz = this.cfg.owner.timezone;
    const rootProject = opts.scope?.rootProject;
    const actors = new Set(selected.obs.map((o) => o.actor_name).filter(Boolean));
    const related = this.relatedItems(new Set(selected.convs), actors, selected.obs, rootProject?.id);
    const allProjects = this.store
      .projects({ includeLegacy: true })
      .filter((p) => !p.name.startsWith("Meego · ") && p.name !== "飞书任务" && p.name !== "飞书任务（历史）");

    if (opts.isResume) {
      // 续接轮次只保留当前项目族 + 全部顶层项目目录，压缩重复提示词同时确保跨项目/最新状态同步
      const famSet = rootProject ? new Set(projectFamilyIds(this.store, rootProject.id)) : undefined;
      const compactProjects = famSet
        ? allProjects.filter((p) => !p.parent_id || famSet.has(p.id))
        : allProjects;
      const openConflicts = this.store.conflicts("open");
      const sortedConflicts = famSet
        ? [...openConflicts].sort((a, b) => Number(famSet.has(b.project_id)) - Number(famSet.has(a.project_id)))
        : openConflicts;
      return render(this.app.loadPrompt("context-understand-resume.md"), {
        owner_name: this.app.store.get("ctx.owner_name") ?? "主人",
        scope_name: rootProject ? rootProject.name : "全局图谱",
        now: new Date().toLocaleString("zh-CN", { timeZone: tz }),
        timezone: tz,
        projects: compactProjects.length ? projectTree(compactProjects) : "（暂无，按需新建）",
        items: related.length ? related.map((i) => itemLine(i, this.store)).join("\n") : "（无）",
        conflicts:
          sortedConflicts
            .slice(0, 25)
            .map((c) => `- [${c.id}] ${c.topic}（${this.store.project(c.project_id)?.name ?? "无项目"}）`)
            .join("\n") || "（无）",
        conversations: selected.sections.join("\n\n"),
      });
    }

    return render(this.app.loadPrompt("context-understand.md"), {
      owner_name: this.app.store.get("ctx.owner_name") ?? "主人",
      now: new Date().toLocaleString("zh-CN", { timeZone: tz }),
      timezone: tz,
      projects: allProjects.length ? projectTree(allProjects) : "（暂无，按需新建）",
      meego: this.unlinkedMeego() || "（无）",
      items: related.length ? related.map((i) => itemLine(i, this.store)).join("\n") : "（无）",
      project_memory: rootProject ? buildUnderstandProjectMemory(this.store, rootProject.id, tz) : "（全局范围）",
      feedback: this.feedbackText() || "（暂无）",
      not_important: this.cfg.context.not_important.length ? this.cfg.context.not_important.map((x) => `- ${x}`).join("\n") : "（无）",
      conflicts:
        this.store
          .conflicts("open")
          .slice(0, 30)
          .map((c) => `- [${c.id}] ${c.topic}（${this.store.project(c.project_id)?.name ?? "无项目"}）`)
          .join("\n") || "（无）",
      conversations: selected.sections.join("\n\n"),
    });
  }

  /** 组装一批会话（控制总长度），返回提示词和这批涉及的观测 */
  buildBatch(
    convs: { conv: string; conv_name: string }[],
    maxChars = 24_000,
    opts: { scope?: ScopeTarget; isResume?: boolean } = {},
  ): { prompt: string; obs: Obs[]; fresh: string[]; convs: string[] } {
    const selected = this.selectBatch(convs, maxChars);
    const prompt = this.renderPrompt(selected, opts);
    return { prompt, obs: selected.obs, fresh: selected.fresh, convs: selected.convs };
  }

  private processedCache = new Map<string, boolean>();
  private isProcessed(id: string): boolean {
    if (!this.processedCache.has(id)) {
      const r = this.store.db.prepare("SELECT processed FROM ctx_obs WHERE id = ?").get(id) as { processed: number } | undefined;
      this.processedCache.set(id, !!r?.processed);
    }
    return this.processedCache.get(id)!;
  }

  /** 传递展开 oc_ ↔ pw_chat: 历史别名（同一 open_id 对应多个 native_id 时全部纳入，跳过空 open_id） */
  private expandConvAliases(convs: Set<string>): Set<string> {
    const out = new Set<string>();
    for (const c of convs) if (c) out.add(c);
    const aliases = this.store.allPwChatAliases();
    if (!aliases.length) return out;
    const pwToOpen = new Map<string, string>();
    const openToPws = new Map<string, string[]>();
    for (const a of aliases) {
      const open = a.open_id.trim();
      const raw = a.native_id.trim();
      if (!open || !raw) continue;
      const pw = raw.startsWith("pw_chat:") ? raw : `pw_chat:${raw}`;
      pwToOpen.set(pw, open);
      const list = openToPws.get(open) ?? [];
      list.push(pw);
      openToPws.set(open, list);
    }
    for (const c of [...out]) {
      const open = pwToOpen.get(c) ?? (openToPws.has(c) ? c : "");
      if (!open) continue;
      out.add(open);
      for (const pw of openToPws.get(open) ?? []) out.add(pw);
    }
    return out;
  }

  /** 和这些会话 / 项目族 / 人 / Meego ID 有关的未关闭事项（单次 JOIN 预查证据，补齐跨群闭环可见性并展示已有 Meego 事项防重） */
  private relatedItems(convs: Set<string>, actors: Set<string>, obs: Obs[], rootProjectId?: string): ItemRow[] {
    const expandedConvs = this.expandConvAliases(convs);
    const batchMeegoIds = new Set<string>();
    for (const o of obs) {
      for (const id of extractMeegoRefsFromText(o.text).keys()) batchMeegoIds.add(id);
      for (const id of extractMeegoRefsFromText(o.url).keys()) batchMeegoIds.add(id);
    }
    const fam = rootProjectId ? new Set(projectFamilyIds(this.store, rootProjectId)) : undefined;
    const allOpen = this.store
      .items({ status: ["open", "snoozed"], limit: 2000 })
      .filter((i) => !i.meta.legacy && i.feedback !== "wrong");

    const convHitItems = new Set<string>();
    if (expandedConvs.size > 0) {
      const convList = [...expandedConvs];
      const ph = convList.map(() => "?").join(",");
      const rows = this.store.db
        .prepare(
          `SELECT DISTINCT e.entity_id
           FROM ctx_evidence e
           JOIN ctx_obs o ON o.id = e.obs_id
           JOIN ctx_item i ON i.id = e.entity_id
           WHERE e.entity = 'item' AND i.status IN ('open', 'snoozed') AND o.conv IN (${ph})`,
        )
        .all(...convList) as { entity_id: string }[];
      for (const r of rows) convHitItems.add(r.entity_id);
    }

    const widHitItems = new Set<string>();
    if (batchMeegoIds.size > 0) {
      const evRows = this.store.db
        .prepare(
          `SELECT e.entity_id, e.quote, o.text, o.url
           FROM ctx_evidence e
           LEFT JOIN ctx_obs o ON o.id = e.obs_id
           JOIN ctx_item i ON i.id = e.entity_id
           WHERE e.entity = 'item' AND i.status IN ('open', 'snoozed') AND i.source NOT IN ('meego', 'task')`,
        )
        .all() as { entity_id: string; quote: string; text: string | null; url: string | null }[];
      for (const r of evRows) {
        if (widHitItems.has(r.entity_id)) continue;
        const body = r.text || r.quote;
        let hit = false;
        for (const id of extractMeegoRefsFromText(body).keys()) {
          if (batchMeegoIds.has(id)) {
            hit = true;
            break;
          }
        }
        if (!hit && r.url) {
          for (const id of extractMeegoRefsFromText(r.url).keys()) {
            if (batchMeegoIds.has(id)) {
              hit = true;
              break;
            }
          }
        }
        if (hit) widHitItems.add(r.entity_id);
      }
    }

    const nonSys = allOpen.filter((i) => i.source !== "meego" && i.source !== "task");
    const scored = nonSys
      .map((it) => {
        let s = 0;
        let widHit = widHitItems.has(it.id);
        if (!widHit && batchMeegoIds.size > 0) {
          const metaWid = String(it.meta.work_item_id ?? "").trim();
          if (metaWid && batchMeegoIds.has(metaWid)) widHit = true;
          else {
            for (const id of extractMeegoRefsFromText(it.title).keys()) {
              if (batchMeegoIds.has(id)) {
                widHit = true;
                break;
              }
            }
          }
        }
        if (widHit) s += 5;
        if (convHitItems.has(it.id)) s += 3;
        if (fam && fam.has(it.project_id)) s += 2;
        if (it.counterpart && [...actors].some((a) => it.counterpart.includes(a))) s += 1;
        return { it, s };
      })
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s || b.it.last_seen - a.it.last_seen)
      .slice(0, 100)
      .map((x) => x.it);

    const meegoOpen = allOpen
      .filter((i) => i.source === "meego")
      .map((it) => {
        const wid = String(it.meta.work_item_id ?? it.strong_key.split(":")[1] ?? "").trim();
        let s = 0;
        if (wid && batchMeegoIds.has(wid)) s += 5;
        if (fam && fam.has(it.project_id)) s += 2;
        return { it, s };
      })
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s || b.it.last_seen - a.it.last_seen)
      .slice(0, 25)
      .map((x) => x.it);

    return [...scored, ...meegoOpen];
  }

  private unlinkedMeego(): string {
    const items = this.store.items({ status: ["open"], source: "meego", limit: 500 }).filter((i) => !i.meta.legacy);
    const byId = new Map<string, string>();
    for (const it of items) {
      const id = String(it.meta.work_item_id ?? "");
      const p = this.store.project(it.project_id);
      if (id && p?.name.startsWith("Meego · ")) byId.set(id, it.title.split("｜")[0]);
    }
    return [...byId.entries()].slice(0, 60).map(([id, t]) => `- meego:${id} ${t}`).join("\n");
  }

  private feedbackText(): string {
    return this.store
      .recentFeedback(10)
      .filter((f) => f.verdict !== "right")
      .map((f) => `- ${f.verdict === "wrong" ? "识别错了" : "不重要"}：${truncate(f.snapshot, 120)}${f.note ? `（他说：${truncate(f.note, 80)}）` : ""}`)
      .join("\n");
  }

  /** 跑一批：按项目级滚动会话（或临时会话）调用模型 → 解析 → 写入 */
  async runBatch(
    workId: string,
    convs: { conv: string; conv_name: string }[],
    signal?: AbortSignal,
    scope: ScopeTarget = { scope: GRAPH_GLOBAL_SCOPE, title: GRAPH_GLOBAL_TITLE },
  ): Promise<ApplyResult & { convs: string[]; fresh: number; resumed?: boolean }> {
    const selected = this.selectBatch(convs);
    if (!selected.fresh.length) {
      // 没有可处理的新观测（理论上不会发生）：把这些会话的待处理标掉，避免周期里反复空转
      for (const c of selected.convs) this.store.skipConv(c);
      return { ...emptyResult(), convs: selected.convs, fresh: 0 };
    }
    const harness = this.cfg.context.harness || this.cfg.roles.brain;
    const suffix = Math.random().toString(36).slice(2, 6);
    const baseLogFile = path.join(this.cfg.dataDir, "runs", `context-${Date.now()}-${suffix}.log`);
    const step = this.app.ledger.startStep({ work_id: workId, name: "understand", harness, log: baseLogFile });
    let invokeCount = 0;
    try {
      const run = await this.sessions.run<UnderstandOut>({
        scope: scope.scope,
        title: scope.title,
        harness,
        signal,
        invoke: async ({ isResume, resumeSessionId, keepSession }) => {
          invokeCount++;
          const logFile = invokeCount === 1 ? baseLogFile : baseLogFile.replace(/\.log$/, `-cold.log`);
          const prompt = this.renderPrompt(selected, { scope, isResume });
          return this.app.runner.run({
            harness,
            role: "brain",
            prompt,
            cwd: path.join(this.cfg.dataDir, "workspace", "context"),
            tools: "write",
            guardMode: "agent",
            timeoutSec: 900,
            logFile,
            signal,
            onSpawn: (pid) => this.app.ledger.setStepPid(step, pid),
            stepId: step,
            resumeSessionId,
            keepSession,
            workId,
            workKind: "context",
            workRef: scope.scope,
            workSummary: scope.title,
            stepName: "understand",
          });
        },
        parse: (r) => {
          if (!r.ok) throw new Error(`理解 harness 失败（exit ${r.exitCode}${r.timedOut ? "，超时" : ""}）`);
          if (!r.text) throw new Error(`理解 harness 无输出（exit ${r.exitCode}）`);
          return parseUnderstand(r.text);
        },
      });
      const res = this.apply(run.value, selected.obs, selected.fresh);
      const modeTag = run.resumed ? "续接" : run.rotated ? "轮转" : "新会话";
      this.app.ledger.endStep(step, "ok", `${scope.title}（${modeTag}）：新事项 ${res.created.length}，关闭 ${res.closed.length}，知识 ${res.knowledge}`);
      return { ...res, convs: selected.convs, fresh: selected.fresh.length, resumed: run.resumed };
    } catch (e) {
      this.app.ledger.endStep(step, "failed", errMsg(e));
      throw e;
    }
  }

  /** 写入模型结果。证据必须指向这批里真实存在的观测，否则丢弃（防幻觉）。 */
  apply(out: UnderstandOut, obs: Obs[], fresh: string[]): ApplyResult {
    const res = emptyResult();
    const byId = new Map(obs.map((o) => [o.id, o]));
    const auto = this.cfg.context.proactive.autonomy;
    const minConf = this.cfg.context.min_confidence;
    const validEv = (evs: { obs_id: string; quote: string }[]) => evs.filter((e) => byId.has(e.obs_id));
    const latestTime = (evs: { obs_id: string }[]) => Math.max(0, ...evs.map((e) => byId.get(e.obs_id)?.time ?? 0)) || Date.now();
    const batchProjects = new Map<string, ProjectRow>();

    const resolveProject = (key: string, at: number): ProjectRow | undefined => {
      if (!key) return undefined;
      return batchProjects.get(key) ?? this.store.findProject(key) ?? undefined;
    };

    this.store.tx(() => {
      // 先建顶层（被别人引用为上级的），再建子项目
      const parentNames = new Set(out.projects.map((p) => p.parent.trim()).filter(Boolean));
      const ordered = [...out.projects].sort((a, b) => Number(!!a.parent.trim()) - Number(!!b.parent.trim()) || Number(parentNames.has(b.name)) - Number(parentNames.has(a.name)));
      for (const p of ordered) {
        if (!p.name.trim()) continue;
        let parentId: string | undefined;
        const pk = p.parent.trim();
        if (pk && pk !== p.name.trim() && pk !== p.ref) {
          const parent = resolveProject(pk, Date.now()) ?? this.store.upsertProject({ name: pk }, Date.now());
          batchProjects.set(pk, parent);
          // 只允许两层：上级本身是子项目时挂到它的上级
          parentId = parent.parent_id || parent.id;
        }
        const row = this.store.upsertProject(
          {
            id: p.ref && this.store.project(p.ref) ? p.ref : undefined,
            name: p.name.trim(),
            aliases: p.aliases,
            refs: p.refs.map((r) => r.trim()).filter(Boolean),
            description: p.description,
            my_role: p.my_role,
            stage: p.stage,
            health: p.health as ProjectRow["health"],
            ...(parentId ? { parent_id: parentId } : {}),
            ...(p.status === "archived" ? { status: "archived" as const } : {}),
          },
          Date.now(),
        );
        batchProjects.set(p.name, row);
        if (p.ref) batchProjects.set(p.ref, row);
        res.projects++;
      }

      for (const it of out.items) {
        const evs = validEv(it.evidence);
        if (!evs.length) {
          res.rejected++;
          continue;
        }
        const at = latestTime(evs);
        const refTrim = it.ref.trim();
        // 先拦截系统同步事项（`meego:<ID>` 或 meego/task 行 ID），避免提前 upsertProject 产生孤儿项目，且全状态查找不回落新建重复 IM 事项
        if (/^meego:\d{6,12}$/i.test(refTrim)) {
          const wid = refTrim.slice("meego:".length);
          const meegoRow = this.store.findMeegoItemByWorkItemId(wid);
          if (meegoRow) {
            for (const e of evs) this.store.addEvidence("item", meegoRow.id, e.obs_id, e.quote, byId.get(e.obs_id)!.time);
            res.updated++;
            continue;
          }
        }
        const existing = refTrim ? this.store.item(refTrim) : undefined;
        // 保护系统同步的 meego/task 事项不被理解层覆盖标题或状态
        if (existing && (existing.source === "meego" || existing.source === "task")) {
          for (const e of evs) this.store.addEvidence("item", existing.id, e.obs_id, e.quote, byId.get(e.obs_id)!.time);
          res.updated++;
          continue;
        }
        let project = resolveProject(it.project, at);
        if (!project && it.project.trim()) {
          project = this.store.upsertProject({ name: it.project.trim() }, at);
          batchProjects.set(it.project, project);
        }
        const due = it.due ? parseTime(it.due, this.cfg.owner.timezone, { endOfDay: true }) : 0;
        const wantDone = it.status === "done";
        const status = wantDone ? (auto.auto_close ? "done" : existing?.status ?? "open") : "open";
        const { item, created } = this.store.upsertItem(
          {
            id: existing?.id,
            title: it.title.trim(),
            kind: it.kind as CtxItemKind,
            project_id: project?.id ?? existing?.project_id ?? "",
            status,
            priority: it.priority as CtxPriority,
            due: due > 0 ? due : (existing?.due ?? null),
            counterpart: it.counterpart,
            next_step: it.next_step,
            confidence: it.confidence,
            source: byId.get(evs[0].obs_id)?.source ?? "im",
            close_reason: wantDone ? it.close_reason || "消息显示已完成" : "",
            meta: { needs_review: it.confidence < minConf, ...(wantDone && !auto.auto_close ? { suggest_close: it.close_reason || "消息显示已完成" } : {}) },
          },
          at,
        );
        for (const e of evs) this.store.addEvidence("item", item.id, e.obs_id, e.quote, byId.get(e.obs_id)!.time);
        if (created && item.status === "open") res.created.push(item);
        else if (wantDone && item.status === "done" && existing?.status !== "done") res.closed.push(item);
        else res.updated++;
      }

      for (const k of out.knowledge) {
        const evs = validEv(k.evidence);
        if (!evs.length || !k.title.trim()) {
          res.rejected++;
          continue;
        }
        const project = resolveProject(k.project, latestTime(evs));
        const row = this.store.upsertKnowledge({
          project_id: project?.id ?? "",
          kind: k.kind as KnowledgeRow["kind"],
          title: k.title.trim(),
          content: k.content,
          confidence: k.confidence,
        });
        for (const e of evs) this.store.addEvidence("knowledge", row.id, e.obs_id, e.quote, byId.get(e.obs_id)!.time);
        res.knowledge++;
      }

      for (const u of out.updates) {
        const evs = validEv(u.evidence);
        if (!evs.length) {
          res.rejected++;
          continue;
        }
        const t = Date.parse(u.time);
        const time = Number.isNaN(t) ? latestTime(evs) : t;
        const project = resolveProject(u.project, time);
        const row = this.store.addUpdate({ project_id: project?.id ?? "", time, summary: u.summary });
        if (row) {
          for (const e of evs) this.store.addEvidence("update", row.id, e.obs_id, e.quote, byId.get(e.obs_id)!.time);
          res.updates++;
        }
      }

      for (const p of out.people) {
        if (!p.name.trim() || p.name.includes("【我】")) continue;
        const projects = p.projects.map((n) => resolveProject(n, Date.now())?.id).filter((x): x is string => !!x);
        const fromObs = obs.find((o) => o.actor_name === p.name && o.actor_id.startsWith("ou_"));
        this.store.upsertPerson({ id: p.open_id || fromObs?.actor_id || undefined, name: p.name.trim(), relation: p.relation, projects });
        res.people++;
      }

      for (const c of out.conflicts) {
        const claims = c.claims.filter((cl) => byId.has(cl.obs_id)).map((cl) => ({ claim: cl.claim, obs_id: cl.obs_id, quote: cl.quote, time: byId.get(cl.obs_id)!.time }));
        if (claims.length < 2) continue;
        const project = resolveProject(c.project, Date.now());
        this.store.addConflict({ project_id: project?.id ?? "", topic: c.topic, claims, ref: c.ref || undefined });
        res.conflicts++;
      }
      this.store.markProcessed(fresh);
    });
    // 把 Meego 待办挂到具体项目
    return res;
  }
}

const SplitOut = z.object({
  subprojects: z
    .array(
      z.object({
        ref: z.string().default(""),
        name: z.string(),
        description: z.string().default(""),
        stage: z.string().default(""),
        my_role: z.string().default(""),
        health: lowerEnum(["ok", "risk", "blocked", "unknown"], "unknown"),
        members: z.array(z.string()).default([]),
      }),
    )
    .default([]),
});

export interface SplitResult {
  project: string;
  subprojects: { id: string; name: string; moved: number }[];
  left: number;
}

/** 拆分子项目：把一个大项目下的事项 / 知识 / 动态 / 冲突交给模型归类成子项目，校验 ID 后移动 */
export async function splitProject(u: Understander, workId: string, projectId: string, signal?: AbortSignal): Promise<SplitResult> {
  const { store, app } = u;
  const cfg = app.cfg;
  const p = store.project(projectId);
  if (!p) throw new Error(`没有这个项目：${projectId}`);
  if (p.parent_id) throw new Error("只能拆分顶层项目");
  const items = store.items({ project_id: p.id, limit: 400 }).filter((i) => i.status === "open" || i.status === "snoozed" || (i.closed_at ?? 0) > Date.now() - 14 * DAY);
  const knowledge = store.knowledge({ project_id: p.id, limit: 200 });
  const updates = store.updates({ project_id: p.id, limit: 200 });
  const conflicts = store.conflicts().filter((c) => c.project_id === p.id);
  const kindOf = new Map<string, "items" | "knowledge" | "updates" | "conflicts">();
  const lines: string[] = [];
  for (const i of items) (kindOf.set(i.id, "items"), lines.push(`[${i.id}] 事项（${i.kind}，${i.status}）｜${truncate(i.title, 80)}`));
  for (const k of knowledge) (kindOf.set(k.id, "knowledge"), lines.push(`[${k.id}] 知识｜${truncate(k.title, 80)}`));
  for (const x of updates) (kindOf.set(x.id, "updates"), lines.push(`[${x.id}] 动态｜${truncate(x.summary, 80)}`));
  for (const c of conflicts) (kindOf.set(c.id, "conflicts"), lines.push(`[${c.id}] 冲突｜${truncate(c.topic, 80)}`));
  if (lines.length < 6) throw new Error("这个项目下的内容太少，不需要拆分");
  const children = store.children(p.id);
  const prompt = render(app.loadPrompt("context-split.md"), {
    owner_name: app.store.get("ctx.owner_name") ?? "主人",
    now: new Date().toLocaleString("zh-CN", { timeZone: cfg.owner.timezone }),
    project: `${p.name}：${p.stage || p.description || ""}`,
    children: children.length ? children.map((c) => `- [${c.id}] ${c.name}：${c.stage || c.description}`).join("\n") : "（无）",
    entries: lines.join("\n"),
  });
  const harness = cfg.context.harness || cfg.roles.brain;
  const logFile = path.join(cfg.dataDir, "runs", `context-split-${Date.now()}.log`);
  const step = app.ledger.startStep({ work_id: workId, name: "split", harness, log: logFile });
  try {
    const r = await app.runner.run({
      harness,
      role: "brain",
      prompt,
      cwd: path.join(cfg.dataDir, "workspace", "context"),
      tools: "write",
      guardMode: "agent",
      timeoutSec: 900,
      logFile,
      signal,
      stepId: step,
      workId,
      workKind: "context",
      workRef: p.id,
      workSummary: p.name,
      stepName: "split",
    });
    if (!r.text) throw new Error(`拆分 harness 无输出（exit ${r.exitCode}${r.timedOut ? "，超时" : ""}）`);
    const out = extractJson(r.text, (v) => SplitOut.parse(v)) as z.infer<typeof SplitOut>;
    const res: SplitResult = { project: p.name, subprojects: [], left: 0 };
    const used = new Set<string>();
    store.tx(() => {
      for (const s of out.subprojects) {
        const members = s.members.filter((id) => kindOf.has(id) && !used.has(id));
        if (!s.name.trim() || members.length < 2) continue;
        members.forEach((id) => used.add(id));
        const existing = s.ref ? children.find((c) => c.id === s.ref) : undefined;
        const child = store.upsertProject(
          { id: existing?.id, name: s.name.trim(), description: s.description, stage: s.stage, my_role: s.my_role, health: s.health as ProjectRow["health"], parent_id: p.id },
          Date.now(),
        );
        // 名字撞上别的项目时也强制挂到这个上级下面
        if (child.parent_id !== p.id && child.id !== p.id) store.setProject(child.id, { parent_id: p.id });
        const ids = { items: [] as string[], knowledge: [] as string[], updates: [] as string[], conflicts: [] as string[] };
        for (const id of members) ids[kindOf.get(id)!].push(id);
        const moved = store.moveTo(child.id, ids);
        res.subprojects.push({ id: child.id, name: child.name, moved });
      }
    });
    res.left = lines.length - used.size;
    app.ledger.endStep(step, "ok", `拆成 ${res.subprojects.length} 个子项目，留在原项目 ${res.left} 条`);
    return res;
  } catch (e) {
    app.ledger.endStep(step, "failed", errMsg(e));
    throw e;
  }
}

function emptyResult(): ApplyResult {
  return {
    projects: 0,
    created: [],
    closed: [],
    updated: 0,
    knowledge: 0,
    updates: 0,
    people: 0,
    conflicts: 0,
    rejected: 0,
  };
}

/** 已知项目按两层树列出：顶层在前，子项目缩进在下 */
function projectTree(projects: ProjectRow[]): string {
  const ids = new Set(projects.map((p) => p.id));
  const tops = projects.filter((p) => !p.parent_id || !ids.has(p.parent_id));
  const lines: string[] = [];
  for (const t of tops) {
    lines.push(projectLine(t));
    for (const c of projects.filter((p) => p.parent_id === t.id)) lines.push(`  ${projectLine(c)}`);
  }
  return lines.join("\n");
}

function projectLine(p: ProjectRow): string {
  return `- [${p.id}] ${p.name}${p.aliases.length ? `（别名：${p.aliases.slice(0, 4).join("、")}）` : ""}${p.refs.length ? ` refs:${p.refs.slice(0, 6).join(",")}` : ""}｜${p.status === "legacy" ? "历史遗留｜" : ""}${p.stage || "阶段未知"}`;
}

function itemLine(i: ItemRow, store: ContextStore): string {
  const p = store.project(i.project_id);
  if (i.source === "meego") {
    const wid = String(i.meta.work_item_id ?? i.strong_key.split(":")[1] ?? "").trim();
    const tag = wid ? `meego:${wid}` : i.id;
    return `- [${tag}] todo｜${i.title}｜项目:${p?.name ?? "-"}｜${i.status}（Meego 自动同步，勿重复新建事项）`;
  }
  return `- [${i.id}] ${i.kind}｜${i.title}｜项目:${p?.name ?? "-"}｜对方:${i.counterpart || "-"}｜${i.status}`;
}

export { log };
