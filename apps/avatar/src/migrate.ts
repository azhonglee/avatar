import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ContextDatabase } from "../../../packages/context/src/index.ts";
import { WorkflowDatabase } from "../../../packages/workflow/src/index.ts";
import { EX_CONFIG } from "./config.ts";
import { isPaLockHeld, resolvePaDaemonPaths } from "./daemon.ts";
import { Ledger } from "./ledger.ts";
import { Store } from "./store.ts";
import { isAlive } from "./util.ts";

/**
 * `state.db` → 三库（`avatar.db` / `workflow.db` / `context.db`）幂等拆库迁移器（docs/多包拆分方案.md §5.2）。
 *
 * 四态 fail-closed 状态机：
 *   0. 全新安装：无旧 `state.db` 且无残留 `*.db.migrating` → 跳过；
 *   1. 已完成：三库全部存在、无残留 `*.db.migrating`、且三库 kv 均含 `migration.v2_split_done` → 跳过（幂等）；
 *   2. 待迁移：存在旧 `state.db`、三库均不存在、无残留 `*.db.migrating` → 执行完整迁移；
 *   3. 半迁移/异常态：仅存在 1–2 个目标库、任一目标库缺少 `migration.v2_split_done`、或存在残留 `*.db.migrating` →
 *      抛出 `DbMigrationError`（退出码 `78` / EX_CONFIG）并给出明确恢复指引。
 */

export const MIGRATION_MARKER_KEY = "migration.v2_split_done";

const CONTEXT_EFFECT_OPS = new Set(["im.reply", "im.send", "meego.comment", "doc.create", "task.create_own"]);

/** 旧版 v1 personal-web kv 键重映射表（在 `ctx.*` 路由前执行，对齐 personal-web.ts migratePersonalWebKv）。 */
const LEGACY_PW_EXACT_REMAP: Record<string, string> = {
  "ctx.personal_web.bound_owner_id": "pw.bound_owner_id",
  "ctx.pw_gateway.cursor": "pw.gateway.cursor",
  "ctx.pw_gateway.db_epoch": "pw.gateway.db_epoch",
  "ctx.personal_web.state": "pw.state",
};
const LEGACY_PW_DROP_KEYS = new Set(["ctx.personal_web.spoken_groups"]);
const LEGACY_PW_REPLY_STARTED_PREFIX = "ctx.pw_reply_started.";

export class DbMigrationError extends Error {
  readonly exitCode = EX_CONFIG;
  readonly reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.name = "DbMigrationError";
    this.reason = reason;
  }
}

export interface MigrateDbsOptions {
  /** 可选覆盖锁检测（供离线单测注入） */
  isLockHeld?: (dataDir: string) => boolean;
  /** 可选覆盖当前时间（毫秒） */
  now?: () => number;
  /** 可选覆盖主机名（供异机过期行单测注入） */
  hostname?: string;
  /** 可选覆盖 PID 存活检测（供离线单测注入） */
  isPidAlive?: (pid: number) => boolean;
  /** 可选：将 `card.msg.ctx-*` 一并复制到 `context.db.ctx_kv`（供日后脱离 avatar 单跑 context 时使用） */
  exportCardKeys?: boolean;
  /** 可选测试钩子：在三个 `fs.rename` 之间注入故障（仅测试用） */
  beforeRename?: (targetName: "avatar.db" | "workflow.db" | "context.db") => void;
}

export interface MigrateDbsReport {
  status: "skipped_fresh" | "skipped_done" | "migrated";
  dataDir: string;
  backupFile?: string;
  marker?: string;
  counts?: {
    sourceWork: number;
    avatarWork: number;
    workflowWork: number;
    contextWork: number;
    contextEffects: number;
    sourceAudit: number;
    avatarAudit: number;
    workflowAudit: number;
    contextAudit: number;
    sourceSteps: number;
    avatarSteps: number;
    workflowSteps: number;
    usageRecords: number;
    ctxDomainTables: string[];
    remappedLegacyPwKeys: number;
    exportedCardKeys: number;
  };
}

interface RawWorkRow {
  seq: number;
  id: string;
  kind: string;
  ref: string;
  state: string;
  terminal: number;
  outcome: string;
  reason: string;
  attempts: number;
  next_at: number;
  lease_owner: string;
  lease_until: number;
  cancel: number;
  payload: string;
  error: string;
  created: number;
  updated: number;
}

interface RawStepRow {
  id: number;
  work_id: string;
  name: string;
  harness: string;
  status: string;
  owner: string;
  pid: number;
  log: string;
  summary: string;
  started: number;
  ended: number | null;
  tokens_in?: number;
  tokens_out?: number;
  cost_usd?: number;
  duration_ms?: number;
  session?: string;
}

