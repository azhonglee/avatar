import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { loadConfig } from "../src/config.ts";
import { isPaLockHeld, readPaLockPid, startPaDaemon, stopPaDaemon } from "../src/daemon.ts";
import { isLockHeld, readLockPid, startGatewayDaemon, stopGatewayDaemon } from "../src/gateway/daemon.ts";
import { Store } from "../src/store.ts";
import { scrubPersonalWebEnv } from "../src/util.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GW_CLI = path.join(ROOT, "src", "gateway", "cli.ts");
const PA_CLI = path.join(ROOT, "src", "cli.ts");
const GW_FOREVER = path.join(ROOT, "deploy", "feishu-gateway-forever.sh");
const PA_FOREVER = path.join(ROOT, "deploy", "run-forever.sh");
const LARK_STUB = path.join(ROOT, "test", "stubs", "lark-cli");

function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  delete env.FEISHU_GW_DAEMON_READY_FILE;
  delete env.FEISHU_GW_RESTART_DELAY_MS;
  return { ...env, ...extra };
}

function cleanPaEnv(homeDir: string, cfgPath: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir, PA_CONFIG: cfgPath };
  delete env.PA_LOCK;
  delete env.PA_LOG;
  delete env.PA_DAEMON_READY_FILE;
  delete env.PA_RESTART_DELAY_MS;
  return { ...env, ...extra };
}

function writeMinimalPaConfig(cfgPath: string, dataDir: string): void {
  fs.writeFileSync(
    cfgPath,
    YAML.stringify({
      owner: { open_id: "ou_test_owner", timezone: "Asia/Shanghai" },
      data_dir: dataDir,
      bins: { lark: LARK_STUB, acpx: path.join(ROOT, "test", "stubs", "acpx") },
      harnesses: { stub: { type: "acpx", agent: "claude" } },
      roles: { brain: "stub", executor: "stub", reviewer: "stub" },
      events: {
        bot_messages: false,
        task_updates: false,
        doc_comments: false,
        minutes: false,
        card_actions: false,
      },
      kb: { enabled: false },
      server: { enabled: false },
      context: { enabled: false },
    }),
    "utf8",
  );
}

function seedInitializedPaStore(cfgPath: string, dataDir: string): void {
  const cfg = loadConfig(cfgPath);
  const store = new Store(dataDir);
  try {
    store.set("owner.open_id", "ou_test_owner");
    store.set("board.tasklist", "tl_test");
    for (const key of Object.keys(cfg.board.sections)) {
      store.set(`board.section.${key}`, `sec_${key}`);
    }
  } finally {
    store.db.close();
  }
}

function findChildWorkerPids(parentPid: number): number[] {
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
      if (ppid === parentPid) pids.push(pid);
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
  for (const cmd of ["sh", "bash", "mkdir", "dirname", "readlink", "chmod", "env", "date", "sleep"]) {
    const found = spawnSync("/bin/sh", ["-c", `command -v ${cmd}`], { encoding: "utf8" });
    const target = found.stdout.trim();
    if (found.status === 0 && target && fs.existsSync(target)) {
      fs.symlinkSync(target, path.join(binDir, cmd));
    }
  }
  return binDir;
}

