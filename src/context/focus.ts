import type { App } from "../app.ts";
import type { CtxConvFocusView, CtxConvOverride, CtxConvTier } from "../api/types.ts";
import { realConvName, type ContextStore, type ProjectRow } from "./store.ts";

/**
 * 图谱驱动的会话动态关注（Smart Group Focus）：
 *   基于工作图谱里的证据边（ctx_evidence / ctx_conflict）、未关闭事项、活跃项目与近 14 天参与度，
 *   把每个 IM 会话自动分为四层：
 *     - focus（重点关注）：真人私聊、白名单群、挂有未关事项/未解冲突的专项群、近 spoken_watch_hours 内发言/@我的群；
 *     - digest（低频汇总）：大群（消息多且个人参与率低但仍关联项目/事项）、无未关事项但关联活跃项目的群、有效机器人通知；
 *     - cold（仅 @我）：无未关事项且无近期参与的群、高频零产出机器人——不拉全量群聊，不主动调模型，仅出现 @我 / 我发言时触发；
 *     - muted（已静音）：命中 groups_deny 或 ctx_mute_conv，永不读取、永不触发（fail-closed）。
 *
 * 所有判定均为确定性规则且附带可解释的 why[]；用户可在控制台或命令层手动覆盖任意会话（focus / digest / cold / muted / auto）。
 */

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const STATS_WINDOW_MS = 14 * DAY;

/** 大群/高噪音群判定阈值：近 14 天消息达到该数量且个人直接参与（我发言 + @我）占比低于阈值 */
export const NOISY_GROUP_MIN_OBS = 50;
export const NOISY_GROUP_MAX_DIRECT_RATIO = 0.08;
/** 大群无未关事项时，近 14 天在活跃项目下至少产出这么多条知识/动态才保留在 digest，否则降为 cold */
export const NOISY_GROUP_MIN_PROJECT_SIGNALS = 5;
/** 纯机器人会话近 14 天达到该消息量且历史上从未产出有效事项时，自动降为 cold */
export const ZERO_YIELD_BOT_MIN_OBS = 10;

export interface ConvEval extends CtxConvFocusView {
  /** 是否命中配置文件中的 groups_deny（不可通过会话覆盖解除） */
  is_denied: boolean;
  /** 最近一次被 @我 的时间戳（ms） */
  last_at_me: number;
  /** 是否为高噪音大群（用于停机补采保护判断） */
  is_noisy_big: boolean;
}

export interface PendingPlan {
  /** 本轮应立即进入理解队列的会话（已按优先级排序：非 IM / 直接信号 → focus → 到期 digest） */
  ready: { conv: string; conv_name: string; priority: number }[];
  /** 本轮处于攒批等待期的 digest 会话（按等价会话去重） */
  deferred: { conv: string; conv_name: string; pending: number; next_digest_at: number }[];
  /** 本轮跳过并标为背景的冷群 / 已静音 / 禁汇总会话数 */
  skippedBackground: number;
}

interface ObsStatsRow {
  conv: string;
  obs_14d: number;
  my_msgs_14d: number;
  at_me_14d: number;
  other_human_total: number;
  bot_total: number;
  p2p_msgs: number;
  group_msgs: number;
  last_msg: number;
  last_me: number;
  last_at_me: number;
  pending_obs: number;
  pending_direct: number;
  oldest_pending_time: number;
}

interface EvaluateOpts {
  now?: number;
  /** pullIm 期间尚未落库的 spoken_groups 快照 */
  extraSpoken?: Record<string, { name: string; at: number }>;
  /** pullIm 本轮刚搜到的 @我 / 我发言 群时间戳（用于新群冷启动立即生效） */
  extraDirectAt?: Map<string, { name: string; at: number }>;
}

const TIER_ORDER: Record<CtxConvTier, number> = { focus: 0, digest: 1, cold: 2, muted: 3 };
const MODE_LABEL: Record<CtxConvTier, string> = { focus: "重点关注", digest: "低频汇总", cold: "仅 @我", muted: "已静音" };

export class FocusManager {
  app: App;
  store: ContextStore;
  private evalCache: { stamp: string; result: { byConv: Map<string, ConvEval>; list: CtxConvFocusView[]; openNames: Map<string, string> } } | undefined;

  constructor(app: App, store: ContextStore) {
    this.app = app;
    this.store = store;
  }

  private get cfg() {
    return this.app.cfg;
  }

  /** 构建 oc_ ↔ pw_chat:<native> 双向等价映射 */
  private buildAliasGraph(): { related: (conv: string) => string[]; canonical: (conv: string) => string } {
    const pwToOpen = new Map<string, string>();
    const openToPws = new Map<string, string[]>();
    for (const a of this.store.allPwChatAliases()) {
      const pw = a.native_id.startsWith("pw_chat:") ? a.native_id : `pw_chat:${a.native_id}`;
      const open = a.open_id;
      if (!open) continue;
      pwToOpen.set(pw, open);
      const list = openToPws.get(open) ?? [];
      if (!list.includes(pw)) list.push(pw);
      openToPws.set(open, list);
    }
    const related = (conv: string): string[] => {
      const open = pwToOpen.get(conv) ?? (conv.startsWith("oc_") ? conv : "");
      const out = new Set<string>([conv]);
      if (open) {
        out.add(open);
        for (const pw of openToPws.get(open) ?? []) out.add(pw);
      }
      return [...out];
    };
    const canonical = (conv: string): string => pwToOpen.get(conv) ?? conv;
    return { related, canonical };
  }

