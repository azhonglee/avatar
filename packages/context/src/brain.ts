import type { ContextAgentRunResult as HarnessResult, ContextHost as App } from "./core/ports.ts";
import { errMsg, log, truncate, truncateLine } from "./core/util.ts";
import type { CtxConvTier, CtxItemStatus, CtxItemView, CtxSessionView } from "./types.ts";
import type { FocusManager } from "./focus.ts";
import { norm, realConvName, type ContextStore, type ItemRow, type ProjectRow, type SessionRow } from "./store.ts";
import type { ContextViews } from "./views.ts";

/**
 * 核心 Brain 两层能力基础设施：
 *   - Layer 1（全局意图与知识大脑）：全局图谱概览、按需只读检索、主人交互滚动会话（Avatar · 全局大脑）；
 *   - Layer 2（项目级上下文）：按顶层活跃项目归属路由、项目族完整上下文包（跨群事项/知识/动态/冲突/联系人）、
 *     每项目独立滚动长会话（Avatar · <项目名>）与按轮数/时长轮转、手删自愈、失败孤儿清理。
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const BRAIN_GLOBAL_SCOPE = "brain:global";
export const BRAIN_GLOBAL_TITLE = "Avatar · 全局大脑";
export const GRAPH_GLOBAL_SCOPE = "global";
export const GRAPH_GLOBAL_TITLE = "Avatar · 全局图谱";
/** session.mode = single 时全局大脑、全局图谱与各项目共用的唯一云端会话 */
export const SINGLE_SCOPE = "single";
export const SINGLE_TITLE = "Avatar · 工作上下文";

export function projectScope(rootId: string): string {
  return `project:${rootId}`;
}

export function projectSessionTitle(name: string): string {
  const clean = name.replace(/[\r\n]+/g, " ").trim();
  return `Avatar · ${clean.slice(0, 50) || "未命名项目"}`;
}

export function isSystemProject(p: ProjectRow): boolean {
  return p.name.startsWith("Meego · ") || p.name === "飞书任务" || p.name === "飞书任务（历史）";
}

/** 归约到活跃、非静音、非系统的顶层项目；若已归档/静音/系统项目则返回 undefined */
export function rootProjectOf(store: ContextStore, projectId: string): ProjectRow | undefined {
  if (!projectId) return undefined;
  const p = store.project(projectId);
  if (!p) return undefined;
  const top = p.parent_id ? (store.project(p.parent_id) ?? p) : p;
  if (top.status !== "active" || top.muted || isSystemProject(top)) return undefined;
  return top;
}

/** 列出所有活跃、非静音、非系统的顶层项目 */
export function activeTopProjects(store: ContextStore): ProjectRow[] {
  return store.projects().filter((p) => !p.parent_id && p.status === "active" && !p.muted && !isSystemProject(p));
}

/** 返回项目族 ID 列表：顶层项目 + 全部活跃未静音子项目 */
export function projectFamilyIds(store: ContextStore, rootId: string): string[] {
  const kids = store.children(rootId).filter((c) => c.status === "active" && !c.muted);
  return [rootId, ...kids.map((c) => c.id)];
}