describe("daemon run / run -v / stop & flock single-instance", () => {
  it("feishu-gateway: default run daemonizes with flock, deduplicates repeated/concurrent runs, auto-restarts on crash, isolates worker env, and stops cleanly", async () => {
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
    const env = cleanGatewayEnv(homeDir, { FEISHU_GW_RESTART_DELAY_MS: "150" });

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
      const pid1 = readLockPid(lockFile);
      assert.ok(pid1 && pid1 > 1);
      assert.equal(fs.statSync(logFile).mode & 0o777, 0o600);

      const health1 = await queryUnixHealth(sockPath, tokens.read_token);
      assert.equal(health1.status, 200);

      // Verify worker child does not inherit supervisor lock/log control env vars (H2)
      const workersBefore = findChildWorkerPids(pid1);
      assert.ok(workersBefore.length >= 1, "supervisor should have an active worker child");
      const workerEnv = readProcEnvironMap(workersBefore[0]);
      if (workerEnv) {
        assert.equal(workerEnv.FEISHU_GW_LOCK, undefined);
        assert.equal(workerEnv.FEISHU_GW_LOG, undefined);
        assert.equal(workerEnv.FEISHU_GW_RESTART_DELAY_MS, undefined);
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

      // 4. Killing the worker child triggers supervisor auto-restart and records warning log
      process.kill(workersBefore[0], "SIGKILL");

      const recovered = await waitUntil(async () => {
        const workersAfter = findChildWorkerPids(pid1);
        if (!workersAfter.length || workersAfter[0] === workersBefore[0]) return false;
        const h = await queryUnixHealth(sockPath, tokens.read_token);
        return h.status === 200;
      }, 8_000);
      assert.equal(recovered, true, "supervisor should restart crashed gateway worker");
      assert.match(fs.readFileSync(logFile, "utf8"), /feishu-gateway 退出/);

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
      await stopGatewayDaemon({ dataDir, env }).catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("feishu-gateway: `run -v` streams logs to terminal foreground and blocks conflicting background `run` fail-fast", async () => {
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
    try {
      const initRes = runNodeCli(GW_CLI, ["init", "--config", cfgPath], env);
      assert.equal(initRes.status, 0, initRes.stderr);

      fg = spawn(
        process.execPath,
        ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", GW_CLI, "run", "-v", "--config", cfgPath],
        { env, stdio: ["ignore", "pipe", "pipe"] },
      );
      let fgOut = "";
      fg.stdout?.on("data", (d: Buffer) => (fgOut += d.toString("utf8")));

      const started = await waitUntil(() => fgOut.includes("飞书个人 Web 网关已启动"), 8_000);
      assert.equal(started, true, `foreground output did not appear in terminal: ${fgOut}`);

      // Background `run` should fail fast with real socket conflict error and leave no lock behind
      const bgConflict = runNodeCli(GW_CLI, ["run", "--config", cfgPath], env);
      assert.notEqual(bgConflict.status, 0);
      assert.match(bgConflict.stderr, /已被另一个运行中的网关实例占用/);
      assert.equal(isLockHeld(path.join(dataDir, "daemon.lock")), false);

      // Graceful shutdown via SIGTERM
      const exitCode = await new Promise<number | null>((resolve) => {
        fg!.once("exit", (code) => resolve(code));
        fg!.kill("SIGTERM");
      });
      assert.equal(exitCode, 0);
      assert.match(fgOut, /正在停止飞书个人 Web 网关/);
      fg = undefined;
    } finally {
      if (fg && fg.exitCode === null) fg.kill("SIGKILL");
      await stopGatewayDaemon({ dataDir, env }).catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deploy/feishu-gateway-forever.sh uses flock single-instance lock interoperable with `feishu-gateway run` and `stop`", async () => {
    const dir = makeTmp("pa-gwf-");
    const homeDir = path.join(dir, "h");
    const dataDir = path.join(dir, "d");
    const sockPath = path.join(dir, "gw.sock");
    const cfgPath = path.join(dir, "gateway.yaml");
    const lockFile = path.join(dataDir, "daemon.lock");
    const logFile = path.join(dataDir, "logs", "gateway.log");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(
      cfgPath,
      YAML.stringify({ data_dir: dataDir, listen: { socket: sockPath, socket_mode: "0600" } }),
      "utf8",
    );
    const env = cleanGatewayEnv(homeDir, {
      FEISHU_GW_CONFIG: cfgPath,
      FEISHU_GW_LOCK: lockFile,
      FEISHU_GW_LOG: logFile,
    });

    let forever1: ReturnType<typeof spawn> | undefined;
    try {
      const initRes = runNodeCli(GW_CLI, ["init", "--config", cfgPath], env);
      assert.equal(initRes.status, 0, initRes.stderr);
      const tokens = JSON.parse(fs.readFileSync(path.join(dataDir, "tokens.json"), "utf8")) as {
        read_token: string;
      };

      forever1 = spawn(GW_FOREVER, [], { env, detached: true, stdio: "ignore" });
      const ready = await waitUntil(async () => {
        if (!isLockHeld(lockFile)) return false;
        const h = await queryUnixHealth(sockPath, tokens.read_token);
        return h.status === 200;
      }, 10_000);
      assert.equal(ready, true, "feishu-gateway-forever.sh should bring gateway up");

      const pid1 = readLockPid(lockFile);
      assert.ok(pid1 && pid1 > 1);

      // Repeated forever.sh exits immediately with code 0 without clobbering daemon.lock PID
      const forever2 = spawnSync(GW_FOREVER, [], { env, encoding: "utf8", timeout: 5_000 });
      assert.equal(forever2.status, 0, forever2.stderr);
      assert.equal(readLockPid(lockFile), pid1);

      // `feishu-gateway run` recognizes the flock held by forever.sh
      const cliRun = runNodeCli(GW_CLI, ["run", "--config", cfgPath], env);
      assert.equal(cliRun.status, 0, cliRun.stderr);
      assert.match(cliRun.stdout, /已在后台运行/);
      assert.equal(readLockPid(lockFile), pid1);

      // `feishu-gateway stop` stops forever.sh and its child cleanly
      const cliStop = runNodeCli(GW_CLI, ["stop", "--config", cfgPath], env);
      assert.equal(cliStop.status, 0, cliStop.stderr);
      assert.match(cliStop.stdout, /已停止/);
      assert.equal(isLockHeld(lockFile), false);
      forever1 = undefined;
    } finally {
      await stopGatewayDaemon({ dataDir, env }).catch(() => undefined);
      if (forever1?.pid) {
        try {
          process.kill(-forever1.pid, "SIGKILL");
        } catch {
          // already dead
        }
      }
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
    writeMinimalPaConfig(cfgPath, dataDir);

    const env = cleanPaEnv(homeDir, cfgPath, {
      PA_RESTART_DELAY_MS: "150",
    });

    let fg: ReturnType<typeof spawn> | undefined;
    try {
      // 1. Before init: `pa run` fails fast without spawning daemon
      const uninit = runNodeCli(PA_CLI, ["run"], env);
      assert.notEqual(uninit.status, 0);
      assert.match(uninit.stderr, /尚未初始化/);
      assert.equal(isPaLockHeld(path.join(dataDir, "daemon.lock")), false);

      seedInitializedPaStore(cfgPath, dataDir);

      // 2. `pa run -v` outputs logs directly to current terminal
      fg = spawn(
        process.execPath,
        ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", PA_CLI, "run", "-v"],
        { env, stdio: ["ignore", "pipe", "pipe"] },
      );
      let fgOut = "";
      fg.stdout?.on("data", (d: Buffer) => (fgOut += d.toString("utf8")));
      const fgStarted = await waitUntil(() => fgOut.includes("personal-agent 已启动"), 10_000);
      assert.equal(fgStarted, true, `pa run -v should log to stdout: ${fgOut}`);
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

      // Verify worker child does not inherit PA_LOCK / PA_LOG / PA_RESTART_DELAY_MS (H2)
      const workersBefore = findChildWorkerPids(pid1);
      assert.ok(workersBefore.length >= 1, "pa supervisor should have an active worker child");
      const workerEnv = readProcEnvironMap(workersBefore[0]);
      if (workerEnv) {
        assert.equal(workerEnv.PA_LOCK, undefined);
        assert.equal(workerEnv.PA_LOG, undefined);
        assert.equal(workerEnv.PA_RESTART_DELAY_MS, undefined);
      }

      // 4. Repeated `pa run` and `deploy/run-forever.sh` both deduplicate against the same lock
      const run2 = runNodeCli(PA_CLI, ["run"], env);
      assert.equal(run2.status, 0, run2.stderr);
      assert.match(run2.stdout, /已在后台运行/);
      assert.equal(readPaLockPid(lockFile), pid1);

      const foreverDup = spawnSync(PA_FOREVER, [], {
        env: { ...env, PA_LOCK: lockFile, PA_LOG: logFile },
        encoding: "utf8",
        timeout: 5_000,
      });
      assert.equal(foreverDup.status, 0, foreverDup.stderr);
      assert.equal(readPaLockPid(lockFile), pid1);

      // 5. Killing pa worker child triggers supervisor auto-restart
      process.kill(workersBefore[0], "SIGKILL");
      const restarted = await waitUntil(() => {
        const workersAfter = findChildWorkerPids(pid1);
        return workersAfter.length >= 1 && workersAfter[0] !== workersBefore[0];
      }, 8_000);
      assert.equal(restarted, true, "pa supervisor should restart crashed worker");
      assert.match(fs.readFileSync(logFile, "utf8"), /pa 退出/);

      // 6. `pa stop --help` prints help and does NOT stop running daemon (L2)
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
      await stopPaDaemon({ dataDir, env }).catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deploy/run-forever.sh uses flock single-instance lock interoperable with `pa run` and `pa stop`", async () => {
    const dir = makeTmp("pa-rf-");
    const homeDir = path.join(dir, "h");
    const dataDir = path.join(dir, "d");
    const cfgPath = path.join(dir, "config.yaml");
    const lockFile = path.join(dataDir, "daemon.lock");
    const logFile = path.join(dataDir, "logs", "daemon.log");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    writeMinimalPaConfig(cfgPath, dataDir);
    seedInitializedPaStore(cfgPath, dataDir);

    const env = cleanPaEnv(homeDir, cfgPath, {
      PA_LOCK: lockFile,
      PA_LOG: logFile,
    });

    let forever1: ReturnType<typeof spawn> | undefined;
    try {
      forever1 = spawn(PA_FOREVER, [], { env, detached: true, stdio: "ignore" });
      const started = await waitUntil(
        () => isPaLockHeld(lockFile) && fs.existsSync(logFile) && fs.readFileSync(logFile, "utf8").includes("personal-agent 已启动"),
        10_000,
      );
      assert.equal(started, true, "run-forever.sh should start pa");
      const pid1 = readPaLockPid(lockFile);
      assert.ok(pid1 && pid1 > 1);

      const forever2 = spawnSync(PA_FOREVER, [], { env, encoding: "utf8", timeout: 5_000 });
      assert.equal(forever2.status, 0, forever2.stderr);
      assert.equal(readPaLockPid(lockFile), pid1);

      const cliRun = runNodeCli(PA_CLI, ["run"], env);
      assert.equal(cliRun.status, 0, cliRun.stderr);
      assert.match(cliRun.stdout, /已在后台运行/);
      assert.equal(readPaLockPid(lockFile), pid1);

      const cliStop = runNodeCli(PA_CLI, ["stop"], env);
      assert.equal(cliStop.status, 0, cliStop.stderr);
      assert.match(cliStop.stdout, /已停止/);
      assert.equal(isPaLockHeld(lockFile), false);
      forever1 = undefined;
    } finally {
      await stopPaDaemon({ dataDir, env }).catch(() => undefined);
      if (forever1?.pid) {
        try {
          process.kill(-forever1.pid, "SIGKILL");
        } catch {
          // already dead
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("regression H1: missing `flock` fails closed with explicit error instead of faking already_running", async () => {
    const dir = makeTmp("pa-noflock-");
    const noFlockPath = makePathWithoutFlock(dir);
    const dataDir = path.join(dir, "d");
    const lockFile = path.join(dataDir, "daemon.lock");
    const logFile = path.join(dataDir, "logs", "daemon.log");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(lockFile, "12345\n", "utf8");

    const envNoFlock: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: dir,
      PATH: noFlockPath,
      FEISHU_GW_LOCK: lockFile,
      FEISHU_GW_LOG: logFile,
      PA_LOCK: lockFile,
      PA_LOG: logFile,
    };

    try {
      assert.throws(() => isLockHeld(lockFile, envNoFlock), /flock/);
      assert.throws(() => isPaLockHeld(lockFile, envNoFlock), /flock/);

      // Remove pre-existing lockFile so start*Daemon enters the spawn path without flock
      fs.rmSync(lockFile, { force: true });
      await assert.rejects(
        () => startGatewayDaemon({ dataDir, cliFile: GW_CLI, forwardArgs: [], env: envNoFlock }),
        /flock/,
      );
      await assert.rejects(
        () => startPaDaemon({ dataDir, cliFile: PA_CLI, env: envNoFlock }),
        /flock/,
      );

      const gwForever = spawnSync(GW_FOREVER, [], { env: envNoFlock, encoding: "utf8", timeout: 5_000 });
      assert.equal(gwForever.status, 127);
      assert.match(gwForever.stderr, /flock/);

      const paForever = spawnSync(PA_FOREVER, [], { env: envNoFlock, encoding: "utf8", timeout: 5_000 });
      assert.equal(paForever.status, 127);
      assert.match(paForever.stderr, /flock/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("regression H2: scrubPersonalWebEnv strips daemon lock/log/ready env vars", () => {
    const scrubbed = scrubPersonalWebEnv({
      PATH: "/usr/bin",
      PA_LOCK: "/prod/daemon.lock",
      PA_LOG: "/prod/daemon.log",
      PA_DAEMON_READY_FILE: "/prod/.ready",
      PA_RESTART_DELAY_MS: "100",
      FEISHU_GW_LOCK: "/prod/gw.lock",
      FEISHU_GW_LOG: "/prod/gw.log",
      FEISHU_GW_DAEMON_READY_FILE: "/prod/.gw-ready",
      FEISHU_GW_RESTART_DELAY_MS: "100",
    });
    assert.equal(scrubbed.PATH, "/usr/bin");
    assert.equal(scrubbed.PA_LOCK, undefined);
    assert.equal(scrubbed.PA_LOG, undefined);
    assert.equal(scrubbed.PA_DAEMON_READY_FILE, undefined);
    assert.equal(scrubbed.PA_RESTART_DELAY_MS, undefined);
    assert.equal(scrubbed.FEISHU_GW_LOCK, undefined);
    assert.equal(scrubbed.FEISHU_GW_LOG, undefined);
    assert.equal(scrubbed.FEISHU_GW_DAEMON_READY_FILE, undefined);
    assert.equal(scrubbed.FEISHU_GW_RESTART_DELAY_MS, undefined);
  });

  it("regression M1: custom external lock/log parent directories keep their existing permissions (e.g. 0750)", async () => {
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

      // External directory mode must remain 0750, NOT tightened to 0700
      assert.equal(fs.statSync(extRunDir).mode & 0o777, 0o750);
      // Internal dataDir remains 0700
      assert.equal(fs.statSync(dataDir).mode & 0o777, 0o700);
    } finally {
      await stopGatewayDaemon({ dataDir, env }).catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("safety & regression M2: `stop` ignores unlocked stale PIDs and refuses to kill an unrelated process holding lock", async () => {
    const dir = makeTmp("pa-stale-");
    const gwDir = path.join(dir, "gw");
    const paDir = path.join(dir, "pa");
    fs.mkdirSync(gwDir, { recursive: true });
    fs.mkdirSync(paDir, { recursive: true });
    // 1. Unlocked stale PID file must NEVER be signaled
    fs.writeFileSync(path.join(gwDir, "daemon.lock"), `${process.pid}\n`, "utf8");
    fs.writeFileSync(path.join(paDir, "daemon.lock"), `${process.pid}\n`, "utf8");

    const foreignLock = path.join(gwDir, "foreign.lock");
    const sleeper = spawn(
      "/bin/sh",
      ["-c", 'exec 9>>"$1"; flock -n 9; printf "%s\\n" "$$" >"$1"; exec sleep 30', "_", foreignLock],
      { stdio: "ignore" },
    );

    try {
      const gwRes = await stopGatewayDaemon({ dataDir: gwDir, env: { ...process.env, FEISHU_GW_LOCK: "" } });
      assert.equal(gwRes.status, "not_running");
      const paRes = await stopPaDaemon({ dataDir: paDir, env: { ...process.env, PA_LOCK: "" } });
      assert.equal(paRes.status, "not_running");

      // 2. Unrelated process holding lock must NOT be killed by stop
      const locked = await waitUntil(() => isLockHeld(foreignLock) && !!readLockPid(foreignLock), 5_000);
      assert.equal(locked, true);

      await assert.rejects(
        () => stopGatewayDaemon({ dataDir: gwDir, env: { ...process.env, FEISHU_GW_LOCK: foreignLock } }),
        /拒绝终止 PID/,
      );
      await assert.rejects(
        () => stopPaDaemon({ dataDir: paDir, env: { ...process.env, PA_LOCK: foreignLock } }),
        /拒绝终止 PID/,
      );
      assert.equal(sleeper.exitCode, null, "unrelated lock-holding process must remain untouched");
    } finally {
      if (sleeper.exitCode === null) sleeper.kill("SIGKILL");
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
