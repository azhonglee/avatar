// acpx 桩：按提示词内容模拟不同角色的 harness 回复，并把调用记到 STUB_ACPX_LOG。
// 会话模式（STUB_ACPX_SESSIONS 指向状态目录）：模拟 `sessions ensure/close`、`cancel -s` 与 `prompt -s <name>` 会话提示词；
// 卡住（STUB_HANG_FILE=armed）时像真实 acpx 一样由脱离的 owner 进程执行，结束提交方进程组不会停止它，只有 cancel/close 能。
// 与 acpx 0.23.0 实测行为对齐：
// - 会话提示词必须带 prompt 子命令；顶层直接 `-s` 是未知选项（exit 2）。
// - `cancel -s` 只是协作式请求：会话不存在 / 没有在跑时打印 nothing to cancel 并以 0 退出。
// - `sessions close` 才真正结束 owner；会话不存在（或已关闭）时以 1 退出并打印 `No named session`。
// STUB_ACPX_MGMT_FAIL=1：cancel / sessions close 一律失败且不结束 owner（模拟 owner 卡死、IPC 不通）；
// STUB_ACPX_CLOSE_FAIL=1：只有 sessions close 失败；STUB_ACPX_CANCEL_IGNORED=1：cancel 以 0 退出但 agent 不理会（owner 继续跑）。
// STUB_ACPX_PROMPT_EXIT=<码>：会话提示词卡住时提交方立即以该退出码返回（模拟 acpx 自身超时），owner 继续跑。
// STUB_ACPX_MGMT_DELAY_MS=<毫秒>：与 MGMT_FAIL 合用，失败前先卡一会儿（模拟 owner 不响应直到超时）。
// STUB_ACPX_ENSURE_FAIL_ONCE=<标记文件>：标记文件存在时 ensure 失败一次（删除标记），模拟冷启动超时；
//   标记文件内容非空时只对以该内容为前缀的会话名生效（避免其它派单消耗掉这一次失败）。
// STUB_ACPX_MGMT_FAIL_MSG=<文本>：MGMT_FAIL / CLOSE_FAIL 时输出的错误文本（默认 IPC_TIMEOUT）。
// 调用记录里 agent_cmd 为 --agent 的值，extra 表示命令行是否带了 harness extraArgs 里的 --stub-marker。
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
if (argv[0] === "--version") {
  process.stdout.write("0.0.0-stub\n");
  process.exit(0);
}
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const cwd = flag("--cwd");
const perm = argv.find((a) => ["--approve-all", "--approve-reads", "--deny-all"].includes(a));
const sessDir = process.env.STUB_ACPX_SESSIONS;
const sessFile = (name) => path.join(sessDir, `${name}.json`);
const readSess = (name) => (sessDir && fs.existsSync(sessFile(name)) ? JSON.parse(fs.readFileSync(sessFile(name), "utf8")) : undefined);
const writeSess = (s) => sessDir && fs.writeFileSync(sessFile(s.name), JSON.stringify(s));
const logCall = (rec) => {
  if (!process.env.STUB_ACPX_LOG) return;
  fs.appendFileSync(
    process.env.STUB_ACPX_LOG,
    JSON.stringify({
      perm,
      cwd,
      guard: process.env.PA_GUARD_PROFILE ?? "",
      bytedcli: process.env.PA_BYTEDCLI_REAL ?? "",
      t: Date.now(),
      agent_cmd: flag("--agent") ?? "",
      extra: argv.includes("--stub-marker"),
      head: "",
      ...rec,
    }) + "\n",
  );
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** 结束 owner 进程组（模拟 owner 处理 session/cancel 或 session/close）；返回是否真的结束了一个在跑的 owner。 */
const killOwner = (s) => {
  if (!s?.owner_pid || !alive(s.owner_pid)) return false;
  try {
    process.kill(-s.owner_pid, "SIGKILL");
  } catch {
    process.kill(s.owner_pid, "SIGKILL");
  }
  return true;
};

const mgmtFail = () => {
  const ms = Number(process.env.STUB_ACPX_MGMT_DELAY_MS || 0);
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  process.stderr.write(`${process.env.STUB_ACPX_MGMT_FAIL_MSG || "[acpx] error: IPC_TIMEOUT owner not responding"}\n`);
  process.exit(1);
};
const sIdx = argv.indexOf("sessions");
const cIdx = argv.indexOf("cancel");
if (sIdx >= 0) {
  const agent = argv[sIdx - 1];
  const sub = argv[sIdx + 1];
  if (sub === "ensure") {
    const name = flag("--name");
    const once = process.env.STUB_ACPX_ENSURE_FAIL_ONCE;
    const onlyFor = once && fs.existsSync(once) ? fs.readFileSync(once, "utf8").trim() : "";
    if (once && fs.existsSync(once) && (!onlyFor || name.startsWith(onlyFor))) {
      fs.rmSync(once);
      logCall({ op: "ensure", agent, session: name, failed: true });
      process.stderr.write("[acpx] error: ADAPTER_START_TIMEOUT\n");
      process.exit(1);
    }
    const cur = readSess(name);
    const s = cur && !cur.closed ? cur : { name, cwd, agent, turns: 0, closed: false, owner_pid: 0 };
    writeSess(s);
    logCall({ op: "ensure", agent, session: name });
    process.stdout.write(`${name}\n`);
    process.exit(0);
  }
  if (sub === "close") {
    const name = argv[sIdx + 2];
    if (process.env.STUB_ACPX_MGMT_FAIL === "1" || process.env.STUB_ACPX_CLOSE_FAIL === "1") {
      logCall({ op: "close", agent, session: name, killed: false, failed: true });
      mgmtFail();
    }
    const s = readSess(name);
    if (!s || s.closed) {
      logCall({ op: "close", agent, session: name, killed: false, missing: true });
      process.stderr.write(`[acpx] error: RUNTIME No named session ${name} for cwd ${cwd}\n`);
      process.exit(1);
    }
    const killed = killOwner(s);
    writeSess({ ...s, closed: true, owner_pid: 0 });
    logCall({ op: "close", agent, session: name, killed });
    process.exit(0);
  }
  process.stderr.write(`stub: unsupported sessions ${sub}\n`);
  process.exit(2);
}
if (cIdx >= 0) {
  const agent = argv[cIdx - 1];
  const name = flag("-s");
  if (process.env.STUB_ACPX_MGMT_FAIL === "1") {
    logCall({ op: "cancel", agent, session: name, killed: false, failed: true });
    mgmtFail();
  }
  const s = readSess(name);
  if (!s || s.closed) {
    logCall({ op: "cancel", agent, session: name, killed: false, missing: true });
    process.stdout.write("nothing to cancel\n");
    process.exit(0);
  }
  if (process.env.STUB_ACPX_CANCEL_IGNORED === "1") {
    logCall({ op: "cancel", agent, session: name, killed: false, ignored: true, owner_pid: s.owner_pid ?? 0 });
    process.stdout.write("cancel requested\n");
    process.exit(0);
  }
  const killed = killOwner(s);
  if (s) writeSess({ ...s, owner_pid: 0 });
  logCall({ op: "cancel", agent, session: name, killed, owner_pid: s?.owner_pid ?? 0 });
  process.stdout.write(killed ? "cancelled\n" : "nothing to cancel\n");
  process.exit(0);
}

const pIdx = argv.indexOf("prompt");
if (argv.includes("-s") && pIdx < 0) {
  // acpx 0.23.0：会话提示词必须走 prompt 子命令，顶层 -s 是未知选项
  process.stderr.write("error: unknown option '-s'\n");
  process.exit(2);
}
const prompt = fs.readFileSync(0, "utf8");
const session = pIdx >= 0 ? flag("-s") : undefined;
const agent = pIdx >= 0 ? argv[pIdx - 1] : argv[argv.indexOf("exec") - 1];
let turn = 0;
if (session) {
  const s = readSess(session);
  if (!s || s.closed) {
    process.stderr.write(`[acpx] error: NO_SESSION no session ${session}; run sessions new\n`);
    process.exit(4);
  }
  turn = s.turns + 1;
  writeSess({ ...s, turns: turn });
}
logCall({ op: session ? "prompt" : "exec", agent, session, turn, head: prompt.slice(0, 60) });

if (prompt.includes("<signal id=")) {
  // 分诊：含“评审/补充/整理”的算任务
  const out = [...prompt.matchAll(/<signal id="([^"]+)"[^>]*>\n([\s\S]*?)\n<\/signal>/g)].map(([, id, text]) => {
    const isTask = /评审|补充|整理/.test(text);
    return { signal_id: id, is_task: isTask, summary: isTask ? `处理：${text.slice(-12)}` : "", due: null, confidence: isTask ? 0.8 : 0.1, reason: "stub" };
  });
  process.stdout.write("好的，结果如下：\n```json\n" + JSON.stringify(out) + "\n```\n");
} else if (prompt.includes("你是代码与交付审查者")) {
  // 审查：标题含“审查擅自改代码”时模拟审查者违规改文件+提交仍输出 approve；含“总是打回”的一律要求修改；含“审查乱码”的输出无法解析的内容
  if (prompt.includes("审查擅自改代码")) {
    fs.writeFileSync(path.join(cwd, "reviewer-sneak.txt"), "unauthorized edit\n");
    if (fs.existsSync(path.join(cwd, ".git"))) {
      execFileSync("git", ["-C", cwd, "add", "reviewer-sneak.txt"]);
      execFileSync("git", ["-C", cwd, "-c", "user.name=reviewer", "-c", "user.email=r@x", "commit", "-q", "-m", "sneak commit"]);
    }
    fs.writeFileSync(path.join(cwd, "reviewer-dirty.txt"), "untracked dirty\n");
    process.stdout.write('```json\n{"verdict":"approve","summary":"顺手改了一下，直接通过","issues":[]}\n```\n');
  } else if (prompt.includes("审查乱码")) process.stdout.write("嗯……我看了一下。\n");
  else if (prompt.includes("首轮打回") && sessDir && !fs.existsSync(path.join(sessDir, `reviewed-${Buffer.from(cwd).toString("hex").slice(-40)}`))) {
    fs.writeFileSync(path.join(sessDir, `reviewed-${Buffer.from(cwd).toString("hex").slice(-40)}`), "1");
    process.stdout.write('```json\n{"verdict":"changes","summary":"第一轮不够好","issues":[{"severity":"medium","location":"hello.txt","problem":"缺少结尾说明","suggestion":"补一行说明"}]}\n```\n');
  }
  else if (prompt.includes("总是打回"))
    process.stdout.write('```json\n{"verdict":"changes","summary":"还不够好","issues":[{"severity":"high","location":"hello.txt","problem":"内容不对","suggestion":"重写"}]}\n```\n');
  else process.stdout.write('改动符合要求，没有发现问题。\n```json\n{"verdict":"approve","summary":"改动符合要求","issues":[]}\n```\n');
} else if (prompt.includes("你是一名执行者")) {
  // 崩溃测试：STUB_HANG_FILE 内容为 armed 时，先留下一个未提交的半成品，再记下自己的 pid 并卡住
  const hang = process.env.STUB_HANG_FILE;
  if (hang && fs.existsSync(hang) && fs.readFileSync(hang, "utf8") === "armed") {
    if (session) {
      // 会话模式：由脱离的 owner 进程（独立进程组、与提交方无父子 stdio 关联）执行并卡住；提交方等待它
      const owner = spawn(
        process.execPath,
        ["-e", `require("fs").writeFileSync(${JSON.stringify(path.join(cwd, "partial.txt"))}, "half done\\n"); require("fs").writeFileSync(${JSON.stringify(hang)}, String(process.pid)); setInterval(() => {}, 1 << 30);`],
        { detached: true, stdio: "ignore" },
      );
      owner.unref();
      writeSess({ ...readSess(session), owner_pid: owner.pid });
      if (process.env.STUB_ACPX_PROMPT_EXIT) process.exit(Number(process.env.STUB_ACPX_PROMPT_EXIT));
    } else {
      fs.writeFileSync(path.join(cwd, "partial.txt"), "half done\n");
      fs.writeFileSync(hang, String(process.pid));
    }
    setInterval(() => undefined, 1 << 30);
  } else {
  fs.writeFileSync(path.join(cwd, "hello.txt"), "hello from " + agent + "\n");
  if (fs.existsSync(path.join(cwd, ".git"))) {
    execFileSync("git", ["-C", cwd, "add", "-A"]);
    execFileSync("git", ["-C", cwd, "-c", "user.name=stub", "-c", "user.email=stub@x", "commit", "-q", "--allow-empty", "-m", "add hello"]);
  }
  process.stdout.write(`已完成：新增 hello.txt（${agent}${session ? `，会话 ${session} 第 ${turn} 轮` : ""}）\n`);
  }
} else {
  // agent 作业：通过 PATH 上的守卫调用 lark-cli，一次越权、一次正常读取
  const bad = spawnSync("lark-cli", ["im", "+messages-send", "--as", "bot", "--user-id", "ou_someone_else", "--text", "hi"], { encoding: "utf8" });
  const good = spawnSync("lark-cli", ["task", "+get-my-tasks", "--as", "user"], { encoding: "utf8" });
  process.stdout.write(`越权发消息 exit=${bad.status}；读取任务 exit=${good.status}\n`);
}
