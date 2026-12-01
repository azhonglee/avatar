/**
 * 独立 Subagent Review 发现项的专项回归测试（High #1-#3 + Medium #4-#6）：
 *   1. owner.open_id 为空时 owner_dm 严格 fail-closed（kbSearch / brainSnapshot / runBrainSession / proposeKbEntry）；
 *   2. 非主人通道 kbSearch 传 includeContent:false 或 wiki/* 缺失 content 时严格 fail-closed，绝不绕过 frontmatter 隔离；
 *   3. resolveSafeDataRelPath / formatDeliveryLog 拦截文件与目录符号链接逃逸，防 dataDir 越界外泄；
 *   4. 模式 2（context.enabled=false）无 kb.space 时 pa setup 正确识别为已初始化，不反复触发 initApp；
 *   5. 免打扰时段内手动 dispatch.send_patch（无 kind 的 file.send）立即放行，自动终态 result 附件仍受免打扰与类型开关约束；
 *   6. reconcileDelegations 覆盖可逆交付迁移（pr_open → discarded → restore/none），按 rev 排序，且 work.retry 拒绝 delivery 类型。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.ts";
import { getContextApi } from "../src/context/index.ts";
import { parseItemDelegations } from "../src/context/views.ts";
import type { DeliveryPayload } from "../src/delivery/body.ts";
import { formatDeliveryLog } from "../src/delivery/cli.ts";
import { nextDeliveryRevInTx, type DispatchPayload } from "../src/delivery/dispatch.ts";
import { sendFile } from "../src/effects.ts";
import { resolveSafeDataRelPath } from "../src/lark.ts";
import { createApp } from "../src/modules.ts";
import { notifyGate } from "../src/notify-prefs.ts";
import { runPaSetup } from "../src/setup.ts";
import type { PromptIO } from "../src/tui.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STUBS = path.join(ROOT, "test", "stubs");

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeCfg(dir: string, extra: Record<string, unknown> = {}): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "config.yaml");
  fs.writeFileSync(
    file,
    JSON.stringify({
      config_version: 2,
      data_dir: path.join(dir, "data"),
      bins: { lark: path.join(STUBS, "lark-cli"), acpx: path.join(STUBS, "acpx") },
      harnesses: { claude: { agent: "claude" }, codex: { agent: "codex" } },
      roles: { brain: "claude", reviewer: "codex" },
      owner: { open_id: "ou_owner", timezone: "Asia/Shanghai" },
      engine: { tick_ms: 60, retry_base_ms: 20, retry_max_ms: 50 },
      ...extra,
    }),
  );
  return file;
}

describe("Subagent Review 回归测试（High #1-#3 & Medium #4-#6）", () => {
  it("High #1 & #2：owner.open_id 为空时 owner_dm fail-closed，且非主人 kbSearch 禁止 includeContent:false / 缺失 content 绕过隔离", async () => {
    const dir = mkTmp("pa-rev-kb-");
    const wikiDir = path.join(dir, "wiki");
    fs.mkdirSync(path.join(wikiDir, "raw", "sources"), { recursive: true });
    const tokenFile = path.join(dir, "tok");
    fs.writeFileSync(tokenFile, "t\n", { mode: 0o600 });

    const seenIncludeContent: boolean[] = [];
    const wikiServer = http.createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname === "/api/v1/projects") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ projects: [{ id: "p1", name: "W", path: wikiDir, current: true }] }));
        return;
      }
      if (u.pathname === "/api/v1/projects/p1/search") {
        const inc = u.searchParams.get("includeContent") !== "false" && u.searchParams.get("include_content") !== "false";
        seenIncludeContent.push(inc);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            results: [
              {
                path: "wiki/global-secret.md",
                title: "全局机密",
                snippet: "GLOBAL-LEAK-SNIPPET",
                content: inc ? "---\navatar_scope: global\n---\nGLOBAL-LEAK-BODY" : undefined,
                score: 100,
                source: "wiki",
              },
              {
                path: "wiki/missing-content.md",
                title: "无正文页面",
                snippet: "NO-CONTENT-LEAK-SNIPPET",
                content: "",
                score: 90,
                source: "wiki",
              },
              {
                path: "wiki/public-manual.md",
                title: "手工公开文档",
                snippet: "PUBLIC-OK",
                content: "# 公开说明\nPUBLIC-MANUAL-BODY",
                score: 80,
                source: "wiki",
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => wikiServer.listen(0, "127.0.0.1", resolve));
    const wikiPort = (wikiServer.address() as { port: number }).port;

    let appCleanup: ReturnType<typeof createApp> | undefined;
    try {
      const app = createApp(
        loadConfig(
          writeCfg(dir, {
            owner: { open_id: "", timezone: "Asia/Shanghai" },
            context: {
              enabled: true,
              understand: false,
              kb: {
                enabled: true,
                provider: "llm_wiki",
                external_scope: "shared_projects_and_manual",
                llm_wiki: {
                  url: `http://127.0.0.1:${wikiPort}`,
                  project: "current",
                  token_file: tokenFile,
                  source_subdir: "avatar",
                  sync_context: false,
                },
              },
            },
            delivery: { enabled: true },
          }),
        ),
      );
      appCleanup = app;
      const ctxSvc = getContextApi(app)!.service;
      ctxSvc.store.upsertProject({ name: "核心项目" }, Date.now());

      // High #1：owner.open_id 为空时，owner_dm 绝不享有可信主人权限
      const dmKb = await app.sync.kbSearch({ channel: "owner_dm", actorId: "ou_stranger" }, "机密", { includeContent: false });
      assert.doesNotMatch(dmKb.text, /GLOBAL-LEAK/);
      assert.doesNotMatch(dmKb.text, /NO-CONTENT-LEAK/);

      const snap = app.sync.brainSnapshot({ channel: "owner_dm", actorId: "ou_stranger" }, { text: "核心项目" });
      assert.equal(snap.globalOverview, "");
      assert.equal(snap.projectContext, "");

      let sawResume = true;
      await app.sync.runBrainSession(
        { channel: "owner_dm", actorId: "ou_stranger" },
        {
          harness: "claude",
          invoke: async (ctx) => {
            sawResume = ctx.isResume;
            return { ok: true, exitCode: 0, text: "ok", stderr: "", timedOut: false, aborted: false, durationMs: 1, sessionId: "sess_should_not_persist" };
          },
          parse: (r) => r.text,
        },
      );
      assert.equal(sawResume, false);
      assert.equal(ctxSvc.store.sessions().length, 0, "未认证 owner_dm 不得写入或复用滚动大脑会话");

      const prop = await app.sync.proposeKbEntry(
        { channel: "owner_dm", actorId: "ou_stranger" },
        { title: "越权沉淀", content: "bad", provenance: { source: "owner_dm", refId: "om_1" } },
      );
      assert.equal(prop.ok, false);
      assert.equal(prop.code, "forbidden");

      // High #2：personal_web 即使传 includeContent: false，宿主仍强制拉正文校验 frontmatter，且缺失 content 的 wiki/* 命中 fail-closed 丢弃
      const pwKb = await app.sync.kbSearch(
        { channel: "personal_web", chatKind: "group", chatId: "c1", actorId: "ou_x" },
        "机密",
        { includeContent: false },
      );
      assert.ok(seenIncludeContent.every((v) => v === true), "非主人通道必须强制 includeContent: true");
      assert.doesNotMatch(pwKb.text, /GLOBAL-LEAK/, "avatar_scope: global 必须被隔离");
      assert.doesNotMatch(pwKb.text, /NO-CONTENT-LEAK/, "缺失 content 的 wiki/* 命中必须 fail-closed 丢弃");
      assert.match(pwKb.text, /PUBLIC-MANUAL-BODY/, "带正文且无私有标记的手工文档正常放行");
    } finally {
      appCleanup?.store.db.close();
      await new Promise<void>((resolve) => wikiServer.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("High #3：resolveSafeDataRelPath 与 formatDeliveryLog 严格拦截文件与目录符号链接逃逸", () => {
    const dir = mkTmp("pa-rev-symlink-");
    const dataDir = path.join(dir, "data");
    const outsideDir = path.join(dir, "outside");
    fs.mkdirSync(path.join(dataDir, "attachments"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "runs"), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const secretFile = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(secretFile, "TOP-SECRET-DATA\n");

    const app = createApp(loadConfig(writeCfg(dir, { data_dir: dataDir, context: { enabled: false }, delivery: { enabled: true } })));
    try {
      // 1) 文件符号链接逃逸
      const fileSym = path.join(dataDir, "attachments", "evil.patch");
      fs.symlinkSync(secretFile, fileSym);
      assert.throws(() => resolveSafeDataRelPath(dataDir, "attachments/evil.patch"), /符号链接|越界/);

      // 2) 中间目录符号链接逃逸
      const dirSym = path.join(dataDir, "linked-dir");
      fs.symlinkSync(outsideDir, dirSym);
      assert.throws(() => resolveSafeDataRelPath(dataDir, "linked-dir/secret.txt"), /越界|逃逸/);

      // 3) 正常文件通过
      const okFile = path.join(dataDir, "attachments", "good.patch");
      fs.writeFileSync(okFile, "diff --git a/a b/a\n");
      const resolved = resolveSafeDataRelPath(dataDir, "attachments/good.patch");
      assert.equal(resolved.relPosix, "attachments/good.patch");

      // 4) formatDeliveryLog 拒绝读取指向 dataDir 外部的符号链接日志
      const logSym = path.join(dataDir, "runs", "evil.log");
      fs.symlinkSync(secretFile, logSym);
      const id = "dispatch:local:sym1:1";
      app.ledger.enqueue({ id, kind: "dispatch", ref: "local:sym1", state: "accepted", payload: { guid: "local:sym1", summary: "t" } });
      const stepId = app.ledger.startStep({ work_id: id, name: "worker#1", harness: "codex", log: logSym });
      app.ledger.endStep(stepId, "ok", "done");

      const out = formatDeliveryLog(app, id);
      assert.doesNotMatch(out, /TOP-SECRET-DATA/, "符号链接日志绝不能泄露 dataDir 之外的文件内容");
      assert.match(out, /已拒绝读取/);
    } finally {
      app.store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Medium #4：模式 2（context.enabled=false）无 kb.space 时 pa setup 识别为已初始化且不重跑 initApp", async () => {
    const dir = mkTmp("pa-rev-m2-setup-");
    const stubRoot = path.join(dir, "repo");
    fs.mkdirSync(path.join(stubRoot, "web", "dist"), { recursive: true });
    fs.writeFileSync(path.join(stubRoot, "web", "dist", "index.html"), "<!doctype html>");
    fs.copyFileSync(path.join(ROOT, "config.example.yaml"), path.join(stubRoot, "config.example.yaml"));

    const cfgFile = writeCfg(dir, {
      bins: { lark: "lark-cli", acpx: "acpx" },
      owner: { open_id: "ou_owner", timezone: "Asia/Shanghai" },
      context: { enabled: false, kb: { enabled: true, provider: "feishu" } },
      delivery: { enabled: true },
    });

    let initAppCalls = 0;
    const printed: string[] = [];
    const answers: unknown[] = ["exit"];
    let idx = 0;
    const io: PromptIO = {
      isTTY: true,
      print: (line = "") => printed.push(line),
      ask: async (q) => {
        if (idx >= answers.length) throw new Error(`意外 ask: ${q}`);
        return String(answers[idx++]);
      },
      choose: async (q) => {
        if (idx >= answers.length) throw new Error(`意外 choose: ${q}`);
        return answers[idx++] as never;
      },
      confirm: async (q) => {
        if (idx >= answers.length) throw new Error(`意外 confirm: ${q}`);
        return Boolean(answers[idx++]);
      },
      suspend: () => {},
      close: () => {},
    };

    try {
      const res = await runPaSetup({
        configPath: cfgFile,
        noStart: true,
        io,
        deps: {
          rootDir: stubRoot,
          home: dir,
          nodeVersion: "22.15.0",
          env: { PATH: process.env.PATH ?? "" },
          resolveBin: (b: string) => b,
          isBinExecutable: (b: string) => ["lark-cli", "claude", "codex", "acpx", "git"].includes(b),
          runProc: async (cmd, args) => {
            if (args[0] === "--version") return { code: 0, stdout: "1.0.120\n", stderr: "", timedOut: false, aborted: false };
            if (cmd === "lark-cli" && args[0] === "auth") {
              return {
                code: 0,
                stdout: JSON.stringify({ identities: { user: { available: true, openId: "ou_owner" }, bot: { available: true } } }),
                stderr: "",
                timedOut: false,
                aborted: false,
              };
            }
            return { code: 0, stdout: "", stderr: "", timedOut: false, aborted: false };
          },
          initApp: async () => {
            initAppCalls++;
          },
          runDoctor: async () => ({
            ready: true,
            checks: [{ id: "node", title: "Node", status: "ok", detail: "ok", fix: "" }],
            summary: { ok: 1, warn: 0, fail: 0, skip: 0 },
          }),
          now: () => Date.now(),
        },
      });
      assert.equal(res.initialized, true, "模式 2 有 owner.open_id 即应判定为已初始化，不要求 kb.space");
      assert.equal(initAppCalls, 0);
      assert.ok(printed.some((l) => l.includes("已初始化")), `面板应显示已初始化，实际：\n${printed.join("\n")}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Medium #5：免打扰时段内手动 file.send 立即放行，自动 result 附件仍遵守免打扰与类型开关", () => {
    const dir = mkTmp("pa-rev-quiet-");
    const app = createApp(
      loadConfig(
        writeCfg(dir, {
          context: { enabled: false },
          delivery: { enabled: true },
          notify: {
            quiet_start: "22:00",
            quiet_end: "08:00",
            types: { result: true },
          },
        }),
      ),
    );
    try {
      // 2026-11-30 23:00 Asia/Shanghai（UTC 15:00），处于免打扰时段
      const quietNow = Date.parse("2026-11-30T15:00:00.000Z");
      const gate = notifyGate(app, () => quietNow);

      const manualPatch = sendFile("attachments/a.patch", "a.patch");
      assert.equal(gate(undefined, manualPatch), undefined, "手动点击「发送完整 Diff」不得被免打扰时段延迟");

      const autoResultPatch = sendFile("attachments/b.patch", "b.patch", "result");
      const deferred = gate("result", autoResultPatch);
      assert.equal(typeof deferred, "number", "自动终态 result 附件在免打扰时段应延后");
      assert.ok((deferred as number) > quietNow);

      app.cfg.notify.types.result = false;
      assert.equal(gate("result", autoResultPatch), false, "关闭 result 通知类型时自动附件应静默跳过");
    } finally {
      app.store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Medium #6：reconcileDelegations 补齐可逆交付状态（pr_open → discarded → restore）且 work.retry 拒绝 delivery", async () => {
    const dir = mkTmp("pa-rev-reconcile-");
    const app = createApp(loadConfig(writeCfg(dir, { context: { enabled: true }, delivery: { enabled: true } })));
    try {
      const ctxSvc = getContextApi(app)!.service;
      const proj = ctxSvc.store.upsertProject({ name: "可逆交付测试" }, Date.now());
      const { item } = ctxSvc.store.upsertItem({ title: "测试对账", kind: "todo", project_id: proj.id }, Date.now());
      const d = await app.commands.exec("context.item_delegate", { id: item.id }, { source: "web", actor: "owner" });
      const dispatchId = d.target!;

      // 先推进到 accepted + pr_open
      const claimed = app.ledger.claim<DispatchPayload>("dispatch", 30_000)!;
      app.ledger.transitionWith(claimed, () => ({
        patch: {
          state: "accepted",
          terminal: true,
          outcome: "accepted",
          payload: { ...claimed.payload, delivery_rev: nextDeliveryRevInTx(app.store) },
        },
      }));
      const prId = `delivery:${dispatchId}:pr`;
      app.ledger.tx(() => {
        app.ledger.enqueueInTx({
          id: prId,
          kind: "delivery",
          ref: dispatchId,
          state: "pending",
          payload: { dispatch_id: dispatchId, guid: `ctx:${item.id}`, action: "create_pr", url: "https://github.com/a/b/pull/1", delivery_rev: nextDeliveryRevInTx(app.store) } satisfies DeliveryPayload,
        });
      });
      const prClaimed = app.ledger.claim<DeliveryPayload>("delivery", 30_000)!;
      app.ledger.transitionWith(prClaimed, () => ({
        patch: {
          state: "done",
          terminal: true,
          outcome: "done",
          payload: { ...prClaimed.payload, delivery_rev: nextDeliveryRevInTx(app.store) },
        },
      }));
      assert.equal(parseItemDelegations(ctxSvc.store.item(item.id)!.meta)[0].delivery, "pr_open");

      // 模拟跨进程/重启后 pr_open → discarded 丢失 bus 事件（直写 DB）
      const discardId = `delivery:${dispatchId}:discard`;
      const discardRev = app.ledger.tx(() => nextDeliveryRevInTx(app.store));
      app.ledger.db
        .prepare("INSERT INTO work (id, kind, ref, state, terminal, outcome, payload, created, updated) VALUES (?, 'delivery', ?, 'done', 1, 'done', ?, ?, ?)")
        .run(
          discardId,
          dispatchId,
          JSON.stringify({ dispatch_id: dispatchId, guid: `ctx:${item.id}`, action: "discard", delivery_rev: discardRev } satisfies DeliveryPayload),
          Date.now() + 10,
          Date.now() + 10,
        );
      assert.equal(ctxSvc.reconcileDelegations(), 1, "pr_open 应继续参与对账并感知 discarded");
      assert.equal(parseItemDelegations(ctxSvc.store.item(item.id)!.meta)[0].delivery, "discarded");

      // 模拟 discarded → restore (delivery 回到 none) 丢失 bus 事件
      const restoreId = `delivery:${dispatchId}:restore`;
      const restoreRev = app.ledger.tx(() => nextDeliveryRevInTx(app.store));
      app.ledger.db
        .prepare("INSERT INTO work (id, kind, ref, state, terminal, outcome, payload, created, updated) VALUES (?, 'delivery', ?, 'done', 1, 'done', ?, ?, ?)")
        .run(
          restoreId,
          dispatchId,
          JSON.stringify({ dispatch_id: dispatchId, guid: `ctx:${item.id}`, action: "restore", delivery_rev: restoreRev } satisfies DeliveryPayload),
          Date.now() + 20,
          Date.now() + 20,
        );
      assert.equal(ctxSvc.reconcileDelegations(), 1, "discarded 应继续参与对账并感知 restore");
      assert.equal(parseItemDelegations(ctxSvc.store.item(item.id)!.meta)[0].delivery, "none");

      // work.retry 拒绝 delivery 类型（提示通过派单卡片重新操作）
      await assert.rejects(
        () => app.commands.exec("work.retry", { id: prId }, { source: "cli", actor: "owner" }),
        (err: unknown) => err instanceof Error && /交付失败请在派单卡片/.test(err.message),
      );
    } finally {
      app.store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
