import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Readable } from "node:stream";
import { killGroup, spawnDaemonProbeSync, spawnDaemonProcess } from "./util.ts";

/**
 * Avatar (personal-agent) 后台常驻与单实例锁管理。
 *
 * 核心设计：
 *   - 所有子进程均经 src/util.ts 的 spawnDaemonProcess / spawnDaemonProbeSync 启动；
 *   - 独占锁由轻量 lock-holder 子进程经 stdin 管道持有，宿主退出或 kill -9 即刻自动释放，
 *     且不向 worker 或 lark-cli / acpx 等任何孙进程泄漏锁 fd；
 *   - 后台 run（supervisor）、前台 run -v、systemd 与容器 PID 1 共用同一把 <data_dir>/daemon.lock；
 *   - supervisor 与 worker 经 stdin 管道绑定生死，supervisor 异常退出时 worker 毫秒级自动优雅退出，不留孤儿；
 *   - 就绪握手使用 fd 3 匿名管道（零磁盘临时文件，仅收到真实 ready 才进入崩溃自动重启）；
 *   - 优雅停止超时为 90s（与 systemd 对齐）；极端强杀时同步清理账本中仍处于 running 的 detached harness 进程组；
 *   - supervisor 内置按大小轮转日志（默认 20 MiB + 1 份备份）与 SIGHUP 热重开，不篡改用户 umask。
 */

export const PA_READY_FD_ENV = "PA_DAEMON_READY_FD";
export const PA_RESTART_DELAY_ENV = "PA_RESTART_DELAY_MS";
export const PA_LOG_MAX_BYTES_ENV = "PA_LOG_MAX_BYTES";

const LOCK_CONFLICT_EXIT = 75;
const LOCK_IO_EXIT = 74;
const DEFAULT_RESTART_DELAY_MS = 10_000;
const DEFAULT_START_TIMEOUT_MS = 20_000;
const DEFAULT_STOP_TIMEOUT_MS = 90_000;
const DEFAULT_LOG_MAX_BYTES = 20 * 1024 * 1024;
const MIN_LOG_MAX_BYTES = 1024;
const MAX_FIRST_ERROR_TAIL = 4096;

export type PaDaemonMode = "supervisor" | "foreground" | "systemd" | "container";

export interface PaDaemonPaths {
  lockFile: string;
  logFile: string;
}

export interface PaLockInfo {
  pid?: number;
  mode?: PaDaemonMode;
}

export interface PaLockHandle {
  readonly lockFile: string;
  readonly pid: number;
  readonly mode: PaDaemonMode;
  release(): Promise<void>;
}

export type AcquirePaLockResult =
  | { status: "acquired"; handle: PaLockHandle }
  | { status: "conflict"; holderPid?: number; holderMode?: PaDaemonMode; lockFile: string };

