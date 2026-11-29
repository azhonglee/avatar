import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * 独立飞书个人 Web 网关后台常驻管理（零外部依赖，封闭在 src/gateway/ 边界内）。
 *
 * 机制：
 *   - 与 deploy/feishu-gateway-forever.sh 共用同一把内核级 flock 文件锁（默认 <data_dir>/daemon.lock），
 *     无论是 `feishu-gateway run` 还是 `deploy/feishu-gateway-forever.sh` 启动均严格单实例互斥；
 *   - 锁由后台 supervisor 进程独占（工作子进程 exec 前显式关闭 fd 9，避免子孙进程滞留锁）；
 *   - 首轮工作进程就绪前若直接失败，supervisor 将真实错误回传给 CLI 并立即退出（不空转刷日志）；
 *     首轮就绪后进入崩溃自动重启守护循环，并支持 `feishu-gateway stop` 优雅停止与锁释放确认。
 */

export const GATEWAY_READY_ENV = "FEISHU_GW_DAEMON_READY_FILE";
export const GATEWAY_RESTART_DELAY_ENV = "FEISHU_GW_RESTART_DELAY_MS";
const LOCK_CONFLICT_EXIT = 75;
const DEFAULT_RESTART_DELAY_MS = 5_000;
const DEFAULT_START_TIMEOUT_MS = 15_000;
const DEFAULT_STOP_TIMEOUT_MS = 15_000;
const EXPECTED_PROCESS_TOKENS = ["feishu-gateway", "gateway/cli.ts"];

export interface GatewayDaemonPaths {
  lockFile: string;
  logFile: string;
}

export interface StartGatewayDaemonOptions {
  dataDir: string;
  cliFile: string;
  forwardArgs: string[];
  startTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export type StartGatewayDaemonResult =
  | { status: "already_running"; pid?: number; logFile: string; lockFile: string }
  | { status: "started"; pid: number; childPid?: number; address?: string; timedOutReady?: boolean; logFile: string; lockFile: string };

export interface RunGatewaySupervisorOptions {
  dataDir: string;
  cliFile: string;
  workerArgs: string[];
  restartDelayMs?: number;
}

export interface StopGatewayDaemonOptions {
  dataDir: string;
  gracefulTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export type StopGatewayDaemonResult =
  | { status: "not_running"; lockFile: string }
  | { status: "stopped"; pid: number; forced: boolean; lockFile: string };

interface ReadyPayload {
  ok: boolean;
  pid?: number;
  childPid?: number;
  address?: string;
  error?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isInsideDir(target: string, baseDir: string): boolean {
  const rel = path.relative(path.resolve(baseDir), path.resolve(target));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * 确保目录存在；仅对 privateRoot（dataDir）自身及其内部子目录收紧为 0700，
 * 绝不篡改用户自定义的外部目录（如 /run/feishu-gateway 0750、$HOME 或 /tmp）的既有权限。
 */
function ensureDir(dir: string, privateRoot: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (isInsideDir(dir, privateRoot)) {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // 非属主目录可能无法 chmod，忽略
    }
  }
}

function ensurePrivateLogFile(logFile: string, privateRoot: string): void {
  ensureDir(path.dirname(logFile), privateRoot);
  const fd = fs.openSync(logFile, "a", 0o600);
  fs.closeSync(fd);
  try {
    fs.chmodSync(logFile, 0o600);
  } catch {
    // ignore
  }
}

function touchPrivateFile(file: string, privateRoot: string): void {
  ensureDir(path.dirname(file), privateRoot);
  const fd = fs.openSync(file, "w", 0o600);
  fs.closeSync(fd);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // ignore
  }
}

function writeJsonAtomicIfExists(file: string, data: unknown): void {
  if (!fs.existsSync(file)) return;
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(data), "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (!fs.existsSync(file)) {
    fs.rmSync(tmp, { force: true });
    return;
  }
  fs.renameSync(tmp, file);
}

function readJsonFile<T>(file: string): T | undefined {
  try {
    const raw = fs.readFileSync(file, "utf8").trim();
    if (!raw) return undefined;
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

export function resolveGatewayDaemonPaths(dataDir: string, env: NodeJS.ProcessEnv = process.env): GatewayDaemonPaths {
  const lockFile = env.FEISHU_GW_LOCK?.trim() || path.join(dataDir, "daemon.lock");
  const logFile = env.FEISHU_GW_LOG?.trim() || path.join(dataDir, "logs", "gateway.log");
  return { lockFile, logFile };
}

/**
 * 通过共享锁（flock -s -n）探测 daemon.lock 是否正被独占持有：
 *   - 共享锁探测彼此不互斥，降低与并发 run/stop 的瞬时冲突；
 *   - 显式检测 flock 是否存在（缺 flock 返回 127 并抛错，绝不伪装成“已在运行”）；
 *   - 仅在 flock 返回标准冲突码 1 时视为锁已被持有。
 */
export function isLockHeld(lockFile: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!fs.existsSync(lockFile)) return false;
  const probeScript = [
    "command -v flock >/dev/null 2>&1 || exit 127",
    'exec 9<"$1" 2>/dev/null || exit 0',
    "flock -s -n 9",
    "rc=$?",
    '[ "$rc" -eq 0 ] && exit 0',
    `[ "$rc" -eq 1 ] && exit ${LOCK_CONFLICT_EXIT}`,
    'exit "$rc"',
  ].join("\n");
  const res = spawnSync("/bin/sh", ["-c", probeScript, "_", lockFile], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
    encoding: "utf8",
  });
  if (res.error) throw new Error(`检测进程锁失败：${res.error.message}`);
  if (res.status === LOCK_CONFLICT_EXIT) return true;
  if (res.status === 0) return false;
  const detail = (res.stderr ?? "").trim();
  throw new Error(
    `检测进程锁失败（退出码 ${res.status ?? "null"}，请确认系统已安装 flock）${detail ? `：${detail}` : ""}`,
  );
}

export function readLockPid(lockFile: string): number | undefined {
  try {
    const firstLine = fs.readFileSync(lockFile, "utf8").split(/\r?\n/, 1)[0]?.trim() ?? "";
    if (!/^\d+$/.test(firstLine)) return undefined;
    const pid = Number(firstLine);
    return Number.isSafeInteger(pid) && pid > 1 ? pid : undefined;
  } catch {
    return undefined;
  }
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

export async function waitGatewayLockPid(lockFile: string, timeoutMs = 500, requireAlive = true): Promise<number | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const pid = readLockPid(lockFile);
    if (pid && (!requireAlive || isAlive(pid))) return pid;
    if (Date.now() >= deadline) return pid && (!requireAlive || isAlive(pid)) ? pid : undefined;
    await sleep(20);
  }
}