  /** 返回同一会话的所有已知 ID（用于命令层在跨通道别名上同步覆盖/静音状态） */
  aliasesOf(conv: string): string[] {
    return this.buildAliasGraph().related(conv);
  }

  private loadSpokenMap(): Record<string, { name: string; at: number }> {
    try {
      return JSON.parse(this.app.store.get("ctx.spoken_groups") ?? "{}") as Record<string, { name: string; at: number }>;
    } catch {
      return {};
    }
  }

  private loadPwSpokenSet(): Set<string> {
    try {
      const arr = JSON.parse(this.app.store.get("ctx.personal_web.spoken_groups") ?? "[]");
      return new Set(Array.isArray(arr) ? arr.map((x) => String(x)) : []);
    } catch {
      return new Set();
    }
  }

  private ruleMatches(rule: string, ids: Set<string>, chatName: string, openNames: Map<string, string>): boolean {
    const r = rule.trim();
    if (!r) return false;
    if (ids.has(r)) return true;
    for (const id of ids) {
      if (id.startsWith("pw_chat:") && id.slice("pw_chat:".length) === r) return true;
    }
    const realChat = realConvName(chatName);
    if (!chatName) return false;
    if (realChat && chatName.includes(r)) return true;
    const normR = realConvName(r);
    if (normR && realChat && realChat === normR) return true;
    return r.startsWith("oc_") && !!realChat && realConvName(openNames.get(r) ?? "") === realChat;
  }

  private cacheStamp(now: number): string {
    const c = this.cfg.context;
    const cfgSig = JSON.stringify([c.groups, c.focus, c.lookback_days, c.groups_allow, c.groups_deny]);
    return `${this.store.dbChangeStamp()}|${Math.floor(now / 10_000)}|${cfgSig}`;
  }

