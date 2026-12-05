/**
 * 端到端：用 test/stubs 下有状态的 lark-cli / acpx 桩跑真实的 pa 命令和常驻进程。
 * 验证的是本框架的编排逻辑；飞书和各 harness 的真实行为需在开发机上联调。
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STUBS = path.join(ROOT, "test", "stubs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-e2e-"));
const env = {
  ...process.env,
  PA_CONFIG: path.join(tmp, "config.yaml"),
  STUB_STATE: path.join(tmp, "stub-state.json"),
  STUB_LOG: path.join(tmp, "lark-calls.ndjson"),
  STUB_ACPX_LOG: path.join(tmp, "acpx-calls.ndjson"),
  STUB_ACPX_SESSIONS: path.join(tmp, "acpx-sessions"),
  STUB_EVENTS_DIR: path.join(tmp, "events"),
};
const state = () => JSON.parse(fs.readFileSync(env.STUB_STATE, "utf8"));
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
/** 经命令层创建一条本地派单，返回 work id。 */
const createDispatch = (summary: string, opts: { repo?: string; harness?: string; description?: string } = {}): string => {
  const out = pa("command", "dispatch.create", JSON.stringify({ summary, repo: "demo", ...opts }));
  const m = out.match(/（(dispatch:[^）]+)）/);
  assert.ok(m, `未从输出中解析到派单 id：${out}`);
  return m[1];
};
/** 直接读账本（只读：三库拆分为 avatar.db / workflow.db / context.db）。 */
const db = () => new DatabaseSync(path.join(tmp, "data", "avatar.db"), { readOnly: true });
const wfDb = () => new DatabaseSync(path.join(tmp, "data", "workflow.db"), { readOnly: true });
const ctxDb = () => new DatabaseSync(path.join(tmp, "data", "context.db"), { readOnly: true });
const readWork = <P = Record<string, unknown>>(id: string) => {
  const isWf = id.startsWith("dispatch:") || id.startsWith("delivery:");
  const d = isWf ? wfDb() : db();
  const table = isWf ? "wf_work" : "work";
  try {
    const row = d.prepare(`SELECT id, ref, state, reason, terminal, payload FROM ${table} WHERE id = ?`).get(id) as
      | { id: string; ref: string; state: string; reason: string; terminal: number; payload: string }
      | undefined;
    assert.ok(row, `找不到工作项：${id}`);
    return { ...row, payload: JSON.parse(row.payload) as P };
  } finally {
    d.close();
  }
};
const calls = (file: string) => fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));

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
roles: { brain: claude, reviewer: codex }
delivery:
  enabled: true
  dispatch: { default_harness: claude, repos: { demo: ${repo} } }
