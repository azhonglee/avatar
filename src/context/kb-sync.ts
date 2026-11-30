import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { App } from "../app.ts";
import { formatWikiSourceDoc, lstatOrUndefined, resolveSafeManagedDir } from "../llm-wiki.ts";
import { errMsg, log, truncate } from "../util.ts";
import { activeTopProjects, projectFamilyIds } from "./brain.ts";
import {
  isKnowledgeSnapshotActive,
  isPersonalWebOnlyEvidence,
  type ContextStore,
  type EvidenceRow,
  type KnowledgeRow,
  type ProjectRow,
  type UpdateRow,
} from "./store.ts";

export { isPersonalWebOnlyEvidence };

/**
 * 将 Avatar 工作图谱（Working Context）中沉淀的高置信度知识/决策与项目动态，
 * 按细粒度拆分为确定性 Markdown 源文档写入 LLM Wiki `raw/sources/<source_subdir>/`：
 *   - `knowledge/project-<topSafeId>.md`：顶层项目概览 + 子项目索引 + 顶层直属知识；
 *   - `knowledge/project-<topSafeId>_sub_<subSafeId>.md`：各活跃子项目独立知识文档（单文件小，改动只重编织该子项目）；
 *   - `knowledge/global.md`：无项目归属与活跃系统项目保底知识；
 *   - `updates/project-<topSafeId>-<YYYY-Www>.md`：按 ISO 周解耦的项目动态（过往历史周归档不变更，不惊动知识正文）。
 *
 * 来源边界：
 *   - 仅来自 feishu-gateway（personal_web）实时通道且未被 lark-cli 定时采集确认的消息不用于更新知识库；
 *   - 手工/命令写入、会议妙记、文档、lark-cli 定时拉取的飞书 IM（含已跨通道回填 open_message_id 确认的消息）正常同步。
 *
 * 维护节奏：
 *   - 自动后台同步按 `kb.llm_wiki.rescan_cooldown_min` 冷却攒批，冷却窗口内一并延后源文档落盘与 `sources/rescan`
 *     （避免 LLM Wiki 开启 Source Watch 时因高频改写 `raw/sources/` 反复触发重编织与队列积压）；
 *   - 冷却期内 Avatar 本地 SQLite 工作图谱始终保持实时；手动 `kb.sync`（`forceRescan: true`）或冷却到期后统一批量落盘并触发一次 `rescan`。
 *   - 并发控制：按 app.store 串行化并合并（coalesce）并发触发，避免早启动的旧快照反写覆盖新快照。
 */

export interface KbSyncReport {
  skipped: boolean;
  reason?: string;
  project_name?: string;
  written: string[];
  unchanged: number;
  removed: number;
  rescanned: boolean;
  rescan_deferred?: boolean;
}

const DAY = 86_400_000;
const CLEAN_FILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const KNW_LABEL: Record<KnowledgeRow["kind"], string> = {
  decision: "决策",
  conclusion: "结论",
  doc: "文档",
  howto: "排障/指南",
  fact: "事实",
};

const fmtIsoDate = (ms: number, tz: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));

const fmtDate = (ms: number, tz: string) =>
  new Intl.DateTimeFormat("zh-CN", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));

const fmtShort = (ms: number, tz: string) =>
  new Intl.DateTimeFormat("zh-CN", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(ms));

/**
 * 将项目 / 子项目 ID 编码为确定性短文件名段（严格属于 `[A-Za-z0-9_-]`、长度 <= maxLen、无 `--` 且不含 `_sub_`）：
 *   - 标准短 ID（如 `prj_30a80032-e7a`、`sys_meego_...`）保持原样；
 *   - 超长 ID、含 `.`/中文/特殊字符、或含 `_sub_`/`--` 的 ID 截断前缀并拼接 8 位 sha256 哈希，
 *     保证拼出 `project-<top>_sub_<sub>`（<= 65 <= 72）和 `project-<top>-<YYYY-Www>`（<= 45 <= 72）绝不触发二次截断、碰撞或漏清理。
 */
