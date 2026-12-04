import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import YAML from "yaml";
import { loadConfig } from "../src/config.ts";
import {
  chatReplyCard,
  MAX_CHAT_CARD_BYTES,
  parseReviewMeta,
  splitCardBody,
  writeChatOverflowAttachment,
} from "../src/delivery/chat-cards.ts";
import { getDeliveryBot } from "../src/delivery/index.ts";
import { upsertCard } from "../src/effects.ts";
import { createApp } from "../src/modules.ts";

function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeHarness(dir: string, replyText: string): string {
  const script = path.join(dir, "fake-harness.mjs");
  fs.writeFileSync(
    script,
    `#!/usr/bin/env node
import fs from "node:fs";
fs.readFileSync(0, "utf8");
process.stdout.write(${JSON.stringify(replyText)});
`,
    { mode: 0o755 },
  );
  return script;
}

describe("chat-cards: Schema 2.0 beautified cards, budget, thread reply, and bot/pw delivery", () => {
  it("parseReviewMeta extracts verdict and counts and strips HTML comment", () => {
    const raw = `### 总体判定\n建议修改\n\n<!-- review_meta: {"verdict":"changes","high":1,"medium":2,"low":3} -->`;
    const parsed = parseReviewMeta(raw);
    assert.deepEqual(parsed.meta, { verdict: "changes", high: 1, medium: 2, low: 3 });
    assert.doesNotMatch(parsed.cleanText, /review_meta/);
    assert.match(parsed.cleanText, /总体判定/);

    const approve = parseReviewMeta(`看起来没问题。\n<!-- review_meta: {"verdict":"approve","high":0,"medium":0,"low":0} -->`);
    assert.deepEqual(approve.meta, { verdict: "approve", high: 0, medium: 0, low: 0 });

    const broken = parseReviewMeta(`正文\n<!-- review_meta: {bad json} -->`);
    assert.equal(broken.meta, undefined);
    assert.equal(broken.cleanText, "正文");
  });

  it("splitCardBody folds only matched secondary section while preserving subsequent headings (e.g. 修复建议) in primary, and keeps brain flat", () => {
    const longReport = `### 根因结论\n${"定位到连接池耗尽。".repeat(30)}\n\n### 证据链路\n${"堆栈行 1：timeout at db.ts:42\n".repeat(30)}\n\n### 修复建议\n- 调大连接池上限并确保 finally 归还连接`;
    const splitDebug = splitCardBody(longReport, "debug");
    assert.ok(splitDebug.collapsed && splitDebug.collapsedTitle === "证据链路");
    assert.match(splitDebug.primary, /根因结论/);
    assert.match(splitDebug.primary, /修复建议[\s\S]*finally 归还连接/, "后续 ### 修复建议必须保留在首屏 primary 中");
    assert.doesNotMatch(splitDebug.primary, /堆栈行/);

    // 仅折叠区超出 MAX_COLLAPSED_BYTES（4.5 KB）但总长 < 11 KB 时也必须返回 truncated=true 触发附件补发
    const collapsedOverflow = `### 根因结论\n简短结论。${"说明".repeat(40)}\n\n### 证据链路\n${"a".repeat(6_000)}`;
    const cardRes = chatReplyCard({
      cardKey: "chat:bot_col_ov",
      role: "debug",
      status: "done",
      title: "折叠区截断回归",
      body: collapsedOverflow,
    });
    assert.equal(cardRes.truncated, true, "折叠区被截断时必须标记 truncated=true");

    const splitBrain = splitCardBody(longReport, "brain");
    assert.equal(splitBrain.collapsed, undefined);
  });

  it("chatReplyCard renders all visual themes and enforces 20 KB hard budget", () => {
    const running = chatReplyCard({
      cardKey: "chat:bot_1",
      role: "debug",
      status: "running",
      title: "排查 502",
      harness: "claude",
    });
    assert.equal((running.card.header as { template: string }).template, "blue");
    assert.doesNotMatch(JSON.stringify(running.card), /开启新话题/);

    const brain = chatReplyCard({
      cardKey: "chat:bot_2",
      sessionKey: "bot:owner",
      role: "brain",
      status: "done",
      title: "方案讨论",
      harness: "claude",
      turns: 3,
      elapsedMs: 1200,
      resumed: true,
      body: "建议采用单轨架构。",
    });
    assert.equal((brain.card.header as { template: string }).template, "wathet");
    assert.match(JSON.stringify(brain.card), /第 3 轮/);
    assert.match(JSON.stringify(brain.card), /chat\.reset_session/);

    const debug = chatReplyCard({
      cardKey: "chat:bot_3",
      sessionKey: "bot:owner",
      role: "debug",
      status: "done",
      title: "连接池超时",
      body: "### 根因结论\n未归还连接",
      devHandoff: { summary: "修复连接泄漏", description: "详见排查", repo: "api" },
      canCreateDev: true,
    });
    assert.equal((debug.card.header as { template: string }).template, "purple");
    assert.match(JSON.stringify(debug.card), /转 \/dev 修复/);
    assert.match(JSON.stringify(debug.card), /"task_kind":"dev"/);

    const revApprove = chatReplyCard({
      cardKey: "chat:bot_4",
      role: "reviewer",
      status: "done",
      title: "PR #1",
      body: "通过",
      reviewMeta: { verdict: "approve", high: 0, medium: 0, low: 0 },
    });
    assert.equal((revApprove.card.header as { template: string }).template, "green");

    const revWarn = chatReplyCard({
      cardKey: "chat:bot_5",
      role: "reviewer",
      status: "done",
      title: "PR #2",
      body: "有中风险",
      reviewMeta: { verdict: "changes", high: 0, medium: 2, low: 1 },
    });
    assert.equal((revWarn.card.header as { template: string }).template, "orange");

    const revSevere = chatReplyCard({
      cardKey: "chat:bot_6",
      role: "reviewer",
      status: "done",
      title: "PR #3",
      body: "有高危漏洞",
      reviewMeta: { verdict: "changes", high: 1, medium: 0, low: 0 },
    });
    assert.equal((revSevere.card.header as { template: string }).template, "red");

    const reset = chatReplyCard({ cardKey: "chat:bot_7", role: "brain", status: "reset", title: "已开启新话题" });
    assert.equal((reset.card.header as { template: string }).template, "turquoise");

    // 50 KB 超长正文必须被压在 20 KB 以内并标记 truncated=true
    const hugeBody = "### 根因结论\n" + "这是一段非常详细的排查日志与上下文信息，包含多字节中文字符。".repeat(1200);
    const huge = chatReplyCard({
      cardKey: "chat:bot_huge",
      sessionKey: "bot:owner",
      role: "debug",
      status: "done",
      title: "超长报告",
      body: hugeBody,
      canCreateDev: true,
      devHandoff: { summary: "修复超长问题", description: hugeBody },
    });
    assert.equal(huge.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(huge.card), "utf8") <= MAX_CHAT_CARD_BYTES);

    const dir = makeTmp("pa-chat-att-");
    try {
      const att = writeChatOverflowAttachment(dir, "chat:bot_huge", hugeBody);
      assert.ok(att.relPath.startsWith("attachments/"));
      assert.equal(fs.readFileSync(path.join(dir, att.relPath), "utf8"), hugeBody);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("upsertCard supports replyTo + replyInThread, patches in place, and falls back to messages-send on reply failure", async () => {
    const dir = makeTmp("pa-upsert-card-");
    const cfgPath = path.join(dir, "config.yaml");
    fs.writeFileSync(
      cfgPath,
      YAML.stringify({
        config_version: 2,
        data_dir: dir,
        owner: { open_id: "ou_owner" },
        cards: { enabled: false },
        context: { enabled: false },
        delivery: { enabled: false },
        bins: { lark: path.resolve("test/stubs/lark-cli"), acpx: path.resolve("test/stubs/acpx") },
        harnesses: { brain: { type: "doubao-cli", cmd: "echo" } },
        roles: { brain: "brain" },
      }),
    );
    const app = createApp(loadConfig(cfgPath));
    const calls: string[][] = [];
    let failReply = false;
    app.lark.run = async (args: string[]) => {
      calls.push(args);
      if (args[1] === "+messages-reply" && failReply) throw new Error("reply unsupported");
      return { data: { message_id: `om_card_${calls.length}` } };
    };
    try {
      // 1) 话题回复首次发送走 im +messages-reply --reply-in-thread --msg-type interactive
      const id1 = await upsertCard(app.lark, app.store, "ou_owner", "chat:t1", { schema: "2.0" }, { replyTo: "om_root", replyInThread: true });
      assert.equal(id1, "om_card_1");
      assert.equal(calls[0][1], "+messages-reply");
      assert.ok(calls[0].includes("--reply-in-thread"));

      // 2) 同 key 二次更新走原地 patch
      const id2 = await upsertCard(app.lark, app.store, "ou_owner", "chat:t1", { schema: "2.0", v: 2 }, { replyTo: "om_root", replyInThread: true });
      assert.equal(id2, "om_card_1");
      assert.equal(calls[1][2], "patch");

      // 3) +messages-reply 失败时自动回退到 +messages-send
      failReply = true;
      const id3 = await upsertCard(app.lark, app.store, "ou_owner", "chat:t2", { schema: "2.0" }, { replyTo: "om_gone", replyInThread: true });
      assert.equal(id3, "om_card_4");
      assert.equal(calls[2][1], "+messages-reply");
      assert.equal(calls[3][1], "+messages-send");
    } finally {
      app.store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("BotHandler.onMessage delivers placeholder -> patched beautified cards (and degrades to text if card send fails); PW /review sends card to owner DM", async () => {
    const dir = makeTmp("pa-chat-cards-e2e-");
    const reviewBody = `### 总体判定\n发现 1 个高危问题。\n\n### 阻塞与高危问题\n- SQL 拼接风险\n\n<!-- review_meta: {"verdict":"changes","high":1,"medium":0,"low":0} -->`;
    const script = makeFakeHarness(dir, reviewBody);
    const cfgPath = path.join(dir, "config.yaml");
    fs.writeFileSync(
      cfgPath,
      YAML.stringify({
        config_version: 2,
        data_dir: dir,
        owner: { open_id: "ou_owner" },
        cards: { enabled: true },
        context: { enabled: false },
        delivery: {
          enabled: true,
          chat_session: { enabled: true, card_reply: true },
          gateway: { enabled: true, gateway_socket: path.join(dir, "gw.sock"), agent_trigger: true, send_replies: false },
        },
        bins: { lark: path.resolve("test/stubs/lark-cli"), acpx: path.resolve("test/stubs/acpx") },
        harnesses: { brain: { type: "doubao-cli", cmd: script } },
        roles: { brain: "brain", debug: "brain", reviewer: "brain" },
      }),
    );
    const app = createApp(loadConfig(cfgPath));
    const cardOps: Array<{ op: string; args: string[]; content?: Record<string, unknown> }> = [];
    const fallbackNotifies: string[] = [];
    let failCardOps = false;
    app.lark.addReaction = async () => "rx_1";
    app.lark.deleteReaction = async () => undefined;
    app.lark.notifyOwner = async (md: string) => {
      fallbackNotifies.push(md);
    };
    app.lark.run = async (args: string[], opts?: { input?: string }) => {
      if (failCardOps) throw new Error("card api down");
      const op = args[1] === "messages" ? args[2] : args[1];
      let content: Record<string, unknown> | undefined;
      if (opts?.input) {
        content = JSON.parse(opts.input) as Record<string, unknown>;
      } else {
        const dIdx = args.indexOf("--data");
        if (dIdx >= 0) {
          const d = JSON.parse(args[dIdx + 1]) as { content?: string };
          if (d.content) content = JSON.parse(d.content) as Record<string, unknown>;
        }
      }
      cardOps.push({ op, args, content });
      return { data: { message_id: `om_c_${cardOps.length}` } };
    };

    try {
      const bot = getDeliveryBot(app)!;
      // 1) 机器人私聊 /review → 先发蓝卡占位（running），完成后原地 patch 为红卡（high: 1）+ 含转 /dev 修复按钮
      await bot.onMessage(
        { sender_id: "ou_owner", chat_type: "p2p", chat_id: "oc_dm", message_id: "om_rev1", content: "/review src/sql.ts repo: api" },
        { signal: new AbortController().signal, attempt: 1 },
      );
      assert.equal(cardOps.length, 2, "应先发占位卡，再原地 patch 最终结果卡");
      assert.equal(cardOps[0].op, "+messages-send");
      assert.equal((cardOps[0].content?.header as { template: string }).template, "blue");
      assert.equal(cardOps[1].op, "patch");
      assert.equal((cardOps[1].content?.header as { template: string }).template, "red");
      assert.match(JSON.stringify(cardOps[1].content), /按审查转 \/dev 修复/);
      assert.equal(fallbackNotifies.length, 0);

      // 2) 卡片发送失败时自动降级为纯文本回复
      failCardOps = true;
      await bot.onMessage(
        { sender_id: "ou_owner", chat_type: "p2p", chat_id: "oc_dm", message_id: "om_fallback1", content: "/help" },
        { signal: new AbortController().signal, attempt: 1 },
      );
      assert.equal(fallbackNotifies.length, 1);
      assert.match(fallbackNotifies[0], /可用指令/);
      failCardOps = false;

      // 3) 个人 Web 外部群触发 /review（即使 send_replies=false）→ 向主人机器人私聊返回 card.upsert effect，绝不发 pw.reply 到外部群
      const fx = await bot.onPersonalWebTrigger(
        {
          trigger_kind: "command",
          prompt: "/review src/sql.ts repo: api",
          raw_text: "/review src/sql.ts repo: api",
          conv: "pw_chat:grp_ext",
          conv_name: "跨部门项目群",
          conversation_kind: "group",
          chat_id: "grp_ext",
          message_id: "pw_rev_1",
          root_id: "pw_rev_1",
          actor_id: "owner-1",
          actor_name: "李迎忠",
          is_me: true,
        },
        { signal: new AbortController().signal, attempt: 1 },
      );
      assert.equal(fx.some((e) => e.op === "pw.reply"), false, "绝不向外部群发 pw.reply");
      const cardFx = fx.find((e) => e.op === "card.upsert");
      assert.ok(cardFx, "应返回 card.upsert effect 发往主人私聊");
      assert.match(JSON.stringify(cardFx), /来自群「跨部门项目群」/);
      assert.match(JSON.stringify(cardFx), /按审查转 \/dev 修复/);
      assert.match(JSON.stringify(cardFx), /<untrusted_context>/, "devHandoff 必须把模型输出包裹在 untrusted_context 中防注入");

      // MEDIUM-2 回归：PW /debug 空正文且无背景时不发卡（不留下永久 ⏳）；若已发过占位卡后发生 attempt > 1 中断则原地 patch 为已中断卡
      const opsBeforeEmpty = cardOps.length;
      const fxEmpty = await bot.onPersonalWebTrigger(
        {
          trigger_kind: "command",
          prompt: "/debug",
          raw_text: "/debug",
          conv: "pw_chat:grp_ext",
          conv_name: "跨部门项目群",
          conversation_kind: "group",
          chat_id: "grp_ext",
          message_id: "pw_dbg_empty",
          root_id: "pw_dbg_empty",
          actor_id: "owner-1",
          is_me: true,
        },
        { signal: new AbortController().signal, attempt: 1 },
        { loadRecentContext: async () => "" },
      );
      assert.equal(cardOps.length, opsBeforeEmpty, "空参 /debug 不应发出 ⏳ 占位卡");
      assert.equal(fxEmpty[0]?.op, "notify");

      app.store.set("card.msg.chat:pw_pw_dbg_crash", "om_stuck_placeholder");
      const fxCrash = await bot.onPersonalWebTrigger(
        {
          trigger_kind: "command",
          prompt: "/debug 查崩溃",
          raw_text: "/debug 查崩溃",
          conv: "pw_chat:grp_ext",
          conv_name: "跨部门项目群",
          conversation_kind: "group",
          chat_id: "grp_ext",
          message_id: "pw_dbg_crash",
          root_id: "pw_dbg_crash",
          actor_id: "owner-1",
          is_me: true,
        },
        { signal: new AbortController().signal, attempt: 2 },
      );
      assert.equal(fxCrash[0]?.op, "card.upsert", "已有占位卡在 attempt > 1 恢复时必须原地 patch 覆盖 ⏳");
      assert.match(JSON.stringify(fxCrash[0]), /已中断/);
    } finally {
      app.store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
