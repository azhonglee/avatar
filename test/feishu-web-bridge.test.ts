import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import YAML from "yaml";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { ContextService } from "../src/context/index.ts";
import { legacyPersonalWebArtifacts, unbindPersonalWebAccount, verifyGatewayOwnerForWorkspace } from "../src/context/personal-web.ts";
import { runDoctor } from "../src/doctor.ts";
import { EventSupervisor } from "../src/events.ts";
import { FeishuGatewayClient } from "../src/gateway/client.ts";
import { loadGatewayConfig } from "../src/gateway/config.ts";
import { GATEWAY_USER_SENDER_TYPE, type GatewayMessagePayload } from "../src/gateway/protocol.ts";
import { startGatewayServer } from "../src/gateway/server.ts";
import { FeishuGatewayService } from "../src/gateway/service.ts";
import { GatewayStore } from "../src/gateway/store.ts";
import { scrubPersonalWebEnv } from "../src/harness.ts";

function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeApp(dir: string, overrides: Record<string, unknown> = {}) {
  const cfgPath = path.join(dir, "config.yaml");
  const defaultSock = path.join(dir, "gw.sock");
  fs.writeFileSync(
    cfgPath,
    YAML.stringify({
      data_dir: dir,
      owner: { open_id: "ou_owner" },
      cards: { enabled: false },
      harnesses: {
        brain: { type: "acpx", agent: "claude" },
      },
      roles: {
        brain: "brain",
        worker: "brain",
        reviewer: "brain",
      },
      context: {
        enabled: true,
        understand: true,
        groups: "spoken",
        groups_deny: ["敏感群", "chat-denied"],
        personal_web: {
          enabled: true,
          gateway_socket: defaultSock,
          read_token_env: "TEST_GW_READ_TOKEN",
          reply_token_env: "TEST_GW_REPLY_TOKEN",
          fast_lane: true,
          debounce_ms: 0,
          pre_draft: false,
          send_replies: true,
        },
        ...(overrides.context as Record<string, unknown> | undefined),
      },
    }),
  );
  return createApp(loadConfig(cfgPath));
}

function makeGatewayMsg(overrides: Partial<GatewayMessagePayload> = {}): GatewayMessagePayload {
  return {
    id: "70001",
    conversationId: "chat-1",
    conversationKind: "group",
    chatName: "核心研发群",
    actorId: "actor-2",
    senderType: GATEWAY_USER_SENDER_TYPE,
    text: "请帮我确认下发布时间",
    createdAtMs: Date.now(),
    rootId: "",
    parentId: "",
    threadId: "",
    position: 10,
    mentions: [{ id: "owner-1", name: "@我", start: 0, end: 2 }],
    resources: [],
    ownerId: "owner-1",
    ownerName: "Owner",
    ...overrides,
  };
}