const fmtShort = (ms: number, tz: string) =>
  new Intl.DateTimeFormat("zh-CN", {
    timeZone: tz,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(ms));

const fmtDate = (ms: number, tz: string) =>
  new Intl.DateTimeFormat("zh-CN", { timeZone: tz, month: "2-digit", day: "2-digit" }).format(new Date(ms));

const hasCjk = (s: string) => /[\u4e00-\u9fff]/.test(s);

/** 判断候选关键词是否足够具体（避免 "ai" / "群" / "测试" 等超短词误命中） */
function isSpecificKey(n: string): boolean {
  if (!n) return false;
  return hasCjk(n) ? n.length >= 3 : n.length >= 4;
}

/** 构造所有活跃项目（顶层 + 子项目）到其顶层项目的匹配键表 */
function projectMatchEntries(store: ContextStore): { root: ProjectRow; key: string; raw: string }[] {
  const out: { root: ProjectRow; key: string; raw: string }[] = [];
  for (const p of store.projects()) {
    if (p.status !== "active" || p.muted || isSystemProject(p)) continue;
    const root = rootProjectOf(store, p.id);
    if (!root) continue;
    for (const raw of [p.name, ...p.aliases]) {
      const k = norm(raw);
      if (isSpecificKey(k)) out.push({ root, key: k, raw });
    }
  }
  return out;
}

/** 聚合某个会话跨 oc_ / pw_chat: 别名的等价 ID 集合与证据权重打分（供单项目路由与多项目可见范围共用）。 */
function collectConvProjectSignals(
  store: ContextStore,
  focus: FocusManager,
  conv: string,
  convName = "",
): { aliases: string[]; scores: Map<string, { project: ProjectRow; score: number }>; nameCandidates: string[] } {
  const aliasSet = new Set<string>();
  const addAlias = (cid: string) => {
    const clean = cid.trim();
    if (!clean) return;
    for (const a of focus.aliasesOf(clean)) aliasSet.add(a);
    aliasSet.add(clean);
  };
  addAlias(conv);
  if (conv && !conv.includes(":") && !conv.startsWith("oc_")) {
    addAlias(`pw_chat:${conv}`);
    const open = store.pwAlias("chat", conv);
    if (open) addAlias(open);
  } else if (conv.startsWith("pw_chat:")) {
    const raw = conv.slice("pw_chat:".length);
    if (raw) {
      aliasSet.add(raw);
      const open = store.pwAlias("chat", raw);
      if (open) addAlias(open);
    }
  }
  const aliases = [...aliasSet];
  const scores = new Map<string, { project: ProjectRow; score: number }>();
  const addScore = (projectId: string, weight: number) => {
    const root = rootProjectOf(store, projectId);
    if (!root) return;
    const cur = scores.get(root.id);
    if (cur) cur.score += weight;
    else scores.set(root.id, { project: root, score: weight });
  };

  if (aliases.length) {
    const placeholders = aliases.map(() => "?").join(",");
    const since = Date.now() - 14 * DAY;

    const itemRows = store.db
      .prepare(
        `SELECT DISTINCT i.id, i.project_id, i.status, i.last_seen
         FROM ctx_evidence e
         JOIN ctx_obs o ON o.id = e.obs_id
         JOIN ctx_item i ON i.id = e.entity_id
         WHERE e.entity = 'item' AND o.conv IN (${placeholders}) AND i.project_id != ''`,
      )
      .all(...aliases) as { id: string; project_id: string; status: string; last_seen: number }[];
    for (const r of itemRows) {
      if (r.status === "open" || r.status === "snoozed") addScore(r.project_id, 3);
      else if (r.status === "done" && r.last_seen >= since) addScore(r.project_id, 1);
    }

    const knwRows = store.db
      .prepare(
        `SELECT DISTINCT k.id, k.project_id
         FROM ctx_evidence e
         JOIN ctx_obs o ON o.id = e.obs_id
         JOIN ctx_knowledge k ON k.id = e.entity_id
         WHERE e.entity = 'knowledge' AND o.conv IN (${placeholders}) AND k.project_id != ''`,
      )
      .all(...aliases) as { id: string; project_id: string }[];
    for (const r of knwRows) addScore(r.project_id, 2);

    const updRows = store.db
      .prepare(
        `SELECT DISTINCT u.id, u.project_id
         FROM ctx_evidence e
         JOIN ctx_obs o ON o.id = e.obs_id
         JOIN ctx_update u ON u.id = e.entity_id
         WHERE e.entity = 'update' AND o.conv IN (${placeholders}) AND u.project_id != '' AND u.time >= ?`,
      )
      .all(...aliases, since) as { id: string; project_id: string }[];
    for (const r of updRows) addScore(r.project_id, 1);

    for (const c of store.conflicts("open")) {
      if (!c.project_id) continue;
      if (
        c.claims.some((cl) => {
          const o = cl.obs_id ? store.obs(cl.obs_id) : undefined;
          return !!o && aliasSet.has(o.conv);
        })
      ) {
        addScore(c.project_id, 3);
      }
    }
  }

  const nameCandidates: string[] = [];
  const pushName = (s?: string) => {
    const clean = realConvName(s ?? "");
    if (clean && !nameCandidates.includes(clean)) nameCandidates.push(clean);
  };
  pushName(convName);
  for (const a of aliases) {
    pushName(store.latestRealConvName(a));
    if (a.startsWith("pw_chat:")) pushName(store.pwAlias("chat_name", a.slice("pw_chat:".length)));
    else if (/^\d+$/.test(a)) pushName(store.pwAlias("chat_name", a));
  }

  return { aliases, scores, nameCandidates };
}

/**
 * 解析会话关联的全部活跃顶层项目集合 `P(chat)`（用于对外会话知识库可见范围：跨项目隔离、同项目群共享）。
 * 为防偶发提及导致跨项目串库，项目进入 `P(chat)` 须满足以下条件之一：
 *   1. 该会话（含等价 oc_ / pw_chat: 别名）下关联该项目的证据总权重 ≥ 2（至少 1 条未关事项/冲突/知识，或 ≥ 2 条近期动态）；
 *   2. 该会话真实名称显式命中该项目名或别名。
 */
export function resolveConvProjects(
  store: ContextStore,
  focus: FocusManager,
  conv: string,
  convName = "",
): ProjectRow[] {
  const { scores, nameCandidates } = collectConvProjectSignals(store, focus, conv, convName);
  const qualified = new Map<string, { project: ProjectRow; score: number }>();

  for (const [pid, entry] of scores) {
    if (entry.score >= 2) qualified.set(pid, { ...entry });
  }
  for (const name of nameCandidates) {
    for (const root of matchProjectsByText(store, name)) {
      const cur = qualified.get(root.id);
      if (cur) cur.score += 10;
      else qualified.set(root.id, { project: root, score: 10 });
    }
  }
  return [...qualified.values()].sort((a, b) => b.score - a.score).map((x) => x.project);
}

/**
 * 基于工作图谱证据边（跨 oc_ / pw_chat: 别名）与会话真实名，推导某个会话归属的顶层项目。
 * 若证据跨多个顶层项目且无明显主归属，或尚无归属信号，返回 undefined（路由到全局作用域）。
 */
export function resolveConvProject(
  store: ContextStore,
  focus: FocusManager,
  conv: string,
  convName = "",
): ProjectRow | undefined {
  const { scores, nameCandidates } = collectConvProjectSignals(store, focus, conv, convName);

  if (scores.size) {
    const ranked = [...scores.values()].sort((a, b) => b.score - a.score);
    if (ranked.length === 1 || ranked[0].score >= ranked[1].score * 2) return ranked[0].project;
    return undefined;
  }

  for (const name of nameCandidates) {
    const matched = matchUniqueProjectByText(store, name);
    if (matched) return matched;
  }
  return undefined;
}

/** 根据用户提问或会话名匹配所有命中的活跃顶层项目（用于区分 0 命中 / 唯一命中 / 跨多项目对比） */
export function matchProjectsByText(store: ContextStore, text: string): ProjectRow[] {
  if (!text.trim()) return [];
  // 1) 显式项目 ID 命中（如 prj_xxxxxxxx）
  const idMatches = text.match(/\bprj_[a-zA-Z0-9_-]{4,}\b/g);
  if (idMatches?.length) {
    const roots = new Map<string, ProjectRow>();
    for (const id of idMatches) {
      const r = rootProjectOf(store, id);
      if (r) roots.set(r.id, r);
    }
    if (roots.size) return [...roots.values()];
  }

  // 2) 名称 / 别名子串命中
  const hay = norm(text);
  if (!hay) return [];
  const matched = new Map<string, { root: ProjectRow; bestLen: number }>();
  for (const e of projectMatchEntries(store)) {
    if (!hay.includes(e.key)) continue;
    const cur = matched.get(e.root.id);
    if (!cur || e.key.length > cur.bestLen) matched.set(e.root.id, { root: e.root, bestLen: e.key.length });
  }
  return [...matched.values()].sort((a, b) => b.bestLen - a.bestLen).map((x) => x.root);
}

/** 根据用户提问或会话名匹配唯一活跃顶层项目；命中多个顶层项目时返回 undefined（交由全局层统筹） */
export function matchUniqueProjectByText(store: ContextStore, text: string): ProjectRow | undefined {
  const list = matchProjectsByText(store, text);
  return list.length === 1 ? list[0] : undefined;
}

export interface ScopeTarget {
  scope: string;
  title: string;
  rootProject?: ProjectRow;
}

/** 解析单个会话在后台理解层应路由到的滚动会话作用域 */
export function scopeForConv(store: ContextStore, focus: FocusManager, conv: string, convName = ""): ScopeTarget {
  const root = resolveConvProject(store, focus, conv, convName);
  if (root) {
    return {
      scope: projectScope(root.id),
      title: projectSessionTitle(root.name),
      rootProject: root,
    };
  }
  return { scope: GRAPH_GLOBAL_SCOPE, title: GRAPH_GLOBAL_TITLE };
}

// ───────── 滚动会话管理器（Layer 1 全局大脑 + Layer 2 项目上下文共用） ─────────

export interface RollingInvokeCtx {
  isResume: boolean;
  resumeSessionId?: string;
  keepSession: boolean;
  lastOverviewHash: string;
  lastProjectHash: string;
}

export interface RollingCallOpts<T> {
  scope: string;
  title: string;
  harness: string;
  /** true 时强制无状态执行（如他人 /pa、定时 job、或非滚动路径），绝不复用/写入 ctx_session */
  stateless?: boolean;
  signal?: AbortSignal;
  invoke: (ctx: RollingInvokeCtx) => Promise<HarnessResult>;
  parse: (r: HarnessResult) => T;
  /** 本次调用成功落盘后要持久化到 ctx_session 的上下文指纹（仅在 parse 成功后读取，失败不推进） */
  sessionHashes?: () => { overviewHash?: string; projectHash?: string };
  /** 续接失败时是否允许自动冷启动重跑（超时绝不重跑；写能力对话需显式收紧以保证至多一次） */
  canFallback?: (r: HarnessResult, err: string, elapsedMs: number) => boolean;
  onFallback?: (reason: string) => void;
}

export interface RollingCallResult<T> {
  value: T;
  result: HarnessResult;
  resumed: boolean;
  rotated: boolean;
}

export class SessionManager {
  app: App;
  store: ContextStore;
  /** per-scope 串行互斥链：同 scope 严格串行，不同 scope 可并发 */
  private readonly locks = new Map<string, Promise<void>>();
  /** single 模式逻辑作用域重置代数：飞行中的调用若发现代数变化，不再回写该作用域预热状态（重置无需等锁） */
  private readonly primeEpochs = new Map<string, number>();

  constructor(app: App, store: ContextStore) {
    this.app = app;
    this.store = store;
  }

  private get cfg() {
    return this.app.cfg;
  }

  /** 判断某 harness 在当前配置下是否启用了云端滚动会话（经注入的 AgentRunner 能力探测，消除对具体 CLI 的硬编码依赖） */
  isRollingEnabled(harnessName: string): boolean {
    if (this.cfg.context.session.mode === "ephemeral") return false;
    return Boolean(this.app.runner.supportsCloudSession?.(harnessName));
  }

  private async renameCloudSession(harness: string, sessionId: string, title: string): Promise<void> {
    await this.app.runner.renameSession?.(harness, sessionId, title);
  }

  private async deleteCloudSession(
    harness: string,
    sessionId: string,
    opts?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
  ): Promise<{ ok: boolean; detail: string }> {
    if (!this.app.runner.deleteSession) return { ok: false, detail: "runner 不支持 deleteSession" };
    return this.app.runner.deleteSession(harness, sessionId, opts);
  }

  /** 可中断的 per-scope 串行锁：取消等待时只放行自身槽位，不破坏前序仍在运行的锁保护 */
  async withScopeLock<T>(scope: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    if (signal?.aborted) throw new Error("aborted");
    const prev = this.locks.get(scope) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const tail = prev.then(
      () => next,
      () => next,
    );
    this.locks.set(scope, tail);
    void tail.finally(() => {
      if (this.locks.get(scope) === tail) this.locks.delete(scope);
    });

    let onAbort: (() => void) | undefined;
    try {
      if (signal) {
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          onAbort = () => reject(new Error("aborted"));
          signal.addEventListener("abort", onAbort, { once: true });
          prev.then(
            () => resolve(),
            () => resolve(),
          );
        });
      } else {
        await prev;
      }
    } catch (e) {
      release();
      throw e;
    } finally {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }

    if (signal?.aborted) {
      release();
      throw new Error("aborted");
    }

    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * single 模式下共享会话固定使用的 harness：优先复用后台理解 harness（仅当启用理解且该 harness 支持滚动会话时），
   * 否则回退到全局大脑 harness；其他 harness 的调用降级为无状态，避免共享会话被反复轮转。
   */
  singleHarness(): string {
    const ctxH = this.cfg.context.harness;
    if (this.cfg.context.understand && ctxH && this.isRollingEnabled(ctxH)) return ctxH;
    return this.cfg.roles.brain;
  }

  /** 在指定作用域的滚动会话中执行一次模型调用（自动处理续接、轮转、手删自愈与失败孤儿清理） */
  async run<T>(opts: RollingCallOpts<T>): Promise<RollingCallResult<T>> {
    const runStateless = async (): Promise<RollingCallResult<T>> => {
      const result = await opts.invoke({
        isResume: false,
        resumeSessionId: undefined,
        keepSession: false,
        lastOverviewHash: "",
        lastProjectHash: "",
      });
      const value = opts.parse(result);
      return { value, result, resumed: false, rotated: false };
    };

    // 在进入清理与等锁前采样代数：无论逻辑作用域是在排队等锁期间还是执行期间被重置，都不再回写过期预热状态
    const primeEpoch = this.primeEpochs.get(opts.scope) ?? 0;
    const RETRY = Symbol("mode-changed");

    for (let attempt = 0; attempt < 3; attempt++) {
      const mode = this.cfg.context.session.mode;
      const single = mode === "single";
      const harnessMismatch = single && opts.harness !== this.singleHarness();
      if (harnessMismatch && !opts.stateless && this.isRollingEnabled(opts.harness)) {
        log("warn", "single 会话模式下 harness 与共享会话不一致，本次降级为无状态调用", {
          scope: opts.scope,
          harness: opts.harness,
          shared_harness: this.singleHarness(),
        });
      }
      if (opts.stateless || harnessMismatch || !this.isRollingEnabled(opts.harness)) {
        return runStateless();
      }

      // single：所有逻辑作用域（全局大脑 / 全局图谱 / 各项目）共用一个物理云端会话与一把串行锁；
      // 逻辑作用域首次进入当前共享会话时用完整冷启动提示词（isResume=false 但仍 --resume 共享会话），之后才用精简续接提示词
      const physScope = single ? SINGLE_SCOPE : opts.scope;
      const physTitle = single ? SINGLE_TITLE : opts.title;
      const modeStillValid = () =>
        this.cfg.context.session.mode === mode &&
        this.isRollingEnabled(opts.harness) &&
        (!single || opts.harness === this.singleHarness());

      await this.pruneForeignSessions(single, opts.signal);
      if (!modeStillValid()) continue;

      const outcome = await this.withScopeLock<RollingCallResult<T> | typeof RETRY>(physScope, opts.signal, async () => {
        // 等锁期间若会话模式或滚动资格被热修改：先释放当前锁再按最新配置重新派发，防止按过期模式新建/落库会话
        if (!modeStillValid()) return RETRY;
        /** 本次调用排队与执行期间该逻辑作用域未被重置时才回写预热状态 */
        const mayPrime = () => (this.primeEpochs.get(opts.scope) ?? 0) === primeEpoch;
        const now = Date.now();
        const sCfg = this.cfg.context.session;
        const existing = this.store.session(physScope);
        const needsRotate =
          !!existing &&
          (existing.harness !== opts.harness ||
            existing.turns >= sCfg.max_turns ||
            now - existing.created >= sCfg.max_age_hours * HOUR);

        let oldToDeleteAfterColdStart: SessionRow | undefined = needsRotate ? existing : undefined;

        // 1) 续接既有会话
        if (existing && !needsRotate) {
          const primedRow = single ? this.store.sessionScope(opts.scope) : undefined;
          const primed = !single || (!!primedRow && primedRow.session_id === existing.session_id);
          const lastOverviewHash = single ? (primed ? primedRow!.overview_hash : "") : (existing.overview_hash ?? "");
          const lastProjectHash = single ? (primed ? primedRow!.project_hash : "") : (existing.project_hash ?? "");
          const resumeStart = Date.now();
          const r = await opts.invoke({
            isResume: primed,
            resumeSessionId: existing.session_id,
            keepSession: true,
            lastOverviewHash,
            lastProjectHash,
          });
          const elapsedMs = Date.now() - resumeStart;
          if (opts.signal?.aborted || r.aborted) {
            // 续接中途被取消但已派生新云端会话：清理派生孤儿，保留原滚动会话记录
            if (r.sessionId && r.sessionId !== existing.session_id) {
              await this.deleteCloudSession(opts.harness, r.sessionId, { timeoutMs: 5_000 });
            }
            throw new Error("aborted");
          }
          let resumeErr = "";
          let parseThrown: unknown = undefined;
          if (r.ok && r.text) {
            try {
              const value = opts.parse(r);
              const sid = r.sessionId || existing.session_id;
              // 豆包 CLI 续接时可能派生出新的云端会话（stderr 返回新 session_id）：必须接管新会话、改名并删除旧会话，
              // 否则每次续接都会在侧边栏遗留一个以提示词自动命名的会话（如「xx工作图谱更新」），且旧会话永不清理
              const forked = sid !== existing.session_id;
              const titleChanged = forked || existing.title !== physTitle;
              const updatedAt = Date.now();
              const hashes = opts.sessionHashes?.();
              this.store.tx(() => {
                this.store.upsertSession({
                  scope: physScope,
                  title: physTitle,
                  harness: opts.harness,
                  session_id: sid,
                  turns: existing.turns + 1,
                  created: existing.created,
                  updated: updatedAt,
                  overview_hash: single ? "" : (hashes?.overviewHash ?? existing.overview_hash ?? ""),
                  project_hash: single ? "" : (hashes?.projectHash ?? existing.project_hash ?? ""),
                });
                if (single) {
                  // 派生新会话时其他逻辑作用域的历史也随之带入新会话，预热状态整体迁移
                  if (forked) this.store.rebindSessionScopes(existing.session_id, sid);
                  if (mayPrime()) {
                    this.store.upsertSessionScope({
                      scope: opts.scope,
                      session_id: sid,
                      updated: updatedAt,
                      overview_hash: hashes?.overviewHash ?? lastOverviewHash,
                      project_hash: hashes?.projectHash ?? lastProjectHash,
                    });
                  } else {
                    this.store.deleteSessionScope(opts.scope);
                  }
                }
              });
              if (titleChanged) {
                await this.renameCloudSession(opts.harness, sid, physTitle);
              }
              if (forked) {
                log("info", "滚动会话续接派生新云端会话，已接管", {
                  scope: physScope,
                  old_session_id: existing.session_id,
                  session_id: sid,
                  delete_old: sCfg.delete_rotated,
                });
                if (sCfg.delete_rotated) {
                  await this.deleteCloudSession(existing.harness, existing.session_id);
                }
              }
              return { value, result: r, resumed: true, rotated: false };
            } catch (e) {
              parseThrown = e;
              resumeErr = errMsg(e);
            }
          } else {
            resumeErr = `exit ${r.exitCode}${r.timedOut ? "，超时" : ""}${r.text ? "" : "，无输出"}${r.stderrSummary ? `（${truncate(r.stderrSummary, 120)}）` : ""}`;
          }

          // 硬护栏：超时绝不触发冷启动重跑（防翻倍超时及破坏非幂等至多一次语义）；同时遵循调用方 canFallback 策略
          const allowFallback = !r.timedOut && (opts.canFallback ? opts.canFallback(r, resumeErr, elapsedMs) : true);
          if (!allowFallback) {
            if (r.sessionId && r.sessionId !== existing.session_id) {
              await this.deleteCloudSession(opts.harness, r.sessionId);
            }
            if (parseThrown !== undefined) throw parseThrown;
            opts.parse(r);
            throw new Error(resumeErr);
          }

          // 续接失败（例如用户在豆包侧手工删了会话、云端会话失效或格式漂移）：清理旧记录并自动冷启动重建一次
          log("warn", "滚动会话续接失败，自动冷启动重建", {
            scope: physScope,
            session_id: existing.session_id,
            err: truncate(resumeErr, 200),
          });
          this.store.tx(() => {
            this.store.deleteSession(physScope);
            if (single) this.store.deleteSessionScope();
          });
          if (sCfg.delete_rotated) {
            await this.deleteCloudSession(existing.harness, existing.session_id);
          }
          if (r.sessionId && r.sessionId !== existing.session_id) {
            await this.deleteCloudSession(opts.harness, r.sessionId);
          }
          oldToDeleteAfterColdStart = undefined;
          opts.onFallback?.(resumeErr);
        }

        // 2) 冷启动新建会话（首次 / 轮转 / 续接失败自愈）
        const cold = await opts.invoke({
          isResume: false,
          resumeSessionId: undefined,
          keepSession: true,
          lastOverviewHash: "",
          lastProjectHash: "",
        });
        const cleanupColdOrphan = async (timeoutMs?: number) => {
          if (cold.sessionId) {
            await this.deleteCloudSession(opts.harness, cold.sessionId, timeoutMs ? { timeoutMs } : {});
          }
        };

        if (opts.signal?.aborted || cold.aborted) {
          await cleanupColdOrphan(5_000);
          throw new Error("aborted");
        }

        let value: T;
        try {
          value = opts.parse(cold);
        } catch (e) {
          await cleanupColdOrphan();
          throw e;
        }

        const persistedAt = Date.now();
        if (cold.sessionId) {
          const coldSid = cold.sessionId;
          const hashes = opts.sessionHashes?.();
          this.store.tx(() => {
            this.store.upsertSession({
              scope: physScope,
              title: physTitle,
              harness: opts.harness,
              session_id: coldSid,
              turns: 1,
              created: persistedAt,
              updated: persistedAt,
              overview_hash: single ? "" : (hashes?.overviewHash ?? ""),
              project_hash: single ? "" : (hashes?.projectHash ?? ""),
            });
            if (single) {
              this.store.deleteSessionScope();
              if (mayPrime()) {
                this.store.upsertSessionScope({
                  scope: opts.scope,
                  session_id: coldSid,
                  updated: persistedAt,
                  overview_hash: hashes?.overviewHash ?? "",
                  project_hash: hashes?.projectHash ?? "",
                });
              }
            }
          });
          await this.renameCloudSession(opts.harness, coldSid, physTitle);
          if (oldToDeleteAfterColdStart && oldToDeleteAfterColdStart.session_id !== cold.sessionId && sCfg.delete_rotated) {
            await this.deleteCloudSession(oldToDeleteAfterColdStart.harness, oldToDeleteAfterColdStart.session_id);
          }
        } else if (oldToDeleteAfterColdStart) {
          // harness 未输出 session_id（如测试 stub）：仍需清除已过期的旧会话记录并清理旧云端会话
          if (sCfg.delete_rotated && oldToDeleteAfterColdStart.session_id) {
            await this.deleteCloudSession(oldToDeleteAfterColdStart.harness, oldToDeleteAfterColdStart.session_id);
          }
          this.store.tx(() => {
            this.store.deleteSession(physScope);
            if (single) this.store.deleteSessionScope();
          });
        }
        return { value, result: cold, resumed: false, rotated: needsRotate };
      });
      if (outcome !== RETRY) return outcome;
    }
    return runStateless();
  }

  /**
   * 切换会话模式后清理另一模式遗留的滚动会话（single 下清理按作用域的旧会话，project 下清理共享会话；
   * 覆盖仍在首次冷启动中的在途锁），避免旧模式会话永久滞留在豆包侧边栏。
   * 只获取被清理作用域自身的锁、逐个释放，不与本次调用的锁嵌套；锁内二次核验当前模式防止热加载 TOCTOU 误删。
   */
  private async pruneForeignSessions(single: boolean, signal?: AbortSignal): Promise<void> {
    const isForeign = (sc: string) => (single ? sc !== SINGLE_SCOPE : sc === SINGLE_SCOPE);
    const foreignScopes = [
      ...new Set([...this.store.sessions().map((s) => s.scope), ...this.locks.keys()].filter(isForeign)),
    ];
    const expectedMode = single ? "single" : "project";
    for (const sc of foreignScopes) {
      await this.withScopeLock(sc, signal, async () => {
        if (this.cfg.context.session.mode !== expectedMode) return;
        const cur = this.store.session(sc);
        if (!cur) {
          if (sc === SINGLE_SCOPE) this.store.deleteSessionScope();
          return;
        }
        if (this.cfg.context.session.delete_rotated && cur.session_id) {
          await this.deleteCloudSession(cur.harness, cur.session_id);
        }
        this.store.tx(() => {
          this.store.deleteSession(cur.scope);
          if (cur.scope === SINGLE_SCOPE) this.store.deleteSessionScope();
        });
        log("info", "会话模式已切换，清理旧模式遗留的滚动会话", { scope: cur.scope, session_id: cur.session_id });
      });
    }
  }

  /** 重置单个或全部滚动会话（覆盖正在飞行中的首次冷启动锁；开启 delete_rotated 时同步删除云端会话） */
  async reset(scope?: string): Promise<{ count: number; deletedCloud: number }> {
    // single 模式下重置单个逻辑作用域（如项目被打回/静音）：递增代数防止在途/排队调用回写预热；
    // 若无独立物理会话与物理锁则仅清预热不删共享云端会话，否则（如刚切回 project 的过渡期）继续走下方物理会话重置
    if (
      scope &&
      scope !== SINGLE_SCOPE &&
      (this.cfg.context.session.mode === "single" || this.store.sessionScope(scope) || this.locks.has(SINGLE_SCOPE))
    ) {
      this.primeEpochs.set(scope, (this.primeEpochs.get(scope) ?? 0) + 1);
      if (!this.store.session(scope) && !this.locks.has(scope)) {
        return { count: this.store.deleteSessionScope(scope), deletedCloud: 0 };
      }
    }
    const scopes = scope
      ? this.store.session(scope) || this.locks.has(scope)
        ? [scope]
        : []
      : [...new Set([...this.store.sessions().map((s) => s.scope), ...this.locks.keys()])];
    let count = 0;
    let deletedCloud = 0;
    let clearedSingleScopes = false;
    for (const sc of scopes) {
      await this.withScopeLock(sc, undefined, async () => {
        const cur = this.store.session(sc);
        if (!cur) {
          if (sc === SINGLE_SCOPE) {
            this.store.deleteSessionScope();
            clearedSingleScopes = true;
          } else {
            this.store.deleteSessionScope(sc);
          }
          return;
        }
        if (this.cfg.context.session.delete_rotated && cur.session_id) {
          const del = await this.deleteCloudSession(cur.harness, cur.session_id);
          if (del.ok) deletedCloud++;
        }
        this.store.tx(() => {
          if (this.store.deleteSession(cur.scope)) count++;
          if (cur.scope === SINGLE_SCOPE) {
            this.store.deleteSessionScope();
            clearedSingleScopes = true;
          } else {
            this.store.deleteSessionScope(cur.scope);
          }
        });
      });
    }
    if ((!scope || scope === SINGLE_SCOPE) && !clearedSingleScopes && !this.store.session(SINGLE_SCOPE) && !this.locks.has(SINGLE_SCOPE)) {
      this.store.deleteSessionScope();
    }
    return { count, deletedCloud };
  }

  /** 返回当前持久化滚动会话的只读视图列表 */
  views(): CtxSessionView[] {
    const sCfg = this.cfg.context.session;
    return this.store.sessions().map((s) => ({
      scope: s.scope,
      kind: s.scope === SINGLE_SCOPE ? "single" : s.scope === BRAIN_GLOBAL_SCOPE ? "brain" : s.scope.startsWith("project:") ? "project" : "global",
      project_id: s.scope.startsWith("project:") ? s.scope.slice("project:".length) : "",
      title: s.title,
      harness: s.harness,
      session_id: s.session_id,
      turns: s.turns,
      max_turns: sCfg.max_turns,
      created: s.created,
      updated: s.updated,
      expires_at: s.created + sCfg.max_age_hours * HOUR,
    }));
  }
}

