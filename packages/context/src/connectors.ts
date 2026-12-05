import type { ContextHost as App } from "./core/ports.ts";
import { errMsg, log, realConvName, runProcess } from "./core/util.ts";
import { FocusManager } from "./focus.ts";
import {
  extractMessageReactions,
  isRealReactionName,
  mergeReactionNames,
  normalizeReactionCounts,
  normalizeReactionItems,
  snapshotFromMeta,
  withReactionSnapshot,
  type ObsReaction,
  type ReactionSnapshot,
} from "./reactions.ts";
import {
  hashId,
  norm,
  type ContextStore,
  type Obs,
  type ReactionConvExcluder,
  type ReactionPollApplyResult,
  type ReactionPollCandidateOpts,
  type ReactionPollUpdate,
} from "./store.ts";

/**
 * 采集器：只读地从飞书 / Meego 拉取信号，写成观测；Meego 待办和飞书任务直接成为事项（确定性，不需要模型）。
 * 增量游标存在 kv（ctx.cursor.*）。每个来源相互隔离，一个失败不影响其他。
 */

const DAY = 86_400_000;
const MEEGO_RECONCILE_COOLDOWN_MS = 30 * 60_000;
const MEEGO_RECONCILE_ERR_BACKOFF_MS = 30 * 60_000;
const MEEGO_RECONCILE_MAX_PER_CYCLE = 25;
const MEEGO_RECONCILE_MAX_EVIDENCE = 200;
const REACTION_BATCH_SIZE = 20;
const REACTION_PAGE_SIZE = 10;
const REACTION_MAX_PAGES = 3;
const REACTION_MAX_CONSECUTIVE_ERRORS = 2;
const REACTION_MAX_WAKEUP_CONVS = 12;
const REACTION_USER_LOOKUP_MAX = 20;
const REACTION_USER_CACHE_MAX = 500;
const REACTION_USER_POS_TTL_MS = 30 * DAY;
const REACTION_USER_NEG_TTL_MS = DAY;

const CLOSED_MEEGO_KEYS = new Set(["CLOSED", "DONE", "COMPLETED", "REJECTED", "CANCELLED", "CANCELED", "LAUNCHED", "RELEASED"]);
const CLOSED_MEEGO_NAMES = new Set(["关闭", "已关闭", "已完成", "已上线", "已发布", "已拒绝", "已取消", "不予修复", "无法复现", "重复缺陷", "作废"]);
const RESOLVED_MEEGO_KEYS = new Set(["RESOLVED", "FIXED"]);
const RESOLVED_MEEGO_NAMES = new Set(["已修复", "已解决"]);

const VALID_PROJECT_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const MEEGO_URL_RE = /https?:\/\/meego\.(?:larkoffice\.com|feishu\.cn)\/([a-zA-Z0-9][a-zA-Z0-9_-]*)\/[a-zA-Z0-9_-]+\/detail\/(\d{6,12})\b/gi;
const MEEGO_EXPLICIT_ID_RE = /(?:(?<![a-zA-Z])meego\s*[:：#]?\s*|(?:缺陷|工作项|需求|(?<![a-zA-Z])(?:defect|story|issue))\s*(?:单|号)?\s*[:：#]?\s*|(?:·|\[)\s*#)(\d{7,12})\b/gi;
const MEEGO_BARE_HASH_ID_RE = /#(\d{6,12})\b/g;
const MEEGO_COORD_ID_RE = /(?:[、,，/]\s*|(?:和|及|与)\s*)#?(\d{7,12})\b/g;

export interface SourceReport {
  source: string;
  count: number;
  error: string;
  dropped?: number;
  reconciled?: number;
}

type Raw = Record<string, any>;

/** 当前进程本地时区（`lark-cli` 无时区 `create_time` 按宿主机本地时区格式化） */
export function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** "2026-11-24 11:19" / ISO / 秒 / 毫秒 → 毫秒（无时区的本地时间按 tz 解释；`endOfDay` 把纯日期视为当天 23:59:59.999） */
export function parseTime(v: unknown, tz = "Asia/Shanghai", opts?: { endOfDay?: boolean }): number {
  const s = typeof v === "string" ? v.trim() : "";
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(s);
  const t = parseTimeRaw(opts?.endOfDay && isDateOnly ? `${s} 23:59:59` : v, tz);
  // 2000 年以前的时间都是占位值（Meego 未排期时返回 1970-01-01、飞书任务的 "0"）
  if (t < 946_684_800_000) return 0;
  return opts?.endOfDay && isDateOnly ? t + 999 : t;
}

function parseTimeRaw(v: unknown, tz: string): number {
  if (v === undefined || v === null || v === "") return 0;
  if (typeof v === "number") return v < 1e12 ? v * 1000 : v;
  const s = String(v).trim();
  if (/^\d{10}$/.test(s)) return Number(s) * 1000;
  if (/^\d{13}$/.test(s)) return Number(s);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) {
    const utc = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0));
    // 该时区在这个时刻的偏移
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(utc))
      .reduce<Record<string, number>>((a, p) => (p.type === "literal" ? a : { ...a, [p.type]: Number(p.value) }), {});
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    return utc - (asUtc - utc);
  }
  const t = Date.parse(s);
  return Number.isNaN(t) ? 0 : t;
}

export function isoLocal(ms: number): string {
  const d = new Date(ms);
  const off = -d.getTimezoneOffset();
  const pad = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, "0");
  return `${new Date(ms + off * 60_000).toISOString().slice(0, 19)}${off >= 0 ? "+" : "-"}${pad(off / 60)}:${pad(off % 60)}`;
}