interface RawAuditRow {
  id: number;
  at: number;
  source: string;
  actor: string;
  command: string;
  target: string;
  args: string;
  ok: number;
  message: string;
}

function readMarker(dbPath: string, table: "kv" | "wf_kv" | "ctx_kv"): string | undefined {
  if (!fs.existsSync(dbPath)) return undefined;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 3000;");
    const row = db.prepare(`SELECT v FROM ${table} WHERE k = ?`).get(MIGRATION_MARKER_KEY) as { v?: string } | undefined;
    return row?.v;
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

function removeSqliteFiles(basePath: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    try {
      fs.rmSync(`${basePath}${suffix}`, { force: true });
    } catch {
      // ignore
    }
  }
}

function listMigratingArtifacts(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => n.endsWith(".db.migrating") || n.includes(".db.migrating-"))
    .sort();
}

function parseLeaseOwner(owner: string): { host: string; pid: number } | undefined {
  if (!owner) return undefined;
  const parts = owner.split(":");
  if (parts.length < 3) return undefined;
  const pid = Number(parts[parts.length - 2]);
  const host = parts.slice(0, -2).join(":");
  if (!host || !Number.isInteger(pid) || pid <= 0) return undefined;
  return { host, pid };
}

/** 仅当租约未过期（lease_until >= now）或同机存在非自身存活 PID 时判为活跃租约（防历史崩溃 lease_owner != '' && lease_until = 0 死锁）。 */
export function isActiveMigrationLease(
  leaseOwner: string,
  leaseUntil: number,
  now: number,
  localHost = os.hostname(),
  checkAlive: (pid: number) => boolean = isAlive,
): boolean {
  if (leaseUntil >= now) return true;
  const parsed = parseLeaseOwner(leaseOwner);
  if (!parsed) return false;
  if (parsed.host !== localHost) return false;
  if (parsed.pid === process.pid) return false;
  return checkAlive(parsed.pid);
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function copyTableVerbatim(src: DatabaseSync, dst: DatabaseSync, tableName: string): number {
  const ddlRow = src
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { sql?: string } | undefined;
  if (!ddlRow?.sql) return 0;
  dst.exec(ddlRow.sql);

  const cols = (src.prepare(`PRAGMA table_info(${quoteIdent(tableName)})`).all() as Array<{ name: string }>).map((c) => c.name);
  if (!cols.length) return 0;
  const quotedCols = cols.map(quoteIdent).join(", ");
  const placeholders = cols.map(() => "?").join(", ");
  const rows = src.prepare(`SELECT ${quotedCols} FROM ${quoteIdent(tableName)}`).all() as Array<Record<string, unknown>>;
  const ins = dst.prepare(`INSERT INTO ${quoteIdent(tableName)} (${quotedCols}) VALUES (${placeholders})`);
  for (const row of rows) {
    ins.run(...cols.map((c) => (row[c] ?? null) as never));
  }

  // 复制该表的自定义索引（排除 SQLite 自动索引 sql IS NULL）
  const indexes = src
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL")
    .all(tableName) as Array<{ sql: string }>;
  for (const idx of indexes) {
    dst.exec(idx.sql);
  }
  return rows.length;
}

function parseEffectOp(payloadRaw: string): string {
  try {
    const p = JSON.parse(payloadRaw) as { op?: unknown };
    return typeof p?.op === "string" ? p.op : "";
  } catch {
    return "";
  }
}

function parseWorkSummary(payloadRaw: string): string {
  try {
    const p = JSON.parse(payloadRaw) as { summary?: unknown; name?: unknown };
    if (typeof p?.summary === "string") return p.summary;
    if (typeof p?.name === "string") return p.name;
    return "";
  } catch {
    return "";
  }
}

function exportContextCardKeys(avatarDbPath: string, contextDbPath: string): number {
  const av = new DatabaseSync(avatarDbPath, { readOnly: true });
  const cx = new DatabaseSync(contextDbPath);
  try {
    av.exec("PRAGMA busy_timeout = 5000;");
    cx.exec("PRAGMA busy_timeout = 5000;");
    const rows = av
      .prepare("SELECT k, v FROM kv WHERE k LIKE 'card.msg.ctx-%'")
      .all() as Array<{ k: string; v: string }>;
    const stmt = cx.prepare("INSERT OR REPLACE INTO ctx_kv (k, v) VALUES (?, ?)");
    cx.exec("BEGIN IMMEDIATE");
    try {
      for (const r of rows) stmt.run(r.k, r.v);
      cx.exec("COMMIT");
    } catch (e) {
      cx.exec("ROLLBACK");
      throw e;
    }
    return rows.length;
  } finally {
    av.close();
    cx.close();
  }
}

/** 执行并校验 WAL checkpoint(TRUNCATE)，防止非 daemon 只读连接阻塞导致备份或 rename 丢 WAL 页。 */
function assertWalCheckpointTruncated(db: DatabaseSync, label: string): void {
  const cp = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as
    | { busy?: number; log?: number; checkpointed?: number }
    | undefined;
  const busy = Number(cp?.busy ?? 0);
  const log = Number(cp?.log ?? -1);
  const checkpointed = Number(cp?.checkpointed ?? -1);
  if (busy !== 0 || (log >= 0 && checkpointed < log)) {
    throw new DbMigrationError(
      "wal_checkpoint_busy",
      `${label} 的 WAL checkpoint 未完全落盘（busy=${busy}, log=${log}, checkpointed=${checkpointed}），` +
        `可能有其他进程正打开数据库。请关闭相关连接后重试：bin/pa setup migrate-dbs`,
    );
  }
}

function removeSqliteSidecars(basePath: string): void {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try {
      fs.rmSync(`${basePath}${suffix}`, { force: true });
    } catch {
      // ignore
    }
  }
}

