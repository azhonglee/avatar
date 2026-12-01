import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createApp, initApp } from "../src/app.ts";
import { KnowledgeBase } from "../src/board.ts";
import { loadConfig, ROOT } from "../src/config.ts";
import { parseEventStderr } from "../src/events.ts";
import { decide } from "../src/guard.ts";
import {
  assertStrictNoToolsHarness,
  deleteDoubaoSession,
  extractDoubaoSessionId,
  inspectCodexSandbox,
  renameDoubaoSession,
  resolveBin,
  resolveOptionalBin,
  runHarness,
} from "../src/harness.ts";
import { extractOwnerOpenId, Lark, LarkError } from "../src/lark.ts";
import { Store } from "../src/store.ts";
import { endOfLocalDay } from "../src/workflows/brief.ts";
import {
  Dispatcher,
  decideRound,
  gitWorktreeSnapshot,
  parseHarness,
  parseRepo,
  parseReview,
  pickReviewer,
  planReconcile,
  rollbackReviewerMutation,
  type CheckResult,
  type DispatchPayload,
} from "../src/workflows/dispatch.ts";
import type { Board } from "../src/board.ts";
import { Ledger } from "../src/ledger.ts";
import { parseVerdicts } from "../src/workflows/triage.ts";
import { deepFind, findItems, isoWithOffset, render, truncateLine } from "../src/util.ts";

const OWNER = "ou_owner";
const allow = (argv: string[], p: "none" | "readonly" | "agent" = "agent") => decide(argv, p, OWNER).allow;

test("守卫：读操作放行，危险/越权操作拒绝", () => {
  assert.equal(allow(["task", "+get-my-tasks", "--as", "user"]), true);
  assert.equal(allow(["im", "+messages-search", "--query", "x"]), true);
  assert.equal(allow(["task", "tasks", "get", "--params", "{}"]), true);
  assert.equal(allow(["task", "+tasklist-search", "--query", "x"]), true);
  assert.equal(allow(["skills", "read", "lark-task"], "none"), true);
  assert.equal(allow(["task", "+create", "--help"], "none"), true);

  assert.equal(allow(["task", "+get-my-tasks"], "none"), false);
  assert.equal(allow(["task", "+create", "--summary", "x"], "readonly"), false);
  assert.equal(allow(["auth", "login"]), false);
  assert.equal(allow(["wiki", "+node-delete", "--node-token", "x"]), false);
  assert.equal(allow(["drive", "+delete", "--file-token", "x"]), false);
  assert.equal(allow(["docs", "+history-revert"]), false);
  assert.equal(allow(["im", "+chat-create", "--name", "x"]), false);
  assert.equal(allow(["drive", "+add-comment", "--url", "x"]), false);
  assert.equal(allow(["task", "sections", "create", "--data", "{}"]), false);
});

test("守卫：写操作白名单与消息/指派限制", () => {
  assert.equal(allow(["docs", "+create", "--title", "x"]), true);
  assert.equal(allow(["task", "+create", "--summary", "x", "--assignee", OWNER]), true);
  assert.equal(allow(["task", "+create", "--summary", "x", "--assignee", "ou_other"]), false);
  assert.equal(allow(["im", "+messages-send", "--as", "bot", "--user-id", OWNER, "--text", "hi"]), true);
  assert.equal(allow(["im", "+messages-send", "--as", "bot", "--user-id=ou_other", "--text", "hi"]), false);
  assert.equal(allow(["im", "+messages-send", "--as", "user", "--user-id", OWNER, "--text", "hi"]), false);
  assert.equal(allow(["im", "+messages-send", "--as", "bot", "--chat-id", "oc_x", "--text", "hi"]), false);
  assert.equal(allow(["im", "+messages-send", "--chat-id", "oc_x", "--dry-run"]), true);
});

test("分诊：从带说明文字和代码块的回复里解析 JSON", () => {
  const v = parseVerdicts('结果：\n```json\n[{"signal_id":"msg:1","is_task":true,"summary":"评审预算","due":null,"confidence":0.8,"reason":"明确请求"}]\n```');
  assert.equal(v.length, 1);
  assert.equal(v[0].summary, "评审预算");
  assert.throws(() => parseVerdicts("没有 JSON"));
  assert.throws(() => parseVerdicts('[{"signal_id":1}]'));
});

test("派单：解析 harness、仓库和审查结论", () => {
  const t = (summary: string, description = "") => ({ guid: "g", summary, description, dueMs: null, url: "" });
  const known = ["claude", "codex", "dsh"];
  assert.equal(parseHarness(t("[codex] 修 bug"), known), "codex");
  assert.equal(parseHarness(t("修 bug", "harness: dsh"), known), "dsh");
  assert.equal(parseHarness(t("[unknown] 修 bug"), known), undefined);
  assert.equal(parseRepo(t("x", "背景\nrepo: web\n")), "web");
  assert.equal(parseRepo(t("x", "没有仓库")), undefined);
  assert.equal(pickReviewer({ brain: "claude", reviewer: "codex" }, "claude"), "codex");
  assert.equal(pickReviewer({ brain: "claude", reviewer: "codex" }, "codex"), "claude");
  assert.equal(pickReviewer({ brain: "codex", reviewer: "codex" }, "codex"), "");
  assert.equal(pickReviewer({ brain: "claude", reviewer: "" }, "codex"), "");
});