// ───────── 两层上下文渲染（Layer 1 全局概览 + Layer 2 项目上下文包） ─────────

const KIND_ZH: Record<string, string> = {
  ask_me: "别人在等我",
  my_commitment: "我答应过",
  risk: "风险",
  meeting_action: "会议行动项",
  todo: "待办",
  waiting_on: "我在等别人",
};

const KNW_ZH: Record<string, string> = {
  decision: "决策",
  conclusion: "结论",
  doc: "文档",
  howto: "排障/指南",
  fact: "事实",
};

const HEALTH_ZH: Record<string, string> = {
  ok: "正常",
  risk: "有风险",
  blocked: "阻塞",
  unknown: "未知",
};

/**
 * Layer 1（提示词轻量索引）：仅注入 1 行全局统计 + 紧凑活跃项目目录（无冗长 stage、无盲塞待办/冲突/近期知识），
 * 让 Brain 具备全局地图并按需通过 `pa context query` / `pa kb search` 拉取完整、未截断的相关数据。
 */
export function buildBrainIndex(store: ContextStore, views: ContextViews): string {
  const tops = activeTopProjects(store);
  const openAll = views.openItems();
  const openConflicts = store.conflicts("open").length;
  const totals = store.totals();

  const openByProj = new Map<string, number>();
  for (const it of openAll) {
    if (!it.project_id) continue;
    openByProj.set(it.project_id, (openByProj.get(it.project_id) ?? 0) + 1);
  }

  const projLines: string[] = [];
  for (const t of tops.slice(0, 15)) {
    const kids = store.children(t.id).filter((c) => c.status === "active" && !c.muted);
    let famOpen = openByProj.get(t.id) ?? 0;
    for (const c of kids) famOpen += openByProj.get(c.id) ?? 0;
    const meta = [
      t.aliases.length ? `别名:${t.aliases.slice(0, 3).join("/")}` : "",
      HEALTH_ZH[t.health] ?? t.health,
      `${famOpen}待办`,
    ]
      .filter(Boolean)
      .join("｜");
    const kidsText = kids.length
      ? `｜子项目：${kids
          .slice(0, 10)
          .map((c) => `${c.name}(${openByProj.get(c.id) ?? 0})`)
          .join("、")}${kids.length > 10 ? ` 等${kids.length}个` : ""}`
      : "";
    projLines.push(`- [${t.id}] ${t.name}（${meta}）${kidsText}`);
  }
  if (tops.length > 15) {
    projLines.push(`- …其余 ${tops.length - 15} 个活跃顶层项目，可用 \`pa context query projects\` 查看`);
  }

  const parts = [
    `统计：活跃项目 ${totals.projects}｜未关事项 ${totals.open_items}｜知识 ${totals.knowledge}｜联系人 ${totals.people}｜未解冲突 ${openConflicts}`,
    "活跃项目：",
    projLines.length ? projLines.join("\n") : "（暂无活跃项目）",
  ];
  return truncate(parts.join("\n"), 1600);
}

