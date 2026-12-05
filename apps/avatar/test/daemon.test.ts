import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { loadConfig } from "../src/config.ts";
import {
  acquirePaLock,
  collectOwnedRunningHarnessGroups,
  detectPaManagedForegroundMode,
  isExpectedPaProcess,
  isPaLockHeld,
  readPaLockInfo,
  readPaLockPid,
  startPaDaemon,
  stopPaDaemon,
} from "../src/daemon.ts";
import {
  isDirectSystemdParent,
  isNonServiceScopeCgroup,
  type SystemdProbeIo,
} from "../src/daemon-core.ts";
import {
  acquireGatewayLock,
  detectManagedForegroundMode,
  isExpectedGatewayProcess,
  isLockHeld,
  readLockInfo,
  readLockPid,
  startGatewayDaemon,
  stopGatewayDaemon,
} from "../../../packages/feishu-gateway/src/daemon.ts";
import { Ledger } from "../src/ledger.ts";
import { Store } from "../src/store.ts";
import { scrubPersonalWebEnv } from "../src/util.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(ROOT, "..", "..");
const GW_CLI = path.join(REPO_ROOT, "packages", "feishu-gateway", "src", "cli.ts");
const PA_CLI = path.join(ROOT, "src", "cli.ts");
const GW_FOREVER = path.join(REPO_ROOT, "packages", "feishu-gateway", "deploy", "feishu-gateway-forever.sh");
const PA_FOREVER = path.join(ROOT, "deploy", "run-forever.sh");
const LARK_STUB = path.join(ROOT, "test", "stubs", "lark-cli");

function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeIdx = stat.lastIndexOf(")");
    if (closeIdx >= 0) {
      const state = stat.slice(closeIdx + 2).trim().split(/\s+/)[0];
      if (state === "Z" || state === "X" || state === "x") return false;
    }
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function runNodeCli(cliFile: string, args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", cliFile, ...args],
    { env, encoding: "utf8", timeout: 25_000 },
  );
}

function runNodeCliAsync(
  cliFile: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(
      process.execPath,
      ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", cliFile, ...args],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    p.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    p.once("error", reject);
    p.once("exit", (code) => resolve({ status: code, stdout, stderr }));
  });
}

function queryUnixHealth(socketPath: string, readToken: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path: "/v1/health",
        method: "GET",
        headers: { authorization: `Bearer ${readToken}` },
      },
      (res) => {
        let body = "";
        res.on("data", (c: Buffer) => (body += c.toString("utf8")));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.setTimeout(2_000, () => req.destroy(new Error("timeout")));
    req.once("error", reject);
    req.end();
  });
}

async function waitUntil(fn: () => Promise<boolean> | boolean, timeoutMs = 10_000, intervalMs = 50): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return true;
    } catch {
      // retry
    }
    await sleep(intervalMs);
  }
  return false;
}

function cleanGatewayEnv(homeDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir };
  delete env.INVOCATION_ID;
  delete env.NOTIFY_SOCKET;
  delete env.FEISHU_GW_KEY;
  delete env.PA_FEISHU_WEB_KEY;
  delete env.CREDENTIALS_DIRECTORY;
  delete env.FEISHU_GW_READ_TOKEN;
  delete env.FEISHU_GW_REPLY_TOKEN;
  delete env.FEISHU_GW_CONFIG;
  delete env.FEISHU_GW_CRED_FILE;
  delete env.PA_FEISHU_WEB_CRED_FILE;
  delete env.FEISHU_GW_LOCK;
  delete env.FEISHU_GW_LOG;
  delete env.FEISHU_GW_LOG_MAX_BYTES;
  delete env.FEISHU_GW_DAEMON_READY_FD;
  delete env.FEISHU_GW_RESTART_DELAY_MS;
  return { ...env, ...extra };
}

function cleanPaEnv(homeDir: string, cfgPath: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir, PA_CONFIG: cfgPath };
  delete env.INVOCATION_ID;
  delete env.NOTIFY_SOCKET;
  delete env.PA_LOCK;
  delete env.PA_LOG;
  delete env.PA_LOG_MAX_BYTES;
  delete env.PA_DAEMON_READY_FD;
  delete env.PA_RESTART_DELAY_MS;
  return { ...env, ...extra };
}

function writeMinimalPaConfig(cfgPath: string, dataDir: string, opts: { withOwner?: boolean } = {}): void {
  fs.writeFileSync(
    cfgPath,
    YAML.stringify({
      config_version: 2,
      owner: { open_id: opts.withOwner === false ? "" : "ou_test_owner", timezone: "Asia/Shanghai" },
      data_dir: dataDir,
      bins: { lark: LARK_STUB, acpx: path.join(ROOT, "test", "stubs", "acpx") },
      harnesses: { stub: { type: "acpx", agent: "claude" } },
      roles: { brain: "stub", reviewer: "stub" },
      events: {
        bot_messages: false,
        doc_comments: false,
        minutes: false,
        card_actions: false,
      },
      server: { enabled: false },
      context: { enabled: false, kb: { enabled: false } },
    }),
    "utf8",
  );
}

function seedInitializedPaStore(_cfgPath: string, dataDir: string): void {
  const store = new Store(dataDir);
  try {
    store.set("owner.open_id", "ou_test_owner");
  } finally {
    store.db.close();
  }
}

function findChildNodeWorkerPids(parentPid: number, scriptSuffix: string): number[] {
  const pids: number[] = [];
  if (!fs.existsSync("/proc")) return pids;
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeIdx = stat.lastIndexOf(")");
      if (closeIdx < 0) continue;
      const fields = stat.slice(closeIdx + 2).trim().split(/\s+/);
      const ppid = Number(fields[1]);
      if (ppid !== parentPid) continue;
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (cmdline.includes(scriptSuffix)) pids.push(pid);
    } catch {
      // process exited
    }
  }
  return pids;
}

function readProcEnvironMap(pid: number): Record<string, string> | undefined {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
    const out: Record<string, string> = {};
    for (const entry of raw.split("\0")) {
      const idx = entry.indexOf("=");
      if (idx > 0) out[entry.slice(0, idx)] = entry.slice(idx + 1);
    }
    return out;
  } catch {
    return undefined;
  }
}

/** 构造不含 flock 但含基本 POSIX 工具的 PATH 目录，用于验证缺少 flock 时的 fail-closed 行为。 */
function makePathWithoutFlock(dir: string): string {
  const binDir = path.join(dir, "no-flock-bin");
  fs.mkdirSync(binDir, { recursive: true });
  for (const cmd of ["sh", "bash", "mkdir", "dirname", "readlink", "chmod", "env", "date", "sleep", "node"]) {
    const found = spawnSync("/bin/sh", ["-c", `command -v ${cmd}`], { encoding: "utf8" });
    const target = found.stdout.trim();
    if (found.status === 0 && target && fs.existsSync(target)) {
      fs.symlinkSync(target, path.join(binDir, cmd));
    }
  }
  return binDir;
}