  /**
   * 一次性评估所有已知 IM 会话（按等价别名归并统计，返回每个 conv ID 的评估结果以及去重后的视图列表）。
   * 无额外入参时使用基于 SQLite 写计数与数据版本戳的零陈旧短缓存，避免高频网关消息触发全表扫描。
   */
  evaluateAll(opts: EvaluateOpts = {}): { byConv: Map<string, ConvEval>; list: CtxConvFocusView[]; openNames: Map<string, string> } {
    const useCache = opts.now === undefined && opts.extraSpoken === undefined && opts.extraDirectAt === undefined;
    const now = opts.now ?? Date.now();
    if (useCache) {
      const stamp = this.cacheStamp(now);
      if (this.evalCache && this.evalCache.stamp === stamp) return this.evalCache.result;
    }

    const since14d = now - STATS_WINDOW_MS;
    const { related, canonical } = this.buildAliasGraph();

    // 1. 项目可见性缓存（与 store.hidden 语义一致）
    const projMap = new Map<string, ProjectRow>();
    for (const p of this.store.projects({ includeLegacy: true })) projMap.set(p.id, p);
    const isHiddenProj = (pid: string): boolean => {
      if (!pid) return false;
      const p = projMap.get(pid);
      if (!p) return false;
      if (p.muted || p.status !== "active") return true;
      const parent = p.parent_id ? projMap.get(p.parent_id) : undefined;
      return !!parent && (parent.muted || parent.status !== "active");
    };

    // 2. 一次性聚合 IM 观测统计（不按字典序 MAX(conv_name)，避免“群聊”/“私聊：本人”占位名压过真实群名）
    const obsRows = this.store.db
      .prepare(
        `SELECT
           conv,
           SUM(CASE WHEN time >= ? THEN 1 ELSE 0 END) AS obs_14d,
           SUM(CASE WHEN time >= ? AND is_me = 1 THEN 1 ELSE 0 END) AS my_msgs_14d,
           SUM(CASE WHEN time >= ? AND (kind = 'at_me' OR COALESCE(json_extract(meta, '$.at_me'), 0) != 0) THEN 1 ELSE 0 END) AS at_me_14d,
           SUM(CASE WHEN is_me = 0 AND kind != 'bot' AND COALESCE(json_extract(meta, '$.sender_type'), '') != 'app' THEN 1 ELSE 0 END) AS other_human_total,
           SUM(CASE WHEN kind = 'bot' OR COALESCE(json_extract(meta, '$.sender_type'), '') = 'app' THEN 1 ELSE 0 END) AS bot_total,
           SUM(CASE WHEN COALESCE(json_extract(meta, '$.chat_type'), '') = 'p2p' THEN 1 ELSE 0 END) AS p2p_msgs,
           SUM(CASE WHEN COALESCE(json_extract(meta, '$.chat_type'), '') IN ('group', 'topic_group') THEN 1 ELSE 0 END) AS group_msgs,
           MAX(time) AS last_msg,
           MAX(CASE WHEN is_me = 1 THEN time ELSE 0 END) AS last_me,
           MAX(CASE WHEN kind = 'at_me' OR COALESCE(json_extract(meta, '$.at_me'), 0) != 0 THEN time ELSE 0 END) AS last_at_me,
           SUM(CASE WHEN processed = 0 THEN 1 ELSE 0 END) AS pending_obs,
           SUM(CASE WHEN processed = 0 AND (is_me = 1 OR kind = 'at_me' OR COALESCE(json_extract(meta, '$.at_me'), 0) != 0) THEN 1 ELSE 0 END) AS pending_direct,
           MIN(CASE WHEN processed = 0 THEN time ELSE NULL END) AS oldest_pending_time
         FROM ctx_obs
         WHERE source = 'im' AND conv != ''
         GROUP BY conv`,
      )
      .all(since14d, since14d, since14d) as unknown as ObsStatsRow[];

    // 按时间倒序解析每个会话的最新真实名称（优先非占位名，全为占位名时才回退最新占位名）
    const obsNameRows = this.store.db
      .prepare(
        `SELECT conv, conv_name, MAX(time) AS t
         FROM ctx_obs
         WHERE source = 'im' AND conv != '' AND conv_name != ''
         GROUP BY conv, conv_name
         ORDER BY t DESC`,
      )
      .all() as { conv: string; conv_name: string; t: number }[];
    const bestObsName = new Map<string, { name: string; real: boolean; t: number }>();
    for (const r of obsNameRows) {
      const real = !!realConvName(r.conv_name);
      const cur = bestObsName.get(r.conv);
      if (!cur || (real && !cur.real) || (real === cur.real && r.t > cur.t)) {
        bestObsName.set(r.conv, { name: r.conv_name, real, t: r.t });
      }
    }

    // 3. 图谱反查：每个 canonical conv 关联的未关事项、有效事项、活跃项目与近 14 天项目信号
    const openItemIds = new Map<string, Set<string>>();
    const validItemIds = new Map<string, Set<string>>();
    const activeProjIds = new Map<string, Set<string>>();
    const recentSignals = new Map<string, Set<string>>();
    const addSet = (m: Map<string, Set<string>>, k: string, v: string) => {
      let s = m.get(k);
      if (!s) {
        s = new Set();
        m.set(k, s);
      }
      s.add(v);
    };

    const itemEvRows = this.store.db
      .prepare(
        `SELECT DISTINCT o.conv, i.id AS item_id, i.status, i.feedback, i.project_id, i.last_seen,
                COALESCE(json_extract(i.meta, '$.legacy'), 0) AS is_legacy
         FROM ctx_evidence e
         JOIN ctx_obs o ON o.id = e.obs_id
         JOIN ctx_item i ON i.id = e.entity_id
         WHERE e.entity = 'item' AND o.source = 'im' AND o.conv != ''`,
      )
      .all() as { conv: string; item_id: string; status: string; feedback: string; project_id: string; last_seen: number; is_legacy: number }[];
    for (const r of itemEvRows) {
      const c = canonical(r.conv);
      const hidden = !!r.is_legacy || isHiddenProj(r.project_id);
      const badFeedback = r.feedback === "wrong" || r.feedback === "unimportant";
      if (!badFeedback && r.status !== "dismissed") addSet(validItemIds, c, r.item_id);
      if (!hidden && !badFeedback && (r.status === "open" || r.status === "snoozed")) {
        addSet(openItemIds, c, r.item_id);
        if (r.project_id) addSet(activeProjIds, c, r.project_id);
      } else if (!hidden && !badFeedback && r.project_id && r.last_seen >= since14d) {
        addSet(activeProjIds, c, r.project_id);
      }
    }

    const kuRows = this.store.db
      .prepare(
        `SELECT DISTINCT o.conv, e.entity, e.entity_id, COALESCE(k.project_id, u.project_id, '') AS project_id,
                COALESCE(k.updated, u.time, e.time, 0) AS at
         FROM ctx_evidence e
         JOIN ctx_obs o ON o.id = e.obs_id
         LEFT JOIN ctx_knowledge k ON e.entity = 'knowledge' AND k.id = e.entity_id
         LEFT JOIN ctx_update u ON e.entity = 'update' AND u.id = e.entity_id
         WHERE e.entity IN ('knowledge', 'update') AND o.source = 'im' AND o.conv != ''`,
      )
      .all() as { conv: string; entity: string; entity_id: string; project_id: string; at: number }[];
    for (const r of kuRows) {
      if (!r.project_id || isHiddenProj(r.project_id) || r.at < since14d) continue;
      const c = canonical(r.conv);
      addSet(activeProjIds, c, r.project_id);
      addSet(recentSignals, c, `${r.entity}:${r.entity_id}`);
    }

    // 未解决冲突（ctx_conflict.claims 里存 obs_id，不走 ctx_evidence）
    const openConflictIds = new Map<string, Set<string>>();
    const openConflicts = this.store.conflicts("open");
    if (openConflicts.length) {
      const obsConvStmt = this.store.db.prepare("SELECT conv FROM ctx_obs WHERE id = ? AND source = 'im'");
      for (const cf of openConflicts) {
        if (isHiddenProj(cf.project_id)) continue;
        for (const cl of cf.claims) {
          if (!cl.obs_id) continue;
          const row = obsConvStmt.get(cl.obs_id) as { conv?: string } | undefined;
          if (!row?.conv) continue;
          const c = canonical(row.conv);
          addSet(openConflictIds, c, cf.id);
          if (cf.project_id) addSet(activeProjIds, c, cf.project_id);
        }
      }
    }

    // 4. 汇总所有来源（ctx_obs、spoken_groups、ctx_pw_alias(chat_name)、groups_allow ID、ctx_mute_conv、ctx_conv_pref、extraDirectAt）
    const spoken = { ...this.loadSpokenMap(), ...(opts.extraSpoken ?? {}) };
    const pwSpoken = this.loadPwSpokenSet();
    const mutedList = this.store.mutedConvs();
    const prefList = this.store.convPrefs();
    const pwChatNames = this.store.allPwChatNames();

    interface Bucket {
      canon: string;
      aliases: Set<string>;
      name: string;
      nameReal: boolean;
      nameAt: number;
      obs_14d: number;
      my_msgs_14d: number;
      at_me_14d: number;
      other_human_total: number;
      bot_total: number;
      p2p_msgs: number;
      group_msgs: number;
      last_msg: number;
      last_me: number;
      last_at_me: number;
      pending_obs: number;
      pending_direct: number;
      oldest_pending_time: number;
      in_spoken: boolean;
      from_allowlist_group: boolean;
    }

    const buckets = new Map<string, Bucket>();
    const setBetterName = (b: Bucket, candidate: string, at = 0) => {
      const trimmed = candidate.trim();
      if (!trimmed) return;
      const real = !!realConvName(trimmed);
      if (!b.name || (real && !b.nameReal) || (real === b.nameReal && at >= b.nameAt)) {
        b.name = trimmed;
        b.nameReal = real;
        b.nameAt = Math.max(b.nameAt, at);
      }
    };
    const ensure = (conv: string, nameHint = "", nameAt = 0): Bucket => {
      const c = canonical(conv);
      let b = buckets.get(c);
      if (!b) {
        b = {
          canon: c,
          aliases: new Set(related(c)),
          name: "",
          nameReal: false,
          nameAt: 0,
          obs_14d: 0,
          my_msgs_14d: 0,
          at_me_14d: 0,
          other_human_total: 0,
          bot_total: 0,
          p2p_msgs: 0,
          group_msgs: 0,
          last_msg: 0,
          last_me: 0,
          last_at_me: 0,
          pending_obs: 0,
          pending_direct: 0,
          oldest_pending_time: 0,
          in_spoken: false,
          from_allowlist_group: false,
        };
        buckets.set(c, b);
      }
      b.aliases.add(conv);
      if (nameHint) setBetterName(b, nameHint, nameAt);
      return b;
    };

    for (const r of obsRows) {
      const nm = bestObsName.get(r.conv);
      const b = ensure(r.conv, nm?.name ?? "", nm?.t ?? 0);
      b.obs_14d += Number(r.obs_14d ?? 0);
      b.my_msgs_14d += Number(r.my_msgs_14d ?? 0);
      b.at_me_14d += Number(r.at_me_14d ?? 0);
      b.other_human_total += Number(r.other_human_total ?? 0);
      b.bot_total += Number(r.bot_total ?? 0);
      b.p2p_msgs += Number(r.p2p_msgs ?? 0);
      b.group_msgs += Number(r.group_msgs ?? 0);
      b.last_msg = Math.max(b.last_msg, Number(r.last_msg ?? 0));
      b.last_me = Math.max(b.last_me, Number(r.last_me ?? 0));
      b.last_at_me = Math.max(b.last_at_me, Number(r.last_at_me ?? 0));
      b.pending_obs += Number(r.pending_obs ?? 0);
      b.pending_direct += Number(r.pending_direct ?? 0);
      const opt = Number(r.oldest_pending_time ?? 0);
      if (opt > 0 && (b.oldest_pending_time === 0 || opt < b.oldest_pending_time)) b.oldest_pending_time = opt;
    }

    for (const cn of pwChatNames) {
      const pw = cn.native_id.startsWith("pw_chat:") ? cn.native_id : `pw_chat:${cn.native_id}`;
      const c = canonical(pw);
      const b = buckets.get(c);
      if (b) setBetterName(b, cn.name, 0);
    }

    const lookbackCut = now - this.cfg.context.lookback_days * DAY;
    for (const [id, v] of Object.entries(spoken)) {
      if (!id) continue;
      const b = ensure(id, v.name, Number(v.at ?? 0));
      b.last_me = Math.max(b.last_me, Number(v.at ?? 0));
      if (Number(v.at ?? 0) >= lookbackCut) b.in_spoken = true;
      b.group_msgs = Math.max(b.group_msgs, 1);
    }
    for (const nativeId of pwSpoken) {
      const b = ensure(`pw_chat:${nativeId}`);
      b.in_spoken = true;
    }
    for (const rawAllow of this.cfg.context.groups_allow) {
      const a = rawAllow.trim();
      if (a.startsWith("oc_") || a.startsWith("pw_chat:")) {
        const b = ensure(a);
        b.from_allowlist_group = true;
        b.group_msgs = Math.max(b.group_msgs, 1);
      }
    }
    for (const [id, v] of opts.extraDirectAt ?? []) {
      const b = ensure(id, v.name, v.at);
      b.last_at_me = Math.max(b.last_at_me, v.at);
      b.at_me_14d += 1;
      b.group_msgs = Math.max(b.group_msgs, 1);
    }
    for (const m of mutedList) ensure(m.conv, m.name);
    for (const p of prefList) ensure(p.conv, p.name);

    // 汇总所有 oc_ 群的已知真实名称（含超 7 天已离开 spoken_groups 但仍在图谱/观测/静音表中的群）
    const openNames = new Map<string, string>();
    for (const [id, v] of Object.entries(spoken)) if (id.startsWith("oc_") && realConvName(v.name)) openNames.set(id, v.name);
    for (const m of mutedList) if (m.conv.startsWith("oc_") && realConvName(m.name) && !openNames.has(m.conv)) openNames.set(m.conv, m.name);
    for (const b of buckets.values()) {
      if (!b.nameReal) continue;
      for (const id of b.aliases) if (id.startsWith("oc_")) openNames.set(id, b.name);
    }

    const mutedById = new Set(mutedList.map((m) => m.conv));
    const prefById = new Map(prefList.map((p) => [p.conv, p]));
    const mode = this.cfg.context.groups;
    const watchHours = this.cfg.context.focus.spoken_watch_hours;
    const watchMs = watchHours * HOUR;
    const digestMin = this.cfg.context.focus.digest_interval_min;

    const byConv = new Map<string, ConvEval>();
    const list: CtxConvFocusView[] = [];

    for (const b of buckets.values()) {
      const name = b.name || b.canon;
      const isGroup = b.group_msgs > 0 || b.in_spoken || b.from_allowlist_group || (b.p2p_msgs === 0 && !name.startsWith("私聊："));
      const chatType: CtxConvFocusView["chat_type"] = isGroup
        ? "group"
        : b.bot_total > 0 && b.other_human_total === 0
          ? "bot"
          : "p2p";

      const isDenied = this.cfg.context.groups_deny.some((d) => this.ruleMatches(d, b.aliases, name, openNames));
      const normName = realConvName(name);
      const isMuted =
        [...b.aliases].some((id) => mutedById.has(id)) ||
        mutedList.some(
          (m) =>
            (!!normName && m.conv.startsWith("oc_") && realConvName(openNames.get(m.conv) ?? "") === normName) ||
            (!!normName && realConvName(m.name) === normName),
        );
      const inAllow = this.cfg.context.groups_allow.some((a) => this.ruleMatches(a, b.aliases, name, openNames));

      let manualPref: { mode: "focus" | "digest" | "cold"; updated: number } | undefined;
      for (const id of b.aliases) {
        const p = prefById.get(id);
        if (p && (!manualPref || p.updated > manualPref.updated)) manualPref = p;
      }

      const openItems = openItemIds.get(b.canon)?.size ?? 0;
      const totalValidItems = validItemIds.get(b.canon)?.size ?? 0;
      const openConflictsCount = openConflictIds.get(b.canon)?.size ?? 0;
      const activeProjects = [...(activeProjIds.get(b.canon) ?? [])]
        .map((pid) => projMap.get(pid)?.name ?? "")
        .filter(Boolean);
      const projectSignals14d = recentSignals.get(b.canon)?.size ?? 0;
      const directRatio = b.obs_14d > 0 ? (b.my_msgs_14d + b.at_me_14d) / b.obs_14d : 0;
      const isNoisyBig = chatType === "group" && b.obs_14d >= NOISY_GROUP_MIN_OBS && directRatio < NOISY_GROUP_MAX_DIRECT_RATIO;

      const { tier: autoTier, why: autoWhy } = this.classifyAuto({
        mode,
        chatType,
        isDenied,
        inAllow,
        inSpoken: b.in_spoken,
        obs14d: b.obs_14d,
        directRatio,
        isNoisyBig,
        lastMe: b.last_me,
        lastAtMe: b.last_at_me,
        openItems,
        totalValidItems,
        openConflicts: openConflictsCount,
        activeProjects,
        projectSignals14d,
        watchHours,
        watchMs,
        now,
      });

      let override: CtxConvOverride = "auto";
      let tier: CtxConvTier = autoTier;
      const why = [...autoWhy];
      if (isDenied) {
        tier = "muted";
      } else if (isMuted) {
        override = "muted";
        tier = "muted";
        why.unshift("已手动静音");
      } else if (manualPref) {
        override = manualPref.mode;
        tier = manualPref.mode;
        why.unshift(`手动设为「${MODE_LABEL[tier]}」`);
      }

      const nextDigestAt =
        tier === "digest" && digestMin > 0 && b.pending_obs > 0 && b.pending_direct === 0 && b.oldest_pending_time > 0
          ? b.oldest_pending_time + digestMin * MINUTE
          : null;

      const ev: ConvEval = {
        conv: b.canon,
        name,
        chat_type: chatType,
        tier,
        override,
        auto_tier: autoTier,
        why,
        open_items: openItems,
        open_conflicts: openConflictsCount,
        active_projects: activeProjects,
        obs_14d: b.obs_14d,
        my_msgs_14d: b.my_msgs_14d,
        at_me_14d: b.at_me_14d,
        pending_obs: b.pending_obs,
        last_msg: b.last_msg,
        last_me: b.last_me,
        next_digest_at: nextDigestAt,
        is_denied: isDenied,
        last_at_me: b.last_at_me,
        is_noisy_big: isNoisyBig,
      };
      for (const id of b.aliases) byConv.set(id, ev);
      list.push(toPublicView(ev));
    }

    list.sort(
      (a, b) =>
        TIER_ORDER[a.tier] - TIER_ORDER[b.tier] ||
        b.open_items + b.open_conflicts - (a.open_items + a.open_conflicts) ||
        b.last_msg - a.last_msg ||
        a.name.localeCompare(b.name),
    );
    const result = { byConv, list, openNames };
    if (useCache) this.evalCache = { stamp: this.cacheStamp(now), result };
    return result;
  }

