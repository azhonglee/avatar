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
} from "./gateway/daemon-core.ts";
import { killGroup, spawnDaemonProbeSync, spawnDaemonProcess } from "./util.ts";

/**
 * Avatar (personal-agent) 后台常驻与单实例锁配置。
 *
 * 复用零依赖共享内核 src/gateway/daemon-core.ts，同时注入：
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
    scriptSuffixes: ["/src/cli.ts", "/bin/pa"],
    packageName: "personal-agent",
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

/**
 * 在对被停 daemon 触发 SIGKILL 之前收集仅归属于 targetPids 的活跃 harness 进程组：
 *   - 优先按 daemon.heartbeat 中的精确 owner（含 randomUUID）匹配，彻底杜绝历史遗留 PID 复用误杀；
 *   - 其次按 `${hostname}:${targetPid}:` 精确前缀匹配，不触碰并发 CLI 作业（pa dispatch / pa ask 等）；
 *   - 带 PRAGMA busy_timeout 避免被并发写入阻塞。
 */
export function collectOwnedRunningHarnessGroups(dataDir: string, targetPids: ReadonlySet<number>): number[] {
  const dbPath = path.join(dataDir, "state.db");
  if (!fs.existsSync(dbPath) || !targetPids.size) return [];
  const host = os.hostname();
  const selfPgid = getDaemonProcessGroupId(process.pid);
  const pgids = new Set<number>();

  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 3000;");
      let exactOwner: string | undefined;
      try {
        const hbRow = db.prepare("SELECT v FROM kv WHERE k = 'daemon.heartbeat'").get() as { v: string } | undefined;
        if (hbRow?.v) {
          const sep = hbRow.v.lastIndexOf("|");
          const candidate = sep > 0 ? hbRow.v.slice(0, sep) : "";
          const parts = candidate.split(":");
          if (parts.length >= 3 && parts[0] === host && targetPids.has(Number(parts[1]))) {
            exactOwner = candidate;
          }
        }
      } catch {
        // kv 表不存在时忽略
      }

      const rows = db
        .prepare("SELECT DISTINCT pid, owner FROM steps WHERE status = 'running' AND pid > 1 AND owner != ''")
        .all() as { pid: number; owner: string }[];

      for (const row of rows) {
        const pgid = row.pid;
        if (!Number.isSafeInteger(pgid) || pgid <= 1 || pgid === process.pid || pgid === selfPgid) continue;
        const owner = String(row.owner ?? "");
        const matched = exactOwner
          ? owner === exactOwner
          : (() => {
              const parts = owner.split(":");
              return parts.length >= 2 && parts[0] === host && targetPids.has(Number(parts[1]));
            })();
        if (matched && isProcessGroupAlive(pgid)) pgids.add(pgid);
      }
    } finally {
      db.close();
    }
  } catch {
    return [];
  }

  return [...pgids];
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

export function stopPaDaemon(opts: StopPaDaemonOptions): Promise<StopPaDaemonResult> {
  return stopDaemon(PA_PROFILE, {
    ...opts,
    prepareForceKill: ({ pid, childWorkers, dataDir }) => {
      const pgids = collectOwnedRunningHarnessGroups(dataDir, new Set<number>([pid, ...childWorkers]));
      return () => terminateHarnessGroups(pgids);
    },
  });
}