/** 卡片 / 富文本 JSON 提取可读文字 */
export function textOf(raw: unknown): string {
  let t = typeof raw === "string" ? raw : JSON.stringify(raw ?? "");
  if (/^\s*[{[]/.test(t)) {
    try {
      const out: string[] = [];
      const walk = (o: unknown) => {
        if (Array.isArray(o)) return o.forEach(walk);
        if (o && typeof o === "object")
          for (const [k, v] of Object.entries(o)) {
            if (typeof v === "string" && ["text", "content", "title", "plain_text"].includes(k) && v.trim()) out.push(v.trim());
            else walk(v);
          }
      };
      walk(JSON.parse(t));
      if (out.length) t = out.join(" / ");
    } catch {
      // 不是 JSON
    }
  }
  return t.replace(/!\[Image\]\([^)]*\)/g, "[图]").replace(/<[^>]{1,200}>/g, " ").replace(/\s+/g, " ").trim();
}

function arr(o: any, key: string): any[] {
  if (Array.isArray(o)) return o;
  if (o && typeof o === "object") {
    if (Array.isArray(o[key])) return o[key];
    for (const v of Object.values(o)) {
      const r = arr(v, key);
      if (r.length) return r;
    }
  }
  return [];
}

function findOtherArrayPath(obj: Record<string, unknown>, listKey: string, maxDepth = 8): string | undefined {
  const seen = new Set<unknown>();
  const walk = (cur: Record<string, unknown>, prefix: string, depth: number): string | undefined => {
    if (depth > maxDepth || seen.has(cur)) return undefined;
    seen.add(cur);
    for (const [k, v] of Object.entries(cur)) {
      if (depth === 0 && k === listKey) continue;
      const p = prefix ? `${prefix}.${k}` : k;
      if (Array.isArray(v)) return p;
      if (v && typeof v === "object") {
        const hit = walk(v as Record<string, unknown>, p, depth + 1);
        if (hit) return hit;
      }
    }
    return undefined;
  };
  return walk(obj, "", 0);
}

export class Connectors {
  app: App;
  store: ContextStore;
  focus: FocusManager;
  constructor(app: App, store: ContextStore, focus?: FocusManager) {
    this.app = app;
    this.store = store;
    this.focus = focus ?? new FocusManager(app, store);
  }

  private get cfg() {
    return this.app.cfg;
  }
  private kv(k: string): string | undefined {
    return this.app.store.get(`ctx.${k}`);
  }
  private setKv(k: string, v: string): void {
    this.app.store.set(`ctx.${k}`, v);
  }

  private async lark(args: string[], timeoutMs = 180_000): Promise<any> {
    return this.app.lark.run(args, { as: "user", timeoutMs });
  }

  /**
   * 显式单页翻页调用（不依赖 CLI --page-all / --page-limit 截断）：
   *   - 响应必须是非空纯对象（兼容可能多包一层 data 的信封），把列表 / message_ids / has_more / page_token 对齐到同一容器；
   *   - 严格按 listKey 提取数组，不走模糊递归 arr()；当 listKey 缺失时递归检查是否藏有其他数组字段，防止字段改名或包裹层错位被静默当作空列表；
   *   - has_more === true 时必须继续用 page_token 翻页；has_more 缺失但携带非空 page_token / next_page_token（或 requireHasMore 时）一律 fail-closed 抛错；
   *   - 非对象响应、truncated === true、无效 has_more、非法/缺失列表容器、缺失或重复 page_token、仅返回 message_ids（详情拉取失败）或超出保护页数上限时一律抛错，绝不静默丢页并推进游标或误关快照事项。
   */
  private async paginateLark(
    args: string[],
    listKey: string,
    timeoutMs = 180_000,
    maxPages = 200,
    opts?: { requireHasMore?: boolean },
  ): Promise<Raw[]> {
    const out: Raw[] = [];
    const seenTokens = new Set<string>();
    const cmdLabel = args.slice(0, 2).join(" ");
    let token: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const raw = await this.lark(token ? [...args, "--page-token", token] : args, timeoutMs);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error(`分页接口返回非对象结果（${cmdLabel}）`);
      }
      const box =
        listKey in raw || "has_more" in raw || "message_ids" in raw
          ? (raw as Raw)
          : raw.data && typeof raw.data === "object" && !Array.isArray(raw.data)
            ? (raw.data as Raw)
            : (raw as Raw);
      if (listKey === "messages" && "message_ids" in box) {
        throw new Error("消息查询仅返回 ID，消息详情获取失败");
      }
      if ((raw as Raw).truncated === true || box.truncated === true) {
        throw new Error(`分页结果被截断（${cmdLabel}）`);
      }
      if (box.has_more !== undefined && typeof box.has_more !== "boolean") {
        throw new Error(`分页返回无效的 has_more 字段（${cmdLabel}）`);
      }
      if (opts?.requireHasMore && typeof box.has_more !== "boolean") {
        throw new Error(`分页返回缺少 has_more 布尔字段（${cmdLabel}）`);
      }
      const hasList = listKey in box;
      const listVal = box[listKey];
      if (hasList && listVal !== null && listVal !== undefined && !Array.isArray(listVal)) {
        throw new Error(`分页返回无效的 ${listKey} 字段（${cmdLabel}）`);
      }
      if (Array.isArray(listVal)) {
        out.push(...listVal);
      } else {
        // 兼容 Go omitempty 省略空切片（仅有明确的 boolean has_more 且嵌套对象中不含其他疑似改名/错位的数组字段）
        const otherArrayPath = findOtherArrayPath(box, listKey);
        if (typeof box.has_more !== "boolean" || otherArrayPath) {
          const hint = otherArrayPath ? `（检测到未知列表字段 ${otherArrayPath}）` : "";
          throw new Error(`分页返回缺少 ${listKey} 字段${hint}（${cmdLabel}）`);
        }
      }
      const rawNext =
        typeof box.page_token === "string"
          ? box.page_token.trim()
          : typeof box.next_page_token === "string"
            ? box.next_page_token.trim()
            : "";
      if (box.has_more === undefined && rawNext) {
        throw new Error(`分页返回携带 page_token 但缺少 has_more 字段（${cmdLabel}）`);
      }
      if (box.has_more !== true) return out;
      const next = typeof box.page_token === "string" ? box.page_token.trim() : "";
      if (!next || seenTokens.has(next)) {
        throw new Error(`分页返回缺失或重复的 page_token（${cmdLabel}）`);
      }
      seenTokens.add(next);
      token = next;
    }
    throw new Error(`分页超过 ${maxPages} 页上限仍未结束（${cmdLabel}），放弃本次更新`);
  }

  private async meego(args: string[]): Promise<any> {
    const label = args.slice(0, 2).join(" ");
    const r = await runProcess(this.cfg.bins.bytedcli, ["meego", ...args, "--json"], { timeoutMs: 120_000 });
    const t = r.stdout.trim();
    const brace = t.indexOf("{");
    let j: any;
    if (brace >= 0) {
      try {
        j = JSON.parse(t.slice(brace));
      } catch {
        j = undefined;
      }
    }
    if (r.code !== 0 || !j || typeof j !== "object" || j.status === "error") {
      const detail = (r.stderr || (j?.error ? JSON.stringify(j.error) : t)).trim().slice(0, 300);
      throw new Error(`bytedcli meego ${label} 失败：${detail || `exit ${r.code}`}`);
    }
    const result = j.data?.result;
    if (result?.isError === true) {
      const errText = Array.isArray(result.content)
        ? result.content.map((b: Raw) => (typeof b?.text === "string" ? b.text : "")).filter(Boolean).join(" ")
        : "";
      throw new Error(`bytedcli meego ${label} 返回 MCP 错误：${errText.slice(0, 300) || "isError=true"}`);
    }
    if (result?.structuredContent != null) return result.structuredContent;
    if (Array.isArray(result?.content)) {
      for (const block of result.content) {
        if (typeof block?.text === "string" && /^\s*[{[]/.test(block.text)) {
          try {
            return JSON.parse(block.text);
          } catch {
            // 非 JSON 文本块，继续回退
          }
        }
      }
    }
    return j.data;
  }

  /** 跑一轮所有启用的来源 */
  async pullAll(): Promise<SourceReport[]> {
    const s = this.cfg.context.sources;
    const out: SourceReport[] = [];
    const step = async (name: string, enabled: boolean, fn: () => Promise<Omit<SourceReport, "source" | "error">>) => {
      if (!enabled) return;
      try {
        const r = await fn();
        out.push({ source: name, error: "", ...r });
      } catch (e) {
        out.push({ source: name, count: 0, error: (e as Error).message.slice(0, 300) });
      }
      this.setKv(`source.${name}`, JSON.stringify({ at: Date.now(), ...out.at(-1) }));
    };
    await step("meego", s.meego, () => this.pullMeego());
    await step("tasks", s.tasks, () => this.pullTasks());
    await step("im", s.im, () => this.pullIm());
    await step("minutes", s.minutes, () => this.pullMinutes());
    await step("calendar", s.calendar, () => this.pullCalendar());
    return out;
  }

  // ───────── Meego：待办快照 → 事项 ─────────

  async pullMeego(opts?: { forceReconcile?: boolean }): Promise<{ count: number; reconciled?: number }> {
    const all: Raw[] = [];
    let total = 0;
    for (let page = 1; page <= 20; page++) {
      // 只拉进行中（in_progress），避免未开始的后续流程节点与「待ko」需求提前灌入待办
      const sc = await this.meego(["todo", "list", "--action", "todo", "--todo-scope", "in_progress", "--page", String(page)]);
      if (!sc || typeof sc !== "object" || !Array.isArray(sc.list)) {
        throw new Error("bytedcli meego todo 返回缺少有效的 list 数组，放弃本次同步与自动关单");
      }
      if (sc.total !== undefined && sc.total !== null) {
        const parsedTotal = Number(sc.total);
        if (!Number.isInteger(parsedTotal) || parsedTotal < 0) {
          throw new Error(`bytedcli meego todo 返回无效的 total 字段：${String(sc.total)}`);
        }
        total = parsedTotal;
      } else if (page === 1) {
        throw new Error("bytedcli meego todo 返回缺少 total 字段，放弃本次同步与自动关单");
      }
      const list: Raw[] = sc.list;
      all.push(...list);
      if (!list.length || all.length >= total) break;
    }
    // 拉不全就不做“消失即完成”的推断，避免误关
    const complete = all.length >= total;
    const now = Date.now();
    const tz = this.cfg.owner.timezone;
    const ownerName = (this.app.store.get("ctx.owner_name") ?? "").trim();
    const legacyCut = now - this.cfg.context.legacy_days * DAY;

    // 预校验快照中处于 `已修复`（resolved）的工作项：必须经 workitem get 确认主人非纯 QA 角色才允许自动关单（fail-closed）
    const workitemCache = new Map<string, { ok: true; data: Raw } | { ok: false }>();
    const fetchWorkitem = async (projectKey: string, wid: string): Promise<Raw | undefined> => {
      if (!isValidProjectKey(projectKey)) return undefined;
      const cached = workitemCache.get(wid);
      if (cached) return cached.ok ? cached.data : undefined;
      try {
        const data = await this.meego(["workitem", "get", "--project-key", projectKey, "--work-item-id", wid]);
        if (!data || typeof data !== "object") {
          workitemCache.set(wid, { ok: false });
          return undefined;
        }
        workitemCache.set(wid, { ok: true, data });
        return data;
      } catch {
        workitemCache.set(wid, { ok: false });
        return undefined;
      }
    };

    const resolvedCloseSafe = new Map<string, boolean>();
    let resolvedFetched = 0;
    for (const x of all) {
      const wid = String(x.work_item_info?.work_item_id ?? "").trim();
      if (!wid || resolvedCloseSafe.has(wid)) continue;
      const v = classifyMeegoStatus(String(x.state_info?.start_state_key ?? ""), String(x.state_info?.start_state_key_name ?? ""));
      if (v?.kind !== "resolved") continue;
      const pk = safeProjectKey(x.project_key);
      if (!ownerName || !pk || resolvedFetched >= MEEGO_RECONCILE_MAX_PER_CYCLE) {
        resolvedCloseSafe.set(wid, false);
        continue;
      }
      resolvedFetched++;
      const detail = await fetchWorkitem(pk, wid);
      const attr = detail?.work_item_attribute;
      const liveSt = attr?.work_item_status;
      const liveVerdict = classifyMeegoStatus(String(liveSt?.key ?? ""), String(liveSt?.name ?? ""));
      const ok =
        liveVerdict?.kind === "closed" ||
        (liveVerdict?.kind === "resolved" && canAutoCloseResolved(attr?.role_members, ownerName));
      resolvedCloseSafe.set(wid, ok);
    }

    const seen = new Set<string>();
    const activeWids = new Set<string>();
    const resolvedByWid = new Map<string, { kind: "closed" | "resolved"; label: string; projectKey: string }>();
    const recordResolved = (wid: string, v: { kind: "closed" | "resolved"; label: string }, projectKey: string) => {
      const prev = resolvedByWid.get(wid);
      if (prev?.kind === "closed") {
        if (!prev.projectKey && projectKey) resolvedByWid.set(wid, { ...prev, projectKey });
        return;
      }
      resolvedByWid.set(wid, { ...v, projectKey: projectKey || prev?.projectKey || "" });
    };
    const obs: Obs[] = [];

    // 记录已有正式节点行的 (work_item_id, baseStateKey)，用于过滤无标题/重复的 sub_task_info 影子行
    const parentNodeStates = new Set<string>();
    for (const x of all) {
      const sub = parseSubTask(x.sub_task_info);
      if (sub) continue;
      const wid = String(x.work_item_info?.work_item_id ?? "").trim();
      const nodeName = String(x.node_info?.node_name ?? "").trim();
      const baseState = baseMeegoStateKey(x.node_info?.node_state_key);
      if (wid && nodeName && baseState) parentNodeStates.add(`${wid}:${baseState}`);
    }

    const bySpace = new Map<string, Raw[]>();
    for (const x of all) {
      const k = String(x.project_name ?? x.project_key ?? "Meego");
      if (!bySpace.has(k)) bySpace.set(k, []);
      bySpace.get(k)!.push(x);
    }

    // 全部网络请求完成后，在单一事务内原子落库快照与关单
    this.store.tx(() => {
      for (const [space, items] of bySpace) {
        // 空间内最近的排期时间：太久以前的空间视为历史遗留
        const latest = Math.max(0, ...items.map((x) => Math.max(parseTime(x.schedule?.end_time, tz, { endOfDay: true }), parseTime(x.schedule?.start_time, tz))));
        const legacy = latest > 0 ? latest < legacyCut : items.length > 30;
        const spaceProject = this.store.upsertProject(
          { id: hashId("sys_meego", space), name: `Meego · ${space}`, description: `Meego 空间「${space}」里分配给你的节点待办`, status: legacy ? "legacy" : "active", muted: legacy && this.cfg.context.proactive.autonomy.mute_legacy },
          latest || now,
        );
        // 每次按最新快照重新判断（你手动静音 / 恢复过的不再自动改）
        if (!spaceProject.pinned) {
          if (legacy && this.cfg.context.proactive.autonomy.mute_legacy) this.store.setProject(spaceProject.id, { status: "legacy", muted: true });
          else if (!legacy && spaceProject.status === "legacy") this.store.setProject(spaceProject.id, { status: "active", muted: false });
        }
        for (const x of items) {
          const w = x.work_item_info ?? {};
          const wid = String(w.work_item_id ?? "").trim();
          if (!wid) continue;
          const itemName = String(w.work_item_name ?? "").trim();
          const node = String(x.node_info?.node_name ?? "").trim();
          const stateKey = String(x.node_info?.node_state_key ?? "").trim();
          const sub = parseSubTask(x.sub_task_info);
          const subName = sub?.name ?? "";
          const subId = sub?.id ?? "";

          // 过滤无标题子任务影子行或已被父节点覆盖的匿名子任务，防止生成空标题 "｜" 或重复计数
          if (sub && !subName) {
            const baseState = baseMeegoStateKey(stateKey);
            if (!node || !itemName || (baseState && parentNodeStates.has(`${wid}:${baseState}`))) continue;
          }
          const labelParts = [itemName, subName || node].filter(Boolean);
          if (!labelParts.length) continue;

          const stateVerdict = classifyMeegoStatus(String(x.state_info?.start_state_key ?? ""), String(x.state_info?.start_state_key_name ?? ""));
          const pk = safeProjectKey(x.project_key);
          const key = sub && subId ? `meego:${wid}:sub:${subId}` : `meego:${wid}:${stateKey || node}`;
          if (stateVerdict) {
            recordResolved(wid, stateVerdict, pk);
            const mayClose = stateVerdict.kind === "closed" || resolvedCloseSafe.get(wid) === true;
            if (mayClose) {
              const existing = this.store.itemByKey(key);
              if (existing && !existing.user_locked && (existing.status === "open" || existing.status === "snoozed")) {
                this.store.upsertItem({
                  ...existing,
                  status: "done",
                  close_reason: formatMeegoCloseReason(wid, stateVerdict),
                });
              }
              continue;
            }
          }

          seen.add(key);
          activeWids.add(wid);
          const end = parseTime(x.schedule?.end_time, tz, { endOfDay: true });
          const url = `https://meego.larkoffice.com/${x.project_key}/${w.work_item_type_key ?? "story"}/detail/${wid}`;
          // 已被理解层归到具体项目（refs 里有这个工作项）的，用具体项目
          const linked = this.store.findProject(`meego:${wid}`);
          const oid = sub && subId ? `meego_todo:${wid}:sub:${subId}` : `meego_todo:${wid}:${stateKey || node}`;
          const title = labelParts.join("｜");
          obs.push({
            id: oid,
            source: "meego",
            kind: "meego_todo",
            conv: `meego:${wid}`,
            conv_name: itemName || title,
            actor_id: "",
            actor_name: "Meego",
            is_me: false,
            time: end || now,
            text: `[${w.work_item_type_key}#${wid}] ${itemName || title}${subName ? `｜子任务:${subName}` : node ? `｜节点:${node}` : ""}${end ? `｜截止 ${x.schedule?.end_time}` : ""}`,
            url,
            meta: { project_key: x.project_key, space },
          });
          const { item } = this.store.upsertItem(
            {
              strong_key: key,
              title,
              kind: "todo",
              source: "meego",
              project_id: linked?.id ?? spaceProject.id,
              due: end || null,
              // 临近截止的加分由排序规则按到期时间给（避免和优先级重复计分）；只有逾期才算高优先级
              priority: end && end < now ? "high" : "medium",
              confidence: 1,
              status: "open",
              meta: { project_key: x.project_key, work_item_id: wid, work_item_type: w.work_item_type_key, node: subName || node, url, space, legacy },
            },
            now,
          );
          this.store.addEvidence("item", item.id, oid, `Meego 待办：${title}`, now);
        }
      }
      this.store.addObs(obs);
      this.store.markProcessed(obs.map((o) => o.id));
      if (complete) {
        for (const it of this.store.items({ status: ["open", "snoozed"], source: "meego", limit: 3000 })) {
          if (it.strong_key.startsWith("meego:") && !seen.has(it.strong_key) && !it.user_locked) {
            const wid = String(it.meta.work_item_id ?? it.strong_key.split(":")[1] ?? "");
            const rv = wid ? resolvedByWid.get(wid) : undefined;
            this.store.upsertItem({
              ...it,
              status: "done",
              close_reason: rv ? formatMeegoCloseReason(wid, rv) : "Meego 节点已不在你的待办里（已完成、已流转或尚未开始）",
            });
          }
        }
      }
    });

    let reconciled = 0;
    if (this.cfg.context.proactive.autonomy.auto_close) {
      reconciled = await this.reconcileMeegoImItems({
        activeWids,
        resolvedByWid,
        workitemCache,
        force: opts?.forceReconcile,
        now,
      });
    }
    return { count: seen.size, ...(reconciled > 0 ? { reconciled } : {}) };
  }

  /**
   * 联动对账：把明确指向单个 Meego 工作项的 open IM 事项与 Meego 真实状态对齐（fail-closed）：
   *   1) 仅当事项标题与全部未截断证据唯一指向单个工作项 ID 时才触发（多 ID 汇总或超上限截断绝不误关）；
   *   2) Meego 已关闭 / 已上线 → 自动关闭；已修复 → 必须经 `workitem get` 确认主人姓名与 `role_members` 且非纯 QA 角色才关闭；
   *   3) 纯机器人通知生成的重复 `todo` 且同工作项已有进行中 `source=meego` 事项 → 事务内合并证据并标为 `dismissed` 去重；
   *   4) 每次跨 `await` 写回均在事务内重查最新行并校验 `user_locked` / `status` / `feedback` 防 TOCTOU。
   */
  async reconcileMeegoImItems(opts: {
    activeWids?: ReadonlySet<string>;
    resolvedByWid?: ReadonlyMap<string, { kind: "closed" | "resolved"; label: string; projectKey?: string }>;
    workitemCache?: Map<string, { ok: true; data: Raw } | { ok: false }>;
    force?: boolean;
    now?: number;
    maxQueries?: number;
  } = {}): Promise<number> {
    const now = opts.now ?? Date.now();
    const maxQueries = opts.maxQueries ?? MEEGO_RECONCILE_MAX_PER_CYCLE;
    const ownerName = (this.app.store.get("ctx.owner_name") ?? "").trim();
    const cache = opts.workitemCache ?? new Map<string, { ok: true; data: Raw } | { ok: false }>();

    const activeMeegoByWid = new Map<string, string>();
    const projectKeyByWid = new Map<string, string>();
    for (const m of this.store.items({ source: "meego", limit: 3000 })) {
      const wid = String(m.meta.work_item_id ?? m.strong_key.split(":")[1] ?? "").trim();
      if (!wid) continue;
      const pk = safeProjectKey(m.meta.project_key);
      if (pk && !projectKeyByWid.has(wid)) projectKeyByWid.set(wid, pk);
      if (m.status === "open" && !m.meta.legacy && !activeMeegoByWid.has(wid)) activeMeegoByWid.set(wid, m.id);
    }

    const candidates = this.store
      .items({ status: ["open", "snoozed"], source: "im", limit: 3000 })
      .filter((it) => !it.user_locked && !it.meta.legacy && it.feedback !== "wrong");

    const pendingBuckets = new Map<string, { projectKey: string; priority: boolean; oldestTouch: number; itemIds: string[] }>();
    let changed = 0;

    for (const it of candidates) {
      const evRows = this.store.evidence("item", it.id, MEEGO_RECONCILE_MAX_EVIDENCE + 1);
      // 证据超上限被截断时可能藏有第二个工作项 ID 或真人消息：fail-closed 跳过
      if (evRows.length > MEEGO_RECONCILE_MAX_EVIDENCE) continue;
      const evObs = evRows.map((e) => ({ quote: e.quote, obs: this.store.obs(e.obs_id) }));
      const ref = extractSingleMeegoRef(it, evObs);
      if (!ref) continue;

      const snapResolved = opts.resolvedByWid?.get(ref.id);
      const projectKey = safeProjectKey(ref.projectKey) || projectKeyByWid.get(ref.id) || safeProjectKey(snapResolved?.projectKey);
      const activeMeegoId = activeMeegoByWid.get(ref.id);
      const isActive = !!opts.activeWids?.has(ref.id) || !!activeMeegoId;

      // 纯机器人通知的 todo 与已存在的 open Meego 事项重复：事务内重查后合并证据并 dismiss 重复项
      if (activeMeegoId && it.kind === "todo" && evObs.length > 0 && evObs.every((x) => isBotObs(x.obs))) {
        const dismissed = this.store.tx(() => {
          const cur = this.store.item(it.id);
          const meegoCur = this.store.item(activeMeegoId);
          if (!cur || cur.user_locked || (cur.status !== "open" && cur.status !== "snoozed") || cur.feedback === "wrong") return false;
          if (!meegoCur || meegoCur.status !== "open") return false;
          for (const e of evRows) this.store.addEvidence("item", activeMeegoId, e.obs_id, e.quote, e.time);
          this.store.setItemStatus(it.id, "dismissed", { reason: `与 Meego 待办 #${ref.id} 重复`, lock: false });
          return true;
        });
        if (dismissed) changed++;
        continue;
      }

      // 已知在本轮 Meego 快照中处于明确终态（非 resolved）：可直接关闭
      if (snapResolved?.kind === "closed" && !isActive) {
        const closed = this.store.tx(() => {
          const cur = this.store.item(it.id);
          if (!cur || cur.user_locked || (cur.status !== "open" && cur.status !== "snoozed") || cur.feedback === "wrong") return false;
          this.store.setItemStatus(it.id, "done", { reason: formatMeegoCloseReason(ref.id, snapResolved), lock: false });
          return true;
        });
        if (closed) changed++;
        continue;
      }

      // 仍在进行中、无有效 projectKey（resolved 无 projectKey 时 fail-closed 不关单）
      if (isActive || !projectKey) continue;

      const isFreshResolved = snapResolved?.kind === "resolved";
      const lastChecked = Number(it.meta.meego_checked_at ?? 0);
      const lastErr = Number(it.meta.meego_err_at ?? 0);
      if (!opts.force && !isFreshResolved) {
        if (lastChecked > 0 && now - lastChecked < MEEGO_RECONCILE_COOLDOWN_MS) continue;
        if (lastErr > 0 && now - lastErr < MEEGO_RECONCILE_ERR_BACKOFF_MS) continue;
      }

      const touch = Math.max(lastChecked, lastErr);
      const bucket = pendingBuckets.get(ref.id);
      if (bucket) {
        bucket.itemIds.push(it.id);
        if (isFreshResolved) bucket.priority = true;
        if (touch < bucket.oldestTouch) bucket.oldestTouch = touch;
      } else {
        pendingBuckets.set(ref.id, { projectKey, priority: isFreshResolved, oldestTouch: touch, itemIds: [it.id] });
      }
    }

    // 优先核验本轮刚变为已修复的项，其次按最久未查排序（避免个别 403/404 饿死老事项）
    const ordered = [...pendingBuckets.entries()].sort(
      (a, b) => Number(b[1].priority) - Number(a[1].priority) || a[1].oldestTouch - b[1].oldestTouch,
    );
    const selected: typeof ordered = [];
    let remoteCount = 0;
    for (const entry of ordered) {
      const [wid, b] = entry;
      if (cache.has(wid) || b.priority) {
        selected.push(entry);
      } else if (remoteCount < maxQueries) {
        selected.push(entry);
        remoteCount++;
      }
    }

    for (const [wid, { projectKey, itemIds }] of selected) {
      let sc: Raw | undefined;
      const cached = cache.get(wid);
      if (cached) {
        sc = cached.ok ? cached.data : undefined;
      } else {
        try {
          const fetched = await this.meego(["workitem", "get", "--project-key", projectKey, "--work-item-id", wid]);
          if (fetched && typeof fetched === "object") {
            cache.set(wid, { ok: true, data: fetched });
            sc = fetched;
          } else {
            cache.set(wid, { ok: false });
            sc = undefined;
          }
        } catch {
          cache.set(wid, { ok: false });
          sc = undefined;
        }
      }
      if (!sc || typeof sc !== "object") {
        // fail-closed：接口失败时不关单，记录退避时间避免每轮重复占满配额
        this.store.tx(() => {
          for (const id of itemIds) {
            const cur = this.store.item(id);
            if (cur && !cur.user_locked && (cur.status === "open" || cur.status === "snoozed")) {
              this.store.setItemField(id, { meta: { meego_err_at: now } });
            }
          }
        });
        continue;
      }
      const attr = sc.work_item_attribute;
      const st = attr?.work_item_status;
      const verdict = classifyMeegoStatus(String(st?.key ?? ""), String(st?.name ?? ""));
      const mayClose =
        verdict?.kind === "closed" ||
        (verdict?.kind === "resolved" && canAutoCloseResolved(attr?.role_members, ownerName));
      this.store.tx(() => {
        for (const id of itemIds) {
          const cur = this.store.item(id);
          if (!cur || cur.user_locked || (cur.status !== "open" && cur.status !== "snoozed") || cur.feedback === "wrong") continue;
          if (verdict && mayClose) {
            this.store.setItemStatus(id, "done", { reason: formatMeegoCloseReason(wid, verdict), lock: false });
            this.store.setItemField(id, { meta: { meego_checked_at: now, meego_status: verdict.label, meego_err_at: 0 } });
            changed++;
          } else {
            this.store.setItemField(id, { meta: { meego_checked_at: now, meego_err_at: 0, ...(st?.name ? { meego_status: String(st.name) } : {}) } });
          }
        }
      });
    }

    return changed;
  }

  // ───────── 飞书任务 → 事项 ─────────

  async pullTasks(): Promise<{ count: number }> {
    // 显式单页翻页（--page-limit 1 避免 CLI 默认 20 页或 --page-all 40 页静默截断），
    // 要求每页明确携带 boolean has_more，完整翻完且结构校验通过才进入事务更新与自动关单（fail-closed）
    const tasks = await this.paginateLark(
      ["task", "+get-my-tasks", "--complete=false", "--page-limit", "1"],
      "items",
      180_000,
      200,
      { requireHasMore: true },
    );
    for (const t of tasks) {
      if (!t || typeof t !== "object" || Array.isArray(t) || typeof t.guid !== "string" || !t.guid.trim()) {
        throw new Error("飞书任务返回结构异常（缺少有效 guid），放弃本次同步与自动关单");
      }
    }
    const now = Date.now();
    const legacyCut = now - this.cfg.context.legacy_days * DAY;
    const seen = new Set<string>();
    const obs: Obs[] = [];
    this.store.tx(() => {
      const active = this.store.upsertProject({ id: "sys_tasks", name: "飞书任务", description: "分配给你的飞书任务" });
      const legacy = this.store.upsertProject({ id: "sys_tasks_legacy", name: "飞书任务（历史）", description: "很久以前创建、长期未处理的飞书任务", status: "legacy", muted: this.cfg.context.proactive.autonomy.mute_legacy });
      for (const t of tasks) {
        const guid = String(t.guid).trim();
        const key = `task:${guid}`;
        seen.add(key);
        const created = parseTime(t.created_at, this.cfg.owner.timezone);
        const due = parseTime(t.due_at, this.cfg.owner.timezone, { endOfDay: true }) || null;
        const isLegacy = created > 0 && created < legacyCut && (!due || due < now - 30 * DAY);
        const oid = `task:${guid}`;
        const title = String(t.summary ?? "(无标题任务)");
        obs.push({ id: oid, source: "task", kind: "task", conv: oid, conv_name: String(t.summary ?? ""), actor_id: "", actor_name: "飞书任务", is_me: false, time: created || now, text: String(t.summary ?? ""), url: String(t.url ?? ""), meta: {} });
        const linked = this.store.findProject(key);
        const { item } = this.store.upsertItem({
          strong_key: key,
          title,
          kind: "todo",
          source: "task",
          project_id: linked?.id ?? (isLegacy ? legacy.id : active.id),
          due,
          priority: due && due < now + 2 * DAY && !isLegacy ? "high" : "medium",
          confidence: 1,
          status: "open",
          meta: { url: t.url, legacy: isLegacy },
        });
        this.store.addEvidence("item", item.id, oid, `飞书任务：${title}`, created || now);
      }
      this.store.addObs(obs);
      this.store.markProcessed(obs.map((o) => o.id));
      for (const it of this.store.items({ status: ["open", "snoozed"], source: "task" })) {
        if (it.strong_key.startsWith("task:") && !seen.has(it.strong_key)) this.store.upsertItem({ ...it, status: "done", close_reason: "飞书任务已完成" });
      }
    });
    return { count: seen.size };
  }

  // ───────── 飞书消息 → 观测 ─────────

  private botAllowed(m: Raw): boolean {
    const name = String(m.sender?.name ?? m.sender_name ?? "").trim();
    const target = name || String(m.content ?? m.text ?? "").slice(0, 300);
    return this.cfg.context.bot_allow.some((p) => {
      try {
        return new RegExp(p, "i").test(target);
      } catch {
        return target.includes(p);
      }
    });
  }

  private denied(chatId: string, chatName: string): boolean {
    return this.cfg.context.groups_deny.some((d) => d && (chatId === d || (chatName && chatName.includes(d))));
  }

  private toObs(m: Raw, kind: string, me: string, hostTz: string): Obs | undefined {
    const sender = m.sender ?? {};
    const senderType = String(sender.sender_type ?? sender.type ?? m.sender_type ?? "");
    const msgType = String(m.msg_type ?? m.message_type ?? "");
    if (["sticker", "system"].includes(msgType)) return undefined;
    const chatType = String(m.chat_type ?? "");
    const senderId = String(sender.id ?? sender.open_id ?? m.sender_id ?? "");
    const isMe = senderId === me;
    const text = textOf(m.content ?? m.text ?? "");
    if (!text) return undefined;
    const baseMeta: Record<string, unknown> = {
      chat_type: chatType,
      message_id: m.message_id ?? m.id,
      thread_id: m.thread_id ?? "",
      parent_id: m.parent_id ?? m.root_id ?? "",
      sender_type: senderType,
      ...(kind === "at_me" ? { at_me: true } : {}),
    };
    const rx = extractMessageReactions(m.reactions);
    return {
      id: `im:${m.message_id ?? m.id}`,
      source: "im",
      kind: senderType === "app" ? "bot" : isMe ? "mine" : chatType === "p2p" ? "p2p" : kind,
      conv: String(m.chat_id ?? ""),
      conv_name: String(m.chat_name ?? "") || (chatType === "p2p" ? `私聊` : "群聊"),
      actor_id: senderId,
      actor_name: String(sender.name ?? m.sender_name ?? ""),
      is_me: isMe,
      time: parseTime(m.create_time ?? m.time, hostTz),
      text: text.slice(0, 2000),
      url: m.chat_id ? `https://applink.feishu.cn/client/chat/open?openChatId=${m.chat_id}` : "",
      meta: rx ? withReactionSnapshot(baseMeta, rx) : baseMeta,
    };
  }

  async pullIm(): Promise<{ count: number; dropped: number }> {
    const me = this.cfg.owner.open_id;
    const now = Date.now();
    const hostTz = localTimeZone();
    const lookback = this.cfg.context.lookback_days * DAY;
    const since = Number(this.kv("cursor.im") ?? 0) || now - lookback;
    const start = isoLocal(since - 5 * 60_000); // 留 5 分钟重叠，靠 ID 去重
    const end = isoLocal(now);
    // 直接相关消息（@我 / 私聊 / 我发出）首拉保留 lark-cli 内置表情富集；普通大群保留 --no-reactions 避免给闲聊刷表情
    const search = (extra: string[]) =>
      this.paginateLark(["im", "+messages-search", "--start", start, "--end", end, "--page-size", "50", ...extra], "messages", 300_000);
    const raws: { m: Raw; kind: string }[] = [];
    const atMe = await search(["--is-at-me"]);
    for (const m of atMe) raws.push({ m, kind: "at_me" });
    for (const m of await search(["--chat-type", "p2p"])) raws.push({ m, kind: "p2p" });
    const mine = await search(["--sender", me]);
    for (const m of mine) raws.push({ m, kind: "mine" });

    // 我发言过的群：记录最后发言时间；smart 模式下结合图谱未关事项/活跃项目动态决定拉取哪些群
    const spoken: Record<string, { name: string; at: number }> = JSON.parse(this.kv("spoken_groups") ?? "{}");
    const extraDirectAt = new Map<string, { name: string; at: number }>();
    for (const m of atMe) {
      if ((m.chat_type === "group" || m.chat_type === "topic_group") && m.chat_id) {
        const at = parseTime(m.create_time, hostTz) || now;
        const cur = extraDirectAt.get(m.chat_id);
        if (!cur || at > cur.at) extraDirectAt.set(m.chat_id, { name: String(m.chat_name ?? cur?.name ?? ""), at });
      }
    }
    for (const m of mine) {
      if (m.chat_type === "group" || m.chat_type === "topic_group") {
        const at = parseTime(m.create_time, hostTz);
        const cur = spoken[m.chat_id];
        if (!cur || at > cur.at) spoken[m.chat_id] = { name: String(m.chat_name ?? cur?.name ?? ""), at };
      }
    }
    for (const [id, v] of Object.entries(spoken)) if (v.at < now - lookback) delete spoken[id];
    let ranked: [string, { name: string; at: number }][];
    if (this.cfg.context.groups === "smart") {
      ranked = this.focus.pullableOpenGroups(spoken, extraDirectAt, { now, pullSince: since }).filter(([id, v]) => !this.denied(id, v.name));
    } else {
      const groups =
        this.cfg.context.groups === "allowlist"
          ? Object.fromEntries(this.cfg.context.groups_allow.map((id) => [id, { name: spoken[id]?.name ?? "", at: now }]))
          : spoken;
      ranked = Object.entries(groups)
        .filter(([id, v]) => !this.denied(id, v.name))
        .sort((a, b) => b[1].at - a[1].at)
        .slice(0, this.cfg.context.max_groups);
    }
    const succeededChats: string[] = [];
    const failedInitialChats: string[] = [];
    for (const [chatId, v] of ranked) {
      const existingCur = Number(this.kv(`cursor.chat.${chatId}`) ?? 0);
      // 下限钳制到 lookback 窗口，避免曾降为 cold 沉睡数月的群重新激活时一次回拉海量陈年历史
      const cur = Math.max(existingCur || since, now - lookback);
      try {
        const msgs = await this.paginateLark(
          ["im", "+chat-messages-list", "--chat-id", chatId, "--start", isoLocal(cur - 60_000), "--end", end, "--order", "asc", "--page-size", "50", "--no-reactions"],
          "messages",
        );
        for (const m of msgs) raws.push({ m: { ...m, chat_name: m.chat_name || v.name, chat_type: m.chat_type || "group" }, kind: "group" });
        succeededChats.push(chatId);
      } catch {
        // 单个群翻页失败不推进该群游标，下轮重试；若该群尚无独立游标，需将其钉在本次 since，
        // 避免全局 cursor.im 推进到 now 后下轮回退到新的 since 永久漏掉 [since, now - 60s)
        if (!existingCur) failedInitialChats.push(chatId);
      }
    }

    let dropped = 0;
    const obs: Obs[] = [];
    const seen = new Set<string>();
    for (const { m, kind } of raws) {
      const id = String(m.message_id ?? m.id ?? "");
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const senderType = String(m.sender?.sender_type ?? m.sender?.type ?? m.sender_type ?? "");
      if (senderType === "app" && !this.botAllowed(m)) {
        dropped++;
        continue;
      }
      if (this.denied(String(m.chat_id ?? ""), String(m.chat_name ?? ""))) {
        dropped++;
        continue;
      }
      const o = this.toObs(m, kind, me, hostTz);
      if (o) obs.push(o);
    }
    // 私聊没有会话名：用对方名字
    const p2pName = new Map<string, string>();
    for (const o of obs) if (o.meta.chat_type === "p2p" && !o.is_me && o.actor_name) p2pName.set(o.conv, o.actor_name);
    for (const o of obs) if (o.meta.chat_type === "p2p") o.conv_name = `私聊：${p2pName.get(o.conv) ?? o.conv_name}`;
    const incomingWithRx = obs
      .map((o) => ({ obs: o, items: Array.isArray(o.meta.reactions) ? (o.meta.reactions as ObsReaction[]) : [] }))
      .filter((x) => x.items.length > 0);
    if (incomingWithRx.length) {
      await this.resolveReactionNames(incomingWithRx, me, now);
      for (const x of incomingWithRx) x.obs.meta.reactions = x.items;
    }
    // 观测落库与所有游标推进同事务提交：落库失败时绝不提前推进任何群游标或全局游标
    let n = 0;
    this.store.tx(() => {
      n = this.store.addObs(obs);
      this.setKv("spoken_groups", JSON.stringify(spoken));
      for (const chatId of failedInitialChats) this.setKv(`cursor.chat.${chatId}`, String(since));
      for (const chatId of succeededChats) this.setKv(`cursor.chat.${chatId}`, String(now));
      this.setKv("cursor.im", String(now));
    });
    // 增量回查未关闭事项证据与近 24h 活跃直接消息的表情回应（best-effort，不阻塞消息拉取与游标推进）
    let rxWoken = 0;
    try {
      const rx = await this.pollImReactions({ now });
      rxWoken = rx.wokenObs;
    } catch (e) {
      log("warn", "IM 表情回应回查失败（已保留本轮消息拉取）", { err: errMsg(e) });
    }
    return { count: n + rxWoken, dropped };
  }

  /**
   * 构造 reaction 回查/落库复核共用的会话排除谓词（fail-closed）：
   * 复用 `FocusManager.evaluateAll()` 覆盖最新真实群名 `groups_deny`、`pw_chat:` 别名与同名静音；
   * 存在按名 `groups_deny` 规则且非 P2P 群名缺失/仅占位时保守拒绝。
   */
  private buildReactionConvExcluder(now: number): ReactionConvExcluder {
    const { byConv } = this.focus.evaluateAll({ now });
    const hasNameDenyRule = this.cfg.context.groups_deny.some((r) => {
      const t = r.trim();
      return !!t && !t.startsWith("oc_") && !t.startsWith("pw_chat:");
    });
    const hasResolvedGroupName = (raw: string, conv: string): boolean => {
      const nm = realConvName(raw);
      return !!nm && nm !== conv && !nm.startsWith("oc_") && !nm.startsWith("pw_chat:");
    };
    return (conv, convName, chatType) => {
      if (this.store.isConvMuted(conv) || this.denied(conv, convName)) return true;
      const ev = byConv.get(conv);
      if (ev?.tier === "muted") return true;
      if (hasNameDenyRule) {
        const isP2p = chatType === "p2p" || ev?.chat_type === "p2p" || (!ev && convName.startsWith("私聊："));
        if (!isP2p && !hasResolvedGroupName(ev?.name ?? "", conv) && !hasResolvedGroupName(convName, conv)) return true;
      }
      return false;
    };
  }

  /**
   * 经 `im.reactions.batch_query` 批量回查本人与他人的事后表情回应（不拉正文、不展开 thread_replies）。
   * 单条 `invalid`/`no_permission` 记 `reactions_skip`；分页缺/重/多余 `page_token` 或中途失败 fail-closed 不覆盖旧快照；
   * 连续批次失败触发熔断；语义变更唤醒按 `maxWakeupConvs` 限流平滑消化存量。
   */
  async pollImReactions(
    opts: ReactionPollCandidateOpts & { now?: number; maxWakeupConvs?: number } = {},
  ): Promise<ReactionPollApplyResult & { checked: number; batches: number }> {
    const now = opts.now ?? Date.now();
    const me = this.cfg.owner.open_id;
    const preExclude = this.buildReactionConvExcluder(now);
    const callerExclude = opts.excludeConv;
    const excludeConv: ReactionConvExcluder = callerExclude
      ? (conv, convName, chatType) => preExclude(conv, convName, chatType) || callerExclude(conv, convName, chatType)
      : preExclude;
    const candidates = this.store.reactionPollCandidates(now, { ...opts, excludeConv });
    if (!candidates.length) {
      return { checked: 0, batches: 0, wokenObs: 0, wokenConvs: 0, updated: 0, skipped: 0, deferred: 0, deferredConvs: 0 };
    }

    const byMid = new Map<string, Obs>();
    for (const o of candidates) {
      if (!o.id.startsWith("im:om_") || o.id.length <= 6) continue;
      byMid.set(o.id.slice(3), o);
    }
    if (!byMid.size) {
      return { checked: 0, batches: 0, wokenObs: 0, wokenConvs: 0, updated: 0, skipped: 0, deferred: 0, deferredConvs: 0 };
    }

    const rawItemsByMid = new Map<string, unknown[]>();
    const countsByMid = new Map<string, Record<string, number> | undefined>();
    const seenTokensByMid = new Map<string, Set<string>>();
    const seenSuccess = new Set<string>();
    const skipMids = new Set<string>();
    const abortedMids = new Set<string>();
    const truncatedMids = new Set<string>();
    let batches = 0;
    let consecutiveErrors = 0;
    let tripped = false;

    let queries: { message_id: string; page_token?: string }[] = [...byMid.keys()].map((message_id) => ({ message_id }));
    for (let page = 1; page <= REACTION_MAX_PAGES && queries.length > 0 && !tripped; page++) {
      const nextQueries: { message_id: string; page_token?: string }[] = [];
      for (let i = 0; i < queries.length; i += REACTION_BATCH_SIZE) {
        const chunk = queries.slice(i, i + REACTION_BATCH_SIZE);
        const chunkMids = new Set(chunk.map((q) => q.message_id));
        batches++;
        let raw: any;
        try {
          raw = await this.lark(
            [
              "im",
              "reactions",
              "batch_query",
              "--params",
              JSON.stringify({ user_id_type: "open_id" }),
              "--data",
              JSON.stringify({ queries: chunk, page_size_per_message: REACTION_PAGE_SIZE }),
            ],
            60_000,
          );
        } catch (e) {
          consecutiveErrors++;
          log("warn", "im.reactions.batch_query 批次失败，跳过本批", { page, size: chunk.length, consecutiveErrors, err: errMsg(e) });
          if (page > 1) for (const q of chunk) abortedMids.add(q.message_id);
          if (consecutiveErrors >= REACTION_MAX_CONSECUTIVE_ERRORS) {
            tripped = true;
            for (const q of nextQueries) abortedMids.add(q.message_id);
            if (page > 1) for (const q of queries.slice(i + REACTION_BATCH_SIZE)) abortedMids.add(q.message_id);
            break;
          }
          continue;
        }
        const data = raw?.data && typeof raw.data === "object" ? raw.data : raw;
        const hasDetails = Array.isArray(data?.success_msg_reaction_details);
        const hasFails = Array.isArray(data?.fail_msg_reaction_details);
        if (!hasDetails && !hasFails) {
          consecutiveErrors++;
          if (page > 1) for (const q of chunk) abortedMids.add(q.message_id);
          if (consecutiveErrors >= REACTION_MAX_CONSECUTIVE_ERRORS) {
            tripped = true;
            for (const q of nextQueries) abortedMids.add(q.message_id);
            if (page > 1) for (const q of queries.slice(i + REACTION_BATCH_SIZE)) abortedMids.add(q.message_id);
            break;
          }
          continue;
        }
        consecutiveErrors = 0;
        if (page === 1 && Array.isArray(data?.success_msg_reaction_counts)) {
          for (const c of data.success_msg_reaction_counts) {
            const mid = typeof c?.message_id === "string" ? c.message_id : "";
            if (mid && chunkMids.has(mid)) countsByMid.set(mid, normalizeReactionCounts(c.reaction_count));
          }
        }
        for (const f of hasFails ? data.fail_msg_reaction_details : []) {
          const mid = typeof f?.message_id === "string" ? f.message_id : "";
          if (!mid || !chunkMids.has(mid)) continue;
          const reason = typeof f?.fail_reason === "string" ? f.fail_reason : "";
          if (reason === "invalid" || reason === "no_permission") skipMids.add(mid);
          else abortedMids.add(mid);
        }
        const seenInChunk = new Set<string>();
        for (const d of hasDetails ? data.success_msg_reaction_details : []) {
          const mid = typeof d?.message_id === "string" ? d.message_id : "";
          if (!mid || !chunkMids.has(mid) || skipMids.has(mid) || abortedMids.has(mid)) continue;
          if (seenInChunk.has(mid) || !Array.isArray(d?.message_reaction_items)) {
            abortedMids.add(mid);
            continue;
          }
          seenInChunk.add(mid);
          if (page === 1) seenSuccess.add(mid);
          const list = rawItemsByMid.get(mid) ?? [];
          list.push(...d.message_reaction_items);
          rawItemsByMid.set(mid, list);
          const token = typeof d.page_token === "string" ? d.page_token.trim() : "";
          if (d.has_more === true) {
            if (page === REACTION_MAX_PAGES) {
              truncatedMids.add(mid);
            } else if (!token) {
              // 尚未到达分页上限却缺少 page_token：fail-closed，避免用残缺前页覆盖完整快照
              abortedMids.add(mid);
            } else {
              let seenToks = seenTokensByMid.get(mid);
              if (!seenToks) {
                seenToks = new Set();
                seenTokensByMid.set(mid, seenToks);
              }
              if (seenToks.has(token)) {
                abortedMids.add(mid);
              } else {
                seenToks.add(token);
                nextQueries.push({ message_id: mid, page_token: token });
              }
            }
          } else if (token) {
            // has_more !== true 却携带非空 page_token：响应矛盾，fail-closed
            abortedMids.add(mid);
          }
        }
        if (page > 1) {
          for (const q of chunk) {
            if (!seenInChunk.has(q.message_id) && !skipMids.has(q.message_id)) abortedMids.add(q.message_id);
          }
        }
      }
      queries = nextQueries.filter((q) => !skipMids.has(q.message_id) && !abortedMids.has(q.message_id));
    }

    const updates: ReactionPollUpdate[] = [];
    const needNames: { obs: Obs; items: ObsReaction[]; update: ReactionPollUpdate }[] = [];
    let checked = 0;
    for (const [mid, o] of byMid) {
      if (skipMids.has(mid)) {
        updates.push({ obsId: o.id, checkedAt: now, skip: true });
        continue;
      }
      if (!seenSuccess.has(mid) || abortedMids.has(mid)) continue;
      checked++;
      const prev = snapshotFromMeta(o.meta);
      const items = mergeReactionNames(normalizeReactionItems(rawItemsByMid.get(mid) ?? []), prev.items);
      const counts = countsByMid.get(mid);
      const snap: ReactionSnapshot = {
        items,
        ...(counts ? { counts } : {}),
        ...(truncatedMids.has(mid) ? { truncated: true } : {}),
      };
      const u: ReactionPollUpdate = { obsId: o.id, checkedAt: now, snapshot: snap };
      updates.push(u);
      if (items.some((r) => r.op_id !== me && !r.op_name)) needNames.push({ obs: o, items, update: u });
    }

    if (needNames.length) {
      await this.resolveReactionNames(needNames, me, now);
      for (const entry of needNames) {
        if (entry.update.snapshot) entry.update.snapshot.items = entry.items;
      }
    }

    // 跨 await 写库前重新构建静音/排除检查，避免期间被用户静音的会话重新置为 pending
    const postExclude = this.buildReactionConvExcluder(Date.now());
    const isConvExcluded: ReactionConvExcluder = callerExclude
      ? (conv, convName, chatType) => postExclude(conv, convName, chatType) || callerExclude(conv, convName, chatType)
      : postExclude;
    const res = this.store.applyReactionPollUpdates(updates, {
      maxWakeupConvs: opts.maxWakeupConvs ?? REACTION_MAX_WAKEUP_CONVS,
      isConvExcluded,
    });
    return { checked, batches, ...res };
  }

  /** 按「本人 → 本地 ctx_person/ctx_obs → 当前消息发信人/P2P 对端名 → kv 缓存 → contact +search-user」补齐 reaction 操作者姓名。 */
  private async resolveReactionNames(targets: { obs: Obs; items: ObsReaction[] }[], me: string, now: number): Promise<void> {
    const missing = new Set<string>();
    for (const t of targets) {
      for (const r of t.items) {
        if (r.op_id && r.op_id !== me && !isRealReactionName(r.op_name, r.op_id)) missing.add(r.op_id);
      }
    }
    if (!missing.size) return;

    const resolved = this.store.knownActorNames([...missing]);
    for (const t of targets) {
      const isP2p = t.obs.meta.chat_type === "p2p";
      const convPeer = isP2p ? realConvName(t.obs.conv_name) : "";
      for (const r of t.items) {
        if (r.op_id === me || resolved.has(r.op_id)) continue;
        if (!t.obs.is_me && t.obs.actor_id === r.op_id && isRealReactionName(t.obs.actor_name, r.op_id)) {
          resolved.set(r.op_id, t.obs.actor_name.trim());
        } else if (
          isP2p &&
          (t.obs.is_me || !t.obs.actor_id || t.obs.actor_id === r.op_id) &&
          convPeer &&
          !convPeer.startsWith("私聊") &&
          isRealReactionName(convPeer, r.op_id)
        ) {
          resolved.set(r.op_id, convPeer);
        }
      }
    }

    type CachedName = { n: string; t: number };
    let cache: Record<string, CachedName> = {};
    try {
      const parsed = JSON.parse(this.kv("reaction_user_names") ?? "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) cache = parsed as Record<string, CachedName>;
    } catch {
      cache = {};
    }

    const toFetch: string[] = [];
    for (const id of missing) {
      if (resolved.has(id)) continue;
      const hit = Object.hasOwn(cache, id) ? cache[id] : undefined;
      if (hit && typeof hit.n === "string" && typeof hit.t === "number") {
        const validPos = isRealReactionName(hit.n, id);
        if (validPos) {
          if (now - hit.t < REACTION_USER_POS_TTL_MS) {
            resolved.set(id, hit.n.trim());
            continue;
          }
        } else if (hit.n === "" && now - hit.t < REACTION_USER_NEG_TTL_MS) {
          continue;
        }
      }
      if (id.startsWith("ou_") && toFetch.length < REACTION_USER_LOOKUP_MAX) toFetch.push(id);
    }

    if (toFetch.length) {
      try {
        const raw = await this.lark(["contact", "+search-user", "--user-ids", toFetch.join(",")], 30_000);
        const data = raw?.data && typeof raw.data === "object" ? raw.data : raw;
        if (Array.isArray(data?.users)) {
          const found = new Set<string>();
          for (const u of data.users) {
            const oid = typeof u?.open_id === "string" ? u.open_id.trim() : "";
            const nm = [u?.localized_name, u?.name, u?.display_name]
              .map((v) => (typeof v === "string" ? v.trim() : ""))
              .find((v) => isRealReactionName(v, oid));
            if (!oid || !nm) continue;
            found.add(oid);
            resolved.set(oid, nm);
            cache[oid] = { n: nm, t: now };
          }
          // 仅在结果未截断（has_more !== true）时写 24h 负缓存，避免分页遗漏误杀合法用户
          if (data.has_more !== true) {
            for (const oid of toFetch) {
              if (!found.has(oid)) cache[oid] = { n: "", t: now };
            }
          }
          const entries = Object.entries(cache);
          if (entries.length > REACTION_USER_CACHE_MAX) {
            entries.sort((a, b) => (b[1]?.t ?? 0) - (a[1]?.t ?? 0));
            cache = Object.fromEntries(entries.slice(0, REACTION_USER_CACHE_MAX));
          }
          this.setKv("reaction_user_names", JSON.stringify(cache));
        }
      } catch (e) {
        log("warn", "reaction 操作者姓名懒查失败（保留 open_id）", { count: toFetch.length, err: errMsg(e) });
      }
    }

    for (const t of targets) {
      t.items = t.items.map((r) => {
        if (r.op_id === me || isRealReactionName(r.op_name, r.op_id)) return r;
        const nm = resolved.get(r.op_id);
        return nm ? { ...r, op_name: nm } : r;
      });
    }
  }

  // ───────── 妙记 → 观测 ─────────

  async pullMinutes(): Promise<{ count: number }> {
    const now = Date.now();
    const since = Number(this.kv("cursor.minutes") ?? 0) || now - this.cfg.context.lookback_days * DAY;
    const list = await this.paginateLark(
      ["minutes", "+search", "--participant-ids", "me", "--start", isoLocal(since), "--end", isoLocal(now), "--page-size", "30"],
      "items",
    );
    const tokens = list.map((x) => String(x.token ?? x.minute_token ?? "")).filter(Boolean);
    const obs: Obs[] = [];
    for (let i = 0; i < tokens.length; i += 10) {
      const d = await this.lark(["minutes", "+detail", "--minute-tokens", tokens.slice(i, i + 10).join(","), "--summary", "--todo"]);
      const details = arr(d, "minutes").length ? arr(d, "minutes") : [d];
      for (const m of details) {
        const tk = String(m.minute_token ?? "");
        if (!tk) continue;
        const a = m.artifacts ?? {};
        const meta = list.find((x) => (x.token ?? x.minute_token) === tk)?.meta_data ?? {};
        const todos = (Array.isArray(a.todos) ? a.todos : []).map((t: Raw) => `- ${textOf(t.content ?? t)}${t.is_done ? "（已完成）" : ""}`).join("\n");
        const startMatch = String(meta.description ?? "").match(/开始时间:\s*([\d.]+\s+[\d:]+)/);
        const time = startMatch ? parseTime(startMatch[1].replace(/\./g, "-"), this.cfg.owner.timezone) : now;
        obs.push({
          id: `minutes:${tk}`,
          source: "minutes",
          kind: "minutes",
          conv: `minutes:${tk}`,
          conv_name: `会议：${m.title ?? tk}`,
          actor_id: "",
          actor_name: "智能纪要",
          is_me: false,
          time,
          text: `会议「${m.title ?? ""}」\n摘要：${textOf(a.summary ?? "").slice(0, 3000)}\n待办：\n${todos || "（无）"}`,
          url: String(meta.app_link ?? `${this.cfg.lark_web}/minutes/${tk}`),
          meta: {},
        });
      }
    }
    let n = 0;
    this.store.tx(() => {
      n = this.store.addObs(obs);
      this.setKv("cursor.minutes", String(now));
    });
    return { count: n };
  }

  // ───────── 实时事件直写观测：文档评论 @我 & 会议妙记（不再经 signals 表中转） ─────────

  async ingestCommentEvent(ev: Record<string, unknown>): Promise<boolean> {
    if (!this.cfg.context.sources.docs) return false;
    if (!ev.is_mentioned || ev.from_open_id === this.cfg.owner.open_id) return false;
    const commentId = String(ev.comment_id ?? "").trim();
    const fileToken = String(ev.file_token ?? "").trim();
    const fileType = String(ev.file_type ?? "").trim();
    if (!commentId || !fileToken || !fileType) return false;
    const id = `doc:comment:${commentId}:${ev.reply_id ?? ""}`;
    if (this.store.obs(id)) return false;
    const data = await this.lark(["drive", "+batch-query-comments", "--token", fileToken, "--type", fileType, "--comment-ids", commentId], 60_000);
    const link = `${this.cfg.lark_web}/${fileType}/${fileToken}`;
    const text = `文档 ${fileType}/${fileToken} 的评论：${textOf(data).slice(0, 2000)}`;
    const now = Date.now();
    const added = this.store.addObs([
      {
        id,
        source: "doc",
        kind: "doc_comment",
        conv: `doc:${link}`,
        conv_name: `文档评论：${fileType}/${fileToken}`,
        actor_id: String(ev.from_open_id ?? ""),
        actor_name: "文档评论@我",
        is_me: false,
        time: now,
        text,
        url: link,
        meta: { file_token: fileToken, file_type: fileType, comment_id: commentId },
      },
    ]);
    if (added > 0) this.setKv("source.docs", JSON.stringify({ at: now, source: "docs", count: added, error: "" }));
    return added > 0;
  }

  async ingestMinutesEvent(ev: Record<string, unknown>): Promise<boolean> {
    if (!this.cfg.context.sources.minutes) return false;
    const token = String(ev.minute_token ?? "").trim();
    if (!token) return false;
    const id = `minutes:${token}`;
    if (this.store.obs(id)) return false;
    const d = await this.lark(["minutes", "+detail", "--minute-tokens", token, "--summary", "--todo"], 60_000);
    const details = arr(d, "minutes").length ? arr(d, "minutes") : [d];
    const m = (details.find((x) => String(x?.minute_token ?? "") === token) ?? details[0] ?? {}) as Raw;
    const a = m.artifacts ?? {};
    const todos = (Array.isArray(a.todos) ? a.todos : []).map((t: Raw) => `- ${textOf(t.content ?? t)}${t.is_done ? "（已完成）" : ""}`).join("\n");
    const title = String(m.title ?? ev.title ?? token);
    const now = Date.now();
    const added = this.store.addObs([
      {
        id,
        source: "minutes",
        kind: "minutes",
        conv: id,
        conv_name: `会议：${title}`,
        actor_id: "",
        actor_name: "智能纪要",
        is_me: false,
        time: now,
        text: `会议「${title}」\n摘要：${textOf(a.summary ?? "").slice(0, 3000)}\n待办：\n${todos || "（无）"}`,
        url: `${this.cfg.lark_web}/minutes/${token}`,
        meta: {},
      },
    ]);
    return added > 0;
  }

  // ───────── 日历：今天和接下来两天的会议（只用于展示） ─────────

  async pullCalendar(): Promise<{ count: number }> {
    const now = Date.now();
    const startOfDay = parseTime(new Intl.DateTimeFormat("en-CA", { timeZone: this.cfg.owner.timezone }).format(new Date(now)), this.cfg.owner.timezone);
    const data = await this.lark(["calendar", "+agenda", "--start", isoLocal(startOfDay), "--end", isoLocal(startOfDay + 3 * DAY)]);
    const events = arr(data, "items").length ? arr(data, "items") : arr(data, "events");
    const t = (x: Raw) => parseTime(x?.datetime ?? x?.timestamp ?? x?.date ?? x, this.cfg.owner.timezone);
    const meetings = events
      .filter((e) => e.self_rsvp_status !== "decline")
      .map((e) => ({ start: t(e.start_time), end: t(e.end_time), summary: String(e.summary ?? "(无标题)"), url: String(e.app_link ?? "") }))
      .filter((m) => m.start > 0)
      .sort((a, b) => a.start - b.start);
    this.setKv("calendar", JSON.stringify(meetings));
    return { count: meetings.length };
  }
}

function isValidProjectKey(v: string): boolean {
  return VALID_PROJECT_KEY_RE.test(v);
}

function safeProjectKey(raw: unknown): string {
  const s = String(raw ?? "").trim();
  return isValidProjectKey(s) ? s : "";
}

function parseSubTask(raw: unknown): { id: string; name: string } | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as { id?: unknown; name?: unknown };
  const id = String(o.id ?? "").trim();
  const name = String(o.name ?? "").trim();
  return id || name ? { id, name } : undefined;
}

function baseMeegoStateKey(raw: unknown): string {
  const m = String(raw ?? "").trim().match(/^(?:node_)?(state_\d+)(?:_\d+)?$/i);
  return m ? m[1].toLowerCase() : "";
}

export function classifyMeegoStatus(key: string, name: string): { kind: "closed" | "resolved"; label: string } | undefined {
  const k = key.trim().toUpperCase();
  const n = name.trim();
  if (CLOSED_MEEGO_KEYS.has(k) || CLOSED_MEEGO_NAMES.has(n)) return { kind: "closed", label: n || k };
  if (RESOLVED_MEEGO_KEYS.has(k) || RESOLVED_MEEGO_NAMES.has(n)) return { kind: "resolved", label: n || k };
  return undefined;
}

function formatMeegoCloseReason(wid: string, v: { kind: "closed" | "resolved"; label: string }): string {
  return v.kind === "resolved"
    ? `Meego #${wid} 状态已流转为「${v.label}」（待验证）`
    : `Meego #${wid} 状态已流转为「${v.label}」`;
}

function isBotObs(o: Obs | undefined): boolean {
  if (!o) return false;
  return o.kind === "bot" || String(o.meta.sender_type ?? "") === "app";
}

/** 校验 `已修复`（resolved）状态是否允许自动关单（fail-closed：缺主人名、缺 role_members 或主人仅为 QA 时一律拒绝） */
function canAutoCloseResolved(roleMembers: unknown, ownerName: string): boolean {
  if (!ownerName.trim() || !Array.isArray(roleMembers) || roleMembers.length === 0) return false;
  let inQa = false;
  let inDev = false;
  for (const r of roleMembers) {
    if (!r || typeof r !== "object") continue;
    const rec = r as { key?: string; name?: string; members?: { name?: string }[] };
    const names = Array.isArray(rec.members) ? rec.members.map((m) => String(m?.name ?? "").trim()) : [];
    if (!names.includes(ownerName)) continue;
    const k = String(rec.key ?? "").toLowerCase();
    const n = String(rec.name ?? "").toLowerCase();
    if (k === "qa" || n === "qa" || n.includes("测试")) inQa = true;
    if (k === "operator" || k === "issue_operator" || k === "rd" || n.includes("经办") || n.includes("开发") || n.includes("研发") || n.includes("后端") || n.includes("前端")) {
      inDev = true;
    }
  }
  return !(inQa && !inDev);
}

/** 从文本中提取 Meego 工作项引用；凡文本已命中至少一个显式引用时，一并收集同文本内的并列 `#ID` / 分隔符 ID 防多 ID 漏检 */
export function extractMeegoRefsFromText(text: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!text) return out;
  for (const m of text.matchAll(MEEGO_URL_RE)) {
    const pk = m[1];
    const id = m[2];
    if (id && isValidProjectKey(pk)) out.set(id, pk);
  }
  for (const m of text.matchAll(MEEGO_EXPLICIT_ID_RE)) {
    const id = m[1];
    if (id && !out.has(id)) out.set(id, "");
  }
  if (out.size > 0) {
    for (const m of text.matchAll(MEEGO_BARE_HASH_ID_RE)) {
      const id = m[1];
      if (id && !out.has(id)) out.set(id, "");
    }
    for (const m of text.matchAll(MEEGO_COORD_ID_RE)) {
      const id = m[1];
      if (id && !out.has(id)) out.set(id, "");
    }
  }
  return out;
}

