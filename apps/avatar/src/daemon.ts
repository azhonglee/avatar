import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  acquireDaemonLock,
  detectManagedForegroundMode,
  getDaemonProcessGroupId,
  isDaemonLockHeld,
  isExpectedDaemonProcess,
  notifyDaemonReady,
  readDaemonLockInfo,
  readDaemonLockPid,
  resolveDaemonPaths,
  runSupervisor,
  startDaemon,
  stopDaemon,
  watchParentDeath,
  type AcquireDaemonLockResult,
  type DaemonLockHandle,
  type DaemonLockInfo,
  type DaemonMode,
  type DaemonPaths,
  type DaemonProfile,
  type RunSupervisorOptions,
  type StartDaemonOptions,
  type StartDaemonResult,
  type StopDaemonOptions,
  type StopDaemonResult,
  type SystemdProbeIo,
} from "./daemon-core.ts";
import { killGroup, spawnDaemonProbeSync, spawnDaemonProcess } from "./util.ts";

/**
 * Avatar (personal-agent) 后台常驻与单实例锁配置。
 *
 * 复用零依赖共享内核 src/daemon-core.ts（与 packages/feishu-gateway 独立），同时注入：
 *   - src/util.ts 的显式守护子进程 helper（spawnDaemonProcess / spawnDaemonProbeSync）；
 *   - 90s 优雅停止超时，以及极端强杀时的账本精确 owner 作用域 detached harness 进程组清理。
 */

export const PA_READY_FD_ENV = "PA_DAEMON_READY_FD";
export const PA_RESTART_DELAY_ENV = "PA_RESTART_DELAY_MS";
export const PA_LOG_MAX_BYTES_ENV = "PA_LOG_MAX_BYTES";

export type PaDaemonMode = DaemonMode;
export type PaDaemonPaths = DaemonPaths;
export type PaLockInfo = DaemonLockInfo;
export type PaLockHandle = DaemonLockHandle;
export type AcquirePaLockResult = AcquireDaemonLockResult;
export type StartPaDaemonOptions = Omit<StartDaemonOptions, "forwardArgs">;
export type StartPaDaemonResult = StartDaemonResult;
export type RunPaSupervisorOptions = Omit<RunSupervisorOptions, "workerArgs">;
export type StopPaDaemonOptions = Omit<StopDaemonOptions, "prepareForceKill">;
export type StopPaDaemonResult = StopDaemonResult;