describe("daemon run / run -v / stop & flock single-instance", () => {
  it("feishu-gateway: default run daemonizes with flock, deduplicates repeated/concurrent runs, auto-restarts on crash, isolates worker env, rotates logs on size & SIGHUP, and stops cleanly", async () => {
    const dir = makeTmp("pa-gwd-");
    const homeDir = path.join(dir, "h");
    const dataDir = path.join(dir, "d");
    const sockPath = path.join(dir, "gw.sock");
    const cfgPath = path.join(dir, "gateway.yaml");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(
      cfgPath,
      YAML.stringify({ data_dir: dataDir, listen: { socket: sockPath, socket_mode: "0600" } }),
      "utf8",
    );
    const env = cleanGatewayEnv(homeDir, {
      FEISHU_GW_RESTART_DELAY_MS: "150",
      FEISHU_GW_LOG_MAX_BYTES: "1024",
    });

    try {
      const initRes = runNodeCli(GW_CLI, ["init", "--config", cfgPath], env);
      assert.equal(initRes.status, 0, initRes.stderr);

      const tokens = JSON.parse(fs.readFileSync(path.join(dataDir, "tokens.json"), "utf8")) as {
        read_token: string;
      };

      // 1. Default `run` starts in background and returns immediately after ready
      const run1 = runNodeCli(GW_CLI, ["run", "--config", cfgPath], env);
      assert.equal(run1.status, 0, run1.stderr);
      assert.match(run1.stdout, /已在后台常驻启动/);
      assert.match(run1.stdout, /stop/);

      const lockFile = path.join(dataDir, "daemon.lock");
      const logFile = path.join(dataDir, "logs", "gateway.log");
      assert.equal(isLockHeld(lockFile), true);
      const lockInfo = readLockInfo(lockFile);
      assert.ok(lockInfo.pid && lockInfo.pid > 1);
      assert.equal(lockInfo.mode, "supervisor");
      const pid1 = lockInfo.pid;
      assert.equal(fs.statSync(logFile).mode & 0o777, 0o600);
      // Zero temporary handshake files left behind in dataDir
      assert.equal(
        fs.readdirSync(dataDir).some((n) => n.startsWith(".daemon-ready")),
        false,
      );

      const health1 = await queryUnixHealth(sockPath, tokens.read_token);
      assert.equal(health1.status, 200);

      // Verify worker child does not inherit supervisor lock/log control env vars
      const workersBefore = findChildNodeWorkerPids(pid1, "packages/feishu-gateway/src/cli.ts");
      assert.ok(workersBefore.length >= 1, "supervisor should have an active worker child");
      const workerEnv = readProcEnvironMap(workersBefore[0]);
      if (workerEnv) {
        assert.equal(workerEnv.FEISHU_GW_LOCK, undefined);
        assert.equal(workerEnv.FEISHU_GW_LOG, undefined);
        assert.equal(workerEnv.FEISHU_GW_RESTART_DELAY_MS, undefined);
        assert.equal(workerEnv.FEISHU_GW_LOG_MAX_BYTES, undefined);
      }

      // 2. Repeated `run` is idempotent and keeps the same supervisor PID
      const run2 = runNodeCli(GW_CLI, ["run", "--config", cfgPath], env);
      assert.equal(run2.status, 0, run2.stderr);
      assert.match(run2.stdout, /已在后台运行/);
      assert.equal(readLockPid(lockFile), pid1);

      // 3. Concurrent `run` invocations all succeed idempotently without spawning duplicates
      const concurrent = await Promise.all([
        runNodeCliAsync(GW_CLI, ["run", "--config", cfgPath], env),
        runNodeCliAsync(GW_CLI, ["run", "--config", cfgPath], env),
        runNodeCliAsync(GW_CLI, ["run", "--config", cfgPath], env),
      ]);
      for (const r of concurrent) {
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, /已在后台运行/);
      }
      assert.equal(readLockPid(lockFile), pid1);

      // 4. Killing the worker child multiple times triggers auto-restart and log rotation (.1)
      process.kill(workersBefore[0], "SIGKILL");
      const recovered = await waitUntil(async () => {
        const workersAfter = findChildNodeWorkerPids(pid1, "packages/feishu-gateway/src/cli.ts");
        if (!workersAfter.length || workersAfter[0] === workersBefore[0]) return false;
        const h = await queryUnixHealth(sockPath, tokens.read_token);
        return h.status === 200;
      }, 8_000);
      assert.equal(recovered, true, "supervisor should restart crashed gateway worker");

      // Trigger one more restart to exceed 1024-byte rotation threshold and verify .1 backup
      const w2 = findChildNodeWorkerPids(pid1, "packages/feishu-gateway/src/cli.ts")[0];
      assert.ok(w2);
      process.kill(w2, "SIGKILL");
      const recovered2 = await waitUntil(async () => {
        const workersAfter = findChildNodeWorkerPids(pid1, "packages/feishu-gateway/src/cli.ts");
        if (!workersAfter.length || workersAfter[0] === w2) return false;
        const h = await queryUnixHealth(sockPath, tokens.read_token);
        return h.status === 200;
      }, 8_000);
      assert.equal(recovered2, true);
      assert.equal(fs.existsSync(`${logFile}.1`), true, "supervisor should rotate log file when exceeding maxBytes");

      // Verify SIGHUP reopens log path after external rotation
      const extRotated = `${logFile}.ext`;
      fs.renameSync(logFile, extRotated);
      process.kill(pid1, "SIGHUP");
      const reopened = await waitUntil(() => fs.existsSync(logFile), 5_000);
      assert.equal(reopened, true, "SIGHUP should reopen log file at original path");

      // 5. `stop --help` prints usage and does NOT stop running daemon
      const stopHelp = runNodeCli(GW_CLI, ["stop", "--help", "--config", cfgPath], env);
      assert.equal(stopHelp.status, 0, stopHelp.stderr);
      assert.match(stopHelp.stdout, /用法：feishu-gateway/);
      assert.equal(isLockHeld(lockFile), true);

      // 6. `stop` gracefully shuts down supervisor + worker and releases lock
      const stop1 = runNodeCli(GW_CLI, ["stop", "--config", cfgPath], env);
      assert.equal(stop1.status, 0, stop1.stderr);
      assert.match(stop1.stdout, /已停止/);
      assert.equal(isLockHeld(lockFile), false);

      // 7. Repeated `stop` is idempotent
      const stop2 = runNodeCli(GW_CLI, ["stop", "--config", cfgPath], env);
      assert.equal(stop2.status, 0, stop2.stderr);
      assert.match(stop2.stdout, /未在运行/);
    } finally {
      await stopGatewayDaemon({ dataDir, cliFile: GW_CLI, env }).catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("feishu-gateway: `run -v` holds foreground lock (preventing duplicates & `stop` interference), and external socket occupancy fails background `run` fast", async () => {
    const dir = makeTmp("pa-gwv-");
    const homeDir = path.join(dir, "h");
    const dataDir = path.join(dir, "d");
    const sockPath = path.join(dir, "gw.sock");
    const cfgPath = path.join(dir, "gateway.yaml");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(
      cfgPath,
      YAML.stringify({ data_dir: dataDir, listen: { socket: sockPath, socket_mode: "0600" } }),
      "utf8",
    );
    const env = cleanGatewayEnv(homeDir);

    let fg: ReturnType<typeof spawn> | undefined;
    let rogueServer: net.Server | undefined;
    try {
      const initRes = runNodeCli(GW_CLI, ["init", "--config", cfgPath], env);
      assert.equal(initRes.status, 0, initRes.stderr);

      // 1. Start foreground `run -v` — holds daemon.lock with mode=foreground
      fg = spawn(
        process.execPath,
        ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", GW_CLI, "run", "-v", "--config", cfgPath],
        { env, stdio: ["ignore", "pipe", "pipe"] },
      );
      let fgOut = "";
      fg.stdout?.on("data", (d: Buffer) => (fgOut += d.toString("utf8")));

      const started = await waitUntil(() => fgOut.includes("飞书个人 Web 网关已启动"), 8_000);
      assert.equal(started, true, `foreground output did not appear in terminal: ${fgOut}`);

      const lockFile = path.join(dataDir, "daemon.lock");
      assert.equal(isLockHeld(lockFile), true);
      assert.equal(readLockInfo(lockFile).mode, "foreground");

      // Second foreground `run -v` must fail closed and refuse duplicate start
      const fgDup = runNodeCli(GW_CLI, ["run", "-v", "--config", cfgPath], env);
      assert.notEqual(fgDup.status, 0);
      assert.match(fgDup.stderr, /已在运行/);

      // Background `run` sees foreground lock and does NOT start a second instance
      const bgDup = runNodeCli(GW_CLI, ["run", "--config", cfgPath], env);
      assert.equal(bgDup.status, 0, bgDup.stderr);
      assert.match(bgDup.stdout, /在前台运行/);

      // `stop` refuses to kill foreground interactive process
      const stopFg = runNodeCli(GW_CLI, ["stop", "--config", cfgPath], env);
      assert.notEqual(stopFg.status, 0);
      assert.match(stopFg.stderr, /前台运行/);

      // Graceful shutdown via SIGTERM releases lock cleanly
      const exitCode = await new Promise<number | null>((resolve) => {
        fg!.once("exit", (code) => resolve(code));
        fg!.kill("SIGTERM");
      });
      assert.equal(exitCode, 0);
      assert.match(fgOut, /正在停止飞书个人 Web 网关/);
      assert.equal(isLockHeld(lockFile), false);
      fg = undefined;

      // 2. When socket is occupied by an external unmanaged process, background `run` fails fast & releases lock
      rogueServer = net.createServer();
      await new Promise<void>((resolve) => rogueServer!.listen(sockPath, resolve));
      const bgConflict = runNodeCli(GW_CLI, ["run", "--config", cfgPath], env);
      assert.notEqual(bgConflict.status, 0);
      assert.match(bgConflict.stderr, /已被另一个运行中的网关实例占用/);
      assert.equal(isLockHeld(lockFile), false);
    } finally {
      if (fg && fg.exitCode === null) fg.kill("SIGKILL");
      if (rogueServer) await new Promise<void>((resolve) => rogueServer!.close(() => resolve()));
      await stopGatewayDaemon({ dataDir, cliFile: GW_CLI, env }).catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("systemd compatibility: managed systemd env stays foreground (mode=systemd) and blocks `stop`, while terminal-inherited `INVOCATION_ID` under nohup/sh/scope still daemonizes normally", async () => {
    const serviceCgroupIo = { readSelfCgroup: () => "0::/system.slice/personal-agent.service\n" };
    const scopeCgroupV2Io = { readSelfCgroup: () => "0::/user.slice/user-1000.slice/session-3.scope\n" };
    const scopeCgroupV1Io = { readSelfCgroup: () => "1:name=systemd:/user.slice/user-1001.slice/session-2717.scope\n" };

    // Unit-level verification of detectManagedForegroundMode matrix (independent of host test runner cgroup)
    assert.equal(
      detectPaManagedForegroundMode({ INVOCATION_ID: "u1" }, { isTty: false, parentIsSystemd: true, probeIo: serviceCgroupIo }),
      "systemd",
    );
    assert.equal(
      detectPaManagedForegroundMode({ INVOCATION_ID: "u1" }, { isTty: false, parentIsSystemd: false, probeIo: serviceCgroupIo }),
      undefined,
    );
    assert.equal(
      detectPaManagedForegroundMode({ INVOCATION_ID: "u1" }, { isTty: true, parentIsSystemd: true, probeIo: serviceCgroupIo }),
      undefined,
    );
    // Non-service .scope cgroup blocks orphan reparent false positives even when parentIsSystemd is true
    assert.equal(
      detectPaManagedForegroundMode({ INVOCATION_ID: "u1" }, { isTty: false, parentIsSystemd: true, probeIo: scopeCgroupV2Io }),
      undefined,
    );
    assert.equal(
      detectManagedForegroundMode({ INVOCATION_ID: "u1" }, { isTty: false, parentIsSystemd: true, probeIo: scopeCgroupV1Io }),
      undefined,
    );
    assert.equal(detectManagedForegroundMode({ NOTIFY_SOCKET: "/run/systemd/notify" }, { isTty: false }), "systemd");
    assert.equal(detectManagedForegroundMode({ NOTIFY_SOCKET: "/run/systemd/notify" }, { isTty: true }), undefined);

    // Unit-level verification of isNonServiceScopeCgroup (v2, v1, hybrid, service, empty)
    assert.equal(isNonServiceScopeCgroup("0::/user.slice/user-1000.slice/session-3.scope\n"), true);
    assert.equal(
      isNonServiceScopeCgroup("0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-org.gnome.Terminal.slice/vte-spawn-1.scope\n"),
      true,
    );
    assert.equal(isNonServiceScopeCgroup("1:name=systemd:/user.slice/user-1001.slice/session-2717.scope\n"), true);
    assert.equal(isNonServiceScopeCgroup("0::/user.slice/user-1000.slice/user@1000.service/app.slice/personal-agent.service\n"), false);
    assert.equal(isNonServiceScopeCgroup("1:name=systemd:/system.slice/feishu-gateway.service\n0::/init.scope\n"), false);
    assert.equal(isNonServiceScopeCgroup("1:name=systemd:/user.slice/user-1000.slice/session-1.scope\n0::/\n"), true);
    assert.equal(isNonServiceScopeCgroup(undefined), false);

    // Unit-level verification of isDirectSystemdParent (systemd PID 1, container tini PID 1, hidepid=2, user systemd,
    // multi-layer wrappers zsh/flock/timeout/env/shebang, same-cgroup check, non-wrapper service rejection, cycle guard)
    const defaultServiceCg = "0::/system.slice/personal-agent.service\n";
    const mockProbe = (overrides: SystemdProbeIo): SystemdProbeIo => ({
      hasProcSelf: () => true,
      readComm: () => undefined,
      readCmdline: () => undefined,
      readPpid: () => undefined,
      hasSystemdBootMarker: () => false,
      readSelfCgroup: () => defaultServiceCg,
      readCgroup: () => defaultServiceCg,
      ...overrides,
    });

    assert.equal(isDirectSystemdParent(1, mockProbe({ readComm: () => "systemd" })), true);
    assert.equal(isDirectSystemdParent(1, mockProbe({ readComm: () => "tini", hasSystemdBootMarker: () => true })), false);
    assert.equal(isDirectSystemdParent(1, mockProbe({ hasSystemdBootMarker: () => true })), true);
    assert.equal(isDirectSystemdParent(1, mockProbe({ hasSystemdBootMarker: () => false })), false);
    assert.equal(isDirectSystemdParent(2000, mockProbe({ readComm: (p) => (p === 2000 ? "systemd" : undefined) })), true);
    assert.equal(isDirectSystemdParent(2000, mockProbe({ hasSystemdBootMarker: () => true })), false);
    assert.equal(
      isDirectSystemdParent(
        3000,
        mockProbe({
          readComm: (p) => (p === 3000 ? "sh" : p === 2000 ? "systemd" : undefined),
          readPpid: (p) => (p === 3000 ? 2000 : undefined),
        }),
      ),
      true,
    );
    assert.equal(
      isDirectSystemdParent(
        3000,
        mockProbe({
          readComm: (p) => (p === 3000 ? "zsh" : p === 2000 ? "systemd" : undefined),
          readPpid: (p) => (p === 3000 ? 2000 : undefined),
        }),
      ),
      true,
    );
    assert.equal(
      isDirectSystemdParent(
        3000,
        mockProbe({
          readComm: (p) => (p === 3000 ? "flock" : p === 1 ? "systemd" : undefined),
          readPpid: (p) => (p === 3000 ? 1 : undefined),
        }),
      ),
      true,
    );
    // Multi-layer wrapper chain: systemd -> timeout -> env -> bash -> pa
    assert.equal(
      isDirectSystemdParent(
        2300,
        mockProbe({
          readComm: (p) =>
            p === 2300 ? "bash" : p === 2200 ? "env" : p === 2100 ? "timeout" : p === 2000 ? "systemd" : undefined,
          readPpid: (p) => (p === 2300 ? 2200 : p === 2200 ? 2100 : p === 2100 ? 2000 : undefined),
        }),
      ),
      true,
    );
    // Shebang wrapper script (`comm` is script basename while `cmdline[0]` is `/bin/bash`)
    assert.equal(
      isDirectSystemdParent(
        3000,
        mockProbe({
          readComm: (p) => (p === 3000 ? "start-pa.sh" : p === 2000 ? "systemd" : undefined),
          readCmdline: (p) => (p === 3000 ? ["/bin/bash", "/usr/local/bin/start-pa.sh"] : undefined),
          readPpid: (p) => (p === 3000 ? 2000 : undefined),
        }),
      ),
      true,
    );
    // Wrapper in a different cgroup is rejected
    assert.equal(
      isDirectSystemdParent(
        3000,
        mockProbe({
          readComm: (p) => (p === 3000 ? "bash" : p === 2000 ? "systemd" : undefined),
          readPpid: (p) => (p === 3000 ? 2000 : undefined),
          readCgroup: (p) => (p === 3000 ? "0::/system.slice/other.service\n" : defaultServiceCg),
        }),
      ),
      false,
    );
    // Non-wrapper long-running service (e.g. code-server.service -> bash -> pa) is rejected
    assert.equal(
      isDirectSystemdParent(
        3000,
        mockProbe({
          readComm: (p) => (p === 3000 ? "bash" : p === 2500 ? "code-server" : p === 2000 ? "systemd" : undefined),
          readPpid: (p) => (p === 3000 ? 2500 : p === 2500 ? 2000 : undefined),
        }),
      ),
      false,
    );
    // Container PID 1 (`tini`) behind shell wrapper is rejected
    assert.equal(
      isDirectSystemdParent(
        3000,
        mockProbe({
          readComm: (p) => (p === 3000 ? "bash" : p === 1 ? "tini" : undefined),
          readPpid: (p) => (p === 3000 ? 1 : undefined),
        }),
      ),
      false,
    );
    assert.equal(
      isDirectSystemdParent(
        3000,
        mockProbe({
          readComm: (p) => (p === 3000 ? "bash" : p === 2500 ? "gnome-terminal-server" : undefined),
          readPpid: (p) => (p === 3000 ? 2500 : undefined),
        }),
      ),
      false,
    );
    // Ancestor ppid cycle terminates safely with false
    assert.equal(
      isDirectSystemdParent(
        3000,
        mockProbe({
          readComm: () => "sh",
          readPpid: (p) => (p === 3000 ? 3001 : 3000),
        }),
      ),
      false,
    );
    assert.equal(
      isDirectSystemdParent(1, mockProbe({ hasProcSelf: () => false, readComm: () => "systemd", hasSystemdBootMarker: () => true })),
      false,
    );

    const dir = makeTmp("pa-sysd-");
    const homeDir = path.join(dir, "h");
    const gwData = path.join(dir, "gw-d");
    const paData = path.join(dir, "pa-d");
    const sockPath = path.join(dir, "gw.sock");
    const gwCfg = path.join(dir, "gateway.yaml");
    const paCfg = path.join(dir, "config.yaml");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(paData, { recursive: true });
    fs.writeFileSync(gwCfg, YAML.stringify({ data_dir: gwData, listen: { socket: sockPath, socket_mode: "0600" } }), "utf8");
    writeMinimalPaConfig(paCfg, paData);
    seedInitializedPaStore(paCfg, paData);

    const gwEnv = cleanGatewayEnv(homeDir);
    const paEnv = cleanPaEnv(homeDir, paCfg);

    let gwSysd: ReturnType<typeof spawn> | undefined;
    let paSysd: ReturnType<typeof spawn> | undefined;
    try {
      assert.equal(runNodeCli(GW_CLI, ["init", "--config", gwCfg], gwEnv).status, 0);

      // Gateway under systemd (`NOTIFY_SOCKET` set, non-TTY, plain `run` without `-v`) stays foreground
      gwSysd = spawn(
        process.execPath,
        ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", GW_CLI, "run", "--config", gwCfg],
        { env: { ...gwEnv, NOTIFY_SOCKET: "/run/systemd/notify" }, stdio: ["ignore", "pipe", "pipe"] },
      );
      let gwOut = "";
      gwSysd.stdout?.on("data", (d: Buffer) => (gwOut += d.toString("utf8")));
      assert.equal(await waitUntil(() => gwOut.includes("飞书个人 Web 网关已启动"), 8_000), true);
      assert.equal(gwSysd.exitCode, null, "plain `run` under systemd must stay foreground, not exit 0");
      assert.equal(readLockInfo(path.join(gwData, "daemon.lock")).mode, "systemd");

      const gwStop = runNodeCli(GW_CLI, ["stop", "--config", gwCfg], gwEnv);
      assert.notEqual(gwStop.status, 0);
      assert.match(gwStop.stderr, /systemd/);

      const gwDup = runNodeCli(GW_CLI, ["run", "--config", gwCfg], gwEnv);
      assert.equal(gwDup.status, 0);
      assert.match(gwDup.stdout, /systemd/);

      // Avatar `pa` under systemd (`NOTIFY_SOCKET` set, non-TTY, plain `run` without `-v`) stays foreground
      paSysd = spawn(
        process.execPath,
        ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", PA_CLI, "run"],
        { env: { ...paEnv, NOTIFY_SOCKET: "/run/systemd/notify" }, stdio: ["ignore", "pipe", "pipe"] },
      );
      let paOut = "";
      paSysd.stdout?.on("data", (d: Buffer) => (paOut += d.toString("utf8")));
      assert.equal(await waitUntil(() => paOut.includes("personal-agent 已启动"), 10_000), true);
      assert.equal(paSysd.exitCode, null, "plain `pa run` under systemd must stay foreground");
      assert.equal(readPaLockInfo(path.join(paData, "daemon.lock")).mode, "systemd");

      // `pa stop && pa run` stops at `pa stop` with non-zero exit (prevents spawning second instance)
      const paStop = runNodeCli(PA_CLI, ["stop"], paEnv);
      assert.notEqual(paStop.status, 0);
      assert.match(paStop.stderr, /systemd/);

      const paDup = runNodeCli(PA_CLI, ["run"], paEnv);
      assert.equal(paDup.status, 0);
      assert.match(paDup.stdout, /systemd/);

      // Clean shutdown both simulated systemd units
      const gwCode = await new Promise<number | null>((r) => {
        gwSysd!.once("exit", r);
        gwSysd!.kill("SIGTERM");
      });
      const paCode = await new Promise<number | null>((r) => {
        paSysd!.once("exit", r);
        paSysd!.kill("SIGTERM");
      });
      assert.equal(gwCode, 0);
      assert.equal(paCode, 0);
      gwSysd = undefined;
      paSysd = undefined;
      assert.equal(isLockHeld(path.join(gwData, "daemon.lock")), false);
      assert.equal(isPaLockHeld(path.join(paData, "daemon.lock")), false);

      // Non-TTY `nohup bin/pa run &` inheriting terminal's `INVOCATION_ID` (non-systemd parent) must NOT be misclassified as systemd
      const nohupEnv = { ...paEnv, INVOCATION_ID: "gnome-terminal-inherited-999" };
      const nohupRun = runNodeCli(PA_CLI, ["run"], nohupEnv);
      assert.equal(nohupRun.status, 0, nohupRun.stderr);
      assert.match(nohupRun.stdout, /已在后台常驻启动/);
      assert.equal(readPaLockInfo(path.join(paData, "daemon.lock")).mode, "supervisor");
      const nohupStop = runNodeCli(PA_CLI, ["stop"], nohupEnv);
      assert.equal(nohupStop.status, 0, nohupStop.stderr);
      assert.match(nohupStop.stdout, /已停止/);

      // Real shell parent (`sh -> node src/cli.ts run`, no `exec`) inheriting `INVOCATION_ID` exercises the sh/bash grandparent check
      const shRun = spawnSync(
        "/bin/sh",
        ["-c", '"$1" --experimental-strip-types --disable-warning=ExperimentalWarning "$2" run', "_", process.execPath, PA_CLI],
        { env: nohupEnv, encoding: "utf8", timeout: 25_000 },
      );
      assert.equal(shRun.status, 0, shRun.stderr);
      assert.match(shRun.stdout, /已在后台常驻启动/);
      assert.equal(readPaLockInfo(path.join(paData, "daemon.lock")).mode, "supervisor");
      const shStop = runNodeCli(PA_CLI, ["stop"], nohupEnv);
      assert.equal(shStop.status, 0, shStop.stderr);
      assert.match(shStop.stdout, /已停止/);
    } finally {
      if (gwSysd && gwSysd.exitCode === null) gwSysd.kill("SIGKILL");
      if (paSysd && paSysd.exitCode === null) paSysd.kill("SIGKILL");
      await stopPaDaemon({ dataDir: paData, cliFile: PA_CLI, env: paEnv }).catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supervisor kill -9: lock auto-releases and worker self-terminates via parent-death pipe (zero orphan workers)", async () => {
    const dir = makeTmp("pa-orph-");
    const homeDir = path.join(dir, "h");
    const gwData = path.join(dir, "gw-d");
    const paData = path.join(dir, "pa-d");
    const sockPath = path.join(dir, "gw.sock");
    const gwCfg = path.join(dir, "gateway.yaml");
    const paCfg = path.join(dir, "config.yaml");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(paData, { recursive: true });
    fs.writeFileSync(gwCfg, YAML.stringify({ data_dir: gwData, listen: { socket: sockPath, socket_mode: "0600" } }), "utf8");
    writeMinimalPaConfig(paCfg, paData);
    seedInitializedPaStore(paCfg, paData);

    const gwEnv = cleanGatewayEnv(homeDir);
    const paEnv = cleanPaEnv(homeDir, paCfg);

    let gwWorkerPid = 0;
    let paWorkerPid = 0;
    try {
      assert.equal(runNodeCli(GW_CLI, ["init", "--config", gwCfg], gwEnv).status, 0);
      assert.equal(runNodeCli(GW_CLI, ["run", "--config", gwCfg], gwEnv).status, 0);
      assert.equal(runNodeCli(PA_CLI, ["run"], paEnv).status, 0);

      const gwSupPid = readLockPid(path.join(gwData, "daemon.lock"))!;
      const paSupPid = readPaLockPid(path.join(paData, "daemon.lock"))!;
      gwWorkerPid = findChildNodeWorkerPids(gwSupPid, "packages/feishu-gateway/src/cli.ts")[0]!;
      paWorkerPid = findChildNodeWorkerPids(paSupPid, "src/cli.ts")[0]!;
      assert.ok(gwWorkerPid > 1 && paWorkerPid > 1);

      // Abruptly SIGKILL both supervisors
      process.kill(gwSupPid, "SIGKILL");
      process.kill(paSupPid, "SIGKILL");

      // Both locks must auto-release AND both workers must detect parent death and exit cleanly
      const allCleaned = await waitUntil(
        () =>
          !isLockHeld(path.join(gwData, "daemon.lock")) &&
          !isPaLockHeld(path.join(paData, "daemon.lock")) &&
          !isPidAlive(gwWorkerPid) &&
          !isPidAlive(paWorkerPid),
        8_000,
      );
      assert.equal(allCleaned, true, "workers must self-terminate and locks must release after supervisor SIGKILL");
    } finally {
      if (gwWorkerPid > 1 && isPidAlive(gwWorkerPid)) {
        try {
          process.kill(gwWorkerPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      if (paWorkerPid > 1 && isPidAlive(paWorkerPid)) {
        try {
          process.kill(paWorkerPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      await stopGatewayDaemon({ dataDir: gwData, cliFile: GW_CLI, env: gwEnv }).catch(() => undefined);
      await stopPaDaemon({ dataDir: paData, cliFile: PA_CLI, env: paEnv }).catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deploy/*-forever.sh thin wrappers honor custom data_dir without setting PA_LOCK / FEISHU_GW_LOCK", async () => {
    const dir = makeTmp("pa-wrap-");
    const homeDir = path.join(dir, "h");
    const gwData = path.join(dir, "custom-gw");
    const paData = path.join(dir, "custom-pa");
    const sockPath = path.join(dir, "gw.sock");
    const gwCfg = path.join(dir, "gateway.yaml");
    const paCfg = path.join(dir, "config.yaml");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(paData, { recursive: true });
    fs.writeFileSync(gwCfg, YAML.stringify({ data_dir: gwData, listen: { socket: sockPath, socket_mode: "0600" } }), "utf8");
    writeMinimalPaConfig(paCfg, paData);
    seedInitializedPaStore(paCfg, paData);

    // Deliberately DO NOT set FEISHU_GW_LOCK or PA_LOCK — verify custom data_dir is honored automatically
    const gwEnv = cleanGatewayEnv(homeDir, { FEISHU_GW_CONFIG: gwCfg });
    const paEnv = cleanPaEnv(homeDir, paCfg);

    try {
      assert.equal(runNodeCli(GW_CLI, ["init", "--config", gwCfg], gwEnv).status, 0);

      const gwWrap1 = spawnSync(GW_FOREVER, [], { env: gwEnv, encoding: "utf8", timeout: 20_000 });
      assert.equal(gwWrap1.status, 0, gwWrap1.stderr);
      const gwLock = path.join(gwData, "daemon.lock");
      assert.equal(isLockHeld(gwLock), true);
      assert.equal(fs.existsSync(path.join(homeDir, ".feishu-gateway", "daemon.lock")), false);
      const gwPid = readLockPid(gwLock);

      const gwWrap2 = spawnSync(GW_FOREVER, [], { env: gwEnv, encoding: "utf8", timeout: 10_000 });
      assert.equal(gwWrap2.status, 0, gwWrap2.stderr);
      assert.equal(readLockPid(gwLock), gwPid);
      assert.equal(runNodeCli(GW_CLI, ["stop", "--config", gwCfg], gwEnv).status, 0);
      assert.equal(isLockHeld(gwLock), false);

      const paWrap1 = spawnSync(PA_FOREVER, [], { env: paEnv, encoding: "utf8", timeout: 20_000 });
      assert.equal(paWrap1.status, 0, paWrap1.stderr);
      const paLock = path.join(paData, "daemon.lock");
      assert.equal(isPaLockHeld(paLock), true);
      assert.equal(fs.existsSync(path.join(homeDir, ".personal-agent", "daemon.lock")), false);
      const paPid = readPaLockPid(paLock);

      const paWrap2 = spawnSync(PA_FOREVER, [], { env: paEnv, encoding: "utf8", timeout: 10_000 });
      assert.equal(paWrap2.status, 0, paWrap2.stderr);
      assert.equal(readPaLockPid(paLock), paPid);
      assert.equal(runNodeCli(PA_CLI, ["stop"], paEnv).status, 0);
      assert.equal(isPaLockHeld(paLock), false);
    } finally {
      await stopGatewayDaemon({ dataDir: gwData, cliFile: GW_CLI, env: gwEnv }).catch(() => undefined);
      await stopPaDaemon({ dataDir: paData, cliFile: PA_CLI, env: paEnv }).catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pa: uninitialized `run` fails fast; initialized `run` daemonizes, restarts crashed worker, isolates worker env, handles `stop --help`, and stops cleanly", async () => {
    const dir = makeTmp("pa-dm-");
    const homeDir = path.join(dir, "h");
    const dataDir = path.join(dir, "d");
    const cfgPath = path.join(dir, "config.yaml");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    writeMinimalPaConfig(cfgPath, dataDir, { withOwner: false });

    const env = cleanPaEnv(homeDir, cfgPath, {
      PA_RESTART_DELAY_MS: "150",
    });

    let fg: ReturnType<typeof spawn> | undefined;
    try {
      // 1. Before init: `pa run` fails fast without spawning persistent daemon
      const uninit = runNodeCli(PA_CLI, ["run"], env);
      assert.notEqual(uninit.status, 0);
      assert.match(uninit.stderr, /尚未初始化/);
      assert.equal(isPaLockHeld(path.join(dataDir, "daemon.lock")), false);

      seedInitializedPaStore(cfgPath, dataDir);

      // 2. `pa run -v` outputs logs directly to current terminal and holds foreground lock
      fg = spawn(
        process.execPath,
        ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", PA_CLI, "run", "-v"],
        { env, stdio: ["ignore", "pipe", "pipe"] },
      );
      let fgOut = "";
      fg.stdout?.on("data", (d: Buffer) => (fgOut += d.toString("utf8")));
      const fgStarted = await waitUntil(() => fgOut.includes("personal-agent 已启动"), 10_000);
      assert.equal(fgStarted, true, `pa run -v should log to stdout: ${fgOut}`);
      assert.equal(readPaLockInfo(path.join(dataDir, "daemon.lock")).mode, "foreground");
      const fgExit = await new Promise<number | null>((resolve) => {
        fg!.once("exit", (code) => resolve(code));
        fg!.kill("SIGTERM");
      });
      assert.equal(fgExit, 0);
      fg = undefined;

      // 3. Default `pa run` starts in background with flock lock
      const run1 = runNodeCli(PA_CLI, ["run"], env);
      assert.equal(run1.status, 0, run1.stderr);
      assert.match(run1.stdout, /已在后台常驻启动/);

      const lockFile = path.join(dataDir, "daemon.lock");
      const logFile = path.join(dataDir, "logs", "daemon.log");
      assert.equal(isPaLockHeld(lockFile), true);
      const pid1 = readPaLockPid(lockFile);
      assert.ok(pid1 && pid1 > 1);
      assert.equal(fs.statSync(logFile).mode & 0o777, 0o600);
      assert.match(fs.readFileSync(logFile, "utf8"), /personal-agent 已启动/);

      // Verify worker child does not inherit PA_LOCK / PA_LOG / PA_RESTART_DELAY_MS
      const workersBefore = findChildNodeWorkerPids(pid1, "src/cli.ts");
      assert.ok(workersBefore.length >= 1, "pa supervisor should have an active worker child");
      const workerEnv = readProcEnvironMap(workersBefore[0]);
      if (workerEnv) {
        assert.equal(workerEnv.PA_LOCK, undefined);
        assert.equal(workerEnv.PA_LOG, undefined);
        assert.equal(workerEnv.PA_RESTART_DELAY_MS, undefined);
      }

      // 4. Repeated `pa run` deduplicates against the same lock
      const run2 = runNodeCli(PA_CLI, ["run"], env);
      assert.equal(run2.status, 0, run2.stderr);
      assert.match(run2.stdout, /已在后台运行/);
      assert.equal(readPaLockPid(lockFile), pid1);

      // 5. Killing pa worker child triggers supervisor auto-restart
      process.kill(workersBefore[0], "SIGKILL");
      const restarted = await waitUntil(() => {
        const workersAfter = findChildNodeWorkerPids(pid1, "src/cli.ts");
        return workersAfter.length >= 1 && workersAfter[0] !== workersBefore[0];
      }, 8_000);
      assert.equal(restarted, true, "pa supervisor should restart crashed worker");
      assert.match(fs.readFileSync(logFile, "utf8"), /pa 退出/);

      // 6. `pa stop --help` prints help and does NOT stop running daemon
      const stopHelp = runNodeCli(PA_CLI, ["stop", "--help"], env);
      assert.equal(stopHelp.status, 0, stopHelp.stderr);
      assert.match(stopHelp.stdout, /用法：pa stop/);
      assert.equal(isPaLockHeld(lockFile), true);
      assert.equal(readPaLockPid(lockFile), pid1);

      // 7. `pa stop` stops cleanly and repeated `pa stop` is idempotent
      const stop1 = runNodeCli(PA_CLI, ["stop"], env);
      assert.equal(stop1.status, 0, stop1.stderr);
      assert.match(stop1.stdout, /已停止/);
      assert.equal(isPaLockHeld(lockFile), false);

      const stop2 = runNodeCli(PA_CLI, ["stop"], env);
      assert.equal(stop2.status, 0, stop2.stderr);
      assert.match(stop2.stdout, /未在运行/);
    } finally {
      if (fg && fg.exitCode === null) fg.kill("SIGKILL");
      await stopPaDaemon({ dataDir, cliFile: PA_CLI, env }).catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("regression: missing `flock` and unreadable lock files fail closed instead of faking already_running / not_running", async () => {
    const dir = makeTmp("pa-noflock-");
    const noFlockPath = makePathWithoutFlock(dir);
    const dataDir = path.join(dir, "d");
    const lockFile = path.join(dataDir, "daemon.lock");
    const logFile = path.join(dataDir, "logs", "daemon.log");
    const gwCfg = path.join(dir, "gateway.yaml");
    const paCfg = path.join(dir, "config.yaml");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(gwCfg, YAML.stringify({ data_dir: dataDir, listen: { socket: path.join(dir, "gw.sock"), socket_mode: "0600" } }), "utf8");
    writeMinimalPaConfig(paCfg, dataDir);
    fs.writeFileSync(lockFile, "12345\n", "utf8");

    const envNoFlock: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: dir,
      PATH: noFlockPath,
      FEISHU_GW_CONFIG: gwCfg,
      PA_CONFIG: paCfg,
      FEISHU_GW_LOCK: lockFile,
      FEISHU_GW_LOG: logFile,
      PA_LOCK: lockFile,
      PA_LOG: logFile,
    };

    try {
      assert.throws(() => isLockHeld(lockFile, envNoFlock), /flock/);
      assert.throws(() => isPaLockHeld(lockFile, envNoFlock), /flock/);

      // Unreadable lock file must fail closed (throw), never silently return false
      if (process.getuid?.() !== 0) {
        fs.chmodSync(lockFile, 0o000);
        try {
          assert.throws(() => isLockHeld(lockFile), /锁文件|读取|退出码/);
          assert.throws(() => isPaLockHeld(lockFile), /锁文件|读取|退出码/);
        } finally {
          fs.chmodSync(lockFile, 0o600);
        }
      }

      fs.rmSync(lockFile, { force: true });
      await assert.rejects(
        () => startGatewayDaemon({ dataDir, cliFile: GW_CLI, forwardArgs: ["--config", gwCfg], env: envNoFlock }),
        /flock/,
      );
      await assert.rejects(
        () => startPaDaemon({ dataDir, cliFile: PA_CLI, env: envNoFlock }),
        /flock/,
      );
    } finally {
      try {
        fs.chmodSync(lockFile, 0o600);
      } catch {
        // ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("regression: scrubPersonalWebEnv strips all daemon control env vars", () => {
    const scrubbed = scrubPersonalWebEnv({
      PATH: "/usr/bin",
      PA_LOCK: "/prod/daemon.lock",
      PA_LOG: "/prod/daemon.log",
      PA_LOG_MAX_BYTES: "1024",
      PA_DAEMON_READY_FD: "3",
      PA_RESTART_DELAY_MS: "100",
      FEISHU_GW_LOCK: "/prod/gw.lock",
      FEISHU_GW_LOG: "/prod/gw.log",
      FEISHU_GW_LOG_MAX_BYTES: "1024",
      FEISHU_GW_DAEMON_READY_FD: "3",
      FEISHU_GW_RESTART_DELAY_MS: "100",
    });
    assert.equal(scrubbed.PATH, "/usr/bin");
    assert.equal(scrubbed.PA_LOCK, undefined);
    assert.equal(scrubbed.PA_LOG, undefined);
    assert.equal(scrubbed.PA_LOG_MAX_BYTES, undefined);
    assert.equal(scrubbed.PA_DAEMON_READY_FD, undefined);
    assert.equal(scrubbed.PA_RESTART_DELAY_MS, undefined);
    assert.equal(scrubbed.FEISHU_GW_LOCK, undefined);
    assert.equal(scrubbed.FEISHU_GW_LOG, undefined);
    assert.equal(scrubbed.FEISHU_GW_LOG_MAX_BYTES, undefined);
    assert.equal(scrubbed.FEISHU_GW_DAEMON_READY_FD, undefined);
    assert.equal(scrubbed.FEISHU_GW_RESTART_DELAY_MS, undefined);
  });

  it("regression: custom external lock/log parent directories keep their existing permissions (e.g. 0750)", async () => {
    const dir = makeTmp("pa-extperm-");
    const homeDir = path.join(dir, "h");
    const dataDir = path.join(dir, "data");
    const extRunDir = path.join(dir, "shared-run");
    const sockPath = path.join(extRunDir, "gw.sock");
    const cfgPath = path.join(dir, "gateway.yaml");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(extRunDir, { recursive: true, mode: 0o750 });
    fs.chmodSync(extRunDir, 0o750);
    fs.writeFileSync(
      cfgPath,
      YAML.stringify({ data_dir: dataDir, listen: { socket: sockPath, socket_mode: "0660" } }),
      "utf8",
    );

    const env = cleanGatewayEnv(homeDir, {
      FEISHU_GW_LOCK: path.join(extRunDir, "daemon.lock"),
      FEISHU_GW_LOG: path.join(extRunDir, "gateway.log"),
    });

    try {
      const initRes = runNodeCli(GW_CLI, ["init", "--config", cfgPath], env);
      assert.equal(initRes.status, 0, initRes.stderr);

      const runRes = runNodeCli(GW_CLI, ["run", "--config", cfgPath], env);
      assert.equal(runRes.status, 0, runRes.stderr);

      assert.equal(fs.statSync(extRunDir).mode & 0o777, 0o750);
      assert.equal(fs.statSync(dataDir).mode & 0o777, 0o700);
    } finally {
      await stopGatewayDaemon({ dataDir, cliFile: GW_CLI, env }).catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("safety: `stop` ignores unlocked stale PIDs and refuses to kill an unrelated process even if its cmdline mentions feishu-gateway/pa", async () => {
    const dir = makeTmp("pa-stale-");
    const gwDir = path.join(dir, "gw");
    const paDir = path.join(dir, "pa");
    fs.mkdirSync(gwDir, { recursive: true });
    fs.mkdirSync(paDir, { recursive: true });
    // 1. Unlocked stale PID file must NEVER be signaled
    fs.writeFileSync(path.join(gwDir, "daemon.lock"), `${process.pid}\nmode=supervisor\n`, "utf8");
    fs.writeFileSync(path.join(paDir, "daemon.lock"), `${process.pid}\nmode=supervisor\n`, "utf8");

    const decoyFile = path.join(gwDir, "feishu-gateway-and-bin-pa-decoy.log");
    fs.writeFileSync(decoyFile, "decoy\n", "utf8");
    const foreignLock = path.join(gwDir, "foreign.lock");
    // Unrelated process (`tail -f` on a path containing "feishu-gateway") holding lock
    const decoy = spawn(
      "/bin/sh",
      ["-c", 'exec 9>>"$1"; flock -n 9; printf "%s\\nmode=supervisor\\n" "$$" >"$1"; exec tail -f "$2"', "_", foreignLock, decoyFile],
      { stdio: "ignore" },
    );

    try {
      const gwRes = await stopGatewayDaemon({ dataDir: gwDir, cliFile: GW_CLI, env: { ...process.env, FEISHU_GW_LOCK: "" } });
      assert.equal(gwRes.status, "not_running");
      const paRes = await stopPaDaemon({ dataDir: paDir, cliFile: PA_CLI, env: { ...process.env, PA_LOCK: "" } });
      assert.equal(paRes.status, "not_running");

      // 2. Unrelated `tail -f .../feishu-gateway-...` process holding lock must NOT be killed by stop
      const locked = await waitUntil(() => isLockHeld(foreignLock) && !!readLockPid(foreignLock), 5_000);
      assert.equal(locked, true);

      await assert.rejects(
        () => stopGatewayDaemon({ dataDir: gwDir, cliFile: GW_CLI, env: { ...process.env, FEISHU_GW_LOCK: foreignLock } }),
        /拒绝终止 PID[\s\S]*实际命令：.*tail/,
      );
      await assert.rejects(
        () => stopPaDaemon({ dataDir: paDir, cliFile: PA_CLI, env: { ...process.env, PA_LOCK: foreignLock } }),
        /拒绝终止 PID[\s\S]*实际命令：.*tail/,
      );
      assert.equal(decoy.exitCode, null, "unrelated lock-holding process must remain untouched");
    } finally {
      if (decoy.exitCode === null) decoy.kill("SIGKILL");
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("regression H1-rev2: lock-holder ignores process-group SIGINT/SIGTERM so lock stays held until parent completes graceful shutdown", async () => {
    const dir = makeTmp("pa-siggrp-");
    const dataDir = path.join(dir, "d");
    const lockFile = path.join(dataDir, "daemon.lock");
    const markerFile = path.join(dir, "locked");
    fs.mkdirSync(dataDir, { recursive: true });

    const helperScript = path.join(dir, "siggrp-helper.ts");
    fs.writeFileSync(
      helperScript,
      `
import fs from "node:fs";
import { acquirePaLock } from ${JSON.stringify(path.join(ROOT, "src", "daemon.ts"))};
const res = await acquirePaLock({ dataDir: ${JSON.stringify(dataDir)}, ownerPid: process.pid, mode: "foreground" });
if (res.status !== "acquired") process.exit(2);
const keepAlive = setInterval(() => undefined, 10_000);
fs.writeFileSync(${JSON.stringify(markerFile)}, "ok");
await new Promise((resolve) => process.once("SIGINT", resolve));
clearInterval(keepAlive);
await new Promise((r) => setTimeout(r, 450));
await res.handle.release();
process.exit(0);
`,
      "utf8",
    );
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", helperScript],
      { detached: true, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, PA_LOCK: lockFile } },
    );
    let childErr = "";
    child.stderr?.on("data", (d: Buffer) => (childErr += d.toString("utf8")));

    try {
      assert.equal(await waitUntil(() => fs.existsSync(markerFile) && isPaLockHeld(lockFile), 5_000), true, childErr);

      // Simulate Ctrl+C / systemd KillMode=control-group: signal the ENTIRE process group
      process.kill(-child.pid!, "SIGINT");
      await sleep(180);
      assert.equal(isPaLockHeld(lockFile), true, "lock must remain held during parent graceful shutdown");

      const exitCode = await new Promise<number | null>((resolve) => {
        if (child.exitCode !== null) return resolve(child.exitCode);
        child.once("exit", (code) => resolve(code));
      });
      assert.equal(exitCode, 0);
      assert.equal(isPaLockHeld(lockFile), false, "lock must release once parent finishes shutdown");
    } finally {
      if (child.pid && child.exitCode === null) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("regression: lock handle release() settles when the caller has no other ref'd handles (no unsettled top-level await), the lock is free once it resolves, and an unreleased holder never keeps the caller alive", async () => {
    const dir = makeTmp("pa-release-");
    try {
      const helperScript = path.join(dir, "release-helper.ts");
      fs.writeFileSync(
        helperScript,
        `
import { acquirePaLock, isPaLockHeld } from ${JSON.stringify(path.join(ROOT, "src", "daemon.ts"))};
import { acquireGatewayLock, isLockHeld } from ${JSON.stringify(path.join(REPO_ROOT, "packages", "feishu-gateway", "src", "daemon.ts"))};
const dataDir = process.argv[2];
const pa = await acquirePaLock({ dataDir, ownerPid: process.pid, mode: "foreground" });
if (pa.status !== "acquired") process.exit(2);
await pa.handle.release();
if (isPaLockHeld(pa.handle.lockFile)) process.exit(3);
const gw = await acquireGatewayLock({ dataDir, ownerPid: process.pid, mode: "foreground" });
if (gw.status !== "acquired") process.exit(4);
await gw.handle.release();
if (isLockHeld(gw.handle.lockFile)) process.exit(5);
// 故意不 release：持锁期间 holder 须保持 unref，宿主仍应自然退出，锁随 stdin EOF 释放。
const held = await acquirePaLock({ dataDir, ownerPid: process.pid, mode: "foreground" });
if (held.status !== "acquired") process.exit(6);
`,
        "utf8",
      );
      // 无 process.exit(0)：须靠事件循环自然清空正常退出；release() 未 settle 时 Node 以 13 退出，
      // holder 被误 ref 时宿主挂起直至 spawnSync 超时（status null）。
      for (let i = 0; i < 5; i++) {
        const dataDir = path.join(dir, `d${i}`);
        const paLock = path.join(dataDir, "pa.lock");
        const res = runNodeCli(helperScript, [dataDir], {
          ...process.env,
          PA_LOCK: paLock,
          FEISHU_GW_LOCK: path.join(dataDir, "gw.lock"),
        });
        assert.equal(res.status, 0, `iteration ${i}: exit ${res.status} signal ${res.signal}\n${res.stderr}`);
        assert.equal(await waitUntil(() => !isPaLockHeld(paLock), 5_000), true, `iteration ${i}: lock must free after caller exits`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("regression H2/M3-rev2: harness cleanup strictly scopes to owned heartbeat owner, and container PID 1 mode is handled cleanly", async () => {
    const dir = makeTmp("pa-h2m3-");
    const paData = path.join(dir, "pa");
    const gwData = path.join(dir, "gw");
    fs.mkdirSync(paData, { recursive: true });
    fs.mkdirSync(gwData, { recursive: true });

    const ownedProc = spawn("/bin/sh", ["-c", "exec sleep 30"], { detached: true, stdio: "ignore" });
    const staleSamePidProc = spawn("/bin/sh", ["-c", "exec sleep 30"], { detached: true, stdio: "ignore" });
    const foreignCliProc = spawn("/bin/sh", ["-c", "exec sleep 30"], { detached: true, stdio: "ignore" });

    let paLock: Awaited<ReturnType<typeof acquirePaLock>> | undefined;
    let gwLock: Awaited<ReturnType<typeof acquireGatewayLock>> | undefined;
    try {
      const host = os.hostname();
      const fakeWorkerPid = 424242;
      const activeOwner = `${host}:${fakeWorkerPid}:curr1111`;
      const staleOwnerSamePid = `${host}:${fakeWorkerPid}:old00000`;
      const concurrentCliOwner = `${host}:535353:cli22222`;

      const store = new Store(paData);
      try {
        store.set("daemon.heartbeat", `${activeOwner}|${Date.now()}`);
        const l1 = new Ledger(store.db, activeOwner);
        const s1 = l1.startStep({ work_id: "w1", name: "worker#1", harness: "codex" });
        l1.setStepPid(s1, ownedProc.pid!);

        const l2 = new Ledger(store.db, staleOwnerSamePid);
        const s2 = l2.startStep({ work_id: "w2", name: "worker#1", harness: "codex" });
        l2.setStepPid(s2, staleSamePidProc.pid!);

        const l3 = new Ledger(store.db, concurrentCliOwner);
        const s3 = l3.startStep({ work_id: "w3", name: "ask", harness: "claude" });
        l3.setStepPid(s3, foreignCliProc.pid!);
      } finally {
        store.db.close();
      }

      const matched = collectOwnedRunningHarnessGroups(paData, new Set([fakeWorkerPid]));
      assert.deepEqual(matched, [ownedProc.pid!]);

      // Container PID 1 lock mode must be parsed as pid=1, mode=container and rejected safely by stop
      paLock = await acquirePaLock({ dataDir: paData, ownerPid: 1, mode: "container", env: { ...process.env, PA_LOCK: "" } });
      gwLock = await acquireGatewayLock({ dataDir: gwData, ownerPid: 1, mode: "container", env: { ...process.env, FEISHU_GW_LOCK: "" } });
      assert.equal(paLock.status, "acquired");
      assert.equal(gwLock.status, "acquired");
      assert.deepEqual(readPaLockInfo(path.join(paData, "daemon.lock")), { pid: 1, mode: "container" });
      assert.deepEqual(readLockInfo(path.join(gwData, "daemon.lock")), { pid: 1, mode: "container" });

      await assert.rejects(
        () => stopPaDaemon({ dataDir: paData, env: { ...process.env, PA_LOCK: "" } }),
        /容器主进程/,
      );
      await assert.rejects(
        () => stopGatewayDaemon({ dataDir: gwData, env: { ...process.env, FEISHU_GW_LOCK: "" } }),
        /容器主进程/,
      );
    } finally {
      if (paLock?.status === "acquired") await paLock.handle.release();
      if (gwLock?.status === "acquired") await gwLock.handle.release();
      for (const p of [ownedProc, staleSamePidProc, foreignCliProc]) {
        if (p.pid && p.exitCode === null) {
          try {
            process.kill(-p.pid, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("regression nit-9: slow first-round worker failing after startTimeoutMs does NOT enter restart loop", async () => {
    const dir = makeTmp("pa-slowfail-");
    const dataDir = path.join(dir, "d");
    const countFile = path.join(dir, "attempts.txt");
    const fakeCli = path.join(dir, "fake-cli.ts");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      fakeCli,
      `
import fs from "node:fs";
import { runPaSupervisor } from ${JSON.stringify(path.join(ROOT, "src", "daemon.ts"))};
const args = process.argv.slice(2);
if (args.includes("--_supervisor")) {
  await runPaSupervisor({ dataDir: ${JSON.stringify(dataDir)}, cliFile: ${JSON.stringify(fakeCli)}, restartDelayMs: 60 });
} else {
  fs.appendFileSync(${JSON.stringify(countFile)}, "1\\n");
  await new Promise((r) => setTimeout(r, 350));
  console.error("错误：模拟慢初始化失败");
  process.exit(1);
}
`,
      "utf8",
    );

    const env = { ...process.env, PA_LOCK: path.join(dataDir, "daemon.lock"), PA_LOG: path.join(dataDir, "logs", "daemon.log") };
    try {
      const res = await startPaDaemon({ dataDir, cliFile: fakeCli, startTimeoutMs: 100, env });
      assert.equal(res.status, "started");
      assert.equal(res.timedOutReady, true);

      // Supervisor must exit once the never-ready first worker crashes, releasing lock without restarting
      const exited = await waitUntil(() => !isPaLockHeld(path.join(dataDir, "daemon.lock")), 5_000);
      assert.equal(exited, true, "supervisor should exit instead of restarting a never-ready worker");
      await sleep(250);
      const attempts = fs.readFileSync(countFile, "utf8").trim().split(/\r?\n/).filter(Boolean).length;
      assert.equal(attempts, 1, "never-ready worker must not be restarted");
    } finally {
      await stopPaDaemon({ dataDir, cliFile: fakeCli, env }).catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("regression strict-cliFile: allows same-package checkouts/worktrees, enforces suffix path boundaries, resolves relative argv via /proc/<pid>/cwd, canonicalizes symlinks, and rejects unrelated repos & spoofed args", async () => {
    const dir = makeTmp("pa-strictcli-");
    const otherRepo = path.join(dir, "other-repo");
    const otherPaCli = path.join(otherRepo, "src", "cli.ts");
    const otherGwCli = path.join(otherRepo, "src", "gateway", "cli.ts");
    const otherGwPkgCli = path.join(otherRepo, "packages", "feishu-gateway", "src", "cli.ts");
    const avatarWorktree = path.join(dir, "avatar-worktree");
    const wtPaCli = path.join(avatarWorktree, "src", "cli.ts");
    const wtGwCli = path.join(avatarWorktree, "src", "gateway", "cli.ts");
    const wtGwPkgDir = path.join(avatarWorktree, "packages", "feishu-gateway");
    const wtGwPkgCli = path.join(wtGwPkgDir, "src", "cli.ts");
    const standaloneGwRepo = path.join(dir, "standalone-feishu-gateway");
    const standaloneGwCli = path.join(standaloneGwRepo, "src", "cli.ts");
    const mysrcPaCli = path.join(dir, "mysrc", "cli.ts");
    const xbinPa = path.join(dir, "xbin", "pa");
    const xbinGw = path.join(dir, "xbin", "feishu-gateway");
    const linkToOtherPa = path.join(dir, "pa-cli-link.ts");
    const decoyBinGwLink = path.join(dir, "spoof", "bin", "feishu-gateway");
    const decoyScript = path.join(dir, "decoy.mjs");
    const preloadScript = path.join(dir, "preload.mjs");
    fs.mkdirSync(path.dirname(otherGwCli), { recursive: true });
    fs.mkdirSync(path.dirname(otherGwPkgCli), { recursive: true });
    fs.mkdirSync(path.dirname(wtGwCli), { recursive: true });
    fs.mkdirSync(path.dirname(wtGwPkgCli), { recursive: true });
    fs.mkdirSync(path.dirname(standaloneGwCli), { recursive: true });
    fs.mkdirSync(path.dirname(mysrcPaCli), { recursive: true });
    fs.mkdirSync(path.dirname(xbinPa), { recursive: true });
    fs.mkdirSync(path.dirname(decoyBinGwLink), { recursive: true });
    const sleeperCode = "setInterval(() => undefined, 10_000);\n";
    fs.writeFileSync(path.join(otherRepo, "package.json"), JSON.stringify({ name: "other-app" }), "utf8");
    fs.writeFileSync(otherPaCli, sleeperCode, "utf8");
    fs.writeFileSync(otherGwCli, sleeperCode, "utf8");
    fs.writeFileSync(otherGwPkgCli, sleeperCode, "utf8");
    fs.writeFileSync(path.join(avatarWorktree, "package.json"), JSON.stringify({ name: "personal-agent" }), "utf8");
    fs.writeFileSync(wtPaCli, sleeperCode, "utf8");
    fs.writeFileSync(wtGwCli, sleeperCode, "utf8");
    fs.writeFileSync(path.join(wtGwPkgDir, "package.json"), JSON.stringify({ name: "feishu-gateway" }), "utf8");
    fs.writeFileSync(wtGwPkgCli, sleeperCode, "utf8");
    fs.writeFileSync(path.join(standaloneGwRepo, "package.json"), JSON.stringify({ name: "feishu-gateway" }), "utf8");
    fs.writeFileSync(standaloneGwCli, sleeperCode, "utf8");
    fs.symlinkSync(otherPaCli, decoyBinGwLink);
    fs.writeFileSync(mysrcPaCli, sleeperCode, "utf8");
    fs.writeFileSync(xbinPa, sleeperCode, "utf8");
    fs.writeFileSync(xbinGw, sleeperCode, "utf8");
    fs.symlinkSync(otherPaCli, linkToOtherPa);
    fs.writeFileSync(decoyScript, sleeperCode, "utf8");
    fs.writeFileSync(preloadScript, "// empty preload\n", "utf8");

    const procs: ReturnType<typeof spawn>[] = [];
    const launch = (cmd: string, args: string[], cwd?: string) => {
      const p = spawn(cmd, args, { cwd, stdio: "ignore" });
      procs.push(p);
      return p;
    };

    const nodeFlags = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
    // 1. Absolute path in unrelated repo (different package.json name)
    const paAbsOther = launch(process.execPath, [...nodeFlags, otherPaCli, "run"]);
    const gwAbsOther = launch(process.execPath, [...nodeFlags, otherGwCli, "run"]);
    // 2. Relative path in unrelated repo (while caller process.cwd() is Avatar ROOT containing its own src/cli.ts)
    const paRelOther = launch(process.execPath, [...nodeFlags, "src/cli.ts", "run"], otherRepo);
    const gwRelOther = launch(process.execPath, [...nodeFlags, "src/gateway/cli.ts", "run"], otherRepo);
    // 3. Another Avatar worktree / release checkout (package.json name === "personal-agent")
    const paWorktreeAbs = launch(process.execPath, [...nodeFlags, wtPaCli, "run"]);
    const paWorktreeRel = launch(process.execPath, [...nodeFlags, "src/cli.ts", "run"], avatarWorktree);
    const gwWorktreeAbs = launch(process.execPath, [...nodeFlags, wtGwCli, "run"]);
    const gwWorktreePkgAbs = launch(process.execPath, [...nodeFlags, wtGwPkgCli, "run"]);
    const gwOtherPkgAbs = launch(process.execPath, [...nodeFlags, otherGwPkgCli, "run"]);
    const gwStandaloneAbs = launch(process.execPath, [...nodeFlags, standaloneGwCli, "run"]);
    const gwStandaloneRel = launch(process.execPath, [...nodeFlags, "src/cli.ts", "run"], standaloneGwRepo);
    const gwSpoofSymlink = launch(process.execPath, [...nodeFlags, decoyBinGwLink, "run"]);
    // 4. Symlink pointing to otherPaCli
    const paSymlink = launch(process.execPath, [...nodeFlags, linkToOtherPa, "run"]);
    // 5. Prefix-collision paths (must NOT match without leading `/` boundary even when cliFile is omitted)
    const paMysrc = launch(process.execPath, [...nodeFlags, mysrcPaCli, "run"]);
    const paXbin = launch(process.execPath, [xbinPa, "run"]);
    const gwXbin = launch(process.execPath, [xbinGw, "run"]);
    // 6. Spoofed trailing args after "run", `sh -c "..." <PA_CLI> run`, and pre-script `--import` option values
    const decoyTrailingPa = launch(process.execPath, [decoyScript, "run", PA_CLI]);
    const decoyTrailingGw = launch(process.execPath, [decoyScript, "run", GW_CLI]);
    const shTrailingPa = launch("/bin/sh", ["-c", "sleep 30", "run", PA_CLI]);
    const shArg0SpoofPa = launch("/bin/sh", ["-ec", "sleep 30", PA_CLI, "run"]);
    const decoyPreload = launch(process.execPath, ["--import", preloadScript, decoyScript, "run"]);

    try {
      assert.equal(
        await waitUntil(() => procs.every((p) => p.pid !== undefined && isPidAlive(p.pid)), 5_000),
        true,
      );

      // 1. Unrelated repo: without cliFile boundary suffix matches; WITH cliFile unrelated repo is rejected
      assert.equal(isExpectedPaProcess(paAbsOther.pid!), true);
      assert.equal(isExpectedPaProcess(paAbsOther.pid!, PA_CLI), false);
      assert.equal(isExpectedPaProcess(paAbsOther.pid!, otherPaCli), true);
      assert.equal(isExpectedPaProcess(paAbsOther.pid!, linkToOtherPa), true);

      assert.equal(isExpectedGatewayProcess(gwAbsOther.pid!), true);
      assert.equal(isExpectedGatewayProcess(gwAbsOther.pid!, GW_CLI), false);
      assert.equal(isExpectedGatewayProcess(gwAbsOther.pid!, otherGwCli), true);

      // 2. Relative path resolved via target /proc/<pid>/cwd (never caller process.cwd())
      assert.equal(isExpectedPaProcess(paRelOther.pid!, PA_CLI), false);
      assert.equal(isExpectedPaProcess(paRelOther.pid!, otherPaCli), true);
      assert.equal(isExpectedPaProcess(paRelOther.pid!, linkToOtherPa), true);

      assert.equal(isExpectedGatewayProcess(gwRelOther.pid!, GW_CLI), false);
      assert.equal(isExpectedGatewayProcess(gwRelOther.pid!, otherGwCli), true);

      // 3. Same-package worktree / release checkout is stoppable from main checkout
      assert.equal(isExpectedPaProcess(paWorktreeAbs.pid!, PA_CLI), true);
      assert.equal(isExpectedPaProcess(paWorktreeRel.pid!, PA_CLI), true);
      assert.equal(isExpectedGatewayProcess(gwWorktreeAbs.pid!, GW_CLI), true);
      assert.equal(isExpectedGatewayProcess(gwWorktreePkgAbs.pid!, GW_CLI), true);
      assert.equal(isExpectedGatewayProcess(gwOtherPkgAbs.pid!, GW_CLI), false);
      assert.equal(isExpectedGatewayProcess(gwStandaloneAbs.pid!, GW_CLI), true);
      assert.equal(isExpectedGatewayProcess(gwStandaloneAbs.pid!), true);
      assert.equal(isExpectedGatewayProcess(gwStandaloneRel.pid!, GW_CLI), true);
      assert.equal(isExpectedGatewayProcess(gwStandaloneRel.pid!), true);
      // 严防 `/src/cli.ts` 跨包误匹配与 symlink 伪装 `/bin/feishu-gateway`
      assert.equal(isExpectedGatewayProcess(paWorktreeAbs.pid!, GW_CLI), false);
      assert.equal(isExpectedGatewayProcess(paWorktreeAbs.pid!), false);
      assert.equal(isExpectedGatewayProcess(paWorktreeRel.pid!), false);
      assert.equal(isExpectedGatewayProcess(paAbsOther.pid!, GW_CLI), false);
      assert.equal(isExpectedGatewayProcess(paAbsOther.pid!), false);
      assert.equal(isExpectedGatewayProcess(gwSpoofSymlink.pid!), false);
      assert.equal(isExpectedGatewayProcess(gwSpoofSymlink.pid!, GW_CLI), false);
      assert.equal(isExpectedPaProcess(gwWorktreePkgAbs.pid!, PA_CLI), false);
      assert.equal(isExpectedPaProcess(gwStandaloneAbs.pid!, PA_CLI), false);

      // 4. Symlink invocation canonicalized cleanly
      assert.equal(isExpectedPaProcess(paSymlink.pid!, otherPaCli), true);
      assert.equal(isExpectedPaProcess(paSymlink.pid!, linkToOtherPa), true);
      assert.equal(isExpectedPaProcess(paSymlink.pid!, PA_CLI), false);

      // 5. Prefix-collision paths rejected even when cliFile is omitted
      assert.equal(isExpectedPaProcess(paMysrc.pid!), false);
      assert.equal(isExpectedPaProcess(paXbin.pid!), false);
      assert.equal(isExpectedGatewayProcess(gwXbin.pid!), false);

      // 6. Spoofed trailing args after "run", `sh -ec` arg0, or pre-script option values are rejected
      assert.equal(isExpectedPaProcess(decoyTrailingPa.pid!, PA_CLI), false);
      assert.equal(isExpectedPaProcess(decoyTrailingPa.pid!), false);
      assert.equal(isExpectedGatewayProcess(decoyTrailingGw.pid!, GW_CLI), false);
      assert.equal(isExpectedGatewayProcess(decoyTrailingGw.pid!), false);
      assert.equal(isExpectedPaProcess(shTrailingPa.pid!, PA_CLI), false);
      assert.equal(isExpectedPaProcess(shArg0SpoofPa.pid!, PA_CLI), false);
      assert.equal(isExpectedPaProcess(decoyPreload.pid!, preloadScript), false);
    } finally {
      for (const p of procs) {
        if (p.exitCode === null) p.kill("SIGKILL");
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
