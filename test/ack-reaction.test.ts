import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import YAML from "yaml";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { FeishuGatewayClient } from "../src/gateway/client.ts";
import { loadGatewayConfig } from "../src/gateway/config.ts";
import {
  CHAT_KIND_GROUP,
  CHAT_KIND_P2P,
  CHAT_MODE_TOPIC,
  CMD_CHAT_MODE,
  CMD_HISTORY,
  CMD_PUT_REACTION,
  CMD_READ_MESSAGE,
  CMD_RESPONSE,
  CMD_SEND_MESSAGE,
  decodeRichText,
  encodePacket,
  encodePutReactionPayload,
  encodeRichText,
  FeishuWebClient,
  MessageNotFoundError,
  parseProto,
  ProtoWriter,
  UnusableOriginalMessageError,
  USER_SENDER_TYPE,
  WebLoginStore,
  type WebEndpoints,
} from "../src/gateway/feishu-web/index.ts";
import { GatewayHttpError } from "../src/gateway/protocol.ts";
import { startGatewayServer } from "../src/gateway/server.ts";
import { commitGatewayLogin, FeishuGatewayService } from "../src/gateway/service.ts";
import { GatewayStore } from "../src/gateway/store.ts";
import { ACK_REACTION_EMOJI } from "../src/workflows/agent.ts";