export function safeProjectFileId(id: string, fallback: string, maxLen = 28): string {
  const trimmed = id.trim();
  if (!trimmed) return fallback;
  if (
    trimmed.length <= maxLen &&
    CLEAN_FILE_ID_RE.test(trimmed) &&
    !trimmed.includes("_sub_") &&
    !trimmed.includes("--") &&
    !trimmed.endsWith("-")
  ) {
    return trimmed;
  }
  const hash = createHash("sha256").update(trimmed).digest("hex").slice(0, 8);
  let prefixRaw = trimmed.replace(/[^A-Za-z0-9_-]+/g, "-");
  while (prefixRaw.includes("_sub_")) prefixRaw = prefixRaw.replace(/_sub_/g, "_");
  prefixRaw = prefixRaw.replace(/-+/g, "-").replace(/^[-_]+|[-_]+$/g, "");
  const prefixMax = Math.max(1, maxLen - 9);
  const prefix = (prefixRaw || fallback).slice(0, prefixMax).replace(/[-_]+$/g, "") || fallback.slice(0, prefixMax);
  return `${prefix}_${hash}`;
}

function isoWeekKeyFromUtcDate(d: Date): string {
  const copy = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = copy.getUTCDay() || 7;
  copy.setUTCDate(copy.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(copy.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((copy.getTime() - yearStart.getTime()) / DAY + 1) / 7);
  return `${copy.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** 按 owner.timezone 计算 ISO-8601 周标识（例如 2026-W49，周一为一周第一天）。 */
export function isoWeekKey(ms: number, tz: string): string {
  const [y, m, d] = fmtIsoDate(ms, tz).split("-").map(Number);
  return isoWeekKeyFromUtcDate(new Date(Date.UTC(y, m - 1, d)));
}

/** 返回当前周与上一周的 ISO 周键（基于本地日历 Y-M-D 转纯 UTC 减 7 天，避免夏令时拨快导致跳周误删历史归档）。 */
export function activeIsoWeekKeys(nowMs: number, tz: string): Set<string> {
  const [y, m, d] = fmtIsoDate(nowMs, tz).split("-").map(Number);
  const cur = new Date(Date.UTC(y, m - 1, d));
  const prev = new Date(Date.UTC(y, m - 1, d - 7));
  return new Set([isoWeekKeyFromUtcDate(cur), isoWeekKeyFromUtcDate(prev)]);
}

function cooldownMsOf(cooldownMin: number): number {
  return Number.isFinite(cooldownMin) ? Math.max(0, cooldownMin) * 60_000 : 0;
}

function isCooldownReady(lastRescanAt: number, now: number, cooldownMs: number): boolean {
  return cooldownMs === 0 || !Number.isFinite(lastRescanAt) || lastRescanAt <= 0 || lastRescanAt > now || now - lastRescanAt >= cooldownMs;
}

const KV_RESCAN_PENDING_PREFIX = "kb.llm_wiki.rescan_pending.";
const KV_SYNC_DEFERRED_PREFIX = "kb.llm_wiki.sync_deferred.";
const KV_LAST_RESCAN_PREFIX = "kb.llm_wiki.last_rescan_at.";

function likePrefix(prefix: string): string {
  return `${prefix.replace(/[\\%_]/g, "\\$&")}%`;
}

/**
 * 判定某条工作图谱实体（知识 / 动态 / 事项）是否允许写入外部知识库，并返回可渲染的非 feishu-gateway 独占证据：
 *   - 人工/命令显式写入的知识（`kb_manual = true`）：始终允许同步，但渲染时仍过滤掉纯 feishu-gateway 证据；
 *   - 0 条证据（手工/命令写入或无证据记录）：允许同步；
 *   - 存在至少 1 条非 feishu-gateway 独占证据（lark-cli IM / 已获 lark-cli 确认的 pw:* / 妙记 / 文档 / Meego / 飞书任务）：允许同步；
 *   - 全部证据均仅来自未确认的 feishu-gateway：不更新外部知识库。
 */
export function kbSyncEvidence(
  store: ContextStore,
  entity: "item" | "knowledge" | "update",
  entityId: string,
): { eligible: boolean; evidence: EvidenceRow[] } {
  const evs = store.allEvidence(entity, entityId);
  const allowed = evs.filter((e) => !isPersonalWebOnlyEvidence(store, e.obs_id));
  if (entity === "knowledge") {
    const k = store.knowledgeById(entityId);
    if (k?.kb_snapshot && isKnowledgeSnapshotActive(store, k.kb_snapshot) && k.kb_snapshot.eligible === false) {
      return { eligible: false, evidence: [] };
    }
    if (k?.kb_manual) return { eligible: true, evidence: allowed };
  }
  if (!evs.length) return { eligible: true, evidence: [] };
  return { eligible: allowed.length > 0, evidence: allowed };
}

export function isKbSyncEligibleEntity(store: ContextStore, entity: "item" | "knowledge" | "update", entityId: string): boolean {
  return kbSyncEvidence(store, entity, entityId).eligible;
}

/**
 * 解析单条知识在外部知识库同步时的有效版本与可渲染证据：
 *   - 若存在尚未解冻的 `kb_snapshot`（被纯 feishu-gateway 观测覆写前冻结的已确认版本），则回退渲染快照内容与快照置信度；
 *   - 若冻结快照标记 `eligible === false`（覆写前原知识同样未获确认），在最新覆写观测获确认前整条跳过；
 *   - 当覆写观测随后获 lark-cli 确认时，快照自动解冻并同步最新正文。
 */
export function resolveKnowledgeForKb(
  store: ContextStore,
  k: KnowledgeRow,
  minConf: number,
): { row: KnowledgeRow; evidence: EvidenceRow[] } | undefined {
  const activeSnap = k.kb_snapshot && isKnowledgeSnapshotActive(store, k.kb_snapshot) ? k.kb_snapshot : null;
  if (activeSnap?.eligible === false) return undefined;
  const evs = store.allEvidence("knowledge", k.id);
  const allowed = evs.filter((e) => !isPersonalWebOnlyEvidence(store, e.obs_id));
  const eligible = k.kb_manual || evs.length === 0 || allowed.length > 0;
  if (!eligible) return undefined;
  const effective: KnowledgeRow = activeSnap
    ? {
        ...k,
        kind: activeSnap.kind,
        title: activeSnap.title,
        content: activeSnap.content,
        confidence: activeSnap.confidence,
        updated: activeSnap.updated,
      }
    : k;
  if (effective.confidence < minConf) return undefined;
  return { row: effective, evidence: allowed };
}

function renderKnowledgeEntry(
  store: ContextStore,
  k: KnowledgeRow,
  tz: string,
  projectLabel?: string,
  prefilteredEvs?: EvidenceRow[],
): string[] {
  const lines: string[] = [
    `### 【${KNW_LABEL[k.kind] ?? k.kind}】${k.title}`,
    `- 更新日期：${fmtDate(k.updated, tz)}${projectLabel ? ` ｜ 归属：${projectLabel}` : ""} ｜ ID：\`${k.id}\``,
  ];
  if (k.content.trim()) {
    lines.push("", k.content.trim());
  }
  const evs = (prefilteredEvs ?? kbSyncEvidence(store, "knowledge", k.id).evidence).slice(0, 3);
  if (evs.length) {
    const quotes = evs
      .map((e) => {
        const o = store.obs(e.obs_id);
        const who = o ? (o.is_me ? "我" : o.actor_name || o.actor_id) : "";
        const where = o?.conv_name || "";
        const q = truncate((e.quote || o?.text || "").replace(/\s+/g, " "), 100);
        if (!q) return "";
        return `  - ${[where, who].filter(Boolean).join(" · ")}${where || who ? "：" : ""}${q}`;
      })
      .filter(Boolean);
    if (quotes.length) lines.push("- 来源证据：", ...quotes);
  }
  lines.push("");
  return lines;
}

