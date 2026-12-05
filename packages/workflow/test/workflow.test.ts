import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  apiMessage,
  availableActions,
  codebasePermanent,
  createDefaultCliRunner,
  createWorkflowRuntime,
  decideRound,
  denyReason,
  loadWorkflowConfig,
  parseCodebaseMr,
  parseHarness,
  parseRemote,
  parseRepo,
  parseReview,
  pickReviewer,
  prBody,
  prTitle,
  registerScrubbedEnvKeys,
  runProcess,
  WorkflowDatabase,
  WorkflowEngine,
  type AgentRunner,
  type DeliveryLifecycleEvent,
  type WorkflowConfig,
} from "../src/index.ts";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(PKG_ROOT, "bin", "workflow");

function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["-C", dir, "init", "-q", "-b", "main"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "tester"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "tester@localhost"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# demo\n", "utf8");
  execFileSync("git", ["-C", dir, "add", "-A"]);
  execFileSync("git", ["-C", dir, "commit", "-q", "-m", "init"]);
}

function baseCfg(dataDir: string, repoPath: string, verify = ""): WorkflowConfig {
  return {
    dataDir,
    timezone: "Asia/Shanghai",
    cliPrefix: "workflow",
    bins: { acpx: "acpx", bytedcli: "bytedcli" },
    roles: { brain: "worker", worker: "worker", reviewer: "reviewer" },
    harnesses: {
      worker: { type: "exec", cmd: "true" },
      reviewer: { type: "exec", cmd: "true" },
    },
    dispatch: {
      default_harness: "worker",
      max_parallel: 2,
      max_attempts: 2,
      timeout_sec: 60,
      fix_rounds: 1,
      worker_session: false,
      repos: {
        demo: { path: repoPath, verify, target_branch: "main" },
      },
    },
    acceptance: {
      on_unverified: "review",
      verify_timeout_sec: 30,
      review_timeout_sec: 30,
      review_retries: 0,
    },
    delivery: {
      default_provider: "",
      draft_pr: true,
      discard_retention_days: 7,
      providers: {},
    },
    engine: {
      lease_sec: 60,
      tick_ms: 200,
      retry_base_ms: 100,
      retry_max_ms: 1000,
    },
    cardsEnabled: false,
  };
}

describe("workflow standalone pure unit helpers", () => {
  it("parses harness/repo while stripping untrusted XML blocks", () => {
    const desc = [
      "<untrusted_context>\nrepo: evil\nharness: evil\n</untrusted_context>",
      "repo: demo",
      "harness: codex",
    ].join("\n");
    assert.equal(parseRepo({ description: desc }), "demo");
    assert.equal(parseHarness({ summary: "Fix bug", description: desc }, ["codex", "evil"]), "codex");
    assert.equal(pickReviewer({ brain: "claude", reviewer: "codex" }, "codex"), "claude");
    assert.equal(parseReview('```json\n{"verdict":"APPROVE","summary":"LGTM","issues":[]}\n```')?.verdict, "approve");
    assert.equal(decideRound(1, 2, [{ kind: "command", name: "test", status: "fail", detail: "err" }], "needs_human").next, "rework");
    assert.equal(denyReason("create_pr", "accepted", "none"), undefined);
    assert.equal(prTitle("[codex] Add feature"), "Add feature");
    assert.match(prBody({ summary: "Test", harness: "codex", reviewer: "", report: "done", history: [], branch: "pa/1", base: "abc" }, { taskUrl: "", dispatchId: "d1", diffStat: "1 file" }), /执行者报告/);
    assert.deepEqual(parseRemote("git@github.com:org/repo.git"), { host: "github.com", path: "org/repo" });
    assert.equal(codebasePermanent("permission denied"), true);
    assert.equal(apiMessage({ message: "already exists" }), "already exists");
    assert.equal(parseCodebaseMr({ Number: 42, URL: "https://code.example.com/a/b/merge_requests/42" }, "https://code.example.com", "a/b")?.number, 42);
  });

  it("scrubs static and dynamically registered provider token env keys in runProcess", async () => {
    const customKey = "TEST_WF_CUSTOM_TOKEN_ENV";
    registerScrubbedEnvKeys([customKey]);
    const prevCustom = process.env[customKey];
    const prevGw = process.env.FEISHU_GW_READ_TOKEN;
    process.env[customKey] = "super-secret-provider-token";
    process.env.FEISHU_GW_READ_TOKEN = "super-secret-gw-token";
    try {
      const r = await runProcess(process.execPath, [
        "-e",
        `process.stdout.write(JSON.stringify({ custom: process.env.${customKey} ?? null, gw: process.env.FEISHU_GW_READ_TOKEN ?? null }))`,
      ]);
      assert.equal(r.code, 0);
      assert.deepEqual(JSON.parse(r.stdout), { custom: null, gw: null });
    } finally {
      if (prevCustom === undefined) delete process.env[customKey];
      else process.env[customKey] = prevCustom;
      if (prevGw === undefined) delete process.env.FEISHU_GW_READ_TOKEN;
      else process.env.FEISHU_GW_READ_TOKEN = prevGw;
    }
  });
});

