import fs from "node:fs";
import path from "node:path";
import type { App } from "../app.ts";
import { formatWikiSourceDoc, lstatOrUndefined, resolveSafeManagedDir, sanitizeWikiSegment } from "../llm-wiki.ts";
import { errMsg, log, truncate } from "../util.ts";
import { activeTopProjects, projectFamilyIds } from "./brain.ts";
import type { ContextStore, KnowledgeRow, ProjectRow, UpdateRow } from "./store.ts";

/**
 * 将 Avatar 工作图谱（Working Context）中沉淀的高置信度知识/决策与关键项目动态，
 * 按「顶层活跃项目 + 全局」聚合为确定性 Markdown 源文档写入 LLM Wiki `raw/sources/<source_subdir>/knowledge/`，
 * 并在内容确有变化（或上次 rescan 失败待补发）时触发一次 `sources/rescan`。
 *
 * 并发控制：按 app.store 串行化并合并（coalesce）并发触发，避免早启动的旧快照反写覆盖新快照。
 */

export interface KbSyncReport {
  skipped: boolean;
  reason?: string;
  project_name?: string;
  written: string[];
  unchanged: number;
  removed: number;
  rescanned: boolean;
}

const KNW_LABEL: Record<KnowledgeRow["kind"], string> = {
  decision: "决策",
  conclusion: "结论",
  doc: "文档",
  howto: "排障/指南",
  fact: "事实",
};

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

