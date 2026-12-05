/**
 * Phase 4 专项回归测试：
 *   1. 自包含飞书派单卡片严格遵守 20 KB UTF-8 JSON 安全预算，超长 diff_stat / review / verify 渐进收敛且零 Web 派单链接；
 *   2. 派单终态自动将完整 .patch 与超长审查/校验报告作为文件消息发往主人私聊（> 2 MiB 截断提示），且支持按钮「发送完整 Diff」；
 *   3. `pa delivery ls / diff / log` 与机器人 `/list` 提供全局派单视图与终端审阅闭环；
 *   4. 模式 1（仅工作上下文）与模式 2（仅任务交付）独立启停与启动 preflight 遗留旧看板派单告警。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.ts";
import type { Ctx } from "../src/engine.ts";
import {
  buildDispatchPatchAttachment,
  buildOverflowCheckEffects,
  MAX_ATTACHMENT_BYTES,
  MAX_CARD_REVIEW_BYTES,
  MAX_CARD_VERIFY_BYTES,
  MAX_DISPATCH_CARD_BYTES,
} from "../../../packages/workflow/src/attachments.ts";
import { dispatchCard, type DispatchCardView } from "../../../packages/workflow/src/adapters/feishu/index.ts";
import { formatDeliveryDiff, formatDeliveryList, formatDeliveryLog } from "../src/delivery/cli.ts";
import type { DispatchPayload } from "../../../packages/workflow/src/dispatch.ts";
import { findLegacyBoardDispatches, getDeliveryBot, getDeliveryDispatcher, getWorkflowDb } from "../src/delivery/index.ts";
import { createApp } from "../src/modules.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STUBS = path.join(ROOT, "test", "stubs");

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function mkRepo(dir: string): { repo: string; base: string } {
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "app.ts"), "export const x = 1;\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  const base = git("rev-parse", "HEAD");
  return { repo, base };
}

function writeCfg(dir: string, extra: Record<string, unknown> = {}): string {
  const file = path.join(dir, "config.yaml");
  fs.writeFileSync(
    file,
    JSON.stringify({
      config_version: 2,
      data_dir: path.join(dir, "data"),
      bins: { lark: path.join(STUBS, "lark-cli"), acpx: path.join(STUBS, "acpx") },
      harnesses: { claude: { agent: "claude" }, codex: { agent: "codex" } },
      roles: { brain: "claude", reviewer: "codex" },
      owner: { open_id: "ou_owner" },
      engine: { retry_base_ms: 20, retry_max_ms: 50 },
      ...extra,
    }),
  );
  return file;
}

describe("Phase 4：任务交付自包含飞书闭环与独立启停", () => {
  it("dispatchCard 在超大 diffStat / 50KB 审查报告 / 30KB 校验日志下仍严格 <= 20 KB 且零 /dispatches 链接", () => {
    const hugeDiffStat = Array.from({ length: 200 }, (_, i) => ` src/module_${i}.ts | ${i + 10} +++++-----`).join("\n");
    const hugeReview = "审查意见详情：发现边界条件漏洞与异常处理缺陷。".repeat(2500);
    const hugeVerify = "FAIL test/case.test.ts: expected true to equal false\n".repeat(700);
    assert.ok(Buffer.byteLength(hugeReview, "utf8") > 50_000);
    assert.ok(Buffer.byteLength(hugeVerify, "utf8") > 30_000);

    const view: DispatchCardView = {
      id: "dispatch:local:big1:1",
      guid: "local:big1",
      summary: "重构支付网关与对账逻辑",
      state: "needs_human",
      terminal: true,
      reason: "rejected",
      error: "err ".repeat(400),
      harness: "codex",
      reviewer: "claude",
      round: 2,
      maxRounds: 2,
      attempts: 1,
      cancelRequested: false,
      elapsedMs: 90_000,
      costUsd: 0.42,
      dispatchNo: 2,
      checks: [
        { kind: "command", name: "校验命令 `npm test`", status: "fail", detail: hugeVerify },
        { kind: "review", name: "claude 审查", status: "fail", detail: hugeReview },
      ],
      checksRound: 2,
      branch: "pa/big1",
      diffStat: hugeDiffStat,
      attachments: ["local_big1_1.patch", "local_big1_1-review.md", "local_big1_1-verify.txt"],
      delivery: "none",
      deliveryUrl: "",
      deliveryError: "",
      actions: ["dispatch.send_patch", "dispatch.retry", "dispatch.rework", "dispatch.switch_harness", "delivery.merge_local", "delivery.discard"],
    };

    const json = dispatchCard(view, { harnesses: ["claude", "codex"], notice: "已执行操作 ".repeat(200) });
    const serialized = JSON.stringify(json);
    const bytes = Buffer.byteLength(serialized, "utf8");
    assert.ok(bytes <= MAX_DISPATCH_CARD_BYTES, `卡片 JSON 字节数 ${bytes} 超过 20 KB 上限 ${MAX_DISPATCH_CARD_BYTES}`);
    assert.ok(!serialized.includes("/dispatches"), "派单卡片不得包含已下线的 Web /dispatches 链接");
    assert.match(serialized, /dispatch\.send_patch/, "应包含「发送完整 Diff」按钮");
    assert.match(serialized, /pa delivery diff/, "应给出终端审阅指令");
  });

  it("补丁与超长报告附件：生成 .patch（超 2 MiB 自动截断）与超长 review/verify 溢出文件，并支持 dispatch.send_patch 私聊发送", async () => {
    const dir = mkTmp("pa-p4-attach-");
    const prevState = process.env.STUB_STATE;
    const stubStateFile = path.join(dir, "stub-state.json");
    process.env.STUB_STATE = stubStateFile;
    try {
      const { repo, base } = mkRepo(dir);
      const app = createApp(
        loadConfig(
          writeCfg(dir, {
            context: { enabled: false },
            delivery: { enabled: true, dispatch: { repos: { demo: { path: repo } } } },
          }),
        ),
      );
      try {
        // 1) 在 worktree 上提交一处普通改动 + 校验 dispatch.send_patch 经 outbox 投递文件消息到 lark-cli 桩
        const wt = path.join(app.cfg.dataDir, "worktrees", "patch1");
        execFileSync("git", ["-C", repo, "worktree", "add", "-q", "-b", "pa/patch1", wt]);
        fs.writeFileSync(path.join(wt, "app.ts"), "export const x = 2;\nexport const y = 3;\n");
        execFileSync("git", ["-C", wt, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-aqm", "feat: update app"]);

        const wf = getWorkflowDb(app)!;
        const dispatchId = "dispatch:local:patch1:1";
        wf.enqueue({
          id: dispatchId,
          kind: "dispatch",
          ref: "local:patch1",
          state: "accepted",
          payload: {
            guid: "local:patch1",
            summary: "[codex] 更新 app.ts",
            description: "repo: demo",
            harness: "codex",
            reviewer: "claude",
            verify: "",
            cwd: wt,
            branch: "pa/patch1",
            base,
            round: 1,
            maxRounds: 2,
            checkpoints: {},
            report: "done",
            feedback: "",
            history: [],
          } satisfies DispatchPayload,
        });
        wf.db.prepare("UPDATE wf_work SET terminal = 1, outcome = 'accepted', reason = 'passed' WHERE id = ?").run(dispatchId);

        const r = await app.commands.exec("dispatch.send_patch", { id: dispatchId }, { source: "card", actor: "ou_owner" });
        assert.equal(r.ok, true);
        assert.match(r.message, /已发送完整补丁文件/);
        await app.engine.drain(["effect"]);

        const st = JSON.parse(fs.readFileSync(stubStateFile, "utf8")) as {
          messages: Array<{ msg_type?: string; file?: string; content?: string; to?: string; as?: string }>;
        };
        const fileMsg = st.messages.find((m) => m.msg_type === "file");
        assert.ok(fileMsg, "应经 outbox 发送 file 消息给主人");
        assert.equal(fileMsg.to, "ou_owner");
        assert.equal(fileMsg.as, "bot");
        assert.match(fileMsg.file ?? "", /^attachments\/.*\.patch$/);
        assert.match(fileMsg.content ?? "", /\+export const x = 2;/);

        // 2) 超大改动 (> 2 MiB) 截断并附带 pa delivery diff 指引
        const bigLine = "const payload = '" + "A".repeat(1000) + "';\n";
        fs.writeFileSync(path.join(wt, "big.ts"), bigLine.repeat(2400)); // ~2.4 MiB
        execFileSync("git", ["-C", wt, "add", "big.ts"]);
        execFileSync("git", ["-C", wt, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "add big"]);
        const bigPatch = await buildDispatchPatchAttachment(app.cfg.dataDir, dispatchId, wt, base, "-big");
        assert.ok(bigPatch);
        assert.equal(bigPatch.truncated, true);
        assert.ok(bigPatch.bytes <= MAX_ATTACHMENT_BYTES);
        const bigBody = fs.readFileSync(path.join(app.cfg.dataDir, bigPatch.relPath), "utf8");
        assert.match(bigBody, /超过 2 MiB 上限已截断/);
        assert.match(bigBody, /pa delivery diff/);

        // 3) 超长 review (> 4 KB) 与 verify (> 2 KB) 自动生成 .md / .txt 文件发送副作用
        const overflow = buildOverflowCheckEffects(app.cfg.dataDir, dispatchId, [
          { kind: "review", name: "claude 审查", status: "fail", detail: "R".repeat(MAX_CARD_REVIEW_BYTES + 500) },
          { kind: "command", name: "npm test", status: "fail", detail: "V".repeat(MAX_CARD_VERIFY_BYTES + 500) },
        ]);
        assert.equal(overflow.effects.length, 2);
        assert.ok(overflow.filenames.some((f) => f.endsWith("-review.md")));
        assert.ok(overflow.filenames.some((f) => f.endsWith("-verify.txt")));
      } finally {
        app.store.db.close();
      }
    } finally {
      if (prevState === undefined) delete process.env.STUB_STATE;
      else process.env.STUB_STATE = prevState;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("全局派单视图：pa delivery ls / diff / log 与机器人 /list", async () => {
    const dir = mkTmp("pa-p4-cli-");
    try {
      const { repo, base } = mkRepo(dir);
      const app = createApp(
        loadConfig(
          writeCfg(dir, {
            context: { enabled: false },
            delivery: { enabled: true, dispatch: { repos: { demo: { path: repo } } } },
          }),
        ),
      );
      try {
        const wt = path.join(app.cfg.dataDir, "worktrees", "cli1");
        execFileSync("git", ["-C", repo, "worktree", "add", "-q", "-b", "pa/cli1", wt]);
        fs.writeFileSync(path.join(wt, "app.ts"), "export const x = 99;\n");
        execFileSync("git", ["-C", wt, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-aqm", "cli change"]);

        const wf = getWorkflowDb(app)!;
        const id = "dispatch:local:cli1:1";
        wf.enqueue({
          id,
          kind: "dispatch",
          ref: "local:cli1",
          state: "accepted",
          payload: {
            guid: "local:cli1",
            summary: "[codex] 修复配置校验",
            description: "repo: demo",
            harness: "codex",
            reviewer: "claude",
            verify: "",
            cwd: wt,
            branch: "pa/cli1",
            base,
            round: 1,
            maxRounds: 2,
            checkpoints: {},
            report: "done",
            feedback: "",
            history: [],
          } satisfies DispatchPayload,
        });
        wf.db.prepare("UPDATE wf_work SET terminal = 1, outcome = 'accepted', reason = 'passed' WHERE id = ?").run(id);
        const logFile = path.join(app.cfg.dataDir, "runs", "cli1", "worker-1-1.log");
        fs.mkdirSync(path.dirname(logFile), { recursive: true });
        fs.writeFileSync(logFile, "line-a\nline-b\nline-c\n");
        const stepId = wf.startStep({ work_id: id, name: "worker#1", harness: "codex", log: logFile });
        wf.endStep(stepId, "ok", "完成");
        app.ledger.recordUsageRow({
          work_id: id,
          work_kind: "dispatch",
          work_ref: "local:cli1",
          work_summary: "[codex] 修复配置校验",
          step_name: "worker#1",
          harness: "codex",
          at: Date.now(),
          tokens_in: 1000,
          tokens_out: 200,
          cost_usd: 0.05,
          duration_ms: 100,
        });

        const lsOut = formatDeliveryList(app, { state: "review" });
        assert.match(lsOut, /dispatch:local:cli1:1/);
        assert.match(lsOut, /修复配置校验/);
        assert.match(lsOut, /\$0\.05/);

        const diffStat = await formatDeliveryDiff(app, id, { stat: true });
        assert.match(diffStat, /app\.ts/);
        const fullDiff = await formatDeliveryDiff(app, "local:cli1");
        assert.match(fullDiff, /\+export const x = 99;/);

        const logOut = formatDeliveryLog(app, id, { step: "worker#1", tail: 2 });
        assert.match(logOut, /worker#1/);
        assert.match(logOut, /line-b\nline-c/);

        const botList = await getDeliveryBot(app)!.handle("/list", { messageId: "om_l1", attempt: 1 } as Ctx & { messageId: string });
        assert.match(botList, /dispatch:local:cli1:1/);
        assert.match(botList, /pa delivery diff/);
      } finally {
        app.store.db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("模式 1 与模式 2 独立启停 + 升级遗留旧看板派单 preflight 检测", async () => {
    const dir = mkTmp("pa-p4-modes-");
    try {
      // 模式 1：仅工作上下文（context.enabled=true, delivery.enabled=false）
      const m1Dir = path.join(dir, "m1");
      fs.mkdirSync(m1Dir, { recursive: true });
      const m1 = createApp(loadConfig(writeCfg(m1Dir, { context: { enabled: true }, delivery: { enabled: false } })));
      try {
        assert.equal(m1.daemon.hasFeature("context"), true);
        assert.equal(m1.daemon.hasFeature("delivery"), false);
        assert.equal(m1.commands.has("dispatch.create"), false, "模式 1 不注册派单命令");
        assert.equal(m1.commands.has("delivery.merge_local"), false, "模式 1 不注册交付命令");
        assert.equal(m1.commands.has("context.refresh"), true, "模式 1 正常注册工作上下文命令");
        const subs = m1.events.subscriptions().map((s) => s.key);
        assert.ok(subs.includes("card.action.trigger"), "模式 1 保留内核 card.action.trigger 长连接，主动卡片按钮可用");
        assert.ok(!subs.includes("im.message.receive_v1"), "模式 1 不订阅机器人私聊消息");
      } finally {
        m1.store.db.close();
      }

      // 模式 2：仅任务交付（context.enabled=false, delivery.enabled=true）
      const m2Dir = path.join(dir, "m2");
      fs.mkdirSync(m2Dir, { recursive: true });
      const m2 = createApp(loadConfig(writeCfg(m2Dir, { context: { enabled: false }, delivery: { enabled: true } })));
      try {
        assert.equal(m2.daemon.hasFeature("context"), false);
        assert.equal(m2.daemon.hasFeature("delivery"), true);
        assert.equal(m2.commands.has("dispatch.create"), true);
        assert.equal(m2.commands.has("dispatch.send_patch"), true);
        assert.equal(m2.commands.has("context.refresh"), false);
        assert.ok(getDeliveryDispatcher(m2), "模式 2 构造 Dispatcher");
        const kb = await m2.sync.kbSearch({ channel: "cli", actorId: "owner" }, "任意词");
        assert.deepEqual(kb, { text: "", hits: [] }, "模式 2 关闭左域时 kbSearch 降级为空");

        // 遗留旧版飞书看板派单（ref 非 local:/ctx:）检测
        m2.ledger.enqueue({ id: "dispatch:old_board_guid:1", kind: "dispatch", ref: "old_board_guid", state: "executing", payload: { guid: "old_board_guid" } });
        m2.ledger.enqueue({ id: "dispatch:local:new1:1", kind: "dispatch", ref: "local:new1", state: "queued", payload: { guid: "local:new1" } });
        const legacy = findLegacyBoardDispatches(m2.ledger);
        assert.deepEqual(legacy.map((w) => w.id), ["dispatch:old_board_guid:1"]);
        // preflight 只告警不阻塞启动
        await m2.daemon.runPreflights();
      } finally {
        m2.store.db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