function renderProjectOverviewDigest(
  store: ContextStore,
  top: ProjectRow,
  topSafeId: string,
  children: ProjectRow[],
  directEntries: KnowledgeRow[],
  evidenceByKnowledge: ReadonlyMap<string, EvidenceRow[]>,
  tz: string,
): { filename: string; content: string } {
  // 使用天级日期且以知识条目更新时间为主，避免理解周期仅触碰 project.updated 毫秒戳导致无意义重写
  const latestMs = directEntries.length ? Math.max(...directEntries.map((k) => k.updated || 0)) : top.updated || 0;
  const body: string[] = [];
  const metaParts = [
    `项目 ID：\`${top.id}\``,
    top.my_role && `我的角色：${top.my_role}`,
    top.stage && `当前阶段：${top.stage}`,
    top.aliases.length && `别名：${top.aliases.join("、")}`,
  ].filter(Boolean);
  body.push(metaParts.join(" ｜ "));
  if (top.description.trim()) body.push("", top.description.trim());

  if (children.length) {
    body.push("", "## 子项目", ...children.map((c) => `- **${c.name}**（\`${c.id}\`）${c.stage ? `：${c.stage}` : ""}`));
  }

  if (directEntries.length) {
    body.push("", `## 顶层知识、决策与结论（${directEntries.length} 条）`, "");
    for (const k of directEntries) {
      body.push(...renderKnowledgeEntry(store, k, tz, undefined, evidenceByKnowledge.get(k.id)));
    }
  }

  const content = formatWikiSourceDoc(
    {
      title: `${top.name} · 项目概览与直属知识`,
      category: "knowledge",
      project: top.name,
      updated: latestMs ? fmtIsoDate(latestMs, tz) : "1970-01-01",
      extra: { avatar_project_id: top.id },
    },
    body.join("\n"),
  );
  return { filename: `project-${topSafeId}`, content };
}

