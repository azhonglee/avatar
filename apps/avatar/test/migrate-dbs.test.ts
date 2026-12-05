/**
 * `state.db` → 三库（`avatar.db` / `workflow.db` / `context.db`）拆库迁移与三库实时聚合回归测试。
 * 覆盖 docs/多包拆分方案.md §5.2 四态 fail-closed 状态机、租约死锁防护、旧版键/副作用路由、
 * 行数守恒、`usage_records` 回填、CLI 退出码 78，以及 §4.3 跨库聚合（#2/#4/#5/#6/#7/#8/#9/#10）。
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ContextStore } from "../../../packages/context/src/index.ts";
import { auditViews, health } from "../src/api/queries.ts";
import { EX_CONFIG, loadConfig } from "../src/config.ts";
import { getContextDb } from "../src/context/index.ts";
import { acquirePaLock, collectOwnedRunningSessions } from "../src/daemon.ts";
import { getDeliveryBot, getWorkflowDb } from "../src/delivery/index.ts";
import { readGatewayYamlReadOnly } from "../src/delivery/personal-web-setup.ts";
import { statusText } from "../src/jobs.ts";
import { Ledger } from "../src/ledger.ts";
import {
  DbMigrationError,
  isActiveMigrationLease,
  migrateStateDbToThreeDbs,
  MIGRATION_MARKER_KEY,
} from "../src/migrate.ts";
import { createApp } from "../src/modules.ts";
import { Store } from "../src/store.ts";
import { budgetGuard, usageSummary } from "../src/usage.ts";
import type { DispatchPayload } from "../../../packages/workflow/src/index.ts";

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(APP_ROOT, "..", "..");
const PA_BIN = path.join(REPO_ROOT, "bin", "pa");
const STUBS = path.join(APP_ROOT, "test", "stubs");

function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeCfg(dir: string, dataDir = path.join(dir, "data"), extra: Record<string, unknown> = {}): string {
  const file = path.join(dir, "config.yaml");
  fs.writeFileSync(
    file,
    JSON.stringify({
      config_version: 2,
      data_dir: dataDir,
      bins: { lark: path.join(STUBS, "lark-cli"), acpx: path.join(STUBS, "acpx") },
      harnesses: { claude: { agent: "claude" }, codex: { agent: "codex" } },
      roles: { brain: "claude", reviewer: "codex" },
      owner: { open_id: "ou_owner", timezone: "Asia/Shanghai" },
      context: { enabled: true },
      delivery: { enabled: true },
      cards: { enabled: true },
      ...extra,
    }),
  );
  return file;
}

/** 构造包含完整旧单库表与代表性数据的 legacy `state.db`。 */
function seedLegacyStateDb(dataDir: string, now: number, opts: { extraPendingLegacyDraftFx?: boolean } = {}): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const store = new Store(dataDir, "state.db");
  const ledger = new Ledger(store.db, `${os.hostname()}:999999:crashed`);
  const ctxStore = new ContextStore(store.db);

  // chat_session 表（与 ChatSessionManager 真实 schema 对齐，应原样保留在 avatar.db）
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS chat_session (
      key TEXT PRIMARY KEY,
      entry TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      thread_root TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'brain',
      backend TEXT NOT NULL,
      harness TEXT NOT NULL,
      session_id TEXT NOT NULL DEFAULT '',
      acpx_ref TEXT NOT NULL DEFAULT '',
      inflight INTEGER NOT NULL DEFAULT 0,
      turns INTEGER NOT NULL DEFAULT 0,
      overview_hash TEXT NOT NULL DEFAULT '',
      project_hash TEXT NOT NULL DEFAULT '',
      last_seen_ms INTEGER NOT NULL DEFAULT 0,
      last_seen_ids TEXT NOT NULL DEFAULT '',
      holder_pid INTEGER NOT NULL DEFAULT 0,
      lease_until INTEGER NOT NULL DEFAULT 0,
      pending_reset INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL,
      updated INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_session_chat ON chat_session(entry, chat_id);
  `);
  store.db
    .prepare("INSERT INTO chat_session (key, entry, chat_id, backend, harness, session_id, turns, created, updated) VALUES (?, 'bot', 'owner', 'acpx', 'claude', ?, 3, ?, ?)")
    .run("bot:owner", "sess_legacy_1", now - 20_000, now - 10_000);

  // ctx_* 领域表数据（应完整复制到 context.db）
  const proj = ctxStore.upsertProject({ name: "多包拆分项目", stage: "实施中" }, now - 50_000);
  const { item } = ctxStore.upsertItem({ title: "验收三库迁移", kind: "todo", project_id: proj.id }, now - 40_000);
  const draft = ctxStore.addDraft({
    item_id: item.id,
    project_id: proj.id,
    kind: "followup",
    target: { chat_id: "oc_proj" },
    target_label: "项目群",
    content: "迁移已就绪",
  });
  ctxStore.upsertKnowledge({ project_id: proj.id, kind: "decision", title: "三库隔离", content: "avatar/workflow/context 独立", confidence: 0.9 });

  // kv 路由覆盖：avatar / workflow / context / 旧 v1 pw 重映射 / op.task.create_own.* / card.msg.ctx-*
  store.set("owner.open_id", "ou_owner");
  store.set("server.token", "tok_legacy_keep");
  store.set("card.msg.ctx-item:itm_1", "om_ctx_card_1");
  store.set("card.msg.dispatch:g_1", "om_disp_card_1");
  store.set("pw.bound_owner_id", "already_new_owner"); // 不应被旧 ctx.personal_web.bound_owner_id 覆盖
  store.set("ctx.personal_web.bound_owner_id", "stale_old_owner");
  store.set("ctx.pw_gateway.cursor", "cur_42");
  store.set("ctx.pw_gateway.db_epoch", "ep_7");
  store.set("ctx.personal_web.state", "connected");
  store.set("ctx.pw_reply_started.m_9", "1700000000");
  store.set("ctx.personal_web.spoken_groups", '["g_drop"]'); // 废弃键：丢弃
  store.set("ctx.cursor.im", "1700000123");
  store.set("kb.space", "sp_legacy_1");
  store.set("op.task.create_own.itm_1", "1");
  store.set("op.card.action.ev_1", "1");
  store.set("delivery.rev", "12");
  store.set("worktree.g_1.base", "deadbeef");
  store.set("dispatch.worker_session_released.dispatch:g_1:1", "1");
  store.set("effect.result.fx:ctx_im_1", JSON.stringify({ message_id: "om_sent_1" }));
  store.set("effect.result.fx:legacy_draft_pw", JSON.stringify({ ok: true }));
  store.set("effect.result.fx:av_notify_1", "done");

  // work 行（严格按 seq 升序插入，覆盖各类 kind + 历史崩溃 lease_owner + 异机过期 lease_owner）
  const insWork = store.db.prepare(
    `INSERT INTO work (id, kind, ref, state, terminal, outcome, reason, attempts, next_at, lease_owner, lease_until, cancel, payload, error, created, updated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, '', ?, ?)`,
  );
  // 1) avatar: event / chat / job / effect(notify, card.upsert, file.send, pw.reply)
  insWork.run("event:im:1", "event", "im.message.receive_v1", "done", 1, "done", "", 1, 0, "", 0, JSON.stringify({ id: "e1" }), now - 9000, now - 9000);
  insWork.run("chat:bot:1", "chat", "bot.dm", "done", 1, "done", "", 1, 0, "", 0, JSON.stringify({ text: "hi" }), now - 8000, now - 8000);
  insWork.run("job:daily:1", "job", "daily", "done", 1, "done", "", 1, 0, "", 0, JSON.stringify({ name: "daily-brief" }), now - 7000, now - 7000);
  insWork.run("fx:av_notify_1", "effect", "job:daily:1", "done", 1, "done", "", 1, 0, "", 0, JSON.stringify({ op: "notify", args: { markdown: "ok" } }), now - 6500, now - 6500);
  insWork.run("fx:av_pw_1", "effect", "chat:pw:1", "done", 1, "done", "", 1, 0, "", 0, JSON.stringify({ op: "pw.reply", args: { text: "yo" } }), now - 6400, now - 6400);

  // 2) workflow: dispatch（含历史崩溃 dead PID + lease_until=0，不得死锁）& delivery（含异机过期 lease_owner）
  insWork.run(
    "dispatch:g_1:1",
    "dispatch",
    "g_1",
    "accepted",
    1,
    "accepted",
    "passed",
    1,
    0,
    `${os.hostname()}:999999:deadproc`,
    0,
    JSON.stringify({ guid: "g_1", summary: "[codex] 修登录超时", harness: "codex" }),
    now - 6000,
    now - 5000,
  );
  insWork.run(
    "dispatch:g_1:2",
    "dispatch",
    "g_1",
    "queued",
    0,
    "",
    "",
    0,
    0,
    `${os.hostname()}:999998:deadproc2`,
    0,
    JSON.stringify({ guid: "g_1", summary: "[codex] 修登录超时（二期）", harness: "codex" }),
    now - 4500,
    now - 4500,
  );
  insWork.run(
    "delivery:dispatch:g_1:1:pr",
    "delivery",
    "dispatch:g_1:1",
    "pending",
    0,
    "",
    "",
    0,
    0,
    "remote-other-host:12345:abc",
    0,
    JSON.stringify({ dispatch_id: "dispatch:g_1:1", action: "create_pr" }),
    now - 4000,
    now - 4000,
  );

  // 3) context work + 5 白名单 domain effects + 终态旧 ctx-draft:* 非白名单 effect
  insWork.run("context:cycle:1", "context", "cycle", "done", 1, "done", "", 1, 0, "", 0, JSON.stringify({ trigger: "manual" }), now - 3500, now - 3500);
  insWork.run("context:cycle:2", "context", "cycle", "pending", 0, "", "", 0, 0, "", 0, JSON.stringify({ trigger: "timer" }), now - 3400, now - 3400);
  insWork.run("fx:ctx_im_1", "effect", `ctx-draft:${draft.id}`, "done", 1, "done", "", 1, 0, "", 0, JSON.stringify({ op: "im.reply", args: { message_id: "om_1", text: "ok" } }), now - 3300, now - 3300);
  insWork.run("fx:ctx_doc_1", "effect", "weekly:1", "pending", 0, "", "", 0, 0, "", 0, JSON.stringify({ op: "doc.create", args: { title: "周报", markdown: "# hi" } }), now - 3200, now - 3200);
  insWork.run("fx:legacy_draft_pw", "effect", `ctx-draft:${draft.id}`, "done", 1, "done", "", 1, 0, "", 0, JSON.stringify({ op: "pw.reply", args: { text: "legacy draft terminal" } }), now - 3100, now - 3100);

  if (opts.extraPendingLegacyDraftFx) {
    insWork.run("fx:legacy_draft_pw_pending", "effect", `ctx-draft:${draft.id}`, "pending", 0, "", "", 0, 0, "", 0, JSON.stringify({ op: "pw.reply", args: { text: "in-flight legacy" } }), now - 3050, now - 3050);
  }

  // steps（覆盖 dispatch + context + job + 无 harness verify）
  const insStep = store.db.prepare(
    `INSERT INTO steps (work_id, name, harness, status, owner, pid, log, summary, started, ended, tokens_in, tokens_out, cost_usd, duration_ms, session)
     VALUES (?, ?, ?, 'ok', ?, 0, '', ?, ?, ?, ?, ?, ?, ?, '')`,
  );
  insStep.run("dispatch:g_1:1", "worker#1", "codex", ledger.owner, "done", now - 5800, now - 4800, 1000, 200, 1.25, 1000);
  insStep.run("dispatch:g_1:1", "verify#1", "", ledger.owner, "ok", now - 4800, now - 4700, 0, 0, 0, 100);
  insStep.run("dispatch:g_1:2", "worker#1", "claude", ledger.owner, "done", now - 4400, now - 3900, 500, 100, 0.75, 500);
  insStep.run("context:cycle:1", "understand", "codex", ledger.owner, "ok", now - 3450, now - 3350, 300, 50, 0.25, 100);
  insStep.run("job:daily:1", "agent", "claude", ledger.owner, "ok", now - 6900, now - 6600, 200, 40, 0.15, 300);

  // audit（覆盖 dispatch.* / delivery.* / context.* / kb.* / 平台命令）
  const insAudit = store.db.prepare(
    "INSERT INTO audit (at, source, actor, command, target, args, ok, message) VALUES (?, ?, ?, ?, ?, '{}', 1, 'ok')",
  );
  insAudit.run(now - 500, "cli", "owner", "dispatch.create", "dispatch:g_1:1");
  insAudit.run(now - 400, "card", "ou_owner", "delivery.create_pr", "dispatch:g_1:1");
  insAudit.run(now - 300, "web", "owner", "context.item_done", item.id);
  insAudit.run(now - 200, "cli", "owner", "kb.sync", "kb");
  insAudit.run(now - 100, "web", "owner", "settings.update", "settings");

  store.db.close();
}

describe("state.db → 三库拆库迁移（§5.2）", () => {
  it("状态 0（全新安装）与活跃租约判定（避免历史崩溃死锁）", () => {
    const dir = makeTmp("pa-mig-fresh-");
    try {
      const dataDir = path.join(dir, "data");
      const r = migrateStateDbToThreeDbs(dataDir);
      assert.equal(r.status, "skipped_fresh");

      const now = 1_800_000_000_000;
      assert.equal(isActiveMigrationLease("other:1:a", now + 1000, now, "myhost", () => false), true, "未过期租约必须视为活跃");
      assert.equal(isActiveMigrationLease("myhost:4242:a", 0, now, "myhost", (p) => p === 4242), true, "同机非自身存活 PID 必须视为活跃");
      assert.equal(isActiveMigrationLease(`myhost:${process.pid}:a`, 0, now, "myhost", () => true), false, "同机自身 PID 过期租约不阻塞");
      assert.equal(isActiveMigrationLease("myhost:999999:a", 0, now, "myhost", () => false), false, "历史崩溃已死 PID 不得死锁");
      assert.equal(isActiveMigrationLease("remote-host:123:a", 0, now, "myhost", () => true), false, "异机已过期租约不得死锁");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("完整迁移、行数守恒、旧键重映射、SEQ 保序、usage_records 回填、幂等重跑与 --export-card-keys", () => {
    const dir = makeTmp("pa-mig-full-");
    try {
      const dataDir = path.join(dir, "data");
      const now = Date.now();
      seedLegacyStateDb(dataDir, now);
      const origLegacyBytes = fs.readFileSync(path.join(dataDir, "state.db"));

      const r1 = migrateStateDbToThreeDbs(dataDir, {
        now: () => now,
        isPidAlive: () => false,
        isLockHeld: () => false,
      });
      assert.equal(r1.status, "migrated");
      assert.ok(r1.backupFile && fs.existsSync(r1.backupFile), "必须生成 state.db.bak.<ts> 备份");
      assert.ok(fs.existsSync(path.join(dataDir, "state.db")), "原 state.db 必须保留");
      assert.ok(origLegacyBytes.length > 0);

      const c = r1.counts!;
      // 精确行数守恒
      assert.equal(c.sourceWork, c.avatarWork + c.workflowWork + c.contextWork + c.contextEffects);
      assert.equal(c.sourceWork, 13);
      assert.equal(c.avatarWork, 5);
      assert.equal(c.workflowWork, 3);
      assert.equal(c.contextWork, 2);
      assert.equal(c.contextEffects, 3); // im.reply + doc.create + terminal legacy ctx-draft:* pw.reply
      assert.equal(c.sourceSteps, c.avatarSteps + c.workflowSteps);
      assert.equal(c.sourceSteps, 5);
      assert.equal(c.workflowSteps, 3);
      assert.equal(c.avatarSteps, 2);
      assert.equal(c.usageRecords, 4); // 排除 harness='' 的 verify#1
      assert.equal(c.sourceAudit, c.avatarAudit + c.workflowAudit + c.contextAudit);
      assert.equal(c.avatarAudit, 1);
      assert.equal(c.workflowAudit, 2);
      assert.equal(c.contextAudit, 2);
      assert.ok(c.remappedLegacyPwKeys >= 4);
      assert.equal(c.exportedCardKeys, 0);
      assert.ok(c.ctxDomainTables.includes("ctx_project") && c.ctxDomainTables.includes("ctx_item"));

      // 校验三库数据、标记、租约清零、SEQ 保序与 KV 归属
      const av = new DatabaseSync(path.join(dataDir, "avatar.db"), { readOnly: true });
      const wf = new DatabaseSync(path.join(dataDir, "workflow.db"), { readOnly: true });
      const cx = new DatabaseSync(path.join(dataDir, "context.db"), { readOnly: true });
      try {
        const kvOf = (d: DatabaseSync, tbl: string, k: string) =>
          (d.prepare(`SELECT v FROM ${tbl} WHERE k = ?`).get(k) as { v?: string } | undefined)?.v;

        assert.equal(kvOf(av, "kv", MIGRATION_MARKER_KEY), r1.marker);
        assert.equal(kvOf(wf, "wf_kv", MIGRATION_MARKER_KEY), r1.marker);
        assert.equal(kvOf(cx, "ctx_kv", MIGRATION_MARKER_KEY), r1.marker);

        // 旧 v1 pw 键重映射且不覆盖已有新键；spoken_groups 被丢弃
        assert.equal(kvOf(av, "kv", "pw.bound_owner_id"), "already_new_owner");
        assert.equal(kvOf(av, "kv", "pw.gateway.cursor"), "cur_42");
        assert.equal(kvOf(av, "kv", "pw.gateway.db_epoch"), "ep_7");
        assert.equal(kvOf(av, "kv", "pw.state"), "connected");
        assert.equal(kvOf(av, "kv", "pw.reply_started.m_9"), "1700000000");
        assert.equal(kvOf(av, "kv", "ctx.personal_web.spoken_groups"), undefined);
        assert.equal(kvOf(cx, "ctx_kv", "ctx.personal_web.spoken_groups"), undefined);
        assert.equal(kvOf(cx, "ctx_kv", "ctx.pw_gateway.cursor"), undefined);

        // context kv & op.task.create_own.* & effect.result.*
        assert.equal(kvOf(cx, "ctx_kv", "ctx.cursor.im"), "1700000123");
        assert.equal(kvOf(cx, "ctx_kv", "kb.space"), "sp_legacy_1");
        assert.equal(kvOf(cx, "ctx_kv", "op.task.create_own.itm_1"), "1");
        assert.equal(kvOf(cx, "ctx_kv", "effect.result.fx:ctx_im_1"), JSON.stringify({ message_id: "om_sent_1" }));
        assert.equal(kvOf(cx, "ctx_kv", "effect.result.fx:legacy_draft_pw"), JSON.stringify({ ok: true }));
        assert.equal(kvOf(cx, "ctx_kv", "card.msg.ctx-item:itm_1"), undefined, "默认不复制 card.msg.ctx-*");

        // avatar kv & chat_session 保留，绝不含终态旧 ctx-draft:* 副作用
        assert.equal(kvOf(av, "kv", "card.msg.ctx-item:itm_1"), "om_ctx_card_1");
        assert.equal(kvOf(av, "kv", "op.card.action.ev_1"), "1");
        assert.equal(kvOf(av, "kv", "effect.result.fx:av_notify_1"), "done");
        assert.equal(av.prepare("SELECT id FROM work WHERE id = 'fx:legacy_draft_pw'").get(), undefined);
        assert.equal((av.prepare("SELECT session_id FROM chat_session WHERE key = 'bot:owner'").get() as { session_id: string }).session_id, "sess_legacy_1");

        // workflow kv & lease 重置 & seq 保序
        assert.equal(kvOf(wf, "wf_kv", "delivery.rev"), "12");
        assert.equal(kvOf(wf, "wf_kv", "worktree.g_1.base"), "deadbeef");
        assert.equal(kvOf(wf, "wf_kv", "dispatch.worker_session_released.dispatch:g_1:1"), "1");
        const wfRows = wf.prepare("SELECT id, lease_owner, lease_until FROM wf_work ORDER BY seq ASC").all() as Array<{ id: string; lease_owner: string; lease_until: number }>;
        assert.deepEqual(wfRows.map((x) => x.id), ["dispatch:g_1:1", "dispatch:g_1:2", "delivery:dispatch:g_1:1:pr"]);
        assert.ok(wfRows.every((x) => x.lease_owner === "" && x.lease_until === 0), "迁移后旧租约必须重置");

        const cxFxRows = cx.prepare("SELECT id FROM ctx_effect ORDER BY seq ASC").all() as Array<{ id: string }>;
        assert.deepEqual(cxFxRows.map((x) => x.id), ["fx:ctx_im_1", "fx:ctx_doc_1", "fx:legacy_draft_pw"]);
        const cxWorkRows = cx.prepare("SELECT id FROM ctx_work ORDER BY seq ASC").all() as Array<{ id: string }>;
        assert.deepEqual(cxWorkRows.map((x) => x.id), ["context:cycle:1", "context:cycle:2"]);

        // ctx_project / ctx_knowledge 领域表完整复制
        assert.equal((cx.prepare("SELECT COUNT(*) AS n FROM ctx_project").get() as { n: number }).n, 1);
        assert.equal((cx.prepare("SELECT COUNT(*) AS n FROM ctx_knowledge").get() as { n: number }).n, 1);
      } finally {
        av.close();
        wf.close();
        cx.close();
      }

      // 状态 1：幂等重跑 + --export-card-keys
      const r2 = migrateStateDbToThreeDbs(dataDir, { exportCardKeys: true });
      assert.equal(r2.status, "skipped_done");
      assert.equal(r2.counts?.exportedCardKeys, 1);
      const cx2 = new DatabaseSync(path.join(dataDir, "context.db"), { readOnly: true });
      try {
        const exported = cx2.prepare("SELECT v FROM ctx_kv WHERE k = 'card.msg.ctx-item:itm_1'").get() as { v?: string } | undefined;
        assert.equal(exported?.v, "om_ctx_card_1");
      } finally {
        cx2.close();
      }

      // 回填后的 usage_records 支撑 usageSummary(top_tasks) 与 budgetGuard(per_task_usd / daily_usd)
      const cfg = loadConfig(writeCfg(dir, dataDir, { budget: { daily_usd: 2.0, per_task_usd: 1.9 } }));
      const app = createApp(cfg);
      try {
        const sum = usageSummary(app, 3, now);
        assert.equal(Number(sum.total_usd.toFixed(2)), 2.4); // 1.25 + 0.75 + 0.25 + 0.15
        assert.equal(sum.top_tasks.length, 1);
        assert.equal(sum.top_tasks[0]!.dispatch_id, "dispatch:g_1:2");
        assert.equal(sum.top_tasks[0]!.summary, "修登录超时（二期）");
        assert.equal(sum.top_tasks[0]!.usd, 2);

        const dummyDispatch = { id: "dispatch:g_1:3", ref: "g_1", payload: { guid: "g_1" } } as unknown as Parameters<typeof budgetGuard>[1];
        assert.match(budgetGuard(app, dummyDispatch) ?? "", /今日花费/);
        app.cfg.budget.daily_usd = 0;
        assert.match(budgetGuard(app, dummyDispatch) ?? "", /单任务预算/);
      } finally {
        app.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fail-closed 退出码 78：半迁移态、缺标记、残留 .migrating、中途 rename 崩溃、真实 daemon 锁、活跃租约、未终结旧 ctx-draft:* 非白名单副作用", async () => {
    const now = Date.now();
    const expectCode78 = (fn: () => unknown, expectedReason: string) => {
      assert.throws(fn, (err: unknown) => {
        assert.ok(err instanceof DbMigrationError, String(err));
        assert.equal(err.exitCode, EX_CONFIG);
        assert.equal(err.reason, expectedReason, err.message);
        return true;
      });
    };

    // 1) 残留 *.db.migrating
    {
      const dir = makeTmp("pa-mig-left-");
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "avatar.db.migrating"), "");
        expectCode78(() => migrateStateDbToThreeDbs(dir), "leftover_migrating");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // 2) 仅存在 1–2 个目标库（partial_targets）
    {
      const dir = makeTmp("pa-mig-partial-");
      try {
        seedLegacyStateDb(dir, now);
        fs.writeFileSync(path.join(dir, "avatar.db"), "");
        expectCode78(() => migrateStateDbToThreeDbs(dir), "partial_targets");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // 3) 3 库均存在但任一库缺少 migration.v2_split_done（missing_marker）
    {
      const dir = makeTmp("pa-mig-nomark-");
      try {
        seedLegacyStateDb(dir, now);
        migrateStateDbToThreeDbs(dir, { now: () => now, isPidAlive: () => false, isLockHeld: () => false });
        const wf = new DatabaseSync(path.join(dir, "workflow.db"));
        wf.prepare("DELETE FROM wf_kv WHERE k = ?").run(MIGRATION_MARKER_KEY);
        wf.close();
        expectCode78(() => migrateStateDbToThreeDbs(dir), "missing_marker");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // 4) rename 中途崩溃（beforeRename 注入）→ 保留现场，下一次 fail-closed 拦截
    {
      const dir = makeTmp("pa-mig-crash-");
      try {
        seedLegacyStateDb(dir, now);
        assert.throws(
          () =>
            migrateStateDbToThreeDbs(dir, {
              now: () => now,
              isPidAlive: () => false,
              isLockHeld: () => false,
              beforeRename: (target) => {
                if (target === "workflow.db") throw new Error("simulated power loss");
              },
            }),
          /simulated power loss/,
        );
        assert.equal(fs.existsSync(path.join(dir, "avatar.db")), true);
        assert.equal(fs.existsSync(path.join(dir, "workflow.db.migrating")), true);
        expectCode78(() => migrateStateDbToThreeDbs(dir), "leftover_migrating");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // 5) 真实 daemon 锁（校验 resolvePaDaemonPaths().lockFile 接线）+ 注入锁
    {
      const dir = makeTmp("pa-mig-lock-");
      try {
        seedLegacyStateDb(dir, now);
        expectCode78(() => migrateStateDbToThreeDbs(dir, { isLockHeld: () => true }), "daemon_locked");
        const acquired = await acquirePaLock({ dataDir: dir, ownerPid: process.pid, mode: "foreground" });
        assert.equal(acquired.status, "acquired");
        try {
          expectCode78(() => migrateStateDbToThreeDbs(dir), "daemon_locked");
        } finally {
          await acquired.handle.release();
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // 6) 活跃租约（lease_until >= now 与同机存活 PID）
    {
      const dir = makeTmp("pa-mig-lease-");
      try {
        seedLegacyStateDb(dir, now);
        const d = new DatabaseSync(path.join(dir, "state.db"));
        d.prepare("UPDATE work SET lease_until = ? WHERE id = 'dispatch:g_1:2'").run(now + 60_000);
        d.close();
        expectCode78(() => migrateStateDbToThreeDbs(dir, { now: () => now, isLockHeld: () => false, isPidAlive: () => false }), "active_lease");

        const d2 = new DatabaseSync(path.join(dir, "state.db"));
        d2.prepare("UPDATE work SET lease_until = 0, lease_owner = ? WHERE id = 'dispatch:g_1:2'").run(`${os.hostname()}:54321:alive`);
        d2.close();
        expectCode78(() => migrateStateDbToThreeDbs(dir, { now: () => now, isLockHeld: () => false, isPidAlive: (p) => p === 54321 }), "active_lease");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // 7) 未终结旧版 ctx-draft:* 非白名单 effect → 退出码 78
    {
      const dir = makeTmp("pa-mig-legacy-fx-");
      try {
        seedLegacyStateDb(dir, now, { extraPendingLegacyDraftFx: true });
        expectCode78(() => migrateStateDbToThreeDbs(dir, { now: () => now, isLockHeld: () => false, isPidAlive: () => false }), "legacy_draft_effect_pending");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("CLI `bin/pa setup migrate-dbs --json` 正常退出 0，半迁移态退出 78", () => {
    const dir = makeTmp("pa-mig-cli-");
    try {
      const dataDir = path.join(dir, "data");
      const cfgFile = writeCfg(dir, dataDir);
      seedLegacyStateDb(dataDir, Date.now());

      const out = execFileSync(PA_BIN, ["setup", "migrate-dbs", "--config", cfgFile, "--export-card-keys", "--json"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 15_000,
      });
      const parsed = JSON.parse(out) as { ok: boolean; data: { status: string; counts: { exportedCardKeys: number } } };
      assert.equal(parsed.ok, true);
      assert.equal(parsed.data.status, "migrated");
      assert.equal(parsed.data.counts.exportedCardKeys, 1);

      // 删掉 workflow.db 的标记制造半迁移态，验证 CLI 以 78 退出
      const wf = new DatabaseSync(path.join(dataDir, "workflow.db"));
      wf.prepare("DELETE FROM wf_kv WHERE k = ?").run(MIGRATION_MARKER_KEY);
      wf.close();
      const bad = spawnSync(PA_BIN, ["setup", "migrate-dbs", "--config", cfgFile, "--json"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 15_000,
      });
      assert.equal(bad.status, EX_CONFIG);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("三库实时跨库聚合回归（§4.3 #4/#6/#7/#8/#9/#10）", async () => {
    const dir = makeTmp("pa-3db-agg-");
    try {
      const dataDir = path.join(dir, "data");
      const cfg = loadConfig(writeCfg(dir, dataDir));
      const app = createApp(cfg);
      try {
        const wf = getWorkflowDb(app)!;
        const cx = getContextDb(app);

        // #4 collectOwnedRunningSessions 同时扫描 avatar.db.steps 与 workflow.db.wf_steps
        app.store.set("daemon.heartbeat", `${app.ledger.owner}|${Date.now()}`);
        const avStep = app.ledger.startStep({ work_id: "context:c1", name: "understand", harness: "codex" });
        app.ledger.setStepSession(avStep, JSON.stringify({ harness: "codex", name: "pa-av-1", cwd: dir }));
        const wfStep = wf.startStep({ work_id: "dispatch:g1:1", name: "worker#1", harness: "codex" });
        wf.db.prepare("UPDATE wf_steps SET session = ? WHERE id = ?").run(JSON.stringify({ harness: "codex", name: "pa-wf-1", cwd: dir }), wfStep);
        const collected = collectOwnedRunningSessions(dataDir, new Set([process.pid])).map(
          (raw) => (JSON.parse(raw) as { name: string }).name,
        );
        assert.deepEqual(collected.sort(), ["pa-av-1", "pa-wf-1"]);

        // #6 bot /list 读 workflow.db + usage_records，#7 statusText 合并三库
        wf.enqueue({
          id: "dispatch:g1:1",
          kind: "dispatch",
          ref: "g1",
          state: "accepted",
          payload: { guid: "g1", summary: "[codex] 三库聚合测试", branch: "pa/g1" } satisfies Partial<DispatchPayload>,
        });
        wf.db.prepare("UPDATE wf_work SET terminal = 1, outcome = 'accepted' WHERE id = 'dispatch:g1:1'").run();
        app.ledger.recordUsageRow({
          work_id: "dispatch:g1:1",
          work_kind: "dispatch",
          work_ref: "g1",
          work_summary: "[codex] 三库聚合测试",
          step_name: "worker#1",
          harness: "codex",
          at: Date.now(),
          cost_usd: 0.42,
        });
        cx.ledgerPort().emit("ctx-draft:d1", [{ op: "im.reply", args: { message_id: "om_1", text: "hi" } }], "d1");
        cx.db.prepare("UPDATE ctx_effect SET state = 'dead', terminal = 1, error = '模拟网络失败' WHERE ref = 'ctx-draft:d1'").run();
        const deadDraftFxId = (cx.db.prepare("SELECT id FROM ctx_effect WHERE ref = 'ctx-draft:d1'").get() as { id: string }).id;
        cx.ledgerPort().emit("context:own-todo:itm_1", [{ op: "task.create_own", args: { summary: "补文档", description: "desc" } }], "t1");
        cx.db.prepare("UPDATE ctx_effect SET state = 'dead', terminal = 1, error = '任务 API 超时' WHERE ref = 'context:own-todo:itm_1'").run();
        const deadTodoFxId = (cx.db.prepare("SELECT id FROM ctx_effect WHERE ref = 'context:own-todo:itm_1'").get() as { id: string }).id;

        const bot = getDeliveryBot(app)!;
        const listOut = await bot.handle("/list", { signal: new AbortController().signal, attempt: 1, messageId: "om_ls" });
        assert.match(listOut, /dispatch:g1:1/);
        assert.match(listOut, /\$0\.42/);

        const stOut = statusText(app.ledger, app.stores);
        assert.match(stOut, /dispatch accepted \[codex\] 三库聚合测试/);
        assert.match(stOut, /effect dead ctx-draft:d1：模拟网络失败/);

        // #8 health() 与 auditViews() 合并三库
        const h = health(app);
        assert.ok(h.failed.some((f) => f.id === deadDraftFxId), "health().failed 应包含 context.db 的 dead ctx_effect");
        assert.ok(h.failed.some((f) => f.id === deadTodoFxId), "health().failed 应包含 task.create_own dead ctx_effect");
        await app.commands.exec("context.project_upsert", { name: "审计测试项目" }, { source: "cli", actor: "owner" });
        await app.commands.exec("dispatch.create", { summary: "审计派单" }, { source: "cli", actor: "owner" });
        const audits = auditViews(app, undefined, 20);
        assert.ok(audits.some((a) => a.command === "context.project_upsert"), "auditViews 应包含 ctx_audit");
        assert.ok(audits.some((a) => a.command === "dispatch.create"), "auditViews 应包含 wf_audit");

        // #9 work.retry / work.acknowledge 跨库路由到 context.db（草稿副作用拒绝裸重试，非草稿 task.create_own 允许重试/忽略）
        await assert.rejects(
          () => app.commands.exec("work.retry", { id: deadDraftFxId }, { source: "card", actor: "ou_owner" }),
          /草稿发送失败/,
        );
        const retried = await app.commands.exec("work.retry", { id: deadTodoFxId }, { source: "card", actor: "ou_owner" });
        assert.equal(retried.ok, true);
        assert.equal((cx.db.prepare("SELECT state, terminal FROM ctx_effect WHERE id = ?").get(deadTodoFxId) as { state: string; terminal: number }).terminal, 0);

        cx.db.prepare("UPDATE ctx_effect SET state = 'dead', terminal = 1, outcome = '' WHERE id = ?").run(deadTodoFxId);
        const acked = await app.commands.exec("work.acknowledge", { id: deadTodoFxId }, { source: "card", actor: "ou_owner" });
        assert.equal(acked.ok, true);
        assert.equal((cx.db.prepare("SELECT outcome FROM ctx_effect WHERE id = ?").get(deadTodoFxId) as { outcome: string }).outcome, "acknowledged");
        assert.equal(health(app).failed.find((f) => f.id === deadTodoFxId)?.acknowledged, true, "health().failed 应标为 acknowledged: true");

        // #10 SSE maxUpdated 感知三库更新
        const futureTs = Date.now() + 99_000;
        wf.db.prepare("UPDATE wf_work SET updated = ? WHERE id = 'dispatch:g1:1'").run(futureTs);
        assert.ok(app.stores.maxUpdated() >= futureTs);

        // M5 回归：超过 24h 未终结的活跃 dispatch 与 ctx_effect 仍须出现在 statusText 中
        const staleTs = Date.now() - 48 * 3600_000;
        wf.enqueue({
          id: "dispatch:g_stale:1",
          kind: "dispatch",
          ref: "g_stale",
          state: "executing",
          payload: { guid: "g_stale", summary: "[codex] 超24h活跃派单" } satisfies Partial<DispatchPayload>,
        });
        wf.db.prepare("UPDATE wf_work SET updated = ? WHERE id = 'dispatch:g_stale:1'").run(staleTs);
        cx.ledgerPort().emit("context:own-todo:stale", [{ op: "task.create_own", args: { summary: "超24h待重试任务", description: "d" } }], "stale1");
        cx.db.prepare("UPDATE ctx_effect SET updated = ? WHERE ref = 'context:own-todo:stale'").run(staleTs);
        const stStale = statusText(app.ledger, app.stores);
        assert.match(stStale, /超24h活跃派单/, "workflow.db.recent 必须保留 terminal=0 且超过 24h 的工作项");
        assert.match(stStale, /context:own-todo:stale/, "context.db.recentEffects 必须保留 terminal=0 且超过 24h 的副作用");
      } finally {
        app.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Review 回归（M1–M4）：gateway.yaml 探测根路径、WAL checkpoint 阻塞退出 78、孤儿 sidecar 清理与 ctx_effect 排空/未知 op/抛错保护", async () => {
    // M1: readGatewayYamlReadOnly 默认使用 REPO_ROOT（不指向 apps/avatar/packages/...）
    const probed = readGatewayYamlReadOnly(undefined, {});
    assert.ok(
      probed.file.startsWith(REPO_ROOT) && !probed.file.includes(path.join("apps", "avatar")),
      `默认 gateway.yaml 路径应基于 REPO_ROOT，实际：${probed.file}`,
    );

    // M2: 非 daemon 只读快照阻塞 WAL checkpoint(TRUNCATE) → 拒绝备份并抛 DbMigrationError(wal_checkpoint_busy, 78)
    {
      const dir = makeTmp("pa-mig-walbusy-");
      try {
        seedLegacyStateDb(dir, Date.now());
        const legacyPath = path.join(dir, "state.db");
        const reader = new DatabaseSync(legacyPath, { readOnly: true });
        const writer = new DatabaseSync(legacyPath);
        try {
          reader.exec("BEGIN");
          reader.prepare("SELECT COUNT(*) FROM kv").get();
          // 制造尚未 checkpoint 的 WAL 帧（关闭 autocheckpoint 防止 writer 自行截断）
          writer.exec("PRAGMA wal_autocheckpoint = 0;");
          writer.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('wal.unflushed', '1')").run();
          assert.throws(
            () => migrateStateDbToThreeDbs(dir, { isLockHeld: () => false, isPidAlive: () => false }),
            (err: unknown) => {
              assert.ok(err instanceof DbMigrationError, String(err));
              assert.equal(err.exitCode, EX_CONFIG);
              assert.equal(err.reason, "wal_checkpoint_busy");
              return true;
            },
          );
        } finally {
          try { reader.exec("ROLLBACK"); } catch { /* ignore */ }
          reader.close();
          writer.close();
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // M3: 目标路径残留损坏的孤儿 *-wal / *-shm / *-journal 时，迁移前自动清理，不污染新库
    {
      const dir = makeTmp("pa-mig-sidecar-");
      try {
        seedLegacyStateDb(dir, Date.now());
        for (const base of ["avatar.db", "workflow.db", "context.db"]) {
          fs.writeFileSync(path.join(dir, `${base}-wal`), Buffer.from("CORRUPT-STALE-WAL-BYTES-1234567890"));
          fs.writeFileSync(path.join(dir, `${base}-shm`), Buffer.from("CORRUPT-STALE-SHM"));
          fs.writeFileSync(path.join(dir, `${base}-journal`), Buffer.from("CORRUPT-STALE-JOURNAL"));
        }
        const rep = migrateStateDbToThreeDbs(dir, { isLockHeld: () => false, isPidAlive: () => false });
        assert.equal(rep.status, "migrated");
        for (const base of ["avatar.db", "workflow.db", "context.db"]) {
          const d = new DatabaseSync(path.join(dir, base), { readOnly: true });
          try {
            const chk = d.prepare("PRAGMA integrity_check").get() as { integrity_check?: string };
            assert.equal(chk?.integrity_check, "ok", `${base} 完整性校验应通过`);
          } finally {
            d.close();
          }
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // M4: drain(["context"]) 未知 op 标 dead/unregistered、emit 抛错释放租约不泄露、>100 条领域 effect 单次 drain 全部排空
    {
      const dir = makeTmp("pa-ctx-fx-drain-");
      try {
        const cfg = loadConfig(writeCfg(dir, path.join(dir, "data")));
        const app = createApp(cfg);
        try {
          const cx = getContextDb(app);
          const now = Date.now();
          // (a) 未知 op
          cx.db
            .prepare(
              `INSERT INTO ctx_effect (id, ref, op, state, terminal, payload, created, updated)
               VALUES ('fx:unknown:1', 'ref:u', 'bogus.op', 'pending', 0, '{"op":"bogus.op","args":{}}', ?, ?)`,
            )
            .run(now, now);
          await app.engine.drain(["context"]);
          const unk = cx.db.prepare("SELECT state, terminal, reason FROM ctx_effect WHERE id = 'fx:unknown:1'").get() as {
            state: string;
            terminal: number;
            reason: string;
          };
          assert.deepEqual({ ...unk }, { state: "dead", terminal: 1, reason: "unregistered" });

          // (b) emit 抛错时不泄露租约
          cx.ledgerPort().emit("ref:boom", [{ op: "notify", args: { markdown: "boom" } }], "boom1");
          const origEmit = app.ledger.emit.bind(app.ledger);
          app.ledger.emit = () => {
            throw new Error("simulated emit failure");
          };
          try {
            await app.engine.drain(["context"]);
          } finally {
            app.ledger.emit = origEmit;
          }
          const boom = cx.db.prepare("SELECT state, terminal, attempts, lease_owner, error FROM ctx_effect WHERE ref = 'ref:boom'").get() as {
            state: string;
            terminal: number;
            attempts: number;
            lease_owner: string;
            error: string;
          };
          assert.equal(boom.state, "pending");
          assert.equal(boom.terminal, 0);
          assert.equal(boom.attempts, 1);
          assert.equal(boom.lease_owner, "", "emit 抛错后必须释放租约");
          assert.match(boom.error, /simulated emit failure/);

          // (c) >100 条领域 doc.create effect 单次 drain(["effect"]) 完整排空
          let createdDocs = 0;
          app.effectHooks.createDoc = async () => {
            createdDocs++;
            return `doc://${createdDocs}`;
          };
          for (let i = 0; i < 105; i++) {
            cx.ledgerPort().emit(`bulk:${i}`, [{ op: "doc.create", args: { title: `t-${i}`, markdown: "m" } }], `bulk-${i}`);
          }
          await app.engine.drain(["effect"]);
          assert.equal(createdDocs, 105, "超过 100 条领域 ctx_effect 时单次 drain 必须全部排空");
        } finally {
          app.close();
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