export interface StartPaDaemonOptions {
  dataDir: string;
  cliFile: string;
  startTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export type StartPaDaemonResult =
  | { status: "already_running"; pid?: number; mode?: PaDaemonMode; logFile: string; lockFile: string }
  | { status: "started"; pid: number; childPid?: number; timedOutReady?: boolean; logFile: string; lockFile: string };

export interface RunPaSupervisorOptions {
  dataDir: string;
  cliFile: string;
  restartDelayMs?: number;
  logMaxBytes?: number;
}

export interface StopPaDaemonOptions {
  dataDir: string;
  cliFile?: string;
  gracefulTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export type StopPaDaemonResult =
  | { status: "not_running"; lockFile: string }
  | { status: "stopped"; pid: number; forced: boolean; lockFile: string };

interface HandshakePayload {
  ok: boolean;
  code?: "already_running";
  pid?: number;
  childPid?: number;
  holderPid?: number;
  holderMode?: PaDaemonMode;
  error?: string;
}

const LOCK_HOLDER_SCRIPT = [
  "set -u",
  "trap '' INT TERM HUP",
  'command -v flock >/dev/null 2>&1 || { echo "缺少 flock 命令，无法启用单实例锁" >&2; exit 127; }',
  `exec 9>>"$1" || { echo "无法打开锁文件 $1" >&2; exit ${LOCK_IO_EXIT}; }`,
  "flock -n 9",
  "rc=$?",
  `if [ "$rc" -eq 1 ]; then exit ${LOCK_CONFLICT_EXIT}; fi`,
  'if [ "$rc" -ne 0 ]; then echo "获取进程锁失败（flock 退出码 $rc）" >&2; exit "$rc"; fi',
  'printf "%s\\nmode=%s\\n" "$2" "$3" >"$1"',
  'printf "LOCKED\\n"',
  "IFS= read -r _ || true",
].join("\n");

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isInsideDir(target: string, baseDir: string): boolean {
  const rel = path.relative(path.resolve(baseDir), path.resolve(target));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** 仅对 dataDir 自身及其内部子目录收紧为 0700，绝不修改外部自定义父目录的既有权限。 */
function ensureDir(dir: string, privateRoot: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (isInsideDir(dir, privateRoot)) {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // 非属主目录忽略
    }
  }
}

function ensurePrivateFile(file: string, privateRoot: string): void {
  ensureDir(path.dirname(file), privateRoot);
  const fd = fs.openSync(file, "a", 0o600);
  fs.closeSync(fd);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // ignore
  }
}

/**
 * 检测当前是否已处于 systemd 托管或容器 PID 1 前台环境（避免旧单元/容器运行 `run` 进入重启循环）。
 * 仅在非交互式 TTY 下才采信 INVOCATION_ID / NOTIFY_SOCKET，避免 gnome-terminal / code-server / tmux.service 等
 * 继承了 INVOCATION_ID 的交互式终端被误判为 systemd 服务。
 */
export function detectPaManagedForegroundMode(env: NodeJS.ProcessEnv = process.env): "systemd" | "container" | undefined {
  if (process.pid === 1) return "container";
  const isTty = !!(process.stdin.isTTY || process.stdout.isTTY);
  if (!isTty && (env.INVOCATION_ID?.trim() || env.NOTIFY_SOCKET?.trim())) return "systemd";
  return undefined;
}

export function resolvePaDaemonPaths(dataDir: string, env: NodeJS.ProcessEnv = process.env): PaDaemonPaths {
  const lockFile = env.PA_LOCK?.trim() || path.join(dataDir, "daemon.lock");
  const logFile = env.PA_LOG?.trim() || path.join(dataDir, "logs", "daemon.log");
  return { lockFile, logFile };
}

export function readPaLockInfo(lockFile: string): PaLockInfo {
  try {
    const lines = fs.readFileSync(lockFile, "utf8").split(/\r?\n/);
    const first = lines[0]?.trim() ?? "";
    const second = lines[1]?.trim() ?? "";
    const m = second.match(/^mode=(supervisor|foreground|systemd|container)$/);
    const mode = m ? (m[1] as PaDaemonMode) : undefined;
    const minPid = mode === "container" ? 1 : 2;
    const pid = /^\d+$/.test(first) && Number(first) >= minPid ? Number(first) : undefined;
    return { pid, mode };
  } catch {
    return {};
  }
}

export function readPaLockPid(lockFile: string): number | undefined {
  return readPaLockInfo(lockFile).pid;
}

function isZombieOrDead(pid: number): boolean {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeIdx = stat.lastIndexOf(")");
    if (closeIdx < 0) return false;
    const state = stat.slice(closeIdx + 2).trim().split(/\s+/)[0];
    return state === "Z" || state === "X" || state === "x";
  } catch {
    return false;
  }
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return !isZombieOrDead(pid);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * 共享锁探测（flock -s -n）：
 *   - 锁文件不存在返回 false；存在但不可读返回错误（fail-closed）；
 *   - 缺失 flock 返回 127 并抛错，绝不伪装为已运行。
 */
export function isPaLockHeld(lockFile: string, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    fs.lstatSync(lockFile);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new Error(`无法访问锁文件 ${lockFile}：${(e as Error).message}`);
  }
  const probeScript = [
    "set -u",
    'command -v flock >/dev/null 2>&1 || { echo "缺少 flock 命令" >&2; exit 127; }',
    '[ -e "$1" ] || exit 0',
    `exec 9<"$1" || { echo "无法读取锁文件 $1" >&2; exit ${LOCK_IO_EXIT}; }`,
    "flock -s -n 9",
    "rc=$?",
    '[ "$rc" -eq 0 ] && exit 0',
    `[ "$rc" -eq 1 ] && exit ${LOCK_CONFLICT_EXIT}`,
    'exit "$rc"',
  ].join("\n");
  const res = spawnDaemonProbeSync("/bin/sh", ["-c", probeScript, "_", lockFile], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  if (res.error) throw new Error(`检测进程锁失败：${res.error.message}`);
  if (res.status === LOCK_CONFLICT_EXIT) return true;
  if (res.status === 0) return false;
  const detail = (res.stderr ?? "").trim();
  throw new Error(
    `检测进程锁失败（退出码 ${res.status ?? "null"}，请确认系统已安装 flock 且锁文件可读）${detail ? `：${detail}` : ""}`,
  );
}

/** 精确校验目标 PID 的 argv，非 procfs 或读取失败均 fail-closed 返回 false，防止宽松子串误杀无关进程。 */
export function isExpectedPaProcess(pid: number, cliFile?: string): boolean {
  if (!fs.existsSync("/proc/self")) return false;
  let argv: string[];
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    argv = raw.split("\0").filter(Boolean);
  } catch {
    return false;
  }
  if (!argv.length) return false;
  const exe = path.basename(argv[0]);
  const allowedExes = new Set(["node", "nodejs", path.basename(process.execPath), "sh", "bash", "dash", "pa"]);
  if (!allowedExes.has(exe)) return false;
  if (!argv.includes("run")) return false;

