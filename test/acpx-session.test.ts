/**
 * 实验开关 delivery.dispatch.worker_session：派单执行者使用 acpx 具名持久会话。
 * 用 test/stubs/acpx 的会话模式（STUB_ACPX_SESSIONS）模拟 sessions ensure/close、cancel -s 与脱离的 queue owner。
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.ts";
import { collectOwnedRunningSessions } from "../src/daemon.ts";
import { acpxSessionRef, parseAcpxSessionRef, runHarness, supportsAcpxSession } from "../src/harness.ts";
import { idleWorkerSessionReusable, type WorkerSession as DispatchWorkerSession } from "../src/delivery/dispatch.ts";
import { Ledger } from "../src/ledger.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STUBS = path.join(ROOT, "test", "stubs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-acpx-session-"));
const env = {
  ...process.env,
  PA_CONFIG: path.join(tmp, "config.yaml"),
  STUB_STATE: path.join(tmp, "stub-state.json"),
  STUB_LOG: path.join(tmp, "lark-calls.ndjson"),
  STUB_ACPX_LOG: path.join(tmp, "acpx-calls.ndjson"),
  STUB_ACPX_SESSIONS: path.join(tmp, "acpx-sessions"),
  STUB_EVENTS_DIR: path.join(tmp, "events"),
};
const pa = (...args: string[]) => execFileSync(path.join(ROOT, "bin", "pa"), args, { env, encoding: "utf8", cwd: tmp });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const createDispatch = (summary: string): string => {
  const out = pa("command", "dispatch.create", JSON.stringify({ summary, repo: "demo" }));
  const m = out.match(/（(dispatch:[^）]+)）/);
  assert.ok(m, `未从输出中解析到派单 id：${out}`);
  return m[1];
};
interface WorkerSession {
  harness: string;
  name: string;
  turns: number;
  inflight: boolean;
}
const readWork = (id: string) => {
  const d = new DatabaseSync(path.join(tmp, "data", "state.db"), { readOnly: true });
  try {
    const row = d.prepare("SELECT state, reason, terminal, error, payload FROM work WHERE id = ?").get(id) as
      | { state: string; reason: string; terminal: number; error: string; payload: string }
      | undefined;
    assert.ok(row, `找不到工作项：${id}`);
    return { ...row, payload: JSON.parse(row.payload) as { cwd: string; history: unknown[]; worker_session?: WorkerSession } };
  } finally {
    d.close();
  }
};
const steps = (id: string) => {
  const d = new DatabaseSync(path.join(tmp, "data", "state.db"), { readOnly: true });
  try {
    return (d.prepare("SELECT name, status FROM steps WHERE work_id = ? ORDER BY id").all(id) as Array<{ name: string; status: string }>).map(
      (s) => `${s.name}:${s.status}`,
    );
  } finally {
    d.close();
  }
};
interface AcpxCall {
  op: "exec" | "prompt" | "ensure" | "close" | "cancel";
  agent: string;
  cwd: string;
  perm?: string;
  guard: string;
  session?: string;
  turn?: number;
  killed?: boolean;
  owner_pid?: number;
  head: string;
}
const acpxCalls = (cwd: string): AcpxCall[] =>
  fs
    .readFileSync(env.STUB_ACPX_LOG, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as AcpxCall)
    .filter((c) => c.cwd === cwd);

before(() => {
  const repo = path.join(tmp, "demo-repo");
  fs.mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(repo, "README.md"), "demo\n");
  execFileSync("git", ["-C", repo, "add", "-A"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@x", "commit", "-qm", "init"]);
  fs.mkdirSync(env.STUB_EVENTS_DIR);
  fs.mkdirSync(env.STUB_ACPX_SESSIONS);
  fs.writeFileSync(
    env.PA_CONFIG,
    `
config_version: 2
data_dir: ${path.join(tmp, "data")}
bins: { lark: ${path.join(STUBS, "lark-cli")}, acpx: ${path.join(STUBS, "acpx")} }
harnesses:
  claude: { agent: claude }
  codex: { agent: codex }
  codex-cli: { type: codex-exec, cmd: codex, sandbox: danger-full-access }
roles: { brain: claude, reviewer: codex }
delivery:
  enabled: true
  dispatch: { default_harness: claude, worker_session: true, max_attempts: 3, repos: { demo: ${repo} } }
events: { bot_messages: false, doc_comments: false, minutes: false }
engine: { tick_ms: 100, retry_base_ms: 300, lease_sec: 3 }
server: { port: 0 }
context: { enabled: false }
`,
  );
  pa("init"); // 常驻进程要求已记录主人 open_id
});
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

test("会话续接：首轮被打回后返工轮续接同一会话、只发审查意见；审查者始终无状态 exec；终态关闭会话", () => {
  const id = createDispatch("[codex] 首轮打回 的任务");
  pa("dispatch");

  const w = readWork(id);
  assert.equal(w.state, "accepted");
  assert.equal(w.payload.history.length, 2, "执行 → 打回 → 返工 → 通过");
  const ws = w.payload.worker_session;
  assert.ok(ws, "payload 记录了执行者会话");
  assert.deepEqual({ harness: ws.harness, turns: ws.turns, inflight: ws.inflight }, { harness: "codex", turns: 2, inflight: false });
  assert.match(ws.name, /^pa-[A-Za-z0-9_-]+-[0-9a-f]{6}$/);

  const calls = acpxCalls(w.payload.cwd);
  const workers = calls.filter((c) => c.op === "prompt");
  assert.equal(workers.length, 2);
  assert.ok(workers.every((c) => c.agent === "codex" && c.session === ws.name && c.perm === "--approve-all" && c.guard === "agent"));
  assert.deepEqual(
    workers.map((c) => c.turn),
    [1, 2],
    "第二轮在同一会话里续接",
  );
  assert.match(workers[0].head, /接到了主人看板上的一项任务/, "首轮发完整任务提示词");
  assert.match(workers[1].head, /继续处理本会话里的同一项任务/, "返工轮只发续接提示词");
  assert.ok(!calls.some((c) => c.op === "exec" && c.head.includes("你是一名执行者")), "执行者不再走一次性 exec");

  const ensures = calls.filter((c) => c.op === "ensure");
  assert.ok(ensures.length >= 1 && ensures.every((c) => c.session === ws.name && c.perm === "--approve-all" && c.guard === "agent"), "ensure 与提示词同权限、同守卫环境");

  const reviews = calls.filter((c) => c.head.includes("你是代码与交付审查者"));
  assert.equal(reviews.length, 2);
  assert.ok(reviews.every((c) => c.op === "exec" && !c.session), "审查者保持无状态，避免沿用执行者视角");

  const closes = calls.filter((c) => c.op === "close");
  assert.deepEqual(
    closes.map((c) => c.session),
    [ws.name],
    "终态关闭且只关闭一次执行者会话",
  );
  assert.ok(calls.findIndex((c) => c.op === "close") > calls.findLastIndex((c) => c.op === "prompt"), "关闭发生在最后一轮之后");

  // 续接提示词带上审查意见与任务原文（万一 acpx 未能续接原会话，执行者仍有据可依）
  const runsDir = path.join(tmp, "data", "runs");
  const round2 = fs
    .readdirSync(runsDir)
    .flatMap((d) => fs.readdirSync(path.join(runsDir, d)).filter((f) => f.startsWith("worker-2-")).map((f) => path.join(runsDir, d, f)))
    .map((f) => fs.readFileSync(f, "utf8"))
    .find((t) => t.includes(ws.name));
  assert.ok(round2, "找到第二轮执行日志");
  assert.match(round2, /缺少结尾说明/, "包含上一轮的审查意见");
  assert.match(round2, /首轮打回 的任务/, "包含任务原文");
});

test("崩溃接管：kill -9 后脱离的 owner 仍在跑；重入时先 cancel+close 旧会话结束 owner，再回检查点换新会话重跑", async () => {
  const hangFile = path.join(tmp, "hang");
  fs.writeFileSync(hangFile, "armed");
  const id = createDispatch("[codex] 崩溃恢复");
  const env2 = { ...env, STUB_HANG_FILE: hangFile };
  const daemon = spawn(path.join(ROOT, "bin", "pa"), ["run", "-v"], { env: env2, cwd: tmp, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  daemon.stdout.on("data", (d) => (output += d));
  daemon.stderr.on("data", (d) => (output += d));
  let ownerPid = 0;
  try {
    const deadline = Date.now() + 30_000;
    while (fs.readFileSync(hangFile, "utf8") === "armed" && Date.now() < deadline) await sleep(100);
    ownerPid = Number(fs.readFileSync(hangFile, "utf8"));
    assert.ok(ownerPid > 0, `worker 没有启动。输出：\n${output}`);
    const before = readWork(id);
    const oldSession = before.payload.worker_session;
    assert.ok(oldSession?.inflight, "发提示词前已落库会话名与 inflight 标记");
    const wt = before.payload.cwd;
    assert.ok(fs.existsSync(path.join(wt, "partial.txt")), "owner 写下了半成品");

    daemon.kill("SIGKILL");
    await new Promise((r) => daemon.on("close", r));
    await sleep(300);
    assert.ok(alive(ownerPid), "kill -9 之后脱离的 owner 仍在运行（进程组清理覆盖不到它）");

    const out = execFileSync(path.join(ROOT, "bin", "pa"), ["dispatch"], { env: env2, encoding: "utf8", cwd: tmp });
    for (let i = 0; i < 50 && alive(ownerPid); i++) await sleep(100);
    assert.ok(!alive(ownerPid), "重入时经 cancel/close 结束了旧会话的 owner");

    const w = readWork(id);
    assert.equal(w.state, "accepted", out);
    assert.ok(!fs.existsSync(path.join(wt, "partial.txt")), "回到本轮检查点，半成品被丢弃");
    const newSession = w.payload.worker_session;
    assert.ok(newSession && newSession.name !== oldSession.name, "换了新会话");
    assert.equal(newSession.turns, 1);

    const calls = acpxCalls(wt);
    const cancelOld = calls.find((c) => c.op === "cancel" && c.session === oldSession.name);
    assert.ok(cancelOld?.killed, "旧会话的协作式取消结束了在跑的 owner");
    const iCloseOld = calls.findIndex((c) => c.op === "close" && c.session === oldSession.name);
    const iNewPrompt = calls.findIndex((c) => c.op === "prompt" && c.session === newSession.name);
    assert.ok(iCloseOld >= 0 && iCloseOld < iNewPrompt, "先退役旧会话，再在新会话里重跑");
    assert.ok(calls.some((c) => c.op === "close" && c.session === newSession.name), "终态关闭新会话");
    assert.deepEqual(steps(id), ["worker#1:interrupted", "worker#1:ok", "review#1:ok"]);
  } finally {
    if (daemon.exitCode === null) daemon.kill("SIGKILL");
    if (ownerPid > 0 && alive(ownerPid)) {
      try {
        process.kill(-ownerPid, "SIGKILL");
      } catch {
        // 已退出
      }
    }
  }
});

test("取消：执行中 dispatch.cancel → 中止提交方后协作式取消 owner，收尾 cancelled 并关闭会话", async () => {
  const hangFile = path.join(tmp, "hang-cancel");
  fs.writeFileSync(hangFile, "armed");
  const id = createDispatch("[codex] 取消测试");
  const env2 = { ...env, STUB_HANG_FILE: hangFile };
  const daemon = spawn(path.join(ROOT, "bin", "pa"), ["run", "-v"], { env: env2, cwd: tmp, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  daemon.stdout.on("data", (d) => (output += d));
  daemon.stderr.on("data", (d) => (output += d));
  let ownerPid = 0;
  try {
    const deadline = Date.now() + 30_000;
    while (fs.readFileSync(hangFile, "utf8") === "armed" && Date.now() < deadline) await sleep(100);
    ownerPid = Number(fs.readFileSync(hangFile, "utf8"));
    assert.ok(ownerPid > 0, `worker 没有启动。输出：\n${output}`);
    const session = readWork(id).payload.worker_session?.name;
    assert.ok(session);

    pa("command", "dispatch.cancel", JSON.stringify({ id }));
    const done = () => readWork(id).state === "cancelled" && !alive(ownerPid);
    for (let i = 0; i < 200 && !done(); i++) await sleep(100);
    const code = await new Promise((resolve) => {
      daemon.on("close", resolve);
      daemon.kill("SIGTERM");
    });
    assert.equal(readWork(id).state, "cancelled", `没有收尾为已取消。输出：\n${output}`);
    assert.ok(!alive(ownerPid), "owner 已被协作式取消结束");
    const calls = acpxCalls(readWork(id).payload.cwd);
    assert.ok(calls.some((c) => c.op === "cancel" && c.session === session && c.killed), "中止时经 acpx cancel 结束了在跑的提示词");
    assert.ok(calls.some((c) => c.op === "close" && c.session === session), "终态关闭会话");
    assert.equal(code, 0, output);
  } finally {
    if (daemon.exitCode === null) daemon.kill("SIGKILL");
    if (ownerPid > 0 && alive(ownerPid)) {
      try {
        process.kill(-ownerPid, "SIGKILL");
      } catch {
        // 已退出
      }
    }
  }
});

test("fail-closed：旧 owner 卡死、cancel 与 close 都失败时不回检查点也不另起执行者；恢复后才退役并重跑", async () => {
  const hangFile = path.join(tmp, "hang-stuck");
  fs.writeFileSync(hangFile, "armed");
  const id = createDispatch("[codex] 卡死的旧执行者");
  const env2 = { ...env, STUB_HANG_FILE: hangFile };
  const daemon = spawn(path.join(ROOT, "bin", "pa"), ["run", "-v"], { env: env2, cwd: tmp, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  daemon.stdout.on("data", (d) => (output += d));
  daemon.stderr.on("data", (d) => (output += d));
  let ownerPid = 0;
  try {
    const deadline = Date.now() + 30_000;
    while (fs.readFileSync(hangFile, "utf8") === "armed" && Date.now() < deadline) await sleep(100);
    ownerPid = Number(fs.readFileSync(hangFile, "utf8"));
    assert.ok(ownerPid > 0, `worker 没有启动。输出：\n${output}`);
    const wt = readWork(id).payload.cwd;
    const oldSession = readWork(id).payload.worker_session!.name;
    daemon.kill("SIGKILL");
    await new Promise((r) => daemon.on("close", r));

    // 接管时 owner 不响应：cancel / close 都失败 → 必须原地保守，不 reset、不起新会话
    execFileSync(path.join(ROOT, "bin", "pa"), ["dispatch"], { env: { ...env2, STUB_ACPX_MGMT_FAIL: "1" }, encoding: "utf8", cwd: tmp });
    const stuck = readWork(id);
    assert.equal(stuck.terminal, 0);
    assert.equal(stuck.state, "executing");
    assert.match(stuck.error, /无法确认上次的执行者会话/);
    assert.ok(alive(ownerPid), "旧 owner 仍在跑");
    assert.ok(fs.existsSync(path.join(wt, "partial.txt")), "没有在旧执行者可能仍在写的工作区上 reset/clean");
    assert.equal(stuck.payload.worker_session?.name, oldSession, "仍记着旧会话以便下次重试退役");
    assert.equal(
      acpxCalls(wt).filter((c) => c.op === "prompt").length,
      1,
      "没有另起执行者",
    );

    // owner 恢复响应后的下一次重试：退役成功 → 回检查点 → 新会话重跑并通过
    await sleep(1500);
    execFileSync(path.join(ROOT, "bin", "pa"), ["dispatch"], { env: env2, encoding: "utf8", cwd: tmp });
    for (let i = 0; i < 50 && alive(ownerPid); i++) await sleep(100);
    const w = readWork(id);
    assert.equal(w.state, "accepted");
    assert.ok(!alive(ownerPid));
    assert.ok(!fs.existsSync(path.join(wt, "partial.txt")));
    assert.notEqual(w.payload.worker_session?.name, oldSession);
  } finally {
    if (daemon.exitCode === null) daemon.kill("SIGKILL");
    if (ownerPid > 0 && alive(ownerPid)) {
      try {
        process.kill(-ownerPid, "SIGKILL");
      } catch {
        // 已退出
      }
    }
  }
});

test("取消 + 旧会话无法退役：直接落 errored/session_unretired，不因“已取消”退回尝试而无限重领", async () => {
  const hangFile = path.join(tmp, "hang-cancel-stuck");
  fs.writeFileSync(hangFile, "armed");
  const id = createDispatch("[codex] 取消但旧执行者卡死");
  const env2 = { ...env, STUB_HANG_FILE: hangFile };
  const daemon = spawn(path.join(ROOT, "bin", "pa"), ["run", "-v"], { env: env2, cwd: tmp, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  daemon.stdout.on("data", (d) => (output += d));
  daemon.stderr.on("data", (d) => (output += d));
  let ownerPid = 0;
  try {
    const deadline = Date.now() + 30_000;
    while (fs.readFileSync(hangFile, "utf8") === "armed" && Date.now() < deadline) await sleep(100);
    ownerPid = Number(fs.readFileSync(hangFile, "utf8"));
    assert.ok(ownerPid > 0, `worker 没有启动。输出：\n${output}`);
    const wt = readWork(id).payload.cwd;
    daemon.kill("SIGKILL");
    await new Promise((r) => daemon.on("close", r));

    pa("command", "dispatch.cancel", JSON.stringify({ id }));
    // cancel/close 都卡 1.2 秒后失败：超过心跳间隔（lease 3s / 4），引擎会在退役期间因“已取消”中止本次执行
    execFileSync(path.join(ROOT, "bin", "pa"), ["dispatch"], {
      env: { ...env2, STUB_ACPX_MGMT_FAIL: "1", STUB_ACPX_MGMT_DELAY_MS: "1200" },
      encoding: "utf8",
      cwd: tmp,
      timeout: 40_000,
    });
    const w = readWork(id);
    assert.equal(w.state, "errored");
    assert.equal(w.reason, "session_unretired");
    assert.equal(w.terminal, 1);
    assert.ok(fs.existsSync(path.join(wt, "partial.txt")), "无法确认旧执行者已停止时不碰工作区");
    assert.ok(acpxCalls(wt).filter((c) => c.op === "cancel").length <= 3, "没有反复重领、反复退役");
  } finally {
    if (daemon.exitCode === null) daemon.kill("SIGKILL");
    if (ownerPid > 0 && alive(ownerPid)) {
      try {
        process.kill(-ownerPid, "SIGKILL");
      } catch {
        // 已退出
      }
    }
  }
});

test("ensure 失败（会话从未建成）后重试：cancel/close 返回会话不存在（退出码 4）按已停止处理，正常续跑", async () => {
  const flagFile = path.join(tmp, "ensure-fail-once");
  fs.writeFileSync(flagFile, "1");
  const id = createDispatch("[codex] 冷启动超时一次");
  execFileSync(path.join(ROOT, "bin", "pa"), ["dispatch"], { env: { ...env, STUB_ACPX_ENSURE_FAIL_ONCE: flagFile }, encoding: "utf8", cwd: tmp });
  const first = readWork(id);
  assert.equal(first.terminal, 0, "ensure 失败按普通执行失败退避重试");
  assert.equal(first.payload.worker_session?.inflight, true);
  const failedSession = first.payload.worker_session!.name;

  await sleep(1000);
  execFileSync(path.join(ROOT, "bin", "pa"), ["dispatch"], { env, encoding: "utf8", cwd: tmp });
  const w = readWork(id);
  assert.equal(w.state, "accepted", "会话不存在 ≠ 无法确认已停止，不应 fail-closed 卡死");
  const calls = acpxCalls(w.payload.cwd);
  assert.ok(calls.some((c) => c.op === "cancel" && c.session === failedSession && (c as { missing?: boolean }).missing));
  assert.notEqual(w.payload.worker_session?.name, failedSession);
});

test("续接判定：开关关闭、工作目录或 acpx 身份参数（agent / extraArgs）变化时不续接旧会话", () => {
  const ws: DispatchWorkerSession = { harness: "codex", name: "pa-x-1", cwd: "/w/a", agent_args: ["codex"], turns: 1, inflight: false };
  assert.equal(idleWorkerSessionReusable(ws, { useSession: true, cwd: "/w/a", agentArgs: ["codex"] }), true);
  assert.equal(idleWorkerSessionReusable(ws, { useSession: false, cwd: "/w/a", agentArgs: ["codex"] }), false);
  assert.equal(idleWorkerSessionReusable(ws, { useSession: true, cwd: "/w/b", agentArgs: ["codex"] }), false);
  assert.equal(idleWorkerSessionReusable(ws, { useSession: true, cwd: "/w/a", agentArgs: ["--agent", "codex-acp"] }), false);
  assert.equal(idleWorkerSessionReusable(ws, { useSession: true, cwd: "/w/a", agentArgs: ["--model-x", "codex"] }), false);
});

test("提交方非零退出（如 acpx 自身超时）但 owner 仍在跑：runHarness 显式取消 owner 后才返回", async () => {
  const cfg = loadConfig(env.PA_CONFIG);
  const cwd = path.join(tmp, "direct");
  fs.mkdirSync(cwd, { recursive: true });
  const hangFile = path.join(tmp, "hang-direct");
  fs.writeFileSync(hangFile, "armed");
  const saved = { ...process.env };
  Object.assign(process.env, {
    STUB_ACPX_LOG: env.STUB_ACPX_LOG,
    STUB_ACPX_SESSIONS: env.STUB_ACPX_SESSIONS,
    STUB_HANG_FILE: hangFile,
    STUB_ACPX_PROMPT_EXIT: "3",
  });
  let ownerPid = 0;
  try {
    const r = await runHarness(cfg, {
      harness: "codex",
      session: "pa-direct-1",
      prompt: "你是一名执行者，测试非零退出",
      cwd,
      tools: "write",
      lark: "agent",
      timeoutSec: 60,
      logFile: path.join(tmp, "direct.log"),
    });
    assert.equal(r.ok, false);
    assert.equal(r.exitCode, 3);
    const cancel = acpxCalls(cwd).find((c) => c.op === "cancel" && c.session === "pa-direct-1");
    assert.ok(cancel?.killed && cancel.owner_pid, "非零退出后协作式取消了仍在跑的 owner");
    ownerPid = cancel.owner_pid!;
    assert.ok(!alive(ownerPid));
    assert.match(fs.readFileSync(path.join(tmp, "direct.log"), "utf8"), /session cancel=ok/);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    if (ownerPid > 0 && alive(ownerPid)) process.kill(-ownerPid, "SIGKILL");
  }
});

test("强制停机：只收集被停 daemon 名下仍在运行且登记了会话的步骤；会话身份解析拒绝可疑值", () => {
  const dir = path.join(tmp, "collect");
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, "state.db"));
  const mine = new Ledger(db, `${os.hostname()}:${process.pid}:abc123`);
  const other = new Ledger(db, `${os.hostname()}:999999:zzz`);
  const cfg = loadConfig(env.PA_CONFIG);
  const ref = acpxSessionRef(cfg, "codex", dir, "pa-collect-1");
  const running = mine.startStep({ work_id: "w1", name: "worker#1" });
  mine.setStepSession(running, JSON.stringify(ref));
  const ended = mine.startStep({ work_id: "w2", name: "worker#1" });
  mine.setStepSession(ended, JSON.stringify({ ...ref, name: "pa-ended" }));
  mine.endStep(ended, "ok", "");
  const foreign = other.startStep({ work_id: "w3", name: "worker#1" });
  other.setStepSession(foreign, JSON.stringify({ ...ref, name: "pa-foreign" }));
  mine.startStep({ work_id: "w4", name: "review#1" }); // 无会话
  db.close();

  const got = collectOwnedRunningSessions(dir, new Set([process.pid]));
  assert.deepEqual(got.map((j) => parseAcpxSessionRef(JSON.parse(j))?.name), ["pa-collect-1"]);
  assert.deepEqual(ref.agent_args, ["codex"], "身份参数记录了建会话时的 agent 选择器");

  assert.ok(parseAcpxSessionRef(ref));
  assert.equal(parseAcpxSessionRef({ ...ref, name: "--approve-all" }), undefined);
  assert.equal(parseAcpxSessionRef({ ...ref, cwd: "relative/dir" }), undefined);
  assert.equal(parseAcpxSessionRef({ ...ref, agent_args: [] }), undefined);
  assert.equal(parseAcpxSessionRef({ ...ref, agent_args: ["codex", 1] }), undefined);
  assert.equal(parseAcpxSessionRef(null), undefined);
});

test("会话参数守卫：仅 acpx 支持；非法会话名、零工具隔离与非 acpx harness 一律拒绝", async () => {
  const cfg = loadConfig(env.PA_CONFIG);
  assert.equal(supportsAcpxSession(cfg, "codex"), true);
  assert.equal(supportsAcpxSession(cfg, "codex-cli"), false, "codex-exec 回退为无状态调用");
  assert.equal(supportsAcpxSession(cfg, "nope"), false);
  const base = { prompt: "hi", cwd: tmp, tools: "none" as const, lark: "none" as const, timeoutSec: 60, logFile: path.join(tmp, "x.log") };
  await assert.rejects(runHarness(cfg, { ...base, harness: "codex", session: "bad name; rm -rf" }), /非法的 acpx 会话名/);
  await assert.rejects(runHarness(cfg, { ...base, harness: "codex", session: "pa-ok", strictNoTools: true }), /禁止复用 acpx 持久会话/);
  await assert.rejects(runHarness(cfg, { ...base, harness: "codex-cli", session: "pa-ok" }), /不支持 acpx 持久会话/);
  await assert.rejects(runHarness(cfg, { ...base, harness: "codex", session: "pa-ok", tools: "read" }), /仅用于执行者/, "会话权限在 owner 启动时固定，不能按次收窄");
});
