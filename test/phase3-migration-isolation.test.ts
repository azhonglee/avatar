/**
 * Phase 3 专项回归测试：
 *   1. Config v2 迁移（ConfigMigrationError / exitCode 78 / 保注释迁移 / 半迁移合并 / pa setup repair / daemon-core 非重试退出码 78）；
 *   2. 跨项目知识库隔离 + 共同项目群共享（resolveConvProjects / avatar_root_project_id / external_scope 三档 / fail-closed）；
 *   3. 模式 2（context.enabled=false, delivery.enabled=true）本地 delivery.gateway.deny_chats fail-closed 拦截。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import {
  CONFIG_VERSION,
  ConfigMigrationError,
  EX_CONFIG,
  loadConfig,
  migrateConfigYamlToV2,
} from "../src/config.ts";
import { resolveConvProjects } from "../src/context/brain.ts";
import { ContextService } from "../src/context/index.ts";
import { syncContextKnowledgeToLlmWiki } from "../src/context/kb-sync.ts";
import { getPersonalWebBridge } from "../src/delivery/index.ts";
import { runPaSupervisor } from "../src/daemon.ts";
import { GATEWAY_USER_SENDER_TYPE, type GatewayMessagePayload } from "../packages/feishu-gateway/src/protocol.ts";
import { createApp } from "../src/modules.ts";
import { runPaConfigRepair } from "../src/setup.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PA_BIN = path.join(ROOT, "bin", "pa");

function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Phase 3: Config v2 迁移与退出码 78", () => {
  it("拒绝缺少 config_version、错误版本及半迁移配置，抛出 ConfigMigrationError(exitCode=78)，CLI 返回 78", () => {
    const dir = makeTmp("pa-cfg-v2-reject-");
    try {
      // 1) 缺少 config_version（经典 v1）
      const v1Path = path.join(dir, "v1.yaml");
      fs.writeFileSync(
        v1Path,
        `owner: { open_id: ou_owner }
data_dir: ${path.join(dir, "d1")}
harnesses: { claude: { agent: claude } }
roles: { brain: claude }
dispatch:
  default_harness: claude
`,
      );
      assert.throws(
        () => loadConfig(v1Path),
        (err: unknown) =>
          err instanceof ConfigMigrationError &&
          err.exitCode === EX_CONFIG &&
          EX_CONFIG === 78 &&
          err.legacyKeys.includes("dispatch") &&
          /pa setup repair/.test(err.message),
      );

      // CLI 对 v1 配置以退出码 78 退出，便于 systemd / supervisor 区分不可重试错误
      let cliCode = 0;
      let cliStderr = "";
      try {
        execFileSync(PA_BIN, ["status"], {
          env: { ...process.env, PA_CONFIG: v1Path },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (e) {
        const err = e as { status?: number; stderr?: string };
        cliCode = err.status ?? 0;
        cliStderr = err.stderr ?? "";
      }
      assert.equal(cliCode, 78, `CLI 应返回 EX_CONFIG(78)，实际 stderr=${cliStderr}`);
      assert.match(cliStderr, /pa setup repair/);

      // 2) config_version: 1
      const wrongVerPath = path.join(dir, "v1-num.yaml");
      fs.writeFileSync(
        wrongVerPath,
        `config_version: 1
owner: { open_id: ou_owner }
data_dir: ${path.join(dir, "d2")}
harnesses: { claude: { agent: claude } }
roles: { brain: claude }
`,
      );
      assert.throws(
        () => loadConfig(wrongVerPath),
        (err: unknown) => err instanceof ConfigMigrationError && err.foundVersion === 1 && err.exitCode === 78,
      );

      // 3) 半迁移：已手工写 config_version: 2，但残留 context.personal_web / kb
      const halfPath = path.join(dir, "half.yaml");
      fs.writeFileSync(
        halfPath,
        `config_version: 2
owner: { open_id: ou_owner }
data_dir: ${path.join(dir, "d3")}
harnesses: { claude: { agent: claude } }
roles: { brain: claude }
kb:
  enabled: true
context:
  personal_web:
    enabled: false
`,
      );
      assert.throws(
        () => loadConfig(halfPath),
        (err: unknown) =>
          err instanceof ConfigMigrationError &&
          err.exitCode === 78 &&
          err.legacyKeys.includes("kb") &&
          err.legacyKeys.includes("context.personal_web"),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrateConfigYamlToV2 与 runPaConfigRepair 保注释迁移、合并半迁移冲突并生成 .bak（幂等）", () => {
    const dir = makeTmp("pa-cfg-v2-migrate-");
    try {
      const cfgPath = path.join(dir, "config.yaml");
      const rawV1 = `# 用户顶部注释
owner:
  open_id: ou_owner # 主人注释
data_dir: ${path.join(dir, "data")}
harnesses:
  claude: { agent: claude }
  codex: { agent: codex }
roles:
  brain: claude
  reviewer: codex
# 旧知识库注释
kb:
  enabled: true
  provider: llm_wiki
  llm_wiki:
    project: my-wiki
# 旧派单注释
dispatch:
  default_harness: codex
  max_parallel: 3
  repos:
    demo: ~/code/demo
acceptance:
  on_unverified: review
delivery:
  draft_pr: true
  discard_retention_days: 14
board:
  tasklist_name: 废弃看板
capture:
  lookback_hours: 12
schedules:
  capture: "*/15 * * * *"