/** Layer 1（完整全局工作图谱概览）：供 CLI `pa context query overview` 按需查看 */
export function buildGlobalOverview(store: ContextStore, views: ContextViews, tz: string): string {
  const tops = activeTopProjects(store);
  const openAll = views.openItems();
  const conflicts = store.conflicts("open");
  const knowledge = store.knowledge({ limit: 15 });
  const totals = store.totals();

  const projLines: string[] = [];
  for (const t of tops.slice(0, 15)) {
    const kids = store.children(t.id).filter((c) => c.status === "active" && !c.muted);
    const famIds = new Set([t.id, ...kids.map((c) => c.id)]);
    const famOpen = openAll.filter((i) => famIds.has(i.project_id)).length;
    projLines.push(
      `- [${t.id}] ${t.name}｜状态:${HEALTH_ZH[t.health] ?? t.health}｜未关事项:${famOpen}${t.stage ? `｜阶段:${truncateLine(t.stage, 50)}` : ""}${t.aliases.length ? `（别名:${t.aliases.slice(0, 3).join("、")}）` : ""}`,
    );
    for (const c of kids.slice(0, 12)) {
      const cOpen = openAll.filter((i) => i.project_id === c.id).length;
      projLines.push(`  - [${c.id}] ${c.name}｜未关:${cOpen}${c.stage ? `｜${truncateLine(c.stage, 40)}` : ""}`);
    }
  }

  const focusLines = openAll
    .filter((i) => !i.needs_review)
    .slice(0, 8)
    .map(
      (i) =>
        `- [${i.id}] 【${KIND_ZH[i.kind] ?? i.kind}】${truncateLine(i.title, 70)}${i.project_name ? `｜项目:${i.project_name}` : ""}${i.counterpart ? `｜对方:${i.counterpart}` : ""}${i.due ? `｜截止:${fmtDate(i.due, tz)}` : ""}`,
    );

  const conflictLines = conflicts
    .slice(0, 8)
    .map((c) => `- [${c.id}] ${truncateLine(c.topic, 60)}（${store.project(c.project_id)?.name ?? "全局"}）`);

  const knwLines = knowledge.slice(0, 12).map((k) => {
    const pName = store.project(k.project_id)?.name ?? "全局";
    return `- [${k.id}] 【${KNW_ZH[k.kind] ?? k.kind}】${truncateLine(k.title, 60)}（${pName}）${k.content ? `：${truncateLine(k.content, 90)}` : ""}`;
  });

  const parts = [
    `全局图谱统计：活跃项目 ${totals.projects} 个，未关闭事项 ${totals.open_items} 件，知识沉淀 ${totals.knowledge} 条，联系人 ${totals.people} 人，未解决冲突 ${conflicts.length} 项。`,
    "",
    "### 活跃项目树（顶层 / 子项目）",
    projLines.length ? projLines.join("\n") : "（暂无活跃项目）",
    "",
    "### 今日最需关注的事项（前 8 项）",
    focusLines.length ? focusLines.join("\n") : "（暂无）",
  ];
  if (conflictLines.length) {
    parts.push("", "### 未解决冲突", conflictLines.join("\n"));
  }
  if (knwLines.length) {
    parts.push("", "### 近期全局知识与决策（最近 12 条）", knwLines.join("\n"));
  }
  return truncate(parts.join("\n"), 4500);
}