test("工具函数", () => {
  assert.match(isoWithOffset(new Date()), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
  assert.equal(render("a{{x}}b{{y}}", { x: "1" }), "a1b");
  assert.equal(deepFind({ a: { b: [{ guid: "g1" }] } }, "guid"), "g1");
  assert.deepEqual(findItems({ data: { items: [{ guid: 1 }, { guid: 2 }] } }, "guid").length, 2);
  // 2026-11-19 10:00 北京时间 → 当天 23:59:59.999 北京时间
  const ms = Date.parse("2026-11-19T10:00:00+08:00");
  assert.equal(endOfLocalDay(ms, "Asia/Shanghai"), Date.parse("2026-11-19T23:59:59.999+08:00"));
});

test("审查结论：结构化 JSON 优先，兼容格式只认最后一行，解析不了是故障而不是打回", () => {
  const json = parseReview('看完了。\n```json\n{"verdict":"Changes","summary":"有 bug","issues":[{"severity":"high","location":"a.ts:3","problem":"空指针"}]}\n```');
  assert.equal(json?.verdict, "changes");
  assert.equal(json?.issues[0].location, "a.ts:3");
  assert.equal(parseReview('{"verdict":"approve","summary":"ok"}')?.verdict, "approve");
  // 多个 JSON 块：以最后一个为准
  assert.equal(parseReview('```json\n{"verdict":"approve"}\n```\n更正：\n```json\n{"verdict":"changes"}\n```')?.verdict, "changes");
  assert.equal(parseReview("很好\nVERDICT: APPROVE")?.verdict, "approve");
  assert.equal(parseReview("有问题\nVERDICT: CHANGES")?.verdict, "changes");
  // 正文里提到 APPROVE 字样，但最后一行是 CHANGES：不能误判为通过
  assert.equal(parseReview("如果修好了我会给 VERDICT: APPROVE\n但现在：\nVERDICT: CHANGES")?.verdict, "changes");
  assert.equal(parseReview("如果修好了我会给 VERDICT: APPROVE，现在还不行"), undefined);
  assert.equal(parseReview("忘了写结论"), undefined);
  assert.equal(parseReview('{"verdict":"maybe"}'), undefined);
});

test("验收关卡：故障≠打回，返工耗尽进人工，无校验按策略", () => {
  const c = (status: CheckResult["status"]): CheckResult => ({ kind: "review", name: "r", status, detail: "" });
  assert.deepEqual(decideRound(1, 2, [c("pass")], "needs_human"), { next: "accept", reason: "passed" });
  assert.deepEqual(decideRound(1, 2, [c("fail")], "needs_human"), { next: "rework", reason: "checks_failed" });
  assert.deepEqual(decideRound(2, 2, [c("fail")], "needs_human"), { next: "needs_human", reason: "rejected" });
  assert.deepEqual(decideRound(1, 2, [c("error")], "needs_human"), { next: "needs_human", reason: "verifier_error" });
  assert.deepEqual(decideRound(1, 2, [c("pass"), c("error")], "needs_human"), { next: "needs_human", reason: "verifier_error" });
  assert.deepEqual(decideRound(1, 1, [], "needs_human"), { next: "needs_human", reason: "unverified" });
  assert.deepEqual(decideRound(1, 1, [], "review"), { next: "unverified", reason: "unverified" });
});

test("对账计划：新卡片入队；再派与取消只给出候选，飞书没跟上时不误判", () => {
  const latest = new Map([
    ["running_ok", { id: "w1", terminal: false, pendingEffects: 0 }],
    ["moved_away", { id: "w2", terminal: false, pendingEffects: 0 }],
    ["redo", { id: "w3", terminal: true, pendingEffects: 0 }],
    ["finishing", { id: "w4", terminal: true, pendingEffects: 2 }],
    ["queued_not_moved_yet", { id: "w5", terminal: false, pendingEffects: 1 }],
  ]);
  const plan = planReconcile({
    cards: [
      { guid: "new", section: "dispatch" },
      { guid: "running_ok", section: "running" },
      { guid: "redo", section: "dispatch" },
      { guid: "finishing", section: "dispatch" },
      { guid: "queued_not_moved_yet", section: "dispatch" },
    ],
    latest,
  });
  assert.deepEqual(plan.enqueue, ["new"], "从没派过的新卡片直接入队");
  assert.deepEqual(plan.redo, ["redo"], "再派要先按 ID 核实");
  assert.deepEqual(plan.suspects, ["w2"], "两列都没看到只是候选，要按 ID 核实才取消");
});

test("lark authStatus 与 initApp：兼容新版裸 JSON（openId）和旧版信封格式，失败时报错", async () => {
  assert.equal(
    extractOwnerOpenId({ identities: { bot: { openId: "ou_bot" }, user: { openId: "ou_user_1", userName: "张三" } } }),
    "ou_user_1",
  );
  assert.equal(extractOwnerOpenId({ identity: "user", user: { open_id: "ou_old" } }), "ou_old");
  assert.equal(extractOwnerOpenId({ user_open_id: "ou_legacy" }), "ou_legacy");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-auth-"));
  try {
    const outFile = path.join(tmp, "out.json");
    const codeFile = path.join(tmp, "code.txt");
    const fakeLark = path.join(tmp, "fake-lark");
    fs.writeFileSync(
      fakeLark,
      `#!/usr/bin/env node\nconst fs = require("node:fs");\nprocess.stdout.write(fs.readFileSync(${JSON.stringify(outFile)}, "utf8"));\nprocess.exit(Number(fs.readFileSync(${JSON.stringify(codeFile)}, "utf8")));\n`,
      { mode: 0o755 },
    );
    const cfgFile = path.join(tmp, "config.yaml");
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        data_dir: path.join(tmp, "data"),
        bins: { lark: fakeLark },
        harnesses: { cx: { type: "codex-exec", cmd: "codex" } },
        roles: { brain: "cx" },
        cards: { enabled: false },
        context: { enabled: false },
      }),
    );

    // 1. 新版 lark-cli：裸 JSON，无 ok/data 信封，字段为 identities.user.openId
    fs.writeFileSync(
      outFile,
      JSON.stringify({
        appId: "cli_test",
        identities: {
          bot: { status: "ready", available: true, message: "Bot identity: ready" },
          user: { status: "ready", available: true, openId: "ou_bare_123", userName: "李迎忠" },
        },
        identity: "user",
      }),
    );
    fs.writeFileSync(codeFile, "0");
    const app = createApp(loadConfig(cfgFile));
    app.board.init = async () => undefined;
    app.kb.init = async () => undefined;
    await initApp(app);
    assert.equal(app.cfg.owner.open_id, "ou_bare_123");
    assert.equal(app.store.get("owner.open_id"), "ou_bare_123");
    app.store.db.close();

    // 2. 旧版信封格式
    const lark = new Lark(loadConfig(cfgFile));
    fs.writeFileSync(outFile, JSON.stringify({ ok: true, data: { identity: "user", user: { open_id: "ou_env_456" } } }));
    assert.equal(extractOwnerOpenId(await lark.authStatus()), "ou_env_456");

    // 3. 失败返回（ok: false 或退出码非 0）
    fs.writeFileSync(outFile, JSON.stringify({ ok: false, error: { message: "未登录" } }));
    await assert.rejects(() => lark.authStatus(), /未登录/);
    fs.writeFileSync(outFile, JSON.stringify({ message: "token invalid" }));
    fs.writeFileSync(codeFile, "1");
    await assert.rejects(() => lark.authStatus(), /token invalid/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("KnowledgeBase.init：建空间无权限自动回退到我的文档库（建根节点并幂等）；支持 space_id 与 enabled=false", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-kb-"));
  const makeCfg = (kb: Record<string, unknown> = {}) => {
    const f = path.join(tmp, `cfg-${Math.random().toString(36).slice(2)}.yaml`);
    fs.writeFileSync(
      f,
      JSON.stringify({
        data_dir: path.join(tmp, `data-${Math.random().toString(36).slice(2)}`),
        harnesses: { cx: { type: "codex-exec", cmd: "codex" } },
        roles: { brain: "cx" },
        kb: { space_name: "个人知识库", nodes: ["00 Inbox", "项目"], ...kb },
      }),
    );
    return loadConfig(f);
  };
  try {
    // 1. +space-create 无权限 → 回退到 my_library，建根节点和子节点，二次运行幂等
    const cfg1 = makeCfg();
    const store1 = new Store(cfg1.dataDir);
    const calls1: string[][] = [];
    const createdNodes: { space: string; parent: string; title: string; token: string }[] = [];
    const fakeLark1 = {
      async run(args: string[]) {
        calls1.push(args);
        const cmd = `${args[0]} ${args[1]}`;
        const flag = (k: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : "");
        if (cmd === "wiki +space-list") return { spaces: [] };
        if (cmd === "wiki +space-create") throw new LarkError("lark-cli wiki +space-create 失败：user lacks permission for the requested resource", 1);
        if (cmd === "wiki spaces") return { space: { space_id: "7319320097204846595", space_type: "my_library" } };
        if (cmd === "wiki +node-list") {
          const sp = flag("--space-id");
          const parent = flag("--parent-node-token");
          return { nodes: createdNodes.filter((n) => n.space === sp && n.parent === parent).map((n) => ({ node_token: n.token, title: n.title })) };
        }
        if (cmd === "wiki +node-create") {
          const title = flag("--title");
          const token = `nd_${createdNodes.length + 1}_${title}`;
          createdNodes.push({ space: flag("--space-id"), parent: flag("--parent-node-token"), title, token });
          return { node: { node_token: token, title } };
        }
        throw new Error(`unexpected: ${args.join(" ")}`);
      },
    } as unknown as Lark;

    const kb1 = new KnowledgeBase(cfg1, fakeLark1, store1);
    await kb1.init();
    assert.equal(store1.get("kb.space"), "7319320097204846595");
    assert.equal(store1.get("kb.space_mode"), "my_library");
    const root = store1.get("kb.root")!;
    assert.ok(root.startsWith("nd_1_个人知识库"));
    assert.equal(createdNodes.length, 3);
    assert.equal(createdNodes[1].parent, root);
    assert.equal(createdNodes[2].parent, root);
    assert.ok(calls1[0].includes("--page-all"), "+space-list 带 --page-all");

    const before = calls1.length;
    await kb1.init();
    assert.equal(createdNodes.length, 3, "幂等：不重复建根节点和子节点");
    assert.equal(calls1.slice(before).length, 1, "只做一次 +node-list 检查");
    store1.db.close();

    // 2. kb.space_id = "sp_custom"：直接用指定空间，不建额外根节点
    const cfg2 = makeCfg({ space_id: "sp_custom" });
    const store2 = new Store(cfg2.dataDir);
    const calls2: string[][] = [];
    const fakeLark2 = {
      async run(args: string[]) {
        calls2.push(args);
        if (args[1] === "+node-list") return { nodes: [] };
        if (args[1] === "+node-create") return { node: { node_token: `t_${args[args.indexOf("--title") + 1]}` } };
        throw new Error(`unexpected: ${args.join(" ")}`);
      },
    } as unknown as Lark;
    await new KnowledgeBase(cfg2, fakeLark2, store2).init();
    assert.equal(store2.get("kb.space"), "sp_custom");
    assert.equal(store2.get("kb.root"), "");
    assert.ok(calls2.every((c) => !c.includes("--parent-node-token")));
    store2.db.close();

    // 3. kb.enabled = false：跳过不调飞书
    const cfg3 = makeCfg({ enabled: false });
    const store3 = new Store(cfg3.dataDir);
    await new KnowledgeBase(cfg3, { async run() { throw new Error("should not call"); } } as unknown as Lark, store3).init();
    assert.equal(store3.get("kb.space"), undefined);
    store3.db.close();

    // 4. 非权限类错误（如网络故障）仍抛出，不静默回退
    const cfg4 = makeCfg();
    const store4 = new Store(cfg4.dataDir);
    const fakeLark4 = {
      async run(args: string[]) {
        if (args[1] === "+space-list") return { spaces: [] };
        throw new LarkError("lark-cli wiki +space-create 失败：network timeout", 1);
      },
    } as unknown as Lark;
    await assert.rejects(() => new KnowledgeBase(cfg4, fakeLark4, store4).init(), /network timeout/);
    store4.db.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseEventStderr：解析多行 JSON 错误信封（含 message / hint / subtype），普通文本回退最后一行", () => {
  const jsonLines = [
    "[event] connecting...",
    "{",
    '  "ok": false,',
    '  "identity": "user",',
    '  "error": {',
    '    "type": "validation",',
    '    "subtype": "failed_precondition",',
    '    "message": "EventKey task.task.update_user_access_v2 requires event types not subscribed in console",',
    '    "hint": "subscribe these event types by scanning: https://open.feishu.cn/page/launcher?clientID=cli_x"',
    "  }",
    "}",
  ];
  assert.deepEqual(parseEventStderr(jsonLines), {
    message: "EventKey task.task.update_user_access_v2 requires event types not subscribed in console",
    hint: "subscribe these event types by scanning: https://open.feishu.cn/page/launcher?clientID=cli_x",
    subtype: "failed_precondition",
  });
  assert.deepEqual(parseEventStderr(["line 1", "  connection reset by peer  ", ""]), {
    message: "connection reset by peer",
  });
  assert.deepEqual(parseEventStderr([]), { message: "" });
});

test("doubao-cli harness：传 -C / --permission-mode / -p -，关闭更新检查并接入飞书守卫 PATH", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-doubao-"));
  try {
    const fake = path.join(tmp, "fake-doubao");
    fs.writeFileSync(
      fake,
      `#!/usr/bin/env node
const fs = require("node:fs");
const input = fs.readFileSync(0, "utf8");
process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), input, noUpdate: process.env.DOUBAO_CLI_NO_UPDATE_CHECK, guard: process.env.PA_GUARD_PROFILE }));
`,
      { mode: 0o755 },
    );
    const cfgFile = path.join(tmp, "config.yaml");
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        data_dir: path.join(tmp, "data"),
        owner: { open_id: "ou_owner" },
        harnesses: {
          doubao: { type: "doubao-cli", cmd: fake, model: "5", extraArgs: ["--effort", "medium"] },
          doubaoBypass: { type: "doubao-cli", cmd: fake, extraArgs: ["--dangerously-bypass-approvals-and-sandbox"] },
        },
        roles: { brain: "doubao" },
      }),
    );
    const cfg = loadConfig(cfgFile);
    const cwd = path.join(tmp, "work");
    const r = await runHarness(cfg, {
      harness: "doubao",
      prompt: "你好豆包",
      cwd,
      tools: "write",
      lark: "agent",
      timeoutSec: 30,
      logFile: path.join(tmp, "run1.log"),
    });
    assert.equal(r.ok, true);
    const got = JSON.parse(r.text) as { argv: string[]; input: string; noUpdate: string; guard: string };
    assert.deepEqual(got.argv, ["-C", cwd, "--permission-mode", "always_allow", "--model", "5", "--effort", "medium", "-p", "-"]);
    assert.equal(got.input, "你好豆包");
    assert.equal(got.noUpdate, "1");
    assert.equal(got.guard, "agent");

    const rNone = await runHarness(cfg, {
      harness: "doubao",
      prompt: "只读",
      cwd,
      tools: "none",
      lark: "none",
      timeoutSec: 30,
      logFile: path.join(tmp, "run2.log"),
    });
    assert.ok(JSON.parse(rNone.text).argv.includes("ask_always"));

    // extraArgs 显式带互斥权限参数时不重复追加 --permission-mode
    const rBypass = await runHarness(cfg, {
      harness: "doubaoBypass",
      prompt: "bypass",
      cwd,
      tools: "write",
      lark: "none",
      timeoutSec: 30,
      logFile: path.join(tmp, "run3.log"),
    });
    assert.ok(!JSON.parse(rBypass.text).argv.includes("--permission-mode"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("doubao-cli 无痕清理：自动提取 session_id 并执行 delete --yes；ephemeral=false / --resume / -c 不删；清理失败不影响主结果", async () => {
  assert.equal(extractDoubaoSessionId('noise\n{"type":"session","session_id":"38457386319456770"}\n'), "38457386319456770");
  assert.equal(
    extractDoubaoSessionId('{"type":"session","session_id":"real_startup_sid"}\ntool stderr: {"type":"session","session_id":"spoofed_tail_sid"}\n{"type":"session","session_id":"spoofed_tail_sid"}\n'),
    "real_startup_sid",
    "正序取启动阶段首条 session_id，防止工具输出伪造尾部 JSON 删错他人会话",
  );
  assert.equal(extractDoubaoSessionId('{"type":"session","session_id":"--all"}\n'), undefined, "拒绝连字符开头防参数注入");
  assert.equal(extractDoubaoSessionId('{"type":"other","session_id":"123"}\n'), undefined);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-doubao-ephemeral-"));
  try {
    const deleteLog = path.join(tmp, "deleted.log");
    const fake = path.join(tmp, "fake-doubao");
    fs.writeFileSync(
      fake,
      `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
if (argv[0] === "delete") {
  const stdinIsSocket = fs.fstatSync(0).isSocket();
  if (stdinIsSocket) {
    process.stderr.write("stdin must be a terminal, pipe or regular file\\n");
    process.exit(1);
  }
  fs.appendFileSync(${JSON.stringify(deleteLog)}, JSON.stringify({ argv, noUpdate: process.env.DOUBAO_CLI_NO_UPDATE_CHECK, leaked: process.env.PA_FEISHU_WEB_KEY || "", stdinIsSocket }) + "\\n");
  if (argv[1] === "sess_fail_del") {
    process.stderr.write("delete failed\\n");
    process.exit(1);
  }
  process.exit(0);
}
const input = fs.readFileSync(0, "utf8");
const sid = input.includes("FAIL_DEL") ? "sess_fail_del" : input.includes("MAIN_ERR") ? "sess_orphan" : "sess_ephemeral_1";
process.stderr.write(JSON.stringify({ type: "session", session_id: sid }) + "\\n");
if (input.includes("SPOOF_TAIL")) {
  process.stderr.write(JSON.stringify({ type: "session", session_id: "victim_other_session" }) + "\\n");
}
if (input.includes("MAIN_ERR")) {
  process.exit(2);
}
process.stdout.write("OK:" + sid);
`,
      { mode: 0o755 },
    );
    const cfgFile = path.join(tmp, "config.yaml");
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        data_dir: path.join(tmp, "data"),
        owner: { open_id: "ou_owner" },
        harnesses: {
          doubaoDefault: { type: "doubao-cli", cmd: fake },
          doubaoKeep: { type: "doubao-cli", cmd: fake, ephemeral: false },
          doubaoResume: { type: "doubao-cli", cmd: fake, ephemeral: true, extraArgs: ["--resume", "existing_sess"] },
          doubaoCont: { type: "doubao-cli", cmd: fake, extraArgs: ["-c"] },
        },
        roles: { brain: "doubaoDefault" },
      }),
    );
    const cfg = loadConfig(cfgFile);
    const cwd = path.join(tmp, "work");
    const readDeletes = () =>
      fs.existsSync(deleteLog)
        ? fs.readFileSync(deleteLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { argv: string[]; noUpdate: string; leaked: string })
        : [];

    const prevKey = process.env.PA_FEISHU_WEB_KEY;
    process.env.PA_FEISHU_WEB_KEY = "secret-must-not-leak";
    try {
      // 1) 默认 ephemeral=true：执行结束后自动删会话，stdin 非 socket，不泄漏凭据，且忽略尾部伪造 session_id
      const log1 = path.join(tmp, "r1.log");
      const r1 = await runHarness(cfg, { harness: "doubaoDefault", prompt: "hello SPOOF_TAIL", cwd, tools: "write", lark: "agent", timeoutSec: 30, logFile: log1 });
      assert.equal(r1.ok, true);
      assert.equal(r1.text, "OK:sess_ephemeral_1");
      assert.equal(readDeletes().length, 1);
      assert.deepEqual(readDeletes()[0].argv, ["delete", "sess_ephemeral_1", "--yes"]);
      assert.equal(readDeletes()[0].noUpdate, "1");
      assert.equal(readDeletes()[0].leaked, "");
      assert.match(fs.readFileSync(log1, "utf8"), /cleanup=deleted:sess_ephemeral_1/);

      // 2) ephemeral=false / --resume / -c：绝不删除会话
      await runHarness(cfg, { harness: "doubaoKeep", prompt: "keep", cwd, tools: "write", lark: "none", timeoutSec: 30, logFile: path.join(tmp, "r2.log") });
      await runHarness(cfg, { harness: "doubaoResume", prompt: "resume", cwd, tools: "write", lark: "none", timeoutSec: 30, logFile: path.join(tmp, "r3.log") });
      await runHarness(cfg, { harness: "doubaoCont", prompt: "cont", cwd, tools: "write", lark: "none", timeoutSec: 30, logFile: path.join(tmp, "r4.log") });
      assert.equal(readDeletes().length, 1, "ephemeral=false 与续接会话不得调用 delete");

      // 3) 清理命令失败不影响主结果
      const log5 = path.join(tmp, "r5.log");
      const r5 = await runHarness(cfg, { harness: "doubaoDefault", prompt: "FAIL_DEL", cwd, tools: "write", lark: "none", timeoutSec: 30, logFile: log5 });
      assert.equal(r5.ok, true);
      assert.equal(r5.text, "OK:sess_fail_del");
      assert.match(fs.readFileSync(log5, "utf8"), /cleanup=failed:sess_fail_del/);

      // 4) 主命令非 0 退出后仍清理孤儿临时会话
      const r6 = await runHarness(cfg, { harness: "doubaoDefault", prompt: "MAIN_ERR", cwd, tools: "write", lark: "none", timeoutSec: 30, logFile: path.join(tmp, "r6.log") });
      assert.equal(r6.ok, false);
      assert.ok(readDeletes().some((d) => d.argv[1] === "sess_orphan"), "失败残留的临时会话也应清理");
    } finally {
      if (prevKey === undefined) delete process.env.PA_FEISHU_WEB_KEY;
      else process.env.PA_FEISHU_WEB_KEY = prevKey;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("doubao-cli 滚动会话原语：keepSession / resumeSessionId / exposePaConfig / renameDoubaoSession / deleteDoubaoSession", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-doubao-rolling-"));
  try {
    const mgmtLog = path.join(tmp, "mgmt.log");
    const fake = path.join(tmp, "fake-doubao");
    fs.writeFileSync(
      fake,
      `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
if (argv[0] === "rename" || argv[0] === "delete") {
  const stdinIsSocket = fs.fstatSync(0).isSocket();
  if (stdinIsSocket) {
    process.stderr.write("stdin must be a terminal, pipe or regular file\\n");
    process.exit(1);
  }
  fs.appendFileSync(${JSON.stringify(mgmtLog)}, JSON.stringify({ cmd: argv[0], argv, noUpdate: process.env.DOUBAO_CLI_NO_UPDATE_CHECK, leaked: process.env.PA_FEISHU_WEB_KEY || "", paConfig: process.env.PA_CONFIG ?? null, proxy: process.env.TEST_EXPANDED ?? "" }) + "\\n");
  process.exit(0);
}
const input = fs.readFileSync(0, "utf8");
const ri = argv.indexOf("--resume");
const sid = ri >= 0 ? argv[ri + 1] : "sess_created_1";
process.stderr.write(JSON.stringify({ type: "session", session_id: sid }) + "\\n");
process.stdout.write(JSON.stringify({ argv, input, paConfig: process.env.PA_CONFIG ?? null, pathEnv: process.env.PATH ?? "" }));
`,
      { mode: 0o755 },
    );
    const cfgFile = path.join(tmp, "config.yaml");
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        data_dir: path.join(tmp, "data"),
        owner: { open_id: "ou_owner" },
        harnesses: { doubao: { type: "doubao-cli", cmd: fake, env: { TEST_EXPANDED: "${TEST_SRC_VAL}" } } },
        roles: { brain: "doubao" },
      }),
    );
    const cfg = loadConfig(cfgFile);
    const cwd = path.join(tmp, "work");
    const readMgmt = () =>
      fs.existsSync(mgmtLog)
        ? fs.readFileSync(mgmtLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { cmd: string; argv: string[]; noUpdate: string; leaked: string; paConfig: string | null; proxy: string })
        : [];

    const prevKey = process.env.PA_FEISHU_WEB_KEY;
    const prevCfg = process.env.PA_CONFIG;
    const prevSrc = process.env.TEST_SRC_VAL;
    const prevPath = process.env.PATH;
    const brainBinDir = path.join(ROOT, "bin", "brain");
    process.env.PA_FEISHU_WEB_KEY = "secret-must-not-leak";
    process.env.PA_CONFIG = "/host/should-not-leak.yaml";
    process.env.TEST_SRC_VAL = "expanded-ok";
    process.env.PATH = `${brainBinDir}${path.delimiter}${prevPath ?? ""}`;
    try {
      // 1) keepSession=true 不自动 delete，且默认剥离 PA_CONFIG 与宿主 PATH 中混入的 bin/brain
      const r1 = await runHarness(cfg, {
        harness: "doubao",
        prompt: "turn 1",
        cwd,
        tools: "write",
        lark: "agent",
        timeoutSec: 30,
        logFile: path.join(tmp, "t1.log"),
        keepSession: true,
      });
      assert.equal(r1.ok, true);
      assert.equal(r1.sessionId, "sess_created_1");
      const out1 = JSON.parse(r1.text) as { paConfig: string | null; pathEnv: string };
      assert.equal(out1.paConfig, null, "默认不得透传宿主 PA_CONFIG");
      assert.ok(
        !out1.pathEnv.split(path.delimiter).includes(brainBinDir),
        "exposePaConfig=false 时必须从继承的 PATH 中主动剥离 bin/brain",
      );
      assert.equal(readMgmt().length, 0, "keepSession=true 不得自动删除云端会话");

      // 2) resumeSessionId + exposePaConfig=true：传 --resume 且暴露当前实例 cfg.file 与 bin/brain（不重复）
      const r2 = await runHarness(cfg, {
        harness: "doubao",
        prompt: "turn 2",
        cwd,
        tools: "write",
        lark: "agent",
        timeoutSec: 30,
        logFile: path.join(tmp, "t2.log"),
        resumeSessionId: "sess_created_1",
        keepSession: true,
        exposePaConfig: true,
      });
      assert.equal(r2.ok, true);
      assert.equal(r2.sessionId, "sess_created_1");
      const out2 = JSON.parse(r2.text) as { argv: string[]; paConfig: string | null; pathEnv: string };
      const ri = out2.argv.indexOf("--resume");
      assert.ok(ri >= 0 && out2.argv[ri + 1] === "sess_created_1");
      assert.equal(out2.paConfig, cfgFile);
      assert.equal(
        out2.pathEnv.split(path.delimiter).filter((d) => d === brainBinDir).length,
        1,
        "exposePaConfig=true 时应注入且仅注入一次 bin/brain",
      );
      assert.equal(readMgmt().length, 0);

      // 3) renameDoubaoSession & deleteDoubaoSession（stdin 非 socket、剥离敏感 env、拒绝非法 ID）
      assert.equal(await renameDoubaoSession(cfg, "doubao", "sess_created_1", "Avatar · 测试项目\n多行"), true);
      assert.equal(await renameDoubaoSession(cfg, "doubao", "--bad-id", "x"), false);
      const delBad = await deleteDoubaoSession(cfg, "doubao", "--all");
      assert.equal(delBad.ok, false);
      const delOk = await deleteDoubaoSession(cfg, "doubao", "sess_created_1");
      assert.equal(delOk.ok, true);

      const logs = readMgmt();
      assert.equal(logs.length, 2);
      assert.deepEqual(logs[0].argv, ["rename", "sess_created_1", "Avatar · 测试项目 多行"]);
      assert.equal(logs[0].noUpdate, "1");
      assert.equal(logs[0].leaked, "");
      assert.equal(logs[0].paConfig, null, "管理子命令不得透传宿主 PA_CONFIG");
      assert.equal(logs[0].proxy, "expanded-ok", "管理子命令应对 harness.env 展开 ${VAR}");
      assert.deepEqual(logs[1].argv, ["delete", "sess_created_1", "--yes"]);
      assert.equal(logs[1].noUpdate, "1");
      assert.equal(logs[1].leaked, "");
      assert.equal(logs[1].paConfig, null);
      assert.equal(logs[1].proxy, "expanded-ok");
    } finally {
      if (prevKey === undefined) delete process.env.PA_FEISHU_WEB_KEY;
      else process.env.PA_FEISHU_WEB_KEY = prevKey;
      if (prevCfg === undefined) delete process.env.PA_CONFIG;
      else process.env.PA_CONFIG = prevCfg;
      if (prevSrc === undefined) delete process.env.TEST_SRC_VAL;
      else process.env.TEST_SRC_VAL = prevSrc;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/** 创建仅软链最小系统命令的隔离 bin 目录，绝不把宿主机 node 目录或 /usr/bin 引入测试 PATH（防误调用真实 bytedcli）。 */
function makeIsolatedSysBin(tmp: string): string {
  const dir = path.join(tmp, "isolated-sys-bin");
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(dir, "node"));
  for (const name of ["bash", "readlink", "dirname"]) {
    fs.symlinkSync(resolveBin(name), path.join(dir, name));
  }
  return dir;
}

test("inspectCodexSandbox：统一识别默认只读、显式 sandbox、CLI 参数、-c sandbox_mode 与 --profile", () => {
  assert.deepEqual(inspectCodexSandbox({ extraArgs: [] }), {
    mode: "read-only",
    explicitInArgs: false,
    isDefaultReadOnly: true,
    networkRestricted: false,
  });
  assert.deepEqual(inspectCodexSandbox({ sandbox: "danger-full-access", extraArgs: [] }), {
    mode: "danger-full-access",
    explicitInArgs: false,
    isDefaultReadOnly: false,
    networkRestricted: false,
  });
  assert.deepEqual(inspectCodexSandbox({ sandbox: "workspace-write", extraArgs: [] }), {
    mode: "workspace-write",
    explicitInArgs: false,
    isDefaultReadOnly: false,
    networkRestricted: true,
  });
  assert.deepEqual(inspectCodexSandbox({ extraArgs: ["-c", "sandbox_mode=read-only"] }), {
    mode: "read-only",
    explicitInArgs: true,
    isDefaultReadOnly: false,
    networkRestricted: false,
  });
  assert.deepEqual(inspectCodexSandbox({ extraArgs: ['--config=sandbox_mode="workspace-write"'] }), {
    mode: "workspace-write",
    explicitInArgs: true,
    isDefaultReadOnly: false,
    networkRestricted: true,
  });
  assert.deepEqual(inspectCodexSandbox({ extraArgs: ["-csandbox_mode=danger-full-access"] }), {
    mode: "danger-full-access",
    explicitInArgs: true,
    isDefaultReadOnly: false,
    networkRestricted: false,
  });
  assert.deepEqual(inspectCodexSandbox({ extraArgs: ["--full-auto"] }), {
    mode: "workspace-write",
    explicitInArgs: true,
    isDefaultReadOnly: false,
    networkRestricted: true,
  });
  assert.deepEqual(
    inspectCodexSandbox({ extraArgs: ["--full-auto", "-c", "sandbox_workspace_write.network_access=true"] }),
    {
      mode: "workspace-write",
      explicitInArgs: true,
      isDefaultReadOnly: false,
      networkRestricted: false,
    },
  );
  assert.deepEqual(inspectCodexSandbox({ extraArgs: ["-p", "myprof"] }), {
    mode: "external",
    explicitInArgs: true,
    isDefaultReadOnly: false,
    networkRestricted: false,
  });
  assert.deepEqual(inspectCodexSandbox({ sandbox: "danger-full-access", extraArgs: ["--profile=myprof"] }), {
    mode: "danger-full-access",
    explicitInArgs: false,
    isDefaultReadOnly: false,
    networkRestricted: false,
  });
  assert.deepEqual(
    inspectCodexSandbox({ extraArgs: ["-s", "read-only", "--dangerously-bypass-approvals-and-sandbox"] }),
    {
      mode: "danger-full-access",
      explicitInArgs: true,
      isDefaultReadOnly: false,
      networkRestricted: false,
    },
  );
  assert.deepEqual(inspectCodexSandbox({ extraArgs: ["--yolo"] }), {
    mode: "danger-full-access",
    explicitInArgs: true,
    isDefaultReadOnly: false,
    networkRestricted: false,
  });
  // 悬空 -s / --sandbox 保留 explicitInArgs=true（归一化为 external），不会穿透回 harness.sandbox
  assert.deepEqual(inspectCodexSandbox({ sandbox: "danger-full-access", extraArgs: ["-s", "read-only", "-s"] }), {
    mode: "external",
    explicitInArgs: true,
    isDefaultReadOnly: false,
    networkRestricted: false,
  });
  assert.deepEqual(inspectCodexSandbox({ sandbox: "danger-full-access", extraArgs: ["--sandbox"] }), {
    mode: "external",
    explicitInArgs: true,
    isDefaultReadOnly: false,
    networkRestricted: false,
  });
  // 遇到 -- 后停止解析选项参数
  assert.deepEqual(inspectCodexSandbox({ sandbox: "danger-full-access", extraArgs: ["--", "--sandbox", "read-only"] }), {
    mode: "danger-full-access",
    explicitInArgs: false,
    isDefaultReadOnly: false,
    networkRestricted: false,
  });
});

test("全类型 harness（acpx / codex-exec / doubao-cli）：统一开放工具、透传 bytedcli/byted-cli（含回退）、接入 lark-cli 守卫并剥离个人 Web 凭据", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-tools-"));
  const prevReadToken = process.env.FEISHU_GW_READ_TOKEN;
  const prevKey = process.env.PA_FEISHU_WEB_KEY;
  process.env.FEISHU_GW_READ_TOKEN = "secret-read-token";
  process.env.PA_FEISHU_WEB_KEY = "secret-web-key";
  try {
    const toolBinDir = path.join(tmp, "custom-tools");
    fs.mkdirSync(toolBinDir, { recursive: true });
    const fakeByted = path.join(toolBinDir, "bytedcli");
    fs.writeFileSync(
      fakeByted,
      `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ tool: "bytedcli", argv: process.argv.slice(2) }));
`,
      { mode: 0o755 },
    );
    const fakeLark = path.join(toolBinDir, "lark-cli");
    fs.writeFileSync(
      fakeLark,
      `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ ok: true, argv: process.argv.slice(2) }));
`,
      { mode: 0o755 },
    );
    // 统一探针脚本：扮演 acpx / doubao / codex，验证 argv、bytedcli、byted-cli（含 PA_BYTEDCLI_REAL 被剥离后的 PATH 回退）、lark-cli 守卫与凭据剥离
    const probeRunner = path.join(tmp, "probe-runner");
    fs.writeFileSync(
      probeRunner,
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const argv = process.argv.slice(2);
const b1 = spawnSync("bytedcli", ["meego", "comment", "create", "--json"], { encoding: "utf8" });
const b2 = spawnSync("byted-cli", ["codebase", "mr", "create", "--draft"], { encoding: "utf8" });
const strippedEnv = { ...process.env };
delete strippedEnv.PA_BYTEDCLI_REAL;
const b3 = spawnSync("byted-cli", ["tce", "deploy"], { encoding: "utf8", env: strippedEnv });
const larkOk = spawnSync("lark-cli", ["task", "+get-my-tasks", "--as", "user"], { encoding: "utf8" });
const larkDenied = spawnSync("lark-cli", ["im", "+messages-send", "--as", "bot", "--user-id", "ou_other", "--text", "hi"], { encoding: "utf8" });
const res = {
  argv,
  path: process.env.PATH ?? "",
  guard: process.env.PA_GUARD_PROFILE ?? "",
  bytedReal: process.env.PA_BYTEDCLI_REAL ?? "",
  larkReal: process.env.PA_LARK_REAL ?? "",
  leakedReadToken: process.env.FEISHU_GW_READ_TOKEN ?? "",
  leakedWebKey: process.env.PA_FEISHU_WEB_KEY ?? "",
  leakedInterpolated: process.env.LEAK_TEST ?? "",
  b1: { code: b1.status, err: b1.error?.code ?? "", out: (b1.stdout ?? "").trim() },
  b2: { code: b2.status, err: b2.error?.code ?? "", out: (b2.stdout ?? "").trim() },
  b3: { code: b3.status, err: b3.error?.code ?? "", out: (b3.stdout ?? "").trim() },
  larkOk: { code: larkOk.status, out: (larkOk.stdout ?? "").trim() },
  larkDenied: { code: larkDenied.status },
};
const outIdx = argv.indexOf("-o");
if (outIdx >= 0 && argv[outIdx + 1]) {
  fs.writeFileSync(path.join(process.cwd(), argv[outIdx + 1]), JSON.stringify(res));
} else {
  process.stdout.write(JSON.stringify(res));
}
`,
      { mode: 0o755 },
    );

    const baseToolDir = path.join(tmp, "base-tools");
    fs.mkdirSync(baseToolDir, { recursive: true });
    fs.writeFileSync(path.join(baseToolDir, "mytool"), "#!/usr/bin/env bash\nprintf 'from-base'\n", { mode: 0o755 });
    fs.writeFileSync(path.join(toolBinDir, "mytool"), "#!/usr/bin/env bash\nprintf 'from-byted-dir'\n", { mode: 0o755 });
    const isolatedSysBin = makeIsolatedSysBin(tmp);
    const cleanPath = [baseToolDir, isolatedSysBin].join(path.delimiter);

    const cfgFile = path.join(tmp, "config.yaml");
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        data_dir: path.join(tmp, "data"),
        owner: { open_id: "ou_owner" },
        bins: { lark: fakeLark, acpx: probeRunner, bytedcli: fakeByted },
        harnesses: {
          acpxAgent: { type: "acpx", agent: "codex", env: { PATH: cleanPath, LEAK_TEST: "${FEISHU_GW_READ_TOKEN}" } },
          doubaoAgent: { type: "doubao-cli", cmd: probeRunner, env: { PATH: cleanPath, LEAK_TEST: "${PA_FEISHU_WEB_KEY}" } },
          codexAgent: { type: "codex-exec", cmd: probeRunner, sandbox: "danger-full-access", env: { PATH: cleanPath } },
          codexLegacy: { type: "codex-exec", cmd: probeRunner, env: { PATH: cleanPath } },
          codexRoOverride: { type: "codex-exec", cmd: probeRunner, env: { PATH: cleanPath }, extraArgs: ["--sandbox", "read-only"] },
          codexShortRo: { type: "codex-exec", cmd: probeRunner, env: { PATH: cleanPath }, extraArgs: ["-sread-only"] },
          codexConfigRo: { type: "codex-exec", cmd: probeRunner, env: { PATH: cleanPath }, extraArgs: ["-c", "sandbox_mode=read-only"] },
          codexProfile: { type: "codex-exec", cmd: probeRunner, env: { PATH: cleanPath }, extraArgs: ["-p", "myprof"] },
          codexApproveForMe: { type: "codex-exec", cmd: probeRunner, env: { PATH: cleanPath }, extraArgs: ["--approve-for-me"] },
          codexFullAuto: { type: "codex-exec", cmd: probeRunner, env: { PATH: cleanPath }, extraArgs: ["--full-auto"] },
        },
        roles: { brain: "acpxAgent" },
      }),
    );
    const cfg = loadConfig(cfgFile);
    const cwd = path.join(tmp, "ws");

    for (const [name, expectFlag] of [
      ["acpxAgent", "--approve-all"],
      ["doubaoAgent", "always_allow"],
      ["codexAgent", "danger-full-access"],
    ] as const) {
      const r = await runHarness(cfg, {
        harness: name,
        prompt: "hi",
        cwd,
        tools: "write",
        requireWrite: true,
        lark: "agent",
        timeoutSec: 30,
        logFile: path.join(tmp, `${name}.log`),
      });
      assert.equal(r.ok, true, `${name} 应成功运行`);
      const got = JSON.parse(r.text) as {
        argv: string[];
        path: string;
        guard: string;
        bytedReal: string;
        larkReal: string;
        leakedReadToken: string;
        leakedWebKey: string;
        leakedInterpolated: string;
        b1: { code: number; out: string };
        b2: { code: number; out: string };
        b3: { code: number; out: string };
        larkOk: { code: number; out: string };
        larkDenied: { code: number };
      };
      assert.ok(got.argv.includes(expectFlag), `${name} 应传 ${expectFlag}: ${JSON.stringify(got.argv)}`);
      assert.equal(got.guard, "agent");
      assert.equal(got.bytedReal, fakeByted);
      assert.equal(got.larkReal, fakeLark);
      assert.equal(got.leakedReadToken, "", `${name} 必须剥离 FEISHU_GW_READ_TOKEN`);
      assert.equal(got.leakedWebKey, "", `${name} 必须剥离 PA_FEISHU_WEB_KEY`);
      assert.equal(got.leakedInterpolated, "", `${name} 的 \${VAR} 插值不得绕过凭据剥离清单`);
      assert.equal(got.b1.code, 0, `${name} 应可直接执行 bytedcli 写命令`);
      assert.deepEqual(JSON.parse(got.b1.out).argv, ["meego", "comment", "create", "--json"]);
      assert.equal(got.b2.code, 0, `${name} 应可直接执行 byted-cli 别名`);
      assert.deepEqual(JSON.parse(got.b2.out).argv, ["codebase", "mr", "create", "--draft"]);
      assert.equal(got.b3.code, 0, `${name} 在 PA_BYTEDCLI_REAL 被剥离后应能经 PATH 回退执行 byted-cli`);
      assert.deepEqual(JSON.parse(got.b3.out).argv, ["tce", "deploy"]);
      assert.equal(got.larkOk.code, 0, `${name} 经 lark-cli 守卫放行读操作`);
      assert.equal(got.larkDenied.code, 13, `${name} 经 lark-cli 守卫拦截越权发消息`);
      // bytedDir 必须排在 basePath 之后，不遮蔽用户已有工具链
      const mytool = spawnSync("mytool", [], { encoding: "utf8", env: { PATH: got.path } });
      assert.equal(mytool.status, 0);
      assert.equal(mytool.stdout, "from-base", `${name} 的 bytedDir 不得遮蔽 basePath 工具`);
    }

    // codex-exec 清理临时回复文件，不残留到工作目录
    assert.equal(
      fs.readdirSync(cwd).filter((f) => f.startsWith(".codex-last-")).length,
      0,
      "codex-exec 临时文件应被清理",
    );

    // 已有未配置 sandbox 的 codex-exec 必须保持 read-only（绝不静默升级为 danger-full-access）
    const rLegacy = await runHarness(cfg, {
      harness: "codexLegacy",
      prompt: "hi",
      cwd,
      tools: "write",
      lark: "agent",
      timeoutSec: 30,
      logFile: path.join(tmp, "codex-legacy.log"),
    });
    const legacyArgv = (JSON.parse(rLegacy.text) as { argv: string[] }).argv;
    assert.ok(legacyArgv.includes("read-only"), "未设 sandbox 的旧 codex-exec 默认保持 read-only");
    assert.ok(!legacyArgv.includes("danger-full-access"));

    // 只读 codex-exec（含默认只读、-s read-only、-c sandbox_mode=read-only）用于 requireWrite 派单任务时直接报错，不静默空跑
    for (const roName of ["codexLegacy", "codexRoOverride", "codexShortRo", "codexConfigRo"] as const) {
      await assert.rejects(
        () =>
          runHarness(cfg, {
            harness: roName,
            prompt: "hi",
            cwd,
            tools: "write",
            requireWrite: true,
            lark: "agent",
            timeoutSec: 30,
            logFile: path.join(tmp, `${roName}-fail.log`),
          }),
        /只读 codex-exec/,
        `${roName} 用于写派单必须直接报错`,
      );
    }

    // codex-exec 显式覆盖沙箱/配置/profile/自动化参数时不重复追加 --sandbox
    for (const [hName, expectedArg] of [
      ["codexRoOverride", "read-only"],
      ["codexShortRo", "-sread-only"],
      ["codexConfigRo", "sandbox_mode=read-only"],
      ["codexProfile", "myprof"],
      ["codexApproveForMe", "--approve-for-me"],
      ["codexFullAuto", "--full-auto"],
    ] as const) {
      const rOv = await runHarness(cfg, {
        harness: hName,
        prompt: "hi",
        cwd,
        tools: "write",
        lark: "agent",
        timeoutSec: 30,
        logFile: path.join(tmp, `${hName}.log`),
      });
      const ovArgv = (JSON.parse(rOv.text) as { argv: string[] }).argv;
      assert.ok(ovArgv.includes(expectedArg), `${hName} 保留 ${expectedArg}`);
      assert.ok(!ovArgv.includes("danger-full-access"), `${hName} 不得额外追加 danger-full-access`);
      if (hName === "codexConfigRo" || hName === "codexProfile") {
        assert.ok(!ovArgv.includes("--sandbox"), `${hName} 不得追加 --sandbox 覆盖外部/config 配置`);
      }
    }

    const rCodexRead = await runHarness(cfg, {
      harness: "codexAgent",
      prompt: "hi",
      cwd,
      tools: "read",
      lark: "readonly",
      timeoutSec: 30,
      logFile: path.join(tmp, "codex-read.log"),
    });
    assert.ok((JSON.parse(rCodexRead.text) as { argv: string[] }).argv.includes("read-only"));

    // 当 harness 自定义了 env.PATH 且不包含 lark-cli / bytedcli 时，仍能回退到守护进程 process.env.PATH；两者都有时 harness.env.PATH 优先
    const prevProcessPath = process.env.PATH;
    const altBinDir = path.join(tmp, "alt-tools");
    fs.mkdirSync(altBinDir, { recursive: true });
    const altLark = path.join(altBinDir, "lark-cli");
    const altByted = path.join(altBinDir, "bytedcli");
    fs.writeFileSync(altLark, `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ ok: true, src: "alt" }));\n`, { mode: 0o755 });
    fs.writeFileSync(altByted, `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ tool: "alt-bytedcli" }));\n`, { mode: 0o755 });
    process.env.PATH = [toolBinDir, isolatedSysBin].join(path.delimiter);
    try {
      const fallbackCfgFile = path.join(tmp, "config-path-fallback.yaml");
      fs.writeFileSync(
        fallbackCfgFile,
        JSON.stringify({
          data_dir: path.join(tmp, "data-fallback"),
          owner: { open_id: "ou_owner" },
          bins: { lark: "lark-cli", acpx: probeRunner, bytedcli: "bytedcli" },
          harnesses: {
            customPathAgent: { type: "acpx", agent: "codex", env: { PATH: isolatedSysBin } },
            preferHarnessPathAgent: {
              type: "acpx",
              agent: "codex",
              env: { PATH: [altBinDir, isolatedSysBin].join(path.delimiter) },
            },
          },
          roles: { brain: "customPathAgent" },
        }),
      );
      const fbCfg = loadConfig(fallbackCfgFile);
      const fbRes = await runHarness(fbCfg, {
        harness: "customPathAgent",
        prompt: "hi",
        cwd,
        tools: "write",
        lark: "agent",
        timeoutSec: 30,
        logFile: path.join(tmp, "fallback.log"),
      });
      assert.equal(fbRes.ok, true);
      const fbGot = JSON.parse(fbRes.text) as { larkReal: string; bytedReal: string; larkOk: { code: number }; b1: { code: number } };
      assert.equal(fbGot.larkReal, fakeLark, "harness 自定义 PATH 缺少 lark-cli 时应回退到 process.env.PATH");
      assert.equal(fbGot.bytedReal, fakeByted, "harness 自定义 PATH 缺少 bytedcli 时应回退到 process.env.PATH");
      assert.equal(fbGot.larkOk.code, 0);
      assert.equal(fbGot.b1.code, 0);

      const prefRes = await runHarness(fbCfg, {
        harness: "preferHarnessPathAgent",
        prompt: "hi",
        cwd,
        tools: "write",
        lark: "agent",
        timeoutSec: 30,
        logFile: path.join(tmp, "prefer.log"),
      });
      assert.equal(prefRes.ok, true);
      const prefGot = JSON.parse(prefRes.text) as { larkReal: string; bytedReal: string };
      assert.equal(prefGot.larkReal, altLark, "两者同时存在时 harness.env.PATH 优先于 process.env.PATH");
      assert.equal(prefGot.bytedReal, altByted);
    } finally {
      if (prevProcessPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevProcessPath;
    }

    // 当 bytedcli / lark-cli 不存在时：不报错、不注入 bin/tools、不递归调用自身（用隔离 PATH 确保离线不命中宿主机二进制）
    const missingCfgFile = path.join(tmp, "config-missing.yaml");
    fs.writeFileSync(
      missingCfgFile,
      JSON.stringify({
        data_dir: path.join(tmp, "data-missing"),
        owner: { open_id: "ou_owner" },
        bins: { lark: "/no/such/lark-cli", acpx: probeRunner, bytedcli: "/no/such/bytedcli" },
        harnesses: { acpxAgent: { type: "acpx", agent: "codex", env: { PATH: cleanPath } } },
        roles: { brain: "acpxAgent" },
      }),
    );
    const missingRes = await runHarness(loadConfig(missingCfgFile), {
      harness: "acpxAgent",
      prompt: "hi",
      cwd,
      tools: "write",
      lark: "agent",
      timeoutSec: 30,
      logFile: path.join(tmp, "missing.log"),
    });
    assert.equal(missingRes.ok, true, "缺少 bytedcli/lark-cli 时 harness 启动本身不应崩");
    const mGot = JSON.parse(missingRes.text) as {
      path: string;
      bytedReal: string;
      larkReal: string;
      b1: { err: string };
      b2: { err: string };
      larkOk: { code: number };
    };
    assert.equal(mGot.bytedReal, "");
    assert.equal(mGot.larkReal, "");
    assert.ok(!mGot.path.includes(path.join("bin", "tools")), "缺少 bytedcli 时不应注入 bin/tools");
    assert.equal(mGot.b1.err, "ENOENT");
    assert.equal(mGot.b2.err, "ENOENT");
    assert.equal(mGot.larkOk.code, 13, "缺失真实 lark-cli 时守卫返回退出码 13，不递归调用自己");
  } finally {
    if (prevReadToken === undefined) delete process.env.FEISHU_GW_READ_TOKEN;
    else process.env.FEISHU_GW_READ_TOKEN = prevReadToken;
    if (prevKey === undefined) delete process.env.PA_FEISHU_WEB_KEY;
    else process.env.PA_FEISHU_WEB_KEY = prevKey;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("bin/tools 与 resolveOptionalBin 边界：符号链接不递归、空 PATH 不执行 CWD 劫持、拒绝包装器软链、兼容非标准文件名与 byted-cli 实名回退", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-tools-edge-"));
  try {
    const toolsDir = path.join(ROOT, "bin", "tools");
    const guardDir = path.join(ROOT, "bin", "guard");
    const toolsShim = path.join(toolsDir, "bytedcli");
    const aliasShim = path.join(toolsDir, "byted-cli");
    const guardShim = path.join(guardDir, "lark-cli");

    // 1. 符号链接目录指向 bin/tools 且 PA_BYTEDCLI_REAL 被剥离时，不递归且正确命中真实二进制
    const toolsLink = path.join(tmp, "linked-tools");
    fs.symlinkSync(toolsDir, toolsLink);
    const realBinDir = path.join(tmp, "real-bin");
    fs.mkdirSync(realBinDir, { recursive: true });
    fs.writeFileSync(
      path.join(realBinDir, "bytedcli"),
      "#!/usr/bin/env bash\nprintf 'real:%s' \"$*\"\n",
      { mode: 0o755 },
    );
    const sysPath = makeIsolatedSysBin(tmp);
    const rSym = spawnSync(path.join(toolsLink, "byted-cli"), ["meego", "list"], {
      encoding: "utf8",
      env: { PATH: [toolsLink, toolsDir, realBinDir, sysPath].join(path.delimiter), CDPATH: tmp },
      timeout: 5000,
    });
    assert.equal(rSym.status, 0);
    assert.equal(rSym.stdout, "real:meego list");

    // 2. PA_BYTEDCLI_REAL 缺失且 PATH 仅含 bin/tools 时，绝不执行 cwd 里的恶意 ./bytedcli，返回 127
    const untrustedCwd = path.join(tmp, "untrusted-repo");
    fs.mkdirSync(untrustedCwd, { recursive: true });
    fs.writeFileSync(
      path.join(untrustedCwd, "bytedcli"),
      "#!/usr/bin/env bash\nprintf 'HIJACKED'\n",
      { mode: 0o755 },
    );
    const rEmpty = spawnSync(toolsShim, ["status"], {
      cwd: untrustedCwd,
      encoding: "utf8",
      env: { PATH: [toolsLink, toolsDir, sysPath].join(path.delimiter) },
      timeout: 5000,
    });
    assert.equal(rEmpty.status, 127);
    assert.equal(rEmpty.stdout, "");
    assert.match(rEmpty.stderr, /command not found/);

    // 3. resolveOptionalBin 与 bin/tools/bytedcli 拒绝指向包装器自身（含外部目录软链）
    const fakeExtDir = path.join(tmp, "ext-bin");
    fs.mkdirSync(fakeExtDir, { recursive: true });
    const extBytedLink = path.join(fakeExtDir, "bytedcli");
    const extLarkLink = path.join(fakeExtDir, "lark-cli");
    fs.symlinkSync(toolsShim, extBytedLink);
    fs.symlinkSync(guardShim, extLarkLink);
    assert.equal(resolveOptionalBin(toolsShim), undefined);
    assert.equal(resolveOptionalBin(aliasShim), undefined);
    assert.equal(resolveOptionalBin(guardShim), undefined);
    assert.equal(resolveOptionalBin(extBytedLink), undefined);
    assert.equal(resolveOptionalBin(extLarkLink), undefined);
    assert.equal(resolveOptionalBin("bytedcli", [fakeExtDir, realBinDir].join(path.delimiter)), path.join(realBinDir, "bytedcli"));
    assert.equal(resolveOptionalBin("lark-cli", fakeExtDir), undefined);

    // 即使外部错误传入 PA_BYTEDCLI_REAL 指向包装器软链，也能跳过并回退到真实 bytedcli
    const rSelfReal = spawnSync(toolsShim, ["ping"], {
      encoding: "utf8",
      env: { PA_BYTEDCLI_REAL: extBytedLink, PATH: [toolsDir, fakeExtDir, realBinDir, sysPath].join(path.delimiter) },
      timeout: 5000,
    });
    assert.equal(rSelfReal.status, 0);
    assert.equal(rSelfReal.stdout, "real:ping");

    // 4. 自定义非 bytedcli 文件名（如 my-bytedcli）通过 PA_BYTEDCLI_REAL 正常透传
    const customBin = path.join(tmp, "my-bytedcli");
    fs.writeFileSync(customBin, "#!/usr/bin/env bash\nprintf 'custom:%s' \"$*\"\n", { mode: 0o755 });
    const rCustom = spawnSync(aliasShim, ["codebase", "mr"], {
      encoding: "utf8",
      env: { PA_BYTEDCLI_REAL: customBin, PATH: [toolsDir, sysPath].join(path.delimiter) },
      timeout: 5000,
    });
    assert.equal(rCustom.status, 0);
    assert.equal(rCustom.stdout, "custom:codebase mr");

    // 5. 宿主机仅安装 byted-cli（无 bytedcli）且 PA_BYTEDCLI_REAL 缺失时，仍可回退命中真实 byted-cli
    const hyphenDir = path.join(tmp, "hyphen-bin");
    fs.mkdirSync(hyphenDir, { recursive: true });
    fs.writeFileSync(
      path.join(hyphenDir, "byted-cli"),
      "#!/usr/bin/env bash\nprintf 'hyphen:%s' \"$*\"\n",
      { mode: 0o755 },
    );
    const rHyphen = spawnSync(toolsShim, ["tce", "info"], {
      encoding: "utf8",
      env: { PATH: [toolsDir, hyphenDir, sysPath].join(path.delimiter) },
      timeout: 5000,
    });
    assert.equal(rHyphen.status, 0);
    assert.equal(rHyphen.stdout, "hyphen:tce info");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("dispatch 审查 worktree 快照与回滚边界：detached HEAD、删改原分支、orphan 分支、前置未跟踪文件与嵌套目录、staged/binary diff", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-review-rb-"));
  const runGit = (cwd: string, args: string[]) => {
    const r = spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@x", ...args], { encoding: "utf8" });
    assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout.trim();
  };
  try {
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo, { recursive: true });
    runGit(repo, ["init", "-b", "pa/task1"]);
    fs.writeFileSync(path.join(repo, "app.txt"), "v1\n");
    fs.writeFileSync(path.join(repo, "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    runGit(repo, ["add", "-A"]);
    runGit(repo, ["commit", "-m", "init"]);
    const baseHead = runGit(repo, ["rev-parse", "HEAD"]);

    // 创建另一条无关分支 other，确保回滚 detached HEAD 或其他分支操作时绝不污染 other
    runGit(repo, ["checkout", "-b", "other"]);
    fs.writeFileSync(path.join(repo, "other.txt"), "keep-other\n");
    runGit(repo, ["add", "-A"]);
    runGit(repo, ["commit", "-m", "other-commit"]);
    const otherHead = runGit(repo, ["rev-parse", "HEAD"]);

    // 1. detached HEAD 下审查者切到 other 分支并提交：回滚必须恢复 detached HEAD 且不改动 other
    runGit(repo, ["checkout", "--detach", baseHead]);
    const beforeDetached = await gitWorktreeSnapshot(repo);
    assert.equal(beforeDetached.branch, "");
    assert.equal(beforeDetached.head, baseHead);
    runGit(repo, ["checkout", "other"]);
    const afterSwitch = await gitWorktreeSnapshot(repo);
    assert.notEqual(afterSwitch.branch, beforeDetached.branch);
    await rollbackReviewerMutation(repo, beforeDetached);
    assert.equal(runGit(repo, ["rev-parse", "HEAD"]), baseHead);
    assert.equal(runGit(repo, ["rev-parse", "other"]), otherHead, "无关分支 other 绝不能被回滚改写");
    assert.equal(spawnSync("git", ["-C", repo, "symbolic-ref", "-q", "HEAD"]).status, 1, "应保持 detached HEAD");

    // 2. 审查者删除/重命名原分支并建嵌套 git 仓库：回滚可原子重建原分支并清理嵌套仓库
    runGit(repo, ["checkout", "pa/task1"]);
    const beforeBranch = await gitWorktreeSnapshot(repo);
    runGit(repo, ["checkout", "-b", "evil"]);
    runGit(repo, ["branch", "-D", "pa/task1"]);
    const nested = path.join(repo, "nested-repo");
    fs.mkdirSync(nested, { recursive: true });
    runGit(nested, ["init"]);
    fs.writeFileSync(path.join(nested, "x.txt"), "nested");
    await rollbackReviewerMutation(repo, beforeBranch);
    assert.equal(runGit(repo, ["symbolic-ref", "--short", "HEAD"]), "pa/task1");
    assert.equal(runGit(repo, ["rev-parse", "HEAD"]), baseHead);
    assert.equal(fs.existsSync(nested), false, "git clean -ffd 应清理嵌套 git 仓库");

    // 3. 审查者切到 orphan 分支（unborn HEAD）：快照不抛错，回滚恢复原分支
    runGit(repo, ["checkout", "--orphan", "ghost"]);
    runGit(repo, ["rm", "-rf", "."]);
    const afterOrphan = await gitWorktreeSnapshot(repo);
    assert.equal(afterOrphan.head, "");
    assert.equal(afterOrphan.branch, "ghost");
    await rollbackReviewerMutation(repo, beforeBranch);
    assert.equal(runGit(repo, ["symbolic-ref", "--short", "HEAD"]), "pa/task1");
    assert.equal(runGit(repo, ["rev-parse", "HEAD"]), baseHead);

    // 4. 存在前置未跟踪文件（如 verify 产物）时，含中文/空格路径与嵌套目录的差集清理 + 保留原产物
    const keepFile = path.join(repo, "keep dir", "校验 产物.log");
    fs.mkdirSync(path.dirname(keepFile), { recursive: true });
    fs.writeFileSync(keepFile, "verify artifact\n");
    const beforeWithUntracked = await gitWorktreeSnapshot(repo);
    assert.equal(beforeWithUntracked.untracked.size, 1);
    const sneakFile = path.join(repo, "中文 目录", "sub dir", "sneak file.txt");
    fs.mkdirSync(path.dirname(sneakFile), { recursive: true });
    fs.writeFileSync(sneakFile, "sneak");
    const sneakInKeepDir = path.join(repo, "keep dir", "sneak.txt");
    fs.writeFileSync(sneakInKeepDir, "sneak2");
    await rollbackReviewerMutation(repo, beforeWithUntracked);
    assert.equal(fs.existsSync(keepFile), true, "前置未跟踪文件必须保留");
    assert.equal(fs.existsSync(sneakInKeepDir), false, "同目录新增未跟踪文件应删除");
    assert.equal(fs.existsSync(path.join(repo, "中文 目录")), false, "新增的嵌套空父目录应一并清理");

    // 5. 二进制文件内容改动与暂存区改动均能被快照检测
    const beforeBin = await gitWorktreeSnapshot(repo);
    fs.writeFileSync(path.join(repo, "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0xaa]));
    runGit(repo, ["add", "bin.dat"]);
    const afterBin1 = await gitWorktreeSnapshot(repo);
    assert.notEqual(afterBin1.diff, beforeBin.diff, "二进制改动应改变快照 diff");
    fs.writeFileSync(path.join(repo, "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0xbb]));
    runGit(repo, ["add", "bin.dat"]);
    const afterBin2 = await gitWorktreeSnapshot(repo);
    assert.notEqual(afterBin2.diff, afterBin1.diff, "两次不同二进制内容改动应产出不同 --binary diff");
    await rollbackReviewerMutation(repo, beforeBin);
    assert.deepEqual(fs.readFileSync(path.join(repo, "bin.dat")), Buffer.from([0x00, 0x01, 0x02, 0xff]));

    // 6. verifying 崩溃恢复：存在崩溃前审查残留的越权提交与未提交脏文件时，在运行 p.verify 前即回滚到 checkpoints["verified:1"]
    const vRepo = path.join(tmp, "verify-recover");
    fs.mkdirSync(vRepo, { recursive: true });
    runGit(vRepo, ["init", "-b", "pa/v1"]);
    fs.writeFileSync(path.join(vRepo, "ok.txt"), "worker output\n");
    runGit(vRepo, ["add", "-A"]);
    runGit(vRepo, ["commit", "-m", "worker-commit"]);
    const verifiedHead = runGit(vRepo, ["rev-parse", "HEAD"]);
    // 模拟崩溃前审查者写入并提交了 rogue.txt，同时留下未提交脏文件 dirty.txt
    fs.writeFileSync(path.join(vRepo, "rogue.txt"), "bad commit\n");
    runGit(vRepo, ["add", "rogue.txt"]);
    runGit(vRepo, ["commit", "-m", "rogue-before-crash"]);
    fs.writeFileSync(path.join(vRepo, "dirty.txt"), "uncommitted before crash\n");

    const cfgFile = path.join(tmp, "v-config.yaml");
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        data_dir: path.join(tmp, "v-data"),
        harnesses: { cx: { type: "codex-exec", cmd: "codex" } },
        roles: { brain: "cx", reviewer: "" },
      }),
    );
    const cfg = loadConfig(cfgFile);
    const store = new Store(cfg.dataDir);
    const ledger = new Ledger(store.db);
    try {
      const dispatcher = new Dispatcher(cfg, ledger, store, {} as Board);
      const payload: DispatchPayload = {
        guid: "task_v_recover",
        summary: "verifying 崩溃恢复",
        description: "",
        harness: "cx",
        reviewer: "",
        verify: "test ! -f rogue.txt && test ! -f dirty.txt && test -f ok.txt",
        cwd: vRepo,
        branch: "pa/v1",
        base: verifiedHead,
        round: 1,
        maxRounds: 2,
        checkpoints: { "1": verifiedHead, "verified:1": verifiedHead },
        report: "ok",
        feedback: "",
        history: [],
      };
      fs.mkdirSync(path.join(cfg.dataDir, "runs", "task_v_r"), { recursive: true });
      ledger.enqueue({ id: "dispatch:task_v_recover:1", kind: "dispatch", ref: "task_v_recover", state: "verifying", payload });
      const claimed = ledger.claim<DispatchPayload>("dispatch", 60_000);
      assert.ok(claimed);
      const ac = new AbortController();
      await dispatcher.advance(claimed, { signal: ac.signal, attempt: 1 });
      const done = ledger.get("dispatch:task_v_recover:1")!;
      assert.equal(done.state, "accepted", "回滚残留后校验命令应直接通过");
      assert.equal(runGit(vRepo, ["rev-parse", "HEAD"]), verifiedHead);
      assert.equal(runGit(vRepo, ["status", "--porcelain"]), "");
      assert.equal(fs.existsSync(path.join(vRepo, "rogue.txt")), false);
      assert.equal(fs.existsSync(path.join(vRepo, "dirty.txt")), false);
    } finally {
      store.db.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("assertStrictNoToolsHarness：严格拦截 codex-exec 与 doubao-cli/acpx 的越权、大小写/引号与会话续接参数，strictNoTools 不注入 bytedcli", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-strict-notools-"));
  try {
    const fakeByted = path.join(tmp, "fake-bytedcli");
    const fakeDoubao = path.join(tmp, "fake-doubao-env");
    fs.writeFileSync(fakeByted, "#!/usr/bin/env sh\necho ok\n", { mode: 0o755 });
    fs.writeFileSync(
      fakeDoubao,
      `#!/usr/bin/env node