  const normalizedCli = cliFile ? path.resolve(cliFile) : undefined;
  return argv.some((arg, idx) => {
    if (idx === 0 && path.basename(arg) === "pa") return true;
    const norm = arg.replace(/\\/g, "/");
    if (normalizedCli && path.resolve(arg) === normalizedCli) return true;
    return norm.endsWith("/src/cli.ts") || norm === "src/cli.ts" || norm.endsWith("/bin/pa") || norm === "bin/pa";
  });
}

function getProcessGroupId(pid: number): number | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeIdx = stat.lastIndexOf(")");
    if (closeIdx < 0) return undefined;
    const fields = stat.slice(closeIdx + 2).trim().split(/\s+/);
    const pgrp = Number(fields[2]);
    return Number.isSafeInteger(pgrp) && pgrp > 1 ? pgrp : undefined;
  } catch {
    return undefined;
  }
}

function findExpectedChildPids(parentPid: number, cliFile?: string): number[] {
  const pids: number[] = [];
  if (!fs.existsSync("/proc/self")) return pids;
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid <= 1 || pid === parentPid) continue;
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeIdx = stat.lastIndexOf(")");
      if (closeIdx < 0) continue;
      const fields = stat.slice(closeIdx + 2).trim().split(/\s+/);
      const ppid = Number(fields[1]);
      if (ppid === parentPid && isExpectedPaProcess(pid, cliFile)) pids.push(pid);
    } catch {
      // ignore
    }
  }
  return pids;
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
  const selfPgid = getProcessGroupId(process.pid);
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

/** 清理已精确归属被强杀 daemon 的 detached harness 进程组（按组存活检测，防止组长先死残留子 agent）。 */
async function terminateHarnessGroups(pgids: number[]): Promise<void> {
  if (!pgids.length) return;
  for (const pgid of pgids) killGroup(pgid, "SIGTERM");
  await sleep(500);
  for (const pgid of pgids) {
    if (isProcessGroupAlive(pgid)) killGroup(pgid, "SIGKILL");
  }
}

function tryAcquireLockOnce(
  lockFile: string,
  ownerPid: number,
  mode: PaDaemonMode,
  env: NodeJS.ProcessEnv,
): Promise<{ status: "acquired"; handle: PaLockHandle } | { status: "conflict" }> {
  return new Promise((resolve, reject) => {
    const holder = spawnDaemonProcess("/bin/sh", ["-c", LOCK_HOLDER_SCRIPT, "_", lockFile, String(ownerPid), mode], {
      env,
      preserveHostEnv: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    holder.stdin?.on("error", () => undefined);

    let settled = false;
    let outBuf = "";
    let errBuf = "";

    const cleanupFailure = () => {
      holder.stdout?.destroy();
      holder.stderr?.destroy();
      try {
        holder.stdin?.end();
      } catch {
        // ignore
      }
    };

    holder.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      outBuf += chunk.toString("utf8");
      if (!outBuf.includes("LOCKED\n")) return;
      settled = true;
      holder.stdout?.destroy();
      holder.stderr?.destroy();
      holder.unref();
      let released = false;
      const release = async (): Promise<void> => {
        if (released) return;
        released = true;
        if (holder.exitCode !== null || holder.signalCode !== null) return;
        await new Promise<void>((done) => {
          const t = setTimeout(() => {
            try {
              holder.kill("SIGKILL");
            } catch {
              // ignore
            }
            done();
          }, 2_000);
          t.unref?.();
          holder.once("exit", () => {
            clearTimeout(t);
            done();
          });
          try {
            holder.stdin?.end();
          } catch {
            clearTimeout(t);
            done();
          }
        });
      };
      resolve({ status: "acquired", handle: { lockFile, pid: ownerPid, mode, release } });
    });

    holder.stderr?.on("data", (chunk: Buffer) => {
      if (errBuf.length < 2048) errBuf += chunk.toString("utf8");
    });

    holder.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanupFailure();
      reject(new Error(`启动锁守护进程失败：${err.message}`));
    });

    holder.once("exit", (code) => {
      if (settled) return;
      settled = true;
      cleanupFailure();
      if (code === LOCK_CONFLICT_EXIT) {
        resolve({ status: "conflict" });
        return;
      }
      const detail = errBuf.trim();
      reject(new Error(`获取进程锁失败（退出码 ${code ?? "null"}）${detail ? `：${detail}` : ""}`));
    });
  });
}