export interface ProjectPackOpts {
  /** 回溯天数（知识/动态），默认 14 天 */
  days?: number;
  /** 最多纳入未关事项数，默认 35 */
  maxItems?: number;
  /** 最多纳入知识条数，默认 20 */
  maxKnowledge?: number;
  /** 最多纳入动态条数，默认 15 */
  maxUpdates?: number;
  /** 是否附带关联会话列表与近期关键证据（前台深度问答用） */
  includeEvidence?: boolean;
  /** 最大总字符数，默认 6000 */
  maxChars?: number;
}

/**
 * Layer 2：项目级完整上下文包（聚合顶层项目及其全部活跃子项目的跨群事项、知识、动态、冲突与联系人）。
 * 同时服务于：
 *   1) 后台 Understander 冷启动（彻底补齐跨群盲区）
 *   2) 前台 Layer 1 路由命中项目时的深度问答 / 推进建议
 *   3) CLI `pa context query project <key>`
 */
export function buildProjectContextPack(
  store: ContextStore,
  rootProjectId: string,
  tz: string,
  opts: ProjectPackOpts = {},
): string {
  const root = store.project(rootProjectId);
  if (!root) return "";
  const top = root.parent_id ? (store.project(root.parent_id) ?? root) : root;
  const kids = store.children(top.id).filter((c) => c.status === "active" && !c.muted);
  const famIds = [top.id, ...kids.map((c) => c.id)];
  const famSet = new Set(famIds);
  const projName = (pid: string) => store.project(pid)?.name ?? top.name;

  const days = opts.days ?? 14;
  const since = Date.now() - days * DAY;
  const maxItems = opts.maxItems ?? 35;
  const maxKnowledge = opts.maxKnowledge ?? 20;
  const maxUpdates = opts.maxUpdates ?? 15;

  const items: ItemRow[] = famIds
    .flatMap((pid) => store.items({ project_id: pid, status: ["open", "snoozed"], limit: 300 }))
    .filter((i) => !i.meta.legacy)
    .sort((a, b) => {
      const pOrder = (p: string) => (p === "high" ? 0 : p === "medium" ? 1 : 2);
      return pOrder(a.priority) - pOrder(b.priority) || b.last_seen - a.last_seen;
    })
    .slice(0, maxItems);

  const knowledge = famIds
    .flatMap((pid) => store.knowledge({ project_id: pid, limit: 100 }))
    .sort((a, b) => b.updated - a.updated)
    .slice(0, maxKnowledge);

  const updates = famIds
    .flatMap((pid) => store.updates({ project_id: pid, since, limit: 60 }))
    .sort((a, b) => b.time - a.time)
    .slice(0, maxUpdates);

  const conflicts = store.conflicts("open").filter((c) => famSet.has(c.project_id));
  const people = store
    .people()
    .filter((p) => p.projects.some((pid) => famSet.has(pid)))
    .slice(0, 20);

  const parts: string[] = [
    `## 项目上下文：${top.name} [${top.id}]`,
    [
      `健康度：${HEALTH_ZH[top.health] ?? top.health}`,
      top.my_role && `我的角色：${top.my_role}`,
      top.stage && `当前阶段：${truncateLine(top.stage, 120)}`,
      top.aliases.length && `别名：${top.aliases.join("、")}`,
    ]
      .filter(Boolean)
      .join(" ｜ "),
  ];
  if (top.description) parts.push(`简介：${truncateLine(top.description, 300)}`);

  if (kids.length) {
    parts.push(
      "",
      "### 子项目",
      ...kids.map((c) => `- [${c.id}] ${c.name}｜${HEALTH_ZH[c.health] ?? c.health}${c.stage ? `｜${truncateLine(c.stage, 60)}` : ""}`),
    );
  }

  parts.push(
    "",
    `### 项目未关闭事项（${items.length} 条）`,
    ...(items.length
      ? items.map(
          (i) =>
            `- [${i.id}] 【${KIND_ZH[i.kind] ?? i.kind}｜${i.priority}】${truncateLine(i.title, 80)}｜归属:${projName(i.project_id)}${i.counterpart ? `｜对方:${i.counterpart}` : ""}${i.due ? `｜截止:${fmtDate(i.due, tz)}` : ""}${i.next_step ? `｜下一步:${truncateLine(i.next_step, 50)}` : ""}`,
        )
      : ["（无）"]),
  );

  parts.push(
    "",
    `### 项目知识与结论（${knowledge.length} 条）`,
    ...(knowledge.length
      ? knowledge.map(
          (k) =>
            `- [${k.id}] 【${KNW_ZH[k.kind] ?? k.kind}】${truncateLine(k.title, 70)}（${projName(k.project_id)}，${fmtDate(k.updated, tz)}）${k.content ? `：${truncateLine(k.content, 160)}` : ""}`,
        )
      : ["（暂无）"]),
  );

  if (updates.length) {
    parts.push(
      "",
      `### 近 ${days} 天项目动态（${updates.length} 条）`,
      ...updates.map((u) => `- ${fmtShort(u.time, tz)}（${projName(u.project_id)}）：${truncateLine(u.summary, 140)}`),
    );
  }

  if (conflicts.length) {
    parts.push(
      "",
      `### 未解决冲突（${conflicts.length} 项）`,
      ...conflicts.map((c) => {
        const claims = c.claims.slice(0, 3).map((cl, idx) => `说法${idx + 1}: ${truncateLine(cl.claim, 60)}`).join("；");
        return `- [${c.id}] ${c.topic}（${projName(c.project_id)}）— ${claims}`;
      }),
    );
  }

  if (people.length) {
    parts.push(
      "",
      `### 核心联系人`,
      people.map((p) => `${p.name}${p.relation ? `（${p.relation}）` : ""}`).join("、"),
    );
  }

  if (opts.includeEvidence) {
    const quotes: string[] = [];
    const seenObs = new Set<string>();
    for (const it of items.slice(0, 10)) {
      const ev = store.evidence("item", it.id, 1)[0];
      if (!ev || seenObs.has(ev.obs_id)) continue;
      seenObs.add(ev.obs_id);
      const o = store.obs(ev.obs_id);
      if (!o) continue;
      quotes.push(`- ${fmtShort(o.time, tz)} ${o.conv_name || o.conv} · ${o.is_me ? "我" : o.actor_name || o.actor_id}：${truncateLine(ev.quote || o.text, 100)}`);
    }
    if (quotes.length) {
      parts.push("", "### 近期关键跨群证据摘录", ...quotes.slice(0, 8));
    }
  }

  return truncate(parts.join("\n"), opts.maxChars ?? 6000);
}