function renderSubprojectDigest(
  store: ContextStore,
  top: ProjectRow,
  topSafeId: string,
  sub: ProjectRow,
  entries: KnowledgeRow[],
  evidenceByKnowledge: ReadonlyMap<string, EvidenceRow[]>,
  tz: string,
): { filename: string; content: string } {
  const subSafeId = safeProjectFileId(sub.id, "sub", 24);
  const latestMs = entries.length ? Math.max(...entries.map((k) => k.updated || 0)) : sub.updated || 0;
  const body: string[] = [];
  const metaParts = [
    `子项目 ID：\`${sub.id}\``,
    `上级项目：${top.name}（\`${top.id}\`）`,
    sub.my_role && `我的角色：${sub.my_role}`,
    sub.stage && `当前阶段：${sub.stage}`,
    sub.aliases.length && `别名：${sub.aliases.join("、")}`,
  ].filter(Boolean);
  body.push(metaParts.join(" ｜ "));
  if (sub.description.trim()) body.push("", sub.description.trim());

  body.push("", `## 知识、决策与结论（${entries.length} 条）`, "");
  for (const k of entries) {
    body.push(...renderKnowledgeEntry(store, k, tz, undefined, evidenceByKnowledge.get(k.id)));
  }

  const content = formatWikiSourceDoc(
    {
      title: `${top.name} · ${sub.name} · 知识与决策`,
      category: "knowledge",
      project: top.name,
      updated: latestMs ? fmtIsoDate(latestMs, tz) : "1970-01-01",
      extra: { avatar_project_id: top.id, avatar_subproject_id: sub.id, subproject: sub.name },
    },
    body.join("\n"),
  );
  return {
    filename: `project-${topSafeId}_sub_${subSafeId}`,
    content,
  };
}

function renderWeeklyUpdatesDigest(
  store: ContextStore,
  top: ProjectRow,
  topSafeId: string,
  weekKey: string,
  updates: UpdateRow[],
  tz: string,
): { filename: string; content: string } {
  const projName = (pid: string) => store.project(pid)?.name ?? top.name;
  const latestMs = Math.max(0, ...updates.map((u) => u.time || 0));
  const body: string[] = [
    `项目：${top.name}（\`${top.id}\`） ｜ 周期：${weekKey} ｜ 共 ${updates.length} 条动态`,
    "",
    "## 项目动态",
    "",
  ];
  for (const u of updates) {
    const label = u.project_id && u.project_id !== top.id ? `（${projName(u.project_id)}）` : "";
    body.push(`- ${fmtShort(u.time, tz)}${label}：${u.summary}`);
  }
  const content = formatWikiSourceDoc(
    {
      title: `${top.name} · 项目动态（${weekKey}）`,
      category: "updates",
      project: top.name,
      updated: latestMs ? fmtIsoDate(latestMs, tz) : "1970-01-01",
      extra: { avatar_project_id: top.id, week: weekKey },
    },
    body.join("\n"),
  );
  return {
    filename: `project-${topSafeId}-${weekKey}`,
    content,
  };
}

function renderGlobalDigest(
  store: ContextStore,
  entries: KnowledgeRow[],
  evidenceByKnowledge: ReadonlyMap<string, EvidenceRow[]>,
  tz: string,
): { filename: string; content: string } {
  const latestMs = Math.max(0, ...entries.map((k) => k.updated || 0));
  const body: string[] = [`共收录 ${entries.length} 条全局工作知识与决策。`, ""];
  for (const k of entries) {
    const label = k.project_id ? store.project(k.project_id)?.name : undefined;
    body.push(...renderKnowledgeEntry(store, k, tz, label, evidenceByKnowledge.get(k.id)));
  }
  const content = formatWikiSourceDoc(
    {
      title: "全局工作知识与决策",
      category: "knowledge",
      updated: latestMs ? fmtIsoDate(latestMs, tz) : "1970-01-01",
    },
    body.join("\n"),
  );
  return { filename: "global", content };
}