const PA_PROFILE: DaemonProfile = {
  serviceName: "personal-agent",
  logProcessLabel: "pa",
  defaultLogFileName: "daemon.log",
  envKeys: {
    lock: "PA_LOCK",
    log: "PA_LOG",
    logMaxBytes: PA_LOG_MAX_BYTES_ENV,
    readyFd: PA_READY_FD_ENV,
    restartDelay: PA_RESTART_DELAY_ENV,
  },
  defaults: {
    restartDelayMs: 10_000,
    startTimeoutMs: 20_000,
    stopTimeoutMs: 90_000,
    logMaxBytes: 20 * 1024 * 1024,
  },
  processIdentity: {
    allowedBinaryNames: ["pa"],
    scriptSuffixes: ["/apps/avatar/src/cli.ts", "/apps/avatar/bin/pa", "/src/cli.ts", "/bin/pa"],
    packageName: "avatar",
    checkoutRules: [
      { suffix: "/src/cli.ts", packageName: "avatar" },
      { suffix: "/bin/pa", packageName: "avatar" },
      { suffix: "/apps/avatar/src/cli.ts", packageName: "personal-agent" },
      { suffix: "/apps/avatar/bin/pa", packageName: "personal-agent" },
      { suffix: "/src/cli.ts", packageName: "personal-agent" },
      { suffix: "/bin/pa", packageName: "personal-agent" },
    ],
  },
  systemdStopHint: (pid) =>
    `当前 personal-agent 由 systemd 托管运行（PID ${pid}），请使用 \`systemctl --user stop personal-agent\`（或重启 \`systemctl --user restart personal-agent\`）`,
  /** EX_CONFIG (78)：配置未迁移至 config_version: 2 等致命配置错误不进入重启循环 */
  nonRetryableExitCodes: [78],
  runner: {
    spawnHost(cmd, args, opts) {
      return spawnDaemonProcess(cmd, args, { ...opts, preserveHostEnv: true });
    },
    spawnLock(cmd, args, opts) {
      return spawnDaemonProcess(cmd, args, { ...opts, preserveHostEnv: false });
    },
    probeSync(cmd, args, opts) {
      return spawnDaemonProbeSync(cmd, args, { env: opts.env, stdio: ["ignore", "ignore", "pipe"] });
    },
  },
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 被停 daemon 名下仍在运行的步骤（pid 为 harness 进程组；session 为该步骤登记的外部 agent 会话 JSON）。 */
interface OwnedRunningStep {
  pid: number;
  session: string;
}

/**
 * 在对被停 daemon 触发 SIGKILL 之前收集仅归属于 targetPids 的运行中步骤：
 *   - 优先按 daemon.heartbeat 中的精确 owner（含 randomUUID）匹配，彻底杜绝历史遗留 PID 复用误杀；
 *   - 其次按 `${hostname}:${targetPid}:` 精确前缀匹配，不触碰并发 CLI 作业（pa dispatch / pa ask 等）；
 *   - 带 PRAGMA busy_timeout 避免被并发写入阻塞；旧库没有 session 列时按空串处理。
 */
function collectStepsFromDb(
  dbPath: string,
  table: "steps" | "wf_steps",
  host: string,
  targetPids: ReadonlySet<number>,
  exactOwner: string | undefined,
  out: OwnedRunningStep[],
): void {
  if (!fs.existsSync(dbPath)) return;
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 3000;");
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      if (!cols.length) return;
      const hasSession = cols.some((c) => c.name === "session");
      const rows = db
        .prepare(`SELECT pid, owner, ${hasSession ? "session" : "'' AS session"} FROM ${table} WHERE status = 'running' AND owner != ''`)
        .all() as { pid: number; owner: string; session: string }[];
      for (const row of rows) {
        const owner = String(row.owner ?? "");
        const matched = exactOwner
          ? owner === exactOwner
          : (() => {
              const parts = owner.split(":");
              return parts.length >= 2 && parts[0] === host && targetPids.has(Number(parts[1]));
            })();
        if (matched) out.push({ pid: Number(row.pid) || 0, session: String(row.session ?? "") });
      }
    } finally {
      db.close();
    }
  } catch {
    // 忽略单库缺失或表不存在
  }
}

function readHeartbeatOwner(dbPath: string, host: string, targetPids: ReadonlySet<number>): string | undefined {
  if (!fs.existsSync(dbPath)) return undefined;
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 3000;");
      const hbRow = db.prepare("SELECT v FROM kv WHERE k = 'daemon.heartbeat'").get() as { v: string } | undefined;
      if (!hbRow?.v) return undefined;
      const sep = hbRow.v.lastIndexOf("|");
      const candidate = sep > 0 ? hbRow.v.slice(0, sep) : "";
      const parts = candidate.split(":");
      if (parts.length >= 3 && parts[0] === host && targetPids.has(Number(parts[1]))) return candidate;
    } finally {
      db.close();
    }
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * 聚合扫描 `avatar.db`（`steps`，含 context/chat/job 在途步骤）与 `workflow.db`（`wf_steps`，dispatch/delivery）；
 * 尚未完成拆库迁移时回退只读扫描旧 `state.db`。
 */
function collectOwnedRunningSteps(dataDir: string, targetPids: ReadonlySet<number>): OwnedRunningStep[] {
  if (!targetPids.size) return [];
  const host = os.hostname();
  const avatarDb = path.join(dataDir, "avatar.db");
  const workflowDb = path.join(dataDir, "workflow.db");
  const legacyDb = path.join(dataDir, "state.db");
  const hasSplit = fs.existsSync(avatarDb) || fs.existsSync(workflowDb);
  const exactOwner = readHeartbeatOwner(avatarDb, host, targetPids) ?? (!hasSplit ? readHeartbeatOwner(legacyDb, host, targetPids) : undefined);
  const out: OwnedRunningStep[] = [];
  if (hasSplit) {
    collectStepsFromDb(avatarDb, "steps", host, targetPids, exactOwner, out);
    collectStepsFromDb(workflowDb, "wf_steps", host, targetPids, exactOwner, out);
  } else {
    collectStepsFromDb(legacyDb, "steps", host, targetPids, exactOwner, out);
  }
  return out;
}