/**
 * 原子获取 Avatar 单实例独占锁（由轻量 lock-holder 经 stdin 管道持有，宿主退出/kill -9 即刻自动释放）。
 * 遇瞬时探测冲突自动退避重试，仅确认锁仍被持久持有时才返回 conflict。
 */
export async function acquirePaLock(opts: {
  dataDir: string;
  ownerPid?: number;
  mode: PaDaemonMode;
  env?: NodeJS.ProcessEnv;
}): Promise<AcquirePaLockResult> {
  const env = opts.env ?? process.env;
  const { lockFile } = resolvePaDaemonPaths(opts.dataDir, env);
  ensureDir(opts.dataDir, opts.dataDir);
  ensurePrivateFile(lockFile, opts.dataDir);

  const ownerPid = opts.ownerPid ?? process.pid;
  const backoff = [50, 100, 150];
  for (let i = 0; i <= backoff.length; i++) {
    const attempt = await tryAcquireLockOnce(lockFile, ownerPid, opts.mode, env);
    if (attempt.status === "acquired") return attempt;
    if (i < backoff.length) await sleep(backoff[i]);
  }

  if (!isPaLockHeld(lockFile, env)) {
    const finalTry = await tryAcquireLockOnce(lockFile, ownerPid, opts.mode, env);
    if (finalTry.status === "acquired") return finalTry;
    throw new Error(`无法获取进程锁 ${lockFile}（持续发生并发竞争），请稍后重试`);
  }

  const info = readPaLockInfo(lockFile);
  const holderPid =
    info.mode === "container" && info.pid === 1 ? 1 : info.pid && isAlive(info.pid) ? info.pid : undefined;
  return {
    status: "conflict",
    holderPid,
    holderMode: info.mode,
    lockFile,
  };
}

function writeHandshakeFd(fd: number, payload: HandshakePayload): void {
  try {
    fs.writeSync(fd, JSON.stringify(payload) + "\n", undefined, "utf8");
  } catch {
    // 对端可能已关闭，忽略 EPIPE
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
  }
}

function readHandshakeLine(stream: Readable): { promise: Promise<HandshakePayload | undefined>; cancel(): void } {
  let done = false;
  let buf = "";
  let resolveFn!: (v: HandshakePayload | undefined) => void;
  const promise = new Promise<HandshakePayload | undefined>((resolve) => {
    resolveFn = resolve;
  });

  const finish = (v: HandshakePayload | undefined) => {
    if (done) return;
    done = true;
    stream.off("data", onData);
    stream.off("end", onEnd);
    stream.off("close", onEnd);
    stream.off("error", onEnd);
    resolveFn(v);
  };

  const onData = (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    const nl = buf.indexOf("\n");
    if (nl < 0) return;
    const line = buf.slice(0, nl).trim();
    try {
      finish(JSON.parse(line) as HandshakePayload);
    } catch {
      finish(undefined);
    }
  };
  const onEnd = () => {
    const trimmed = buf.trim();
    if (trimmed) {
      try {
        return finish(JSON.parse(trimmed) as HandshakePayload);
      } catch {
        // fallthrough
      }
    }
    finish(undefined);
  };

  stream.on("data", onData);
  stream.once("end", onEnd);
  stream.once("close", onEnd);
  stream.once("error", onEnd);

  return {
    promise,
    cancel() {
      finish(undefined);
      stream.destroy();
    },
  };
}

function extractReadableError(snippet: string): string {
  const lines = snippet
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith("错误：")) return lines[i].slice("错误：".length).trim();
  }
  return lines.slice(-3).join(" | ");
}

/** 内置按大小轮转日志写入器（支持 SIGHUP 热重开配合标准 logrotate，I/O 异常降级不击溃 supervisor）。 */
class RotatingLogWriter {
  readonly file: string;
  readonly privateRoot: string;
  readonly maxBytes: number;
  private fd: number | undefined;
  private bytesWritten = 0;