/** 为后台 Understander 冷启动构建精简的项目跨群背景（知识 + 动态 + 联系人，不重复列出未关事项因为事项区已有） */
export function buildUnderstandProjectMemory(store: ContextStore, rootProjectId: string, tz: string): string {
  const top = store.project(rootProjectId);
  if (!top) return "（全局范围）";
  const famIds = projectFamilyIds(store, top.id);
  const projName = (pid: string) => store.project(pid)?.name ?? top.name;
  const since = Date.now() - 14 * DAY;

  const knowledge = famIds
    .flatMap((pid) => store.knowledge({ project_id: pid, limit: 60 }))
    .sort((a, b) => b.updated - a.updated)
    .slice(0, 15);
  const updates = famIds
    .flatMap((pid) => store.updates({ project_id: pid, since, limit: 40 }))
    .sort((a, b) => b.time - a.time)
    .slice(0, 10);

  const lines: string[] = [`当前聚焦顶层项目：${top.name} [${top.id}]${top.stage ? `（${truncateLine(top.stage, 40)}）` : ""}`];
  if (knowledge.length) {
    lines.push("已有跨群知识/结论：");
    for (const k of knowledge) {
      lines.push(`- 【${KNW_ZH[k.kind] ?? k.kind}】${truncateLine(k.title, 60)}（${projName(k.project_id)}）${k.content ? `：${truncateLine(k.content, 100)}` : ""}`);
    }
  }
  if (updates.length) {
    lines.push("近 14 天重要动态：");
    for (const u of updates) {
      lines.push(`- ${fmtShort(u.time, tz)}（${projName(u.project_id)}）：${truncateLine(u.summary, 100)}`);
    }
  }
  if (lines.length === 1) lines.push("（暂无历史跨群知识或近期动态）");
  return truncate(lines.join("\n"), 3200);
}