/** 按 app.store 维度的串行锁，防止并发同步导致旧快照覆盖新快照 */
const syncChains = new WeakMap<object, Promise<void>>();
/** 最佳努力后台同步的合并标记（正在同步时再来请求，合并为结束后补跑一轮） */
const bgSyncState = new WeakMap<object, { running: boolean; dirty: boolean }>();

async function withSyncLock<T>(key: object, fn: () => Promise<T>): Promise<T> {
  const prev = syncChains.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((r) => {
    release = r;
  });
  const tail = prev.then(
    () => next,
    () => next,
  );
  syncChains.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (syncChains.get(key) === tail) syncChains.delete(key);
  }
}

async function doSyncContextKnowledgeToLlmWiki(
  app: App,
  store: ContextStore,
  opts: { project?: string; forceRescan?: boolean; now?: number } = {},
): Promise<KbSyncReport> {
  if (!app.cfg.kb.enabled || app.cfg.kb.provider !== "llm_wiki") {
    return { skipped: true, reason: "知识库未配置为 llm_wiki", written: [], unchanged: 0, removed: 0, rescanned: false };
  }
  const now = opts.now ?? Date.now();
  const tz = app.cfg.owner.timezone;
  const minConf = app.cfg.kb.llm_wiki.sync_min_confidence;
  const allProjects = await app.kb.llmWiki.projects();
  const targetProject = app.kb.llmWiki.selectProject(allProjects, opts.project);

  // 清理已在 LLM Wiki 中删除的孤儿项目 pending / deferred / cooldown 键，并记录当前默认目标项目 ID 供周期唤醒精确匹配
  const validProjectIds = new Set(allProjects.map((p) => p.id));
  for (const prefix of [KV_RESCAN_PENDING_PREFIX, KV_SYNC_DEFERRED_PREFIX, KV_LAST_RESCAN_PREFIX]) {
    const rows = app.store.db
      .prepare("SELECT k FROM kv WHERE k LIKE ? ESCAPE '\\' AND v != ''")
      .all(likePrefix(prefix)) as { k: string }[];
    for (const r of rows) {
      if (!r.k.startsWith(prefix)) continue;
      const pid = r.k.slice(prefix.length);
      if (pid && !validProjectIds.has(pid)) app.store.set(r.k, "");
    }
  }
  if (!opts.project) {
    app.store.set("kb.llm_wiki.project_id", targetProject.id);
    app.store.set("kb.llm_wiki.project_name", targetProject.name);
  }

  const pendingKey = `${KV_RESCAN_PENDING_PREFIX}${targetProject.id}`;
  const deferredKey = `${KV_SYNC_DEFERRED_PREFIX}${targetProject.id}`;
  const lastRescanKey = `${KV_LAST_RESCAN_PREFIX}${targetProject.id}`;
  const cooldownMs = cooldownMsOf(app.cfg.kb.llm_wiki.rescan_cooldown_min);
  const lastRescanAt = Number(app.store.get(lastRescanKey) || 0);
  const ready = Boolean(opts.forceRescan) || isCooldownReady(lastRescanAt, now, cooldownMs);

  // 冷却窗口内的自动同步一并延后文件落盘与 rescan：
  // LLM Wiki 默认启用 Source Watch（文件系统监听 + autoIngest），若在冷却期内持续改写 raw/sources/ 仍会立即触发重编织。
  // Avatar 本地 SQLite 工作图谱始终实时更新；手动 kb.sync（forceRescan: true）或冷却到期后统一批量落盘并触发一次 rescan。
  if (!ready) {
    if (!app.store.get(deferredKey)) app.store.set(deferredKey, String(now));
    if (!opts.project && app.store.get("kb.llm_wiki.sync_pending")) {
      app.store.set("kb.llm_wiki.sync_pending", "");
    }
    return {
      skipped: false,
      project_name: targetProject.name,
      written: [],
      unchanged: 0,
      removed: 0,
      rescanned: false,
      rescan_deferred: true,
    };
  }

  const evidenceByKnowledge = new Map<string, EvidenceRow[]>();
  const allKnowledge: KnowledgeRow[] = [];
  for (const k of store.knowledge({ limit: 5000 })) {
    const resolved = resolveKnowledgeForKb(store, k, minConf);
    if (!resolved) continue;
    evidenceByKnowledge.set(k.id, resolved.evidence);
    allKnowledge.push(resolved.row);
  }
  allKnowledge.sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));

  const tops = activeTopProjects(store);
  const written: string[] = [];
  let unchanged = 0;
  let removed = 0;
  const expectedKnowledgeFiles = new Set<string>();
  const expectedUpdateFiles = new Set<string>();
  const activeTopSafeIds = new Set<string>();
  const activeWeekKeys = activeIsoWeekKeys(now, tz);

  const coveredProjectIds = new Set<string>();
  try {
    for (const top of tops) {
      const topSafeId = safeProjectFileId(top.id, "prj", 28);
      activeTopSafeIds.add(topSafeId);
      const famIds = projectFamilyIds(store, top.id);
      for (const pid of famIds) coveredProjectIds.add(pid);

      // 按 created / id 稳定排序，避免子项目仅 last_activity 变化就改写文件触发无意义重写
      const children = store
        .children(top.id)
        .filter((c) => c.status === "active" && !c.muted)
        .sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));

      const directEntries = allKnowledge.filter((k) => k.project_id === top.id);
      let anyChildKnowledge = false;

      for (const sub of children) {
        const subEntries = allKnowledge.filter((k) => k.project_id === sub.id);
        if (!subEntries.length) continue;
        anyChildKnowledge = true;
        const subDigest = renderSubprojectDigest(store, top, topSafeId, sub, subEntries, evidenceByKnowledge, tz);
        const r = await app.kb.llmWiki.writeSource({
          category: "knowledge",
          filename: subDigest.filename,
          content: subDigest.content,
          resolvedProject: targetProject,
          rescan: false,
        });
        expectedKnowledgeFiles.add(path.basename(r.relPath));
        if (r.changed) written.push(r.relPath);
        else unchanged++;
      }

      if (directEntries.length || anyChildKnowledge) {
        const overviewDigest = renderProjectOverviewDigest(store, top, topSafeId, children, directEntries, evidenceByKnowledge, tz);
        const r = await app.kb.llmWiki.writeSource({
          category: "knowledge",
          filename: overviewDigest.filename,
          content: overviewDigest.content,
          resolvedProject: targetProject,
          rescan: false,
        });
        expectedKnowledgeFiles.add(path.basename(r.relPath));
        if (r.changed) written.push(r.relPath);
        else unchanged++;
      }

      // 项目动态独立归档到 updates/project-<topSafeId>-<YYYY-Www>.md（仅维护近两周活跃周，过往历史周保持不可变；排除仅来自 feishu-gateway 的动态）
      const recentUpdates = famIds
        .flatMap((pid) =>
          store
            .updates({ project_id: pid, since: now - 16 * DAY, limit: 500 })
            .filter((u) => isKbSyncEligibleEntity(store, "update", u.id))
            .slice(0, 100),
        )
        .sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
      const byWeek = new Map<string, UpdateRow[]>();
      for (const u of recentUpdates) {
        const wk = isoWeekKey(u.time, tz);
        if (!activeWeekKeys.has(wk)) continue;
        const arr = byWeek.get(wk);
        if (arr) arr.push(u);
        else byWeek.set(wk, [u]);
      }
      for (const [wk, list] of byWeek) {
        const updDigest = renderWeeklyUpdatesDigest(store, top, topSafeId, wk, list, tz);
        const r = await app.kb.llmWiki.writeSource({
          category: "updates",
          filename: updDigest.filename,
          content: updDigest.content,
          resolvedProject: targetProject,
          rescan: false,
        });
        expectedUpdateFiles.add(path.basename(r.relPath));
        if (r.changed) written.push(r.relPath);
        else unchanged++;
      }
    }

    const globalEntries = allKnowledge.filter((k) => {
      if (!k.project_id) return true;
      if (coveredProjectIds.has(k.project_id)) return false;
      const p = store.project(k.project_id);
      // 已归档/静音/历史项目（含其父项目）不进全局；活跃系统项目与孤儿知识保底归入全局，避免静默丢失
      if (p && store.hidden(p)) return false;
      return true;
    });
    if (globalEntries.length) {
      const digest = renderGlobalDigest(store, globalEntries, evidenceByKnowledge, tz);
      const r = await app.kb.llmWiki.writeSource({
        category: "knowledge",
        filename: digest.filename,
        content: digest.content,
        resolvedProject: targetProject,
        rescan: false,
      });
      expectedKnowledgeFiles.add(path.basename(r.relPath));
      if (r.changed) written.push(r.relPath);
      else unchanged++;
    } else {
      const del = await app.kb.llmWiki.removeManagedSource({
        category: "knowledge",
        filename: "global",
        resolvedProject: targetProject,
        rescan: false,
      });
      if (del) removed++;
    }
  } catch (e) {
    // 写盘中途抛错时保留 sync_deferred 供下轮重试；若此前已有部分文件落盘/清理，同时记下 rescan_pending 避免漏补发
    if (written.length > 0 || removed > 0) app.store.set(pendingKey, String(now));
    throw e;
  }

  // 清理 knowledge/ 下已归档/静音/重挂/空子项目的过期托管源文件
  try {
    const { targetDir: knwDir, exists } = resolveSafeManagedDir(
      targetProject.path,
      app.cfg.kb.llm_wiki.source_subdir,
      "knowledge",
      { create: false },
    );
    if (exists) {
      for (const name of fs.readdirSync(knwDir)) {
        if (!/^project-[A-Za-z0-9_-]+\.md$/.test(name)) continue;
        if (expectedKnowledgeFiles.has(name)) continue;
        const abs = path.join(knwDir, name);
        const st = lstatOrUndefined(abs);
        if (!st || st.isSymbolicLink()) continue;
        const del = await app.kb.llmWiki.removeManagedSource({
          category: "knowledge",
          filename: name,
          resolvedProject: targetProject,
          rescan: false,
        });
        if (del) removed++;
      }
    }
  } catch (e) {
    log("warn", "清理 LLM Wiki 过期项目知识源文件失败", { err: errMsg(e) });
  }

  // 清理 updates/ 下已归档/静音项目的动态文件及活跃周内已被删空的动态文件（保留活跃项目的更早历史周归档）
  try {
    const { targetDir: updDir, exists } = resolveSafeManagedDir(
      targetProject.path,
      app.cfg.kb.llm_wiki.source_subdir,
      "updates",
      { create: false },
    );
    if (exists) {
      for (const name of fs.readdirSync(updDir)) {
        const m = name.match(/^project-([A-Za-z0-9_-]+)-(\d{4}-W\d{2})\.md$/);
        if (!m) continue;
        const [, topSafeId, wk] = m;
        const shouldRemove = !activeTopSafeIds.has(topSafeId) || (activeWeekKeys.has(wk) && !expectedUpdateFiles.has(name));
        if (!shouldRemove) continue;
        const abs = path.join(updDir, name);
        const st = lstatOrUndefined(abs);
        if (!st || st.isSymbolicLink()) continue;
        const del = await app.kb.llmWiki.removeManagedSource({
          category: "updates",
          filename: name,
          resolvedProject: targetProject,
          rescan: false,
        });
        if (del) removed++;
      }
    }
  } catch (e) {
    log("warn", "清理 LLM Wiki 过期项目动态源文件失败", { err: errMsg(e) });
  }

  const hadPendingRescan = Boolean(app.store.get(pendingKey));
  // 磁盘写入与清理全部完成后清除延后落盘标记（若中途写盘抛错则保留标记，下轮重试）
  if (app.store.get(deferredKey)) app.store.set(deferredKey, "");
  const needsRescan = written.length > 0 || removed > 0 || hadPendingRescan;

  let rescanned = false;
  if (needsRescan) {
    try {
      await app.kb.llmWiki.rescan(targetProject);
      rescanned = true;
      app.store.set(lastRescanKey, String(now));
      if (hadPendingRescan) app.store.set(pendingKey, "");
    } catch (e) {
      // 文件已落盘但 rescan 临时失败：记下待补发标记，下次到期同步即使内容无变化也会自动补发 rescan
      app.store.set(pendingKey, String(now));
      throw e;
    }
  }

  // 仅针对默认目标项目同步成功时清除全局 sync_pending，避免指定临时 --project 误清默认项目待补同步状态
  if (!opts.project && app.store.get("kb.llm_wiki.sync_pending")) {
    app.store.set("kb.llm_wiki.sync_pending", "");
  }

  return {
    skipped: false,
    project_name: targetProject.name,
    written,
    unchanged,
    removed,
    rescanned,
  };
}

