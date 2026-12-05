import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import YAML from "yaml";
import { createApp } from "../src/modules.ts";
import { loadConfig } from "../src/config.ts";
import { ContextService } from "../src/context/index.ts";
import { getPersonalWebBridge } from "../src/delivery/index.ts";
import {
  legacyPersonalWebArtifacts,
  unbindPersonalWebAccount,
  verifyGatewayOwnerForWorkspace,
} from "../src/delivery/personal-web.ts";
import { runDoctor } from "../src/doctor.ts";
import { EventSupervisor } from "../../../packages/feishu/src/official/index.ts";
import { FeishuGatewayClient } from "../../../packages/feishu/src/gateway-client/index.ts";
import { loadGatewayConfig } from "../../../packages/feishu-gateway/src/config.ts";
import { GATEWAY_USER_SENDER_TYPE, type GatewayMessagePayload } from "../../../packages/feishu-gateway/src/protocol.ts";
import { startGatewayServer } from "../../../packages/feishu-gateway/src/server.ts";
import { FeishuGatewayService } from "../../../packages/feishu-gateway/src/service.ts";
import { GatewayStore } from "../../../packages/feishu-gateway/src/store.ts";
import { scrubPersonalWebEnv } from "../src/harness.ts";

function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeApp(dir: string, overrides: Record<string, unknown> = {}) {
  const cfgPath = path.join(dir, "config.yaml");
  const defaultSock = path.join(dir, "gw.sock");
  const ovDelivery = (overrides.delivery as Record<string, unknown> | undefined) ?? {};
  const ovGateway = (ovDelivery.gateway as Record<string, unknown> | undefined) ?? {};
  fs.writeFileSync(
    cfgPath,
    YAML.stringify({
      config_version: 2,
      data_dir: dir,
      owner: { open_id: "ou_owner" },
      cards: { enabled: false },
      harnesses: {
        brain: { type: "acpx", agent: "claude" },
      },
      roles: {
        brain: "brain",
        reviewer: "brain",
      },
      context: {
        enabled: true,
        understand: true,
        groups: "spoken",
        groups_deny: ["敏感群", "chat-denied"],
        ...(overrides.context as Record<string, unknown> | undefined),
      },
      delivery: {
        enabled: true,
        ...ovDelivery,
        gateway: {
          enabled: true,
          gateway_socket: defaultSock,
          read_token_env: "TEST_GW_READ_TOKEN",
          reply_token_env: "TEST_GW_REPLY_TOKEN",
          send_replies: true,
          agent_trigger: true,
          ...ovGateway,
        },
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
    chatNameResolved: true,
    actorId: "actor-2",
    senderType: GATEWAY_USER_SENDER_TYPE,
    text: "@我 /pa 请帮我确认下发布时间",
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

describe("feishu-web gateway client bridge, security guards, doctor, and env scrub", () => {
  it("scrubPersonalWebEnv strips gateway keys, tokens, and custom configured token envs", () => {
    const dir = makeTmp("pa-pw-scrub-");
    const app = makeApp(dir, {
      delivery: {
        gateway: {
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

  it("enforces groups_deny, mutedConvs, chatNameResolved fail-closed, DM alias blocking across owner turns, and never writes to ctx_obs", async () => {
    const dir = makeTmp("pa-pw-bridge-");
    const app = makeApp(dir, {
      context: {
        groups_deny: ["敏感群", "chat-denied", "高管私聊屏蔽"],
      },
      delivery: {
        gateway: {
          enabled: true,
          gateway_socket: path.join(dir, "gw.sock"),
          read_token_env: "TEST_GW_READ_TOKEN",
          reply_token_env: "TEST_GW_REPLY_TOKEN",
          send_replies: true,
          agent_trigger: true,
        },
      },
    });
    try {
      const svc = new ContextService(app);
      const triggers: string[] = [];
      const bridge = getPersonalWebBridge(app)!;
      (bridge as unknown as { hooks: { onAgentTrigger?: (t: { message_id: string }) => void } }).hooks.onAgentTrigger = (t) =>
        triggers.push(t.message_id);

      // 1) Denied chat ID dropped
      bridge.handleGatewayMessage(makeGatewayMsg({ id: "m-denied", conversationId: "chat-denied" }));
      assert.equal(triggers.length, 0);

      // 2) Muted conv dropped
      svc.store.muteConv("pw_chat:chat-muted", "静音群", true);
      bridge.handleGatewayMessage(makeGatewayMsg({ id: "m-muted", conversationId: "chat-muted", chatName: "静音群" }));
      assert.equal(triggers.length, 0);

      // 3) Unresolved missing chatName (chatNameResolved=false) fails closed even if cached chat_name existed earlier
      svc.store.setPwAlias("chat_name", "grp-renamed", "普通群");
      bridge.handleGatewayMessage(
        makeGatewayMsg({ id: "m-noname-unresolved", conversationId: "grp-renamed", chatName: "", chatNameResolved: false }),
      );
      assert.equal(triggers.length, 0, "unresolved missing chat name must not bypass name-based deny rules");

      // 4) Resolved empty-name DM (chatName="", chatNameResolved=true) is allowed when not denied
      bridge.handleGatewayMessage(
        makeGatewayMsg({
          id: "m-dm-noname",
          conversationId: "dm-1",
          conversationKind: "dm",
          actorId: "owner-1",
          chatName: "",
          chatNameResolved: true,
          text: "@我 私聊查待办",
        }),
      );
      assert.deepEqual(triggers, ["m-dm-noname"], "resolved empty-name DM must be accepted even when name-based groups_deny exists");

      // 5) DM with empty chatName whose peer matches denied/muted actor alias is blocked and persists chat_name across owner turns
      svc.store.setPwAlias("actor", "actor-blocked-dm", "高管私聊屏蔽");
      bridge.handleGatewayMessage(
        makeGatewayMsg({
          id: "dm-blocked-peer",
          conversationId: "dm-chat-blocked",
          conversationKind: "dm",
          chatName: "",
          chatNameResolved: true,
          actorId: "actor-blocked-dm",
          text: "@我 /pa 对方私聊",
        }),
      );
      assert.deepEqual(triggers, ["m-dm-noname"], "按名称屏蔽的私聊对端消息应被拦截");
      assert.equal(svc.store.pwAlias("chat_name", "dm-chat-blocked"), "高管私聊屏蔽", "应持久化私聊对端会话名");

      // Owner subsequently sends @self in that same denied DM -> still blocked via persisted chat_name
      bridge.handleGatewayMessage(
        makeGatewayMsg({
          id: "dm-blocked-owner",
          conversationId: "dm-chat-blocked",
          conversationKind: "dm",
          chatName: "",
          chatNameResolved: true,
          actorId: "owner-1",
          text: "@我 本人在已屏蔽私聊发指令",
        }),
      );
      assert.deepEqual(triggers, ["m-dm-noname"], "本人在已屏蔽私聊的发言也必须被拦截");

      // 6) Muted DM identified via actor alias is blocked across owner turns
      svc.store.setPwAlias("actor", "actor-muted-dm", "王五");
      svc.store.muteConv("oc_dm_ww", "私聊：王五", true);
      bridge.handleGatewayMessage(
        makeGatewayMsg({
          id: "m-dm-muted-alias",
          conversationId: "dm-muted",
          conversationKind: "dm",
          actorId: "actor-muted-dm",
          chatName: "",
          chatNameResolved: true,
          text: "在吗",
          mentions: [],
        }),
      );
      bridge.handleGatewayMessage(
        makeGatewayMsg({
          id: "m-dm-muted-owner",
          conversationId: "dm-muted",
          conversationKind: "dm",
          actorId: "owner-1",
          chatName: "",
          chatNameResolved: true,
          text: "@我 私聊消息",
        }),
      );
      assert.deepEqual(triggers, ["m-dm-noname"], "muted DM identified via actor alias must still be blocked");

      // 7) Historic oc_ group name recorded only in ctx_obs (>7d ago) still enforces groups_deny by name
      const now = Date.now();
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
        makeGatewayMsg({
          id: "s-old-denied",
          conversationId: "native-old-denied",
          actorId: "owner-1",
          chatName: "高管绝密群",
          text: "@我 触发测试",
        }),
      );
      assert.deepEqual(triggers, ["m-dm-noname"], "oc_ 群历史名称命中 groups_deny 时必须拦截");

      // 8) Gateway delete event is a no-op and never writes or deletes ctx_obs
      await bridge.handleGatewayEvent({ seq: 99, kind: "delete", message_id: "m-dm-noname", chat_id: "dm-1", created_at: now });
      const pwObsCount = (svc.store.db.prepare("SELECT COUNT(*) AS n FROM ctx_obs WHERE id LIKE 'pw:%'").get() as { n: number }).n;
      assert.equal(pwObsCount, 0, "PersonalWebBridge 不得向 ctx_obs 写入任何 pw:* 观测");

      // 9) M3 回归：被排除群不得刷新 last_message_at；允许群短时间内重复消息不重复写 SQLite（防锁争用与缓存失效）
      app.cfg.context.groups_deny = ["敏感群", "chat-denied", "高管私聊屏蔽"];
      const tThrottle = now + 60_000;
      let fakeNow = tThrottle;
      (bridge as unknown as { hooks: { now?: () => number } }).hooks.now = () => fakeNow;
      bridge.handleGatewayMessage(
        makeGatewayMsg({ id: "m-allow-1", conversationId: "chat-throttle", chatName: "节流测试群", text: "普通消息1", mentions: [], createdAtMs: fakeNow }),
      );
      const firstLastMsg = bridge.status().last_message_at;
      assert.equal(firstLastMsg, tThrottle);
      const changesAfterFirst = (svc.store.db.prepare("SELECT total_changes() AS c").get() as { c: number }).c;
      fakeNow = tThrottle + 1_000;
      bridge.handleGatewayMessage(
        makeGatewayMsg({ id: "m-allow-2", conversationId: "chat-throttle", chatName: "节流测试群", text: "普通消息2", mentions: [], createdAtMs: fakeNow }),
      );
      const changesAfterSecond = (svc.store.db.prepare("SELECT total_changes() AS c").get() as { c: number }).c;
      assert.equal(changesAfterSecond, changesAfterFirst, "30 秒冷却内同名会话重复消息不得写 SQLite");
      // 被排除群即使超过 30 秒也不得刷新 last_message_at 或写 SQLite
      fakeNow = tThrottle + 60_000;
      bridge.handleGatewayMessage(
        makeGatewayMsg({ id: "m-denied-later", conversationId: "chat-denied", chatName: "敏感群", text: "被排除消息", mentions: [], createdAtMs: fakeNow }),
      );
      assert.equal(bridge.status().last_message_at, tThrottle, "被排除群消息不得刷新 last_message_at");
      // 超过 30 秒后的允许群消息才会再次落盘 last_message_at
      fakeNow = tThrottle + 61_000;
      bridge.handleGatewayMessage(
        makeGatewayMsg({ id: "m-allow-3", conversationId: "chat-throttle", chatName: "节流测试群", text: "普通消息3", mentions: [], createdAtMs: fakeNow }),
      );
      assert.equal(bridge.status().last_message_at, tThrottle + 61_000, "超过 30 秒后的允许群消息应正常刷新 last_message_at");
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
    const bridge = getPersonalWebBridge(app)!;
    try {
      const hooks = (bridge as unknown as { hooks: { gatewayClient?: unknown } }).hooks;
      let captured: Record<string, unknown> | undefined;
      let streams = 0;
      hooks.gatewayClient = {
        sendReply: async (req: Record<string, unknown>) => {
          captured = req;
          return { replyId: "r1", rootId: "m1", parentId: "m1", threadId: "", verified: true };
        },
        streamEvents: async (o: { onStatus?: (st: unknown) => void }) => {
          streams++;
          o.onStatus?.({
            state: "listening",
            logged_in: true,
            credential_status: "ok",
            owner_id: "owner-1",
            owner_name: "Owner",
            since: Date.now(),
            last_message_at: null,
            last_error: "",
            allow_reply: true,
            min_seq: 1,
            latest_seq: 100,
            cached_events: 100,
            db_epoch: streams === 1 ? "epoch-a" : "epoch-b",
          });
          if (streams >= 2) bridge.stop();
        },
      };

      // 关闭 send_replies 后的收尾请求必须带 readback_only；groups_deny 进子串 client_deny，静音会话名进精确 client_deny_exact
      app.cfg.delivery.gateway.send_replies = false;
      app.store.set("pw.reply_started.cid-readback-01", String(Date.now()));
      svc.store.muteConv("oc_muted_grp", "静音外部群", true);
      svc.store.muteConv("oc_dm_zs", "私聊：张三", true);
      await bridge.sendVerifiedReply({ chat_id: "chat-1", message_id: "m1", text: "测试", cid: "cid-readback-01" });
      assert.equal(captured?.readback_only, true);
      assert.ok((captured?.client_deny as string[]).includes("敏感群"));
      assert.ok(!(captured?.client_deny as string[]).includes("张三"), "静音私聊名不得进入子串 client_deny 误拦无关群");
      assert.ok((captured?.client_deny_exact as string[]).includes("静音外部群"));
      assert.ok((captured?.client_deny_exact as string[]).includes("张三"));

      // 网关事件库实例变化：重置游标
      app.store.set("pw.gateway.cursor", "50");
      bridge.start();
      const deadline = Date.now() + 5_000;
      while (streams < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      assert.equal(streams, 2);
      assert.equal(bridge.cursor(), 0, "db epoch change must reset the local cursor");
      assert.equal(app.store.get("pw.gateway.db_epoch"), "epoch-b");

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

      const legacyDir = legacyPersonalWebArtifacts(app.cfg, { PA_FEISHU_WEB_CRED_FILE: extDir });
      assert.equal(legacyDir.externalFiles.length, 0);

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

  it("verifies workspace owner binding, supports web-unbind, fast-fails permanent pw.reply errors on attempt 1, and isolates drafts from legacy pw:* obs", async () => {
    const dir = makeTmp("pa-pw-bind-");
    const app = makeApp(dir);
    try {
      // 1) Workspace owner binding & web-unbind
      app.store.set("pw.bound_owner_id", "1001");
      app.store.set("pw.gateway.cursor", "42");
      app.store.set("pw.gateway.db_epoch", "epoch-old");
      app.store.set("pw.state", JSON.stringify({ state: "listening", owner_id: "1001" }));
      app.store.set("ctx.personal_web.spoken_groups", JSON.stringify(["c1"]));
      assert.doesNotThrow(() => verifyGatewayOwnerForWorkspace(app, "1001"));
      assert.throws(() => verifyGatewayOwnerForWorkspace(app, "2002"), /不一致|web-unbind/);

      const svc = new ContextService(app);
      svc.store.setPwAlias("chat_name", "c_test", "示例群");
      const unbindRes = unbindPersonalWebAccount(app);
      assert.equal(unbindRes.previousOwnerId, "1001");
      assert.equal(app.store.get("pw.bound_owner_id"), undefined);
      assert.equal(app.store.get("pw.gateway.cursor"), undefined);
      assert.equal(app.store.get("pw.gateway.db_epoch"), undefined);
      assert.equal(app.store.get("pw.state"), undefined);
      assert.equal(app.store.get("ctx.personal_web.spoken_groups"), undefined);
      assert.equal(svc.store.pwAlias("chat_name", "c_test"), "", "解绑应清空派生别名缓存");
      assert.doesNotThrow(() => verifyGatewayOwnerForWorkspace(app, "2002"));

      // 2) Permanent pw.reply error (send_replies=false) fast-fails on attempt 1
      app.cfg.delivery.gateway.send_replies = false;
      app.ledger.emit(
        "pw-trigger-test",
        [{ op: "pw.reply", args: { chat_id: "chat-1", message_id: "root-1", root_id: "root-1", text: "确认方案" } }],
        "pw-perm-fail-1",
      );
      await app.engine.drain(["effect"]);
      const fx = app.ledger.effectsOf("pw-trigger-test").at(-1)!;
      assert.equal(fx.state, "dead");
      assert.equal(fx.terminal, true);
      assert.equal(fx.attempts, 1, "不可重试的 pw.reply 失败必须在第 1 次就落 dead 终态");

      // 3) Drafter.target ignores legacy pw:* obs and only drafts replies for open-platform im:* obs
      const now = Date.now();
      svc.store.addObs([
        {
          id: "pw:legacy-5001",
          source: "im",
          kind: "at_me",
          conv: "pw_chat:c5",
          conv_name: "历史网关群",
          actor_id: "8888",
          actor_name: "王五",
          is_me: false,
          time: now,
          text: "请确认排期",
          url: "",
          meta: { transport: "personal_web", native_message_id: "5001", native_chat_id: "c5", chat_type: "group" },
        },
      ]);
      const p = svc.store.upsertProject({ name: "测试项目" });
      const { item: it } = svc.store.upsertItem({ project_id: p.id, kind: "ask_me", title: "确认排期", priority: "high" });
      svc.store.addEvidence("item", it.id, "pw:legacy-5001", "请确认排期", now);
      assert.throws(() => svc.drafter.target(it, "reply"), /找不到这个事项对应的飞书会话/);

      svc.store.addObs([
        {
          id: "im:om_5001",
          source: "im",
          kind: "at_me",
          conv: "oc_5",
          conv_name: "正式研发群",
          actor_id: "ou_ww",
          actor_name: "王五",
          is_me: false,
          time: now + 500,
          text: "请确认排期",
          url: "https://feishu.cn/c5",
          meta: { message_id: "om_5001", chat_type: "group" },
        },
      ]);
      svc.store.addEvidence("item", it.id, "im:om_5001", "请确认排期", now + 500);
      const t2 = svc.drafter.target(it, "reply");
      assert.equal(t2.target.message_id, "om_5001");
      assert.equal(t2.target.chat_id, "oc_5");

      // 4) M1 回归：旧库遗留的 transport="personal_web" 草稿确认发送必须直接报 invalid，不得 CAS 为 approved 或入队损坏的 im.send
      const legacyReplyDraft = svc.store.addDraft({
        item_id: it.id,
        project_id: p.id,
        kind: "reply",
        target: { transport: "personal_web", native_chat_id: "c5", native_message_id: "5001", native_root_id: "5001" },
        target_label: "旧个人 Web 回复草稿",
        content: "旧草稿正文",
      });
      await assert.rejects(
        () => app.commands.exec("context.draft_approve", { id: legacyReplyDraft.id }, { source: "cli", actor: "owner" }),
        /旧版个人 Web 通道/,
      );
      assert.equal(svc.store.draft(legacyReplyDraft.id)?.status, "proposed", "校验失败不得修改草稿状态");
      assert.equal(app.ledger.effectsOf(`ctx-draft:${legacyReplyDraft.id}`).length, 0, "校验失败不得入队 outbox effect");

      const legacyFollowupDraft = svc.store.addDraft({
        item_id: it.id,
        project_id: p.id,
        kind: "followup",
        target: { transport: "personal_web", native_chat_id: "c5", native_message_id: "5001" },
        target_label: "旧个人 Web 跟进草稿",
        content: "旧跟进正文",
      });
      await assert.rejects(
        () => app.commands.exec("context.draft_approve", { id: legacyFollowupDraft.id }, { source: "cli", actor: "owner" }),
        /缺少有效的飞书开放平台会话 ID/,
      );
      assert.equal(svc.store.draft(legacyFollowupDraft.id)?.status, "proposed");
      assert.equal(app.ledger.effectsOf(`ctx-draft:${legacyFollowupDraft.id}`).length, 0);
    } finally {
      app.store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("probes live gateway in doctor, scrubs EventSupervisor env, clears pre-send startedKey on ECONNREFUSED, and enforces readRecentContext fail-closed checks", async () => {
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
      delivery: {
        gateway: {
          enabled: true,
          gateway_socket: sockPath,
          read_token_env: "TEST_GW_READ_TOKEN",
          reply_token_env: "TEST_GW_REPLY_TOKEN",
          send_replies: false,
          agent_trigger: false,
        },
      },
    });

    try {
      // 1) Missing read token -> doctor fails
      delete process.env.TEST_GW_READ_TOKEN;
      const docMissing = await runDoctor(app);
      const pwMissing = docMissing.checks.find((c) => c.id === "personal_web");
      assert.equal(pwMissing?.status, "fail");
      assert.match(pwMissing?.detail ?? "", /缺少网关只读令牌/);
      assert.match(pwMissing?.fix ?? "", /\/etc\/feishu-gateway\/secrets\/read-token/);

      // 2) Wrong read token -> doctor fails with 401 auth error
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

      // 4) Valid key + valid read token -> doctor ok; boundary check ok/warn transitions
      delete process.env.TEST_GW_REPLY_TOKEN;
      process.env.FEISHU_GW_KEY = "key-original";
      const docOk = await runDoctor(app);
      const pwOk = docOk.checks.find((c) => c.id === "personal_web");
      assert.equal(pwOk?.status, "ok");
      assert.match(pwOk?.detail ?? "", /Owner/);
      const boundOk = docOk.checks.find((c) => c.id === "personal_web_boundary");
      assert.equal(boundOk?.status, "ok");

      app.cfg.delivery.gateway.send_replies = true;
      process.env.TEST_GW_REPLY_TOKEN = tokens.replyToken;
      const docSendWarn = await runDoctor(app);
      const boundWarn = docSendWarn.checks.find((c) => c.id === "personal_web_boundary");
      assert.equal(boundWarn?.status, "warn");
      assert.match(boundWarn?.detail ?? "", /\/proc\/<pid>\/environ.*reply_token/s);

      app.cfg.delivery.gateway.send_replies = false;
      const docResidualWarn = await runDoctor(app);
      const boundResidual = docResidualWarn.checks.find((c) => c.id === "personal_web_boundary");
      assert.equal(boundResidual?.status, "warn");
      assert.match(boundResidual?.detail ?? "", /仍存在 reply_token/);
      delete process.env.TEST_GW_REPLY_TOKEN;

      // 5) EventSupervisor strips gateway tokens & CREDENTIALS_DIRECTORY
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

      // 6) sendVerifiedReply: pre-send ECONNREFUSED clears startedKey so toggling send_replies=false is NOT bypassed
      const deadSockApp = makeApp(dir, {
        delivery: {
          gateway: {
            enabled: true,
            gateway_socket: path.join(dir, "nonexistent.sock"),
            read_token_env: "TEST_GW_READ_TOKEN",
            reply_token_env: "TEST_GW_REPLY_TOKEN",
            send_replies: true,
            agent_trigger: true,
          },
        },
      });
      try {
        process.env.TEST_GW_REPLY_TOKEN = tokens.replyToken;
        const deadSvc = new ContextService(deadSockApp);
        const deadBridge = getPersonalWebBridge(deadSockApp)!;
        await assert.rejects(
          deadBridge.sendVerifiedReply({ chat_id: "chat-1", message_id: "m1", text: "测试", cid: "cid-presend-001" }),
        );
        deadSockApp.cfg.delivery.gateway.send_replies = false;
        await assert.rejects(
          deadBridge.sendVerifiedReply({ chat_id: "chat-1", message_id: "m1", text: "测试", cid: "cid-presend-001" }),
          /未开启个人 Web 回复/,
        );

        // 7) readRecentContext fail-closed checks: denied chat, owner mismatch, muted DM peer whole-batch block, unresolved name
        const t0 = Date.now();
        deadSockApp.store.set("pw.bound_owner_id", "owner-expected");
        const deniedRes = await deadBridge.readRecentContext({
          conv: "pw_chat:chat-denied",
          conv_name: "敏感群",
          anchor: { id: "m1", conversationId: "chat-denied", rootId: "", parentId: "", threadId: "", position: 5, createdAtMs: t0 },
        });
        assert.equal(deniedRes, "");

        // Owner mismatch -> returns empty and writes 0 ctx_obs
        (deadBridge as unknown as { hooks: { gatewayClient?: unknown } }).hooks.gatewayClient = {
          readContext: async () => ({
            owner_id: "owner-other",
            owner_name: "Other",
            chat_name: "正常群",
            messages: [makeGatewayMsg({ id: "m-foreign-bg", conversationId: "chat-1", ownerId: "owner-other", text: "不该读取" })],
          }),
        };
        const mismatchRes = await deadBridge.readRecentContext({
          conv: "pw_chat:chat-1",
          conv_name: "正常群",
          anchor: { id: "m2", conversationId: "chat-1", rootId: "", parentId: "", threadId: "", position: 5, createdAtMs: t0 },
        });
        assert.equal(mismatchRes, "");

        // Muted DM peer appearing after owner message -> whole batch blocked
        deadSvc.store.setPwAlias("actor", "90077", "孙九");
        deadSvc.store.muteConv("oc_dm_sj", "私聊：孙九", true);
        (deadBridge as unknown as { hooks: { gatewayClient?: unknown } }).hooks.gatewayClient = {
          readContext: async () => ({
            owner_id: "owner-expected",
            owner_name: "Owner",
            chat_name: "",
            messages: [
              makeGatewayMsg({
                id: "bg-owner-1",
                conversationId: "dm-late-bg",
                conversationKind: "dm",
                chatName: "",
                actorId: "owner-expected",
                ownerId: "owner-expected",
                text: "本人背景消息",
              }),
              makeGatewayMsg({
                id: "bg-peer-1",
                conversationId: "dm-late-bg",
                conversationKind: "dm",
                chatName: "",
                actorId: "90077",
                ownerId: "owner-expected",
                text: "静音对端背景消息",
              }),
            ],
          }),
        };
        const mutedBatchRes = await deadBridge.readRecentContext({
          conv: "pw_chat:dm-late-bg",
          conv_name: "私聊：90077",
          anchor: { id: "m3", conversationId: "dm-late-bg", rootId: "", parentId: "", threadId: "", position: 5, createdAtMs: t0 },
        });
        assert.equal(mutedBatchRes, "", "readRecentContext 发现背景中有已静音对端时应整批拦截");

        // Unresolved chat name when name-based deny rules exist -> fail-closed even when cached chat_name & opts.conv_name exist (M2)
        deadSvc.store.setPwAlias("chat_name", "grp-renamed-ctx", "改名前普通群");
        (deadBridge as unknown as { hooks: { gatewayClient?: unknown } }).hooks.gatewayClient = {
          readContext: async () => ({
            owner_id: "owner-expected",
            owner_name: "Owner",
            chat_name: "",
            messages: [
              makeGatewayMsg({
                id: "bg-unresolved-1",
                conversationId: "grp-renamed-ctx",
                conversationKind: "group",
                chatName: "",
                chatNameResolved: false,
                ownerId: "owner-expected",
                text: "改名后敏感群的无法核验消息",
              }),
            ],
          }),
        };
        const unresolvedRes = await deadBridge.readRecentContext({
          conv: "pw_chat:grp-renamed-ctx",
          conv_name: "改名前普通群",
          anchor: { id: "m4", conversationId: "grp-renamed-ctx", rootId: "", parentId: "", threadId: "", position: 5, createdAtMs: t0 },
        });
        assert.equal(unresolvedRes, "", "网关查名失败时绝不得被旧缓存 chat_name 或 opts.conv_name 掩盖，必须 fail-closed");

        // M2 网关侧回归：FeishuGatewayService.readContext 在 readChat 失败且网关无 deny_chats 时清空 chat_name 并下发 chatNameResolved: false
        gwStore.upsertChat("chat-renamed-gw", "过期缓存群名", "group", "1001");
        (gwService as unknown as { client?: unknown }).client = {
          owner: () => ({ id: "1001", name: "Owner" }),
          readChat: async () => {
            throw new Error("upstream readChat timeout");
          },
          readContext: async () => [
            {
              id: "gw-ctx-1",
              ownerId: "1001",
              kind: 4,
              messageType: "text",
              conversationId: "chat-renamed-gw",
              conversationKind: "group",
              actorId: "u-2",
              senderType: GATEWAY_USER_SENDER_TYPE,
              text: "背景消息",
              createdAtMs: t0,
              rootId: "",
              parentId: "",
              threadId: "",
              cid: "",
              position: 1,
              threadPosition: 0,
              sendToChat: false,
              mentions: [],
              resources: [],
              partial: false,
              unsupported: false,
            },
          ],
        };
        const gwCtxResp = await gwService.readContext({
          anchor: { id: "m5", conversationId: "chat-renamed-gw", rootId: "", parentId: "", threadId: "", position: 5, createdAtMs: t0 },
        });
        (gwService as unknown as { client?: unknown }).client = undefined;
        assert.equal(gwCtxResp.chat_name, "", "网关 readChat 失败时不得把过期缓存伪装成实时群名");
        assert.equal(gwCtxResp.messages[0]?.chatNameResolved, false, "网关 readChat 失败时必须下发 chatNameResolved: false");

        const pwObsTotal = (deadSvc.store.db.prepare("SELECT COUNT(*) AS n FROM ctx_obs WHERE id LIKE 'pw:%'").get() as { n: number }).n;
        assert.equal(pwObsTotal, 0, "readRecentContext 不得向 ctx_obs 写入任何观测");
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
});