  constructor(file: string, privateRoot: string, maxBytes: number) {
    this.file = file;
    this.privateRoot = privateRoot;
    this.maxBytes = Math.max(MIN_LOG_MAX_BYTES, maxBytes);
    this.open();
  }

  private open(): void {
    ensureDir(path.dirname(this.file), this.privateRoot);
    const fd = fs.openSync(this.file, "a", 0o600);
    this.fd = fd;
    try {
      fs.fchmodSync(fd, 0o600);
    } catch {
      // ignore
    }
    try {
      this.bytesWritten = fs.fstatSync(fd).size;
    } catch {
      this.bytesWritten = 0;
    }
  }

  private rotate(): void {
    this.close();
    try {
      fs.renameSync(this.file, `${this.file}.1`);
    } catch {
      // ignore
    }
    this.open();
  }

  reopen(): void {
    this.close();
    try {
      this.open();
    } catch {
      // 外部轮转瞬间或磁盘临时异常不击溃 supervisor，下次 write 再尝试重新打开
    }
  }

  write(chunk: Buffer | string): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if (!buf.length) return;
    try {
      if (this.fd === undefined) this.open();
      if (this.bytesWritten > 0 && this.bytesWritten + buf.length > this.maxBytes) {
        this.rotate();
      }
      if (this.fd !== undefined) {
        let offset = 0;
        while (offset < buf.length) {
          const n = fs.writeSync(this.fd, buf, offset, buf.length - offset);
          if (n <= 0) break;
          offset += n;
        }
        this.bytesWritten += offset;
      }
    } catch {
      // ENOSPC / EACCES 等 I/O 异常降级丢弃该条日志，关闭异常 fd 以便后续恢复，绝不击溃健康 worker
      this.close();
    }
  }

  close(): void {
    if (this.fd !== undefined) {
      try {
        fs.closeSync(this.fd);
      } catch {
        // ignore
      }
      this.fd = undefined;
    }
  }
}

/** 供工作进程（`pa run -v --_supervised`）在初始化并启动完成后通过 fd 3 通知 supervisor。 */
export function notifyPaDaemonReady(): void {
  const rawFd = process.env[PA_READY_FD_ENV]?.trim();
  delete process.env[PA_READY_FD_ENV];
  if (!rawFd || !/^\d+$/.test(rawFd)) return;
  const fd = Number(rawFd);
  if (fd < 3) return;
  writeHandshakeFd(fd, { ok: true, pid: process.pid });
}

/** 启动 Avatar 后台常驻守护进程（零临时文件，经 fd 3 匿名管道握手，保留用户 umask）。 */
export async function startPaDaemon(opts: StartPaDaemonOptions): Promise<StartPaDaemonResult> {
  const baseEnv = opts.env ?? process.env;
  const { lockFile, logFile } = resolvePaDaemonPaths(opts.dataDir, baseEnv);

  ensureDir(opts.dataDir, opts.dataDir);

  const childEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    [PA_READY_FD_ENV]: "3",
  };

  const child = spawnDaemonProcess(
    process.execPath,
    [
      "--experimental-strip-types",
      "--disable-warning=ExperimentalWarning",
      opts.cliFile,
      "run",
      "--_supervisor",
    ],
    {
      detached: true,
      stdio: ["ignore", "ignore", "pipe", "pipe"],
      env: childEnv,
      preserveHostEnv: true,
    },
  );

  let stderrBuf = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderrBuf.length < MAX_FIRST_ERROR_TAIL) stderrBuf += chunk.toString("utf8");
  });

  const handshakeStream = child.stdio[3] as Readable | null;
  if (!handshakeStream) {
    child.kill("SIGKILL");
    throw new Error("内部错误：未能建立后台握手管道");
  }
  const handshake = readHandshakeLine(handshakeStream);

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>((resolve) => {
    child.once("error", (error) => resolve({ code: null, signal: null, error }));
    child.once("close", (code, signal) => resolve({ code, signal }));
  });

  const timeoutMs = opts.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  let interrupted = false;
  const onSigInt = () => {
    interrupted = true;
    handshake.cancel();
  };
  process.once("SIGINT", onSigInt);

  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
    timer.unref?.();
  });

  try {
    const race = await Promise.race([
      handshake.promise.then((p) => ({ kind: "handshake" as const, payload: p })),
      exitPromise.then((e) => ({ kind: "exit" as const, exit: e })),
      timeoutPromise.then(() => ({ kind: "timeout" as const })),
    ]);

    if (interrupted) {
      child.unref();
      throw new Error("已中断等待后台启动（进程仍在后台初始化，可用 status / stop 查看或停止）");
    }

    if (race.kind === "timeout") {
      handshake.cancel();
      child.stderr?.destroy();
      child.unref();
      return {
        status: "started",
        pid: child.pid ?? 0,
        timedOutReady: true,
        logFile,
        lockFile,
      };
    }

    const payload = race.kind === "handshake" ? race.payload : await Promise.race([handshake.promise, sleep(100).then(() => undefined)]);

    if (payload) {
      if (payload.ok) {
        handshake.cancel();
        child.stderr?.destroy();
        child.unref();
        return {
          status: "started",
          pid: payload.pid ?? child.pid ?? 0,
          childPid: payload.childPid,
          logFile,
          lockFile,
        };
      }
      if (payload.code === "already_running") {
        handshake.cancel();
        child.stderr?.destroy();
        await Promise.race([exitPromise, sleep(500)]);
        return {
          status: "already_running",
          pid: payload.holderPid,
          mode: payload.holderMode,
          logFile,
          lockFile,
        };
      }
      handshake.cancel();
      await Promise.race([exitPromise, sleep(2_000)]);
      throw new Error(payload.error || "personal-agent 后台启动失败");
    }

    const ex = race.kind === "exit" ? race.exit : await Promise.race([exitPromise, sleep(1_000).then(() => ({ code: null, signal: null }))]);
    if ("error" in ex && ex.error) throw new Error(`启动后台进程失败：${ex.error.message}`);
    const detail = extractReadableError(stderrBuf);
    throw new Error(
      `personal-agent 后台启动失败（退出码 ${ex.code ?? "null"}${ex.signal ? `，信号 ${ex.signal}` : ""}）${detail ? `：${detail}` : `，请查看日志：${logFile}`}`,
    );
  } finally {
    if (timer) clearTimeout(timer);
    process.off("SIGINT", onSigInt);
    handshake.cancel();
    child.stderr?.destroy();
  }
}