  private classifyAuto(x: {
    mode: "smart" | "spoken" | "allowlist";
    chatType: CtxConvFocusView["chat_type"];
    isDenied: boolean;
    inAllow: boolean;
    inSpoken: boolean;
    obs14d: number;
    directRatio: number;
    isNoisyBig: boolean;
    lastMe: number;
    lastAtMe: number;
    openItems: number;
    totalValidItems: number;
    openConflicts: number;
    activeProjects: string[];
    projectSignals14d: number;
    watchHours: number;
    watchMs: number;
    now: number;
  }): { tier: CtxConvTier; why: string[] } {
    if (x.isDenied) return { tier: "muted", why: ["命中排除规则 groups_deny"] };
    if (x.inAllow) return { tier: "focus", why: ["在白名单 groups_allow 中"] };
    if (x.chatType === "p2p") return { tier: "focus", why: ["真人私聊"] };

    if (x.mode === "spoken") {
      if (x.chatType === "bot") return { tier: "focus", why: ["机器人私聊（spoken 模式）"] };
      return x.inSpoken ? { tier: "focus", why: ["回看窗口内发言过的群（spoken 模式）"] } : { tier: "cold", why: ["未在回看窗口内发言（spoken 模式）"] };
    }
    if (x.mode === "allowlist") {
      if (x.chatType === "bot") return { tier: "focus", why: ["机器人私聊（allowlist 模式）"] };
      return { tier: "cold", why: ["不在白名单中，仅 @我 或我发言时关注"] };
    }

    // ── smart 模式：基于图谱证据与参与度动态分级 ──
    if (x.chatType === "bot") {
      if (x.obs14d >= ZERO_YIELD_BOT_MIN_OBS && x.totalValidItems === 0) {
        return { tier: "cold", why: [`近 14 天机器人推送 ${x.obs14d} 条未产出有效事项，已自动降级`] };
      }
      return { tier: "digest", why: ["机器人通知，按低频攒批汇总"] };
    }

    const recentlyActive = Math.max(x.lastMe, x.lastAtMe) >= x.now - x.watchMs;
    const projHint = x.activeProjects.length ? ` · ${x.activeProjects.slice(0, 2).join("、")}` : "";

    if (x.isNoisyBig) {
      const pct = Math.round(x.directRatio * 100);
      if (x.openItems > 0 || x.openConflicts > 0 || x.projectSignals14d >= NOISY_GROUP_MIN_PROJECT_SIGNALS) {
        const reason = x.openItems
          ? `关联 ${x.openItems} 个未关事项`
          : x.openConflicts
            ? `关联 ${x.openConflicts} 个未解冲突`
            : `近 14 天产出 ${x.projectSignals14d} 条项目知识/动态`;
        return {
          tier: "digest",
          why: [`大群（近 14 天 ${x.obs14d} 条，个人参与 ${pct}%），${reason}${projHint}，转为低频汇总`],
        };
      }
      return {
        tier: "cold",
        why: [`大群（近 14 天 ${x.obs14d} 条，个人参与 ${pct}%）且无未关事项，仅 @我 或我发言时关注`],
      };
    }

    if (x.openItems > 0 || x.openConflicts > 0) {
      const parts: string[] = [];
      if (x.openItems > 0) parts.push(`关联 ${x.openItems} 个未关事项`);
      if (x.openConflicts > 0) parts.push(`关联 ${x.openConflicts} 个未解冲突`);
      return { tier: "focus", why: [`${parts.join("、")}${projHint}`] };
    }
    if (recentlyActive) {
      return { tier: "focus", why: [`近 ${x.watchHours} 小时内有你的发言或 @我（观察期）`] };
    }
    if (x.activeProjects.length > 0 && x.projectSignals14d > 0) {
      return { tier: "digest", why: [`关联活跃项目（${x.activeProjects.slice(0, 2).join("、")}），目前无未关事项，转为低频汇总`] };
    }
    return { tier: "cold", why: ["无未关事项且近期无参与，仅 @我 或我发言时关注"] };
  }