function isExpectedProcess(pid: number, expectedTokens: string[]): boolean {
  if (!fs.existsSync("/proc/self")) return isAlive(pid);
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    const cmdline = raw.replace(/\0/g, " ").trim();
    if (!cmdline) return false;
    return expectedTokens.some((tok) => cmdline.includes(tok));
  } catch {
    // Linux procfs 可用但读取目标进程 cmdline 失败时 fail-closed，拒绝误杀
    return false;
  }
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

function findExpectedChildPids(parentPid: number, expectedTokens: string[]): number[] {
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
      if (ppid === parentPid && isExpectedProcess(pid, expectedTokens)) pids.push(pid);
    } catch {
      // ignore exited processes
    }
  }
  return pids;
}

function readTailFromOffset(file: string, offset: number, maxBytes = 2048): string {
  try {
    const size = fs.statSync(file).size;
    if (size <= offset) return "";
    const len = Math.min(size - offset, maxBytes);
    const start = size - len;
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(len);
      const bytesRead = fs.readSync(fd, buf, 0, len, start);
      return buf.subarray(0, bytesRead).toString("utf8").trim();
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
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

/** 供前台工作进程（`feishu-gateway run -v`）在监听就绪后通知后台 supervisor。未由后台拉起时静默忽略。 */
export function notifyGatewayDaemonReady(payload: { address?: string } = {}): void {
  const readyFile = process.env[GATEWAY_READY_ENV]?.trim();
  delete process.env[GATEWAY_READY_ENV];
  if (!readyFile) return;
  try {
    writeJsonAtomicIfExists(readyFile, {
      ok: true,
      pid: process.pid,
      ...(payload.address ? { address: payload.address } : {}),
    } satisfies ReadyPayload);
  } catch {
    // 父进程可能已超时退出并删除文件，不影响服务本身继续运行
  }
}

async function tryStartGatewayDaemonOnce(
  opts: StartGatewayDaemonOptions,
  baseEnv: NodeJS.ProcessEnv,
  lockFile: string,
  logFile: string,
): Promise<StartGatewayDaemonResult | { status: "transient_conflict" }> {
  ensureDir(opts.dataDir, opts.dataDir);
  ensureDir(path.dirname(lockFile), opts.dataDir);
  ensurePrivateLogFile(logFile, opts.dataDir);

  const initialLogOffset = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0;
  const readyFile = path.join(opts.dataDir, `.daemon-ready.${process.pid}.${crypto.randomBytes(6).toString("hex")}.json`);
  touchPrivateFile(readyFile, opts.dataDir);

  const shScript = [
    "set -u",
    "umask 077",
    'command -v flock >/dev/null 2>&1 || { echo "缺少 flock 命令，无法启用单实例锁" >&2; exit 127; }',
    'exec 9>>"$1"',
    "flock -n 9",
    "rc=$?",
    `if [ "$rc" -eq 1 ]; then exit ${LOCK_CONFLICT_EXIT}; fi`,
    'if [ "$rc" -ne 0 ]; then echo "获取进程锁失败（flock 退出码 $rc）" >&2; exit "$rc"; fi',
    'printf "%s\\n" "$$" >"$1"',
    'exec >>"$2" 2>&1',
    "shift 2",
    'exec "$@"',
  ].join("\n");

  // 仅向 supervisor 注入本次握手路径，不强行写入 FEISHU_GW_LOCK / FEISHU_GW_LOG（保留用户显式设置或按 dataDir 计算）
  const childEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    [GATEWAY_READY_ENV]: readyFile,
  };

  const child = spawn(
    "/bin/sh",
    [
      "-c",
      shScript,
      "_",
      lockFile,
      logFile,
      process.execPath,
      "--experimental-strip-types",
      "--disable-warning=ExperimentalWarning",
      opts.cliFile,
      "run",
      "--_supervisor",
      ...opts.forwardArgs,
    ],
    {
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
      env: childEnv,
    },
  );

  let stderrBuf = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderrBuf.length < 4096) stderrBuf += chunk.toString("utf8");
  });

  let exitCode: number | null | undefined;
  let exitSignal: NodeJS.Signals | null = null;
  let spawnErr: Error | undefined;
  child.once("error", (err) => {
    spawnErr = err;
  });
  child.once("exit", (code, sig) => {
    exitCode = code;
    exitSignal = sig;
  });

  const timeoutMs = opts.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;

  try {
    while (true) {
      if (spawnErr) throw new Error(`启动后台进程失败：${spawnErr.message}`);

      const ready = readJsonFile<ReadyPayload>(readyFile);
      if (ready) {
        if (ready.ok) {
          child.stderr?.destroy();
          child.unref();
          return {
            status: "started",
            pid: ready.pid ?? child.pid ?? 0,
            childPid: ready.childPid,
            address: ready.address,
            logFile,
            lockFile,
          };
        }
        const failWaitEnd = Date.now() + 2_000;
        while (exitCode === undefined && Date.now() < failWaitEnd) await sleep(30);
        throw new Error(ready.error || "feishu-gateway 后台启动失败");
      }

      if (exitCode !== undefined) {
        if (exitCode === LOCK_CONFLICT_EXIT) {
          await sleep(50);
          if (!isLockHeld(lockFile, baseEnv)) {
            return { status: "transient_conflict" };
          }
          const pid = await waitGatewayLockPid(lockFile, 500, true);
          return { status: "already_running", pid, logFile, lockFile };
        }
        const detail = stderrBuf.trim() || extractReadableError(readTailFromOffset(logFile, initialLogOffset));
        throw new Error(
          `feishu-gateway 后台启动失败（退出码 ${exitCode ?? "null"}${exitSignal ? `，信号 ${exitSignal}` : ""}）${detail ? `：${detail}` : `，请查看日志：${logFile}`}`,
        );
      }

      if (Date.now() >= deadline) {
        child.stderr?.destroy();
        child.unref();
        return {
          status: "started",
          pid: child.pid ?? (await waitGatewayLockPid(lockFile, 200, true)) ?? 0,
          timedOutReady: true,
          logFile,
          lockFile,
        };
      }

      await sleep(30);
    }
  } finally {
    fs.rmSync(readyFile, { force: true });
    fs.rmSync(`${readyFile}.child`, { force: true });
  }
}