/** 内部后台守护循环（持有 flock 锁、按大小轮转日志、仅首轮真实就绪后才启用崩溃自动重启）。 */
export async function runPaSupervisor(opts: RunPaSupervisorOptions): Promise<void> {
  // 父 CLI 握手后关闭 stderr 读端：忽略断管 EPIPE，防止 supervisor 因意外 stderr 写入崩溃
  process.stderr.on("error", () => undefined);
  process.stdout.on("error", () => undefined);

  const readyFdRaw = process.env[PA_READY_FD_ENV]?.trim();
  delete process.env[PA_READY_FD_ENV];
  let parentReadyFd: number | undefined = readyFdRaw && /^\d+$/.test(readyFdRaw) && Number(readyFdRaw) >= 3 ? Number(readyFdRaw) : undefined;

  const reportParent = (payload: HandshakePayload) => {
    if (parentReadyFd === undefined) return;
    const fd = parentReadyFd;
    parentReadyFd = undefined;
    writeHandshakeFd(fd, payload);
  };

  let lockHandle: PaLockHandle | undefined;
  let logger: RotatingLogWriter | undefined;
  let stopping = false;
  let everReady = parentReadyFd === undefined;
  let currentChild: ChildProcess | undefined;
  let sleepCancel: (() => void) | undefined;

  const appendSupervisorLog = (level: "info" | "warn" | "error", msg: string) => {
    logger?.write(JSON.stringify({ t: new Date().toISOString(), level, msg }) + "\n");
  };

  const onStop = () => {
    if (stopping) return;
    stopping = true;
    sleepCancel?.();
    if (currentChild && currentChild.exitCode === null && currentChild.signalCode === null) {
      try {
        currentChild.kill("SIGTERM");
      } catch {
        // ignore
      }
      try {
        currentChild.stdin?.end();
      } catch {
        // ignore
      }
    }
  };
  const onHup = () => {
    logger?.reopen();
  };

  process.on("SIGTERM", onStop);
  process.on("SIGINT", onStop);
  process.on("SIGHUP", onHup);

  try {
    const acquired = await acquirePaLock({
      dataDir: opts.dataDir,
      ownerPid: process.pid,
      mode: "supervisor",
    });
    if (acquired.status === "conflict") {
      reportParent({
        ok: false,
        code: "already_running",
        holderPid: acquired.holderPid,
        holderMode: acquired.holderMode,
      });
      return;
    }
    lockHandle = acquired.handle;

    const { logFile } = resolvePaDaemonPaths(opts.dataDir);
    const envMaxBytes = Number(process.env[PA_LOG_MAX_BYTES_ENV] ?? "");
    const logMaxBytes =
      opts.logMaxBytes ?? (Number.isFinite(envMaxBytes) && envMaxBytes >= MIN_LOG_MAX_BYTES ? envMaxBytes : DEFAULT_LOG_MAX_BYTES);
    logger = new RotatingLogWriter(logFile, opts.dataDir, logMaxBytes);

    const envDelay = Number(process.env[PA_RESTART_DELAY_ENV] ?? "");
    const restartDelayMs =
      opts.restartDelayMs ?? (Number.isFinite(envDelay) && envDelay >= 50 ? envDelay : DEFAULT_RESTART_DELAY_MS);

    while (!stopping) {
      const childEnv: NodeJS.ProcessEnv = { ...process.env };
      delete childEnv.PA_LOCK;
      delete childEnv.PA_LOG;
      delete childEnv[PA_LOG_MAX_BYTES_ENV];
      delete childEnv[PA_RESTART_DELAY_ENV];
      const needHandshake = !everReady;
      if (needHandshake) childEnv[PA_READY_FD_ENV] = "3";
      else delete childEnv[PA_READY_FD_ENV];

      const child = spawnDaemonProcess(
        process.execPath,
        [
          "--experimental-strip-types",
          "--disable-warning=ExperimentalWarning",
          opts.cliFile,
          "run",
          "-v",
          "--_supervised",
        ],
        {
          stdio: needHandshake ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
          env: childEnv,
          preserveHostEnv: true,
        },
      );
      child.stdin?.on("error", () => undefined);
      currentChild = child;

      let firstOutputTail = "";
      const captureOutput = (chunk: Buffer) => {
        logger?.write(chunk);
        if (!everReady) {
          firstOutputTail += chunk.toString("utf8");
          if (firstOutputTail.length > MAX_FIRST_ERROR_TAIL) {
            firstOutputTail = firstOutputTail.slice(-MAX_FIRST_ERROR_TAIL);
          }
        }
      };
      child.stdout?.on("data", captureOutput);
      child.stderr?.on("data", captureOutput);

      let workerHandshake: ReturnType<typeof readHandshakeLine> | undefined;
      if (needHandshake && child.stdio[3]) {
        workerHandshake = readHandshakeLine(child.stdio[3] as Readable);
        void workerHandshake.promise.then((data) => {
          if (!data?.ok) return;
          everReady = true;
          reportParent({
            ok: true,
            pid: process.pid,
            childPid: child.pid,
          });
        });
      }

      const exitResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once("error", (err) => {
          appendSupervisorLog("error", `拉起 pa 失败：${err.message}`);
          resolve({ code: 1, signal: null });
        });
        child.once("close", (code, signal) => resolve({ code, signal }));
      });

      workerHandshake?.cancel();
      currentChild = undefined;

      if (stopping) {
        if (!everReady) reportParent({ ok: false, error: "启动过程中收到停止信号" });
        break;
      }

      if (!everReady) {
        const reason =
          extractReadableError(firstOutputTail) || `personal-agent 启动失败（退出码 ${exitResult.code ?? "null"}）`;
        reportParent({ ok: false, error: reason });
        process.exitCode = 1;
        break;
      }

      const rcLabel = exitResult.code !== null ? String(exitResult.code) : `信号 ${exitResult.signal ?? "unknown"}`;
      const secLabel = Math.max(1, Math.round(restartDelayMs / 1000));
      appendSupervisorLog("warn", `pa 退出（${rcLabel}），${secLabel} 秒后重启`);

      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          sleepCancel = undefined;
          resolve();
        }, restartDelayMs);
        sleepCancel = () => {
          clearTimeout(timer);
          sleepCancel = undefined;
          resolve();
        };
      });
    }
  } catch (e) {
    reportParent({ ok: false, error: e instanceof Error ? e.message : String(e) });
    process.exitCode = 1;
  } finally {
    process.off("SIGTERM", onStop);
    process.off("SIGINT", onStop);
    process.off("SIGHUP", onHup);
    logger?.close();
    await lockHandle?.release();
  }
}