/** 仅当事项标题、meta 与全部证据合并后唯一指向单个 Meego 工作项时返回 `{ id, projectKey }`，多 ID 一律返回 undefined（fail-closed） */
export function extractSingleMeegoRef(
  item: { title: string; meta: Record<string, unknown> },
  evidences: { quote: string; obs?: Obs }[],
): { id: string; projectKey: string } | undefined {
  const allRefs = new Map<string, string>();
  const put = (id: string, pk: string) => {
    const cleanPk = safeProjectKey(pk);
    if (!allRefs.has(id) || (cleanPk && !allRefs.get(id))) allRefs.set(id, cleanPk);
  };
  const absorb = (txt: string) => {
    for (const [id, pk] of extractMeegoRefsFromText(txt)) put(id, pk);
  };
  const metaWid = String(item.meta.work_item_id ?? "").trim();
  if (/^\d{6,12}$/.test(metaWid)) put(metaWid, String(item.meta.project_key ?? ""));
  absorb(item.title);
  absorb(String(item.meta.url ?? ""));
  for (const ev of evidences) {
    if (ev.obs) {
      absorb(ev.obs.url);
      // 优先使用完整观测正文，避免截断的 quote 把同一 URL 的工作项 ID 切出短前缀造成假多 ID
      absorb(ev.obs.text || ev.quote);
    } else {
      absorb(ev.quote);
    }
  }
  if (allRefs.size !== 1) return undefined;
  const [[id, projectKey]] = [...allRefs.entries()];
  return { id, projectKey };
}

/** 一个 Meego 工作项是否被某项目引用（理解层把具体项目和工作项挂上后，事项从空间项目移到具体项目） */
export function relinkMeegoItems(store: ContextStore): number {
  let moved = 0;
  for (const it of store.items({ status: ["open", "snoozed"], source: "meego" })) {
    const id = String(it.meta.work_item_id ?? "");
    if (!id) continue;
    const p = store.findProject(`meego:${id}`);
    if (p && p.id !== it.project_id) {
      store.setItemField(it.id, { project_id: p.id });
      moved++;
    }
  }
  return moved;
}

export { hashId, norm };
