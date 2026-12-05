/**
 * Phase 6 三模式端到端矩阵验收测试：
 *   - 模式 1（context.enabled=true, delivery.enabled=false）：仅工作上下文（含主动卡片内核回调、Web 看板、无机器人私聊订阅、委托平滑降级）
 *   - 模式 2（context.enabled=false, delivery.enabled=true）：仅任务交付（零 ctx_* 表创建、fail-closed 本地 deny_chats、派单→.patch 附件→本地快进合并闭环、未注册 context API 返回 404）
 *   - 模式 3（context.enabled=true, delivery.enabled=true）：双域全开双向同步（跨项目知识隔离与共同项目群共享、强幂等委托→单调 rev 同步 PR→ctx_update 去重、主人确认知识沉淀）
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.ts";
import { getContextApi, getContextDb } from "../src/context/index.ts";
import { parseItemDelegations } from "../../../packages/context/src/index.ts";
import type { DeliveryPayload } from "../../../packages/workflow/src/body.ts";
import type { DispatchPayload } from "../../../packages/workflow/src/dispatch.ts";
import { getWorkflowDb, nextDeliveryRevInTx } from "../src/delivery/index.ts";
import type { Ctx } from "../src/engine.ts";
import { createApp } from "../src/modules.ts";
import { startServer } from "../src/server/index.ts";
import { serverToken } from "../src/server/url.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STUBS = path.join(ROOT, "test", "stubs");

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function mkGitRepo(dir: string): string {
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, "-c", "user.name=tester", "-c", "user.email=t@example.com", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README.md"), "# demo\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return repo;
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

async function waitUntil(pred: () => boolean, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitUntil 超时（${timeoutMs}ms）`);
}

describe("三模式端到端矩阵验收（Mode 1 / Mode 2 / Mode 3）", () => {
  it("模式 1（仅工作上下文）：主动卡片经内核 card.action.trigger 正常闭环，无私聊订阅，委托平滑降级，Web 看板正常服务", async () => {
    const dir = mkTmp("pa-matrix-m1-");
    let srv: Awaited<ReturnType<typeof startServer>> | undefined;
    const app = createApp(
      loadConfig(
        writeCfg(dir, {
          context: { enabled: true, understand: false },
          delivery: { enabled: false },
          cards: { enabled: true },
          server: { enabled: true, host: "127.0.0.1", port: 0 },
        }),
      ),
    );
    try {
      // 1) 事件订阅边界：保留内核卡片回调，绝不订阅机器人私聊消息（设计上模式 1 不提供自由私聊入口）
      const subs = app.events.subscriptions().map((s) => s.key);
      assert.ok(subs.includes("card.action.trigger"), "模式 1 必须保留内核 card.action.trigger 供主动卡片使用");
      assert.ok(!subs.includes("im.message.receive_v1"), "模式 1 不应订阅 im.message.receive_v1");

      // 2) Web 看板与元数据：context 可用，delivery 关闭
      const tok = serverToken(app);
      srv = await startServer(app, { version: "0.2.0" });
      const metaRes = await fetch(`${srv.url}/api/meta`, { headers: { Authorization: `Bearer ${tok}` } });
      assert.equal(metaRes.status, 200);
      const meta = (await metaRes.json()) as {
        features: { context: boolean; delivery: boolean };
        delivery_capabilities?: { enabled: boolean };
      };
      assert.equal(meta.features.context, true);
      assert.equal(meta.features.delivery, false);
      assert.equal(meta.delivery_capabilities?.enabled, false);

      const todayRes = await fetch(`${srv.url}/api/context/today`, { headers: { Authorization: `Bearer ${tok}` } });
      assert.equal(todayRes.status, 200);

      // 3) 主动事项卡片按钮回调经内核 CardService 执行 context.item_done 并刷新卡片
      const ctxApi = getContextApi(app)!;
      const { item } = ctxApi.service.store.upsertItem({ title: "确认季度评审材料", kind: "ask_me" }, Date.now());
      assert.ok(app.ext.cards, "内核 CardService 在模式 1 下已注册");
      const effectsBefore = getContextDb(app).effectsOf(`card:ctx-item:${item.id}`).length + app.ledger.list({ kinds: ["effect"] }).length;
      await app.ext.cards!.onAction(
        {
          event_id: "ev_m1_done_1",
          operator_id: "ou_owner",
          action_tag: "button",
          action_value: JSON.stringify({ cmd: "context.item_done", args: { id: item.id }, card: `ctx-item:${item.id}` }),
          message_id: "om_card_1",
        },
        {} as Ctx,
      );
      assert.equal(ctxApi.service.store.item(item.id)?.status, "done", "主动卡片按钮回调必须成功完成事项");
      const effectsAfter = getContextDb(app).effectsOf(`card:ctx-item:${item.id}`).length + app.ledger.list({ kinds: ["effect"] }).length;
      assert.ok(effectsAfter > effectsBefore, "完成后应入队卡片刷新 effect");

      // 4) 尝试委托给未启用的交付域：优雅返回 unavailable，不抛未捕获异常
      await assert.rejects(
        () => app.commands.exec("context.item_delegate", { id: item.id }, { source: "web", actor: "owner" }),
        (err: unknown) => err instanceof Error && /未启用|unavailable/i.test(err.message),
      );
      assert.equal(app.sync.deliveryCapabilities().enabled, false);
    } finally {
      await srv?.close().catch(() => {});
      app.store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("模式 2（仅任务交付）：零 ctx_* 表、fail-closed 本地 deny_chats、context API 404、完整派单→.patch→本地快进合并闭环", async () => {
    const dir = mkTmp("pa-matrix-m2-");
    const repo = mkGitRepo(dir);
    const stubState = path.join(dir, "stub-state.json");
    const prevStubState = process.env.STUB_STATE;
    process.env.STUB_STATE = stubState;
    let srv: Awaited<ReturnType<typeof startServer>> | undefined;
    const app = createApp(
      loadConfig(
        writeCfg(dir, {
          context: { enabled: false },
          delivery: {
            enabled: true,
            gateway: { deny_chats: ["保密", "pw_chat:blocked_1"] },
            dispatch: { default_harness: "codex", repos: { demo: repo } },
          },
          cards: { enabled: true },
          server: { enabled: true, host: "127.0.0.1", port: 0 },
        }),
      ),
    );
    try {
      // 1) avatar.db 绝不创建任何 ctx_* 表，且 context.db 不初始化 ctx_project/ctx_item 等工作图谱领域表
      const ctxTables = app.store.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'ctx_%'")
        .all() as { name: string }[];
      assert.deepEqual(ctxTables, [], "模式 2 关闭工作上下文时 avatar.db 不得创建任何 ctx_* 表");
      const ctxDomainTables = getContextDb(app).db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'ctx_%' AND name NOT IN ('ctx_kv', 'ctx_work', 'ctx_effect', 'ctx_audit')")
        .all() as { name: string }[];
      assert.deepEqual(ctxDomainTables, [], "模式 2 关闭工作上下文时不得初始化工作图谱领域表");

      // 2) DomainSync 降级行为：检索为空、isConvDenied 严格 fail-closed 回退到 delivery.gateway.deny_chats
      assert.deepEqual(await app.sync.kbSearch({ channel: "cli", actorId: "owner" }, "查询"), { text: "", hits: [] });
      assert.equal(app.sync.brainSnapshot({ channel: "cli", actorId: "owner" }, { text: "查询" }).globalOverview, "");
      assert.equal(app.sync.isConvDenied(["pw_chat:blocked_1"], "普通群", true), true, "命中 ID 必须拦截");
      assert.equal(app.sync.isConvDenied(["pw_chat:ok"], "高管保密讨论群", true), true, "命中群名子串必须拦截");
      assert.equal(app.sync.isConvDenied(["pw_chat:ok"], "", false), true, "群名未解析时必须 fail-closed 拦截");
      assert.equal(app.sync.isConvDenied(["pw_chat:ok"], "研发日常群", true), false, "非拒绝且已解析群允许通过");

      // 3) HTTP API：/api/meta 反映模式 2，未注册的 /api/context/today 返回 404
      const tok = serverToken(app);
      srv = await startServer(app, { version: "0.2.0" });
      const meta = (await (await fetch(`${srv.url}/api/meta`, { headers: { Authorization: `Bearer ${tok}` } })).json()) as {
        features: { context: boolean; delivery: boolean };
      };
      assert.equal(meta.features.context, false);
      assert.equal(meta.features.delivery, true);
      const ctxRes = await fetch(`${srv.url}/api/context/today`, { headers: { Authorization: `Bearer ${tok}` } });
      assert.equal(ctxRes.status, 404);

      // 4) 完整编码派单闭环：dispatch.create → Engine 执行/交叉审查 → accepted + 自动 .patch 文件消息 → delivery.merge_local 快进合入 main
      const created = await app.commands.exec(
        "dispatch.create",
        { summary: "新增 hello 文件", repo: "demo", harness: "codex" },
        { source: "cli", actor: "owner" },
      );
      assert.equal(created.ok, true);
      const dispatchId = created.target!;
      const wf = getWorkflowDb(app)!;
      app.engine.start();
      try {
        await waitUntil(() => Boolean(wf.getWork<DispatchPayload>(dispatchId)?.terminal), 15_000);
        const doneW = wf.getWork<DispatchPayload>(dispatchId)!;
        assert.equal(doneW.state, "accepted", `派单应通过验收，实际 state=${doneW.state} error=${doneW.error}`);
        assert.ok(doneW.payload.branch, "应创建派单分支");

        // 终态自动生成 .patch file.send outbox 意图（从 workflow.db 转发到 avatar.db.effect）
        await waitUntil(
          () =>
            app.ledger
              .list<{ op?: string; args?: { filename?: string } }>({ kinds: ["effect"] })
              .some((e) => e.ref === dispatchId && e.payload.op === "file.send" && e.payload.args?.filename?.endsWith(".patch")),
          5_000,
        );

        // 快进合并到本地 main 分支
        const mergeRes = await app.commands.exec("delivery.merge_local", { id: dispatchId }, { source: "card", actor: "owner" });
        assert.equal(mergeRes.ok, true);
        app.engine.kick();
        await waitUntil(() => {
          const dlvs = wf.list<DeliveryPayload>({ kinds: ["delivery"], ref: dispatchId });
          return dlvs.some((d) => d.payload.action === "merge_local" && d.terminal);
        }, 10_000);
        const merged = wf
          .list<DeliveryPayload>({ kinds: ["delivery"], ref: dispatchId })
          .find((d) => d.payload.action === "merge_local")!;
        assert.equal(merged.state, "done", `本地快进合并应成功，实际 error=${merged.error}`);
        assert.ok(fs.existsSync(path.join(repo, "hello.txt")), "主仓库应已包含快进合入的 hello.txt");
      } finally {
        await app.engine.stop();
      }
    } finally {
      await srv?.close().catch(() => {});
      app.store.db.close();
      if (prevStubState === undefined) delete process.env.STUB_STATE;
      else process.env.STUB_STATE = prevStubState;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("模式 3（双域联动）：跨项目知识隔离与共同项目群共享 + 幂等委托→单调 rev 同步 PR→去重动态 + 知识沉淀审批", async () => {
    const dir = mkTmp("pa-matrix-m3-");
    const wikiDir = path.join(dir, "wiki");
    fs.mkdirSync(path.join(wikiDir, "raw", "sources"), { recursive: true });
    const tokenFile = path.join(dir, "wiki-token");
    fs.writeFileSync(tokenFile, "tok-m3\n", { mode: 0o600 });

    const docs: Array<{ path: string; title: string; content: string; source: "wiki" | "raw_source" }> = [];
    const wikiServer = http.createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname === "/api/v1/projects") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ projects: [{ id: "p-m3", name: "M3Wiki", path: wikiDir, current: true }] }));
        return;
      }
      if (u.pathname === "/api/v1/projects/p-m3/search") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            results: docs.map((d, i) => ({
              ...d,
              snippet: d.content.slice(0, 120),
              titleMatch: true,
              score: 100 - i,
            })),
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
            delivery: {
              enabled: true,
              gateway: { deny_chats: ["外包保密群"] },
            },
          }),
        ),
      );
      appCleanup = app;
      const ctxSvc = getContextApi(app)!.service;
      const now = Date.now();
      const projA = ctxSvc.store.upsertProject({ name: "项目Alpha" }, now);
      const projB = ctxSvc.store.upsertProject({ name: "项目Beta" }, now);

      // 群1/群2 通过证据链归属 Alpha（共同项目群），群3 归属 Beta（跨项目）
      ctxSvc.store.addObs([
        { id: "o_a1", source: "im", kind: "chat", conv: "pw_chat:g_alpha1", conv_name: "项目Alpha研发群", actor_id: "u1", actor_name: "甲", is_me: false, time: now, text: "Alpha 架构讨论", url: "", meta: {} },
        { id: "o_a2", source: "im", kind: "chat", conv: "pw_chat:g_alpha2", conv_name: "联调群", actor_id: "u2", actor_name: "乙", is_me: false, time: now, text: "Alpha 联调 1", url: "", meta: {} },
        { id: "o_a3", source: "im", kind: "chat", conv: "pw_chat:g_alpha2", conv_name: "联调群", actor_id: "u2", actor_name: "乙", is_me: false, time: now + 1, text: "Alpha 联调 2", url: "", meta: {} },
        { id: "o_b1", source: "im", kind: "chat", conv: "pw_chat:g_beta1", conv_name: "项目Beta研发群", actor_id: "u3", actor_name: "丙", is_me: false, time: now, text: "Beta 架构讨论", url: "", meta: {} },
      ]);
      const itA1 = ctxSvc.store.upsertItem({ title: "Alpha 接口评审", kind: "todo", project_id: projA.id }, now).item;
      const itA2 = ctxSvc.store.upsertItem({ title: "Alpha 联调压测", kind: "todo", project_id: projA.id }, now).item;
      ctxSvc.store.addEvidence("item", itA1.id, "o_a2", "Alpha 联调 1", now);
      ctxSvc.store.addEvidence("item", itA2.id, "o_a3", "Alpha 联调 2", now + 1);

      docs.push(
        {
          path: "raw/sources/avatar/projects/alpha.md",
          title: "Alpha 设计规范",
          source: "raw_source",
          content: `---\navatar_root_project_id: ${projA.id}\navatar_scope: project\n---\nAlpha 核心方案 A-SECRET-TOKEN`,
        },
        {
          path: "raw/sources/avatar/projects/beta.md",
          title: "Beta 设计规范",
          source: "raw_source",
          content: `---\navatar_root_project_id: ${projB.id}\navatar_scope: project\n---\nBeta 核心方案 B-SECRET-TOKEN`,
        },
      );

      // 1) 正向同步：Alpha 联调群可共享 Alpha 知识，但绝不泄露 Beta 知识；Beta 群反之
      const alphaHit = await app.sync.kbSearch(
        { channel: "personal_web", chatKind: "group", chatId: "g_alpha2", chatName: "联调群", actorId: "ou_owner" },
        "设计规范",
      );
      assert.match(alphaHit.text, /A-SECRET-TOKEN/, "共同项目的两个群之间必须共享该项目知识");
      assert.doesNotMatch(alphaHit.text, /B-SECRET-TOKEN/, "跨项目知识必须严格隔离");

      const betaHit = await app.sync.kbSearch(
        { channel: "personal_web", chatKind: "group", chatId: "g_beta1", chatName: "项目Beta研发群", actorId: "ou_owner" },
        "设计规范",
      );
      assert.match(betaHit.text, /B-SECRET-TOKEN/);
      assert.doesNotMatch(betaHit.text, /A-SECRET-TOKEN/);

      // 2) 正向同步：isConvDenied 同时合并 context 静音列表与 delivery.gateway.deny_chats
      ctxSvc.store.muteConv("pw_chat:muted_ctx", "已静音群", true);
      assert.equal(app.sync.isConvDenied(["pw_chat:muted_ctx"], "已静音群", true), true);
      assert.equal(app.sync.isConvDenied(["pw_chat:other"], "外包保密群", true), true);
      assert.equal(app.sync.isConvDenied(["pw_chat:g_alpha1"], "Alpha研发群", true), false);

      // 3) 双向同步：看板事项强幂等委托 → 派单验收并提 PR → 自动回显 delegations[] 与去重 ctx_update
      const { item } = ctxSvc.store.upsertItem({ title: "落地跨项目隔离单测", kind: "todo", project_id: projA.id }, now);
      const d1 = await app.commands.exec("context.item_delegate", { id: item.id }, { source: "web", actor: "owner" });
      const d2 = await app.commands.exec("context.item_delegate", { id: item.id }, { source: "web", actor: "owner" });
      assert.equal(d1.target, d2.target, "重复委托幂等复用同一派单");
      const dispatchId = d1.target!;

      const wf = getWorkflowDb(app)!;
      const claimed = wf.claim<DispatchPayload>("dispatch", 30_000)!;
      const accepted = wf.transitionWith(claimed, () => ({
        patch: {
          state: "accepted",
          terminal: true,
          outcome: "accepted",
          payload: { ...claimed.payload, delivery_rev: nextDeliveryRevInTx(wf) },
        },
      }));
      const prUrl = "https://github.com/acme/avatar/pull/101";
      wf.tx(() => {
        wf.enqueueInTx({
          id: `delivery:${dispatchId}:pr`,
          kind: "delivery",
          ref: dispatchId,
          state: "pending",
          payload: { dispatch_id: dispatchId, guid: `ctx:${item.id}`, action: "create_pr", url: prUrl, delivery_rev: nextDeliveryRevInTx(wf) } satisfies DeliveryPayload,
        });
      });
      const delClaimed = wf.claim<DeliveryPayload>("delivery", 30_000)!;
      wf.transitionWith(delClaimed, () => ({
        patch: {
          state: "done",
          terminal: true,
          outcome: "done",
          payload: { ...delClaimed.payload, delivery_rev: nextDeliveryRevInTx(wf) },
        },
      }));

      const recs = parseItemDelegations(ctxSvc.store.item(item.id)!.meta);
      assert.equal(recs.length, 1);
      assert.equal(recs[0].state, "accepted");
      assert.equal(recs[0].delivery, "pr_open");
      assert.equal(recs[0].delivery_url, prUrl);
      assert.ok(recs[0].rev > (accepted.payload.delivery_rev ?? 0));

      // 4) 反向知识沉淀通道：personal_web 拒绝，主人私聊先落审批草稿，确认后写 ctx_knowledge
      const blocked = await app.sync.proposeKbEntry(
        { channel: "personal_web", chatKind: "group", chatId: "g_alpha1", actorId: "ou_owner" },
        { project_id: projA.id, title: "群注入", content: "bad", provenance: { source: "dispatch", refId: dispatchId } },
      );
      assert.equal(blocked.ok, false);
      assert.equal(blocked.code, "forbidden");

      const proposed = await app.sync.proposeKbEntry(
        { channel: "owner_dm", actorId: "ou_owner" },
        { project_id: projA.id, kind: "conclusion", title: "Alpha 分区策略", content: "按顶层项目 ID 强制隔离。", provenance: { source: "dispatch", refId: dispatchId } },
      );
      assert.equal(proposed.ok, true);
      assert.equal(ctxSvc.store.knowledge({ project_id: projA.id }).length, 0);
      await app.commands.exec("context.draft_approve", { id: proposed.draftId! }, { source: "card", actor: "owner" });
      assert.equal(ctxSvc.store.knowledge({ project_id: projA.id }).length, 1);
    } finally {
      appCleanup?.store.db.close();
      await new Promise<void>((resolve) => wikiServer.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