function recoveryHint(dataDir: string): string {
  return (
    `数据目录 ${dataDir} 处于半迁移或异常状态。请先确认旧库 state.db（或备份 state.db.bak.*）完整后，` +
    `手动清理残留的 *.db.migrating 与半成品 avatar.db / workflow.db / context.db（含伴随的 *-wal / *-shm / *-journal），再运行：bin/pa setup migrate-dbs`
  );
}

/**
 * 检测并按需执行 `state.db` → `{avatar.db, workflow.db, context.db}` 幂等拆库迁移。
 * 任何半迁移、活跃租约、锁占用或未终结旧版 `ctx-draft:*` 非白名单副作用均按 fail-closed 抛出 `DbMigrationError`（退出码 `78`）。
 */
export function migrateStateDbToThreeDbs(dataDir: string, opts: MigrateDbsOptions = {}): MigrateDbsReport {
  const dir = path.resolve(dataDir);
  const legacyPath = path.join(dir, "state.db");
  const avatarPath = path.join(dir, "avatar.db");
  const workflowPath = path.join(dir, "workflow.db");
  const contextPath = path.join(dir, "context.db");

  const leftover = listMigratingArtifacts(dir);
  if (leftover.length > 0) {
    throw new DbMigrationError(
      "leftover_migrating",
      `检测到残留迁移临时文件（${leftover.join(", ")}）。${recoveryHint(dir)}`,
    );
  }

  const hasLegacy = fs.existsSync(legacyPath);
  const hasAvatar = fs.existsSync(avatarPath);
  const hasWorkflow = fs.existsSync(workflowPath);
  const hasContext = fs.existsSync(contextPath);
  const targetCount = Number(hasAvatar) + Number(hasWorkflow) + Number(hasContext);

  // 状态 0：全新安装（无旧 state.db 且无残留 *.db.migrating）
  if (!hasLegacy) {
    return { status: "skipped_fresh", dataDir: dir };
  }

  // 状态 1：三库均存在且三库均有 migration.v2_split_done 标记 → 幂等跳过
  if (targetCount === 3) {
    const mAv = readMarker(avatarPath, "kv");
    const mWf = readMarker(workflowPath, "wf_kv");
    const mCtx = readMarker(contextPath, "ctx_kv");
    if (mAv && mWf && mCtx) {
      let exportedCardKeys = 0;
      if (opts.exportCardKeys) {
        exportedCardKeys = exportContextCardKeys(avatarPath, contextPath);
      }
      return {
        status: "skipped_done",
        dataDir: dir,
        marker: mAv,
        ...(opts.exportCardKeys ? { counts: { sourceWork: 0, avatarWork: 0, workflowWork: 0, contextWork: 0, contextEffects: 0, sourceAudit: 0, avatarAudit: 0, workflowAudit: 0, contextAudit: 0, sourceSteps: 0, avatarSteps: 0, workflowSteps: 0, usageRecords: 0, ctxDomainTables: [], remappedLegacyPwKeys: 0, exportedCardKeys } } : {}),
      };
    }
    const missing = [!mAv && "avatar.db", !mWf && "workflow.db", !mCtx && "context.db"].filter(Boolean).join(", ");
    throw new DbMigrationError(
      "missing_marker",
      `目标三库已存在但缺少 ${MIGRATION_MARKER_KEY} 完成标记（${missing}）。${recoveryHint(dir)}`,
    );
  }

  // 状态 3：仅存在 1–2 个目标库（3 次 rename 中途崩溃或误创建空库）
  if (targetCount > 0) {
    const present = [hasAvatar && "avatar.db", hasWorkflow && "workflow.db", hasContext && "context.db"].filter(Boolean).join(", ");
    throw new DbMigrationError(
      "partial_targets",
      `存在旧 state.db 且仅生成了部分目标库（${present}）。${recoveryHint(dir)}`,
    );
  }

  // 状态 2：待迁移 —— 步骤 1：守护进程锁与活跃租约检查
  const lockCheck = opts.isLockHeld ?? ((d: string) => isPaLockHeld(resolvePaDaemonPaths(d).lockFile));
  if (lockCheck(dir)) {
    throw new DbMigrationError(
      "daemon_locked",
      `检测到 Avatar 常驻进程仍在运行（数据目录 ${dir} 锁被持有）。请先运行 bin/pa stop 停机后再执行 bin/pa setup migrate-dbs`,
    );
  }

  const now = (opts.now ?? Date.now)();
  const localHost = opts.hostname ?? os.hostname();
  const checkAlive = opts.isPidAlive ?? isAlive;

  const src = new DatabaseSync(legacyPath);
  const avTmp = path.join(dir, "avatar.db.migrating");
  const wfTmp = path.join(dir, "workflow.db.migrating");
  const ctxTmp = path.join(dir, "context.db.migrating");
  let backupFile = "";
  let renamedAny = false;

  try {
    src.exec("PRAGMA busy_timeout = 5000;");

    // 活跃租约检查（绝不把 lease_owner != '' 直接当作拒绝条件，防历史崩溃死锁）
    if (tableExists(src, "work")) {
      const candidates = src
        .prepare("SELECT id, kind, state, lease_owner, lease_until FROM work WHERE terminal = 0 AND (lease_until >= ? OR lease_owner != '')")
        .all(now) as Array<{ id: string; kind: string; state: string; lease_owner: string; lease_until: number }>;
      const active = candidates.filter((c) => isActiveMigrationLease(c.lease_owner, Number(c.lease_until) || 0, now, localHost, checkAlive));
      if (active.length > 0) {
        const desc = active.slice(0, 5).map((a) => `${a.id}(owner=${a.lease_owner}, until=${a.lease_until})`).join("、");
        throw new DbMigrationError(
          "active_lease",
          `旧库 state.db 仍有 ${active.length} 条活跃租约工作项（${desc}），拒绝拆库迁移。请先等待其完成或停止持有进程后再重试。`,
        );
      }

      // 步骤 2：历史草稿 outbox 完整性预检（ref LIKE 'ctx-draft:%' 且 op 不在 5 类白名单）
      const draftEffects = src
        .prepare("SELECT id, ref, terminal, payload FROM work WHERE kind = 'effect' AND ref LIKE 'ctx-draft:%'")
        .all() as Array<{ id: string; ref: string; terminal: number; payload: string }>;
      const nonTerminalLegacyDraft = draftEffects.filter(
        (row) => row.terminal === 0 && !CONTEXT_EFFECT_OPS.has(parseEffectOp(row.payload)),
      );
      if (nonTerminalLegacyDraft.length > 0) {
        const ids = nonTerminalLegacyDraft.map((r) => `${r.id}(${parseEffectOp(r.payload) || "unknown"})`).join("、");
        throw new DbMigrationError(
          "legacy_draft_effect_pending",
          `旧库 state.db 存在 ${nonTerminalLegacyDraft.length} 条未终结的旧版非白名单草稿副作用（${ids}），请先排空或丢弃后再迁移。`,
        );
      }
    }

    // 步骤 3：WAL checkpoint（校验 busy=0 且全部 WAL 页落盘）+ 完整备份 + 大小与 integrity_check 校验
    assertWalCheckpointTruncated(src, "state.db");
    const ts = new Date(now).toISOString().replace(/[:.]/g, "-");
    backupFile = path.join(dir, `state.db.bak.${ts}`);
    fs.copyFileSync(legacyPath, backupFile);
    const srcSize = fs.statSync(legacyPath).size;
    const bakSize = fs.statSync(backupFile).size;
    if (bakSize !== srcSize) {
      throw new DbMigrationError("backup_size_mismatch", `备份文件大小校验失败：原库 ${srcSize} 字节，备份 ${bakSize} 字节`);
    }
    const bakCheck = new DatabaseSync(backupFile, { readOnly: true });
    try {
      const chk = bakCheck.prepare("PRAGMA integrity_check").get() as { integrity_check?: string } | undefined;
      if (chk?.integrity_check !== "ok") {
        throw new DbMigrationError("backup_integrity_failed", `备份文件完整性校验失败：${String(chk?.integrity_check)}`);
      }
    } finally {
      bakCheck.close();
    }

    // 步骤 4 & 5：初始化 3 个 *.db.migrating 临时库并按精确映射表迁移（所有 work / effect 按 ORDER BY seq ASC）
    removeSqliteFiles(avTmp);
    removeSqliteFiles(wfTmp);
    removeSqliteFiles(ctxTmp);

    const avStore = new Store(dir, "avatar.db.migrating");
    const avLedger = new Ledger(avStore.db);
    const wfRawDb = new DatabaseSync(wfTmp);
    wfRawDb.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    const wfDb = new WorkflowDatabase(wfRawDb);
    const ctxDb = new ContextDatabase(dir, "context.db.migrating");

    let sourceWork = 0;
    let avatarWork = 0;
    let workflowWork = 0;
    let contextWork = 0;
    let contextEffects = 0;
    let sourceAudit = 0;
    let avatarAudit = 0;
    let workflowAudit = 0;
    let contextAudit = 0;
    let sourceSteps = 0;
    let avatarSteps = 0;
    let workflowSteps = 0;
    let usageRecords = 0;
    let remappedLegacyPwKeys = 0;
    let exportedCardKeys = 0;
    const ctxDomainTables: string[] = [];

    try {
      // 5a. 迁移全部 15 张（及历史）ctx_* 领域表到 context.db（排除 context.db 自身 4 张自包含基础设施表）
      const infraCtx = new Set(["ctx_kv", "ctx_work", "ctx_effect", "ctx_audit"]);
      const srcTables = src
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ESCAPE '\\' ORDER BY name ASC")
        .all("ctx\\_%") as Array<{ name: string }>;
      ctxDb.tx(() => {
        for (const t of srcTables) {
          if (infraCtx.has(t.name)) continue;
          copyTableVerbatim(src, ctxDb.db, t.name);
          ctxDomainTables.push(t.name);
        }
      });

      // 5b. 迁移 avatar.db 专属表：chat_session、seen、runs
      avStore.tx(() => {
        if (tableExists(src, "chat_session")) {
          avStore.db.exec("DROP TABLE IF EXISTS chat_session");
          copyTableVerbatim(src, avStore.db, "chat_session");
        }
        if (tableExists(src, "seen")) {
          const rows = src.prepare("SELECT id, kind, at FROM seen").all() as Array<{ id: string; kind: string; at: number }>;
          const ins = avStore.db.prepare("INSERT OR IGNORE INTO seen (id, kind, at) VALUES (?, ?, ?)");
          for (const r of rows) ins.run(r.id, r.kind, r.at);
        }
        if (tableExists(src, "runs")) {
          const rows = src
            .prepare("SELECT id, task_guid, harness, role, status, started, ended, cwd, summary, log FROM runs ORDER BY id ASC")
            .all() as Array<Record<string, unknown>>;
          const ins = avStore.db.prepare(
            "INSERT INTO runs (id, task_guid, harness, role, status, started, ended, cwd, summary, log) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          );
          for (const r of rows) {
            ins.run(
              r.id as number,
              r.task_guid as string,
              r.harness as string,
              r.role as string,
              r.status as string,
              r.started as number,
              (r.ended ?? null) as number | null,
              String(r.cwd ?? ""),
              String(r.summary ?? ""),
              String(r.log ?? ""),
            );
          }
        }
      });

      // 5c. 迁移 work（严格 ORDER BY seq ASC，且已过期未终结行统一重置 lease_owner='' / lease_until=0）
      const workMetaById = new Map<string, { kind: string; ref: string; summary: string }>();
      const workflowWorkIds = new Set<string>();
      const contextEffectIds = new Set<string>();

      if (tableExists(src, "work")) {
        const allWork = src.prepare("SELECT * FROM work ORDER BY seq ASC").all() as unknown as RawWorkRow[];
        sourceWork = allWork.length;

        const insAvWork = avStore.db.prepare(
          `INSERT INTO work
             (id, kind, ref, state, terminal, outcome, reason, attempts, next_at, lease_owner, lease_until, cancel, payload, error, created, updated)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const insWfWork = wfDb.db.prepare(
          `INSERT INTO wf_work
             (id, kind, ref, state, terminal, outcome, reason, attempts, next_at, lease_owner, lease_until, cancel, payload, error, created, updated)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const insCtxWork = ctxDb.db.prepare(
          `INSERT INTO ctx_work
             (id, kind, ref, state, terminal, outcome, reason, attempts, next_at, lease_owner, lease_until, cancel, payload, error, created, updated)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const insCtxEffect = ctxDb.db.prepare(
          `INSERT INTO ctx_effect
             (id, ref, op, state, terminal, outcome, reason, attempts, next_at, lease_owner, lease_until, cancel, payload, error, created, updated)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        avStore.tx(() => {
          wfDb.tx(() => {
            ctxDb.tx(() => {
              for (const w of allWork) {
                workMetaById.set(w.id, { kind: w.kind, ref: w.ref, summary: parseWorkSummary(w.payload) });
                // 活跃租约检查已通过：所有未终结行均已过期且无同机存活 PID，迁入时统一清空 lease_owner / lease_until
                const leaseOwner = "";
                const leaseUntil = 0;

                if (w.kind === "dispatch" || w.kind === "delivery") {
                  insWfWork.run(
                    w.id, w.kind, w.ref, w.state, w.terminal, w.outcome, w.reason,
                    w.attempts, w.next_at, leaseOwner, leaseUntil, w.cancel, w.payload, w.error, w.created, w.updated,
                  );
                  workflowWorkIds.add(w.id);
                  workflowWork++;
                } else if (w.kind === "context") {
                  insCtxWork.run(
                    w.id, w.kind, w.ref, w.state, w.terminal, w.outcome, w.reason,
                    w.attempts, w.next_at, leaseOwner, leaseUntil, w.cancel, w.payload, w.error, w.created, w.updated,
                  );
                  contextWork++;
                } else if (w.kind === "effect") {
                  const op = parseEffectOp(w.payload);
                  const isLegacyTerminalCtxDraft = w.terminal === 1 && w.ref.startsWith("ctx-draft:");
                  if (CONTEXT_EFFECT_OPS.has(op) || isLegacyTerminalCtxDraft) {
                    insCtxEffect.run(
                      w.id, w.ref, op || "legacy", w.state, w.terminal, w.outcome, w.reason,
                      w.attempts, w.next_at, leaseOwner, leaseUntil, w.cancel, w.payload, w.error, w.created, w.updated,
                    );
                    contextEffectIds.add(w.id);
                    contextEffects++;
                  } else {
                    insAvWork.run(
                      w.id, w.kind, w.ref, w.state, w.terminal, w.outcome, w.reason,
                      w.attempts, w.next_at, leaseOwner, leaseUntil, w.cancel, w.payload, w.error, w.created, w.updated,
                    );
                    avatarWork++;
                  }
                } else {
                  insAvWork.run(
                    w.id, w.kind, w.ref, w.state, w.terminal, w.outcome, w.reason,
                    w.attempts, w.next_at, leaseOwner, leaseUntil, w.cancel, w.payload, w.error, w.created, w.updated,
                  );
                  avatarWork++;
                }
              }
            });
          });
        });

        // 严格校验 work（含 effect）总行数守恒
        if (avatarWork + workflowWork + contextWork + contextEffects !== sourceWork) {
          throw new DbMigrationError(
            "work_count_mismatch",
            `work 行数校验失败：源库 ${sourceWork}，三库之和 ${avatarWork + workflowWork + contextWork + contextEffects}`,
          );
        }
      }

      // 5d. 迁移 steps + 全量回填 avatar.db.usage_records（steps LEFT JOIN work）
      if (tableExists(src, "steps")) {
        const stepCols = new Set((src.prepare("PRAGMA table_info(steps)").all() as Array<{ name: string }>).map((c) => c.name));
        const allSteps = src
          .prepare(
            `SELECT id, work_id, name, harness, status, owner, pid, log, summary, started, ended,
                    ${stepCols.has("tokens_in") ? "tokens_in" : "0 AS tokens_in"},
                    ${stepCols.has("tokens_out") ? "tokens_out" : "0 AS tokens_out"},
                    ${stepCols.has("cost_usd") ? "cost_usd" : "0 AS cost_usd"},
                    ${stepCols.has("duration_ms") ? "duration_ms" : "0 AS duration_ms"},
                    ${stepCols.has("session") ? "session" : "'' AS session"}
             FROM steps ORDER BY id ASC`,
          )
          .all() as unknown as RawStepRow[];
        sourceSteps = allSteps.length;

        const insAvStep = avStore.db.prepare(
          `INSERT INTO steps (id, work_id, name, harness, status, owner, pid, log, summary, started, ended, tokens_in, tokens_out, cost_usd, duration_ms, session)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const insWfStep = wfDb.db.prepare(
          `INSERT INTO wf_steps (id, work_id, name, harness, status, owner, pid, log, summary, started, ended, session)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        avStore.tx(() => {
          wfDb.tx(() => {
            for (const s of allSteps) {
              const meta = workMetaById.get(s.work_id);
              const tokensIn = Number(s.tokens_in ?? 0) || 0;
              const tokensOut = Number(s.tokens_out ?? 0) || 0;
              const costUsd = Number(s.cost_usd ?? 0) || 0;
              const durationMs = Number(s.duration_ms ?? 0) || (s.ended ? Math.max(0, s.ended - s.started) : 0);
              const session = String(s.session ?? "");

              if (workflowWorkIds.has(s.work_id)) {
                insWfStep.run(s.id, s.work_id, s.name, s.harness, s.status, s.owner, s.pid, s.log, s.summary, s.started, s.ended ?? null, session);
                workflowSteps++;
              } else {
                insAvStep.run(
                  s.id, s.work_id, s.name, s.harness, s.status, s.owner, s.pid, s.log, s.summary, s.started, s.ended ?? null,
                  tokensIn, tokensOut, costUsd, durationMs, session,
                );
                avatarSteps++;
              }

              // 全量回填所有 harness 步骤（无 harness 的确定性 verify 命令不计入 usage_records）
              if (s.harness && s.harness.trim()) {
                avLedger.recordUsageRow({
                  work_id: s.work_id,
                  work_kind: meta?.kind ?? "",
                  work_ref: meta?.ref ?? "",
                  work_summary: meta?.summary ?? "",
                  step_id: s.id,
                  step_name: s.name,
                  harness: s.harness,
                  tokens_in: tokensIn,
                  tokens_out: tokensOut,
                  cost_usd: costUsd,
                  duration_ms: durationMs,
                  at: s.started,
                });
                usageRecords++;
              }
            }
          });
        });

        if (avatarSteps + workflowSteps !== sourceSteps) {
          throw new DbMigrationError(
            "steps_count_mismatch",
            `steps 行数校验失败：源库 ${sourceSteps}，avatar(${avatarSteps}) + workflow(${workflowSteps})`,
          );
        }
      }

      // 5e. 迁移 audit（三库之和严格等于旧库）
      if (tableExists(src, "audit")) {
        const allAudit = src.prepare("SELECT * FROM audit ORDER BY id ASC").all() as unknown as RawAuditRow[];
        sourceAudit = allAudit.length;
        const insAvAudit = avStore.db.prepare(
          "INSERT INTO audit (at, source, actor, command, target, args, ok, message) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        );
        const insWfAudit = wfDb.db.prepare(
          "INSERT INTO wf_audit (at, source, actor, command, target, args, ok, message) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        );
        const insCtxAudit = ctxDb.db.prepare(
          "INSERT INTO ctx_audit (at, source, actor, command, target, args, ok, message) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        );
        avStore.tx(() => {
          wfDb.tx(() => {
            ctxDb.tx(() => {
              for (const a of allAudit) {
                if (a.command.startsWith("context.") || a.command.startsWith("kb.")) {
                  insCtxAudit.run(a.at, a.source, a.actor, a.command, a.target, a.args, a.ok, a.message);
                  contextAudit++;
                } else if (a.command.startsWith("dispatch.") || a.command.startsWith("delivery.")) {
                  insWfAudit.run(a.at, a.source, a.actor, a.command, a.target, a.args, a.ok, a.message);
                  workflowAudit++;
                } else {
                  insAvAudit.run(a.at, a.source, a.actor, a.command, a.target, a.args, a.ok, a.message);
                  avatarAudit++;
                }
              }
            });
          });
        });
        if (avatarAudit + workflowAudit + contextAudit !== sourceAudit) {
          throw new DbMigrationError(
            "audit_count_mismatch",
            `audit 行数校验失败：源库 ${sourceAudit}，三库之和 ${avatarAudit + workflowAudit + contextAudit}`,
          );
        }
      }

      // 5f. 迁移 kv（先执行旧版 v1 pw 键预重映射，再按精确前缀分库；已有新键时不覆盖）
      if (tableExists(src, "kv")) {
        const kvRows = src.prepare("SELECT k, v FROM kv ORDER BY k ASC").all() as Array<{ k: string; v: string }>;
        const kvMap = new Map<string, string>(kvRows.map((r) => [r.k, r.v]));

        const insAvKv = avStore.db.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)");
        const insAvKvIgnore = avStore.db.prepare("INSERT OR IGNORE INTO kv (k, v) VALUES (?, ?)");
        const insWfKv = wfDb.db.prepare("INSERT OR REPLACE INTO wf_kv (k, v) VALUES (?, ?)");
        const insCtxKv = ctxDb.db.prepare("INSERT OR REPLACE INTO ctx_kv (k, v) VALUES (?, ?)");

        avStore.tx(() => {
          wfDb.tx(() => {
            ctxDb.tx(() => {
              // 第一遍：先写非重映射的原生键，确保已有 pw.* 优先不被旧 v1 ctx.* 覆盖
              for (const { k, v } of kvRows) {
                if (LEGACY_PW_DROP_KEYS.has(k)) continue;
                if (k in LEGACY_PW_EXACT_REMAP) continue;
                if (k.startsWith(LEGACY_PW_REPLY_STARTED_PREFIX)) continue;

                if (k === "delivery.rev" || k.startsWith("worktree.") || k.startsWith("dispatch.worker_session_released.")) {
                  insWfKv.run(k, v);
                } else if (k.startsWith("effect.result.")) {
                  const fxId = k.slice("effect.result.".length);
                  if (contextEffectIds.has(fxId)) insCtxKv.run(k, v);
                  else insAvKv.run(k, v);
                } else if (k.startsWith("ctx.") || k.startsWith("kb.") || k.startsWith("op.task.create_own.")) {
                  insCtxKv.run(k, v);
                } else {
                  insAvKv.run(k, v);
                  if (opts.exportCardKeys && k.startsWith("card.msg.ctx-")) {
                    insCtxKv.run(k, v);
                    exportedCardKeys++;
                  }
                }
              }

              // 第二遍：旧版 v1 pw 键预重映射到 avatar.db（已有新键时不覆盖）
              for (const [oldKey, newKey] of Object.entries(LEGACY_PW_EXACT_REMAP)) {
                const val = kvMap.get(oldKey);
                if (val === undefined) continue;
                const r = insAvKvIgnore.run(newKey, val);
                if (Number(r.changes) > 0) remappedLegacyPwKeys++;
              }
              for (const { k, v } of kvRows) {
                if (!k.startsWith(LEGACY_PW_REPLY_STARTED_PREFIX)) continue;
                const suffix = k.slice(LEGACY_PW_REPLY_STARTED_PREFIX.length);
                if (!suffix) continue;
                const r = insAvKvIgnore.run(`pw.reply_started.${suffix}`, v);
                if (Number(r.changes) > 0) remappedLegacyPwKeys++;
              }
            });
          });
        });

        // 关键键校验：delivery.rev 与 op.task.create_own.*
        const srcRev = kvMap.get("delivery.rev");
        if (srcRev !== undefined && wfDb.get("delivery.rev") !== srcRev) {
          throw new DbMigrationError("kv_verify_failed", "关键键 delivery.rev 迁移核对失败");
        }
        for (const { k, v } of kvRows) {
          if (k.startsWith("op.task.create_own.") && ctxDb.get(k) !== v) {
            throw new DbMigrationError("kv_verify_failed", `关键键 ${k} 迁移核对失败`);
          }
        }
      }

      // 将三个临时库的 WAL checkpoint 回主文件并校验全部落盘后关闭，确保 fs.rename 单文件自包含
      assertWalCheckpointTruncated(avStore.db, "avatar.db.migrating");
      assertWalCheckpointTruncated(wfDb.db, "workflow.db.migrating");
      assertWalCheckpointTruncated(ctxDb.db, "context.db.migrating");
    } finally {
      try { avStore.db.close(); } catch { /* ignore */ }
      try { wfDb.close(); } catch { /* ignore */ }
      try { ctxDb.close(); } catch { /* ignore */ }
    }

    // 清理临时库伴随的空 -wal / -shm / -journal，以及目标路径可能残留的孤儿 sidecar（防人工删 .db 恢复后挂接旧 WAL 损坏新库）
    for (const p of [avTmp, wfTmp, ctxTmp, avatarPath, workflowPath, contextPath]) {
      removeSqliteSidecars(p);
    }

    // 步骤 6：依次原子 rename 三个临时库到目标路径；全部成功后才写入 migration.v2_split_done
    opts.beforeRename?.("avatar.db");
    fs.renameSync(avTmp, avatarPath);
    renamedAny = true;
    opts.beforeRename?.("workflow.db");
    fs.renameSync(wfTmp, workflowPath);
    opts.beforeRename?.("context.db");
    fs.renameSync(ctxTmp, contextPath);

    const marker = new Date(now).toISOString();
    const writeMark = (p: string, tbl: "kv" | "wf_kv" | "ctx_kv") => {
      const d = new DatabaseSync(p);
      try {
        d.prepare(`INSERT OR REPLACE INTO ${tbl} (k, v) VALUES (?, ?)`).run(MIGRATION_MARKER_KEY, marker);
      } finally {
        d.close();
      }
    };
    writeMark(avatarPath, "kv");
    writeMark(workflowPath, "wf_kv");
    writeMark(contextPath, "ctx_kv");

    return {
      status: "migrated",
      dataDir: dir,
      backupFile,
      marker,
      counts: {
        sourceWork,
        avatarWork,
        workflowWork,
        contextWork,
        contextEffects,
        sourceAudit,
        avatarAudit,
        workflowAudit,
        contextAudit,
        sourceSteps,
        avatarSteps,
        workflowSteps,
        usageRecords,
        ctxDomainTables,
        remappedLegacyPwKeys,
        exportedCardKeys,
      },
    };
  } catch (err) {
    // 仅在尚未发生任何目标文件 rename 时清理 *.db.migrating；若已中途 rename，保留现场让状态 3 fail-closed 拦截
    if (!renamedAny) {
      removeSqliteFiles(avTmp);
      removeSqliteFiles(wfTmp);
      removeSqliteFiles(ctxTmp);
    }
    throw err;
  } finally {
    try { src.close(); } catch { /* ignore */ }
  }
}