/** 是否存在上次同步失败、冷却延后待落盘或落盘后尚未成功补发的 LLM Wiki 同步/rescan 标记（不考虑冷却期）。 */
export function hasPendingLlmWikiSync(kv: App["store"]): boolean {
  if (kv.get("kb.llm_wiki.sync_pending")) return true;
  const row = kv.db
    .prepare("SELECT 1 AS ok FROM kv WHERE (k LIKE ? ESCAPE '\\' OR k LIKE ? ESCAPE '\\') AND v != '' LIMIT 1")
    .get(likePrefix(KV_RESCAN_PENDING_PREFIX), likePrefix(KV_SYNC_DEFERRED_PREFIX));
  return Boolean(row);
}

/**
 * 是否存在当前已到期、需要在本轮采集周期触发的 LLM Wiki 补同步或延后批量落盘/rescan：
 *   - 已记录当前默认目标项目（`kb.llm_wiki.project_id`）时仅检查该项目，避免切换项目或临时 `--project` 失败导致周期永久空转；
 *   - 兼容系统时钟回拨（`last > now`）与 `NaN` 防护。
 */
export function hasDueLlmWikiSync(kv: App["store"], cooldownMin: number, now = Date.now()): boolean {
  if (kv.get("kb.llm_wiki.sync_pending")) return true;
  const cooldownMs = cooldownMsOf(cooldownMin);
  const defaultPid = kv.get("kb.llm_wiki.project_id")?.trim() ?? "";
  if (defaultPid) {
    if (!kv.get(`${KV_RESCAN_PENDING_PREFIX}${defaultPid}`) && !kv.get(`${KV_SYNC_DEFERRED_PREFIX}${defaultPid}`)) return false;
    const last = Number(kv.get(`${KV_LAST_RESCAN_PREFIX}${defaultPid}`) || 0);
    return isCooldownReady(last, now, cooldownMs);
  }
  const rows = kv.db
    .prepare("SELECT k FROM kv WHERE (k LIKE ? ESCAPE '\\' OR k LIKE ? ESCAPE '\\') AND v != ''")
    .all(likePrefix(KV_RESCAN_PENDING_PREFIX), likePrefix(KV_SYNC_DEFERRED_PREFIX)) as { k: string }[];
  for (const r of rows) {
    const pid = r.k.startsWith(KV_RESCAN_PENDING_PREFIX)
      ? r.k.slice(KV_RESCAN_PENDING_PREFIX.length)
      : r.k.startsWith(KV_SYNC_DEFERRED_PREFIX)
        ? r.k.slice(KV_SYNC_DEFERRED_PREFIX.length)
        : "";
    if (!pid) continue;
    const last = Number(kv.get(`${KV_LAST_RESCAN_PREFIX}${pid}`) || 0);
    if (isCooldownReady(last, now, cooldownMs)) return true;
  }
  return false;
}