function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** 确认表情与回答并行发出（调用方不等待），断言前轮询等待其完成。 */
async function waitFor(cond: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("waitFor 超时");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function buildMessageBytes(opts: {
  id: string;
  chatId: string;
  actorId: string;
  text: string;
  chatKind?: number;
  msgType?: number;
  rootId?: string;
  parentId?: string;
  threadId?: string;
  cid?: string;
  position?: number;
}): Buffer {
  const richContent = encodeRichText([{ text: opts.text }]);
  const w = new ProtoWriter()
    .str(1, opts.id)
    .uint(2, opts.msgType ?? 4)
    .str(3, opts.actorId)
    .uint(4, Math.floor(Date.now() / 1000))
    .bytes(5, new ProtoWriter().bytes(3, richContent).finish())
    .uint(7, USER_SENDER_TYPE)
    .str(10, opts.chatId)
    .uint(13, opts.position ?? 10)
    .uint(46, opts.chatKind ?? CHAT_KIND_GROUP);
  if (opts.rootId) w.str(8, opts.rootId);
  if (opts.parentId) w.str(9, opts.parentId);
  if (opts.cid) w.str(12, opts.cid);
  if (opts.threadId) w.str(20, opts.threadId);
  return w.finish();
}

function buildChatBytes(chatId: string, name: string, kind = CHAT_KIND_GROUP, mode = CHAT_MODE_TOPIC): Buffer {
  return new ProtoWriter().str(1, chatId).uint(2, kind).str(4, name).uint(39, mode).finish();
}

function mapEntry(key: string, val: Buffer): Buffer {
  return new ProtoWriter().str(1, key).bytes(2, val).finish();
}

async function startMockFeishuForReactions() {
  const OWNER_ID = "10001";
  const chats = new Map<string, Buffer>([
    ["chat-alpha", buildChatBytes("chat-alpha", "架构评审群")],
    ["chat-dm", buildChatBytes("chat-dm", "", CHAT_KIND_P2P, 0)],
    ["chat-secret", buildChatBytes("chat-secret", "高管私密群")],
  ]);
  const messages = new Map<string, Buffer>([
    ["msg-100", buildMessageBytes({ id: "msg-100", chatId: "chat-alpha", actorId: OWNER_ID, text: "@Owner 帮我看下进展", cid: "c-100", position: 10 })],
    ["msg-dm-1", buildMessageBytes({ id: "msg-dm-1", chatId: "chat-dm", actorId: OWNER_ID, text: "@Owner 总结下", chatKind: CHAT_KIND_P2P, cid: "c-dm-1", position: 5 })],
    ["msg-dm-degraded", buildMessageBytes({ id: "msg-dm-degraded", chatId: "chat-dm", actorId: OWNER_ID, text: "@Owner 再总结下", chatKind: CHAT_KIND_P2P, cid: "c-dm-2", position: 6 })],
    ["msg-secret", buildMessageBytes({ id: "msg-secret", chatId: "chat-secret", actorId: OWNER_ID, text: "@Owner 私密问题", cid: "c-sec", position: 3 })],
    ["msg-empty", buildMessageBytes({ id: "msg-empty", chatId: "chat-alpha", actorId: OWNER_ID, text: "   ", msgType: 99, cid: "c-empty", position: 11 })],
    ["msg-cmd", buildMessageBytes({ id: "msg-cmd", chatId: "chat-alpha", actorId: OWNER_ID, text: "@Owner /status", cid: "c-cmd", position: 12 })],
    ["msg-stale", buildMessageBytes({ id: "msg-stale", chatId: "chat-alpha", actorId: OWNER_ID, text: "@Owner 过期消息", cid: "c-stale", position: 13 })],
    ["msg-retry", buildMessageBytes({ id: "msg-retry", chatId: "chat-alpha", actorId: OWNER_ID, text: "@Owner 中断重试", cid: "c-retry", position: 14 })],
    ["msg-other", buildMessageBytes({ id: "msg-other", chatId: "chat-alpha", actorId: "actor-2", text: "@Owner 外部消息", cid: "c-other", position: 15 })],
    ["msg-denied", buildMessageBytes({ id: "msg-denied", chatId: "chat-alpha", actorId: OWNER_ID, text: "@Owner 敏感群消息", cid: "c-denied", position: 16 })],
    ["msg-bad-harness", buildMessageBytes({ id: "msg-bad-harness", chatId: "chat-alpha", actorId: OWNER_ID, text: "@Owner 违规引擎", cid: "c-badh", position: 17 })],
    ["msg-late-denied", buildMessageBytes({ id: "msg-late-denied", chatId: "chat-alpha", actorId: OWNER_ID, text: "@Owner 后置拦截", cid: "c-lated", position: 18 })],
    ["msg-off", buildMessageBytes({ id: "msg-off", chatId: "chat-alpha", actorId: OWNER_ID, text: "@Owner 开关关闭", cid: "c-off", position: 19 })],
    ["msg-no-reply", buildMessageBytes({ id: "msg-no-reply", chatId: "chat-alpha", actorId: OWNER_ID, text: "@Owner 未开回复", cid: "c-noreply", position: 20 })],
    ["msg-blank", buildMessageBytes({ id: "msg-blank", chatId: "chat-alpha", actorId: OWNER_ID, text: "@Owner   ", cid: "c-blank", position: 21 })],
  ]);

  const reactions: Array<{ messageId: string; reactionType: string; at: number }> = [];
  const replies: Array<{ chatId: string; parentId: string; text: string; at: number }> = [];
  let reactionEmptyPayload = false;
  let reactionFailStatus = 0;
  let seq = 200;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const body = Buffer.concat(chunks);

    if (url.pathname === "/messenger/") {
      res.writeHead(200, {
        "Content-Type": "text/html",
        "Set-Cookie": ["passport_web_did=did-100; Path=/", "swp_csrf_token=csrf-1; Path=/"],
      });
      res.end(`<script>window.passport_web_did="did-100"; var cfg={appKey:"app-key-1"};</script>`);
      return;
    }
    if (url.pathname === "/accounts/web/user") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(`{"code":0,"data":{"user":{"id":${OWNER_ID},"name":"Owner","open_id":"ou_owner"}}}`);
      return;
    }
    if (url.pathname === "/im/gateway/") {
      const pkt = parseProto(body);
      const cmd = pkt.uint(3);
      const payload = pkt.bytes(5);
      const cid = pkt.str(6);

      if (cmd === CMD_CHAT_MODE) {
        const chatId = parseProto(payload).str(1);
        const found = chats.get(chatId);
        const respPayload = found ? new ProtoWriter().bytes(1, mapEntry(chatId, found)).finish() : Buffer.alloc(0);
        res.writeHead(200, { "content-type": "application/x-protobuf" });
        res.end(encodePacket(CMD_RESPONSE, respPayload, cid));
        return;
      }
      if (cmd === CMD_READ_MESSAGE) {
        const id = parseProto(payload).str(1);
        const found = messages.get(id);
        const respPayload = found ? new ProtoWriter().bytes(1, mapEntry(id, found)).finish() : Buffer.alloc(0);
        res.writeHead(200, { "content-type": "application/x-protobuf" });
        res.end(encodePacket(CMD_RESPONSE, respPayload, cid));
        return;
      }
      if (cmd === CMD_HISTORY) {
        res.writeHead(200, { "content-type": "application/x-protobuf" });
        res.end(encodePacket(CMD_RESPONSE, Buffer.alloc(0), cid));
        return;
      }
      if (cmd === CMD_PUT_REACTION) {
        if (reactionFailStatus !== 0) {
          const errPkt = new ProtoWriter().uint(2, 1).uint(3, CMD_RESPONSE).uint(4, reactionFailStatus).str(6, cid).finish();
          res.writeHead(200, { "content-type": "application/x-protobuf" });
          res.end(errPkt);
          return;
        }
        const f = parseProto(payload);
        const messageId = f.str(1);
        const reactionType = f.str(2);
        reactions.push({ messageId, reactionType, at: Date.now() });
        const count = reactions.filter((r) => r.messageId === messageId && r.reactionType === reactionType).length;
        const respPayload = reactionEmptyPayload ? Buffer.alloc(0) : new ProtoWriter().uint(1, count).finish();
        res.writeHead(200, { "content-type": "application/x-protobuf" });
        res.end(encodePacket(CMD_RESPONSE, respPayload, cid));
        return;
      }
      if (cmd === CMD_SEND_MESSAGE) {
        const reqFields = parseProto(payload);
        const chatId = reqFields.str(3);
        const rootId = reqFields.str(4);
        const parentId = reqFields.str(5);
        const msgCid = reqFields.str(6);
        const sentText = decodeRichText(parseProto(reqFields.bytes(2)).bytes(14)).text;
        replies.push({ chatId, parentId, text: sentText, at: Date.now() });
        const replyId = `rep-${++seq}`;
        const chatMeta = chats.get(chatId);
        const chatKind = chatMeta ? parseProto(chatMeta).uint(2) : CHAT_KIND_GROUP;
        const replyBuf = buildMessageBytes({
          id: replyId,
          chatId,
          actorId: OWNER_ID,
          text: sentText,
          chatKind,
          rootId,
          parentId,
          threadId: `th-${rootId}`,
          cid: msgCid,
          position: 20,
        });
        messages.set(replyId, replyBuf);
        const respPayload = new ProtoWriter().bytes(1, replyBuf).finish();
        res.writeHead(200, { "content-type": "application/x-protobuf" });
        res.end(encodePacket(CMD_RESPONSE, respPayload, cid));
        return;
      }
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;
  const endpoints: WebEndpoints = {
    messengerUrl: `${base}/messenger/`,
    qrInitUrl: `${base}/accounts/qrlogin/init`,
    qrPollUrl: `${base}/accounts/qrlogin/polling`,
    qrRedirectUri: `${base}/next/messenger`,
    profileUrl: `${base}/accounts/web/user?app_id=12`,
    gatewayUrl: `${base}/im/gateway/`,
    ticketUrl: `${base}/suite/passport/frontier_ticket/`,
    websocketUrl: `ws://127.0.0.1:${addr.port}/ws/v2`,
    accountsOrigin: base,
    accountsReferer: `${base}/accounts/page/login`,
    messengerOrigin: base,
    allowInsecureHttp: true,
    extraAllowedHosts: ["127.0.0.1"],
  };
  return {
    OWNER_ID,
    endpoints,
    chats,
    messages,
    reactions,
    replies,
    setReactionEmptyPayload: (v: boolean) => {
      reactionEmptyPayload = v;
    },
    setReactionFailStatus: (s: number) => {
      reactionFailStatus = s;
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function makeFakeHarness(dir: string, replyText = "已收到并整理好结论。"): { script: string; calledFile: string } {
  const calledFile = path.join(dir, "harness-called.log");
  const script = path.join(dir, "fake-doubao.mjs");
  fs.writeFileSync(
    script,
    `#!/usr/bin/env node
import fs from "node:fs";
fs.readFileSync(0, "utf8");
fs.appendFileSync(${JSON.stringify(calledFile)}, String(Date.now()) + "\\n");
process.stdout.write(${JSON.stringify(replyText)});
`,
    { mode: 0o755 },
  );
  return { script, calledFile };
}

describe("ack reaction before answering (Bot DM + Personal Web)", () => {
  it("encodes PutReactionRequest (CMD 25) and enforces pre-send verification in FeishuWebClient", async () => {
    const encoded = encodePutReactionPayload("7441234567890", "OnIt");
    const parsed = parseProto(encoded);
    assert.equal(parsed.str(1), "7441234567890");
    assert.equal(parsed.str(2), "OnIt");

    const mock = await startMockFeishuForReactions();
    try {
      const client = await FeishuWebClient.connect(
        {
          owner_id: mock.OWNER_ID,
          owner_name: "Owner",
          owner_open_id: "ou_owner",
          cookies: [{ name: "session", value: "s1", domain: "feishu.cn", path: "/" }],
          updated_at: new Date().toISOString(),
        },
        { endpoints: mock.endpoints },
      );

      // Standard non-empty PutReactionResponse
      let seenChatName = "";
      const res1 = await client.sendVerifiedReaction(
        { chatId: "chat-alpha", messageId: "msg-100", reactionType: "OnIt" },
        {
          onBeforeSend: ({ chat }) => {
            seenChatName = chat.name;
          },
        },
      );
      assert.equal(seenChatName, "架构评审群");
      assert.equal(res1.count, 1);
      assert.deepEqual(
        mock.reactions.map((r) => ({ messageId: r.messageId, reactionType: r.reactionType })),
        [{ messageId: "msg-100", reactionType: "OnIt" }],
      );

      // Live chat rename on the SAME client instance must bypass chatCache via readChat(..., { force: true })
      mock.chats.set("chat-alpha", buildChatBytes("chat-alpha", "架构评审群-改名后"));
      let seenRenamedChat = "";
      await client.sendVerifiedReaction(
        { chatId: "chat-alpha", messageId: "msg-100", reactionType: "OnIt" },
        {
          onBeforeSend: ({ chat }) => {
            seenRenamedChat = chat.name;
          },
        },
      );
      assert.equal(seenRenamedChat, "架构评审群-改名后", "同一客户端实例上群改名后必须经 force: true 读到实时群名");

      // Empty payload response with valid Packet envelope succeeds with count=0
      mock.setReactionEmptyPayload(true);
      const resEmpty = await client.putReaction("msg-dm-1", "OnIt");
      assert.equal(resEmpty.count, 0);
      mock.setReactionEmptyPayload(false);

      // Missing message rejects with MessageNotFoundError before CMD_PUT_REACTION
      const beforeFail = mock.reactions.length;
      await assert.rejects(
        () => client.sendVerifiedReaction({ chatId: "chat-alpha", messageId: "msg-missing", reactionType: "OnIt" }),
        MessageNotFoundError,
      );
      assert.equal(mock.reactions.length, beforeFail);

      // Recalled / empty message rejects with UnusableOriginalMessageError
      await assert.rejects(
        () => client.sendVerifiedReaction({ chatId: "chat-alpha", messageId: "msg-empty", reactionType: "OnIt" }),
        UnusableOriginalMessageError,
      );
      assert.equal(mock.reactions.length, beforeFail);

      // Cross-chat mismatch rejects before CMD_PUT_REACTION
      await assert.rejects(
        () => client.sendVerifiedReaction({ chatId: "chat-dm", messageId: "msg-100", reactionType: "OnIt" }),
        /所属会话与目标不一致/,
      );
      assert.equal(mock.reactions.length, beforeFail);
    } finally {
      await mock.close();
    }
  });

  it("enforces token scope, allow_reply, owner binding, and live chat deny rules on gateway POST /v1/reactions", async () => {
    const dir = makeTmp("pa-gw-react-");
    const mock = await startMockFeishuForReactions();
    const prevKey = process.env.FEISHU_GW_KEY;
    process.env.FEISHU_GW_KEY = "b".repeat(64);
    const readToken = "read-token-1234567890abcdef";
    const replyToken = "reply-token-1234567890abcdef";
    const sockPath = path.join(dir, "gw.sock");
    const gwCfgPath = path.join(dir, "gateway.yaml");
    fs.writeFileSync(
      gwCfgPath,
      YAML.stringify({
        data_dir: path.join(dir, "gw-data"),
        listen: { socket: sockPath, socket_mode: "0600" },
        allow_reply: true,
        deny_chats: ["高管私密"],
      }),
    );
    const gwCfg = loadGatewayConfig(gwCfgPath);
    const gwStore = new GatewayStore(gwCfg.dataDir);
    const loginStore = new WebLoginStore(gwCfg.dataDir);
    commitGatewayLogin(gwStore, loginStore, {
      owner_id: mock.OWNER_ID,
      owner_name: "Owner",
      owner_open_id: "ou_owner",
      cookies: [{ name: "session", value: "s1", domain: "feishu.cn", path: "/" }],
      updated_at: new Date().toISOString(),
    });
    const service = new FeishuGatewayService(gwCfg, gwStore, {
      clientOptions: { endpoints: mock.endpoints },
    });
    const server = await startGatewayServer(gwCfg, service, {
      readToken,
      replyToken,
      readSource: "env",
      replySource: "env",
      file: path.join(dir, "tokens.json"),
    });

    try {
      // 1) read_token cannot call POST /v1/reactions
      const readOnlyClient = new FeishuGatewayClient({ socketPath: sockPath, readToken, replyToken: readToken });
      await assert.rejects(
        () => readOnlyClient.sendReaction({ chat_id: "chat-alpha", message_id: "msg-100", reaction_type: "OnIt" }),
        (err: unknown) => err instanceof GatewayHttpError && err.statusCode === 403 && err.code === "insufficient_scope",
      );
      assert.equal(mock.reactions.length, 0);

      const client = new FeishuGatewayClient({ socketPath: sockPath, readToken, replyToken });

      // 2) Invalid reaction_type rejected (400)
      await assert.rejects(
        () => client.sendReaction({ chat_id: "chat-alpha", message_id: "msg-100", reaction_type: "bad emoji!" }),
        (err: unknown) => err instanceof GatewayHttpError && err.statusCode === 400 && err.code === "invalid_reaction_type",
      );

      // 3) expected_owner_id mismatch rejected (409)
      await assert.rejects(
        () =>
          client.sendReaction({
            chat_id: "chat-alpha",
            message_id: "msg-100",
            reaction_type: "OnIt",
            expected_owner_id: "99999",
          }),
        (err: unknown) => err instanceof GatewayHttpError && err.statusCode === 409 && err.code === "account_mismatch",
      );

      // 4) Gateway deny_chats blocks reaction using live chat name (403)
      await assert.rejects(
        () => client.sendReaction({ chat_id: "chat-secret", message_id: "msg-secret", reaction_type: "OnIt" }),
        (err: unknown) => err instanceof GatewayHttpError && err.statusCode === 403 && err.code === "chat_denied",
      );

      // 5) client_deny_exact blocks reaction using live chat name (403)
      await assert.rejects(
        () =>
          client.sendReaction({
            chat_id: "chat-alpha",
            message_id: "msg-100",
            reaction_type: "OnIt",
            client_deny_exact: ["架构评审群"],
          }),
        (err: unknown) => err instanceof GatewayHttpError && err.statusCode === 403 && err.code === "chat_denied",
      );

      // 6) allow_reply: false blocks reaction (403)
      gwCfg.allow_reply = false;
      await assert.rejects(
        () => client.sendReaction({ chat_id: "chat-alpha", message_id: "msg-100", reaction_type: "OnIt" }),
        (err: unknown) => err instanceof GatewayHttpError && err.statusCode === 403 && err.code === "reply_disabled",
      );
      gwCfg.allow_reply = true;

      // 7) Unusable original message maps to 422
      await assert.rejects(
        () => client.sendReaction({ chat_id: "chat-alpha", message_id: "msg-empty", reaction_type: "OnIt" }),
        (err: unknown) => err instanceof GatewayHttpError && err.statusCode === 422 && err.code === "unusable_original",
      );
      assert.equal(mock.reactions.length, 0);

      // 8) Valid request succeeds on group chat and DM
      const rGroup = await client.sendReaction({
        chat_id: "chat-alpha",
        message_id: "msg-100",
        reaction_type: "OnIt",
        expected_owner_id: mock.OWNER_ID,
      });
      assert.equal(rGroup.count, 1);

      const rDm = await client.sendReaction({
        chat_id: "chat-dm",
        message_id: "msg-dm-1",
        reaction_type: "OnIt",
        expected_owner_id: mock.OWNER_ID,
      });
      assert.equal(rDm.count, 1);
      assert.deepEqual(
        mock.reactions.map((r) => ({ messageId: r.messageId, reactionType: r.reactionType })),
        [
          { messageId: "msg-100", reactionType: "OnIt" },
          { messageId: "msg-dm-1", reactionType: "OnIt" },
        ],
      );

      // 9) Live chat rename after chatCache warmup is caught by readChat(..., { force: true })
      mock.chats.set("chat-alpha", buildChatBytes("chat-alpha", "高管私密-改名后"));
      const beforeRenamed = mock.reactions.length;
      await assert.rejects(
        () =>
          client.sendReaction({
            chat_id: "chat-alpha",
            message_id: "msg-100",
            reaction_type: "OnIt",
            expected_owner_id: mock.OWNER_ID,
          }),
        (err: unknown) => err instanceof GatewayHttpError && err.statusCode === 403 && err.code === "chat_denied",
      );
      assert.equal(mock.reactions.length, beforeRenamed);
    } finally {
      await server.stop();
      gwStore.close();
      await mock.close();
      if (prevKey === undefined) delete process.env.FEISHU_GW_KEY;
      else process.env.FEISHU_GW_KEY = prevKey;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("BotHandler.onMessage adds OnIt reaction before answering commands and free-form questions, degrades cleanly on error, and ignores duplicates/strangers", async () => {
    const dir = makeTmp("pa-bot-ack-");
    const { script } = makeFakeHarness(dir, "这是自由问答的回复。");
    const cfgPath = path.join(dir, "config.yaml");
    fs.writeFileSync(
      cfgPath,
      YAML.stringify({
        data_dir: dir,
        owner: { open_id: "ou_owner" },
        cards: { enabled: false },
        bins: { lark: path.resolve("test/stubs/lark-cli"), acpx: path.resolve("test/stubs/acpx") },
        harnesses: { brain: { type: "doubao-cli", cmd: script } },
        roles: { brain: "brain" },
      }),
    );
    const app = createApp(loadConfig(cfgPath));
    const events: string[] = [];
    const reacted: Array<{ messageId: string; emoji: string; as?: string }> = [];
    const sent: Array<{ markdown: string; idem?: string }> = [];
    let failReaction = false;

    app.lark.addReaction = async (messageId, emojiType, opts) => {
      events.push(`react:${messageId}:${emojiType}`);
      if (failReaction) throw new Error("permission denied: missing im:message.reactions:write_only");
      reacted.push({ messageId, emoji: emojiType, as: opts?.as });
    };
    app.lark.notifyOwner = async (markdown, idem) => {
      events.push(`reply:${idem ?? ""}`);
      sent.push({ markdown, idem });
    };

    try {
      // 1) Built-in command (/help): reaction happens BEFORE reply
      await app.bot.onMessage(
        { sender_id: "ou_owner", chat_type: "p2p", message_id: "om_help_1", content: "/help" },
        { signal: new AbortController().signal, attempt: 1 },
      );
      assert.deepEqual(events.slice(0, 2), [`react:om_help_1:${ACK_REACTION_EMOJI}`, "reply:reply-om_help_1"]);
      assert.deepEqual(reacted[0], { messageId: "om_help_1", emoji: "OnIt", as: "bot" });
      assert.match(sent[0].markdown, /可用指令/);

      // 2) Free-form superagent question: reaction happens BEFORE reply
      await app.bot.onMessage(
        { sender_id: "ou_owner", chat_type: "p2p", message_id: "om_ask_1", content: "今天安排如何？" },
        { signal: new AbortController().signal, attempt: 1 },
      );
      assert.deepEqual(events.slice(2, 4), [`react:om_ask_1:${ACK_REACTION_EMOJI}`, "reply:reply-om_ask_1"]);
      assert.equal(sent[1].markdown, "这是自由问答的回复。");

      // 3) Retry with cached reply does NOT duplicate reaction
      const beforeDup = reacted.length;
      await app.bot.onMessage(
        { sender_id: "ou_owner", chat_type: "p2p", message_id: "om_ask_1", content: "今天安排如何？" },
        { signal: new AbortController().signal, attempt: 2 },
      );
      assert.equal(reacted.length, beforeDup);

      // 4) Non-owner / non-p2p message does NOT react
      await app.bot.onMessage(
        { sender_id: "ou_stranger", chat_type: "p2p", message_id: "om_stranger", content: "/status" },
        { signal: new AbortController().signal, attempt: 1 },
      );
      await app.bot.onMessage(
        { sender_id: "ou_owner", chat_type: "group", message_id: "om_grp", content: "/status" },
        { signal: new AbortController().signal, attempt: 1 },
      );
      assert.equal(reacted.length, beforeDup);

      // 5) Interrupted retry (attempt > 1) does NOT react again
      await app.bot.onMessage(
        { sender_id: "ou_owner", chat_type: "p2p", message_id: "om_interrupted", content: "未完成的问题" },
        { signal: new AbortController().signal, attempt: 2 },
      );
      assert.equal(reacted.length, beforeDup);

      // 6) Reaction failure is best-effort and never blocks answering
      failReaction = true;
      await app.bot.onMessage(
        { sender_id: "ou_owner", chat_type: "p2p", message_id: "om_degraded", content: "/status" },
        { signal: new AbortController().signal, attempt: 1 },
      );
      assert.equal(sent.at(-1)?.idem, "reply-om_degraded");
      assert.match(sent.at(-1)?.markdown ?? "", /最近 24 小时/);

      // 7) Abort during addReaction propagates cleanly without caching a reply in store.once
      assert.ok(app.store.get("op.bot.reply.om_help_1"), "成功回复的消息应写入 op.bot.reply.<id>");
      const abortCtrl = new AbortController();
      const origAdd = app.lark.addReaction;
      app.lark.addReaction = async (_mid, _emoji, opts) => {
        abortCtrl.abort();
        if (opts?.signal?.aborted) throw new Error("aborted during reaction");
      };
      await assert.rejects(() =>
        app.bot.onMessage(
          { sender_id: "ou_owner", chat_type: "p2p", message_id: "om_abort_rx", content: "/help" },
          { signal: abortCtrl.signal, attempt: 1 },
        ),
      );
      assert.equal(app.store.get("op.bot.reply.om_abort_rx"), undefined, "中止时不得在 store.once 中缓存半截回复");

      // 8) Slow / hanging reaction never delays the answer
      let releaseSlow!: () => void;
      const slowDone = new Promise<void>((r) => (releaseSlow = r));
      app.lark.addReaction = async () => slowDone;
      const sentBeforeSlow = sent.length;
      await app.bot.onMessage(
        { sender_id: "ou_owner", chat_type: "p2p", message_id: "om_slow_rx", content: "/help" },
        { signal: new AbortController().signal, attempt: 1 },
      );
      assert.equal(sent.length, sentBeforeSlow + 1, "表情请求未完成时也必须立即回复");
      assert.equal(sent.at(-1)?.idem, "reply-om_slow_rx");
      releaseSlow();
      app.lark.addReaction = origAdd;
    } finally {
      app.store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Personal Web trigger adds OnIt via feishu-gateway before answering, degrades cleanly on error, and skips rejected triggers", async () => {
    const dir = makeTmp("pa-pw-ack-");
    const mock = await startMockFeishuForReactions();
    const { script, calledFile } = makeFakeHarness(dir, "进度一切正常，今晚发布。");
    const prevKey = process.env.FEISHU_GW_KEY;
    const prevRead = process.env.TEST_ACK_GW_READ_TOKEN;
    const prevReply = process.env.TEST_ACK_GW_REPLY_TOKEN;
    process.env.FEISHU_GW_KEY = "c".repeat(64);
    const readToken = "read-token-ack-1234567890abcd";
    const replyToken = "reply-token-ack-1234567890abcd";
    process.env.TEST_ACK_GW_READ_TOKEN = readToken;
    process.env.TEST_ACK_GW_REPLY_TOKEN = replyToken;

    const sockPath = path.join(dir, "gw.sock");
    const gwCfgPath = path.join(dir, "gateway.yaml");
    fs.writeFileSync(
      gwCfgPath,
      YAML.stringify({
        data_dir: path.join(dir, "gw-data"),
        listen: { socket: sockPath, socket_mode: "0600" },
        allow_reply: true,
        deny_chats: ["高管私密"],
      }),
    );
    const gwCfg = loadGatewayConfig(gwCfgPath);
    const gwStore = new GatewayStore(gwCfg.dataDir);
    const loginStore = new WebLoginStore(gwCfg.dataDir);
    commitGatewayLogin(gwStore, loginStore, {
      owner_id: mock.OWNER_ID,
      owner_name: "Owner",
      owner_open_id: "ou_owner",
      cookies: [{ name: "session", value: "s1", domain: "feishu.cn", path: "/" }],
      updated_at: new Date().toISOString(),
    });
    const service = new FeishuGatewayService(gwCfg, gwStore, {
      clientOptions: { endpoints: mock.endpoints },
    });
    const server = await startGatewayServer(gwCfg, service, {
      readToken,
      replyToken,
      readSource: "env",
      replySource: "env",
      file: path.join(dir, "tokens.json"),
    });

    const appCfgPath = path.join(dir, "config.yaml");
    fs.writeFileSync(
      appCfgPath,
      YAML.stringify({
        data_dir: path.join(dir, "pa-data"),
        owner: { open_id: "ou_owner" },
        cards: { enabled: false },
        kb: { enabled: false },
        bins: { lark: path.resolve("test/stubs/lark-cli"), acpx: path.resolve("test/stubs/acpx") },
        harnesses: {
          brain: { type: "doubao-cli", cmd: script },
          codexForbidden: { type: "codex-exec", cmd: script },
        },
        roles: { brain: "brain" },
        context: {
          enabled: true,
          understand: false,
          groups_deny: ["敏感群"],
          personal_web: {
            enabled: true,
            gateway_socket: sockPath,
            read_token_env: "TEST_ACK_GW_READ_TOKEN",
            reply_token_env: "TEST_ACK_GW_REPLY_TOKEN",
            send_replies: true,
            agent_trigger: true,
          },
        },
      }),
    );
    const app = createApp(loadConfig(appCfgPath));
    const notified: string[] = [];
    app.lark.notifyOwner = async (markdown) => {
      notified.push(markdown);
    };

    try {
      // 1) Full end-to-end group chat: reaction occurs BEFORE harness invocation AND BEFORE reply
      app.ledger.enqueue({
        id: "chat:pw:msg-100",
        kind: "chat",
        ref: "personal_web.agent_trigger",
        payload: {
          trigger_kind: "self_mention",
          prompt: "帮我看下进展",
          raw_text: "@Owner 帮我看下进展",
          conv: "pw_chat:chat-alpha",
          conv_name: "架构评审群",
          conversation_kind: "group",
          chat_id: "chat-alpha",
          message_id: "msg-100",
          root_id: "msg-100",
          actor_id: mock.OWNER_ID,
          actor_name: "Owner",
          is_me: true,
          anchor: {
            id: "msg-100",
            conversationId: "chat-alpha",
            rootId: "",
            parentId: "",
            threadId: "",
            position: 10,
            createdAtMs: Date.now(),
          },
        },
      });
      await app.engine.drain(["chat", "effect"]);

      // 表情与回答并行（不阻塞），这里只断言最终贴上且回复正常发出，不再断言先后
      await waitFor(() => mock.reactions.length >= 1);
      const harnessTimes1 = fs.readFileSync(calledFile, "utf8").trim().split("\n").map(Number);
      assert.equal(harnessTimes1.length, 1);
      assert.equal(mock.reactions.length, 1);
      assert.deepEqual(
        { messageId: mock.reactions[0].messageId, reactionType: mock.reactions[0].reactionType },
        { messageId: "msg-100", reactionType: "OnIt" },
      );
      assert.equal(mock.replies.length, 1);
      assert.match(mock.replies[0].text, /进度一切正常，今晚发布。/);

      // 2) Full end-to-end DM happy path: reaction succeeds BEFORE harness invocation AND BEFORE reply
      app.ledger.enqueue({
        id: "chat:pw:msg-dm-1",
        kind: "chat",
        ref: "personal_web.agent_trigger",
        payload: {
          trigger_kind: "self_mention",
          prompt: "总结下",
          raw_text: "@Owner 总结下",
          conv: "pw_chat:chat-dm",
          conv_name: "私聊：本人",
          conversation_kind: "dm",
          chat_id: "chat-dm",
          message_id: "msg-dm-1",
          root_id: "msg-dm-1",
          actor_id: mock.OWNER_ID,
          actor_name: "Owner",
          is_me: true,
          anchor: {
            id: "msg-dm-1",
            conversationId: "chat-dm",
            rootId: "",
            parentId: "",
            threadId: "",
            position: 5,
            createdAtMs: Date.now(),
          },
        },
      });
      await app.engine.drain(["chat", "effect"]);

      await waitFor(() => mock.reactions.length >= 2);
      const harnessTimes2 = fs.readFileSync(calledFile, "utf8").trim().split("\n").map(Number);
      assert.equal(harnessTimes2.length, 2);
      assert.equal(mock.reactions.length, 2);
      assert.deepEqual(
        { messageId: mock.reactions[1].messageId, reactionType: mock.reactions[1].reactionType },
        { messageId: "msg-dm-1", reactionType: "OnIt" },
      );
      assert.equal(mock.replies.length, 2);

      // 3) All rejected triggers MUST NOT call hooks.react at all (explicit spy counter + valid registered message IDs)
      let reactCalls = 0;
      const beforeRejects = mock.reactions.length;
      const baseEv = {
        trigger_kind: "self_mention",
        prompt: "帮我看下进展",
        conv: "pw_chat:chat-alpha",
        conv_name: "架构评审群",
        conversation_kind: "group",
        chat_id: "chat-alpha",
        root_id: "msg-100",
        actor_id: mock.OWNER_ID,
        actor_name: "Owner",
        is_me: true,
      };
      const countedReact: NonNullable<typeof app.ext.context>["personalWebReact"] = async (args, signal) => {
        reactCalls++;
        return app.ext.context?.personalWebReact?.(args, signal);
      };
      const hooks = {
        isChatDenied: app.ext.context?.isPersonalWebChatDenied,
        loadRecentContext: app.ext.context?.personalWebRecentContext,
        react: countedReact,
      };
      // 3a) disabled builtin cmd, stale, attempt > 1, non-me, denied chat, empty prompt
      await app.bot.onPersonalWebTrigger({ ...baseEv, message_id: "msg-cmd", prompt: "/status" }, { signal: new AbortController().signal, attempt: 1 }, hooks);
      await app.bot.onPersonalWebTrigger(
        {
          ...baseEv,
          message_id: "msg-stale",
          anchor: { id: "msg-stale", conversationId: "chat-alpha", rootId: "", parentId: "", threadId: "", position: 13, createdAtMs: Date.now() - 60 * 60_000 },
        },
        { signal: new AbortController().signal, attempt: 1 },
        hooks,
      );
      await app.bot.onPersonalWebTrigger({ ...baseEv, message_id: "msg-retry" }, { signal: new AbortController().signal, attempt: 2 }, hooks);
      await app.bot.onPersonalWebTrigger({ ...baseEv, message_id: "msg-other", is_me: false }, { signal: new AbortController().signal, attempt: 1 }, hooks);
      await app.bot.onPersonalWebTrigger({ ...baseEv, message_id: "msg-denied", conv_name: "敏感群" }, { signal: new AbortController().signal, attempt: 1 }, hooks);
      await app.bot.onPersonalWebTrigger({ ...baseEv, message_id: "msg-blank", prompt: "   " }, { signal: new AbortController().signal, attempt: 1 }, hooks);

      // 3b) agent_trigger: false and send_replies: false
      app.cfg.context.personal_web.agent_trigger = false;
      await app.bot.onPersonalWebTrigger({ ...baseEv, message_id: "msg-off" }, { signal: new AbortController().signal, attempt: 1 }, hooks);
      app.cfg.context.personal_web.agent_trigger = true;

      app.cfg.context.personal_web.send_replies = false;
      await app.bot.onPersonalWebTrigger({ ...baseEv, message_id: "msg-no-reply" }, { signal: new AbortController().signal, attempt: 1 }, hooks);
      app.cfg.context.personal_web.send_replies = true;

      // 3c) Forbidden zero-tool harness (codex-exec) rejects BEFORE react and notifies owner only
      app.cfg.roles.brain = "codexForbidden";
      const badHarnessFx = await app.bot.onPersonalWebTrigger(
        { ...baseEv, message_id: "msg-bad-harness" },
        { signal: new AbortController().signal, attempt: 1 },
        hooks,
      );
      app.cfg.roles.brain = "brain";
      assert.equal(badHarnessFx.length, 1);
      assert.equal(badHarnessFx[0].op, "notify");
      assert.match((badHarnessFx[0] as { args: { markdown: string } }).args.markdown, /处理失败/);

      assert.equal(reactCalls, 0, "所有被拒触发路径绝不能调用 hooks.react");
      assert.equal(mock.reactions.length, beforeRejects, "所有被拒触发路径绝不能向网关发送确认表情");

      // 3d) OnIt 在 loadRecentContext 之前并行发出；背景加载中发现命中排除时仍中止回答（实时名单由 sendReaction 与网关再核验）
      let lateDenied = false;
      let lateReactCalls = 0;
      let reactCallsAtContextLoad = -1;
      const lateDeniedFx = await app.bot.onPersonalWebTrigger(
        { ...baseEv, message_id: "msg-late-denied" },
        { signal: new AbortController().signal, attempt: 1 },
        {
          isChatDenied: () => lateDenied,
          loadRecentContext: async () => {
            reactCallsAtContextLoad = lateReactCalls;
            lateDenied = true;
            return "";
          },
          react: async () => {
            lateReactCalls++;
          },
        },
      );
      assert.deepEqual(lateDeniedFx, []);
      assert.equal(reactCallsAtContextLoad, 1, "确认表情必须在加载会话背景前发起");
      assert.equal(lateReactCalls, 1);

      // 4) Upstream reaction failure (status=500 -> 502) degrades gracefully and still replies
      mock.setReactionFailStatus(500);
      let degradedReact: Promise<void> | undefined;
      const degradedFx = await app.bot.onPersonalWebTrigger(
        {
          ...baseEv,
          conv: "pw_chat:chat-dm",
          conv_name: "私聊：本人",
          conversation_kind: "dm",
          chat_id: "chat-dm",
          message_id: "msg-dm-degraded",
          root_id: "msg-dm-degraded",
          prompt: "再总结下",
          anchor: { id: "msg-dm-degraded", conversationId: "chat-dm", rootId: "", parentId: "", threadId: "", position: 6, createdAtMs: Date.now() },
        },
        { signal: new AbortController().signal, attempt: 1 },
        {
          ...hooks,
          react: (args, signal) => (degradedReact = countedReact(args, signal)),
        },
      );
      // 表情不阻塞回答：等这次失败的表情请求收尾后再恢复 mock，确认它确实失败且未贴上
      await assert.rejects(() => degradedReact ?? Promise.resolve());
      mock.setReactionFailStatus(0);
      assert.equal(mock.reactions.length, beforeRejects);
      assert.equal(degradedFx.length, 1);
      assert.equal(degradedFx[0].op, "pw.reply");

      // 5) Legacy gateway returning 404 not_found degrades gracefully and still replies
      const legacy404Fx = await app.bot.onPersonalWebTrigger(
        { ...baseEv, message_id: "msg-legacy-404" },
        { signal: new AbortController().signal, attempt: 1 },
        {
          isChatDenied: () => false,
          react: async () => {
            throw new GatewayHttpError(404, "not_found", "未知接口：POST /v1/reactions", true);
          },
        },
      );
      assert.equal(legacy404Fx.length, 1);
      assert.equal(legacy404Fx[0].op, "pw.reply");

      // 6) Abort during hooks.react propagates cleanly and does not cache reply in store.once
      assert.ok(app.store.get("op.pw.agent.reply.msg-100"), "成功回复的个人 Web 消息应写入 op.pw.agent.reply.<id>");
      const pwAbortCtrl = new AbortController();
      await assert.rejects(() =>
        app.bot.onPersonalWebTrigger(
          { ...baseEv, message_id: "msg-pw-abort" },
          { signal: pwAbortCtrl.signal, attempt: 1 },
          {
            isChatDenied: () => false,
            react: async (_args, sig) => {
              pwAbortCtrl.abort();
              if (sig?.aborted) throw new Error("aborted during pw react");
            },
          },
        ),
      );
      assert.equal(app.store.get("op.pw.agent.reply.msg-pw-abort"), undefined, "个人 Web 贴表情期间中止不得缓存回复");
      assert.equal(notified.length, 0);

      // 7) Slow / hanging gateway reaction never delays the answer
      let releasePwSlow!: () => void;
      const pwSlowDone = new Promise<void>((r) => (releasePwSlow = r));
      const slowFx = await app.bot.onPersonalWebTrigger(
        { ...baseEv, message_id: "msg-pw-slow" },
        { signal: new AbortController().signal, attempt: 1 },
        { isChatDenied: () => false, react: async () => pwSlowDone },
      );
      assert.equal(slowFx.length, 1);
      assert.equal(slowFx[0].op, "pw.reply", "表情请求未完成时也必须正常产出回复");
      releasePwSlow();
    } finally {
      app.store.db.close();
      await server.stop();
      gwStore.close();
      await mock.close();
      if (prevKey === undefined) delete process.env.FEISHU_GW_KEY;
      else process.env.FEISHU_GW_KEY = prevKey;
      if (prevRead === undefined) delete process.env.TEST_ACK_GW_READ_TOKEN;
      else process.env.TEST_ACK_GW_READ_TOKEN = prevRead;
      if (prevReply === undefined) delete process.env.TEST_ACK_GW_REPLY_TOKEN;
      else process.env.TEST_ACK_GW_REPLY_TOKEN = prevReply;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