function renderKnowledgeEntry(store: ContextStore, k: KnowledgeRow, tz: string, projectLabel?: string): string[] {
  const lines: string[] = [
    `### 【${KNW_LABEL[k.kind] ?? k.kind}】${k.title}`,
    `- 更新日期：${fmtDate(k.updated, tz)}${projectLabel ? ` ｜ 归属：${projectLabel}` : ""} ｜ ID：\`${k.id}\``,
  ];
  if (k.content.trim()) {
    lines.push("", k.content.trim());
  }
  const evs = store.evidence("knowledge", k.id, 3);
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

function renderProjectDigest(
  store: ContextStore,
  top: ProjectRow,
  children: ProjectRow[],
  entries: KnowledgeRow[],
  updates: UpdateRow[],
  tz: string,
): { filename: string; content: string } {
  const projName = (pid: string) => store.project(pid)?.name ?? top.name;
  const maxUpdated = Math.max(
    top.updated || 0,
    ...entries.map((k) => k.updated || 0),
    ...updates.map((u) => u.time || 0),
  );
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

  if (entries.length) {
    body.push("", `## 知识、决策与结论（${entries.length} 条）`, "");
    for (const k of entries) {
      const label = k.project_id && k.project_id !== top.id ? projName(k.project_id) : undefined;
      body.push(...renderKnowledgeEntry(store, k, tz, label));
    }
  }

  if (updates.length) {
    body.push("", `## 近期项目动态（最新 ${updates.length} 条）`, "");
    for (const u of updates) {
      const label = u.project_id && u.project_id !== top.id ? `（${projName(u.project_id)}）` : "";
      body.push(`- ${fmtShort(u.time, tz)}${label}：${u.summary}`);
    }
  }

  const content = formatWikiSourceDoc(
    {
      title: `${top.name} · 工作图谱知识汇总`,
      category: "knowledge",
      project: top.name,
      updated: maxUpdated ? new Date(maxUpdated).toISOString() : "1970-01-01T00:00:00.000Z",
      extra: { avatar_project_id: top.id },
    },
    body.join("\n"),
  );
  return { filename: `project-${sanitizeWikiSegment(top.id, "prj")}`, content };
}

function renderGlobalDigest(store: ContextStore, entries: KnowledgeRow[], tz: string): { filename: string; content: string } {
  const maxUpdated = Math.max(0, ...entries.map((k) => k.updated || 0));
  const body: string[] = [`共收录 ${entries.length} 条全局工作知识与决策。`, ""];
  for (const k of entries) {
    const label = k.project_id ? store.project(k.project_id)?.name : undefined;
    body.push(...renderKnowledgeEntry(store, k, tz, label));
  }
  const content = formatWikiSourceDoc(
    {
      title: "全局工作知识与决策",
      category: "knowledge",
      updated: maxUpdated ? new Date(maxUpdated).toISOString() : "1970-01-01T00:00:00.000Z",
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
  opts: { project?: string } = {},
): Promise<KbSyncReport> {
  if (!app.cfg.kb.enabled || app.cfg.kb.provider !== "llm_wiki") {
    return { skipped: true, reason: "知识库未配置为 llm_wiki", written: [], unchanged: 0, removed: 0, rescanned: false };
  }
  const tz = app.cfg.owner.timezone;
  const minConf = app.cfg.kb.llm_wiki.sync_min_confidence;
  const targetProject = await app.kb.llmWiki.resolveProject(opts.project);

  const allKnowledge = store
    .knowledge({ limit: 5000 })
    .filter((k) => k.confidence >= minConf)
    .sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));

  const tops = activeTopProjects(store);
  const written: string[] = [];
  let unchanged = 0;
  let removed = 0;
  const expectedFiles = new Set<string>();

  const coveredProjectIds = new Set<string>();
  for (const top of tops) {
    const famIds = projectFamilyIds(store, top.id);
    for (const pid of famIds) coveredProjectIds.add(pid);
    const famSet = new Set(famIds);
    // 按 created / id 稳定排序，避免子项目仅 last_activity 变化就改写文件触发无意义 rescan
    const children = store
      .children(top.id)
      .filter((c) => c.status === "active" && !c.muted)
      .sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));
    const entries = allKnowledge.filter((k) => famSet.has(k.project_id));
    // 取最近 15 条动态（不依赖滑动 now 窗口，保证未新增动态时文件内容完全确定）
    const updates = famIds
      .flatMap((pid) => store.updates({ project_id: pid, limit: 30 }))
      .sort((a, b) => b.time - a.time || b.id.localeCompare(a.id))
      .slice(0, 15);
    if (!entries.length && !updates.length) continue;

    const digest = renderProjectDigest(store, top, children, entries, updates, tz);
    expectedFiles.add(`${digest.filename}.md`);
    const r = await app.kb.llmWiki.writeSource({
      category: "knowledge",
      filename: digest.filename,
      content: digest.content,
      resolvedProject: targetProject,
      rescan: false,
    });
    if (r.changed) written.push(r.relPath);
    else unchanged++;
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
    const digest = renderGlobalDigest(store, globalEntries, tz);
    expectedFiles.add(`${digest.filename}.md`);
    const r = await app.kb.llmWiki.writeSource({
      category: "knowledge",
      filename: digest.filename,
      content: digest.content,
      resolvedProject: targetProject,
      rescan: false,
    });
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

  // 清理已归档/已静音项目的过期托管源文件（先逐段 lstat 校验目录在受管范围内且无软链，再列目录）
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
        if (expectedFiles.has(name)) continue;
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

  const pendingKey = `kb.llm_wiki.rescan_pending.${targetProject.id}`;
  const hadPendingRescan = Boolean(app.store.get(pendingKey));
  let rescanned = false;
  if (written.length > 0 || removed > 0 || hadPendingRescan) {
    try {
      await app.kb.llmWiki.rescan(targetProject);
      rescanned = true;
      if (hadPendingRescan) app.store.set(pendingKey, "");
    } catch (e) {
      // 文件已落盘但 rescan 临时失败：记下待补发标记，下次同步即使内容无变化也会自动补发 rescan
      app.store.set(pendingKey, String(Date.now()));
      throw e;
    }
  }

  if (app.store.get("kb.llm_wiki.sync_pending")) {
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

/** 是否存在上次同步失败或落盘后尚未成功补发的 LLM Wiki 同步/rescan 标记。 */
export function hasPendingLlmWikiSync(kv: App["store"]): boolean {
  if (kv.get("kb.llm_wiki.sync_pending")) return true;
  const row = kv.db.prepare("SELECT 1 AS ok FROM kv WHERE k LIKE 'kb.llm_wiki.rescan_pending.%' AND v != '' LIMIT 1").get();
  return Boolean(row);
}

/** 兼容旧名导出：是否存在待补发的 rescan / 同步标记。 */
export const hasPendingLlmWikiRescan = hasPendingLlmWikiSync;

/** 同步 Avatar 工作图谱知识到 LLM Wiki `raw/sources/<source_subdir>/knowledge/`（串行保护 + 变更 diff + rescan 失败自动补发）。 */
export async function syncContextKnowledgeToLlmWiki(
  app: App,
  store: ContextStore,
  opts: { project?: string } = {},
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
