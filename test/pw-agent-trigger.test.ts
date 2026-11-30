import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import YAML from "yaml";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { ContextService } from "../src/context/index.ts";
import {
  inspectPersonalWebGateway,
  matchPersonalWebAgentTrigger,
  MAX_AGENT_TRIGGER_AGE_MS,
  type PersonalWebAgentTrigger,
} from "../src/context/personal-web.ts";
import { loadGatewayConfig } from "../src/gateway/config.ts";
import { GATEWAY_USER_SENDER_TYPE, MAX_REPLY_TEXT_BYTES, type GatewayMessagePayload } from "../src/gateway/protocol.ts";
import { startGatewayServer } from "../src/gateway/server.ts";
import { FeishuGatewayService } from "../src/gateway/service.ts";
import { GatewayStore } from "../src/gateway/store.ts";
import { isHotPath } from "../src/settings.ts";
import { truncateUtf8Bytes } from "../src/workflows/agent.ts";

function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeHarnessScript(dir: string): { script: string; promptFile: string } {
  const promptFile = path.join(dir, "captured-prompt.txt");
  const script = path.join(dir, "fake-doubao.mjs");
  fs.writeFileSync(
    script,
    `#!/usr/bin/env node
import fs from "node:fs";
const prompt = fs.readFileSync(0, "utf8");
fs.writeFileSync(${JSON.stringify(promptFile)}, prompt, "utf8");
process.stdout.write("今天有 2 件待办：评审设计文档、完成发布检查。");
`,
    { mode: 0o755 },
  );
  return { script, promptFile };
}

function makeApp(dir: string, overrides: { agent_trigger?: boolean; send_replies?: boolean; harnessCmd?: string; groups_deny?: string[] } = {}) {
  const cfgPath = path.join(dir, "config.yaml");
  const defaultSock = path.join(dir, "gw.sock");
  const harness = overrides.harnessCmd
    ? { type: "doubao-cli", cmd: overrides.harnessCmd }
    : { type: "acpx", agent: "claude" };
  fs.writeFileSync(
    cfgPath,
    YAML.stringify({
      data_dir: dir,
      owner: { open_id: "ou_owner" },
      cards: { enabled: false },
      bins: {
        lark: path.resolve("test/stubs/lark-cli"),
        acpx: path.resolve("test/stubs/acpx"),
      },
      harnesses: {
        brain: harness,
      },
      roles: {
        brain: "brain",
      },
      context: {
        enabled: true,
        understand: true,
        groups: "spoken",
        groups_deny: overrides.groups_deny ?? ["敏感群"],
        personal_web: {
          enabled: true,
          gateway_socket: defaultSock,
          read_token_env: "TEST_PW_AGENT_READ_TOKEN",
          reply_token_env: "TEST_PW_AGENT_REPLY_TOKEN",
          send_replies: overrides.send_replies ?? true,
          agent_trigger: overrides.agent_trigger ?? true,
        },
      },
    }),
  );
  return createApp(loadConfig(cfgPath));
}

function makeGatewayMsg(overrides: Partial<GatewayMessagePayload> = {}): GatewayMessagePayload {
  return {
    id: "80001",
    conversationId: "chat-1",
    conversationKind: "group",
    chatName: "研发讨论群",
    chatNameResolved: true,
    actorId: "actor-2",
    senderType: GATEWAY_USER_SENDER_TYPE,
    text: "@李迎忠 /pa 帮我看看今天的待办",
    createdAtMs: Date.now(),
    rootId: "",
    parentId: "",
    threadId: "",
    position: 10,
    mentions: [{ id: "owner-1", name: "李迎忠", start: 0, end: 4 }],
    resources: [],
    ownerId: "owner-1",
    ownerName: "李迎忠",
    ...overrides,
  };
}