/** 启动后台常驻守护进程（flock 单实例锁 + 崩溃自动重启 + 日志落盘）。 */
export async function startGatewayDaemon(opts: StartGatewayDaemonOptions): Promise<StartGatewayDaemonResult> {
  const baseEnv = opts.env ?? process.env;
  const { lockFile, logFile } = resolveGatewayDaemonPaths(opts.dataDir, baseEnv);

  if (isLockHeld(lockFile, baseEnv)) {
    const pid = await waitGatewayLockPid(lockFile, 500, true);
    return { status: "already_running", pid, logFile, lockFile };
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await tryStartGatewayDaemonOnce(opts, baseEnv, lockFile, logFile);
    if (res.status !== "transient_conflict") return res;
  }

  const pid = await waitGatewayLockPid(lockFile, 500, true);
  return { status: "already_running", pid, logFile, lockFile };
}

/** 内部后台守护循环（由 `feishu-gateway run` 持有 flock 锁后拉起，不建议手工直接调用）。 */
export async function runGatewaySupervisor(opts: RunGatewaySupervisorOptions): Promise<void> {
  const { logFile } = resolveGatewayDaemonPaths(opts.dataDir);
  ensurePrivateLogFile(logFile, opts.dataDir);

  const readyFile = process.env[GATEWAY_READY_ENV]?.trim() || undefined;
  const envDelay = Number(process.env[GATEWAY_RESTART_DELAY_ENV] ?? "");
  const restartDelayMs =
    opts.restartDelayMs ?? (Number.isFinite(envDelay) && envDelay >= 50 ? envDelay : DEFAULT_RESTART_DELAY_MS);

  let stopping = false;
  let everReady = !readyFile || !fs.existsSync(readyFile);
  let currentChild: ReturnType<typeof spawn> | undefined;
  let sleepCancel: (() => void) | undefined;

  const appendSupervisorLog = (level: "info" | "warn" | "error", msg: string) => {
    const line = JSON.stringify({ t: new Date().toISOString(), level, service: "feishu-gateway", msg }) + "\n";
    try {
      fs.appendFileSync(logFile, line, { encoding: "utf8", mode: 0o600 });
    } catch {
      process.stderr.write(line);
    }
  };

  const reportReady = (payload: ReadyPayload) => {
    if (!readyFile) return;
    try {
      writeJsonAtomicIfExists(readyFile, payload);
    } catch {
      // ignore if parent exited
    }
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
    }
  };

  process.on("SIGTERM", onStop);
  process.on("SIGINT", onStop);

  try {
    while (!stopping) {
      const logOffset = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0;
      const childReadyFile = !everReady && readyFile && fs.existsSync(readyFile) ? `${readyFile}.child` : undefined;
      if (childReadyFile) touchPrivateFile(childReadyFile, opts.dataDir);

      // 工作子进程不需要锁/日志/重启间隔等 supervisor 控制变量，显式剥离防止向下泄漏
      const childEnv: NodeJS.ProcessEnv = { ...process.env };
      delete childEnv.FEISHU_GW_LOCK;
      delete childEnv.FEISHU_GW_LOG;
      delete childEnv[GATEWAY_RESTART_DELAY_ENV];
      if (childReadyFile) childEnv[GATEWAY_READY_ENV] = childReadyFile;
      else delete childEnv[GATEWAY_READY_ENV];

      const logFd = fs.openSync(logFile, "a", 0o600);
      let child: ReturnType<typeof spawn>;
      try {
        // 子进程 exec 前显式关闭继承的 fd 9（daemon.lock），防止工作子进程或孙进程滞留锁
        child = spawn(
          "/bin/sh",
          [
            "-c",
            'exec 9>&-; exec "$@"',
            "_",
            process.execPath,
            "--experimental-strip-types",
            "--disable-warning=ExperimentalWarning",
            opts.cliFile,
            "run",
            "-v",
            ...opts.workerArgs,
          ],
          {
            stdio: ["ignore", logFd, logFd],
            env: childEnv,
          },
        );
      } finally {
        fs.closeSync(logFd);
      }
      currentChild = child;

      let readyTimer: NodeJS.Timeout | undefined;
      if (childReadyFile) {
        const readyWatchDeadline = Date.now() + 25_000;
        readyTimer = setInterval(() => {
          if (Date.now() >= readyWatchDeadline || (readyFile && !fs.existsSync(readyFile))) {
            everReady = true;
            clearInterval(readyTimer);
            readyTimer = undefined;
            fs.rmSync(childReadyFile, { force: true });
            return;
          }
          const data = readJsonFile<ReadyPayload>(childReadyFile);
          if (!data?.ok) return;
          everReady = true;
          clearInterval(readyTimer);
          readyTimer = undefined;
          fs.rmSync(childReadyFile, { force: true });
          reportReady({
            ok: true,
            pid: process.pid,
            childPid: child.pid,
            ...(data.address ? { address: data.address } : {}),
          });
        }, 30);
        readyTimer.unref?.();
      }

      const exitResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once("error", (err) => {
          appendSupervisorLog("error", `拉起 feishu-gateway 失败：${err.message}`);
          resolve({ code: 1, signal: null });
        });
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });

      if (readyTimer) {
        clearInterval(readyTimer);
        readyTimer = undefined;
      }
      currentChild = undefined;

      if (!everReady && childReadyFile) {
        const late = readJsonFile<ReadyPayload>(childReadyFile);
        fs.rmSync(childReadyFile, { force: true });
        if (late?.ok) {
          everReady = true;
          reportReady({
            ok: true,
            pid: process.pid,
            childPid: child.pid,
            ...(late.address ? { address: late.address } : {}),
          });
        }
      }

      if (stopping) {
        if (!everReady) reportReady({ ok: false, error: "启动过程中收到停止信号" });
        break;
      }

      if (!everReady) {
        const snippet = readTailFromOffset(logFile, logOffset);
        const reason = extractReadableError(snippet) || `feishu-gateway 启动失败（退出码 ${exitResult.code ?? "null"}）`;
        reportReady({ ok: false, error: reason });
        process.exitCode = 1;
        break;
      }

      const rcLabel = exitResult.code !== null ? String(exitResult.code) : `信号 ${exitResult.signal ?? "unknown"}`;
      const secLabel = Math.max(1, Math.round(restartDelayMs / 1000));
      appendSupervisorLog("warn", `feishu-gateway 退出（${rcLabel}），${secLabel} 秒后重启`);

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
  } finally {
    process.off("SIGTERM", onStop);
    process.off("SIGINT", onStop);
  }
}