events:
  bot_messages: true
  task_updates: true
notify:
  types:
    candidate: true
    progress: true
context:
  enabled: true
  morning: "0 9 * * 1-5"
  evening: "30 18 * * 1-5"
  weekly: "0 17 * * 5"
  nudge: false
  autonomy:
    auto_close: false
  personal_web:
    enabled: true
    gateway_socket: ${path.join(dir, "gw.sock")}
    send_replies: false
`;
      fs.writeFileSync(cfgPath, rawV1, "utf8");

      const rep1 = runPaConfigRepair({ configPath: cfgPath });
      assert.equal(rep1.changed, true);
      assert.ok(rep1.backupFile && fs.existsSync(rep1.backupFile), "应生成 .bak 备份");
      assert.equal(fs.readFileSync(rep1.backupFile, "utf8"), rawV1);

      const migratedText = fs.readFileSync(cfgPath, "utf8");
      assert.match(migratedText, /# 用户顶部注释/);
      assert.match(migratedText, /# 主人注释/);
      assert.match(migratedText, /config_version: 2/);

      const loaded = loadConfig(cfgPath);
      assert.equal(loaded.config_version, CONFIG_VERSION);
      assert.equal(loaded.context.kb.provider, "llm_wiki");
      assert.equal(loaded.context.kb.llm_wiki.project, "my-wiki");
      assert.equal(loaded.context.proactive.morning, "0 9 * * 1-5");
      assert.equal(loaded.context.proactive.evening, "30 18 * * 1-5");
      assert.equal(loaded.context.proactive.weekly, "0 17 * * 5");
      assert.equal(loaded.context.proactive.nudge, false);
      assert.equal(loaded.context.proactive.autonomy.auto_close, false);
      assert.equal(loaded.delivery.dispatch.default_harness, "codex");
      assert.equal(loaded.delivery.dispatch.max_parallel, 3);
      assert.equal(loaded.delivery.acceptance.on_unverified, "review");
      assert.equal(loaded.delivery.draft_pr, true);
      assert.equal(loaded.delivery.discard_retention_days, 14);
      assert.equal(loaded.delivery.gateway.enabled, true);
      assert.equal(loaded.delivery.gateway.gateway_socket, path.join(dir, "gw.sock"));

      // 再次运行幂等（不产生变化）
      const rep2 = runPaConfigRepair({ configPath: cfgPath });
      assert.equal(rep2.changed, false);

      // 半迁移合并：新旧路径同时存在时以新路径显式配置为准并补齐旧路径缺项
      const halfYaml = `config_version: 2