/** 兼容旧名导出：是否存在待补发的 rescan / 同步标记。 */
export const hasPendingLlmWikiRescan = hasPendingLlmWikiSync;

/** 同步 Avatar 工作图谱知识到 LLM Wiki `raw/sources/<source_subdir>/`（串行保护 + 子项目拆分 + 冷却攒批落盘与 rescan）。 */
export async function syncContextKnowledgeToLlmWiki(
  app: App,
  store: ContextStore,
  opts: { project?: string; forceRescan?: boolean; now?: number } = {},
): Promise<KbSyncReport> {
  return withSyncLock(app.store, () => doSyncContextKnowledgeToLlmWiki(app, store, opts));
}

/** 最佳努力同步（供采集周期与知识变更命令后台调用，合并并发触发，绝不抛错阻断主流程）。 */
export async function bestEffortSyncKnowledgeToLlmWiki(app: App, store: ContextStore): Promise<void> {
  if (!app.cfg.kb.enabled || app.cfg.kb.provider !== "llm_wiki" || !app.cfg.kb.llm_wiki.sync_context) return;
  let state = bgSyncState.get(app.store);
  if (!state) {
    state = { running: false, dirty: false };
    bgSyncState.set(app.store, state);
  }
  if (state.running) {
    state.dirty = true;
    return;
  }
  state.running = true;
  try {
    do {
      state.dirty = false;
      try {
        const rep = await syncContextKnowledgeToLlmWiki(app, store);
        if (!rep.skipped && (rep.written.length > 0 || rep.removed > 0 || rep.rescanned)) {
          log("info", "已同步工作图谱知识到 LLM Wiki", {
            project: rep.project_name,
            written: rep.written.length,
            removed: rep.removed,
            rescanned: rep.rescanned,
          });
        }
      } catch (e) {
        // LLM Wiki 暂未打开项目或临时不可用：记下待补同步标记，后续周期自动补跑
        app.store.set("kb.llm_wiki.sync_pending", String(Date.now()));
        log("warn", "同步工作图谱知识到 LLM Wiki 失败（已保留本地图谱，稍后重试）", { err: errMsg(e) });
      }
    } while (state.dirty);
  } finally {
    state.running = false;
  }
}