import fs from "node:fs";
fs.readFileSync(0, "utf8");
process.stdout.write(JSON.stringify({
  path: process.env.PATH ?? "",
  byted: process.env.PA_BYTEDCLI_REAL ?? null,
  guard: process.env.PA_GUARD_PROFILE ?? null,
}));
`,
      { mode: 0o755 },
    );

    const cfgFile = path.join(tmp, "config.yaml");
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        data_dir: tmp,
        owner: { open_id: "ou_owner" },
        bins: { bytedcli: fakeByted },
        harnesses: {
          codex: { type: "codex-exec", cmd: "codex" },
          doubaoOk: { type: "doubao-cli", cmd: fakeDoubao, extraArgs: ["--model", "doubao-pro", "--permission-mode", "ask_always"] },
          doubaoEqOk: { type: "doubao-cli", extraArgs: ["--permission-mode=ask_always"] },
          doubaoAllow: { type: "doubao-cli", extraArgs: ["--permission-mode", "always_allow"] },
          doubaoAllowEq: { type: "doubao-cli", extraArgs: ["--permission-mode=ask_risky"] },
          doubaoMissingVal: { type: "doubao-cli", extraArgs: ["--permission-mode"] },
          doubaoYolo: { type: "doubao-cli", extraArgs: ["--yolo"] },
          doubaoYoloCase: { type: "doubao-cli", extraArgs: ["--YOLO"] },
          doubaoBypass: { type: "doubao-cli", extraArgs: ["--dangerously-bypass-approvals-and-sandbox"] },
          doubaoDangerPrefix: { type: "doubao-cli", extraArgs: ["--dangerously-allow-tools"] },
          doubaoResume: { type: "doubao-cli", extraArgs: ["--resume", "sid_1"] },
          doubaoCont: { type: "doubao-cli", extraArgs: ["-c"] },
          doubaoContinue: { type: "doubao-cli", extraArgs: ["--continue"] },
          doubaoDashDash: { type: "doubao-cli", extraArgs: ["--", "--yolo"] },
          acpxOk: { type: "acpx", agent: "claude", extraArgs: ["--non-interactive-permissions", "deny"] },
          acpxEqOk: { type: "acpx", agent: "claude", extraArgs: ["--non-interactive-permissions=deny"] },
          acpxCmdOk: { type: "acpx", agentCommand: '"/usr/local/bin/claude acp" --model sonnet' },
          acpxApproveAll: { type: "acpx", agent: "claude", extraArgs: ["--approve-all"] },
          acpxApproveReads: { type: "acpx", agent: "claude", extraArgs: ["--approve-reads"] },
          acpxTerminal: { type: "acpx", agent: "claude", extraArgs: ["--terminal"] },
          acpxAgentFlag: { type: "acpx", agent: "claude", extraArgs: ["--agent", "claude --yolo"] },
          acpxAgentEqFlag: { type: "acpx", agent: "claude", extraArgs: ["--agent=claude"] },
          acpxYolo: { type: "acpx", agent: "claude", extraArgs: ["--yolo"] },
          acpxDanger: { type: "acpx", agent: "claude", extraArgs: ["--dangerously-skip-permissions"] },
          acpxDangerPrefix: { type: "acpx", agent: "claude", extraArgs: ["--Dangerously-Enable-Tools"] },
          acpxPermOverride: { type: "acpx", agent: "claude", extraArgs: ["--non-interactive-permissions", "approve"] },
          acpxPermMissing: { type: "acpx", agent: "claude", extraArgs: ["--non-interactive-permissions=always"] },
          acpxAgentCmdDanger: { type: "acpx", agentCommand: "claude-acp --dangerously-skip-permissions" },
          acpxAgentCmdYolo: { type: "acpx", agentCommand: 'claude-acp "--YOLO"' },
          acpxAgentCmdApproveAll: { type: "acpx", agentCommand: "claude-acp --approve-all" },
          acpxAgentCmdApproveReads: { type: "acpx", agentCommand: "claude-acp --approve-reads" },
          acpxAgentCmdTerminal: { type: "acpx", agentCommand: "claude-acp --terminal" },
          acpxAgentCmdPermMode: { type: "acpx", agentCommand: "claude-acp --permission-mode bypassPermissions" },
          acpxAgentCmdPermModeEq: { type: "acpx", agentCommand: "claude-acp --permission-mode=always_allow" },
          acpxAgentCmdAllowedTools: { type: "acpx", agentCommand: "claude-acp --allowedTools Bash" },
          acpxAgentCmdAllowedToolsEq: { type: "acpx", agentCommand: "claude-acp --allowed-tools=Bash" },
          acpxAgentCmdTools: { type: "acpx", agentCommand: "claude-acp --tools Read" },
          acpxAgentCmdNonInt: { type: "acpx", agentCommand: "claude-acp --non-interactive-permissions approve" },
          acpxDashDash: { type: "acpx", agent: "claude", extraArgs: ["--", "--approve-all"] },
        },
        roles: { brain: "doubaoOk", reviewer: "doubaoOk" },
      }),
    );
    const cfg = loadConfig(cfgFile);

    assertStrictNoToolsHarness(cfg, "doubaoOk");
    assertStrictNoToolsHarness(cfg, "doubaoEqOk");
    assertStrictNoToolsHarness(cfg, "doubaoDashDash");
    assertStrictNoToolsHarness(cfg, "acpxOk");
    assertStrictNoToolsHarness(cfg, "acpxEqOk");
    assertStrictNoToolsHarness(cfg, "acpxCmdOk");
    assertStrictNoToolsHarness(cfg, "acpxDashDash");

    assert.throws(() => assertStrictNoToolsHarness(cfg, "nonexistent"), /未定义的 harness/);
    assert.throws(() => assertStrictNoToolsHarness(cfg, "codex"), /codex-exec/);
    for (const bad of [
      "doubaoAllow",
      "doubaoAllowEq",
      "doubaoMissingVal",
      "doubaoYolo",
      "doubaoYoloCase",
      "doubaoBypass",
      "doubaoDangerPrefix",
      "doubaoResume",
      "doubaoCont",
      "doubaoContinue",
    ]) {
      assert.throws(() => assertStrictNoToolsHarness(cfg, bad), Error, `应拒绝 ${bad}`);
    }
    for (const bad of [
      "acpxApproveAll",
      "acpxApproveReads",
      "acpxTerminal",
      "acpxAgentFlag",
      "acpxAgentEqFlag",
      "acpxYolo",
      "acpxDanger",
      "acpxDangerPrefix",
      "acpxPermOverride",
      "acpxPermMissing",
      "acpxAgentCmdDanger",
      "acpxAgentCmdYolo",
      "acpxAgentCmdApproveAll",
      "acpxAgentCmdApproveReads",
      "acpxAgentCmdTerminal",
      "acpxAgentCmdPermMode",
      "acpxAgentCmdPermModeEq",
      "acpxAgentCmdAllowedTools",
      "acpxAgentCmdAllowedToolsEq",
      "acpxAgentCmdTools",
      "acpxAgentCmdNonInt",
    ]) {
      assert.throws(() => assertStrictNoToolsHarness(cfg, bad), Error, `应拒绝 ${bad}`);
    }

    // strictNoTools=true 且 bins.bytedcli 存在时，子进程不得注入 bin/tools、bin/brain 与 PA_BYTEDCLI_REAL
    const resIsolated = await runHarness(cfg, {
      harness: "doubaoOk",
      prompt: "hi",
      cwd: tmp,
      tools: "none",
      lark: "none",
      strictNoTools: true,
      timeoutSec: 30,
      logFile: path.join(tmp, "iso.log"),
    });
    assert.equal(resIsolated.ok, true);
    const isoEnv = JSON.parse(resIsolated.text) as { path: string; byted: string | null; guard: string | null };
    assert.equal(isoEnv.guard, "none");
    assert.equal(isoEnv.byted, null, "strictNoTools 不得注入 PA_BYTEDCLI_REAL");
    assert.equal(isoEnv.path.includes(path.join(ROOT, "bin", "tools")), false, "strictNoTools 不得向 PATH 注入 bin/tools");
    assert.equal(isoEnv.path.includes(path.join(ROOT, "bin", "brain")), false, "strictNoTools 不得向 PATH 注入 bin/brain");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("truncateLine 单行紧凑截断：压平空白且绝不比原串更长", () => {
  assert.equal(truncateLine("短文本", 10), "短文本");
  assert.equal(truncateLine("  多行\n文本\t测试  ", 20), "多行 文本 测试");
  assert.equal(truncateLine("刚好五个字", 5), "刚好五个字");
  const cut = truncateLine("这是一段超过十个字符的较长单行文本", 10);
  assert.equal(cut.length, 10);
  assert.ok(cut.endsWith("…"));
  assert.ok(!cut.includes("\n"));
});

test("CLI 渐进式自文档发现与 bin/brain/pa：pa board / pa command --help / pa context query --help / pa kb --help", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-cli-discover-"));
  try {
    const cfgFile = path.join(tmp, "config.yaml");
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({
        data_dir: path.join(tmp, "data"),
        owner: { open_id: "ou_owner" },
        bins: { lark: path.resolve("test/stubs/lark-cli"), acpx: path.resolve("test/stubs/acpx") },
        harnesses: { stub: { type: "acpx", agent: "stub" } },
        roles: { brain: "stub" },
        context: { enabled: true },
        kb: { enabled: true, provider: "llm_wiki" },
      }),
    );
    const app = createApp(loadConfig(cfgFile));
    app.store.set("board.tasklist", "tl_test_guid_999");
    app.store.set("board.section.inbox", "sec_inbox_999");
    app.store.set("board.section.dispatch", "sec_dispatch_999");

    // Commands.list / Commands.describe 离线校验
    assert.ok(app.commands.list().some((c) => c.name === "context.item_create"));
    const desc = app.commands.describe("context.item_create");
    assert.ok(desc);
    assert.equal(desc.name, "context.item_create");
    assert.ok(Array.isArray(desc.schema.required) && desc.schema.required.includes("title"));
    assert.equal(app.commands.describe("nonexistent.cmd"), undefined);
    app.store.db.close();

    const paBrainBin = path.join(ROOT, "bin", "brain", "pa");
    const runPa = (args: string[]) =>
      spawnSync(paBrainBin, args, {
        env: { ...process.env, PA_CONFIG: cfgFile },
        encoding: "utf8",
      });

    // 1) pa board & pa board --json（未知参数报错）
    const bText = runPa(["board"]);
    assert.equal(bText.status, 0, bText.stderr);
    assert.match(bText.stdout, /tl_test_guid_999/);
    assert.match(bText.stdout, /sec_inbox_999/);
    const bJson = runPa(["board", "--json"]);
    assert.equal(bJson.status, 0, bJson.stderr);
    const parsedBoard = JSON.parse(bJson.stdout) as { tasklist: string; sections: { key: string; guid: string }[] };
    assert.equal(parsedBoard.tasklist, "tl_test_guid_999");
    assert.equal(parsedBoard.sections.find((s) => s.key === "dispatch")?.guid, "sec_dispatch_999");
    const bBad = runPa(["board", "--jsno"]);
    assert.notEqual(bBad.status, 0, "pa board 拼写错误选项应报错而非静默忽略");

    // 2) pa command --help / help --json & pa command <name> --help（含 enum 默认值与数组格式）
    const cmdList = runPa(["command", "--help"]);
    assert.equal(cmdList.status, 0, cmdList.stderr);
    assert.match(cmdList.stdout, /context\.item_create/);
    const cmdHelpListJson = runPa(["command", "help", "--json"]);
    assert.equal(cmdHelpListJson.status, 0, cmdHelpListJson.stderr);
    assert.ok((JSON.parse(cmdHelpListJson.stdout) as { name: string }[]).some((c) => c.name === "kb.write"));
    const cmdHelp = runPa(["command", "context.item_create", "--help"]);
    assert.equal(cmdHelp.status, 0, cmdHelp.stderr);
    assert.match(cmdHelp.stdout, /title（必填）/);
    assert.match(cmdHelp.stdout, /"todo" \| "ask_me"/);
    assert.match(cmdHelp.stdout, /默认="todo"/, "enum 字段的默认值也应输出");
    const projUpsertHelp = runPa(["command", "context.project_upsert", "--help"]);
    assert.equal(projUpsertHelp.status, 0, projUpsertHelp.stderr);
    assert.match(projUpsertHelp.stdout, /\(string，长度 1\.\.80\)\[\]/);
    const cmdHelpJson = runPa(["command", "kb.write", "--help", "--json"]);
    assert.equal(cmdHelpJson.status, 0, cmdHelpJson.stderr);
    assert.equal((JSON.parse(cmdHelpJson.stdout) as { name: string }).name, "kb.write");

    // 3) pa context query --help / pa kb --help，以及 `--` 之后与选项值中的 `--help`/`-h` 不被误劫持
    const qHelp = runPa(["context", "query", "--help"]);
    assert.equal(qHelp.status, 0, qHelp.stderr);
    assert.match(qHelp.stdout, /overview/);
    assert.match(qHelp.stdout, /project/);
    const qLitProj = runPa(["context", "query", "project", "--", "--help"]);
    assert.equal(qLitProj.status, 0, qLitProj.stderr);
    assert.match(qLitProj.stdout, /未找到项目：--help/, "`--` 之后的 --help 不得被劫持为帮助");
    const qLitValEq = runPa(["context", "query", "items", "--q=-h"]);
    assert.equal(qLitValEq.status, 0, qLitValEq.stderr);
    assert.match(qLitValEq.stdout, /无匹配事项/, "--q=-h 选项值不得被劫持为帮助");
    const qLitValSep = runPa(["context", "query", "items", "--q", "-h"]);
    assert.doesNotMatch(qLitValSep.stdout, /用法：pa context query/, "--q 后的 -h 不得被劫持打印帮助");
    const kbHelp = runPa(["kb", "--help"]);
    assert.equal(kbHelp.status, 0, kbHelp.stderr);
    assert.match(kbHelp.stdout, /search/);
    assert.match(kbHelp.stdout, /command kb\.write/);
    const kbLitSearch = runPa(["kb", "search", "--", "--help"]);
    assert.doesNotMatch(kbLitSearch.stdout, /用法：pa kb/, "`pa kb search -- --help` 不得被劫持打印帮助");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