owner: { open_id: ou_owner }
data_dir: ${path.join(dir, "d-half")}
harnesses: { claude: { agent: claude }, codex: { agent: codex } }
roles: { brain: claude }
dispatch:
  default_harness: claude
  fix_rounds: 3
delivery:
  dispatch:
    default_harness: codex
`;
      const merged = migrateConfigYamlToV2(halfYaml);
      const parsedMerged = YAML.parse(merged.yaml);
      assert.equal(parsedMerged.dispatch, undefined);
      assert.equal(parsedMerged.delivery.dispatch.default_harness, "codex", "新路径显式值优先");
      assert.equal(parsedMerged.delivery.dispatch.fix_rounds, 3, "旧路径缺失子键自动补齐");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("daemon-core runSupervisor 遇到 nonRetryableExitCodes (78) 立即退出，不进入崩溃重启循环", async () => {
    const dir = makeTmp("pa-sup-exconfig-");
    const runsFile = path.join(dir, "runs.txt");
    const fakeWorker = path.join(dir, "worker-78.mjs");
    fs.writeFileSync(
      fakeWorker,
      `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(runsFile)}, "run\\n");
const readyFd = Number(process.env.PA_DAEMON_READY_FD || "0");
if (readyFd > 0) {
  try { fs.writeSync(readyFd, JSON.stringify({ ok: true }) + "\\n"); } catch {}
}
process.exit(78);
`,
      "utf8",
    );
    const prevExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      await runPaSupervisor({
        dataDir: dir,
        cliFile: fakeWorker,
        restartDelayMs: 50,
      });
      assert.equal(process.exitCode, 78, "supervisor 应将 exitCode 设为 78 并停止");
      const runs = fs.readFileSync(runsFile, "utf8").trim().split("\n").filter(Boolean);
      assert.equal(runs.length, 1, "已就绪 worker 遇到退出码 78 绝不得反复重启");
    } finally {
      process.exitCode = prevExitCode;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Phase 3: 跨项目知识库隔离与共同项目群共享", () => {
  it("共同项目群共享该项目知识、跨项目强隔离、单条弱证据不越权、external_scope 三档与 kb-sync 归属元数据", async () => {
    const dir = makeTmp("pa-kb-proj-iso-");
    const wikiDir = path.join(dir, "wiki-proj");
    fs.mkdirSync(path.join(wikiDir, "raw", "sources"), { recursive: true });
    const tokenFile = path.join(dir, "wiki-token");
    fs.writeFileSync(tokenFile, "tok-iso-123\n", { mode: 0o600 });

    const corpus = new Map<string, { path: string; title: string; content: string; source: "wiki" | "raw_source" }>();
    const server = http.createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname === "/api/v1/projects") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ projects: [{ id: "p-iso", name: "IsoWiki", path: wikiDir, current: true }] }));
        return;
      }
      if (u.pathname === "/api/v1/projects/p-iso/sources/rescan" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (u.pathname === "/api/v1/projects/p-iso/search") {
        const results = [...corpus.values()].map((doc, idx) => ({
          path: doc.path,
          title: doc.title,
          snippet: doc.content.slice(0, 120),
          content: doc.content,
          titleMatch: true,
          score: 100 - idx,
          source: doc.source,
        }));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, results }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };

    const cfgPath = path.join(dir, "config.yaml");
    fs.writeFileSync(
      cfgPath,
      YAML.stringify({
        config_version: 2,
        data_dir: path.join(dir, "data"),
        owner: { open_id: "ou_owner", timezone: "Asia/Shanghai" },
        bins: { lark: path.join(ROOT, "test/stubs/lark-cli"), acpx: path.join(ROOT, "test/stubs/acpx") },
        harnesses: { claude: { agent: "claude" } },
        roles: { brain: "claude" },
        cards: { enabled: false },
        context: {
          enabled: true,
          understand: false,
          kb: {
            enabled: true,
            provider: "llm_wiki",
            external_scope: "shared_projects_and_manual",
            llm_wiki: {
              url: `http://127.0.0.1:${addr.port}`,
              project: "current",
              token_file: tokenFile,
              source_subdir: "avatar",
              sync_context: true,
              sync_min_confidence: 0.7,
              rescan_cooldown_min: 0,
            },
          },
        },
        delivery: { enabled: true },
      }),
    );

    const app = createApp(loadConfig(cfgPath));
    const svc = new ContextService(app);
    const now = Date.now();
    try {
      const pA = svc.store.upsertProject({ name: "项目Alpha", stage: "研发中" });
      const pB = svc.store.upsertProject({ name: "项目Beta", stage: "研发中" });
      const pC = svc.store.upsertProject({ name: "项目Gamma", stage: "研发中" });
      const pASub = svc.store.upsertProject({ name: "Alpha子模块", parent_id: pA.id, stage: "研发中" });

      // 知识同步：验证 kb-sync 自动写出 avatar_root_project_id 和 avatar_scope
      svc.store.upsertKnowledge({ project_id: pASub.id, kind: "decision", title: "Alpha 架构决策", content: "ALPHA_SECRET_DECISION", confidence: 0.95 });
      svc.store.upsertKnowledge({ project_id: pB.id, kind: "decision", title: "Beta 发布方案", content: "BETA_SECRET_PLAN", confidence: 0.95 });
      svc.store.upsertKnowledge({ project_id: pC.id, kind: "decision", title: "Gamma 排期", content: "GAMMA_SECRET_SCHED", confidence: 0.95 });
      svc.store.upsertKnowledge({ project_id: "", kind: "fact", title: "主人私人偏好", content: "GLOBAL_PRIVATE_FACT", confidence: 0.95 });

      const syncRes = await syncContextKnowledgeToLlmWiki(app, svc.store, { now, forceRescan: true });
      assert.equal(syncRes.skipped, false);
      const readSynced = (rel: string) => fs.readFileSync(path.join(wikiDir, rel), "utf8");
      const alphaRel = syncRes.written.find((w) => w.includes(pASub.id))!;
      assert.ok(alphaRel, `应生成子项目知识文件：${syncRes.written.join(", ")}`);
      const alphaMd = readSynced(alphaRel);
      const betaMd = readSynced(`raw/sources/avatar/knowledge/project-${pB.id}.md`);
      const gammaMd = readSynced(`raw/sources/avatar/knowledge/project-${pC.id}.md`);
      const globalMd = readSynced("raw/sources/avatar/knowledge/global.md");
      assert.match(alphaMd, new RegExp(`avatar_root_project_id:\\s*"?${pA.id}"?`), "子项目知识文件应标记顶层项目 avatar_root_project_id");
      assert.match(alphaMd, /avatar_scope:\s*"?project"?/);
      assert.match(globalMd, /avatar_scope:\s*"?global"?/);

      // 将同步后的文档与通用手工文档、缺属性旧文档、updates 文档放入 mock 搜索语料
      corpus.set("manual", {
        path: "wiki/concepts/general.md",
        title: "通用工程规范",
        content: "---\ntitle: General\n---\nMANUAL_GENERAL_NOTE\n",
        source: "wiki",
      });
      corpus.set("alpha", { path: alphaRel, title: "Alpha", content: alphaMd, source: "raw_source" });
      corpus.set("beta", { path: `raw/sources/avatar/knowledge/project-${pB.id}.md`, title: "Beta", content: betaMd, source: "raw_source" });
      corpus.set("gamma", { path: `raw/sources/avatar/knowledge/project-${pC.id}.md`, title: "Gamma", content: gammaMd, source: "raw_source" });
      corpus.set("global", { path: "raw/sources/avatar/knowledge/global.md", title: "Global", content: globalMd, source: "raw_source" });
      corpus.set("untagged", {
        path: "raw/sources/avatar/knowledge/legacy-no-id.md",
        title: "缺归属旧文档",
        content: "---\ntitle: Legacy\n---\nLEGACY_UNTAGGED_PROJECT_DOC\n",
        source: "raw_source",
      });
      corpus.set("updates", {
        path: `raw/sources/avatar/updates/project-${pA.id}-2026-W49.md`,
        title: "周动态",
        content: "---\navatar_scope: updates\n---\nWEEKLY_UPDATE_PRIVATE\n",
        source: "raw_source",
      });

      const addEv = (conv: string, convName: string, itemId: string, idx: number) => {
        const obsId = `im:${conv}:${idx}`;
        svc.store.addObs([
          { id: obsId, source: "im", kind: "group", conv, conv_name: convName, actor_id: "ou_x", actor_name: "同事", is_me: false, time: now - idx * 1000, text: "讨论", url: "", meta: {} },
        ]);
        svc.store.addEvidence("item", itemId, obsId, "讨论", now - idx * 1000);
      };

      const itemA = svc.store.upsertItem({ project_id: pA.id, kind: "ask_me", title: "Alpha 任务" }).item;
      const itemB = svc.store.upsertItem({ project_id: pB.id, kind: "ask_me", title: "Beta 任务" }).item;

      // 群 A1 & 群 A2 共享项目 Alpha（各 ≥2 条证据）
      addEv("pw_chat:grp-a1", "研发一群", itemA.id, 1);
      addEv("pw_chat:grp-a1", "研发一群", itemA.id, 2);
      addEv("pw_chat:grp-a2", "研发二群", itemA.id, 3);
      addEv("pw_chat:grp-a2", "研发二群", itemA.id, 4);

      // 群 B 仅归属 Beta
      addEv("pw_chat:grp-b", "Beta 专属群", itemB.id, 5);
      addEv("pw_chat:grp-b", "Beta 专属群", itemB.id, 6);

      // 群 AB 同时归属 Alpha 与 Beta
      addEv("pw_chat:grp-ab", "联调大群", itemA.id, 7);
      addEv("pw_chat:grp-ab", "联调大群", itemA.id, 8);
      addEv("pw_chat:grp-ab", "联调大群", itemB.id, 9);
      addEv("pw_chat:grp-ab", "联调大群", itemB.id, 10);

      // 弱证据群（仅 1 条近期 update 动态，权重 = 1 < 2）-> 不得归属 Alpha
      const weakObsId = "im:pw_chat:grp-weak:11";
      svc.store.addObs([
        { id: weakObsId, source: "im", kind: "group", conv: "pw_chat:grp-weak", conv_name: "闲聊杂群", actor_id: "ou_x", actor_name: "同事", is_me: false, time: now - 11_000, text: "偶发提了一句 Alpha", url: "", meta: {} },
      ]);
      const weakUpd = svc.store.addUpdate({ project_id: pA.id, summary: "杂群偶发提及 Alpha", time: now - 11_000 })!;
      svc.store.addEvidence("update", weakUpd.id, weakObsId, "偶发提了一句 Alpha", now - 11_000);

      assert.deepEqual(resolveConvProjects(svc.store, svc.focus, "pw_chat:grp-a1", "研发一群").map((p) => p.id), [pA.id]);
      assert.deepEqual(resolveConvProjects(svc.store, svc.focus, "pw_chat:grp-a2", "研发二群").map((p) => p.id), [pA.id]);
      assert.deepEqual(resolveConvProjects(svc.store, svc.focus, "pw_chat:grp-named", "项目Alpha 客户对接群").map((p) => p.id), [pA.id]);
      assert.deepEqual(resolveConvProjects(svc.store, svc.focus, "pw_chat:grp-b", "Beta 专属群").map((p) => p.id), [pB.id]);
      assert.deepEqual(
        resolveConvProjects(svc.store, svc.focus, "pw_chat:grp-ab", "联调大群")
          .map((p) => p.id)
          .sort(),
        [pA.id, pB.id].sort(),
      );
      assert.deepEqual(resolveConvProjects(svc.store, svc.focus, "pw_chat:grp-weak", "闲聊杂群").map((p) => p.id), [], "单条弱证据（weight=1）不得授权项目知识");

      // 1) 共同项目群 A1 & A2 均命中 Alpha 知识 + 手工文档，严格隔离 Beta / Gamma / global / updates / untagged
      for (const [chatId, chatName] of [
        ["grp-a1", "研发一群"],
        ["grp-a2", "研发二群"],
      ] as const) {
        const res = await app.sync.kbSearch(
          { channel: "personal_web", chatId, chatName, chatKind: "group", actorId: "owner-1" },
          "决策方案",
          { topK: 10 },
        );
        assert.match(res.text, /ALPHA_SECRET_DECISION/, `${chatId} 应命中共享项目 Alpha 知识`);
        assert.match(res.text, /MANUAL_GENERAL_NOTE/, `${chatId} 应命中通用手工笔记`);
        assert.doesNotMatch(res.text, /BETA_SECRET_PLAN|GAMMA_SECRET_SCHED/, `${chatId} 必须隔离其他项目`);
        assert.doesNotMatch(res.text, /GLOBAL_PRIVATE_FACT|WEEKLY_UPDATE_PRIVATE|LEGACY_UNTAGGED_PROJECT_DOC/, "global/updates/缺归属文档一律阻断");
      }

      // 2) 多项目群 AB 同时命中 Alpha & Beta，仍隔离 Gamma
      const resAB = await app.sync.kbSearch(
        { channel: "personal_web", chatId: "grp-ab", chatName: "联调大群", chatKind: "group", actorId: "owner-1" },
        "决策方案",
        { topK: 10 },
      );
      assert.match(resAB.text, /ALPHA_SECRET_DECISION/);
      assert.match(resAB.text, /BETA_SECRET_PLAN/);
      assert.doesNotMatch(resAB.text, /GAMMA_SECRET_SCHED|GLOBAL_PRIVATE_FACT/);

      // 3) 弱证据群与无归属群 -> 仅放行手工通用笔记，拦截全部项目知识
      for (const [chatId, chatName] of [
        ["grp-weak", "闲聊杂群"],
        ["grp-unknown", "外部陌生群"],
      ] as const) {
        const res = await app.sync.kbSearch(
          { channel: "personal_web", chatId, chatName, chatKind: "group", actorId: "owner-1" },
          "决策方案",
          { topK: 10 },
        );
        assert.match(res.text, /MANUAL_GENERAL_NOTE/);
        assert.doesNotMatch(res.text, /ALPHA_SECRET_DECISION|BETA_SECRET_PLAN|GAMMA_SECRET_SCHED|GLOBAL_PRIVATE_FACT/);
      }

      // 4) external_scope: manual_only -> 即使是归属 Alpha 的群也不命中项目知识
      app.cfg.context.kb.external_scope = "manual_only";
      const resManualOnly = await app.sync.kbSearch(
        { channel: "personal_web", chatId: "grp-a1", chatName: "研发一群", chatKind: "group", actorId: "owner-1" },
        "决策方案",
        { topK: 10 },
      );
      assert.match(resManualOnly.text, /MANUAL_GENERAL_NOTE/);
      assert.doesNotMatch(resManualOnly.text, /ALPHA_SECRET_DECISION/);

      // 5) external_scope: off -> 外部群全部返回空；但可信主人私聊仍全量放行
      app.cfg.context.kb.external_scope = "off";
      const resOff = await app.sync.kbSearch(
        { channel: "personal_web", chatId: "grp-a1", chatName: "研发一群", chatKind: "group", actorId: "owner-1" },
        "决策方案",
        { topK: 10 },
      );
      assert.equal(resOff.text, "");
      assert.equal(resOff.hits.length, 0);

      const resOwner = await app.sync.kbSearch({ channel: "owner_dm", actorId: "ou_owner" }, "决策方案", { topK: 10 });
      assert.match(resOwner.text, /ALPHA_SECRET_DECISION/);
      assert.match(resOwner.text, /BETA_SECRET_PLAN/);
      assert.match(resOwner.text, /GLOBAL_PRIVATE_FACT/);

      // 非主人 actorId 伪造 owner_dm 通道 -> 不可信，遵守 external_scope=off
      const resSpoof = await app.sync.kbSearch({ channel: "owner_dm", actorId: "ou_attacker" }, "决策方案", { topK: 10 });
      assert.equal(resSpoof.text, "");
    } finally {
      app.store.db.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Phase 3: 模式 2（仅开启任务交付域）Fail-Closed 拦截", () => {
  it("context.enabled=false 时交付域按 delivery.gateway.deny_chats 独立 fail-closed 拦截，且异常时拒绝放行", () => {
    const dir = makeTmp("pa-mode2-deny-");
    const cfgPath = path.join(dir, "config.yaml");
    fs.writeFileSync(
      cfgPath,
      YAML.stringify({
        config_version: 2,
        data_dir: path.join(dir, "data"),
        owner: { open_id: "ou_owner", timezone: "Asia/Shanghai" },
        bins: { lark: path.join(ROOT, "test/stubs/lark-cli"), acpx: path.join(ROOT, "test/stubs/acpx") },
        harnesses: { claude: { agent: "claude" } },
        roles: { brain: "claude" },
        cards: { enabled: false },
        context: { enabled: false },
        delivery: {
          enabled: true,
          gateway: {
            enabled: true,
            gateway_socket: path.join(dir, "gw.sock"),
            send_replies: true,
            agent_trigger: true,
            deny_chats: ["chat-banned-id", "核心高管群"],
          },
        },
      }),
    );

    const app = createApp(loadConfig(cfgPath));
    try {
      assert.equal(app.sync.hasContext(), false);
      const bridge = getPersonalWebBridge(app)!;
      const triggers: string[] = [];
      (bridge as unknown as { hooks: { onAgentTrigger?: (t: { message_id: string }) => void } }).hooks.onAgentTrigger = (t) =>
        triggers.push(t.message_id);

      const mk = (ov: Partial<GatewayMessagePayload>): GatewayMessagePayload => ({
        id: "m1",
        conversationId: "chat-ok",
        conversationKind: "group",
        chatName: "普通研发群",
        chatNameResolved: true,
        actorId: "owner-1",
        senderType: GATEWAY_USER_SENDER_TYPE,
        text: "@我 查一下状态",
        createdAtMs: Date.now(),
        rootId: "",
        parentId: "",
        threadId: "",
        position: 1,
        mentions: [{ id: "owner-1", name: "@我", start: 0, end: 2 }],
        resources: [],
        ownerId: "owner-1",
        ownerName: "Owner",
        ...ov,
      });

      // 1) 命中 chatId 拦截
      bridge.handleGatewayMessage(mk({ id: "m-ban-id", conversationId: "chat-banned-id", chatName: "普通群" }));
      // 2) 命中名称关键词拦截
      bridge.handleGatewayMessage(mk({ id: "m-ban-name", conversationId: "chat-other", chatName: "2026核心高管群讨论" }));
      // 3) 网关查名失败（chatNameResolved=false）且存在按名称规则 -> fail-closed 拦截
      bridge.handleGatewayMessage(mk({ id: "m-unresolved", conversationId: "chat-unknown", chatName: "", chatNameResolved: false }));
      assert.deepEqual(triggers, []);

      // 4) 正常已解析且未命中规则的群 -> 放行
      bridge.handleGatewayMessage(mk({ id: "m-allowed", conversationId: "chat-ok", chatName: "普通研发群", chatNameResolved: true }));
      assert.deepEqual(triggers, ["m-allowed"]);

      // 5) 对侧抛出异常时，DomainSync.isConvDenied 仍按 fail-closed 返回 true
      app.sync.registerContextProvider({
        isConvDenied: () => {
          throw new Error("simulated sqlite error");
        },
      });
      assert.equal(app.sync.isConvDenied(["chat-ok"], "普通研发群", true), true);
    } finally {
      app.store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