/** 优雅停止后台运行的 Avatar（拒绝误停 systemd/前台实例，精确校验 argv，极端强杀同步清理 detached harness 进程组）。 */
export async function stopPaDaemon(opts: StopPaDaemonOptions): Promise<StopPaDaemonResult> {
  const baseEnv = opts.env ?? process.env;
  const { lockFile } = resolvePaDaemonPaths(opts.dataDir, baseEnv);

  if (!isPaLockHeld(lockFile, baseEnv)) {
    return { status: "not_running", lockFile };
  }

  const info = readPaLockInfo(lockFile);
  if (info.mode === "container") {
    throw new Error(`当前 personal-agent 作为容器主进程运行${info.pid ? `（PID ${info.pid}）` : ""}，请通过容器命令停止`);
  }

  const pid = info.pid;
  if (!pid || pid <= 1 || !isAlive(pid)) {
    throw new Error(`检测到进程锁 ${lockFile} 仍被占用，但未读取到有效存活 PID，请手动检查进程`);
  }

  if (info.mode === "systemd") {
    throw new Error(
      `当前 personal-agent 由 systemd 托管运行（PID ${pid}），请使用 \`systemctl --user stop personal-agent\`（或重启 \`systemctl --user restart personal-agent\`）`,
    );
  }
  if (info.mode === "foreground") {
    throw new Error(`当前 personal-agent 正在前台运行（PID ${pid}），请在对应终端按 Ctrl+C 停止`);
  }

  if (!isExpectedPaProcess(pid, opts.cliFile)) {
    throw new Error(`拒绝终止 PID ${pid}：目标进程命令行与 personal-agent 不匹配，请手动核查（锁文件：${lockFile}）`);
  }

  const pgid = getProcessGroupId(pid);
  const isGroupLeader = pgid === pid;

  try {
    process.kill(pid, "SIGTERM");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") {
      throw new Error(`向进程 ${pid} 发送 SIGTERM 失败：${(e as Error).message}`);
    }
  }

  const gracefulTimeoutMs = opts.gracefulTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  const deadline = Date.now() + gracefulTimeoutMs;
  while (Date.now() < deadline) {
    const alive = isAlive(pid);
    const held = isPaLockHeld(lockFile, baseEnv);
    if (!held && !alive) {
      return { status: "stopped", pid, forced: false, lockFile };
    }
    if (!alive && held) {
      const holderPid = readPaLockPid(lockFile);
      if (holderPid && holderPid !== pid && isAlive(holderPid)) {
        throw new Error(`原进程 ${pid} 已退出，但锁 ${lockFile} 已被新进程（PID ${holderPid}）接管，请重新确认后再停止`);
      }
    }
    await sleep(100);
  }

  if (!isAlive(pid)) {
    if (!isPaLockHeld(lockFile, baseEnv)) {
      return { status: "stopped", pid, forced: false, lockFile };
    }
    const holderPid = readPaLockPid(lockFile);
    throw new Error(
      `原进程 ${pid} 已退出，但锁 ${lockFile} 仍被占用${holderPid && holderPid !== pid ? `（当前持有者 PID ${holderPid}）` : ""}，请手动排查`,
    );
  }

  if (!isExpectedPaProcess(pid, opts.cliFile)) {
    throw new Error(`拒绝强制终止 PID ${pid}：复核目标进程身份失败，可能已发生 PID 复用（锁文件：${lockFile}）`);
  }

  // 在 SIGKILL 之前先采集被停 daemon 的子 worker 与精确归属的活跃 harness 进程组（避开强杀后的 WAL 竞争并严格按 owner 隔离）
  const childWorkers = findExpectedChildPids(pid, opts.cliFile);
  const targetPids = new Set<number>([pid, ...childWorkers]);
  const ownedHarnessGroups = collectOwnedRunningHarnessGroups(opts.dataDir, targetPids);

  const killTarget = (targetPid: number, group: boolean) => {
    try {
      process.kill(group ? -targetPid : targetPid, "SIGKILL");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") {
        throw new Error(`强制终止进程 ${targetPid} 失败：${(e as Error).message}`);
      }
    }
  };

  if (isGroupLeader && getProcessGroupId(pid) === pid) {
    killTarget(pid, true);
  } else {
    killTarget(pid, false);
    for (const childPid of childWorkers) killTarget(childPid, false);
  }

  // 兜底清理仅归属于本次被强杀 daemon 的 detached harness 进程组
  await terminateHarnessGroups(ownedHarnessGroups);

  const forceDeadline = Date.now() + 3_000;
  while (Date.now() < forceDeadline) {
    if (!isPaLockHeld(lockFile, baseEnv) && !isAlive(pid)) {
      return { status: "stopped", pid, forced: true, lockFile };
    }
    await sleep(100);
  }

  throw new Error(
    `进程 ${pid} 在超时与强制终止后仍未彻底结束（锁状态=${isPaLockHeld(lockFile, baseEnv) ? "占用" : "已释放"}，进程存活=${isAlive(pid)}，锁文件：${lockFile}）`,
  );
}