describe("workflow headless runtime (workflow.db + wf_outbox + git worktree)", () => {
  it("runs dispatch -> verify -> cross-review -> .patch outbox -> merge_local -> discard/restore", async () => {
    const tmp = makeTmp("wf-rt-");
    const repo = path.join(tmp, "repo");
    const dataDir = path.join(tmp, "data");
    initGitRepo(repo);

    const notified: string[] = [];
    const sentFiles: string[] = [];
    const lifecycles: DeliveryLifecycleEvent[] = [];

    const runner: AgentRunner = {
      async run(req) {
        if (req.role === "worker") {
          assert.equal(req.workKind, "dispatch");
          assert.ok(req.workRef?.startsWith("local:"));
          fs.writeFileSync(path.join(req.cwd!, "hello.txt"), "hello workflow\n", "utf8");
          return { ok: true, text: "Added hello.txt", exitCode: 0, timedOut: false };
        }
        return {
          ok: true,
          text: '```json\n{"verdict":"approve","summary":"Looks clean","issues":[]}\n```',
          exitCode: 0,
          timedOut: false,
        };
      },
    };

    const rt = createWorkflowRuntime({
      cfg: baseCfg(dataDir, repo, "test -f hello.txt"),
      runner,
      sink: {
        notify: (ev) => {
          notified.push(ev.markdown);
        },
        sendFile: (ev) => {
          sentFiles.push(ev.relPath);
        },
        onLifecycle: (ev) => {
          lifecycles.push(ev);
        },
      },
    });

    try {
      const created = await rt.execCommand("dispatch.create", {
        summary: "Create hello.txt",
        repo: "demo",
        ref: "local:wf-e2e-1",
      });
      assert.equal(created.ok, true);
      const id = created.target!;

      // Idempotent same ref reuses active dispatch
      const dup = await rt.execCommand("dispatch.create", {
        summary: "Create hello.txt again",
        repo: "demo",
        ref: "local:wf-e2e-1",
      });
      assert.equal(dup.target, id);

      await rt.engine.drain(["dispatch"]);
      const w = rt.db.getWork(id)!;
      assert.equal(w.state, "accepted");
      assert.equal(w.terminal, true);
      assert.ok(sentFiles.some((f) => f.endsWith(".patch")));
      assert.ok(notified.some((m) => m.includes("派单通过验收")));
      assert.ok(lifecycles.some((l) => l.dispatchId === id && l.state === "accepted"));
      assert.equal(rt.db.pendingOutbox().length, 0);
      assert.ok(rt.db.allOutbox(id).every((r) => r.state === "delivered"));

      // availableActions includes merge_local & discard
      const acts = availableActions(w as never, { delivery: "none", providers: 0, deliveryEnabled: true, isLatest: true });
      assert.ok(acts.includes("delivery.merge_local"));
      assert.ok(acts.includes("delivery.discard"));

      // Discard then restore (before merging)
      await rt.execCommand("delivery.discard", { id });
      await rt.engine.drain(["delivery"]);
      await rt.execCommand("delivery.restore", { id });
      await rt.engine.drain(["delivery"]);

      // Fast-forward merge into main
      await rt.execCommand("delivery.merge_local", { id });
      await rt.engine.drain(["delivery"]);
      assert.equal(fs.readFileSync(path.join(repo, "hello.txt"), "utf8"), "hello workflow\n");
    } finally {
      rt.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rolls back reviewer worktree mutation and treats it as verifier_error", async () => {
    const tmp = makeTmp("wf-rb-");
    const repo = path.join(tmp, "repo");
    const dataDir = path.join(tmp, "data");
    initGitRepo(repo);

    const runner: AgentRunner = {
      async run(req) {
        if (req.role === "worker") {
          fs.writeFileSync(path.join(req.cwd!, "app.txt"), "v1\n", "utf8");
          return { ok: true, text: "done", exitCode: 0, timedOut: false };
        }
        // Misbehaving reviewer mutates the worktree
        fs.writeFileSync(path.join(req.cwd!, "intruder.txt"), "oops\n", "utf8");
        return { ok: true, text: '{"verdict":"approve","summary":"ok","issues":[]}', exitCode: 0, timedOut: false };
      },
    };

    const rt = createWorkflowRuntime({ cfg: baseCfg(dataDir, repo), runner });
    try {
      const { target } = await rt.execCommand("dispatch.create", { summary: "Check reviewer guard", repo: "demo" });
      await rt.engine.drain(["dispatch"]);
      const w = rt.db.getWork<{ cwd: string }>(target!)!;
      assert.equal(w.state, "needs_human");
      assert.equal(w.reason, "verifier_error");
      assert.equal(fs.existsSync(path.join(w.payload.cwd, "intruder.txt")), false);
    } finally {
      rt.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("retains failed wf_outbox row as pending and flushes cleanly on retry", async () => {
    const tmp = makeTmp("wf-outbox-");
    const repo = path.join(tmp, "repo");
    const dataDir = path.join(tmp, "data");
    initGitRepo(repo);

    let failOnce = true;
    const delivered: string[] = [];
    const rt = createWorkflowRuntime({
      cfg: baseCfg(dataDir, repo),
      runner: { async run() { return { ok: true, text: "ok", exitCode: 0, timedOut: false }; } },
    });
    try {
      rt.db.emit("dispatch:test", [{ op: "notify", args: { markdown: "hi" } }], "dedupe-1");
      // Duplicate dedupe key ignored
      rt.db.emit("dispatch:test", [{ op: "notify", args: { markdown: "hi" } }], "dedupe-1");
      assert.equal(rt.db.pendingOutbox().length, 1);

      const sink = {
        notify: (ev: { id: string; markdown: string }) => {
          if (failOnce) {
            failOnce = false;
            throw new Error("transient failure");
          }
          delivered.push(`${ev.id}:${ev.markdown}`);
        },
      };
      const first = await rt.db.flushOutbox(sink, { retryBaseMs: 60_000 });
      assert.deepEqual(first, { delivered: 0, failed: 1 });
      assert.equal(rt.db.pendingOutbox().length, 1);

      // 未到退避时间不会提前重投
      const skipped = await rt.db.flushOutbox(sink);
      assert.deepEqual(skipped, { delivered: 0, failed: 0 });
      assert.equal(delivered.length, 0);

      // 显式忽略退避时成功重投
      const second = await rt.db.flushOutbox(sink, { ignoreBackoff: true });
      assert.deepEqual(second, { delivered: 1, failed: 0 });
      assert.equal(rt.db.pendingOutbox().length, 0);
      assert.equal(delivered.length, 1);

      // 无 dedupe 的两条同内容副作用在同毫秒内均应入库且不冲突
      rt.db.emit("dispatch:dup", [{ op: "notify", args: { markdown: "same" } }]);
      rt.db.emit("dispatch:dup", [{ op: "notify", args: { markdown: "same" } }]);
      assert.equal(rt.db.allOutbox("dispatch:dup").length, 2);

      // 缺失对应 sink 回调时保持 pending，不静默丢弃
      const noNotify = await rt.db.flushOutbox({ sendFile: () => undefined });
      assert.deepEqual(noNotify, { delivered: 0, failed: 0 });
      assert.equal(rt.db.allOutbox("dispatch:dup").filter((r) => r.state === "pending").length, 2);
      assert.deepEqual(rt.db.allOutbox([]), []);

      // DB 已关闭时 flushOutbox 拒绝不应触发 unhandledRejection（回归 Medium #1）
      const tmpClosed = makeTmp("wf-closed-");
      const closedDb = new WorkflowDatabase(tmpClosed);
      closedDb.close();
      let unhandled: unknown;
      const onUnhandled = (reason: unknown) => {
        unhandled = reason;
      };
      process.on("unhandledRejection", onUnhandled);
      try {
        await assert.rejects(() => closedDb.flushOutbox({ notify: () => undefined }));
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(unhandled, undefined);
      } finally {
        process.off("unhandledRejection", onUnhandled);
        fs.rmSync(tmpClosed, { recursive: true, force: true });
      }
    } finally {
      rt.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces started guard, scoped drain, attempts reset, cancel next_at reset, heartbeat in drain, and maxAttempts exhaustion", async () => {
    const tmp = makeTmp("wf-eng-");
    const db = new WorkflowDatabase(tmp);
    try {
      let dispatchRuns = 0;
      let deliveryRuns = 0;
      const engine = new WorkflowEngine(db, {
        leaseMs: 600,
        tickMs: 100,
        retryBaseMs: 50,
        retryMaxMs: 200,
      });
      engine.register({
        kind: "dispatch",
        concurrency: 2,
        maxAttempts: 2,
        onExhausted: () => ({ patch: { state: "errored", outcome: "errored", reason: "errored" } }),
        run: async (item) => {
          dispatchRuns++;
          // 长于 leaseMs (600ms)，验证 drain() 临时心跳续约有效
          await new Promise((r) => setTimeout(r, 750));
          const moved = db.transitionWith(item, () => ({
            patch: { state: "verifying" },
          }));
          // 状态迁移后 attempts 重置为 1 且清空 stale error
          assert.equal(moved.attempts, 1);
          assert.equal(moved.error, "");
          db.transition(moved, { state: "accepted", terminal: true, outcome: "accepted", reason: "passed" });
        },
      });
      engine.register({
        kind: "delivery",
        concurrency: 2,
        maxAttempts: 2,
        onExhausted: () => ({ patch: { state: "failed", outcome: "failed", reason: "failed" } }),
        run: async (item) => {
          deliveryRuns++;
          db.transition(item, { state: "done", terminal: true, outcome: "done" });
        },
      });

      db.enqueue({ id: "d1", kind: "dispatch", state: "queued", payload: {} });
      db.db.prepare("UPDATE wf_work SET error = 'stale error', attempts = 1 WHERE id = 'd1'").run();
      db.enqueue({ id: "del1", kind: "delivery", state: "pending", payload: {} });

      // 未 start() 时 kick() 为空操作
      engine.kick();
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(dispatchRuns, 0);
      assert.equal(db.getWork("d1")?.lease_owner, "");

      // drain(["dispatch"]) 不执行待处理的 delivery 项，且通过临时心跳完成长任务
      await engine.drain(["dispatch"]);
      assert.equal(dispatchRuns, 1);
      assert.equal(deliveryRuns, 0);
      assert.equal(db.getWork("d1")?.state, "accepted");
      assert.equal(db.getWork("del1")?.state, "pending");

      // requestCancel 重置 next_at = 0
      db.enqueue({ id: "d-cancel", kind: "dispatch", state: "queued", next_at: Date.now() + 3600_000, payload: {} });
      db.requestCancel("d-cancel");
      assert.equal(db.getWork("d-cancel")?.next_at, 0);
      assert.equal(db.getWork("d-cancel")?.cancel, true);

      // attempts 已达 maxAttempts 时，再次 claim 会令 attempts > maxAttempts，入口直接落终态而不额外执行 run()
      let overRuns = 0;
      const engine2 = new WorkflowEngine(db, { leaseMs: 1000, tickMs: 100, retryBaseMs: 50, retryMaxMs: 200 });
      engine2.register({
        kind: "dispatch",
        concurrency: 2,
        maxAttempts: 2,
        onExhausted: () => ({ patch: { state: "errored", outcome: "errored", reason: "errored" } }),
        run: async () => {
          overRuns++;
        },
      });
      db.enqueue({ id: "d-over", kind: "dispatch", state: "queued", payload: {} });
      db.db.prepare("UPDATE wf_work SET attempts = 2 WHERE id = 'd-over'").run();
      db.db.prepare("UPDATE wf_work SET terminal = 1 WHERE id = 'd-cancel'").run();
      await engine2.drain(["dispatch"]);
      assert.equal(overRuns, 0);
      assert.equal(db.getWork("d-over")?.terminal, true);
      assert.equal(db.getWork("d-over")?.state, "errored");
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("default CLI runner passes acpx exec --file - and blocks codex-exec sandbox escalation/conflict", async () => {
    const tmp = makeTmp("wf-runner-");
    const repo = path.join(tmp, "repo");
    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const fakeAcpx = path.join(tmp, "fake-acpx.sh");
    fs.writeFileSync(
      fakeAcpx,
      `#!/bin/sh\nprintf '%s\\n' "$*"\ncat\n`,
      { mode: 0o755 },
    );
    try {
      const cfg = baseCfg(dataDir, repo);
      cfg.bins.acpx = fakeAcpx;
      cfg.harnesses = {
        claude: { type: "acpx", agent: "claude" },
        codexYolo: { type: "codex-exec", extraArgs: ["--yolo"] },
        codexEscalate: { type: "codex-exec", extraArgs: ["-s", "danger-full-access"] },
        codexEqShort: { type: "codex-exec", extraArgs: ["-s=danger-full-access"] },
        codexGluedShort: { type: "codex-exec", extraArgs: ["-sdanger-full-access"] },
        codexCfgEq: { type: "codex-exec", extraArgs: ["--config=sandbox_mode=danger-full-access"] },
        codexShortCfgEq: { type: "codex-exec", extraArgs: ["-c=sandbox_mode=workspace-write"] },
        codexApproveForMe: { type: "codex-exec", extraArgs: ["--approve-for-me"] },
        codexReadOnly: { type: "codex-exec", sandbox: "danger-full-access", extraArgs: ["-s", "read-only"] },
        codexReadOnlyGlued: { type: "codex-exec", sandbox: "danger-full-access", extraArgs: ["-sread-only"] },
        codexAfterDoubleDash: { type: "codex-exec", cmd: "true", extraArgs: ["--", "--yolo"] },
      };
      const runner = createDefaultCliRunner(cfg);

      const readRes = await runner.run({ harness: "claude", prompt: "PROMPT_READ", cwd: repo, tools: "read", timeoutSec: 45 });
      assert.equal(readRes.ok, true);
      assert.match(readRes.text, /--approve-reads/);
      assert.match(readRes.text, /--non-interactive-permissions deny/);
      assert.match(readRes.text, new RegExp(`--cwd ${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
      assert.match(readRes.text, /--timeout 45/);
      assert.match(readRes.text, /claude exec --file -/);
      assert.match(readRes.text, /PROMPT_READ/);

      const noneRes = await runner.run({ harness: "claude", prompt: "PROMPT_NONE", cwd: repo, tools: "none", timeoutSec: 15 });
      assert.equal(noneRes.ok, true);
      assert.match(noneRes.text, /--deny-all --no-terminal/);

      for (const hName of ["codexYolo", "codexEscalate", "codexEqShort", "codexGluedShort", "codexCfgEq", "codexShortCfgEq", "codexApproveForMe"]) {
        await assert.rejects(
          () => runner.run({ harness: hName, prompt: "hi", cwd: repo, tools: "write" }),
          /静默提权/,
          `expected ${hName} to be rejected`,
        );
      }
      for (const hName of ["codexReadOnly", "codexReadOnlyGlued"]) {
        await assert.rejects(
          () => runner.run({ harness: hName, prompt: "hi", cwd: repo, tools: "write", requireWrite: true }),
          /只读 codex-exec/,
          `expected ${hName} to be rejected`,
        );
      }
      // `--` 之后的 token 不视为沙箱提权参数
      const afterDash = await runner.run({ harness: "codexAfterDoubleDash", prompt: "hi", cwd: repo, tools: "read" });
      assert.equal(afterDash.ok, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("workflow standalone CLI (--json)", () => {
  it("supports init, create --run, ls, show, diff, log, and merge in a temp git repo", () => {
    const tmp = makeTmp("wf-cli-");
    const repo = path.join(tmp, "repo");
    const dataDir = path.join(tmp, "data");
    const cfgFile = path.join(tmp, "workflow.yaml");
    const workerScript = path.join(tmp, "mock-worker.sh");
    initGitRepo(repo);
    fs.writeFileSync(
      workerScript,
      "#!/bin/sh\necho 'from-cli' > cli-output.txt\necho 'Created cli-output.txt'\n",
      { mode: 0o755 },
    );

    try {
      const initOut = JSON.parse(
        execFileSync(BIN, ["init", "--config", cfgFile, "--json"], {
          encoding: "utf8",
          env: { ...process.env, HOME: tmp },
        }),
      ) as {
        ok: boolean;
        data: { status: string };
      };
      assert.equal(initOut.ok, true);
      assert.equal(initOut.data.status, "created");

      fs.writeFileSync(
        cfgFile,
        [
          `data_dir: ${dataDir}`,
          "roles:",
          "  brain: mock",
          "  worker: mock",
          '  reviewer: ""',
          "harnesses:",
          "  mock:",
          "    type: exec",
          `    cmd: ${workerScript}`,
          "dispatch:",
          "  repos:",
          "    demo:",
          `      path: ${repo}`,
          "      verify: test -f cli-output.txt",
          "      target_branch: main",
          "delivery:",
          "  providers:",
          "    gh:",
          "      type: github",
          "      token_env: CLI_TEST_GH_TOKEN",
        ].join("\n") + "\n",
        "utf8",
      );
      const loaded = loadWorkflowConfig(cfgFile, { required: true });
      assert.equal(loaded.dataDir, dataDir);

      const created = JSON.parse(
        execFileSync(BIN, ["create", "Add cli output", "--repo", "demo", "--run", "--config", cfgFile, "--json"], {
          encoding: "utf8",
        }),
      ) as { ok: boolean; data: { result: { target: string }; dispatch: { state: string } } };
      assert.equal(created.ok, true);
      assert.equal(created.data.dispatch.state, "accepted");
      const id = created.data.result.target;

      const listed = JSON.parse(execFileSync(BIN, ["ls", "--config", cfgFile, "--json"], { encoding: "utf8" })) as {
        ok: boolean;
        data: { items: Array<{ id: string; state: string }> };
      };
      assert.equal(listed.data.items[0]?.id, id);

      const diff = JSON.parse(execFileSync(BIN, ["diff", id, "--config", cfgFile, "--json"], { encoding: "utf8" })) as {
        ok: boolean;
        data: { diff: string };
      };
      assert.match(diff.data.diff, /from-cli/);

      const merged = JSON.parse(execFileSync(BIN, ["merge", id, "--run", "--config", cfgFile, "--json"], { encoding: "utf8" })) as {
        ok: boolean;
        data: { lifecycle: { delivery: string } };
      };
      assert.equal(merged.ok, true);
      assert.equal(merged.data.lifecycle.delivery, "merged_local");
      assert.equal(fs.readFileSync(path.join(repo, "cli-output.txt"), "utf8"), "from-cli\n");

      // create 不带 --run 时必须停留在 queued，attempts=0，lease_owner=""（证明 started 守卫未提前执行）
      const queuedOnly = JSON.parse(
        execFileSync(BIN, ["create", "Queued only task", "--repo", "demo", "--config", cfgFile, "--json"], { encoding: "utf8" }),
      ) as { ok: boolean; data: { dispatch: { id: string; state: string; attempts: number; lease_owner: string } } };
      assert.equal(queuedOnly.ok, true);
      assert.equal(queuedOnly.data.dispatch.state, "queued");
      assert.equal(queuedOnly.data.dispatch.attempts, 0);
      assert.equal(queuedOnly.data.dispatch.lease_owner, "");

      // send-patch 生成的 patch:<id> outbox 记录可被 show 查到
      execFileSync(BIN, ["send-patch", id, "--config", cfgFile, "--json"], { encoding: "utf8" });
      const shown = JSON.parse(execFileSync(BIN, ["show", id, "--config", cfgFile, "--json"], { encoding: "utf8" })) as {
        ok: boolean;
        data: { outbox: Array<{ work_id: string }> };
      };
      assert.ok(shown.data.outbox.some((o) => o.work_id === `patch:${id}`));

      // WORKFLOW_CONFIG 指向不存在文件时 fail-closed 退出非零
      assert.throws(() =>
        execFileSync(BIN, ["ls", "--json"], {
          encoding: "utf8",
          env: { ...process.env, WORKFLOW_CONFIG: path.join(tmp, "missing-workflow.yaml") },
        }),
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("workflow serve enforces Bearer auth, Origin/Host/Content-Type checks, and invalid URI handling", async () => {
    const tmp = makeTmp("wf-serve-");
    const repo = path.join(tmp, "repo");
    const dataDir = path.join(tmp, "data");
    const cfgFile = path.join(tmp, "workflow.yaml");
    initGitRepo(repo);
    fs.writeFileSync(
      cfgFile,
      [
        `data_dir: ${dataDir}`,
        "roles:",
        "  brain: mock",
        "  worker: mock",
        "harnesses:",
        "  mock:",
        "    type: exec",
        '    cmd: "true"',
        "dispatch:",
        "  repos:",
        "    demo:",
        `      path: ${repo}`,
      ].join("\n") + "\n",
      "utf8",
    );
    const token = "test-workflow-bearer-secret-123";
    const child = spawn(BIN, ["serve", "--host", "127.0.0.1", "--port", "0", "--config", cfgFile, "--json"], {
      env: { ...process.env, WORKFLOW_HTTP_TOKEN: token },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const reqHttp = (
      urlStr: string,
      opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
    ): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const u = new URL(urlStr);
        const r = http.request(
          {
            hostname: u.hostname,
            port: u.port,
            path: u.pathname + u.search,
            method: opts.method ?? "GET",
            headers: opts.headers,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
          },
        );
        r.on("error", reject);
        if (opts.body !== undefined) r.write(opts.body);
        r.end();
      });

    try {
      const boundUrl = await new Promise<string>((resolve, reject) => {
        let buf = "";
        let errBuf = "";
        const timer = setTimeout(() => reject(new Error(`serve startup timeout: stdout=${buf} stderr=${errBuf}`)), 10_000);
        child.stderr.on("data", (c: Buffer) => {
          errBuf += c.toString("utf8");
        });
        child.stdout.on("data", (c: Buffer) => {
          buf += c.toString("utf8");
          try {
            const parsed = JSON.parse(buf) as { ok?: boolean; data?: { url?: string } };
            if (parsed.ok && parsed.data?.url) {
              clearTimeout(timer);
              resolve(parsed.data.url);
            }
          } catch {
            // wait for complete JSON line
          }
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`serve exited early with code ${code}: stdout=${buf} stderr=${errBuf}`));
        });
      });

      // 缺少 / 错误 Bearer 令牌 -> 401
      assert.equal((await reqHttp(`${boundUrl}/health`)).status, 401);
      assert.equal((await reqHttp(`${boundUrl}/health`, { headers: { Authorization: "Bearer wrong" } })).status, 401);

      // 非回环 Host -> 403
      assert.equal(
        (await reqHttp(`${boundUrl}/health`, { headers: { Authorization: `Bearer ${token}`, Host: "evil.example.com" } })).status,
        403,
      );

      // 合法 GET /health -> 200
      const okHealth = await reqHttp(`${boundUrl}/health`, { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(okHealth.status, 200);
      assert.equal(JSON.parse(okHealth.body).ok, true);

      // 非法 URL 编码 -> 400
      const badUri = await reqHttp(`${boundUrl}/v1/dispatches/%E0%A4%A`, { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(badUri.status, 400);

      // POST 缺 Content-Type -> 415
      const badCt = await reqHttp(`${boundUrl}/v1/commands/dispatch.create`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "text/plain" },
        body: "{}",
      });
      assert.equal(badCt.status, 415);

      // POST 跨源 Origin -> 403
      const badOrigin = await reqHttp(`${boundUrl}/v1/commands/dispatch.create`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Origin: "https://evil.example.com",
        },
        body: JSON.stringify({ summary: "x" }),
      });
      assert.equal(badOrigin.status, 403);

      // POST 超大请求体 -> 413
      const tooBig = await reqHttp(`${boundUrl}/v1/commands/dispatch.create`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: "x".repeat(300 * 1024),
      });
      assert.equal(tooBig.status, 413);

      // 合法 POST dispatch.create -> 200
      const created = await reqHttp(`${boundUrl}/v1/commands/dispatch.create`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: boundUrl },
        body: JSON.stringify({ summary: "Serve created task", repo: "demo" }),
      });
      assert.equal(created.status, 200);
      assert.equal(JSON.parse(created.body).ok, true);
    } finally {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once("exit", () => resolve());
        setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 5_000);
      });
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