describe("personal_web agent trigger matching, filtering, execution, and reply outbox", () => {
  it("matchPersonalWebAgentTrigger parses self @mention and other @me + /pa accurately", () => {
    const ownerId = "owner-1";
    const m0 = [{ id: ownerId, name: "李迎忠", start: 0, end: 4 }];

    // 本人 @自己：私聊或群聊直接触发，无需 /pa；顺手打 /pa 也会剥离
    assert.deepEqual(matchPersonalWebAgentTrigger("@李迎忠 帮我看看今天是否有待办事项", m0, ownerId, true), {
      trigger_kind: "self_mention",
      prompt: "帮我看看今天是否有待办事项",
    });
    assert.deepEqual(matchPersonalWebAgentTrigger("@李迎忠 /brief", m0, ownerId, true), {
      trigger_kind: "self_mention",
      prompt: "/brief",
    });
    assert.deepEqual(matchPersonalWebAgentTrigger("@李迎忠 /pa /brief", m0, ownerId, true), {
      trigger_kind: "self_mention",
      prompt: "/brief",
    });
    assert.deepEqual(matchPersonalWebAgentTrigger("@李迎忠", m0, ownerId, true), {
      trigger_kind: "self_mention",
      prompt: "",
    });
    assert.deepEqual(
      matchPersonalWebAgentTrigger("帮我看待办 @李迎忠", [{ id: ownerId, name: "李迎忠", start: 6, end: 10 }], ownerId, true),
      { trigger_kind: "self_mention", prompt: "帮我看待办" },
    );
    // 本人未真实 @自己（空 mentions 或纯文本手打）不触发
    assert.equal(matchPersonalWebAgentTrigger("@李迎忠 帮我看待办", [], ownerId, true), undefined);
    assert.equal(matchPersonalWebAgentTrigger("今天天气不错", [], ownerId, true), undefined);

    // 他人 @我 + /pa：支持多种自然写法，保留多行
    assert.deepEqual(matchPersonalWebAgentTrigger("@李迎忠 /pa 帮我查下待办", m0, ownerId, false), {
      trigger_kind: "other_pa",
      prompt: "帮我查下待办",
    });
    assert.deepEqual(matchPersonalWebAgentTrigger("@李迎忠/pa /status", m0, ownerId, false), {
      trigger_kind: "other_pa",
      prompt: "/status",
    });
    assert.deepEqual(
      matchPersonalWebAgentTrigger("/pa @李迎忠 看看进度", [{ id: ownerId, name: "李迎忠", start: 4, end: 8 }], ownerId, false),
      { trigger_kind: "other_pa", prompt: "看看进度" },
    );
    assert.deepEqual(
      matchPersonalWebAgentTrigger("大家看下 @李迎忠 /pa 总结方案", [{ id: ownerId, name: "李迎忠", start: 5, end: 9 }], ownerId, false),
      { trigger_kind: "other_pa", prompt: "大家看下 总结方案" },
    );
    assert.deepEqual(matchPersonalWebAgentTrigger("@李迎忠 /PA 大小写不敏感", m0, ownerId, false), {
      trigger_kind: "other_pa",
      prompt: "大小写不敏感",
    });
    assert.deepEqual(matchPersonalWebAgentTrigger("@李迎忠\n/pa\n第一行\n第二行", m0, ownerId, false), {
      trigger_kind: "other_pa",
      prompt: "第一行\n第二行",
    });
    assert.deepEqual(matchPersonalWebAgentTrigger("@李迎忠 /pa", m0, ownerId, false), {
      trigger_kind: "other_pa",
      prompt: "",
    });

    // 他人反例：无 /pa、/patch、/pa 不在开头也不紧跟 @我、未真实 @我
    assert.equal(matchPersonalWebAgentTrigger("@李迎忠 帮我看下这个需求", m0, ownerId, false), undefined);
    assert.equal(matchPersonalWebAgentTrigger("@李迎忠 /patch 已合入", m0, ownerId, false), undefined);
    assert.equal(matchPersonalWebAgentTrigger("@李迎忠 你看下 /pa 命令怎么用", m0, ownerId, false), undefined);
    assert.equal(matchPersonalWebAgentTrigger("/pa 帮我查下待办", [], ownerId, false), undefined);

    // 越界 offset、未越界但错位 offset（如前导空白被 trim）与重复 mention 兜底均不破坏指令解析
    assert.deepEqual(
      matchPersonalWebAgentTrigger("@李迎忠 /pa 兜底测试", [{ id: ownerId, name: "李迎忠", start: 99, end: 120 }], ownerId, false),
      { trigger_kind: "other_pa", prompt: "兜底测试" },
    );
    assert.deepEqual(
      matchPersonalWebAgentTrigger("@李迎忠 /status", [{ id: ownerId, name: "李迎忠", start: 1, end: 5 }], ownerId, true),
      { trigger_kind: "self_mention", prompt: "/status" },
    );
    assert.deepEqual(
      matchPersonalWebAgentTrigger("@李迎忠 /pa /brief", [{ id: ownerId, name: "李迎忠", start: 1, end: 5 }], ownerId, false),
      { trigger_kind: "other_pa", prompt: "/brief" },
    );
    assert.deepEqual(
      matchPersonalWebAgentTrigger("@李迎忠 /pa 查待办", [{ id: ownerId, name: "李迎忠", start: 2, end: 6 }], ownerId, false),
      { trigger_kind: "other_pa", prompt: "查待办" },
    );
    assert.deepEqual(
      matchPersonalWebAgentTrigger(
        "@李迎忠 @李迎忠 /pa 查待办",
        [
          { id: ownerId, name: "李迎忠", start: 1, end: 5 },
          { id: ownerId, name: "李迎忠", start: 6, end: 10 },
        ],
        ownerId,
        false,
      ),
      { trigger_kind: "other_pa", prompt: "查待办" },
    );
  });

  it("FeishuGatewayService shifts mention offsets when trimming leading whitespace in handleMessage", async () => {
    const dir = makeTmp("pa-pw-gw-shift-");
    const gwCfgPath = path.join(dir, "gateway.yaml");
    fs.writeFileSync(gwCfgPath, YAML.stringify({ data_dir: dir, listen: { socket: path.join(dir, "gw.sock"), socket_mode: "0600" } }));
    const gwCfg = loadGatewayConfig(gwCfgPath);
    const gwStore = new GatewayStore(gwCfg.dataDir);
    const gwSvc = new FeishuGatewayService(gwCfg, gwStore);
    try {
      const ev = await gwSvc.handleMessage({
        id: "m-lead-1",
        conversationId: "chat-lead",
        conversationKind: "group",
        actorId: "actor-2",
        senderType: GATEWAY_USER_SENDER_TYPE,
        text: "  \n@李迎忠 /pa /brief  ",
        rootId: "",
        parentId: "",
        threadId: "",
        position: 1,
        createdAtMs: Date.now(),
        mentions: [{ id: "owner-1", name: "李迎忠", start: 3, end: 7 }],
        resources: [],
        ownerId: "owner-1",
        cid: "",
        kind: 4,
        messageType: "text",
        threadPosition: 0,
        sendToChat: false,
        unsupported: false,
        partial: false,
      });
      assert.ok(ev && ev.kind === "message");
      assert.equal(ev.message.text, "@李迎忠 /pa /brief");
      assert.deepEqual(ev.message.mentions, [{ id: "owner-1", name: "李迎忠", start: 0, end: 4 }]);
      assert.deepEqual(matchPersonalWebAgentTrigger(ev.message.text, ev.message.mentions, "owner-1", false), {
        trigger_kind: "other_pa",
        prompt: "/brief",
      });
    } finally {
      await gwSvc.stop();
      gwStore.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("truncateUtf8Bytes respects UTF-8 byte ceiling without splitting multibyte chars or surrogate pairs", () => {
    const plain = "简短回复";
    assert.equal(truncateUtf8Bytes(plain, 100), plain);

    const longChinese = "测".repeat(7000) + "🚀".repeat(200);
    const cut = truncateUtf8Bytes(longChinese, MAX_REPLY_TEXT_BYTES - 512);
    assert.ok(Buffer.byteLength(cut, "utf8") <= MAX_REPLY_TEXT_BYTES - 512);
    assert.ok(!cut.includes("\uFFFD"), "不应产生非法 UTF-8 替换字符");
    assert.ok(cut.endsWith("（回复过长已截断）"));
  });

  it("PersonalWebBridge enforces agent_trigger toggle, rules, zero ctx_obs writes, anti-loop, deny, and freshness", () => {
    const dir = makeTmp("pa-pw-trigger-bridge-");
    const app = makeApp(dir, { agent_trigger: false, send_replies: true });
    try {
      const now = 1_800_000_000_000;
      const agentTriggers: PersonalWebAgentTrigger[] = [];
      const svc = new ContextService(app);
      const hooks = (
        svc.personalWeb as unknown as {
          hooks: {
            onAgentTrigger?: (t: PersonalWebAgentTrigger) => void;
            now?: () => number;
          };
        }
      ).hooks;
      hooks.onAgentTrigger = (t) => agentTriggers.push(t);
      hooks.now = () => now;

      // 1) agent_trigger=false 时不触发 Agent
      svc.personalWeb.handleGatewayMessage(
        makeGatewayMsg({
          id: "off-self",
          conversationKind: "dm",
          chatName: "",
          actorId: "owner-1",
          text: "@李迎忠 /status",
          createdAtMs: now,
        }),
      );
      assert.equal(agentTriggers.length, 0);

      // 2) 热开启 agent_trigger=true（验证 isHotPath）
      assert.equal(isHotPath(["context", "personal_web", "agent_trigger"]), true);
      app.cfg.context.personal_web.agent_trigger = true;

      // 本人私聊 @自己 -> 触发 Agent，且不写入 ctx_obs
      svc.personalWeb.handleGatewayMessage(
        makeGatewayMsg({
          id: "self-dm",
          conversationId: "dm-self",
          conversationKind: "dm",
          chatName: "",
          actorId: "owner-1",
          text: "@李迎忠 帮我看看今天待办",
          createdAtMs: now,
        }),
      );
      assert.equal(agentTriggers.length, 1);
      assert.equal(agentTriggers[0].trigger_kind, "self_mention");
      assert.equal(agentTriggers[0].prompt, "帮我看看今天待办");
      assert.equal(agentTriggers[0].conversation_kind, "dm");
      assert.equal(svc.store.obs("pw:self-dm"), undefined);

      // 本人群聊 @自己 -> 触发 Agent
      svc.personalWeb.handleGatewayMessage(
        makeGatewayMsg({
          id: "self-group",
          conversationId: "grp-1",
          conversationKind: "group",
          chatName: "研发讨论群",
          actorId: "owner-1",
          text: "@李迎忠 /brief",
          createdAtMs: now,
        }),
      );
      assert.equal(agentTriggers.length, 2);
      assert.equal(agentTriggers[1].trigger_kind, "self_mention");
      assert.equal(agentTriggers[1].prompt, "/brief");

      // Agent 回复回流（isMe=true, mentions=[]，即使文本包含 @李迎忠 /pa）-> 绝不自触发
      svc.personalWeb.handleGatewayMessage(
        makeGatewayMsg({
          id: "self-reply-echo",
          conversationId: "grp-1",
          conversationKind: "group",
          chatName: "研发讨论群",
          actorId: "owner-1",
          mentions: [],
          text: "@李迎忠 /pa 这是 Agent 回复的纯文本内容",
          createdAtMs: now,
        }),
      );
      assert.equal(agentTriggers.length, 2);

      // 他人 @我 但不带 /pa -> 不触发 Agent，也不写入 ctx_obs
      svc.personalWeb.handleGatewayMessage(
        makeGatewayMsg({
          id: "other-normal-at",
          conversationId: "grp-1",
          conversationKind: "group",
          chatName: "研发讨论群",
          actorId: "actor-2",
          text: "@李迎忠 请评审一下 PR",
          createdAtMs: now,
        }),
      );
      assert.equal(agentTriggers.length, 2);
      assert.equal(svc.store.obs("pw:other-normal-at"), undefined);

      // 他人私聊 @我 + /pa -> 触发 Agent（other_pa）
      svc.personalWeb.handleGatewayMessage(
        makeGatewayMsg({
          id: "other-dm-pa",
          conversationId: "dm-other",
          conversationKind: "dm",
          chatName: "同事甲",
          actorId: "actor-2",
          text: "@李迎忠 /pa /status",
          createdAtMs: now,
        }),
      );
      assert.equal(agentTriggers.length, 3);
      assert.equal(agentTriggers[2].trigger_kind, "other_pa");
      assert.equal(agentTriggers[2].prompt, "/status");
      assert.equal(agentTriggers[2].conversation_kind, "dm");

      // 他人群聊 @我 + /pa -> 触发 Agent（other_pa）
      svc.personalWeb.handleGatewayMessage(
        makeGatewayMsg({
          id: "other-group-pa",
          conversationId: "grp-2",
          conversationKind: "group",
          chatName: "非发言群",
          actorId: "actor-3",
          text: "@李迎忠 /pa 总结最近进展",
          createdAtMs: now,
        }),
      );
      assert.equal(agentTriggers.length, 4);
      assert.equal(agentTriggers[3].trigger_kind, "other_pa");
      assert.equal(agentTriggers[3].prompt, "总结最近进展");

      // 同一消息重复到达 -> 幂等不重触发
      svc.personalWeb.handleGatewayMessage(
        makeGatewayMsg({
          id: "other-group-pa",
          conversationId: "grp-2",
          conversationKind: "group",
          chatName: "非发言群",
          actorId: "actor-3",
          text: "@李迎忠 /pa 总结最近进展",
          createdAtMs: now,
        }),
      );
      assert.equal(agentTriggers.length, 4);

      // 机器人账号发送 @我 /pa -> 不触发
      svc.personalWeb.handleGatewayMessage(
        makeGatewayMsg({
          id: "bot-pa",
          conversationId: "grp-1",
          senderType: 2,
          actorId: "bot-1",
          text: "Meego @李迎忠 /pa 自动触发测试",
          mentions: [{ id: "owner-1", name: "李迎忠", start: 6, end: 10 }],
          createdAtMs: now,
        }),
      );
      assert.equal(agentTriggers.length, 4);

      // 黑名单群 -> 不触发
      svc.personalWeb.handleGatewayMessage(
        makeGatewayMsg({
          id: "denied-grp",
          conversationId: "grp-denied",
          chatName: "敏感群",
          actorId: "owner-1",
          text: "@李迎忠 /status",
          createdAtMs: now,
        }),
      );
      assert.equal(agentTriggers.length, 4);

      // 历史过期重放消息（超过 MAX_AGENT_TRIGGER_AGE_MS）或缺失/非法 createdAtMs（fail-closed）-> 不触发
      svc.personalWeb.handleGatewayMessage(
        makeGatewayMsg({
          id: "stale-self",
          conversationId: "grp-1",
          actorId: "owner-1",
          text: "@李迎忠 /status",
          createdAtMs: now - MAX_AGENT_TRIGGER_AGE_MS - 1_000,
        }),
      );
      svc.personalWeb.handleGatewayMessage(
        makeGatewayMsg({
          id: "zero-ts-self",
          conversationId: "grp-1",
          actorId: "owner-1",
          text: "@李迎忠 /status",
          createdAtMs: 0,
        }),
      );
      svc.personalWeb.handleGatewayMessage(
        makeGatewayMsg({
          id: "nan-ts-self",
          conversationId: "grp-1",
          actorId: "owner-1",
          text: "@李迎忠 /status",
          createdAtMs: Number.NaN,
        }),
      );
      assert.equal(agentTriggers.length, 4);

      // 即使定时采集 im:* 已入库同文消息，个人 Web 触发互不耦合：首次正常触发，二次重放幂等不重触发，且不写 pw:* 观测
      svc.store.addObs([
        {
          id: "im:om_cross_1",
          source: "im",
          kind: "at_me",
          conv: "oc_cross_grp",
          conv_name: "跨通道测试群",
          actor_id: "ou_other",
          actor_name: "同事乙",
          is_me: false,
          time: now - 2_000,
          text: "@李迎忠 /pa 帮我查下今天排期",
          url: "",
          meta: { chat_type: "group", sender_type: "user", at_me: true },
        },
      ]);
      svc.personalWeb.handleGatewayMessage(
        makeGatewayMsg({
          id: "pw-cross-1",
          conversationId: "native-cross-grp",
          conversationKind: "group",
          chatName: "跨通道测试群",
          actorId: "actor-cross",
          text: "@李迎忠 /pa 帮我查下今天排期",
          createdAtMs: now,
        }),
      );
      assert.equal(agentTriggers.length, 5);
      assert.equal(agentTriggers[4].message_id, "pw-cross-1");
      assert.equal(agentTriggers[4].prompt, "帮我查下今天排期");
      assert.equal(svc.store.obs("pw:pw-cross-1"), undefined);

      // 再次重放同一条 pw-cross-1 -> 幂等不得重复触发
      svc.personalWeb.handleGatewayMessage(
        makeGatewayMsg({
          id: "pw-cross-1",
          conversationId: "native-cross-grp",
          conversationKind: "group",
          chatName: "跨通道测试群",
          actorId: "actor-cross",
          text: "@李迎忠 /pa 帮我查下今天排期",
          createdAtMs: now,
        }),
      );
      assert.equal(agentTriggers.length, 5);
      const pwObsRows = (svc.store.db.prepare("SELECT COUNT(*) AS n FROM ctx_obs WHERE id LIKE 'pw:%'").get() as { n: number }).n;
      assert.equal(pwObsRows, 0, "handleGatewayMessage 不得向 ctx_obs 写入任何 pw:* 观测");
    } finally {
      app.store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("end-to-end: personal-web trigger executes slash commands & superagent and delivers verified pw.reply", async () => {
    const dir = makeTmp("pa-pw-trigger-e2e-");
    const { script, promptFile } = makeFakeHarnessScript(dir);
    const app = makeApp(dir, { agent_trigger: true, send_replies: true, harnessCmd: script });
    try {
      const sentReplies: Array<{ chat_id: string; message_id: string; root_id?: string; text: string; cid: string }> = [];
      app.effectHooks.pwReply = async (args) => {
        sentReplies.push(args);
      };

      let doFormCalled = false;
      app.bot.doForm = () => {
        doFormCalled = true;
        return true;
      };

      // 1) /help 指令 -> 原会话回复帮助文案
      app.ledger.enqueue({
        id: "event:personal_web.agent_trigger:msg-help",
        kind: "event",
        ref: "personal_web.agent_trigger",
        payload: {
          trigger_kind: "self_mention",
          prompt: "/help",
          raw_text: "@李迎忠 /help",
          conv: "pw_chat:dm-self",
          conv_name: "私聊：本人",
          conversation_kind: "dm",
          chat_id: "dm-self",
          message_id: "msg-help",
          root_id: "msg-help",
          actor_id: "owner-1",
          actor_name: "李迎忠",
          is_me: true,
        },
      });
      await app.engine.drain(["event", "effect"]);
      assert.equal(sentReplies.length, 1);
      assert.equal(sentReplies[0].chat_id, "dm-self");
      assert.equal(sentReplies[0].message_id, "msg-help");
      assert.match(sentReplies[0].text, /可用指令/);

      // 2) 无参 /do -> 直接回复纯文本用法，不触发 doForm 卡片
      app.ledger.enqueue({
        id: "event:personal_web.agent_trigger:msg-do-empty",
        kind: "event",
        ref: "personal_web.agent_trigger",
        payload: {
          trigger_kind: "other_pa",
          prompt: "/do",
          raw_text: "@李迎忠 /pa /do",
          conv: "pw_chat:grp-1",
          conv_name: "研发讨论群",
          conversation_kind: "group",
          chat_id: "grp-1",
          message_id: "msg-do-empty",
          root_id: "root-10",
          actor_id: "actor-2",
          actor_name: "张三",
          is_me: false,
        },
      });
      await app.engine.drain(["event", "effect"]);
      assert.equal(doFormCalled, false);
      assert.equal(sentReplies.length, 2);
      assert.equal(sentReplies[1].chat_id, "grp-1");
      assert.equal(sentReplies[1].root_id, "root-10");
      assert.match(sentReplies[1].text, /用法：\/do/);

      // 3) 自由对话 -> 经网关只读接口按需拉取最近会话消息背景（纯内存、不写 ctx_obs）并调 superagent，把输出经 pw.reply 发回原群
      const ctxSvc = new ContextService(app);
      ctxSvc.store.setPwAlias("actor", "actor-2", "张三");
      const freeNow = Date.now();
      (ctxSvc.personalWeb as unknown as { hooks: { gatewayClient?: unknown } }).hooks.gatewayClient = {
        readContext: async () => ({
          owner_id: "owner-1",
          owner_name: "李迎忠",
          chat_name: "项目协作群",
          messages: [
            makeGatewayMsg({
              id: "bg-1",
              conversationId: "grp-chat",
              conversationKind: "group",
              chatName: "项目协作群",
              actorId: "actor-2",
              text: "今天发布窗口在 18:00，请大家提前确认",
              createdAtMs: freeNow - 60_000,
              mentions: [],
            }),
          ],
        }),
      };
      app.ext.context!.personalWebRecentContext = (opts, sig) => ctxSvc.personalWeb.readRecentContext(opts, sig);
      app.ledger.enqueue({
        id: "event:personal_web.agent_trigger:msg-free",
        kind: "event",
        ref: "personal_web.agent_trigger",
        payload: {
          trigger_kind: "other_pa",
          prompt: "帮我看看今天有什么待办",
          raw_text: "@李迎忠 /pa 帮我看看今天有什么待办",
          conv: "pw_chat:grp-chat",
          conv_name: "项目协作群",
          conversation_kind: "group",
          chat_id: "grp-chat",
          message_id: "msg-free",
          root_id: "msg-free",
          actor_id: "actor-2",
          actor_name: "张三",
          is_me: false,
          anchor: {
            id: "msg-free",
            conversationId: "grp-chat",
            rootId: "msg-free",
            parentId: "",
            threadId: "",
            position: 10,
            createdAtMs: freeNow,
          },
        },
      });
      await app.engine.drain(["event", "effect"]);
      assert.equal(sentReplies.length, 3);
      assert.equal(sentReplies[2].chat_id, "grp-chat");
      assert.equal(sentReplies[2].message_id, "msg-free");
      assert.equal(sentReplies[2].text, "今天有 2 件待办：评审设计文档、完成发布检查。");
      assert.equal(ctxSvc.store.obs("pw:bg-1"), undefined, "按需拉取的会话背景不得写入 ctx_obs");
      const capturedPrompt = fs.readFileSync(promptFile, "utf8");
      assert.match(capturedPrompt, /项目协作群/);
      assert.match(capturedPrompt, /张三/);
      assert.match(capturedPrompt, /今天发布窗口在 18:00/);
      assert.match(capturedPrompt, /帮我看看今天有什么待办/);

      // 4) send_replies=false 时：不跑 harness，向主人发送明确的 failure 通知
      app.cfg.context.personal_web.send_replies = false;
      const notifyEffects: string[] = [];
      const origNotify = app.lark.notifyOwner.bind(app.lark);
      app.lark.notifyOwner = async (markdown: string) => {
        notifyEffects.push(markdown);
      };
      try {
        app.ledger.enqueue({
          id: "event:personal_web.agent_trigger:msg-no-reply",
          kind: "event",
          ref: "personal_web.agent_trigger",
          payload: {
            trigger_kind: "self_mention",
            prompt: "/status",
            raw_text: "@李迎忠 /status",
            conv: "pw_chat:dm-self",
            conv_name: "私聊：本人",
            conversation_kind: "dm",
            chat_id: "dm-self",
            message_id: "msg-no-reply",
            root_id: "msg-no-reply",
            actor_id: "owner-1",
            actor_name: "李迎忠",
            is_me: true,
          },
        });
        await app.engine.drain(["event", "effect"]);
        assert.equal(sentReplies.length, 3, "未开启 send_replies 时不得发送 pw.reply");
        assert.equal(notifyEffects.length, 1);
        assert.match(notifyEffects[0], /send_replies: true/);
      } finally {
        app.lark.notifyOwner = origNotify;
      }

      // 5) 会话被静音后（TOCTOU）拒绝发送回复
      app.cfg.context.personal_web.send_replies = true;
      ctxSvc.store.muteConv("pw_chat:grp-muted", "静音群", true);
      app.ledger.enqueue({
        id: "event:personal_web.agent_trigger:msg-muted",
        kind: "event",
        ref: "personal_web.agent_trigger",
        payload: {
          trigger_kind: "self_mention",
          prompt: "/help",
          raw_text: "@李迎忠 /help",
          conv: "pw_chat:grp-muted",
          conv_name: "静音群",
          conversation_kind: "group",
          chat_id: "grp-muted",
          message_id: "msg-muted",
          root_id: "msg-muted",
          actor_id: "owner-1",
          actor_name: "李迎忠",
          is_me: true,
        },
      });
      await app.engine.drain(["event", "effect"]);
      assert.equal(sentReplies.length, 3, "被静音会话不得发出回复");

      // 6) 自由对话中断后重试（attempt > 1）不重复跑 harness 且不无意义调用 loadRecentContext
      fs.rmSync(promptFile, { force: true });
      let loadRecentCalled = false;
      const interruptEffects = await app.bot.onPersonalWebTrigger(
        {
          trigger_kind: "self_mention",
          prompt: "帮我整理今天的工作",
          raw_text: "@李迎忠 帮我整理今天的工作",
          conv: "pw_chat:dm-self",
          conv_name: "私聊：本人",
          conversation_kind: "dm",
          chat_id: "dm-self",
          message_id: "msg-interrupted",
          root_id: "msg-interrupted",
          actor_id: "owner-1",
          actor_name: "李迎忠",
          is_me: true,
        },
        { signal: new AbortController().signal, attempt: 2 },
        {
          loadRecentContext: async () => {
            loadRecentCalled = true;
            return "不应被拉取";
          },
        },
      );
      assert.equal(loadRecentCalled, false, "attempt > 1 不应拉取远端会话上下文");
      assert.equal(fs.existsSync(promptFile), false, "attempt > 1 不应重跑 harness");
      assert.equal(interruptEffects.length, 1);
      assert.equal(interruptEffects[0].op, "pw.reply");
      assert.match((interruptEffects[0] as { args: { text: string } }).args.text, /进程中断/);

      // 7) 占位 conv_name 但别名缓存已学到黑名单真名（TOCTOU）-> 入口直接拦截、不跑 harness
      fs.rmSync(promptFile, { force: true });
      ctxSvc.store.setPwAlias("chat_name", "chat-placeholder-denied", "敏感群");
      assert.equal(app.ext.context?.isPersonalWebChatDenied?.("chat-placeholder-denied", "群聊(denied)"), true);
      app.ledger.enqueue({
        id: "event:personal_web.agent_trigger:msg-alias-denied",
        kind: "event",
        ref: "personal_web.agent_trigger",
        payload: {
          trigger_kind: "self_mention",
          prompt: "帮我看待办",
          raw_text: "@李迎忠 帮我看待办",
          conv: "pw_chat:chat-placeholder-denied",
          conv_name: "群聊(denied)",
          conversation_kind: "group",
          chat_id: "chat-placeholder-denied",
          message_id: "msg-alias-denied",
          root_id: "msg-alias-denied",
          actor_id: "owner-1",
          actor_name: "李迎忠",
          is_me: true,
        },
      });
      await app.engine.drain(["event", "effect"]);
      assert.equal(fs.existsSync(promptFile), false, "占位名命中已学黑名单真名时不得执行 harness");
      assert.equal(sentReplies.length, 3);

      // 8) 执行期间热关闭 agent_trigger=false（TOCTOU）-> 中止执行、不跑 harness 也不入队 pw.reply；入口关闭则直接跳过
      fs.rmSync(promptFile, { force: true });
      const midFlightEffects = await app.bot.onPersonalWebTrigger(
        {
          trigger_kind: "self_mention",
          prompt: "查一下进度",
          raw_text: "@李迎忠 查一下进度",
          conv: "pw_chat:dm-self",
          conv_name: "私聊：本人",
          conversation_kind: "dm",
          chat_id: "dm-self",
          message_id: "msg-hot-off",
          root_id: "msg-hot-off",
          actor_id: "owner-1",
          actor_name: "李迎忠",
          is_me: true,
        },
        { signal: new AbortController().signal, attempt: 1 },
        {
          loadRecentContext: async () => {
            app.cfg.context.personal_web.agent_trigger = false;
            return "";
          },
        },
      );
      assert.deepEqual(midFlightEffects, [], "执行期间热关闭 agent_trigger 后不得入队 pw.reply");
      assert.equal(fs.existsSync(promptFile), false, "loadRecentContext 后发现关闭触发时不得运行 harness");
      assert.equal(app.store.get("op.pw.agent.reply.msg-hot-off"), undefined, "中止执行不得污染 store.once 缓存");

      fs.rmSync(promptFile, { force: true });
      const entryOffEffects = await app.bot.onPersonalWebTrigger(
        {
          trigger_kind: "self_mention",
          prompt: "查一下进度",
          raw_text: "@李迎忠 查一下进度",
          conv: "pw_chat:dm-self",
          conv_name: "私聊：本人",
          conversation_kind: "dm",
          chat_id: "dm-self",
          message_id: "msg-entry-off",
          root_id: "msg-entry-off",
          actor_id: "owner-1",
          actor_name: "李迎忠",
          is_me: true,
        },
        { signal: new AbortController().signal, attempt: 1 },
      );
      assert.deepEqual(entryOffEffects, [], "agent_trigger 关闭时入口直接跳过");
      assert.equal(fs.existsSync(promptFile), false);
      app.cfg.context.personal_web.agent_trigger = true;

      // 9) M5 回归：loadRecentContext 刚从网关学到被排除/静音的会话真名 -> 调用 Agent 前立即中止，不执行 harness 写副作用也不写 store.once
      fs.rmSync(promptFile, { force: true });
      const lateDeniedEffects = await app.bot.onPersonalWebTrigger(
        {
          trigger_kind: "self_mention",
          prompt: "帮我改一下配置",
          raw_text: "@李迎忠 帮我改一下配置",
          conv: "pw_chat:chat-late-denied",
          conv_name: "群聊(denied)",
          conversation_kind: "group",
          chat_id: "chat-late-denied",
          message_id: "msg-late-denied",
          root_id: "msg-late-denied",
          actor_id: "owner-1",
          actor_name: "李迎忠",
          is_me: true,
        },
        { signal: new AbortController().signal, attempt: 1 },
        {
          isChatDenied: (cid, name) => app.ext.context?.isPersonalWebChatDenied?.(cid, name) ?? false,
          loadRecentContext: async () => {
            // 模拟 readRecentContext 从网关发现该会话实为被排除的「敏感群」并缓存了 chat_name
            ctxSvc.store.setPwAlias("chat_name", "chat-late-denied", "敏感群");
            return "";
          },
        },
      );
      assert.deepEqual(lateDeniedEffects, [], "loadRecentContext 学到黑名单会话后不得入队 pw.reply");
      assert.equal(fs.existsSync(promptFile), false, "loadRecentContext 学到黑名单会话后不得调用 harness 产生副作用");
      assert.equal(app.store.get("op.pw.agent.reply.msg-late-denied"), undefined, "黑名单拦截不得写入 store.once 缓存");
    } finally {
      app.store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("inspectPersonalWebGateway warns when agent_trigger=true while send_replies=false", async () => {
    const dir = makeTmp("pa-pw-trigger-doctor-");
    const gwDir = path.join(dir, "gw");
    fs.mkdirSync(gwDir, { recursive: true });
    const sockPath = path.join(gwDir, "gateway.sock");
    const gwCfgPath = path.join(gwDir, "gateway.yaml");
    fs.writeFileSync(
      gwCfgPath,
      YAML.stringify({
        data_dir: gwDir,
        listen: { socket: sockPath, socket_mode: "0600" },
        allow_reply: false,
      }),
    );
    const prevKey = process.env.FEISHU_GW_KEY;
    const gwCfg = loadGatewayConfig(gwCfgPath);
    const gwStore = new GatewayStore(gwCfg.dataDir);
    const gwSvc = new FeishuGatewayService(gwCfg, gwStore);
    process.env.FEISHU_GW_KEY = "test-pw-agent-doctor-key";
    gwSvc.loginStore.save({
      owner_id: "owner-1",
      owner_name: "李迎忠",
      cookies: [{ name: "session", value: "s1", domain: "feishu.cn", path: "/" }],
    });
    const tokens = gwStore.resolveTokens();
    const server = await startGatewayServer(gwCfg, gwSvc, tokens);
    const app = makeApp(dir, { agent_trigger: true, send_replies: false });
    app.cfg.context.personal_web.gateway_socket = sockPath;
    try {
      const inspected = await inspectPersonalWebGateway(app, {
        env: { TEST_PW_AGENT_READ_TOKEN: tokens.readToken },
      });
      assert.equal(inspected.personalWeb.status, "warn");
      assert.match(inspected.personalWeb.detail, /agent_trigger/);
      assert.match(inspected.personalWeb.fix, /web-setup --with-reply/);
    } finally {
      await gwSvc.stop();
      await server.stop();
      gwStore.close();
      app.store.db.close();
      if (prevKey === undefined) delete process.env.FEISHU_GW_KEY;
      else process.env.FEISHU_GW_KEY = prevKey;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