/** 被停 daemon 名下仍存活的 harness 进程组（排除自身与自身进程组）。 */
export function collectOwnedRunningHarnessGroups(dataDir: string, targetPids: ReadonlySet<number>): number[] {
  const selfPgid = getDaemonProcessGroupId(process.pid);
  const pgids = new Set<number>();
  for (const { pid } of collectOwnedRunningSteps(dataDir, targetPids)) {
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid || pid === selfPgid) continue;
    if (isProcessGroupAlive(pid)) pgids.add(pid);
  }
  return [...pgids];
}

/** 被停 daemon 名下运行中步骤登记的外部 agent 会话（原始 JSON，去重；由调用方解析与校验）。 */
export function collectOwnedRunningSessions(dataDir: string, targetPids: ReadonlySet<number>): string[] {
  return [...new Set(collectOwnedRunningSteps(dataDir, targetPids).map((s) => s.session).filter(Boolean))];
}

async function terminateHarnessGroups(pgids: number[]): Promise<void> {
  if (!pgids.length) return;
  for (const pgid of pgids) killGroup(pgid, "SIGTERM");
  await sleep(500);
  for (const pgid of pgids) {
    if (isProcessGroupAlive(pgid)) killGroup(pgid, "SIGKILL");
  }
}

export function detectPaManagedForegroundMode(
  env: NodeJS.ProcessEnv = process.env,
  opts?: { isTty?: boolean; parentIsSystemd?: boolean; probeIo?: SystemdProbeIo },
): "systemd" | "container" | undefined {
  return detectManagedForegroundMode(env, opts);
}

export function resolvePaDaemonPaths(dataDir: string, env: NodeJS.ProcessEnv = process.env): PaDaemonPaths {
  return resolveDaemonPaths(PA_PROFILE, dataDir, env);
}

export function readPaLockInfo(lockFile: string): PaLockInfo {
  return readDaemonLockInfo(lockFile);
}

export function readPaLockPid(lockFile: string): number | undefined {
  return readDaemonLockPid(lockFile);
}

export function isPaLockHeld(lockFile: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return isDaemonLockHeld(PA_PROFILE, lockFile, env);
}

export function isExpectedPaProcess(pid: number, cliFile?: string): boolean {
  return isExpectedDaemonProcess(pid, PA_PROFILE, cliFile);
}

export function acquirePaLock(opts: {
  dataDir: string;
  ownerPid?: number;
  mode: PaDaemonMode;
  env?: NodeJS.ProcessEnv;
}): Promise<AcquirePaLockResult> {
  return acquireDaemonLock(PA_PROFILE, opts);
}

export function notifyPaDaemonReady(): void {
  notifyDaemonReady(PA_PROFILE);
}

export function watchPaParentDeath(onParentExit: () => void): () => void {
  return watchParentDeath(onParentExit);
}

export function startPaDaemon(opts: StartPaDaemonOptions): Promise<StartPaDaemonResult> {
  return startDaemon(PA_PROFILE, opts);
}

export function runPaSupervisor(opts: RunPaSupervisorOptions): Promise<void> {
  return runSupervisor(PA_PROFILE, opts);
}

export function stopPaDaemon(
  opts: StopPaDaemonOptions & {
    /**
     * 强制终止后结束 harness 进程组清理覆盖不到的外部会话执行者（如 acpx 脱离的 queue owner）。
     * 由装配层注入（内核不理解会话格式）；参数为运行中步骤登记的会话 JSON。失败只记日志，不影响停机结果。
     */
    retireSessions?: (sessions: string[]) => Promise<void>;
  },
): Promise<StopPaDaemonResult> {
  const { retireSessions, ...rest } = opts;
  return stopDaemon(PA_PROFILE, {
    ...rest,
    prepareForceKill: ({ pid, childWorkers, dataDir }) => {
      const owners = new Set<number>([pid, ...childWorkers]);
      const pgids = collectOwnedRunningHarnessGroups(dataDir, owners);
      const sessions = retireSessions ? collectOwnedRunningSessions(dataDir, owners) : [];
      return async () => {
        await terminateHarnessGroups(pgids);
        if (!sessions.length || !retireSessions) return;
        try {
          await retireSessions(sessions);
        } catch {
          // 尽力而为：会话退役失败不改变停机结果（重启接管时派单仍会 fail-closed 退役 inflight 会话）
        }
      };
    },
  });
}