/** 优雅停止后台运行的 feishu-gateway（兼容 `feishu-gateway run` 与 `deploy/feishu-gateway-forever.sh`）。 */
export async function stopGatewayDaemon(opts: StopGatewayDaemonOptions): Promise<StopGatewayDaemonResult> {
  const baseEnv = opts.env ?? process.env;
  const { lockFile } = resolveGatewayDaemonPaths(opts.dataDir, baseEnv);

  if (!isLockHeld(lockFile, baseEnv)) {
    return { status: "not_running", lockFile };
  }

  const pid = await waitGatewayLockPid(lockFile, 500, true);
  if (!pid) {
    throw new Error(`检测到进程锁 ${lockFile} 仍被占用，但未读取到有效存活 PID，请手动检查进程`);
  }

  if (!isExpectedProcess(pid, EXPECTED_PROCESS_TOKENS)) {
    throw new Error(`拒绝终止 PID ${pid}：目标进程命令行与 feishu-gateway 不匹配，请手动核查（锁文件：${lockFile}）`);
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
    const held = isLockHeld(lockFile, baseEnv);
    if (!held && !alive) {
      return { status: "stopped", pid, forced: false, lockFile };
    }
    if (!alive && held) {
      const holderPid = readLockPid(lockFile);
      if (holderPid && holderPid !== pid && isAlive(holderPid)) {
        throw new Error(`原进程 ${pid} 已退出，但锁 ${lockFile} 已被新进程（PID ${holderPid}）接管，请重新确认后再停止`);
      }
    }
    await sleep(100);
  }

  // SIGKILL 前再次校验身份与存活状态，防止 TOCTOU / PID 复用误杀
  if (!isAlive(pid)) {
    if (!isLockHeld(lockFile, baseEnv)) {
      return { status: "stopped", pid, forced: false, lockFile };
    }
    const holderPid = readLockPid(lockFile);
    throw new Error(
      `原进程 ${pid} 已退出，但锁 ${lockFile} 仍被占用${holderPid && holderPid !== pid ? `（当前持有者 PID ${holderPid}）` : ""}，请手动排查`,
    );
  }

  if (!isExpectedProcess(pid, EXPECTED_PROCESS_TOKENS)) {
    throw new Error(`拒绝强制终止 PID ${pid}：复核目标进程身份失败，可能已发生 PID 复用（锁文件：${lockFile}）`);
  }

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
    // 非进程组长（例如普通终端/脚本内运行的 forever.sh）时，一并清理其直属 gateway worker 子进程防残留孤儿
    const childWorkers = findExpectedChildPids(pid, EXPECTED_PROCESS_TOKENS);
    killTarget(pid, false);
    for (const childPid of childWorkers) killTarget(childPid, false);
  }

  const forceDeadline = Date.now() + 3_000;
  while (Date.now() < forceDeadline) {
    if (!isLockHeld(lockFile, baseEnv) && !isAlive(pid)) {
      return { status: "stopped", pid, forced: true, lockFile };
    }
    await sleep(100);
  }

  throw new Error(
    `进程 ${pid} 在超时与强制终止后仍未彻底结束（锁状态=${isLockHeld(lockFile, baseEnv) ? "占用" : "已释放"}，进程存活=${isAlive(pid)}，锁文件：${lockFile}）`,
  );
}