  /** 判断某会话是否命中配置中的排除规则 groups_deny（不可通过会话覆盖解除） */
  isConfigDenied(conv: string, nameHint = ""): boolean {
    const { byConv, openNames } = this.evaluateAll();
    const ev = byConv.get(conv);
    if (ev) return ev.is_denied;
    const ids = new Set(this.aliasesOf(conv));
    return this.cfg.context.groups_deny.some((d) => this.ruleMatches(d, ids, nameHint, openNames));
  }

  /**
   * 为 pullIm 选出本轮需要拉取全量群消息（im +chat-messages-list）的开放平台群（oc_*）。
   * 仅在 groups === "smart" 时调用；确保重点群（含超 7 天仍有未关事项的群）、启用低频汇总的 digest 群，
   * 以及首次冷启动 / 停机窗口（>= pullSince）内出现过我发言或 @我 的群都能补齐上下文，冷群不拉全量。
   */
  pullableOpenGroups(
    spoken: Record<string, { name: string; at: number }>,
    extraDirectAt: Map<string, { name: string; at: number }>,
    opts: { now?: number; pullSince?: number } = {},
  ): [string, { name: string; at: number }][] {
    const now = opts.now ?? Date.now();
    const { byConv } = this.evaluateAll({ now, extraSpoken: spoken, extraDirectAt });
    const allowDigest = this.cfg.context.focus.digest_interval_min > 0;
    const candidates = new Map<string, { name: string; at: number; tier: CtxConvTier; weight: number }>();

    const consider = (chatId: string, nameHint: string, atHint: number) => {
      if (!chatId.startsWith("oc_")) return;
      const ev = byConv.get(chatId);
      if (!ev) return;
      if (ev.chat_type === "p2p" || ev.chat_type === "bot") return;
      if (ev.tier === "muted") return;
      // 首次冷启动或停机超过 spoken_watch_hours 后，本轮窗口内有我发言/@我的非手动降级群也补拉一次，避免初始建图前丢同事回复
      const catchupDirect =
        opts.pullSince !== undefined &&
        ev.override === "auto" &&
        !ev.is_noisy_big &&
        Math.max(ev.last_me, ev.last_at_me) >= opts.pullSince;
      if (ev.tier !== "focus" && !(ev.tier === "digest" && allowDigest) && !catchupDirect) return;
      const prev = candidates.get(chatId);
      const at = Math.max(prev?.at ?? 0, atHint, ev.last_msg, ev.last_me, ev.last_at_me);
      const weight = ev.open_items * 3 + ev.open_conflicts * 3 + (catchupDirect ? 1 : 0);
      const effectiveTier: CtxConvTier = ev.tier === "focus" || catchupDirect ? "focus" : ev.tier;
      candidates.set(chatId, { name: nameHint || ev.name || prev?.name || "", at, tier: effectiveTier, weight });
    };

    for (const [id, v] of Object.entries(spoken)) consider(id, v.name, v.at);
    for (const [id, v] of extraDirectAt) consider(id, v.name, v.at);
    for (const [id, ev] of byConv) consider(id, ev.name, ev.last_msg);

    return [...candidates.entries()]
      .sort((a, b) => TIER_ORDER[a[1].tier] - TIER_ORDER[b[1].tier] || b[1].weight - a[1].weight || b[1].at - a[1].at)
      .slice(0, this.cfg.context.max_groups)
      .map(([id, v]) => [id, { name: v.name, at: v.at }]);
  }