// ───────── 统一只读查询入口（供 Layer 1 Brain 工具与 CLI 使用） ─────────

export interface ContextQueryArgs {
  kind: "overview" | "projects" | "project" | "items" | "knowledge" | "updates" | "people" | "conflicts" | "convs" | "sessions";
  key?: string;
  project?: string;
  q?: string;
  status?: string;
  tier?: CtxConvTier | "all";
  days?: number;
  limit?: number;
  legacy?: boolean;
}

/** 格式化只读查询结果（同时返回结构化数据与可读文本，供 CLI `--json` 和 Brain 工具共用） */
export function runContextQuery(
  store: ContextStore,
  views: ContextViews,
  focus: FocusManager,
  sessions: SessionManager,
  tz: string,
  args: ContextQueryArgs,
): { text: string; data: unknown } {
  views.clearCache();
  const resolveProjectFilter = (key?: string): { provided: boolean; project?: ProjectRow } => {
    const trimmed = key?.trim() ?? "";
    if (!trimmed) return { provided: false };
    return { provided: true, project: store.findProject(trimmed) ?? matchUniqueProjectByText(store, trimmed) };
  };
  const clampLimit = (fallback: number) => {
    const raw = args.limit;
    if (raw === undefined || !Number.isFinite(raw)) return fallback;
    return Math.max(1, Math.min(500, Math.floor(raw)));
  };
  const clampDays = (fallback: number) => {
    const raw = args.days;
    if (raw === undefined || !Number.isFinite(raw)) return fallback;
    return Math.max(1, Math.min(365, Math.floor(raw)));
  };

  switch (args.kind) {
    case "overview": {
      const text = buildGlobalOverview(store, views, tz);
      return { text, data: { overview: text, totals: store.totals() } };
    }
    case "projects": {
      const list = views.projects(!!args.legacy);
      const q = args.q?.trim().toLowerCase();
      const filtered = q
        ? list.filter((p) => {
            const aliases = store.project(p.id)?.aliases ?? [];
            return `${p.name} ${p.stage} ${p.description} ${aliases.join(" ")}`.toLowerCase().includes(q);
          })
        : list;
      const sliced = filtered.slice(0, clampLimit(50));
      const text = sliced.length
        ? sliced
            .map((p) => `- [${p.id}] ${p.parent_id ? "  ↳ " : ""}${p.name}｜${p.status}${p.muted ? "(静音)" : ""}｜未关:${p.open_items}｜阶段:${p.stage || "-"}`)
            .join("\n")
        : "（无匹配项目）";
      return { text, data: sliced };
    }
    case "project": {
      const target = args.key?.trim() || args.project?.trim() || "";
      if (!target) return { text: "请指定项目名称或 ID", data: null };
      const p = store.findProject(target) ?? matchUniqueProjectByText(store, target);
      if (!p) return { text: `未找到项目：${target}`, data: null };
      const rootId = p.parent_id || p.id;
      const pack = buildProjectContextPack(store, rootId, tz, { days: clampDays(14), includeEvidence: true, maxChars: 8000 });
      return { text: pack, data: views.projectDetail(rootId) };
    }
    case "items": {
      const pf = resolveProjectFilter(args.project);
      if (pf.provided && !pf.project) return { text: `未找到项目：${args.project}`, data: [] };
      const fam = pf.project ? new Set(pf.project.parent_id ? [pf.project.id] : projectFamilyIds(store, pf.project.id)) : undefined;
      let list: CtxItemView[];
      if (!args.status || args.status === "open") {
        list = views.openItems();
      } else {
        const st = args.status === "all" ? undefined : ([args.status] as CtxItemStatus[]);
        list = store.items({ status: st, limit: 1000 }).map((i) => views.itemView(i));
      }
      if (fam) list = list.filter((i) => fam.has(i.project_id));
      if (args.q?.trim()) {
        const q = args.q.trim().toLowerCase();
        list = list.filter((i) => `${i.title} ${i.counterpart} ${i.project_name} ${i.next_step}`.toLowerCase().includes(q));
      }
      const sliced = list.slice(0, clampLimit(40));
      const text = sliced.length
        ? sliced
            .map(
              (i) =>
                `- [${i.id}] 【${KIND_ZH[i.kind] ?? i.kind}｜${i.priority}｜${i.status}】${i.title}${i.project_name ? `｜项目:${i.project_name}` : ""}${i.counterpart ? `｜对方:${i.counterpart}` : ""}${i.due ? `｜截止:${fmtDate(i.due, tz)}` : ""}`,
            )
            .join("\n")
        : "（无匹配事项）";
      return { text, data: sliced };
    }
    case "knowledge": {
      const pf = resolveProjectFilter(args.project);
      if (pf.provided && !pf.project) return { text: `未找到项目：${args.project}`, data: [] };
      const fam = pf.project ? new Set(pf.project.parent_id ? [pf.project.id] : projectFamilyIds(store, pf.project.id)) : undefined;
      let list = store.knowledge({ q: args.q, limit: 300 }).map((k) => views.knowledgeView(k));
      if (fam) list = list.filter((k) => fam.has(k.project_id));
      const sliced = list.slice(0, clampLimit(40));
      const text = sliced.length
        ? sliced
            .map(
              (k) =>
                `- [${k.id}] 【${KNW_ZH[k.kind] ?? k.kind}】${k.title}（${k.project_name || "全局"}，${fmtDate(k.updated, tz)}）${k.content ? `\n  ${truncateLine(k.content, 240)}` : ""}`,
            )
            .join("\n")
        : "（无匹配知识）";
      return { text, data: sliced };
    }
    case "updates": {
      const pf = resolveProjectFilter(args.project);
      if (pf.provided && !pf.project) return { text: `未找到项目：${args.project}`, data: [] };
      const fam = pf.project ? new Set(pf.project.parent_id ? [pf.project.id] : projectFamilyIds(store, pf.project.id)) : undefined;
      const since = Date.now() - clampDays(14) * DAY;
      let list = store.updates({ since, limit: 300 }).map((u) => views.updateView(u));
      if (fam) list = list.filter((u) => fam.has(u.project_id));
      if (args.q?.trim()) {
        const q = args.q.trim().toLowerCase();
        list = list.filter((u) => `${u.summary} ${u.project_name}`.toLowerCase().includes(q));
      }
      const sliced = list.slice(0, clampLimit(40));
      const text = sliced.length
        ? sliced.map((u) => `- ${fmtShort(u.time, tz)}（${u.project_name || "全局"}）：${u.summary}`).join("\n")
        : "（无匹配动态）";
      return { text, data: sliced };
    }
    case "people": {
      const pf = resolveProjectFilter(args.project);
      if (pf.provided && !pf.project) return { text: `未找到项目：${args.project}`, data: [] };
      const famNames = pf.project
        ? new Set((pf.project.parent_id ? [pf.project.id] : projectFamilyIds(store, pf.project.id)).map((id) => store.project(id)?.name ?? ""))
        : undefined;
      let list = views.people();
      if (famNames) list = list.filter((x) => x.projects.some((n) => famNames.has(n)));
      if (args.q?.trim()) {
        const q = args.q.trim().toLowerCase();
        list = list.filter((x) => `${x.name} ${x.relation} ${x.projects.join(" ")}`.toLowerCase().includes(q));
      }
      const sliced = list.slice(0, clampLimit(40));
      const text = sliced.length
        ? sliced.map((x) => `- ${x.name}${x.relation ? `（${x.relation}）` : ""}｜项目:${x.projects.join("、") || "-"}｜未关事项:${x.open_items}`).join("\n")
        : "（无匹配联系人）";
      return { text, data: sliced };
    }
    case "conflicts": {
      const pf = resolveProjectFilter(args.project);
      if (pf.provided && !pf.project) return { text: `未找到项目：${args.project}`, data: [] };
      const fam = pf.project ? new Set(pf.project.parent_id ? [pf.project.id] : projectFamilyIds(store, pf.project.id)) : undefined;
      const st = args.status === "resolved" ? "resolved" : args.status === "all" ? undefined : "open";
      let list = store.conflicts(st).map((c) => views.conflictView(c));
      if (fam) list = list.filter((c) => fam.has(c.project_id));
      const sliced = list.slice(0, clampLimit(30));
      const text = sliced.length
        ? sliced
            .map((c) => `- [${c.id}] (${c.status}) ${c.topic}（${c.project_name || "全局"}）${c.resolution ? ` => 结论:${c.resolution}` : ""}`)
            .join("\n")
        : "（无冲突）";
      return { text, data: sliced };
    }
    case "convs": {
      let list = focus.listConvs({ tier: args.tier ?? "all" });
      if (args.q?.trim()) {
        const q = args.q.trim().toLowerCase();
        list = list.filter((c) => `${c.name} ${c.conv} ${c.active_projects.join(" ")}`.toLowerCase().includes(q));
      }
      const sliced = list.slice(0, clampLimit(40));
      const text = sliced.length
        ? sliced
            .map(
              (c) =>
                `- [${c.conv}] ${c.name}｜分级:${c.tier}${c.override !== "auto" ? `(手动:${c.override})` : ""}｜项目:${c.active_projects.join("、") || "-"}｜未关:${c.open_items}`,
            )
            .join("\n")
        : "（无匹配会话）";
      return { text, data: sliced };
    }
    case "sessions": {
      const list = sessions.views();
      const text = list.length
        ? list
            .map(
              (s) =>
                `- [${s.scope}] ${s.title}｜harness:${s.harness}｜轮数:${s.turns}/${s.max_turns}｜session:${s.session_id.slice(0, 12)}｜更新:${fmtShort(s.updated, tz)}`,
            )
            .join("\n")
        : "（当前无活跃滚动会话）";
      return { text, data: list };
    }
  }
}