events: { bot_messages: true, doc_comments: true, minutes: false }
engine: { tick_ms: 100, retry_base_ms: 300, lease_sec: 3 }
server: { port: 0 }
context: { enabled: false }
`,
  );
});
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

test("init：模式 2 下仅记录主人 open_id 并跳过知识库初始化（幂等）", () => {
  const out = pa("init");
  assert.match(out, /ou_owner/);
  assert.match(out, /知识库：已关闭/);
  const d = db();
  const ownerId = (d.prepare("SELECT v FROM kv WHERE k = 'owner.open_id'").get() as { v: string } | undefined)?.v;
  const kbSpace = (d.prepare("SELECT v FROM kv WHERE k = 'kb.space'").get() as { v: string } | undefined)?.v;
  d.close();
  assert.equal(ownerId, "ou_owner");
  assert.equal(kbSpace, undefined, "context.enabled=false 时不初始化知识库");
  pa("init"); // 幂等
});

test("dispatch：codex 在 worktree 执行，claude 交叉审查，无飞书看板独立落定为 accepted", () => {
  const id = createDispatch("[codex] 写个 hello 文件");
  pa("dispatch");

  const w = readWork<{ cwd: string; branch: string; report: string; harness: string; reviewer: string; history: Array<{ checks: Array<{ status: string }> }> }>(id);
  assert.equal(w.state, "accepted");
  assert.equal(w.reason, "passed");
  assert.equal(w.terminal, 1);
  assert.ok(w.ref.startsWith("local:"), `本地派单 ref 应带 local: 前缀：${w.ref}`);
  assert.match(w.payload.report, /hello\.txt/);
  assert.ok(w.payload.history.length === 1 && w.payload.history[0].checks.every((c) => c.status === "pass"));
  const wt = w.payload.cwd;
  assert.ok(fs.existsSync(path.join(wt, "hello.txt")), "改动发生在 worktree 里");
  assert.ok(!fs.existsSync(path.join(tmp, "demo-repo", "hello.txt")), "主工作区不受影响");
  const acpx = calls(env.STUB_ACPX_LOG);
  assert.ok(acpx.some((c) => c.agent === "codex" && c.perm === "--approve-all" && c.guard === "agent" && c.cwd === wt));
  assert.ok(
    acpx.some((c) => c.agent === "claude" && c.perm === "--approve-all" && c.guard === "agent" && c.head.includes("审查者")),
    "reviewer 是 claude（执行者是 codex 时不自审）且同样开放工具与 agent 守卫",
  );
});

test("验收关卡：审查一直打回 → 返工一轮后进 needs_human/rejected；审查器故障 → 不消耗返工进 needs_human/verifier_error", () => {
  const rejectId = createDispatch("[codex] 总是打回 的任务");
  const garbleId = createDispatch("[codex] 审查乱码 的任务");
  pa("dispatch");

  const rejected = readWork<{ cwd: string; history: Array<{ round: number; checks: Array<{ status: string; detail: string }> }> }>(rejectId);
  assert.equal(rejected.state, "needs_human");
  assert.equal(rejected.reason, "rejected");
  assert.equal(rejected.payload.history.length, 2, "执行 + 返工各审查一次");
  assert.ok(rejected.payload.history.every((h) => h.checks.some((c) => c.status === "fail")));

  const garbled = readWork<{ cwd: string; history: Array<{ round: number; checks: Array<{ status: string; detail: string }> }> }>(garbleId);
  assert.equal(garbled.state, "needs_human");
  assert.equal(garbled.reason, "verifier_error");
  const garCalls = calls(env.STUB_ACPX_LOG).filter((c) => c.cwd === garbled.payload.cwd);
  const reviews = garCalls.filter((c) => c.head.includes("你是代码与交付审查者"));
  const workers = garCalls.filter((c) => c.head.includes("你是一名执行者"));
  assert.equal(reviews.length, 2, "审查器故障重试一次，不消耗返工轮次（worker 只跑了一轮）");
  assert.equal(workers.length, 1);
  assert.ok(reviews.every((c) => c.perm === "--approve-all" && c.guard === "agent"));
  assert.ok(workers.every((c) => c.perm === "--approve-all" && c.guard === "agent"));
});

test("审查不可变性：审查者擅自改文件并提交时自动回滚 worktree 且按审查器故障进 needs_human", () => {
  const id = createDispatch("[codex] 审查擅自改代码 的任务");
  pa("dispatch");

  const mutated = readWork<{ cwd: string; history: Array<{ checks: Array<{ status: string; detail: string }> }> }>(id);
  assert.equal(mutated.state, "needs_human");
  assert.equal(mutated.reason, "verifier_error");
  assert.match(JSON.stringify(mutated.payload.history), /审查者修改了分支或提交历史.*已自动回滚/);

  const wt = mutated.payload.cwd;
  assert.ok(fs.existsSync(path.join(wt, "hello.txt")), "执行者的已提交成果应保留");
  assert.ok(!fs.existsSync(path.join(wt, "reviewer-sneak.txt")), "审查者的提交必须已回滚");
  assert.ok(!fs.existsSync(path.join(wt, "reviewer-dirty.txt")), "审查者的未跟踪文件必须已清理");
  assert.equal(execFileSync("git", ["-C", wt, "status", "--porcelain"], { encoding: "utf8" }).trim(), "");
  assert.doesNotMatch(execFileSync("git", ["-C", wt, "log", "--oneline"], { encoding: "utf8" }), /sneak commit/);
});

test("崩溃恢复：执行中 kill -9 常驻进程，再次运行时结束遗留进程、回到检查点重跑并完成", async () => {
  const hangFile = path.join(tmp, "hang");
  fs.writeFileSync(hangFile, "armed");
  const id = createDispatch("[codex] 崩溃恢复");
  const env2 = { ...env, STUB_HANG_FILE: hangFile };
  const daemon = spawn(path.join(ROOT, "bin", "pa"), ["run", "-v"], { env: env2, cwd: tmp, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  daemon.stdout.on("data", (d) => (output += d));
  daemon.stderr.on("data", (d) => (output += d));
  let hungPid = 0;
  try {
    const deadline = Date.now() + 30_000;
    while (fs.readFileSync(hangFile, "utf8") === "armed" && Date.now() < deadline) await sleep(100);
    hungPid = Number(fs.readFileSync(hangFile, "utf8"));
    assert.ok(hungPid > 0, `worker 没有启动。输出：\n${output}`);
    const wt = readWork<{ cwd: string }>(id).payload.cwd;
    assert.ok(fs.existsSync(path.join(wt, "partial.txt")), "半成品已写入");

    daemon.kill("SIGKILL");
    await new Promise((r) => daemon.on("close", r));
    assert.ok(alive(hungPid), "kill -9 后 harness 成了孤儿进程，还在运行");

    // 再次运行（命令行单次派单即可，常驻进程重启效果相同）：接管 → 清理孤儿 → 回检查点 → 重跑
    const out = execFileSync(path.join(ROOT, "bin", "pa"), ["dispatch"], { env: env2, encoding: "utf8", cwd: tmp });
    for (let i = 0; i < 50 && alive(hungPid); i++) await sleep(100);
    assert.ok(!alive(hungPid), "遗留的 harness 进程组已被结束");

    const w = readWork<{ cwd: string }>(id);
    assert.equal(w.state, "accepted", out);
    assert.ok(!fs.existsSync(path.join(wt, "partial.txt")), "上次的半成品被丢弃（回到本轮检查点）");
    assert.ok(fs.existsSync(path.join(wt, "hello.txt")));

    const d = wfDb();
    const steps = d.prepare("SELECT s.name, s.status FROM wf_steps s WHERE s.work_id = ? ORDER BY s.id").all(id) as Array<{ name: string; status: string }>;
    d.close();
    assert.deepEqual(
      steps.map((s) => `${s.name}:${s.status}`),
      ["worker#1:interrupted", "worker#1:ok", "review#1:ok"],
    );
  } finally {
    if (daemon.exitCode === null) daemon.kill("SIGKILL");
    if (hungPid > 0 && alive(hungPid)) {
      try {
        process.kill(-hungPid, "SIGKILL");
      } catch {
        // 已退出
      }
    }
  }
});

test("取消：执行中下发 dispatch.cancel，常驻进程收尾为 cancelled 并结束正在跑的 harness", async () => {
  const hangFile = path.join(tmp, "hang-cancel");
  fs.writeFileSync(hangFile, "armed");
  const id = createDispatch("[codex] 取消测试");
  const env2 = { ...env, STUB_HANG_FILE: hangFile };
  const daemon = spawn(path.join(ROOT, "bin", "pa"), ["run", "-v"], { env: env2, cwd: tmp, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  daemon.stdout.on("data", (d) => (output += d));
  daemon.stderr.on("data", (d) => (output += d));
  let hungPid = 0;
  try {
    const deadline = Date.now() + 30_000;
    while (fs.readFileSync(hangFile, "utf8") === "armed" && Date.now() < deadline) await sleep(100);
    hungPid = Number(fs.readFileSync(hangFile, "utf8"));
    assert.ok(hungPid > 0, `worker 没有启动。输出：\n${output}`);

    pa("command", "dispatch.cancel", JSON.stringify({ id }));

    const isCancelled = () => readWork(id).state === "cancelled";
    for (let i = 0; i < 200 && !(isCancelled() && !alive(hungPid)); i++) await sleep(100);
    const code = await new Promise((resolve) => {
      daemon.on("close", resolve);
      daemon.kill("SIGTERM");
    });
    assert.equal(isCancelled(), true, `没有收尾为已取消。输出：\n${output}`);
    assert.ok(!alive(hungPid), "正在跑的 harness 已被结束");
    assert.equal(code, 0, output);
  } finally {
    if (daemon.exitCode === null) daemon.kill("SIGKILL");
    if (hungPid > 0 && alive(hungPid)) {
      try {
        process.kill(-hungPid, "SIGKILL");
      } catch {
        // 已退出
      }
    }
  }
});

test("ask：agent 作业经过守卫，越权发消息被拒，读任务放行", () => {
  const out = pa("ask", "看看我的任务");
  assert.match(out, /越权发消息 exit=13；读取任务 exit=0/);
  const guardLog = fs.readFileSync(path.join(tmp, "data", "logs", "guard.log"), "utf8");
  assert.match(guardLog, /"allow":false/);
  assert.match(guardLog, /"allow":true/);
});

test("run：常驻进程处理主人私信指令和文档评论事件（直写 ctx_obs，故障后自动重试），并能优雅退出", async () => {
  // 启用 context（仅开启 docs 源、禁用定时自动采集以免干扰）以验证文档评论直写 ctx_obs
  const ctxCfgPath = path.join(tmp, "config-run.yaml");
  fs.writeFileSync(
    ctxCfgPath,
    `