  /**
   * 个人 Web 通道查询指定原生会话的当前生效关注等级（结合 pw_chat: 与已映射 oc_ 别名）。
   */
  personalWebConvTier(chatId: string, chatName: string): CtxConvTier | undefined {
    const { byConv, openNames } = this.evaluateAll();
    const pwConv = chatId.startsWith("pw_chat:") ? chatId : `pw_chat:${chatId}`;
    const open = this.store.pwAlias("chat", chatId);
    const ev = byConv.get(pwConv) ?? (open ? byConv.get(open) : undefined);
    if (ev) return ev.tier;
    const ids = new Set([chatId, pwConv, ...(open ? [open] : [])]);
    if (this.cfg.context.groups_deny.some((d) => this.ruleMatches(d, ids, chatName, openNames))) return "muted";
    if (this.cfg.context.groups_allow.some((a) => this.ruleMatches(a, ids, chatName, openNames))) return "focus";
    return undefined;
  }

  /**
   * 个人 Web 实时通道判断一条非 @我、非本人发送的群消息是否应落入 ctx_obs（仅 groups === "smart" 时调用）。
   * 尊重手动覆盖（例如 groups_allow 里的群若被手动设为 cold，这里返回 false）。
   */
  isPersonalWebGroupInScope(chatId: string, chatName: string): boolean {
    const tier = this.personalWebConvTier(chatId, chatName);
    const allowDigest = this.cfg.context.focus.digest_interval_min > 0;
    return tier === "focus" || (tier === "digest" && allowDigest);
  }