describe("feishu-web gateway client bridge, store dedup, drafts, and env scrub", () => {
  it("scrubPersonalWebEnv strips gateway keys, tokens, and custom configured token envs", () => {
    const dir = makeTmp("pa-pw-scrub-");
    const app = makeApp(dir, {
      context: {
        personal_web: {
          enabled: true,
          gateway_socket: path.join(dir, "gw.sock"),
          read_token_env: "CUSTOM_GW_READ_SECRET",
          reply_token_env: "CUSTOM_GW_REPLY_SECRET",
        },
      },
    });
    try {
      const cleaned = scrubPersonalWebEnv({
        PATH: "/usr/bin",
        HOME: "/home/dev",
        PA_FEISHU_WEB_KEY: "secret-key",
        PA_FEISHU_WEB_CRED_FILE: "/tmp/cred.json",
        FEISHU_GW_KEY: "gw-key",
        FEISHU_GW_READ_TOKEN: "rt-1",
        FEISHU_GW_REPLY_TOKEN: "wt-1",
        CUSTOM_GW_READ_SECRET: "custom-read",
        CUSTOM_GW_REPLY_SECRET: "custom-reply",
        CREDENTIALS_DIRECTORY: "/run/credentials",
      });
      assert.equal(cleaned.PATH, "/usr/bin");
      assert.equal(cleaned.HOME, "/home/dev");
      assert.equal(cleaned.PA_FEISHU_WEB_KEY, undefined);
      assert.equal(cleaned.PA_FEISHU_WEB_CRED_FILE, undefined);
      assert.equal(cleaned.FEISHU_GW_KEY, undefined);
      assert.equal(cleaned.FEISHU_GW_READ_TOKEN, undefined);
      assert.equal(cleaned.FEISHU_GW_REPLY_TOKEN, undefined);
      assert.equal(cleaned.CUSTOM_GW_READ_SECRET, undefined);
      assert.equal(cleaned.CUSTOM_GW_REPLY_SECRET, undefined);
      assert.equal(cleaned.CREDENTIALS_DIRECTORY, undefined);
    } finally {
      app.store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces groups_deny, mutedConvs, group scope, delete tombstone, and Fast Lane triggers", async () => {
    const dir = makeTmp("pa-pw-bridge-");
    const app = makeApp(dir);
    try {
      const svc = new ContextService(app);
      const triggers: string[] = [];
      const bridge = svc.personalWeb;
      (bridge as unknown as { hooks: { onFastTrigger: (t: { trigger_obs_id: string }) => void } }).hooks.onFastTrigger = (t) =>
        triggers.push(t.trigger_obs_id);

      // 1) Denied chat ID dropped
      bridge.handleGatewayMessage(makeGatewayMsg({ id: "m-denied", conversationId: "chat-denied" }));
      assert.equal(svc.store.obs("pw:m-denied"), undefined);

      // 2) Muted conv dropped
      svc.store.muteConv("pw_chat:chat-muted", "静音群", true);
      bridge.handleGatewayMessage(makeGatewayMsg({ id: "m-muted", conversationId: "chat-muted", chatName: "静音群" }));
      assert.equal(svc.store.obs("pw:m-muted"), undefined);

      // 3) Unspoken group without @me ignored; after I speak, group is tracked
      bridge.handleGatewayMessage(makeGatewayMsg({ id: "m-unspoken", conversationId: "chat-2", mentions: [] }));
      assert.equal(svc.store.obs("pw:m-unspoken"), undefined);
      bridge.handleGatewayMessage(makeGatewayMsg({ id: "m-mine", conversationId: "chat-2", actorId: "owner-1", mentions: [], text: "我来跟进" }));
      assert.ok(svc.store.obs("pw:m-mine"));
      bridge.handleGatewayMessage(makeGatewayMsg({ id: "m-after-spoken", conversationId: "chat-2", mentions: [], text: "好的谢谢" }));
      assert.ok(svc.store.obs("pw:m-after-spoken"));
      assert.equal(triggers.length, 0, "regular non-@me group message does not trigger fast lane");

      // 4) @me in group persists and triggers Fast Lane
      bridge.handleGatewayMessage(makeGatewayMsg({ id: "m-atme", conversationId: "chat-1" }));
      assert.ok(svc.store.obs("pw:m-atme"));
      assert.deepEqual(triggers, ["pw:m-atme"]);

      // 5) Gateway delete tombstone event deletes existing local obs
      await bridge.handleGatewayEvent({ seq: 99, kind: "delete", message_id: "m-atme", chat_id: "chat-1", created_at: Date.now() });
      assert.equal(svc.store.obs("pw:m-atme"), undefined, "recalled message must be deleted locally");

      // 6) 网关未能核验会话名（chatNameResolved=false）且存在按名称排除规则：丢弃，不按“未命中”放行
      bridge.handleGatewayMessage(makeGatewayMsg({ id: "m-noname-unresolved", conversationId: "chat-1", chatName: "", chatNameResolved: false }));
      assert.equal(svc.store.obs("pw:m-noname-unresolved"), undefined, "unresolved missing chat name must not bypass name-based deny rules");

      // 7) 网关成功核验但飞书会话本身无名（如真实私聊 chatName="", chatNameResolved=true）：不得因存在 groups_deny 而误丢私聊
      bridge.handleGatewayMessage(
        makeGatewayMsg({ id: "m-dm-noname", conversationId: "dm-1", conversationKind: "dm", actorId: "actor-dm-1", chatName: "", chatNameResolved: true, mentions: [] }),
      );
      assert.ok(svc.store.obs("pw:m-dm-noname"), "resolved empty-name DM must be accepted even when name-based groups_deny exists");
      assert.ok(triggers.includes("pw:m-dm-noname"));

      // 8) 私聊无名但本地 pwAlias 已知对方为已静音联系人：仍必须拦截
      svc.store.setPwAlias("actor", "actor-muted-dm", "王五");
      svc.store.muteConv("oc_dm_ww", "私聊：王五", true);
      bridge.handleGatewayMessage(
        makeGatewayMsg({ id: "m-dm-muted-alias", conversationId: "dm-muted", conversationKind: "dm", actorId: "actor-muted-dm", chatName: "", chatNameResolved: true, mentions: [] }),
      );
      assert.equal(svc.store.obs("pw:m-dm-muted-alias"), undefined, "muted DM identified via actor alias must still be blocked");
    } finally {
      app.store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sends readback_only and split client_deny/client_deny_exact rules, resets cursor on db epoch change, and safely isolates legacy credentials", async () => {
    const dir = makeTmp("pa-pw-epoch-");
    const extDir = makeTmp("pa-pw-ext-");
    const app = makeApp(dir);
    const svc = new ContextService(app);
    const bridge = svc.personalWeb;
    try {
      const hooks = (bridge as unknown as { hooks: { gatewayClient?: unknown; onReconnect: () => void } }).hooks;
      let captured: Record<string, unknown> | undefined;
      let streams = 0;
      hooks.onReconnect = () => undefined;
      hooks.gatewayClient = {
        sendReply: async (req: Record<string, unknown>) => {
          captured = req;
          return { replyId: "r1", rootId: "m1", parentId: "m1", threadId: "", verified: true };
        },
        streamEvents: async (o: { onStatus?: (st: unknown) => void }) => {
          streams++;
          o.onStatus?.({
            state: "listening", logged_in: true, credential_status: "ok", owner_id: "owner-1", owner_name: "Owner",
            since: Date.now(), last_message_at: null, last_error: "", allow_reply: true,
            min_seq: 1, latest_seq: 100, cached_events: 100, db_epoch: streams === 1 ? "epoch-a" : "epoch-b",
          });
          if (streams >= 2) bridge.stop();
        },
      };

      // 关闭 send_replies 后的收尾请求必须带 readback_only；groups_deny 进子串 client_deny，静音会话名进精确 client_deny_exact
      app.cfg.context.personal_web.send_replies = false;
      app.store.set("ctx.pw_reply_started.cid-readback-01", String(Date.now()));
      svc.store.muteConv("oc_muted_grp", "静音外部群", true);
      svc.store.muteConv("oc_dm_zs", "私聊：张三", true);
      await bridge.sendVerifiedReply({ chat_id: "chat-1", message_id: "m1", text: "测试", cid: "cid-readback-01" });
      assert.equal(captured?.readback_only, true);
      assert.ok((captured?.client_deny as string[]).includes("敏感群"));
      assert.ok(!(captured?.client_deny as string[]).includes("张三"), "静音私聊名不得进入子串 client_deny 误拦无关群");
      assert.ok((captured?.client_deny_exact as string[]).includes("静音外部群"));
      assert.ok((captured?.client_deny_exact as string[]).includes("张三"));

      // 网关事件库实例变化：重置游标
      app.store.set("ctx.pw_gateway.cursor", "50");
      bridge.start();
      const deadline = Date.now() + 5_000;
      while (streams < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      assert.equal(streams, 2);
      assert.equal(bridge.cursor(), 0, "db epoch change must reset the local cursor");
      assert.equal(app.store.get("ctx.pw_gateway.db_epoch"), "epoch-b");

      // 旧版残留检测：区分 dataDir 内文件（含 .lock.db-journal）与外部 PA_FEISHU_WEB_CRED_FILE，且忽略目录防 EISDIR
      const localCred = path.join(app.cfg.dataDir, "feishu-web.json");
      const localJournal = `${localCred}.lock.db-journal`;
      const extCred = path.join(extDir, "shared-gw-cred.json");
      fs.writeFileSync(localCred, "{}");
      fs.writeFileSync(localJournal, "");
      fs.writeFileSync(extCred, "{}");

      const legacy = legacyPersonalWebArtifacts(app.cfg, { PA_FEISHU_WEB_KEY: "old-key", PA_FEISHU_WEB_CRED_FILE: extCred });
      assert.deepEqual(legacy.files.sort(), [localCred, localJournal].sort());
      assert.deepEqual(legacy.externalFiles, [extCred], "外部 PA_FEISHU_WEB_CRED_FILE 必须单独列出而非混入可自动删除的 files");
      assert.deepEqual(legacy.envKeys, ["PA_FEISHU_WEB_KEY", "PA_FEISHU_WEB_CRED_FILE"]);

      // PA_FEISHU_WEB_CRED_FILE 指向目录时不得收集为普通文件（防 rmSync 抛 EISDIR）
      const legacyDir = legacyPersonalWebArtifacts(app.cfg, { PA_FEISHU_WEB_CRED_FILE: extDir });
      assert.equal(legacyDir.externalFiles.length, 0);

      // doctor 体检项 personal_web_legacy 报告具体残留环境变量名与外部文件提示
      const doc = await runDoctor(app, { env: { ...process.env, PA_FEISHU_WEB_CRED_FILE: extCred } });
      const legacyCheck = doc.checks.find((c) => c.id === "personal_web_legacy");
      assert.equal(legacyCheck?.status, "warn");
      assert.match(legacyCheck?.detail ?? "", /shared-gw-cred\.json/);
      assert.match(legacyCheck?.fix ?? "", /PA_FEISHU_WEB_CRED_FILE/);
    } finally {
      bridge.stop();
      app.store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(extDir, { recursive: true, force: true });
    }
  });

  it("deduplicates cross-transport pw:* and im:* observations while respecting chat_type", () => {
    const dir = makeTmp("pa-pw-dedup-");
    const app = makeApp(dir);
    try {
      const svc = new ContextService(app);
      const now = Date.now();
      const n1 = svc.store.addObs([
        {
          id: "pw:9001",
          source: "im",
          kind: "at_me",
          conv: "pw_chat:c1",
          conv_name: "群聊(c1)",
          actor_id: "8888",
          actor_name: "8888",
          is_me: false,
          time: now,
          text: "明天评审一下方案",
          url: "",
          meta: { transport: "personal_web", native_message_id: "9001", native_chat_id: "c1", native_root_id: "9001", chat_type: "group" },
        },
      ]);
      assert.equal(n1, 1);

      // Same text in p2p chat must NOT merge into group obs
      const nDm = svc.store.addObs([
        {
          id: "im:om_dm",
          source: "im",
          kind: "p2p",
          conv: "oc_dm",
          conv_name: "私聊：张三",
          actor_id: "ou_zs",
          actor_name: "张三",
          is_me: false,
          time: now + 1000,
          text: "明天评审一下方案",
          url: "https://feishu.cn/dm",
          meta: { message_id: "om_dm", chat_type: "p2p" },
        },
      ]);
      assert.equal(nDm, 1, "DM and group messages with identical text must not collide");

      // Matching group message from lark-cli enriches pw:9001 without creating a duplicate
      const n2 = svc.store.addObs([
        {
          id: "im:om_grp_9001",
          source: "im",
          kind: "at_me",
          conv: "oc_grp_1",
          conv_name: "核心架构群",
          actor_id: "ou_zs",
          actor_name: "张三",
          is_me: false,
          time: now + 2000,
          text: "明天评审一下方案",
          url: "https://feishu.cn/grp",
          meta: { message_id: "om_grp_9001", chat_type: "group" },
        },
      ]);
      assert.equal(n2, 0, "matching lark-cli message is deduplicated against the existing pw:* obs");
      const weak = svc.store.obs("pw:9001")!;
      assert.equal(weak.conv_name, "群聊(c1)");
      assert.equal(weak.meta.open_message_id, undefined);

      // Strong match enriches open IDs and aliases
      svc.store.addObs([
        {
          id: "pw:9002",
          source: "im",
          kind: "group",
          conv: "pw_chat:c2",
          conv_name: "核心架构群",
          actor_id: "8888",
          actor_name: "8888",
          is_me: false,
          time: now + 3000,
          text: "收到",
          url: "",
          meta: { transport: "personal_web", native_message_id: "9002", native_chat_id: "c2", native_root_id: "9002", chat_type: "group" },
        },
      ]);
      const n3 = svc.store.addObs([
        {
          id: "im:om_grp_9002",
          source: "im",
          kind: "group",
          conv: "oc_grp_1",
          conv_name: "核心架构群",
          actor_id: "ou_zs",
          actor_name: "张三",
          is_me: false,
          time: now + 3500,
          text: "收到",
          url: "https://feishu.cn/grp",
          meta: { message_id: "om_grp_9002", chat_type: "group" },
        },
      ]);
      assert.equal(n3, 0);
      const enriched = svc.store.obs("pw:9002")!;
      assert.equal(enriched.actor_name, "张三");
      assert.equal(enriched.meta.open_message_id, "om_grp_9002");
      assert.equal(enriched.meta.open_chat_id, "oc_grp_1");
      assert.equal(svc.store.pwAlias("chat", "c2"), "oc_grp_1");
      assert.equal(svc.store.pwAlias("actor", "8888"), "张三");

      const n4 = svc.store.addObs([
        {
          id: "im:om_other_grp",
          source: "im",
          kind: "group",
          conv: "oc_grp_2",
          conv_name: "运营周会群",
          actor_id: "ou_ls",
          actor_name: "李四",
          is_me: false,
          time: now + 4000,
          text: "收到",
          url: "",
          meta: { message_id: "om_other_grp", chat_type: "group" },
        },
      ]);
      assert.equal(n4, 1, "same short text from a different chat must be stored separately");
      assert.equal(svc.store.obs("pw:9002")!.meta.open_message_id, "om_grp_9002");

      app.cfg.context.groups_deny = ["oc_grp_1"];
      assert.equal(svc.personalWeb.isDeniedChat("c2", ""), true);
      app.cfg.context.groups_deny = [];
      svc.store.muteConv("oc_grp_1", "核心架构群", true);
      assert.equal(svc.personalWeb.isDeniedChat("c2", ""), true, "mute recorded under the oc_ ID applies to the native chat");
    } finally {
      app.store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("routes drafts to pw.reply when only native ID exists and prefers lark-cli once open_message_id is enriched", () => {
    const dir = makeTmp("pa-pw-draft-");
    const app = makeApp(dir);
    try {
      const svc = new ContextService(app);
      const now = Date.now();
      svc.store.addObs([
        {
          id: "pw:5001",
          source: "im",
          kind: "at_me",
          conv: "pw_chat:c5",
          conv_name: "项目群",
          actor_id: "8888",
          actor_name: "王五",
          is_me: false,
          time: now,
          text: "请确认排期",
          url: "",
          meta: { transport: "personal_web", native_message_id: "5001", native_chat_id: "c5", native_root_id: "5001", chat_type: "group" },
        },
      ]);
      const p = svc.store.upsertProject({ name: "测试项目" });
      const { item: it } = svc.store.upsertItem({ project_id: p.id, kind: "ask_me", title: "确认排期", priority: "high" });
      svc.store.addEvidence("item", it.id, "pw:5001", "请确认排期", now);

      const t1 = svc.drafter.target(it, "reply");
      assert.equal(t1.target.transport, "personal_web");
      const draft = svc.store.addDraft({ item_id: it.id, project_id: p.id, kind: "reply", target: t1.target, target_label: t1.label, content: "周四前完成" });
      const fx = svc.drafter.effectFor(draft, "周四前完成");
      assert.equal(fx.op, "pw.reply");

      svc.store.addObs([
        {
          id: "im:om_5001",
          source: "im",
          kind: "at_me",
          conv: "oc_5",
          conv_name: "项目群",
          actor_id: "ou_ww",
          actor_name: "王五",
          is_me: false,
          time: now + 500,
          text: "请确认排期",
          url: "https://feishu.cn/c5",
          meta: { message_id: "om_5001", chat_type: "group" },
        },
      ]);
      const t2 = svc.drafter.target(it, "reply");
      assert.equal(t2.target.transport, undefined);
      assert.equal(t2.target.message_id, "om_5001");
    } finally {
      app.store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("verifies workspace owner binding and fast-fails permanent pw.reply errors on attempt 1", async () => {
    const dir = makeTmp("pa-pw-bind-");
    const app = makeApp(dir);
    try {
      app.store.set("ctx.personal_web.bound_owner_id", "1001");
      assert.doesNotThrow(() => verifyGatewayOwnerForWorkspace(app, "1001"));
      assert.throws(() => verifyGatewayOwnerForWorkspace(app, "2002"), /不一致/);

      const svc = new ContextService(app);
      const p = svc.store.upsertProject({ name: "失败速报项目" });
      const { item: it } = svc.store.upsertItem({ project_id: p.id, kind: "ask_me", title: "速报测试", priority: "high" });
      const d = svc.store.addDraft({
        item_id: it.id,
        project_id: p.id,
        kind: "reply",
        target: { transport: "personal_web", native_chat_id: "chat-1", native_message_id: "root-1", native_root_id: "root-1" },
        target_label: "回复对方",
        content: "确认方案",
      });
      app.cfg.context.personal_web.send_replies = false;
      await app.commands.exec("context.draft_approve", { id: d.id }, { source: "cli", actor: "owner" });
      await app.engine.drain(["effect"]);
      const fx = app.ledger.effectsOf(`ctx-draft:${d.id}`).at(-1)!;
      assert.equal(fx.state, "dead");
      assert.equal(fx.terminal, true);
      assert.equal(fx.attempts, 1, "不可重试的 pw.reply 失败必须在第 1 次就落 dead 终态");
      assert.equal(svc.store.draft(d.id)?.status, "failed");
    } finally {
      app.store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches p2p DMs strongly across channels, respects muted DMs, and preserves distinct pw background messages", () => {
    const dir = makeTmp("pa-pw-dm-strong-");
    const app = makeApp(dir);
    try {
      const svc = new ContextService(app);
      const now = Date.now();

      assert.equal(
        svc.store.addObs([
          {
            id: "pw:dm_1",
            source: "im",
            kind: "p2p",
            conv: "pw_chat:native_dm_zs",
            conv_name: "张三",
            actor_id: "90001",
            actor_name: "张三",
            is_me: false,
            time: now,
            text: "好的",
            url: "",
            meta: { transport: "personal_web", native_message_id: "dm_1", native_chat_id: "native_dm_zs", native_root_id: "dm_1", chat_type: "p2p" },
          },
        ]),
        1,
      );
      assert.equal(
        svc.store.addObs([
          {
            id: "im:om_dm_1",
            source: "im",
            kind: "p2p",
            conv: "oc_dm_zs",
            conv_name: "私聊：张三",
            actor_id: "ou_zs",
            actor_name: "张三",
            is_me: false,
            time: now + 1000,
            text: "好的",
            url: "https://feishu.cn/dm/zs",
            meta: { message_id: "om_dm_1", chat_type: "p2p" },
          },
        ]),
        0,
        "短私聊在真实姓名一致时应强匹配合并",
      );
      const enriched = svc.store.obs("pw:dm_1")!;
      assert.equal(enriched.meta.open_message_id, "om_dm_1");
      assert.equal(enriched.meta.open_chat_id, "oc_dm_zs");
      assert.equal(svc.store.pwAlias("chat", "native_dm_zs"), "oc_dm_zs");

      assert.equal(
        svc.store.addObs([
          {
            id: "pw:dm_me_1",
            source: "im",
            kind: "mine",
            conv: "pw_chat:native_dm_a",
            conv_name: "张三",
            actor_id: "owner-1",
            actor_name: "我",
            is_me: true,
            time: now + 5000,
            text: "这个需求明天上午确认排期",
            url: "",
            meta: { transport: "personal_web", native_message_id: "dm_me_1", native_chat_id: "native_dm_a", chat_type: "p2p" },
          },
        ]),
        1,
      );
      assert.equal(
        svc.store.addObs([
          {
            id: "im:om_me_b",
            source: "im",
            kind: "mine",
            conv: "oc_dm_ls",
            conv_name: "私聊：李四",
            actor_id: "ou_owner",
            actor_name: "我",
            is_me: true,
            time: now + 6000,
            text: "这个需求明天上午确认排期",
            url: "",
            meta: { message_id: "om_me_b", chat_type: "p2p" },
          },
        ]),
        1,
        "不同私聊的本人同文本消息绝不能误合并",
      );

      svc.store.muteConv("oc_dm_ww", "私聊：王五", true);
      assert.equal(svc.personalWeb.isDeniedChat("native_dm_ww", "王五"), true);

      const bgAdded = svc.store.addBackgroundObs([
        {
          id: "pw:bg_1",
          source: "im",
          kind: "group",
          conv: "pw_chat:c9",
          conv_name: "发布群",
          actor_id: "111",
          actor_name: "111",
          is_me: false,
          time: now,
          text: "收到",
          url: "",
          meta: { transport: "personal_web", native_chat_id: "c9", chat_type: "group" },
        },
        {
          id: "pw:bg_2",
          source: "im",
          kind: "group",
          conv: "pw_chat:c9",
          conv_name: "发布群",
          actor_id: "222",
          actor_name: "222",
          is_me: false,
          time: now + 1000,
          text: "收到",
          url: "",
          meta: { transport: "personal_web", native_chat_id: "c9", chat_type: "group" },
        },
      ]);
      assert.equal(bgAdded, 2);
    } finally {
      app.store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("probes live gateway in doctor, defers concurrent fastCycle on same conv, and scrubs EventSupervisor env", async () => {
    const dir = makeTmp("pa-pw-conc-");
    const gwDir = path.join(dir, "gw");
    const sockPath = path.join(dir, "gw.sock");
    const gwCfgPath = path.join(dir, "gateway.yaml");
    fs.writeFileSync(
      gwCfgPath,
      YAML.stringify({
        data_dir: gwDir,
        listen: { socket: sockPath, socket_mode: "0600" },
        allow_reply: false,
      }),
    );

    const prevRead = process.env.TEST_GW_READ_TOKEN;
    const prevReply = process.env.TEST_GW_REPLY_TOKEN;
    const prevKey = process.env.FEISHU_GW_KEY;
    const prevCredDir = process.env.CREDENTIALS_DIRECTORY;

    const gwCfg = loadGatewayConfig(gwCfgPath);
    const gwStore = new GatewayStore(gwCfg.dataDir);
    const gwService = new FeishuGatewayService(gwCfg, gwStore);
    const tokens = gwStore.resolveTokens();
    const gwServer = await startGatewayServer(gwCfg, gwService, tokens);
    const app = makeApp(dir, {
      context: {
        personal_web: {
          enabled: true,
          gateway_socket: sockPath,
          read_token_env: "TEST_GW_READ_TOKEN",
          reply_token_env: "TEST_GW_REPLY_TOKEN",
          send_replies: false,
        },
      },
    });

    try {
      // 1) Missing read token -> doctor fails (fix mentions both tokens CLI and systemd secret path)
      delete process.env.TEST_GW_READ_TOKEN;
      const docMissing = await runDoctor(app);
      const pwMissing = docMissing.checks.find((c) => c.id === "personal_web");
      assert.equal(pwMissing?.status, "fail");
      assert.match(pwMissing?.detail ?? "", /缺少网关只读令牌/);
      assert.match(pwMissing?.fix ?? "", /\/etc\/feishu-gateway\/secrets\/read-token/);

      // 2) Wrong read token -> doctor fails with 401 auth error (fix mentions systemd secret path)
      process.env.TEST_GW_READ_TOKEN = "wrong-token-value-123456";
      const docAuthFail = await runDoctor(app);
      const pwAuthFail = docAuthFail.checks.find((c) => c.id === "personal_web");
      assert.equal(pwAuthFail?.status, "fail");
      assert.match(pwAuthFail?.detail ?? "", /鉴权失败/);
      assert.match(pwAuthFail?.fix ?? "", /\/etc\/feishu-gateway\/secrets\/read-token/);

      // 3) Valid read token, gateway has invalid encrypted cred -> doctor fails clearly
      process.env.FEISHU_GW_KEY = "key-original";
      gwService.loginStore.save({ owner_id: "1001", owner_name: "Owner", cookies: [{ name: "session", value: "s1", domain: "feishu.cn", path: "/" }] });
      process.env.FEISHU_GW_KEY = "key-wrong";
      process.env.TEST_GW_READ_TOKEN = tokens.readToken;
      const docInvalid = await runDoctor(app);
      const pwInvalid = docInvalid.checks.find((c) => c.id === "personal_web");
      assert.equal(pwInvalid?.status, "fail");
      assert.match(pwInvalid?.detail ?? "", /invalid|解密失败/);

      // 4) Valid key + valid read token -> doctor ok; boundary check ok when send_replies=false & no reply_token,
      //    warn when send_replies=true OR when send_replies=false yet reply_token is still present in env
      delete process.env.TEST_GW_REPLY_TOKEN;
      process.env.FEISHU_GW_KEY = "key-original";
      const docOk = await runDoctor(app);
      const pwOk = docOk.checks.find((c) => c.id === "personal_web");
      assert.equal(pwOk?.status, "ok");
      assert.match(pwOk?.detail ?? "", /Owner/);
      const boundOk = docOk.checks.find((c) => c.id === "personal_web_boundary");
      assert.equal(boundOk?.status, "ok");

      app.cfg.context.personal_web.send_replies = true;
      process.env.TEST_GW_REPLY_TOKEN = tokens.replyToken;
      const docSendWarn = await runDoctor(app);
      const boundWarn = docSendWarn.checks.find((c) => c.id === "personal_web_boundary");
      assert.equal(boundWarn?.status, "warn");
      assert.match(boundWarn?.detail ?? "", /\/proc\/<pid>\/environ.*reply_token/s);

      app.cfg.context.personal_web.send_replies = false;
      const docResidualWarn = await runDoctor(app);
      const boundResidual = docResidualWarn.checks.find((c) => c.id === "personal_web_boundary");
      assert.equal(boundResidual?.status, "warn");
      assert.match(boundResidual?.detail ?? "", /仍存在 reply_token/);
      delete process.env.TEST_GW_REPLY_TOKEN;

      // 5) Same conv concurrent fastCycle deferred with refunded attempt
      const svc = new ContextService(app);
      (svc as unknown as { activeConvs: Set<string> }).activeConvs.add("pw_chat:busy");
      app.ledger.enqueue({
        id: "context:fast:busy:2",
        kind: "context",
        ref: "fast",
        payload: { task: "fast", conv: "pw_chat:busy", conv_name: "忙群", trigger_obs_id: "pw:2" },
      });
      const claimed = app.ledger.claim("context", 60_000)!;
      const h = svc.handler();
      const before = Date.now();
      await h.run(claimed as never, { signal: new AbortController().signal, attempt: claimed.attempts });
      const deferred = app.ledger.get(claimed.id)!;
      assert.equal(deferred.terminal, false);
      assert.equal(deferred.attempts, 0, "延后执行不应消耗尝试次数");
      assert.ok(deferred.next_at >= before + 2500);
      (svc as unknown as { activeConvs: Set<string> }).activeConvs.delete("pw_chat:busy");

      // 6) EventSupervisor strips gateway tokens & CREDENTIALS_DIRECTORY
      const probeBin = path.join(dir, "fake-lark");
      const envDump = path.join(dir, "event-env.txt");
      fs.writeFileSync(
        probeBin,
        `#!/bin/sh\necho "READ=\${TEST_GW_READ_TOKEN:-EMPTY} KEY=\${FEISHU_GW_KEY:-EMPTY} CRED=\${CREDENTIALS_DIRECTORY:-EMPTY}" > ${JSON.stringify(envDump)}\n`,
        { mode: 0o755 },
      );
      process.env.CREDENTIALS_DIRECTORY = "/tmp/leak-cred-dir";
      app.cfg.bins.lark = probeBin;
      const sup = new EventSupervisor(app.cfg, () => undefined);
      sup.start([{ key: "im.message.receive_v1", as: "bot" }]);
      const deadline = Date.now() + 3000;
      while (!fs.existsSync(envDump) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      await sup.stop();
      assert.equal(fs.readFileSync(envDump, "utf8").trim(), "READ=EMPTY KEY=EMPTY CRED=EMPTY");

      // Verify FeishuGatewayClient rejects non-loopback HTTP URLs
      assert.throws(() => new FeishuGatewayClient({ baseUrl: "http://192.168.1.10:7879", readToken: tokens.readToken }), /回环地址/);

      // 7) sendVerifiedReply: pre-send ECONNREFUSED clears startedKey so toggling send_replies=false is NOT bypassed
      const deadSockApp = makeApp(dir, {
        context: {
          personal_web: {
            enabled: true,
            gateway_socket: path.join(dir, "nonexistent.sock"),
            read_token_env: "TEST_GW_READ_TOKEN",
            reply_token_env: "TEST_GW_REPLY_TOKEN",
            send_replies: true,
          },
        },
      });
      try {
        process.env.TEST_GW_REPLY_TOKEN = tokens.replyToken;
        const deadSvc = new ContextService(deadSockApp);
        await assert.rejects(
          deadSvc.personalWeb.sendVerifiedReply({ chat_id: "chat-1", message_id: "m1", text: "测试", cid: "cid-presend-001" }),
        );
        // Now toggle send_replies off: must fail permanently rather than bypassing via stale startedKey
        deadSockApp.cfg.context.personal_web.send_replies = false;
        await assert.rejects(
          deadSvc.personalWeb.sendVerifiedReply({ chat_id: "chat-1", message_id: "m1", text: "测试", cid: "cid-presend-001" }),
          /未开启个人 Web 回复/,
        );

        // 8) hydrateContext blocks denied chat before hitting gateway and rejects owner mismatch
        deadSvc.app.store.set("ctx.personal_web.bound_owner_id", "owner-expected");
        const deniedRes = await deadSvc.personalWeb.hydrateContext(
          { id: "m1", conversationId: "chat-denied", rootId: "", parentId: "", threadId: "", position: 5, createdAtMs: Date.now() },
          "pw_chat:chat-denied",
          "敏感群",
        );
        assert.equal(deniedRes, 0);
        // Inject a fake gatewayClient returning a different owner_id -> hydrateContext must reject & ingest 0 messages
        (deadSvc.personalWeb as unknown as { hooks: { gatewayClient?: unknown } }).hooks.gatewayClient = {
          readContext: async () => ({
            owner_id: "owner-other",
            owner_name: "Other",
            chat_name: "正常群",
            messages: [makeGatewayMsg({ id: "m-foreign-bg", conversationId: "chat-1", ownerId: "owner-other", text: "不该入库" })],
          }),
        };
        const mismatchRes = await deadSvc.personalWeb.hydrateContext(
          { id: "m2", conversationId: "chat-1", rootId: "", parentId: "", threadId: "", position: 5, createdAtMs: Date.now() },
          "pw_chat:chat-1",
          "正常群",
        );
        assert.equal(mismatchRes, 0);
        assert.equal(deadSvc.store.obs("pw:m-foreign-bg"), undefined, "跨账号网关返回的背景消息绝不得写入 ctx_obs");
      } finally {
        deadSockApp.store.db.close();
      }
    } finally {
      await gwService.stop();
      await gwServer.stop();
      gwStore.close();
      app.store.db.close();
      if (prevRead === undefined) delete process.env.TEST_GW_READ_TOKEN;
      else process.env.TEST_GW_READ_TOKEN = prevRead;
      if (prevReply === undefined) delete process.env.TEST_GW_REPLY_TOKEN;
      else process.env.TEST_GW_REPLY_TOKEN = prevReply;
      if (prevKey === undefined) delete process.env.FEISHU_GW_KEY;
      else process.env.FEISHU_GW_KEY = prevKey;
      if (prevCredDir === undefined) delete process.env.CREDENTIALS_DIRECTORY;
      else process.env.CREDENTIALS_DIRECTORY = prevCredDir;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deletes merged im:* observations on gateway recall across strong/weak/background dedup, persists DM chat_name across owner turns, supports web-unbind, and labels followup drafts as quoted replies", async () => {
    const dir = makeTmp("pa-pw-regressions-");
    const app = makeApp(dir, {
      context: {
        groups_deny: ["高管私聊屏蔽"],
        personal_web: { enabled: true, gateway_socket: path.join(dir, "gw.sock"), send_replies: true, fast_lane: false, debounce_ms: 0 },
      },
    });
    try {
      const svc = new ContextService(app);
      const bridge = svc.personalWeb;
      const t0 = Date.now();

      // 1) 跨通道撤回联动删除：覆盖强匹配、弱匹配、背景去重、以及旧库仅存 meta.native_message_id 四种路径
      // 1a) 强匹配：im:* 先入库，pw:* 合并后收到 delete 墓碑
      svc.store.addObs([
        {
          id: "im:om_strong_1",
          source: "im",
          kind: "group",
          conv: "oc_grp_recall",
          conv_name: "撤回联测群",
          actor_id: "ou_peer",
          actor_name: "张三",
          is_me: false,
          time: t0,
          text: "这条强匹配消息待会儿撤回",
          url: "",
          meta: { message_id: "om_strong_1", chat_type: "group" },
        },
      ]);
      svc.store.addObs([
        {
          id: "pw:7001",
          source: "im",
          kind: "group",
          conv: "pw_chat:c_recall",
          conv_name: "撤回联测群",
          actor_id: "90001",
          actor_name: "90001",
          is_me: false,
          time: t0 + 1000,
          text: "这条强匹配消息待会儿撤回",
          url: "",
          meta: { transport: "personal_web", native_message_id: "7001", native_chat_id: "c_recall", chat_type: "group" },
        },
      ]);
      assert.ok(svc.store.obs("im:om_strong_1"));
      assert.equal(svc.store.obs("pw:7001"), undefined, "pw:7001 应强匹配合并到 im:om_strong_1");
      assert.equal(svc.store.pwAlias("chat_name", "c_recall"), "撤回联测群");
      await bridge.handleGatewayEvent({ seq: 1, kind: "delete", message_id: "7001", chat_id: "c_recall", created_at: t0 + 2000 });
      assert.equal(svc.store.obs("im:om_strong_1"), undefined, "强匹配合并的 im:* 观测在撤回后必须一并删除");

      // 1b) 弱匹配：会话名未知（占位名）且长文本 >= 8 字，pw:* 被弱匹配丢弃但仍记住 msg 映射
      svc.store.addObs([
        {
          id: "im:om_weak_1",
          source: "im",
          kind: "p2p",
          conv: "oc_dm_weak",
          conv_name: "私聊：李四",
          actor_id: "ou_ls",
          actor_name: "李四",
          is_me: false,
          time: t0,
          text: "这是一条足够长的弱匹配私聊撤回测试消息",
          url: "",
          meta: { message_id: "om_weak_1", chat_type: "p2p" },
        },
      ]);
      svc.store.addObs([
        {
          id: "pw:7002",
          source: "im",
          kind: "p2p",
          conv: "pw_chat:c_dm_weak",
          conv_name: "私聊：90002",
          actor_id: "90002",
          actor_name: "90002",
          is_me: false,
          time: t0 + 1000,
          text: "这是一条足够长的弱匹配私聊撤回测试消息",
          url: "",
          meta: { transport: "personal_web", native_message_id: "7002", native_chat_id: "c_dm_weak", chat_type: "p2p" },
        },
      ]);
      assert.ok(svc.store.obs("im:om_weak_1"));
      assert.equal(svc.store.obs("pw:7002"), undefined);
      assert.equal(svc.store.pwAlias("chat", "c_dm_weak"), "", "弱匹配仍不得回填 chat 别名");
      await bridge.handleGatewayEvent({ seq: 2, kind: "delete", message_id: "7002", chat_id: "c_dm_weak", created_at: t0 + 2000 });
      assert.equal(svc.store.obs("im:om_weak_1"), undefined, "弱匹配吸收的 im:* 观测在撤回后必须一并删除");

      // 1c) addBackgroundObs 去重吸收：pw:* 背景消息命中 im:*，撤回后同样删除 im:*
      svc.store.addObs([
        {
          id: "im:om_bg_1",
          source: "im",
          kind: "group",
          conv: "oc_grp_bg",
          conv_name: "背景去重群",
          actor_id: "ou_bg",
          actor_name: "王五",
          is_me: false,
          time: t0,
          text: "背景补读去重后也要能联动撤回",
          url: "",
          meta: { message_id: "om_bg_1", chat_type: "group" },
        },
      ]);
      const bgInserted = svc.store.addBackgroundObs([
        {
          id: "pw:7003",
          source: "im",
          kind: "group",
          conv: "pw_chat:c_bg",
          conv_name: "背景去重群",
          actor_id: "90003",
          actor_name: "90003",
          is_me: false,
          time: t0 + 500,
          text: "背景补读去重后也要能联动撤回",
          url: "",
          meta: { transport: "personal_web", native_message_id: "7003", native_chat_id: "c_bg", chat_type: "group" },
        },
      ]);
      assert.equal(bgInserted, 0);
      await bridge.handleGatewayEvent({ seq: 3, kind: "delete", message_id: "7003", chat_id: "c_bg", created_at: t0 + 2000 });
      assert.equal(svc.store.obs("im:om_bg_1"), undefined, "背景去重吸收的 im:* 观测在撤回后必须一并删除");

      // 1d) 升级前旧数据（无 ctx_pw_alias('msg')，仅 meta.native_message_id）也能联动删除
      svc.store.addObs([
        {
          id: "im:om_legacy_meta",
          source: "im",
          kind: "group",
          conv: "oc_legacy",
          conv_name: "历史群",
          actor_id: "ou_x",
          actor_name: "赵六",
          is_me: false,
          time: t0,
          text: "旧库强匹配留下的记录",
          url: "",
          meta: { native_message_id: "7004", chat_type: "group" },
        },
      ]);
      await bridge.handleGatewayEvent({ seq: 4, kind: "delete", message_id: "7004", chat_id: "c_legacy", created_at: t0 + 2000 });
      assert.equal(svc.store.obs("im:om_legacy_meta"), undefined, "仅含 meta.native_message_id 的历史 im:* 观测也必须删除");

      // 2) 方案 A 私聊名持久化与 sendVerifiedReply 回溯（覆盖本人最后发言变成“私聊：本人”的场景）
      svc.store.setPwAlias("actor", "actor-blocked-dm", "高管私聊屏蔽");
      bridge.handleGatewayMessage(
        makeGatewayMsg({
          id: "dm-blocked-peer",
          conversationId: "dm-chat-blocked",
          conversationKind: "dm",
          chatName: "",
          chatNameResolved: true,
          actorId: "actor-blocked-dm",
          text: "对方私聊",
        }),
      );
      assert.equal(svc.store.obs("pw:dm-blocked-peer"), undefined, "按名称屏蔽的私聊对端消息应被拦截");
      assert.equal(svc.store.pwAlias("chat_name", "dm-chat-blocked"), "高管私聊屏蔽", "应持久化私聊对端会话名");
      // 本人随后在该被屏蔽私聊发消息（chatName 为空且 actorId 是本人）-> 必须继续被拦截
      bridge.handleGatewayMessage(
        makeGatewayMsg({
          id: "dm-blocked-owner",
          conversationId: "dm-chat-blocked",
          conversationKind: "dm",
          chatName: "",
          chatNameResolved: true,
          actorId: "owner-1",
          text: "本人回复被屏蔽私聊",
        }),
      );
      assert.equal(svc.store.obs("pw:dm-blocked-owner"), undefined, "本人在已屏蔽私聊的发言也必须被拦截");

      // 模拟旧库中私聊最后一条观测是“私聊：本人”（无 chat_name 别名），静音对端后 sendVerifiedReply 仍必须拦截
      svc.store.addObs([
        {
          id: "pw:dm-hist-1",
          source: "im",
          kind: "p2p",
          conv: "pw_chat:dm-chat-muted",
          conv_name: "私聊：钱七",
          actor_id: "actor-qq",
          actor_name: "钱七",
          is_me: false,
          time: t0,
          text: "帮我看下",
          url: "",
          meta: { transport: "personal_web", native_chat_id: "dm-chat-muted", native_message_id: "dm-hist-1", chat_type: "p2p" },
        },
        {
          id: "pw:dm-hist-2",
          source: "im",
          kind: "mine",
          conv: "pw_chat:dm-chat-muted",
          conv_name: "私聊：本人",
          actor_id: "owner-1",
          actor_name: "Owner",
          is_me: true,
          time: t0 + 1000,
          text: "好的",
          url: "",
          meta: { transport: "personal_web", native_chat_id: "dm-chat-muted", native_message_id: "dm-hist-2", chat_type: "p2p" },
        },
      ]);
      svc.store.muteConv("oc_dm_qq", "私聊：钱七", true);
      await assert.rejects(
        bridge.sendVerifiedReply({ chat_id: "dm-chat-muted", message_id: "dm-hist-1", text: "再补一句", cid: "cid-dm-muted-01" }),
        /已被排除或静音/,
        "即使最新观测是私聊：本人，sendVerifiedReply 也必须回溯历史真实私聊名并拦截",
      );

      // 2b) 先有占位名私聊记录（私聊：90077，无 chat_name 别名），后经群聊学到 actor 别名“孙九”并静音：
      //     sendVerifiedReply 与 hydrateContext 均必须回查历史私聊观测的 actor 别名并拦截
      svc.store.addObs([
        {
          id: "pw:dm-late-1",
          source: "im",
          kind: "p2p",
          conv: "pw_chat:dm-late-learn",
          conv_name: "私聊：90077",
          actor_id: "90077",
          actor_name: "90077",
          is_me: false,
          time: t0,
          text: "先发一条未学名的私聊",
          url: "",
          meta: { transport: "personal_web", native_chat_id: "dm-late-learn", native_message_id: "dm-late-1", chat_type: "p2p" },
        },
      ]);
      svc.store.setPwAlias("actor", "90077", "孙九");
      svc.store.muteConv("oc_dm_sj", "私聊：孙九", true);
      await assert.rejects(
        bridge.sendVerifiedReply({ chat_id: "dm-late-learn", message_id: "dm-late-1", text: "不应发出", cid: "cid-dm-late-01" }),
        /已被排除或静音/,
        "历史私聊仅存占位名时也必须回查对端 actor 别名并拦截回复",
      );
      // hydrateContext 补读背景里即使本人消息在前、静音对端消息在后，也必须整批拦截不入库
      (bridge as unknown as { hooks: { gatewayClient?: unknown } }).hooks.gatewayClient = {
        readContext: async () => ({
          owner_id: "owner-1",
          owner_name: "Owner",
          chat_name: "",
          messages: [
            makeGatewayMsg({ id: "bg-owner-1", conversationId: "dm-late-bg", conversationKind: "dm", chatName: "", actorId: "owner-1", text: "本人背景消息" }),
            makeGatewayMsg({ id: "bg-peer-1", conversationId: "dm-late-bg", conversationKind: "dm", chatName: "", actorId: "90077", text: "静音对端背景消息" }),
          ],
        }),
      };
      const bgLateCount = await bridge.hydrateContext(
        { id: "dm-late-bg-trigger", conversationId: "dm-late-bg", rootId: "", parentId: "", threadId: "", position: 5, createdAtMs: t0 },
        "pw_chat:dm-late-bg",
        "私聊：90077",
      );
      assert.equal(bgLateCount, 0, "hydrateContext 发现背景中有已静音对端时应整批拦截");
      assert.equal(svc.store.obs("pw:bg-owner-1"), undefined);
      assert.equal(svc.store.obs("pw:bg-peer-1"), undefined);
      (bridge as unknown as { hooks: { gatewayClient?: unknown } }).hooks.gatewayClient = undefined;

      // fail-closed 保留：网关明确查名失败（chatNameResolved=false）时，不得轻信旧缓存 chat_name 绕过排除核对
      svc.store.setPwAlias("chat_name", "grp-renamed", "普通群");
      bridge.handleGatewayMessage(
        makeGatewayMsg({
          id: "grp-failclosed-1",
          conversationId: "grp-renamed",
          conversationKind: "group",
          chatName: "",
          chatNameResolved: false,
          actorId: "u-peer",
          text: "@Owner 紧急看下",
        }),
      );
      assert.equal(svc.store.obs("pw:grp-failclosed-1"), undefined, "chatNameResolved=false 且存在按名称排除规则时必须丢弃");

      // 3) pa context web-unbind 解绑工作区账号并重置游标/epoch/状态与派生别名，保留历史观测
      app.store.set("ctx.personal_web.bound_owner_id", "10001");
      app.store.set("ctx.pw_gateway.cursor", "42");
      app.store.set("ctx.pw_gateway.db_epoch", "epoch-old");
      app.store.set("ctx.personal_web.state", JSON.stringify({ state: "listening", owner_id: "10001" }));
      app.store.set("ctx.personal_web.spoken_groups", JSON.stringify(["c1"]));
      assert.throws(() => verifyGatewayOwnerForWorkspace(app, "20002"), /web-unbind/);
      const unbindRes = unbindPersonalWebAccount(app);
      assert.equal(unbindRes.previousOwnerId, "10001");
      assert.equal(app.store.get("ctx.personal_web.bound_owner_id"), undefined);
      assert.equal(app.store.get("ctx.pw_gateway.cursor"), undefined);
      assert.equal(app.store.get("ctx.pw_gateway.db_epoch"), undefined);
      assert.equal(app.store.get("ctx.personal_web.state"), undefined);
      assert.equal(app.store.get("ctx.personal_web.spoken_groups"), undefined);
      assert.equal(svc.store.pwAlias("chat_name", "dm-chat-blocked"), "", "解绑应清空派生别名缓存");
      assert.ok(svc.store.obs("pw:dm-hist-1"), "解绑不删除历史观测");
      assert.doesNotThrow(() => verifyGatewayOwnerForWorkspace(app, "20002"));

      // 4) 个人 Web followup 草稿 target_label 明确提示为引用原消息回复
      const proj = svc.store.upsertProject({ name: "跟进标签测试" });
      svc.store.addObs([
        {
          id: "pw:8801",
          source: "im",
          kind: "group",
          conv: "pw_chat:c_followup",
          conv_name: "项目跟进群",
          actor_id: "u_other",
          actor_name: "周八",
          is_me: false,
          time: t0,
          text: "我明天把接口文档发出来",
          url: "",
          meta: { transport: "personal_web", native_chat_id: "c_followup", native_message_id: "8801", native_root_id: "8801", chat_type: "group" },
        },
      ]);
      const { item } = svc.store.upsertItem({
        title: "等周八发接口文档",
        kind: "waiting_on",
        project_id: proj.id,
        source: "im",
      });
      svc.store.addEvidence("item", item.id, "pw:8801", "我明天把接口文档发出来", t0);
      const followupTarget = svc.drafter.target(item, "followup");
      assert.equal(followupTarget.target.transport, "personal_web");
      assert.match(followupTarget.label, /跟进回复 项目跟进群（引用原消息 · 个人 Web）/);
    } finally {
      app.store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces smart group focus in PersonalWebBridge (watch window, open-item alias, cold rejection, @me override)", () => {
    const dir = makeTmp("pa-pw-smart-");
    const app = makeApp(dir);
    try {
      app.cfg.context.groups = "smart";
      app.cfg.context.focus = { spoken_watch_hours: 24, digest_interval_min: 180 };
      const svc = new ContextService(app);
      const bridge = svc.personalWeb;
      const now = Date.now();

      // 1) 未关注且未 @我 的陌生群消息被忽略
      bridge.handleGatewayMessage(
        makeGatewayMsg({ id: "s-unseen", conversationId: "smart-chat-1", chatName: "随机群", mentions: [], createdAtMs: now }),
      );
      assert.equal(svc.store.obs("pw:s-unseen"), undefined);

      // 2) 我在群里发言后，进入 24h 观察期 → 后续同事不带 @ 的回复被接收
      bridge.handleGatewayMessage(
        makeGatewayMsg({
          id: "s-me",
          conversationId: "smart-chat-1",
          chatName: "随机群",
          actorId: "owner-1",
          text: "我跟进下这个排查",
          mentions: [],
          createdAtMs: now,
        }),
      );
      assert.ok(svc.store.obs("pw:s-me"));
      bridge.handleGatewayMessage(
        makeGatewayMsg({
          id: "s-reply",
          conversationId: "smart-chat-1",
          chatName: "随机群",
          actorId: "20002",
          text: "好的谢谢，日志已贴",
          mentions: [],
          createdAtMs: now + 1000,
        }),
      );
      assert.ok(svc.store.obs("pw:s-reply"), "发言观察期内同事回复应入库");

      // 3) 跨通道别名映射到挂有未关事项的 oc_ 群 → 即使近期未发言也自动放行
      const proj = svc.store.upsertProject({ name: "线上排查" });
      svc.store.addObs([
        {
          id: "im:alias-seed",
          source: "im",
          kind: "group",
          conv: "oc_linked_focus",
          conv_name: "核心故障群",
          actor_id: "ou_x",
          actor_name: "同事",
          is_me: false,
          time: now - 5 * 86_400_000,
          text: "线上报警",
          url: "",
          meta: { chat_type: "group", sender_type: "user" },
        },
      ]);
      svc.store.markProcessed(["im:alias-seed"]);
      const { item } = svc.store.upsertItem({ title: "修复线上报警", kind: "risk", project_id: proj.id, status: "open" });
      svc.store.addEvidence("item", item.id, "im:alias-seed", "线上报警", now - 5 * 86_400_000);
      svc.store.setPwAlias("chat", "smart-chat-linked", "oc_linked_focus");

      bridge.handleGatewayMessage(
        makeGatewayMsg({
          id: "s-linked",
          conversationId: "smart-chat-linked",
          chatName: "核心故障群",
          mentions: [],
          text: "已回滚待验证",
          createdAtMs: now,
        }),
      );
      assert.ok(svc.store.obs("pw:s-linked"), "跨通道关联未关事项的群应自动关注");

      // 4) 冷群非 @我 消息被拒，但 @我 消息始终放行
      svc.store.setConvPref("pw_chat:smart-chat-cold", "冷群", "cold");
      bridge.handleGatewayMessage(
        makeGatewayMsg({ id: "s-cold-noise", conversationId: "smart-chat-cold", chatName: "冷群", mentions: [], createdAtMs: now }),
      );
      assert.equal(svc.store.obs("pw:s-cold-noise"), undefined);
      bridge.handleGatewayMessage(
        makeGatewayMsg({
          id: "s-cold-at",
          conversationId: "smart-chat-cold",
          chatName: "冷群",
          mentions: [{ id: "owner-1", name: "我", start: 0, end: 2 }],
          text: "@我 看下这个",
          createdAtMs: now + 1000,
        }),
      );
      assert.ok(svc.store.obs("pw:s-cold-at"), "冷群 @我 仍必须放行");

      // 5) groups_allow 里的群若被手动降级为 cold，不再被 inAllow 短路放行
      app.cfg.context.groups_allow = ["白名单但手动降级群"];
      svc.store.setConvPref("pw_chat:smart-allow-cold", "白名单但手动降级群", "cold");
      bridge.handleGatewayMessage(
        makeGatewayMsg({ id: "s-allow-cold", conversationId: "smart-allow-cold", chatName: "白名单但手动降级群", mentions: [], createdAtMs: now }),
      );
      assert.equal(svc.store.obs("pw:s-allow-cold"), undefined, "手动覆盖 cold 必须优先于 groups_allow");
      app.cfg.context.groups_allow = [];

      // 6) 真人私聊被手动降级为 cold / digest 时，普通私聊不触发 fast_lane，但真正 @我 仍触发
      const dmTriggers: string[] = [];
      const dmBridge = new ContextService(app);
      const dmHooks = (dmBridge.personalWeb as unknown as { hooks: { onFastTrigger: (t: { trigger_obs_id: string }) => void } }).hooks;
      dmHooks.onFastTrigger = (t) => dmTriggers.push(t.trigger_obs_id);
      dmBridge.store.setConvPref("pw_chat:dm-low-1", "私聊：小赵", "digest");
      dmBridge.personalWeb.handleGatewayMessage(
        makeGatewayMsg({
          id: "dm-low-plain",
          conversationId: "dm-low-1",
          conversationKind: "dm",
          chatName: "小赵",
          actorId: "actor-zhao",
          text: "随便聊聊",
          mentions: [],
          createdAtMs: now,
        }),
      );
      assert.ok(dmBridge.store.obs("pw:dm-low-plain"), "私聊观测仍入库");
      assert.deepEqual(dmTriggers, [], "手动设为 digest 的私聊不触发 fast_lane");
      dmBridge.personalWeb.handleGatewayMessage(
        makeGatewayMsg({
          id: "dm-low-at",
          conversationId: "dm-low-1",
          conversationKind: "dm",
          chatName: "小赵",
          actorId: "actor-zhao",
          text: "@我 急事",
          mentions: [{ id: "owner-1", name: "我", start: 0, end: 2 }],
          createdAtMs: now + 1000,
        }),
      );
      assert.deepEqual(dmTriggers, ["pw:dm-low-at"], "真正 @我 仍触发 fast_lane");

      // 7) 超 7 天已离开 spoken_groups 的 oc_ 群（仅存 ctx_obs）被配进 groups_deny 时，个人 Web 按群名仍 fail-closed 拦截
      svc.store.addObs([
        {
          id: "im:old_denied_1",
          source: "im",
          kind: "group",
          conv: "oc_old_denied",
          conv_name: "高管绝密群",
          actor_id: "ou_x",
          actor_name: "同事",
          is_me: false,
          time: now - 10 * 86_400_000,
          text: "历史消息",
          url: "",
          meta: { chat_type: "group", sender_type: "user" },
        },
      ]);
      svc.store.markProcessed(["im:old_denied_1"]);
      app.cfg.context.groups_deny = ["oc_old_denied"];
      bridge.handleGatewayMessage(
        makeGatewayMsg({ id: "s-old-denied", conversationId: "native-old-denied", chatName: "高管绝密群", mentions: [{ id: "owner-1", name: "我", start: 0, end: 2 }], createdAtMs: now }),
      );
      assert.equal(svc.store.obs("pw:s-old-denied"), undefined, "超 7 天离开 spoken_groups 的 oc_ deny 规则仍必须拦截");
    } finally {
      app.store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
