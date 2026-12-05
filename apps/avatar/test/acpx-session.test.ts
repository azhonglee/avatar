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
import { createAvatarDispatcher } from "../src/delivery/index.ts";
import { availableActions } from "../../../packages/workflow/src/commands.ts";
import {
  dispatchShortId,
  Dispatcher,
  idleWorkerSessionReusable,
  workerSessionReleased,
  type DispatchPayload,
  type WorkerSession as DispatchWorkerSession,
} from "../../../packages/workflow/src/dispatch.ts";
import {
  acpxSessionRef,
  acpxStepSessionRetirer,
  loadPrompt,
  parseAcpxSessionRef,
  retireAcpxSession,
  runHarness,
  supportsAcpxSession,
} from "../src/harness.ts";
import { Ledger } from "../src/ledger.ts";
import { Store } from "../src/store.ts";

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
  const d = new DatabaseSync(path.join(tmp, "data", "workflow.db"), { readOnly: true });
  try {
    const row = d.prepare("SELECT state, reason, terminal, error, payload FROM wf_work WHERE id = ?").get(id) as
      | { state: string; reason: string; terminal: number; error: string; payload: string }
      | undefined;
    assert.ok(row, `找不到工作项：${id}`);
    return { ...row, payload: JSON.parse(row.payload) as { cwd: string; history: unknown[]; worker_session?: WorkerSession } };
  } finally {
    d.close();
  }
};
const steps = (id: string) => {
  const d = new DatabaseSync(path.join(tmp, "data", "workflow.db"), { readOnly: true });
  try {
    return (d.prepare("SELECT name, status FROM wf_steps WHERE work_id = ? ORDER BY id").all(id) as Array<{ name: string; status: string }>).map(
      (s) => `${s.name}:${s.status}`,
    );
  } finally {
    d.close();
  }
};
interface AcpxCall {
  op: "exec" | "prompt" | "ensure" | "close" | "cancel";
  agent: string;
  agent_cmd: string;
  extra: boolean;
  cwd: string;
  perm?: string;
  guard: string;
  session?: string;
  turn?: number;
  killed?: boolean;
  missing?: boolean;
  failed?: boolean;
  ignored?: boolean;
  owner_pid?: number;
  t: number;
  head: string;
}
/** 拉起常驻进程，等执行者在会话里卡住（脱离的 owner 写下半成品并记下 pid），再 kill -9 常驻进程模拟崩溃。 */
async function crashWhileWorking(summary: string, hangName: string) {
  const hangFile = path.join(tmp, hangName);
  fs.writeFileSync(hangFile, "armed");
  const id = createDispatch(summary);
  const env2 = { ...env, STUB_HANG_FILE: hangFile };
  const daemon = spawn(path.join(ROOT, "bin", "pa"), ["run", "-v"], { env: env2, cwd: tmp, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  daemon.stdout.on("data", (d) => (output += d));
  daemon.stderr.on("data", (d) => (output += d));
  try {
    const deadline = Date.now() + 30_000;
    while (fs.readFileSync(hangFile, "utf8") === "armed" && Date.now() < deadline) await sleep(100);
    const ownerPid = Number(fs.readFileSync(hangFile, "utf8"));
    assert.ok(ownerPid > 0, `worker 没有启动。输出：\n${output}`);
    const w = readWork(id);
    assert.ok(w.payload.worker_session?.inflight);
    return { id, env2, ownerPid, wt: w.payload.cwd, session: w.payload.worker_session!.name };
  } finally {
    daemon.kill("SIGKILL");
    await new Promise((r) => (daemon.exitCode === null && daemon.signalCode === null ? daemon.on("close", r) : r(undefined)));
  }
}
const killOwner = (pid: number) => {
  if (pid > 0 && alive(pid)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // 已退出
    }
  }
};
async function withStubEnv<T>(extra: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  Object.assign(process.env, { STUB_ACPX_LOG: env.STUB_ACPX_LOG, STUB_ACPX_SESSIONS: env.STUB_ACPX_SESSIONS, ...extra });
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}
const runDispatch = (extra: Record<string, string> = {}, base: Record<string, string | undefined> = env) =>
  execFileSync(path.join(ROOT, "bin", "pa"), ["dispatch"], { env: { ...base, ...extra }, encoding: "utf8", cwd: tmp, timeout: 60_000 });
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
  custom: { agentCommand: "my-acp --flag", extraArgs: ["--stub-marker", "x"] }
  modelonly: { agent: codex, model: m1 }
  dash: { agent: "-foo" }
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

test("agentCommand（--agent <cmd>）harness：会话提示词带 prompt 子命令；cancel/close 只带定位选择器、不带 extraArgs", () => {
  const id = createDispatch("[custom] 首轮打回 自定义 agent 命令");
  pa("dispatch");
  const w = readWork(id);
  assert.equal(w.state, "accepted", "acpx 0.23.0 下 `--agent <cmd> -s` 是未知选项，必须走 prompt 子命令");
  const ws = w.payload.worker_session!;
  const calls = acpxCalls(w.payload.cwd);
  const workers = calls.filter((c) => c.op === "prompt");
  assert.deepEqual(
    workers.map((c) => [c.agent_cmd, c.session, c.turn, c.extra]),
    [
      ["my-acp --flag", ws.name, 1, true],
      ["my-acp --flag", ws.name, 2, true],
    ],
  );
  assert.ok(calls.filter((c) => c.op === "ensure").every((c) => c.agent_cmd === "my-acp --flag" && c.extra), "ensure 与提示词同参数");
  const mgmt = calls.filter((c) => c.op === "close" || c.op === "cancel");
  assert.ok(mgmt.length >= 1);
  assert.ok(
    mgmt.every((c) => c.agent_cmd === "my-acp --flag" && !c.extra),
    "退役只按 (agent, cwd, name) 定位，不带可能阻碍退役的无关 extraArgs",
  );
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
    assert.ok(calls.some((c) => c.op === "close" && c.session === session), "中止后当场关闭会话");
    assert.equal(readWork(id).payload.worker_session, undefined, "确认关闭后清掉会话记录");
    assert.equal(calls.filter((c) => c.op === "close" && c.session === session).length, 1, "不重复退役");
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

test("fail-closed：cancel 协作式返回 0（agent 不理会）但 sessions close 失败时，不回检查点也不另起执行者；close 成功后才重跑", async () => {
  const c = await crashWhileWorking("[codex] 卡死的旧执行者", "hang-stuck");
  try {
    // 接管时 cancel 以 0 退出但 agent 不停手、close 失败：只有 close 能确认停止 → 必须原地保守
    runDispatch({ STUB_ACPX_CANCEL_IGNORED: "1", STUB_ACPX_CLOSE_FAIL: "1" }, c.env2);
    const stuck = readWork(c.id);
    assert.equal(stuck.terminal, 0);
    assert.equal(stuck.state, "executing");
    assert.match(stuck.error, new RegExp(`无法确认执行者会话 ${c.session} 已停止`));
    assert.ok(alive(c.ownerPid), "旧 owner 仍在跑");
    assert.ok(fs.existsSync(path.join(c.wt, "partial.txt")), "没有在旧执行者可能仍在写的工作区上 reset/clean");
    assert.equal(stuck.payload.worker_session?.name, c.session, "仍记着旧会话以便下次重试退役");
    const calls = acpxCalls(c.wt);
    assert.ok(calls.some((x) => x.op === "cancel" && x.session === c.session && x.ignored), "cancel 返回了 0");
    assert.equal(calls.filter((x) => x.op === "prompt").length, 1, "没有另起执行者");

    // close 恢复后的下一次重试：退役成功 → 回检查点 → 新会话重跑并通过
    await sleep(1500);
    runDispatch({ STUB_ACPX_CANCEL_IGNORED: "1" }, c.env2);
    for (let i = 0; i < 50 && alive(c.ownerPid); i++) await sleep(100);
    const w = readWork(c.id);
    assert.equal(w.state, "accepted");
    assert.ok(!alive(c.ownerPid), "sessions close 结束了 owner");
    assert.ok(acpxCalls(c.wt).some((x) => x.op === "close" && x.session === c.session && x.killed));
    assert.ok(!fs.existsSync(path.join(c.wt, "partial.txt")));
    assert.notEqual(w.payload.worker_session?.name, c.session);
  } finally {
    killOwner(c.ownerPid);
  }
});

test("最后一次尝试仍无法退役：直接落 errored/session_unretired，每次尝试只退役一次（不在耗尽时重复等待）", async () => {
  const c = await crashWhileWorking("[codex] 一直无法退役", "hang-last");
  try {
    runDispatch({ STUB_ACPX_MGMT_FAIL: "1" }, c.env2); // 第 2 次尝试：抛错退避
    assert.equal(readWork(c.id).terminal, 0);
    await sleep(1000);
    runDispatch({ STUB_ACPX_MGMT_FAIL: "1" }, c.env2); // 第 3 次（最后一次）
    const w = readWork(c.id);
    assert.equal(w.state, "errored");
    assert.equal(w.reason, "session_unretired");
    assert.match(w.error, new RegExp(c.session), "错误里带会话名，卡片“最后的错误”可见");
    assert.equal(acpxCalls(c.wt).filter((x) => x.op === "close" && x.session === c.session).length, 2, "每次尝试只退役一次");
    assert.ok(fs.existsSync(path.join(c.wt, "partial.txt")));
    assert.match(w.error, /dispatch\.release_session/, "错误里给出人工解除的出口");

    // 一直关不掉：主人人工确认旧进程已结束后，经命令层（审计）登记解除；重试不再继承该会话，直接在工作区继续
    killOwner(c.ownerPid);
    pa("command", "dispatch.release_session", JSON.stringify({ id: c.id }));
    const out = pa("command", "dispatch.retry", JSON.stringify({ id: c.id }));
    const retryId = out.match(/(dispatch:[^\s）"'`]+)/g)?.find((x) => x !== c.id);
    assert.ok(retryId, out);
    assert.equal(readWork(retryId).payload.worker_session, undefined, "已确认结束的会话不再被继承");
    runDispatch({ STUB_ACPX_MGMT_FAIL: "1" }, c.env2);
    assert.equal(readWork(retryId).state, "accepted", "不再要求关闭那个会话");
    assert.throws(() => pa("command", "dispatch.release_session", JSON.stringify({ id: retryId })), "没有未确认停止的会话时拒绝");
  } finally {
    killOwner(c.ownerPid);
  }
});

test("最后一次尝试中被强杀后耗尽：落终态前先退役，失败则 errored/session_unretired；重试继承该会话、先退役再碰工作区", async () => {
  const c = await crashWhileWorking("[codex] 耗尽时旧执行者仍在跑", "hang-exhaust");
  try {
    // 模拟崩溃发生在最后一次尝试：下一次领取即超过上限，直接走耗尽
    const db = new DatabaseSync(path.join(tmp, "data", "workflow.db"));
    db.prepare("UPDATE wf_work SET attempts = 3 WHERE id = ?").run(c.id);
    db.close();
    runDispatch({ STUB_ACPX_MGMT_FAIL: "1" }, c.env2);
    const w = readWork(c.id);
    assert.equal(w.state, "errored");
    assert.equal(w.reason, "session_unretired", "耗尽前的退役失败如实反映在终态里");
    assert.match(w.error, new RegExp(`无法确认执行者会话 ${c.session}`));
    assert.equal(w.payload.worker_session?.inflight, true, "保留会话记录给重试继承");
    assert.equal(acpxCalls(c.wt).filter((x) => x.op === "close" && x.session === c.session).length, 1);
    assert.ok(alive(c.ownerPid));

    // 卡片「重试」：新派单继承未退役的会话；仍无法退役时不准备工作区、不起执行者
    const out = pa("command", "dispatch.retry", JSON.stringify({ id: c.id }));
    const retryId = out.match(/(dispatch:[^\s）"'`]+)/g)?.find((x) => x !== c.id);
    assert.ok(retryId, `未从输出中解析到新派单 id：${out}`);
    assert.equal(readWork(retryId).payload.worker_session?.name, c.session, "继承了未退役的会话");
    runDispatch({ STUB_ACPX_MGMT_FAIL: "1" }, c.env2);
    const blocked = readWork(retryId);
    assert.equal(blocked.terminal, 0);
    assert.equal(blocked.state, "queued", "退役未确认前不进入准备 / 执行");
    assert.match(blocked.error, /无法确认执行者会话/);
    assert.equal(acpxCalls(c.wt).filter((x) => x.op === "prompt").length, 1, "没有另起执行者");

    await sleep(1000);
    runDispatch({}, c.env2);
    for (let i = 0; i < 50 && alive(c.ownerPid); i++) await sleep(100);
    assert.ok(!alive(c.ownerPid));
    assert.equal(readWork(retryId).state, "accepted");
    const calls = acpxCalls(c.wt);
    const iClose = calls.findIndex((x) => x.op === "close" && x.session === c.session && !x.failed);
    const iPrompt = calls.findIndex((x) => x.op === "prompt" && x.session !== c.session);
    assert.ok(iClose >= 0 && iClose < iPrompt, "先关闭继承的旧会话，再起新执行者");
  } finally {
    killOwner(c.ownerPid);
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
    assert.match(w.error, /无法确认执行者会话 pa-/, "错误里带会话名，卡片“最后的错误”可见");
    assert.equal(acpxCalls(wt).filter((c) => c.op === "close").length, 1, "没有反复重领，也不在收尾时立刻重复退役");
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

test("ensure 失败：当场退役，会话不存在（close 退出 1 + No named session）按已关闭处理，重试不再退役、正常续跑", async () => {
  const flagFile = path.join(tmp, "ensure-fail-once");
  const id = createDispatch("[codex] 冷启动超时一次");
  fs.writeFileSync(flagFile, `pa-${dispatchShortId(id.split(":").slice(1, -1).join(":"))}-`); // 只让本派单的 ensure 失败一次
  runDispatch({ STUB_ACPX_ENSURE_FAIL_ONCE: flagFile });
  const first = readWork(id);
  assert.equal(first.terminal, 0, "ensure 失败按普通执行失败退避重试");
  assert.equal(first.payload.worker_session, undefined, "已确认关闭（会话不存在），清掉记录");
  const failedSession = acpxCalls(first.payload.cwd).find((c) => c.op === "ensure" && c.failed)?.session;
  assert.ok(failedSession);
  assert.ok(acpxCalls(first.payload.cwd).some((c) => c.op === "close" && c.session === failedSession && c.missing));

  await sleep(1000);
  runDispatch();
  const w = readWork(id);
  assert.equal(w.state, "accepted", "会话不存在 ≠ 无法确认已停止，不应 fail-closed 卡死");
  assert.equal(acpxCalls(w.payload.cwd).filter((c) => c.op === "close" && c.session === failedSession).length, 1, "重入不再重复退役");
  assert.notEqual(w.payload.worker_session?.name, failedSession);
});

test("续接判定：开关关闭、工作目录、agent 选择器或续接指纹（--model / extraArgs）变化时不续接旧会话", () => {
  const ws: DispatchWorkerSession = { harness: "codex", name: "pa-x-1", cwd: "/w/a", selector: ["codex"], fingerprint: [], turns: 1, inflight: false };
  const ref = { selector: ["codex"], fingerprint: [] as string[] };
  assert.equal(idleWorkerSessionReusable(ws, { useSession: true, cwd: "/w/a", ref }), true);
  assert.equal(idleWorkerSessionReusable(ws, { useSession: false, cwd: "/w/a", ref }), false);
  assert.equal(idleWorkerSessionReusable(ws, { useSession: true, cwd: "/w/a" }), false);
  assert.equal(idleWorkerSessionReusable(ws, { useSession: true, cwd: "/w/b", ref }), false);
  assert.equal(idleWorkerSessionReusable(ws, { useSession: true, cwd: "/w/a", ref: { ...ref, selector: ["--agent", "codex-acp"] } }), false);
  assert.equal(idleWorkerSessionReusable(ws, { useSession: true, cwd: "/w/a", ref: { ...ref, fingerprint: ["--model", "x"] } }), false);
});

test("提交方非零退出（如 acpx 自身超时）但 owner 仍在跑：runHarness 当场退役（cancel + close）后才返回", async () => {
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
    assert.equal(r.sessionClosed, true);
    const calls = acpxCalls(cwd);
    const cancel = calls.find((c) => c.op === "cancel" && c.session === "pa-direct-1");
    assert.ok(cancel?.killed && cancel.owner_pid, "非零退出后协作式取消了仍在跑的 owner");
    ownerPid = cancel.owner_pid!;
    assert.ok(!alive(ownerPid));
    assert.ok(calls.some((c) => c.op === "close" && c.session === "pa-direct-1"), "失败的会话不会再续接，当场关闭");
    assert.match(fs.readFileSync(path.join(tmp, "direct.log"), "utf8"), /session cancel=ok close=ok/);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    if (ownerPid > 0 && alive(ownerPid)) process.kill(-ownerPid, "SIGKILL");
  }
});

async function directHang(name: string, extra: Record<string, string>) {
  const cfg = loadConfig(env.PA_CONFIG);
  const cwd = path.join(tmp, name);
  fs.mkdirSync(cwd, { recursive: true });
  const hangFile = path.join(tmp, `hang-${name}`);
  fs.writeFileSync(hangFile, "armed");
  const saved = { ...process.env };
  Object.assign(process.env, {
    STUB_ACPX_LOG: env.STUB_ACPX_LOG,
    STUB_ACPX_SESSIONS: env.STUB_ACPX_SESSIONS,
    STUB_HANG_FILE: hangFile,
    STUB_ACPX_PROMPT_EXIT: "3",
    ...extra,
  });
  try {
    const r = await runHarness(cfg, {
      harness: "codex",
      session: `pa-${name}`,
      prompt: "你是一名执行者，测试非零退出",
      cwd,
      tools: "write",
      lark: "agent",
      timeoutSec: 60,
      logFile: path.join(tmp, `${name}.log`),
    });
    return { r, cwd, ownerPid: Number(fs.readFileSync(hangFile, "utf8")) || 0 };
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

test("agent 不理会协作式 cancel：sessions close 结束 owner；close 失败时 sessionClosed=false（调用方须 fail-closed）", async () => {
  const a = await directHang("ignored", { STUB_ACPX_CANCEL_IGNORED: "1" });
  try {
    assert.equal(a.r.sessionClosed, true);
    assert.ok(!alive(a.ownerPid), "cancel 被忽略时由 close 结束 owner");
    assert.ok(acpxCalls(a.cwd).some((c) => c.op === "close" && c.killed));
  } finally {
    killOwner(a.ownerPid);
  }
  const b = await directHang("closefail", { STUB_ACPX_CANCEL_IGNORED: "1", STUB_ACPX_CLOSE_FAIL: "1" });
  try {
    assert.equal(b.r.ok, false);
    assert.equal(b.r.sessionClosed, false, "cancel 返回 0 不等于已停止");
    assert.ok(alive(b.ownerPid));
  } finally {
    killOwner(b.ownerPid);
  }
});

test("强制停机退役：多个会话并发退役，不按会话数串行累加等待；不合法记录跳过", async () => {
  const cfg = loadConfig(env.PA_CONFIG);
  const refs = ["pa-par-1", "pa-par-2", "pa-par-3"].map((n) => JSON.stringify(acpxSessionRef(cfg, "codex", tmp, n)));
  const saved = { ...process.env };
  const delay = 1500;
  Object.assign(process.env, {
    STUB_ACPX_LOG: env.STUB_ACPX_LOG,
    STUB_ACPX_SESSIONS: env.STUB_ACPX_SESSIONS,
    STUB_ACPX_MGMT_FAIL: "1",
    STUB_ACPX_MGMT_DELAY_MS: String(delay),
  });
  try {
    await acpxStepSessionRetirer(cfg)([...refs, "{not json", JSON.stringify({ name: "--approve-all" })]);
    const closes = acpxCalls(tmp).filter((c) => c.op === "close" && c.session?.startsWith("pa-par-"));
    assert.equal(closes.length, 3);
    // 每个 close 卡 delay 毫秒才失败：并发时三个 close 的开始时间都落在第一个结束之前；串行则至少相隔 delay
    const starts = closes.map((c) => c.t).sort((a, b) => a - b);
    assert.ok(starts[2] - starts[0] < delay, `close 没有并发执行：开始时间相差 ${starts[2] - starts[0]}ms`);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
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
  assert.deepEqual(ref.selector, ["codex"], "定位选择器记录了建会话时的 agent");
  assert.deepEqual(acpxSessionRef(cfg, "custom", dir, "pa-c").selector, ["--agent", "my-acp --flag"]);
  assert.deepEqual(acpxSessionRef(cfg, "custom", dir, "pa-c").fingerprint, ["--stub-marker", "x"], "extraArgs 只进续接指纹");

  assert.ok(parseAcpxSessionRef(ref));
  assert.equal(parseAcpxSessionRef({ ...ref, name: "--approve-all" }), undefined);
  assert.equal(parseAcpxSessionRef({ ...ref, cwd: "relative/dir" }), undefined);
  for (const selector of [[], [""], [" "], ["--approve-all"], ["--agent"], ["--agent", ""], ["--x", "y"], ["codex", 1], ["a", "b", "c"]]) {
    assert.equal(parseAcpxSessionRef({ ...ref, selector }), undefined, JSON.stringify(selector));
  }
  assert.equal(parseAcpxSessionRef({ ...ref, fingerprint: [1] }), undefined);
  assert.equal(parseAcpxSessionRef({ ...ref, fingerprint: undefined }), undefined);
  assert.equal(parseAcpxSessionRef(null), undefined);
});

test("会话不存在的判定：只认锚定的 acpx 错误行；选择器定位报不存在时带完整参数再确认一次", async () => {
  const cfg = loadConfig(env.PA_CONFIG);
  const dir = path.join(tmp, "nosession");
  fs.mkdirSync(dir, { recursive: true });
  // 从未建过的会话：只带选择器 → No named session；extraArgs 非空 → 带上 extraArgs 再关一次，仍不存在才算已关闭
  const r = await withStubEnv({}, () => retireAcpxSession(cfg, acpxSessionRef(cfg, "custom", dir, "pa-never-1")));
  assert.equal(r.closed, true);
  const closes = acpxCalls(dir).filter((c) => c.op === "close" && c.session === "pa-never-1");
  assert.deepEqual(
    closes.map((c) => [c.missing, c.extra]),
    [
      [true, false],
      [true, true],
    ],
  );
  // 只有 --model（不影响会话定位）时不重试，避免把无关参数带进退役
  const r1 = await withStubEnv({}, () => retireAcpxSession(cfg, acpxSessionRef(cfg, "modelonly", dir, "pa-never-3")));
  assert.equal(r1.closed, true);
  assert.equal(acpxCalls(dir).filter((c) => c.op === "close" && c.session === "pa-never-3").length, 1);
  // 普通错误里恰好出现这几个字（如路径）不算「会话不存在」
  const r2 = await withStubEnv(
    { STUB_ACPX_CLOSE_FAIL: "1", STUB_ACPX_MGMT_FAIL_MSG: "[acpx] error: IPC_TIMEOUT socket /tmp/No named session/x.sock" },
    () => retireAcpxSession(cfg, acpxSessionRef(cfg, "codex", dir, "pa-never-2")),
  );
  assert.equal(r2.closed, false);
});

test("进程内：最后一次尝试退役失败 → session_unretired 带会话名与解除指引（关卡片时私信可见）；同 ref 新派单继承；主人确认后不再继承", async () => {
  const dir = fs.mkdtempSync(path.join(tmp, "inproc-"));
  const base = loadConfig(env.PA_CONFIG);
  const cfg = { ...base, dataDir: dir, cards: { ...base.cards, enabled: false } };
  const store = new Store(dir);
  const ledger = new Ledger(store.db);
  try {
    const d = createAvatarDispatcher(cfg, ledger, store);
    const ws: DispatchWorkerSession = { ...acpxSessionRef(cfg, "codex", dir, "pa-inproc-1"), turns: 0, inflight: true };
    const payload: DispatchPayload = {
      guid: "ctx:inproc",
      summary: "进程内退役失败",
      description: "",
      harness: "codex",
      reviewer: "",
      verify: "",
      cwd: dir,
      branch: "",
      base: "",
      round: 1,
      maxRounds: 2,
      checkpoints: {},
      report: "",
      feedback: "",
      history: [],
      worker_session: ws,
    };
    ledger.enqueue({ id: "dispatch:ctx:inproc:1", kind: "dispatch", ref: "ctx:inproc", state: "executing", payload });
    const claimed = ledger.claim<DispatchPayload>("dispatch", 60_000)!;
    await withStubEnv({ STUB_ACPX_MGMT_FAIL: "1" }, () => d.advance(claimed, { signal: new AbortController().signal, attempt: 2, maxAttempts: 2 }));
    const w = ledger.get<DispatchPayload>("dispatch:ctx:inproc:1")!;
    assert.equal(w.state, "errored");
    assert.equal(w.reason, "session_unretired");
    assert.match(w.error, /pa-inproc-1/);
    assert.match(w.error, /dispatch\.release_session/);
    const effects = (ledger.db.prepare("SELECT payload FROM work WHERE kind = 'effect' AND ref = ?").all(w.id) as Array<{ payload: string }>).map(
      (e) => e.payload,
    );
    assert.ok(
      effects.some((e) => e.includes("说明：") && e.includes("pa-inproc-1")),
      `关卡片时终态私信带说明与会话名：${effects.join("\n")}`,
    );
    const actOpts = { delivery: "none" as const, providers: 0, deliveryEnabled: false, isLatest: true };
    assert.ok(availableActions(w, actOpts).includes("dispatch.release_session"), "卡片给出人工确认的出口");

    // 工作上下文委托（同 ref 的 createIdempotent）同样继承未确认停止的会话
    const id2 = d.create({ summary: "再派一次", ref: "ctx:inproc" });
    assert.equal(ledger.get<DispatchPayload>(id2)!.payload.worker_session?.name, "pa-inproc-1");
    ledger.db.prepare("UPDATE work SET terminal = 1, state = 'errored', reason = 'session_unretired' WHERE id = ?").run(id2);

    const w2 = ledger.get<DispatchPayload>(id2)!;
    d.releaseWorkerSession(w2);
    assert.equal(workerSessionReleased(store, "pa-inproc-1"), true);
    assert.ok(!availableActions(w2, { ...actOpts, sessionReleased: true }).includes("dispatch.release_session"), "确认后按钮消失");
    const id3 = d.create({ summary: "第三次", ref: "ctx:inproc" });
    assert.equal(ledger.get<DispatchPayload>(id3)!.payload.worker_session, undefined, "已确认结束的会话不再被继承");
  } finally {
    store.db.close();
  }
});

test("会话身份无法安全还原的 harness（agent 以 - 开头）：不建会话、不落 inflight，回退无状态 exec 正常完成", () => {
  const id = createDispatch("[dash] 不能建会话的执行者");
  pa("dispatch");
  const w = readWork(id);
  assert.equal(w.state, "accepted", w.error);
  assert.equal(w.payload.worker_session, undefined, "没有留下关不掉的会话记录");
  const calls = acpxCalls(w.payload.cwd);
  assert.ok(!calls.some((c) => c.op === "ensure" || c.op === "prompt"), "没有尝试建会话");
  assert.ok(calls.some((c) => c.op === "exec" && c.agent === "-foo" && c.head.includes("你是一名执行者")));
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
  await assert.rejects(
    runHarness(cfg, { ...base, harness: "codex", session: "pa-ok", tools: "write", lark: "agent", exposePaConfig: true }),
    /禁止暴露 PA_CONFIG/,
    "owner 长期存活，不允许把 PA_CONFIG 固化进它的环境",
  );
  await assert.rejects(
    runHarness(cfg, { ...base, harness: "codex", session: "pa-ok", tools: "write", lark: "agent", cwd: "relative/dir" }),
    /无法安全还原/,
    "建会话前确认它日后能被还原并退役",
  );
});

test("执行者提示词不限制 lark-cli（执行者运行在 lark agent 守卫下）", () => {
  for (const name of ["worker.md", "worker-followup.md"]) {
    assert.doesNotMatch(loadPrompt(name), /不要尝试调用 lark-cli|你没有飞书权限/, name);
  }
});