  /**
   * 规划本轮待理解的会话队列：
   *   - 按等价别名（oc_ ↔ pw_chat:）聚合 min_t / direct_n，保证双通道一致判定与 deferred_convs 不重复计数；
   *   - 非 IM（妙记 / 文档评论）与含直接信号（@我 / 我发言）的会话始终立即执行；
   *   - focus 会话立即执行；
   *   - digest 会话在最早待处理消息达到 digest_interval_min 后批量执行，未到时间则暂缓；digest_interval_min = 0 时标为背景跳过；
   *   - cold 会话的非直接消息标为已处理背景，不触发模型；
   *   - muted / 命中 groups_deny 的会话直接跳过；
   *   - 正在运行中的会话（activeConvs）绝不执行背景写操作，避免与 fastCycle 竞态。
   */
  planPending(now = Date.now(), applyBackgroundSkip = true, activeConvs?: ReadonlySet<string>): PendingPlan {
    const rows = this.store.db
      .prepare(
        `SELECT
           source,
           conv,
           MAX(conv_name) AS conv_name,
           COUNT(*) AS n,
           MIN(time) AS min_t,
           SUM(CASE WHEN is_me = 1 OR kind = 'at_me' OR COALESCE(json_extract(meta, '$.at_me'), 0) != 0 THEN 1 ELSE 0 END) AS direct_n
         FROM ctx_obs
         WHERE processed = 0
           AND source IN ('im', 'minutes', 'doc')
           AND conv NOT IN (SELECT conv FROM ctx_mute_conv)
         GROUP BY source, conv
         ORDER BY min_t ASC`,
      )
      .all() as { source: string; conv: string; conv_name: string; n: number; min_t: number; direct_n: number }[];

    if (!rows.length) return { ready: [], deferred: [], skippedBackground: 0 };

    const { byConv } = this.evaluateAll({ now });
    const { canonical } = this.buildAliasGraph();
    const isSmart = this.cfg.context.groups === "smart";
    const digestMin = this.cfg.context.focus.digest_interval_min;
    const digestMs = digestMin * MINUTE;
    const ready: { conv: string; conv_name: string; priority: number; min_t: number }[] = [];
    const deferred: PendingPlan["deferred"] = [];
    let skippedBackground = 0;

    // 按 canonical 聚合 IM 会话的 pending 统计，非 IM 直接入队
    const imGroups = new Map<string, { rows: typeof rows; min_t: number; direct_n: number; total_n: number; ev?: ConvEval }>();
    for (const r of rows) {
      if (r.source !== "im") {
        ready.push({ conv: r.conv, conv_name: r.conv_name, priority: 0, min_t: r.min_t });
        continue;
      }
      const c = canonical(r.conv);
      const ev = byConv.get(r.conv) ?? byConv.get(c);
      let g = imGroups.get(c);
      if (!g) {
        g = { rows: [], min_t: r.min_t, direct_n: 0, total_n: 0, ev };
        imGroups.set(c, g);
      }
      g.rows.push(r);
      g.min_t = Math.min(g.min_t, r.min_t);
      g.direct_n += r.direct_n;
      g.total_n += r.n;
      if (!g.ev && ev) g.ev = ev;
    }

    for (const [canon, g] of imGroups) {
      const ev = g.ev;
      const tier: CtxConvTier = ev
        ? isSmart || ev.tier === "muted" || ev.override !== "auto"
          ? ev.tier
          : "focus"
        : isSmart
          ? "cold"
          : "focus";
      const busy = !!activeConvs && g.rows.some((r) => activeConvs.has(r.conv));

      if (tier === "muted") {
        if (applyBackgroundSkip && !busy) {
          for (const r of g.rows) this.store.skipConv(r.conv);
          skippedBackground += g.rows.length;
        }
        continue;
      }
      if (g.direct_n > 0) {
        for (const r of g.rows) ready.push({ conv: r.conv, conv_name: ev?.name || r.conv_name, priority: 0, min_t: g.min_t });
        continue;
      }
      if (tier === "focus") {
        for (const r of g.rows) ready.push({ conv: r.conv, conv_name: ev?.name || r.conv_name, priority: 1, min_t: g.min_t });
        continue;
      }
      if (tier === "digest") {
        if (digestMin <= 0) {
          if (applyBackgroundSkip && !busy) {
            for (const r of g.rows) this.store.markConvNonDirectProcessed(r.conv);
            skippedBackground += g.rows.length;
          }
        } else if (now - g.min_t >= digestMs) {
          for (const r of g.rows) ready.push({ conv: r.conv, conv_name: ev?.name || r.conv_name, priority: 2, min_t: g.min_t });
        } else {
          deferred.push({ conv: canon, conv_name: ev?.name || g.rows[0].conv_name, pending: g.total_n, next_digest_at: g.min_t + digestMs });
        }
        continue;
      }
      // cold：非直接消息仅作为背景留存，不触发模型
      if (applyBackgroundSkip && !busy) {
        for (const r of g.rows) this.store.markConvNonDirectProcessed(r.conv);
        skippedBackground += g.rows.length;
      }
    }

    ready.sort((a, b) => a.priority - b.priority || a.min_t - b.min_t);
    return {
      ready: ready.map(({ conv, conv_name, priority }) => ({ conv, conv_name, priority })),
      deferred,
      skippedBackground,
    };
  }

  /** 给 API / Web 控制台返回的会话关注清单 */
  listConvs(filter?: { tier?: CtxConvTier | "all" }, now = Date.now()): CtxConvFocusView[] {
    const { list } = this.evaluateAll({ now });
    if (!filter?.tier || filter.tier === "all") return list;
    return list.filter((c) => c.tier === filter.tier);
  }
}

function toPublicView(ev: ConvEval): CtxConvFocusView {
  return {
    conv: ev.conv,
    name: ev.name,
    chat_type: ev.chat_type,
    tier: ev.tier,
    override: ev.override,
    auto_tier: ev.auto_tier,
    why: ev.why,
    open_items: ev.open_items,
    open_conflicts: ev.open_conflicts,
    active_projects: ev.active_projects,
    obs_14d: ev.obs_14d,
    my_msgs_14d: ev.my_msgs_14d,
    at_me_14d: ev.at_me_14d,
    pending_obs: ev.pending_obs,
    last_msg: ev.last_msg,
    last_me: ev.last_me,
    next_digest_at: ev.next_digest_at,
  };
}