config_version: 2
data_dir: ${path.join(tmp, "data")}
bins: { lark: ${path.join(STUBS, "lark-cli")}, acpx: ${path.join(STUBS, "acpx")} }
harnesses:
  claude: { agent: claude }
  codex: { agent: codex }
roles: { brain: claude, reviewer: codex }
delivery:
  enabled: true
  dispatch: { default_harness: claude, repos: { demo: ${path.join(tmp, "demo-repo")} } }
events: { bot_messages: true, doc_comments: true, minutes: false }
engine: { tick_ms: 100, retry_base_ms: 300, lease_sec: 3 }
server: { port: 0 }
context:
  enabled: true
  schedule: { active_interval_min: 1440, idle_interval_min: 1440 }
  proactive:
    morning: "0 0 1 1 *"
    evening: "0 0 1 1 *"
    weekly: "0 0 1 1 *"
  sources: { im: false, meego: false, tasks: false, minutes: false, calendar: false, docs: true }
`,
  );
  const runEnv = { ...env, PA_CONFIG: ctxCfgPath };

  fs.writeFileSync(
    path.join(env.STUB_EVENTS_DIR, "im.message.receive_v1.ndjson"),
    [
      { event_id: "ev1", sender_id: "ou_owner", chat_type: "p2p", message_id: "om_cmd", content: "/status" },
      { event_id: "ev1", sender_id: "ou_owner", chat_type: "p2p", message_id: "om_cmd", content: "/status" },
      { event_id: "ev2", sender_id: "ou_stranger", chat_type: "p2p", message_id: "om_x", content: "/status" },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n") + "\n",
  );
  fs.writeFileSync(
    path.join(env.STUB_EVENTS_DIR, "drive.notice.comment_add_v1.ndjson"),
    JSON.stringify({ event_id: "ev3", file_token: "doxABC", file_type: "docx", comment_id: "c1", reply_id: "r1", is_mentioned: true, from_open_id: "ou_alice" }) + "\n",
  );
  // 故障注入：拉评论正文第一次失败。事件已落进 inbox，引擎退避后重试成功并直写 ctx_obs
  const st = state();
  st.failOnce = { "drive +batch-query-comments": 1 };
  fs.writeFileSync(env.STUB_STATE, JSON.stringify(st));
  const before = state().messages.length;
  const daemon = spawn(path.join(ROOT, "bin", "pa"), ["run", "-v"], { env: runEnv, cwd: tmp, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  daemon.stdout.on("data", (d) => (output += d));
  daemon.stderr.on("data", (d) => (output += d));

  const hasCommentObs = () => {
    try {
      const d = ctxDb();
      try {
        const row = d.prepare("SELECT id, text FROM ctx_obs WHERE id = 'doc:comment:c1:r1'").get() as { id: string; text: string } | undefined;
        return Boolean(row);
      } finally {
        d.close();
      }
    } catch {
      return false;
    }
  };

  const deadline = Date.now() + 30_000;
  try {
    const done = () => {
      const s = state();
      const added = s.messages.slice(before) as { msg_type?: string; markdown?: string; card?: unknown }[];
      const replied = added.some((m) => m.msg_type === "interactive" || !m.msg_type);
      const rxEvents = (s.reactionEvents ?? []) as Array<{ op: string; message_id: string }>;
      const reactedAndCleared =
        rxEvents.some((r) => r.op === "create" && r.message_id === "om_cmd") &&
        rxEvents.some((r) => r.op === "delete" && r.message_id === "om_cmd");
      return replied && hasCommentObs() && reactedAndCleared;
    };
    while (!done() && Date.now() < deadline) await sleep(200);
    assert.ok(done(), `常驻进程未按预期处理事件。输出：\n${output}`);

    const s = state();
    const added = s.messages.slice(before) as { msg_type?: string; markdown?: string; card?: unknown }[];
    const replies = added.filter((m) => m.msg_type === "interactive" || !m.msg_type);
    assert.equal(replies.length, 1, "重复事件只处理一次，陌生人的消息被忽略");
    assert.equal(replies[0].msg_type, "interactive", "默认开启美化消息卡片回复");
    const cardJson = JSON.stringify(replies[0].card ?? "");
    assert.match(cardJson, /运行状态/);
    assert.match(cardJson, /worker|job|dispatch|✅|❌|最近 24 小时/);
    const rxEvents = (s.reactionEvents ?? []) as Array<{ op: string; reaction_id: string; message_id: string; emoji_type?: string; as: string }>;
    assert.equal(rxEvents.length, 2, "主人私信指令应先贴一次 Typing、回答后再撤回一次，重复事件与陌生人消息不得贴表情");
    assert.deepEqual(
      { op: rxEvents[0].op, message_id: rxEvents[0].message_id, emoji_type: rxEvents[0].emoji_type, as: rxEvents[0].as },
      { op: "create", message_id: "om_cmd", emoji_type: "Typing", as: "bot" },
    );
    assert.deepEqual(
      { op: rxEvents[1].op, message_id: rxEvents[1].message_id, reaction_id: rxEvents[1].reaction_id, as: rxEvents[1].as },
      { op: "delete", message_id: "om_cmd", reaction_id: rxEvents[0].reaction_id, as: "bot" },
    );
    assert.deepEqual(s.reactions ?? [], [], "回答完成后原消息上的 Typing 表情应已撤回");
    assert.match(output, /忽略非主人的机器人消息/);
    assert.match(output, /工作失败，稍后重试[\s\S]*注入的临时故障/, "第一次拉评论失败后被重试");

    const code = await new Promise((resolve) => {
      daemon.on("close", resolve);
      daemon.kill("SIGTERM");
    });
    assert.equal(code, 0, output);
  } finally {
    if (daemon.exitCode === null) daemon.kill("SIGKILL");
  }
});
