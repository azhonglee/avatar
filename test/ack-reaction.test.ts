import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import YAML from "yaml";
import { createApp } from "../src/modules.ts";
import { loadConfig } from "../src/config.ts";
import { FeishuGatewayClient } from "../packages/feishu-gateway/src/client.ts";
import { loadGatewayConfig } from "../packages/feishu-gateway/src/config.ts";
import {
  CHAT_KIND_GROUP,
  CHAT_KIND_P2P,
  CHAT_MODE_TOPIC,
  CMD_CHAT_MODE,
  CMD_DELETE_REACTION,
  CMD_HISTORY,
  CMD_PUT_REACTION,
  CMD_READ_MESSAGE,
  CMD_RESPONSE,
  CMD_SEND_MESSAGE,
  decodeRichText,
  encodeDeleteReactionPayload,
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
} from "../packages/feishu-gateway/src/feishu-web/index.ts";
import { GatewayHttpError, MAX_REPLY_TEXT_BYTES } from "../packages/feishu-gateway/src/protocol.ts";
import { startGatewayServer } from "../packages/feishu-gateway/src/server.ts";
import { commitGatewayLogin, FeishuGatewayService } from "../packages/feishu-gateway/src/service.ts";
import { GatewayStore } from "../packages/feishu-gateway/src/store.ts";
import { ACK_REACTION_EMOJI, BotHandler, type PersonalWebReactArgs } from "../src/delivery/bot.ts";
import { getDeliveryBot, getDeliveryDispatcher, getPersonalWebBridge } from "../src/delivery/index.ts";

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
  const w = new ProtoWriter().str(1, chatId).uint(2, kind).str(4, name).uint(39, mode);
  if (kind !== CHAT_KIND_P2P) w.uint(20, 1);
  return w.finish();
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
    ["msg-pw-fail", buildMessageBytes({ id: "msg-pw-fail", chatId: "chat-alpha", actorId: OWNER_ID, text: "@Owner 模型失败", cid: "c-pwfail", position: 22 })],
    ["msg-pw-crash", buildMessageBytes({ id: "msg-pw-crash", chatId: "chat-alpha", actorId: OWNER_ID, text: "@Owner 崩溃恢复", cid: "c-pwcrash", position: 23 })],
    ["msg-pw-perm", buildMessageBytes({ id: "msg-pw-perm", chatId: "chat-alpha", actorId: OWNER_ID, text: "@Owner 永久失败", cid: "c-pwperm", position: 24 })],
    ["msg-pw-slow-race", buildMessageBytes({ id: "msg-pw-slow-race", chatId: "chat-alpha", actorId: OWNER_ID, text: "@Owner 慢表情竞态", cid: "c-pwslow", position: 25 })],
    ["msg-pw-pending", buildMessageBytes({ id: "msg-pw-pending", chatId: "chat-alpha", actorId: OWNER_ID, text: "@Owner 孤儿pending恢复", cid: "c-pwpend", position: 26 })],
    ["msg-pw-draft", buildMessageBytes({ id: "msg-pw-draft", chatId: "chat-alpha", actorId: "actor-2", text: "同事发来一条需要草稿回复的消息", cid: "c-pwdraft", position: 27 })],
    ["msg-pw-exhaust", buildMessageBytes({ id: "msg-pw-exhaust", chatId: "chat-alpha", actorId: OWNER_ID, text: "@Owner 耗尽重试", cid: "c-pwexh", position: 28 })],
    ["msg-pw-off-recover", buildMessageBytes({ id: "msg-pw-off-recover", chatId: "chat-alpha", actorId: OWNER_ID, text: "@Owner 关闭后恢复", cid: "c-pwoffrec", position: 29 })],
    ["msg-pw-dedup", buildMessageBytes({ id: "msg-pw-dedup", chatId: "chat-alpha", actorId: OWNER_ID, text: "@Owner 并发去重", cid: "c-pwdedup", position: 30 })],
    ["msg-pw-legacy-added", buildMessageBytes({ id: "msg-pw-legacy-added", chatId: "chat-alpha", actorId: OWNER_ID, text: "@Owner 升级前裸added恢复", cid: "c-pwlegadd", position: 31 })],
    ["msg-pw-pending-typing", buildMessageBytes({ id: "msg-pw-pending-typing", chatId: "chat-alpha", actorId: OWNER_ID, text: "@Owner 新版pending:Typing恢复", cid: "c-pwpendtyp", position: 32 })],
  ]);

  const reactions: Array<{ messageId: string; reactionType: string; at: number }> = [];
  const deletedReactions: Array<{ messageId: string; reactionType: string; at: number }> = [];
  const replies: Array<{ chatId: string; parentId: string; text: string; at: number }> = [];
  let reactionEmptyPayload = false;
  let reactionFailStatus = 0;
  let deleteReactionFailStatus = 0;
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
      if (cmd === CMD_DELETE_REACTION) {
        if (deleteReactionFailStatus !== 0) {
          const errPkt = new ProtoWriter().uint(2, 1).uint(3, CMD_RESPONSE).uint(4, deleteReactionFailStatus).str(6, cid).finish();
          res.writeHead(200, { "content-type": "application/x-protobuf" });
          res.end(errPkt);
          return;
        }
        const f = parseProto(payload);
        const messageId = f.str(1);
        const reactionType = f.str(2);
        deletedReactions.push({ messageId, reactionType, at: Date.now() });
        const respPayload = reactionEmptyPayload ? Buffer.alloc(0) : new ProtoWriter().uint(1, 0).finish();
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
    deletedReactions,
    replies,
    setReactionEmptyPayload: (v: boolean) => {
      reactionEmptyPayload = v;
    },
    setReactionFailStatus: (s: number) => {
      reactionFailStatus = s;
    },
    setDeleteReactionFailStatus: (s: number) => {
      deleteReactionFailStatus = s;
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

describe("ack reaction lifecycle (add before answering, remove after reply/failure/abort)", () => {
  it("encodes PutReactionRequest (CMD 25) / DeleteReactionRequest (CMD 26) and enforces pre-send verification in FeishuWebClient", async () => {
    const encoded = encodePutReactionPayload("7441234567890", "OnIt");
    const parsed = parseProto(encoded);
    assert.equal(parsed.str(1), "7441234567890");
    assert.equal(parsed.str(2), "OnIt");

    const encodedDel = encodeDeleteReactionPayload("7441234567890", "OnIt");
    const parsedDel = parseProto(encodedDel);
    assert.equal(parsedDel.str(1), "7441234567890");
    assert.equal(parsedDel.str(2), "OnIt");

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

      // DeleteReaction (CMD 26): succeeds with pre-send verification + force chat read
      let seenDelChat = "";
      const del1 = await client.deleteVerifiedReaction(
        { chatId: "chat-alpha", messageId: "msg-100", reactionType: "OnIt" },
        {
          onBeforeSend: ({ chat }) => {
            seenDelChat = chat.name;
          },
        },
      );
      assert.equal(seenDelChat, "架构评审群-改名后");
      assert.equal(del1.count, 0);
      assert.deepEqual(
        mock.deletedReactions.map((r) => ({ messageId: r.messageId, reactionType: r.reactionType })),
        [{ messageId: "msg-100", reactionType: "OnIt" }],
      );

      // Live chat rename before deleteVerifiedReaction also bypasses chatCache via force: true
      mock.chats.set("chat-alpha", buildChatBytes("chat-alpha", "架构评审群-删除前改名"));
      let seenDelRenamed = "";
      await client.deleteVerifiedReaction(
        { chatId: "chat-alpha", messageId: "msg-100", reactionType: "OnIt" },
        {
          onBeforeSend: ({ chat }) => {
            seenDelRenamed = chat.name;
          },
        },
      );
      assert.equal(seenDelRenamed, "架构评审群-删除前改名");

      // Empty payload on DeleteReactionResponse succeeds with count=0
      mock.setReactionEmptyPayload(true);
      const delEmpty = await client.deleteReaction("msg-dm-1", "OnIt");
      assert.equal(delEmpty.count, 0);
      mock.setReactionEmptyPayload(false);

      // Missing / unusable / cross-chat reject BEFORE CMD_DELETE_REACTION
      const beforeDelFail = mock.deletedReactions.length;
      await assert.rejects(
        () => client.deleteVerifiedReaction({ chatId: "chat-alpha", messageId: "msg-missing", reactionType: "OnIt" }),
        MessageNotFoundError,
      );
      await assert.rejects(
        () => client.deleteVerifiedReaction({ chatId: "chat-alpha", messageId: "msg-empty", reactionType: "OnIt" }),
        UnusableOriginalMessageError,
      );
      await assert.rejects(
        () => client.deleteVerifiedReaction({ chatId: "chat-dm", messageId: "msg-100", reactionType: "OnIt" }),
        /所属会话与目标不一致/,
      );
      assert.equal(mock.deletedReactions.length, beforeDelFail);
    } finally {
      await mock.close();
    }
  });

  it("enforces token scope, allow_reply, owner binding, and live chat deny rules on gateway POST/DELETE /v1/reactions", async () => {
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

      // 10) DELETE /v1/reactions enforces the exact same guards (scope, reaction_type, owner, deny rules, allow_reply, unusable)
      mock.chats.set("chat-alpha", buildChatBytes("chat-alpha", "架构评审群"));
      await assert.rejects(
        () => readOnlyClient.deleteReaction({ chat_id: "chat-alpha", message_id: "msg-100", reaction_type: "OnIt" }),
        (err: unknown) => err instanceof GatewayHttpError && err.statusCode === 403 && err.code === "insufficient_scope",
      );
      await assert.rejects(
        () => client.deleteReaction({ chat_id: "chat-alpha", message_id: "msg-100", reaction_type: "bad emoji!" }),
        (err: unknown) => err instanceof GatewayHttpError && err.statusCode === 400 && err.code === "invalid_reaction_type",
      );
      await assert.rejects(
        () =>
          client.deleteReaction({
            chat_id: "chat-alpha",
            message_id: "msg-100",
            reaction_type: "OnIt",
            expected_owner_id: "99999",
          }),
        (err: unknown) => err instanceof GatewayHttpError && err.statusCode === 409 && err.code === "account_mismatch",
      );
      await assert.rejects(
        () => client.deleteReaction({ chat_id: "chat-secret", message_id: "msg-secret", reaction_type: "OnIt" }),
        (err: unknown) => err instanceof GatewayHttpError && err.statusCode === 403 && err.code === "chat_denied",
      );
      await assert.rejects(
        () =>
          client.deleteReaction({
            chat_id: "chat-alpha",
            message_id: "msg-100",
            reaction_type: "OnIt",
            client_deny_exact: ["架构评审群"],
          }),
        (err: unknown) => err instanceof GatewayHttpError && err.statusCode === 403 && err.code === "chat_denied",
      );
      gwCfg.allow_reply = false;
      await assert.rejects(
        () => client.deleteReaction({ chat_id: "chat-alpha", message_id: "msg-100", reaction_type: "OnIt" }),
        (err: unknown) => err instanceof GatewayHttpError && err.statusCode === 403 && err.code === "reply_disabled",
      );
      gwCfg.allow_reply = true;
      await assert.rejects(
        () => client.deleteReaction({ chat_id: "chat-alpha", message_id: "msg-empty", reaction_type: "OnIt" }),
        (err: unknown) => err instanceof GatewayHttpError && err.statusCode === 422 && err.code === "unusable_original",
      );
      assert.equal(mock.deletedReactions.length, 0);

      // 11) Valid DELETE /v1/reactions succeeds on group chat and DM
      const dGroup = await client.deleteReaction({
        chat_id: "chat-alpha",
        message_id: "msg-100",
        reaction_type: "OnIt",
        expected_owner_id: mock.OWNER_ID,
      });
      assert.equal(dGroup.count, 0);
      const dDm = await client.deleteReaction({
        chat_id: "chat-dm",
        message_id: "msg-dm-1",
        reaction_type: "OnIt",
        expected_owner_id: mock.OWNER_ID,
      });
      assert.equal(dDm.count, 0);
      assert.deepEqual(
        mock.deletedReactions.map((r) => ({ messageId: r.messageId, reactionType: r.reactionType })),
        [
          { messageId: "msg-100", reactionType: "OnIt" },
          { messageId: "msg-dm-1", reactionType: "OnIt" },
        ],
      );

      // 12) Live chat rename before DELETE /v1/reactions is caught by readChat(..., { force: true })
      mock.chats.set("chat-alpha", buildChatBytes("chat-alpha", "高管私密-删除拦截"));
      const beforeDelRenamed = mock.deletedReactions.length;
      await assert.rejects(
        () =>
          client.deleteReaction({
            chat_id: "chat-alpha",
            message_id: "msg-100",
            reaction_type: "OnIt",
            expected_owner_id: mock.OWNER_ID,
          }),
        (err: unknown) => err instanceof GatewayHttpError && err.statusCode === 403 && err.code === "chat_denied",
      );
      assert.equal(mock.deletedReactions.length, beforeDelRenamed);
    } finally {
      await server.stop();
      gwStore.close();
      await mock.close();
      if (prevKey === undefined) delete process.env.FEISHU_GW_KEY;
      else process.env.FEISHU_GW_KEY = prevKey;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("BotHandler.onMessage adds OnIt before answering, removes it after reply/abort, survives retry/restart, and avoids slow-add race", async () => {
    const dir = makeTmp("pa-bot-ack-");
    const { script } = makeFakeHarness(dir, "这是自由问答的回复。");
    const cfgPath = path.join(dir, "config.yaml");
    fs.writeFileSync(
      cfgPath,
      YAML.stringify({
        config_version: 2,
        data_dir: dir,
        owner: { open_id: "ou_owner" },
        cards: { enabled: false },
        engine: { event_attempts: 2, effect_attempts: 2, retry_base_ms: 120, retry_max_ms: 120 },
        bins: { lark: path.resolve("test/stubs/lark-cli"), acpx: path.resolve("test/stubs/acpx") },
        harnesses: { brain: { type: "doubao-cli", cmd: script } },
        roles: { brain: "brain" },
      }),
    );
    const app = createApp(loadConfig(cfgPath));
    const events: string[] = [];
    const reacted: Array<{ messageId: string; emoji: string; as?: string; reactionId: string }> = [];
    const deleted: Array<{ messageId: string; reactionId: string; as?: string }> = [];
    const sent: Array<{ markdown: string; idem?: string }> = [];
    let rxSeq = 0;
    let failReaction = false;
    let failDeleteReaction = false;
    let failNotifyOnce = false;

    app.lark.addReaction = async (messageId, emojiType, opts) => {
      events.push(`react:${messageId}:${emojiType}`);
      if (failReaction) throw new Error("permission denied: missing im:message.reactions:write_only");
      const reactionId = `rx_${++rxSeq}`;
      reacted.push({ messageId, emoji: emojiType, as: opts?.as, reactionId });
      return reactionId;
    };
    app.lark.deleteReaction = async (messageId, reactionId, opts) => {
      events.push(`unreact:${messageId}:${reactionId}`);
      if (failDeleteReaction) throw new Error("delete reaction failed");
      deleted.push({ messageId, reactionId, as: opts?.as });
    };
    app.lark.notifyOwner = async (markdown, idem) => {
      if (failNotifyOnce) {
        failNotifyOnce = false;
        throw new Error("transient notify network error");
      }
      events.push(`reply:${idem ?? ""}`);
      sent.push({ markdown, idem });
    };

    try {
      // 1) Built-in command (/help): react -> reply -> unreact with exact reaction_id
      await getDeliveryBot(app)!.onMessage(
        { sender_id: "ou_owner", chat_type: "p2p", message_id: "om_help_1", content: "/help" },
        { signal: new AbortController().signal, attempt: 1 },
      );
      await waitFor(() => deleted.length >= 1);
      await getDeliveryBot(app)!.drainPendingAcks(2_000);
      assert.deepEqual(events.slice(0, 3), [`react:om_help_1:${ACK_REACTION_EMOJI}`, "reply:reply-om_help_1", "unreact:om_help_1:rx_1"]);
      assert.equal(ACK_REACTION_EMOJI, "Typing");
      assert.deepEqual(reacted[0], { messageId: "om_help_1", emoji: "Typing", as: "bot", reactionId: "rx_1" });
      assert.deepEqual(deleted[0], { messageId: "om_help_1", reactionId: "rx_1", as: "bot" });
      assert.equal(app.store.get("bot.ack.om_help_1"), "done");
      assert.match(sent[0].markdown, /可用指令/);

      // 2) Free-form superagent question: react -> reply -> unreact
      await getDeliveryBot(app)!.onMessage(
        { sender_id: "ou_owner", chat_type: "p2p", message_id: "om_ask_1", content: "今天安排如何？" },
        { signal: new AbortController().signal, attempt: 1 },
      );
      await waitFor(() => deleted.length >= 2);
      await getDeliveryBot(app)!.drainPendingAcks(2_000);
      assert.deepEqual(events.slice(3, 6), [`react:om_ask_1:${ACK_REACTION_EMOJI}`, "reply:reply-om_ask_1", "unreact:om_ask_1:rx_2"]);
      assert.equal(app.store.get("bot.ack.om_ask_1"), "done");
      assert.equal(sent[1].markdown, "这是自由问答的回复。");

      // 3) Retry with cached reply does NOT duplicate reaction or deletion
      const beforeDup = reacted.length;
      const beforeDelDup = deleted.length;
      await getDeliveryBot(app)!.onMessage(
        { sender_id: "ou_owner", chat_type: "p2p", message_id: "om_ask_1", content: "今天安排如何？" },
        { signal: new AbortController().signal, attempt: 2 },
      );
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(reacted.length, beforeDup);
      assert.equal(deleted.length, beforeDelDup);

      // 4) Non-owner / non-p2p message does NOT react or delete
      await getDeliveryBot(app)!.onMessage(
        { sender_id: "ou_stranger", chat_type: "p2p", message_id: "om_stranger", content: "/status" },
        { signal: new AbortController().signal, attempt: 1 },
      );
      await getDeliveryBot(app)!.onMessage(
        { sender_id: "ou_owner", chat_type: "group", message_id: "om_grp", content: "/status" },
        { signal: new AbortController().signal, attempt: 1 },
      );
      assert.equal(reacted.length, beforeDup);
      assert.equal(deleted.length, beforeDelDup);

      // 5) Interrupted retry (attempt > 1, never reacted) does NOT react or delete
      await getDeliveryBot(app)!.onMessage(
        { sender_id: "ou_owner", chat_type: "p2p", message_id: "om_interrupted", content: "未完成的问题" },
        { signal: new AbortController().signal, attempt: 2 },
      );
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(reacted.length, beforeDup);
      assert.equal(deleted.length, beforeDelDup);

      // 6) addReaction failure is best-effort: never blocks answering and does NOT call deleteReaction
      failReaction = true;
      await getDeliveryBot(app)!.onMessage(
        { sender_id: "ou_owner", chat_type: "p2p", message_id: "om_degraded", content: "/status" },
        { signal: new AbortController().signal, attempt: 1 },
      );
      await new Promise((r) => setTimeout(r, 30));
      failReaction = false;
      assert.equal(sent.at(-1)?.idem, "reply-om_degraded");
      assert.match(sent.at(-1)?.markdown ?? "", /最近 24 小时/);
      assert.equal(app.store.get("bot.ack.om_degraded"), "failed");
      assert.equal(deleted.length, beforeDelDup);

      // 7) Abort during addReaction propagates cleanly without caching a reply or deleting
      assert.ok(app.store.get("op.bot.reply.om_help_1"), "成功回复的消息应写入 op.bot.reply.<id>");
      const abortCtrl = new AbortController();
      const origAdd = app.lark.addReaction;
      app.lark.addReaction = async (_mid, _emoji, opts) => {
        abortCtrl.abort();
        if (opts?.signal?.aborted) throw new Error("aborted during reaction");
        return undefined;
      };
      await assert.rejects(() =>
        getDeliveryBot(app)!.onMessage(
          { sender_id: "ou_owner", chat_type: "p2p", message_id: "om_abort_rx", content: "/help" },
          { signal: abortCtrl.signal, attempt: 1 },
        ),
      );
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(app.store.get("op.bot.reply.om_abort_rx"), undefined, "中止时不得在 store.once 中缓存半截回复");
      assert.equal(deleted.length, beforeDelDup);

      // 8) Slow / hanging addReaction never delays reply, and clearBotAck waits for addReaction before deleting (zero race)
      let releaseSlow!: (rid: string) => void;
      const slowDone = new Promise<string>((r) => (releaseSlow = r));
      app.lark.addReaction = async () => slowDone;
      const sentBeforeSlow = sent.length;
      const delBeforeSlow = deleted.length;
      await getDeliveryBot(app)!.onMessage(
        { sender_id: "ou_owner", chat_type: "p2p", message_id: "om_slow_rx", content: "/help" },
        { signal: new AbortController().signal, attempt: 1 },
      );
      assert.equal(sent.length, sentBeforeSlow + 1, "表情请求未完成时也必须立即回复");
      assert.equal(sent.at(-1)?.idem, "reply-om_slow_rx");
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(deleted.length, delBeforeSlow, "addReaction 未落定前绝不能抢先调用 deleteReaction");
      releaseSlow("rx_slow_1");
      await waitFor(() => deleted.some((d) => d.messageId === "om_slow_rx"));
      await getDeliveryBot(app)!.drainPendingAcks(2_000);
      assert.deepEqual(deleted.at(-1), { messageId: "om_slow_rx", reactionId: "rx_slow_1", as: "bot" });
      assert.equal(app.store.get("bot.ack.om_slow_rx"), "done");
      app.lark.addReaction = origAdd;

      // 9) Transient notifyOwner failure keeps OnIt until retry succeeds (even on a fresh BotHandler simulating restart)
      const delBeforeRetry = deleted.length;
      const reactBeforeRetry = reacted.length;
      failNotifyOnce = true;
      await assert.rejects(
        () =>
          getDeliveryBot(app)!.onMessage(
            { sender_id: "ou_owner", chat_type: "p2p", message_id: "om_retry_notify", content: "/help" },
            { signal: new AbortController().signal, attempt: 1 },
          ),
        /transient notify network error/,
      );
      await new Promise((r) => setTimeout(r, 30));
      const savedRetryRid = app.store.get("bot.ack.om_retry_notify");
      assert.ok(savedRetryRid && savedRetryRid.startsWith("rx_"), "临时发信失败时应保留已持久化的 reaction_id 等待重试");
      assert.equal(deleted.length, delBeforeRetry, "临时发信失败不应过早撤回 OnIt");

      const restartedBot = new BotHandler(app.cfg, app.lark, app.store, app.ledger, getDeliveryDispatcher(app)!);
      await restartedBot.onMessage(
        { sender_id: "ou_owner", chat_type: "p2p", message_id: "om_retry_notify", content: "/help" },
        { signal: new AbortController().signal, attempt: 2 },
      );
      await waitFor(() => deleted.some((d) => d.messageId === "om_retry_notify"));
      await restartedBot.drainPendingAcks(2_000);
      assert.equal(reacted.length, reactBeforeRetry + 1, "重试不得重复贴表情");
      assert.deepEqual(deleted.at(-1), { messageId: "om_retry_notify", reactionId: savedRetryRid, as: "bot" });
      assert.equal(app.store.get("bot.ack.om_retry_notify"), "done");

      // 10) Mid-flight abort AFTER addReaction succeeded still clears OnIt cleanly
      const midAbortCtrl = new AbortController();
      const origNotify = app.lark.notifyOwner;
      app.lark.notifyOwner = async () => {
        midAbortCtrl.abort();
        throw new Error("aborted while sending");
      };
      await assert.rejects(() =>
        getDeliveryBot(app)!.onMessage(
          { sender_id: "ou_owner", chat_type: "p2p", message_id: "om_mid_abort", content: "/help" },
          { signal: midAbortCtrl.signal, attempt: 1 },
        ),
      );
      app.lark.notifyOwner = origNotify;
      await waitFor(() => deleted.some((d) => d.messageId === "om_mid_abort"));
      await getDeliveryBot(app)!.drainPendingAcks(2_000);
      assert.equal(app.store.get("bot.ack.om_mid_abort"), "done");

      // 11) Transient deleteReaction failure degrades gracefully, preserves reaction_id (no premature "done"), and recovers on subsequent retry
      failDeleteReaction = true;
      await getDeliveryBot(app)!.onMessage(
        { sender_id: "ou_owner", chat_type: "p2p", message_id: "om_del_fail", content: "/help" },
        { signal: new AbortController().signal, attempt: 1 },
      );
      await waitFor(() => events.some((e) => e.startsWith("unreact:om_del_fail:")));
      await getDeliveryBot(app)!.drainPendingAcks(2_000);
      failDeleteReaction = false;
      assert.equal(sent.at(-1)?.idem, "reply-om_del_fail");
      const preservedRid = app.store.get("bot.ack.om_del_fail");
      assert.ok(preservedRid && preservedRid.startsWith("rx_"), "撤回临时失败不得过早烧毁为 done，以便重启/重试补清");
      await getDeliveryBot(app)!.clearBotAck("om_del_fail");
      assert.equal(app.store.get("bot.ack.om_del_fail"), "done");
      assert.deepEqual(deleted.at(-1), { messageId: "om_del_fail", reactionId: preservedRid, as: "bot" });

      // 12) Concurrent clearBotAck deduplicates in-flight deleteReaction, and drainPendingAcks waits for completion
      app.store.set("bot.ack.om_dedup", "rx_dedup_1");
      const origDelete = app.lark.deleteReaction;
      let releaseDedupDel!: () => void;
      const dedupDelGate = new Promise<void>((r) => (releaseDedupDel = r));
      let dedupDelCalls = 0;
      app.lark.deleteReaction = async (mid, rid, opts) => {
        dedupDelCalls++;
        await dedupDelGate;
        await origDelete(mid, rid, opts);
      };
      const c1 = getDeliveryBot(app)!.clearBotAck("om_dedup");
      const c2 = getDeliveryBot(app)!.clearBotAck("om_dedup");
      let drained = false;
      const drainP = getDeliveryBot(app)!.drainPendingAcks(2_000).then(() => {
        drained = true;
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(drained, false, "存在在途撤回时 drainPendingAcks 必须等待其落定");
      assert.equal(dedupDelCalls, 1, "同消息并发 clearBotAck 必须去重只删一次");
      releaseDedupDel();
      await Promise.all([c1, c2, drainP]);
      app.lark.deleteReaction = origDelete;
      assert.equal(drained, true);
      assert.equal(app.store.get("bot.ack.om_dedup"), "done");

      // 13) chatHandler.onExhausted clears Bot DM OnIt once retries are exhausted
      const origNotifyForExhaust = app.lark.notifyOwner;
      app.lark.notifyOwner = async () => {
        throw new Error("persistent notify failure");
      };
      app.ledger.enqueue({
        id: "chat:bot:om_exhaust",
        kind: "chat",
        ref: "im.message.receive_v1",
        payload: { sender_id: "ou_owner", chat_type: "p2p", message_id: "om_exhaust", content: "/help" },
      });
      await app.engine.drain(["chat"]);
      assert.equal(app.ledger.get("chat:bot:om_exhaust")?.state, "pending");
      assert.equal(deleted.some((d) => d.messageId === "om_exhaust"), false, "第 1 次失败未耗尽前保留 OnIt");
      await new Promise((r) => setTimeout(r, 160));
      await app.engine.drain(["chat"]);
      app.lark.notifyOwner = origNotifyForExhaust;
      assert.equal(app.ledger.get("chat:bot:om_exhaust")?.state, "dead");
      await waitFor(() => deleted.some((d) => d.messageId === "om_exhaust"));
      await getDeliveryBot(app)!.drainPendingAcks(2_000);
      assert.equal(app.store.get("bot.ack.om_exhaust"), "done");
    } finally {
      app.store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Personal Web trigger adds OnIt via feishu-gateway before answering and removes it after reply, failure, abort, or permanent effect error", async () => {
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
        config_version: 2,
        data_dir: path.join(dir, "pa-data"),
        owner: { open_id: "ou_owner" },
        cards: { enabled: false },
        engine: { event_attempts: 2, effect_attempts: 2, retry_base_ms: 120, retry_max_ms: 120 },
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
          kb: { enabled: false },
        },
        delivery: {
          enabled: true,
          gateway: {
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
      // 1) Full end-to-end group chat: adds OnIt, replies, and removes OnIt AFTER reply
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

      // 表情与回答并行（不阻塞），回复发出后由 effectHandler 异步撤回 OnIt
      await waitFor(() => mock.deletedReactions.length >= 1);
      await getDeliveryBot(app)!.drainPendingAcks(2_000);
      const harnessTimes1 = fs.readFileSync(calledFile, "utf8").trim().split("\n").map(Number);
      assert.equal(harnessTimes1.length, 1);
      assert.equal(mock.reactions.length, 1);
      assert.deepEqual(
        { messageId: mock.reactions[0].messageId, reactionType: mock.reactions[0].reactionType },
        { messageId: "msg-100", reactionType: "Typing" },
      );
      assert.equal(mock.replies.length, 1);
      assert.match(mock.replies[0].text, /进度一切正常，今晚发布。/);
      assert.deepEqual(
        { messageId: mock.deletedReactions[0].messageId, reactionType: mock.deletedReactions[0].reactionType },
        { messageId: "msg-100", reactionType: "Typing" },
      );
      assert.ok(mock.deletedReactions[0].at >= mock.replies[0].at, "撤回 OnIt 必须发生在回复发出之后");
      assert.equal(app.store.get("pw.agent.ack.msg-100"), "done");

      // 2) Full end-to-end DM happy path: adds OnIt, replies, and removes OnIt AFTER reply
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

      await waitFor(() => mock.deletedReactions.length >= 2);
      await getDeliveryBot(app)!.drainPendingAcks(2_000);
      const harnessTimes2 = fs.readFileSync(calledFile, "utf8").trim().split("\n").map(Number);
      assert.equal(harnessTimes2.length, 2);
      assert.equal(mock.reactions.length, 2);
      assert.deepEqual(
        { messageId: mock.reactions[1].messageId, reactionType: mock.reactions[1].reactionType },
        { messageId: "msg-dm-1", reactionType: "Typing" },
      );
      assert.equal(mock.replies.length, 2);
      assert.deepEqual(
        { messageId: mock.deletedReactions[1].messageId, reactionType: mock.deletedReactions[1].reactionType },
        { messageId: "msg-dm-1", reactionType: "Typing" },
      );
      assert.ok(mock.deletedReactions[1].at >= mock.replies[1].at, "DM 撤回 OnIt 必须发生在回复发出之后");
      assert.equal(app.store.get("pw.agent.ack.msg-dm-1"), "done");

      // 3) All rejected triggers MUST NOT call hooks.react OR hooks.clearReact
      let reactCalls = 0;
      let clearReactCalls = 0;
      const beforeRejects = mock.reactions.length;
      const beforeDelRejects = mock.deletedReactions.length;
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
      const pwBridge = getPersonalWebBridge(app)!;
      const countedReact = async (args: PersonalWebReactArgs, signal?: AbortSignal) => {
        reactCalls++;
        return pwBridge.sendReaction(args, signal);
      };
      const countedClearReact = async (args: PersonalWebReactArgs, signal?: AbortSignal) => {
        clearReactCalls++;
        await pwBridge.deleteReaction(args, signal);
      };
      const hooks = {
        isChatDenied: (chatId: string, convName?: string) => pwBridge.isChatDeniedWithKnownName(chatId, convName),
        loadRecentContext: (opts: { conv: string; conv_name: string; exclude_obs_id?: string; anchor?: Parameters<typeof pwBridge.readRecentContext>[0]["anchor"] }, signal?: AbortSignal) =>
          pwBridge.readRecentContext(opts, signal),
        react: countedReact,
        clearReact: countedClearReact,
      };
      // 3a) disabled builtin cmd, stale, attempt > 1 (never reacted), non-me, denied chat, empty prompt
      await getDeliveryBot(app)!.onPersonalWebTrigger({ ...baseEv, message_id: "msg-cmd", prompt: "/status" }, { signal: new AbortController().signal, attempt: 1 }, hooks);
      await getDeliveryBot(app)!.onPersonalWebTrigger(
        {
          ...baseEv,
          message_id: "msg-stale",
          anchor: { id: "msg-stale", conversationId: "chat-alpha", rootId: "", parentId: "", threadId: "", position: 13, createdAtMs: Date.now() - 60 * 60_000 },
        },
        { signal: new AbortController().signal, attempt: 1 },
        hooks,
      );
      await getDeliveryBot(app)!.onPersonalWebTrigger({ ...baseEv, message_id: "msg-retry" }, { signal: new AbortController().signal, attempt: 2 }, hooks);
      await getDeliveryBot(app)!.onPersonalWebTrigger({ ...baseEv, message_id: "msg-other", is_me: false }, { signal: new AbortController().signal, attempt: 1 }, hooks);
      await getDeliveryBot(app)!.onPersonalWebTrigger({ ...baseEv, message_id: "msg-denied", conv_name: "敏感群" }, { signal: new AbortController().signal, attempt: 1 }, hooks);
      await getDeliveryBot(app)!.onPersonalWebTrigger({ ...baseEv, message_id: "msg-blank", prompt: "   " }, { signal: new AbortController().signal, attempt: 1 }, hooks);

      // 3b) agent_trigger: false and send_replies: false
      app.cfg.delivery.gateway.agent_trigger = false;
      await getDeliveryBot(app)!.onPersonalWebTrigger({ ...baseEv, message_id: "msg-off" }, { signal: new AbortController().signal, attempt: 1 }, hooks);
      app.cfg.delivery.gateway.agent_trigger = true;

      app.cfg.delivery.gateway.send_replies = false;
      await getDeliveryBot(app)!.onPersonalWebTrigger({ ...baseEv, message_id: "msg-no-reply" }, { signal: new AbortController().signal, attempt: 1 }, hooks);
      app.cfg.delivery.gateway.send_replies = true;

      // 3c) 管理指令 /remember 在个人 Web 拒绝 BEFORE react，仅私信通知主人
      const rememberBlockedFx = await getDeliveryBot(app)!.onPersonalWebTrigger(
        { ...baseEv, message_id: "msg-remember-blocked", prompt: "/remember 标题 | 内容" },
        { signal: new AbortController().signal, attempt: 1 },
        hooks,
      );
      assert.equal(rememberBlockedFx.length, 1);
      assert.equal(rememberBlockedFx[0].op, "notify");
      assert.match((rememberBlockedFx[0] as { args: { markdown: string } }).args.markdown, /已禁用内置指令/);

      await new Promise((r) => setTimeout(r, 30));
      assert.equal(reactCalls, 0, "所有被拒触发路径绝不能调用 hooks.react");
      assert.equal(clearReactCalls, 0, "未贴过表情的被拒触发路径绝不能调用 hooks.clearReact");
      assert.equal(mock.reactions.length, beforeRejects, "所有被拒触发路径绝不能向网关发送确认表情");
      assert.equal(mock.deletedReactions.length, beforeDelRejects, "所有被拒触发路径绝不能向网关发送删除表情");

      // 3d) OnIt 在 loadRecentContext 之前并行发出；背景加载中发现命中排除时中止回答并触发 hooks.clearReact
      // （生产中真实 PersonalWebBridge.deleteReaction 仍会执行本地与网关双层 fail-closed，已在下方用例 14 单独验证）
      let lateDenied = false;
      let lateReactCalls = 0;
      let lateClearCalls = 0;
      let reactCallsAtContextLoad = -1;
      const lateDeniedFx = await getDeliveryBot(app)!.onPersonalWebTrigger(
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
            return true;
          },
          clearReact: async () => {
            lateClearCalls++;
          },
        },
      );
      assert.deepEqual(lateDeniedFx, []);
      assert.equal(reactCallsAtContextLoad, 1, "确认表情必须在加载会话背景前发起");
      assert.equal(lateReactCalls, 1);
      await waitFor(() => lateClearCalls === 1);
      await getDeliveryBot(app)!.drainPendingAcks(2_000);
      assert.equal(app.store.get("pw.agent.ack.msg-late-denied"), "done");

      // 4) Upstream reaction failure (status=500 -> 502) degrades gracefully, still replies, and does NOT attempt delete
      mock.setReactionFailStatus(500);
      let degradedReact: Promise<boolean | void> | undefined;
      const degradedFx = await getDeliveryBot(app)!.onPersonalWebTrigger(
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
      await assert.rejects(() => degradedReact ?? Promise.resolve());
      mock.setReactionFailStatus(0);
      assert.equal(mock.reactions.length, beforeRejects);
      assert.equal(degradedFx.length, 1);
      assert.equal(degradedFx[0].op, "pw.reply");
      await waitFor(() => app.store.get("pw.agent.ack.msg-dm-degraded") === "failed");
      await getDeliveryBot(app)!.clearPersonalWebAck({ chatId: "chat-dm", messageId: "msg-dm-degraded" }, countedClearReact);
      assert.equal(clearReactCalls, 0, "贴表情失败时不得发起多余的撤回请求");

      // 5) Legacy gateway returning 404 not_found on POST or DELETE degrades gracefully
      const legacy404Fx = await getDeliveryBot(app)!.onPersonalWebTrigger(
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

      app.store.set("pw.agent.ack.msg-legacy-del-404", "added");
      await getDeliveryBot(app)!.clearPersonalWebAck({ chatId: "chat-alpha", messageId: "msg-legacy-del-404" }, async () => {
        throw new GatewayHttpError(404, "not_found", "未知接口：DELETE /v1/reactions", true);
      });
      assert.equal(app.store.get("pw.agent.ack.msg-legacy-del-404"), "done");

      // 6) Abort during hooks.react propagates cleanly, does not cache reply, and does not spuriously delete
      assert.ok(app.store.get("op.pw.agent.reply.msg-100"), "成功回复的个人 Web 消息应写入 op.pw.agent.reply.<id>");
      const pwAbortCtrl = new AbortController();
      let abortClearCalls = 0;
      await assert.rejects(() =>
        getDeliveryBot(app)!.onPersonalWebTrigger(
          { ...baseEv, message_id: "msg-pw-abort" },
          { signal: pwAbortCtrl.signal, attempt: 1 },
          {
            isChatDenied: () => false,
            react: async (_args, sig) => {
              pwAbortCtrl.abort();
              if (sig?.aborted) throw new Error("aborted during pw react");
              return false;
            },
            clearReact: async () => {
              abortClearCalls++;
            },
          },
        ),
      );
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(app.store.get("op.pw.agent.reply.msg-pw-abort"), undefined, "个人 Web 贴表情期间中止不得缓存回复");
      assert.equal(abortClearCalls, 0);
      assert.equal(notified.length, 0);

      // 7) Slow gateway reaction never delays answer, AND clearPersonalWebAck waits for in-flight react (zero delete-before-create race)
      let releasePwSlow!: () => void;
      const pwSlowDone = new Promise<void>((r) => (releasePwSlow = r));
      const raceEvents: string[] = [];
      const slowFx = await getDeliveryBot(app)!.onPersonalWebTrigger(
        { ...baseEv, message_id: "msg-pw-slow-race" },
        { signal: new AbortController().signal, attempt: 1 },
        {
          isChatDenied: () => false,
          react: async () => {
            raceEvents.push("react:start");
            await pwSlowDone;
            raceEvents.push("react:done");
            return true;
          },
        },
      );
      assert.equal(slowFx.length, 1);
      assert.equal(slowFx[0].op, "pw.reply", "表情请求未完成时也必须正常产出回复");
      const raceClearPromise = getDeliveryBot(app)!.clearPersonalWebAck({ chatId: "chat-alpha", messageId: "msg-pw-slow-race" }, async () => {
        raceEvents.push("clear:done");
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(raceEvents, ["react:start"], "在途贴表情未落定前绝不能抢先执行 clearReact");
      releasePwSlow();
      await raceClearPromise;
      assert.deepEqual(raceEvents, ["react:start", "react:done", "clear:done"]);
      assert.equal(app.store.get("pw.agent.ack.msg-pw-slow-race"), "done");

      // 8) Harness failure (notify_failure) clears OnIt via finally
      const failScript = path.join(dir, "fail-doubao.mjs");
      fs.writeFileSync(failScript, "#!/usr/bin/env node\nprocess.stderr.write('model error');\nprocess.exit(1);\n", { mode: 0o755 });
      const origCmd = app.cfg.harnesses.brain.cmd;
      app.cfg.harnesses.brain.cmd = failScript;
      const failFx = await getDeliveryBot(app)!.onPersonalWebTrigger(
        { ...baseEv, message_id: "msg-pw-fail", root_id: "msg-pw-fail" },
        { signal: new AbortController().signal, attempt: 1 },
        hooks,
      );
      app.cfg.harnesses.brain.cmd = origCmd;
      assert.equal(failFx.length, 1);
      assert.equal(failFx[0].op, "notify");
      await waitFor(() => mock.deletedReactions.some((r) => r.messageId === "msg-pw-fail"));
      await getDeliveryBot(app)!.drainPendingAcks(2_000);
      assert.equal(app.store.get("pw.agent.ack.msg-pw-fail"), "done");

      // 9) Crash recovery (attempt > 1 with persisted "added:Typing") clears Typing without re-adding
      const reactsBeforeCrash = mock.reactions.length;
      app.store.set("pw.agent.ack.msg-pw-crash", "added:Typing");
      const crashFx = await getDeliveryBot(app)!.onPersonalWebTrigger(
        { ...baseEv, message_id: "msg-pw-crash", root_id: "msg-pw-crash" },
        { signal: new AbortController().signal, attempt: 2 },
        hooks,
      );
      assert.equal(crashFx.length, 1);
      assert.equal(crashFx[0].op, "notify");
      await waitFor(() => mock.deletedReactions.some((r) => r.messageId === "msg-pw-crash"));
      await getDeliveryBot(app)!.drainPendingAcks(2_000);
      assert.equal(mock.reactions.length, reactsBeforeCrash, "中断恢复不得重新贴 Typing");
      assert.equal(mock.deletedReactions.find((r) => r.messageId === "msg-pw-crash")?.reactionType, "Typing");
      assert.equal(app.store.get("pw.agent.ack.msg-pw-crash"), "done");

      // 10) PermanentEffectError on pw.reply (e.g. text_too_large -> 400 permanent) marks dead AND clears Typing
      app.store.set("pw.agent.ack.msg-pw-perm", "added:Typing");
      app.ledger.enqueue({
        id: "eff:pw-perm",
        kind: "effect",
        ref: "pw.reply",
        payload: {
          op: "pw.reply",
          args: {
            chat_id: "chat-alpha",
            message_id: "msg-pw-perm",
            text: "a".repeat(MAX_REPLY_TEXT_BYTES + 100),
          },
        },
      });
      await app.engine.drain(["effect"]);
      assert.equal(app.ledger.get("eff:pw-perm")?.state, "dead");
      await waitFor(() => mock.deletedReactions.some((r) => r.messageId === "msg-pw-perm"));
      await getDeliveryBot(app)!.drainPendingAcks(2_000);
      assert.equal(mock.deletedReactions.find((r) => r.messageId === "msg-pw-perm")?.reactionType, "Typing");
      assert.equal(app.store.get("pw.agent.ack.msg-pw-perm"), "done");

      // 11) Upstream DELETE /v1/reactions failure (500 -> 502, transient) degrades gracefully, never fails pw.reply, preserves "added:Typing" for recovery
      app.store.set("pw.agent.ack.msg-dm-degraded", "added:Typing");
      mock.setDeleteReactionFailStatus(500);
      let delFailSettled = false;
      const origPwClear = app.effectHooks.pwClearReaction;
      app.effectHooks.pwClearReaction = async (args) => {
        try {
          await origPwClear?.(args);
        } finally {
          delFailSettled = true;
        }
      };
      app.ledger.enqueue({
        id: "eff:pw-del-fail",
        kind: "effect",
        ref: "pw.reply",
        payload: {
          op: "pw.reply",
          args: {
            chat_id: "chat-dm",
            message_id: "msg-dm-degraded",
            text: "回复正常发出，删除表情降级。",
          },
        },
      });
      await app.engine.drain(["effect"]);
      await waitFor(() => delFailSettled);
      app.effectHooks.pwClearReaction = origPwClear;
      mock.setDeleteReactionFailStatus(0);
      assert.equal(app.ledger.get("eff:pw-del-fail")?.state, "done");
      assert.equal(app.store.get("pw.agent.ack.msg-dm-degraded"), "added:Typing", "瞬时 502 删除失败不得提前写 done，保留状态供补清");
      await getDeliveryBot(app)!.clearPersonalWebAck({ chatId: "chat-dm", messageId: "msg-dm-degraded" }, hooks.clearReact);
      assert.equal(app.store.get("pw.agent.ack.msg-dm-degraded"), "done");
      assert.equal(mock.deletedReactions.find((r) => r.messageId === "msg-dm-degraded")?.reactionType, "Typing");

      // 12) Orphan "pending:Typing" AND pre-upgrade legacy bare "pending"/"added" states are cleaned up with their original emoji
      app.store.set("pw.agent.ack.msg-pw-pending", "pending");
      await getDeliveryBot(app)!.onPersonalWebTrigger(
        { ...baseEv, message_id: "msg-pw-pending", root_id: "msg-pw-pending" },
        { signal: new AbortController().signal, attempt: 2 },
        hooks,
      );
      await waitFor(() => mock.deletedReactions.some((r) => r.messageId === "msg-pw-pending"));
      await getDeliveryBot(app)!.drainPendingAcks(2_000);
      assert.equal(mock.deletedReactions.find((r) => r.messageId === "msg-pw-pending")?.reactionType, "OnIt", "旧版裸 pending 恢复必须撤回历史 OnIt");
      assert.equal(app.store.get("pw.agent.ack.msg-pw-pending"), "done");

      app.store.set("pw.agent.ack.msg-pw-legacy-added", "added");
      await getDeliveryBot(app)!.clearPersonalWebAck({ chatId: "chat-alpha", messageId: "msg-pw-legacy-added" }, hooks.clearReact);
      assert.equal(mock.deletedReactions.find((r) => r.messageId === "msg-pw-legacy-added")?.reactionType, "OnIt", "旧版裸 added 恢复必须撤回历史 OnIt");
      assert.equal(app.store.get("pw.agent.ack.msg-pw-legacy-added"), "done");

      app.store.set("pw.agent.ack.msg-pw-pending-typing", "pending:Typing");
      await getDeliveryBot(app)!.clearPersonalWebAck({ chatId: "chat-alpha", messageId: "msg-pw-pending-typing" }, hooks.clearReact);
      assert.equal(mock.deletedReactions.find((r) => r.messageId === "msg-pw-pending-typing")?.reactionType, "Typing");
      assert.equal(app.store.get("pw.agent.ack.msg-pw-pending-typing"), "done");

      // 13) Confirmed work-context draft pw.reply (no pw.agent.ack.<mid>) NEVER calls DELETE /v1/reactions
      const delBeforeDraft = mock.deletedReactions.length;
      app.ledger.enqueue({
        id: "eff:pw-draft",
        kind: "effect",
        ref: "pw.reply",
        payload: {
          op: "pw.reply",
          args: {
            chat_id: "chat-alpha",
            message_id: "msg-pw-draft",
            draft_id: "draft-1",
            text: "这是一条确认发送的工作上下文草稿回复。",
          },
        },
      });
      await app.engine.drain(["effect"]);
      await getDeliveryBot(app)!.drainPendingAcks(2_000);
      assert.equal(app.ledger.get("eff:pw-draft")?.state, "done");
      assert.equal(mock.deletedReactions.length, delBeforeDraft, "普通草稿 pw.reply 不得误删原消息表情");

      // 14) PersonalWebBridge.deleteReaction enforces local fail-closed gates (send_replies=false / delivery.enabled=false / groups_deny)
      const delBeforeLocalGates = mock.deletedReactions.length;
      app.cfg.delivery.gateway.send_replies = false;
      await pwBridge.deleteReaction({ chat_id: "chat-alpha", message_id: "msg-100", reaction_type: "Typing", conv_name: "架构评审群" });
      app.cfg.delivery.gateway.send_replies = true;

      app.cfg.delivery.enabled = false;
      await pwBridge.deleteReaction({ chat_id: "chat-alpha", message_id: "msg-100", reaction_type: "Typing", conv_name: "架构评审群" });
      app.cfg.delivery.enabled = true;

      await pwBridge.deleteReaction({ chat_id: "chat-alpha", message_id: "msg-denied", reaction_type: "Typing", conv_name: "敏感群" });
      assert.equal(mock.deletedReactions.length, delBeforeLocalGates, "本地门禁关闭或命中排除名单时绝不能向网关发 DELETE /v1/reactions");

      // 15) Concurrent clearPersonalWebAck deduplicates to a single call, and drainPendingAcks waits for it
      app.store.set("pw.agent.ack.msg-pw-dedup", "added:Typing");
      let releasePwDedup!: () => void;
      const pwDedupGate = new Promise<void>((r) => (releasePwDedup = r));
      let pwDedupCalls = 0;
      const gatedClear = async (args: PersonalWebReactArgs, sig?: AbortSignal) => {
        pwDedupCalls++;
        await pwDedupGate;
        await pwBridge.deleteReaction(args, sig);
      };
      const pc1 = getDeliveryBot(app)!.clearPersonalWebAck({ chatId: "chat-alpha", messageId: "msg-pw-dedup" }, gatedClear);
      const pc2 = getDeliveryBot(app)!.clearPersonalWebAck({ chatId: "chat-alpha", messageId: "msg-pw-dedup" }, gatedClear);
      let pwDrained = false;
      const pwDrainP = getDeliveryBot(app)!.drainPendingAcks(2_000).then(() => {
        pwDrained = true;
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(pwDrained, false, "在途个人 Web 撤回未结束时 drainPendingAcks 必须等待");
      assert.equal(pwDedupCalls, 1, "同消息并发 clearPersonalWebAck 必须去重");
      releasePwDedup();
      await Promise.all([pc1, pc2, pwDrainP]);
      assert.equal(pwDrained, true);
      assert.equal(app.store.get("pw.agent.ack.msg-pw-dedup"), "done");

      // 16) effectHandler.onExhausted clears Typing when transient pw.reply errors exhaust effect_attempts
      app.store.set("pw.agent.ack.msg-pw-exhaust", "added:Typing");
      const origPwReply = app.effectHooks.pwReply;
      app.effectHooks.pwReply = async () => {
        throw new Error("transient gateway timeout");
      };
      app.ledger.enqueue({
        id: "eff:pw-exhaust",
        kind: "effect",
        ref: "pw.reply",
        payload: {
          op: "pw.reply",
          args: {
            chat_id: "chat-alpha",
            message_id: "msg-pw-exhaust",
            text: "重试耗尽测试",
          },
        },
      });
      await app.engine.drain(["effect"]);
      assert.equal(app.ledger.get("eff:pw-exhaust")?.state, "pending");
      assert.equal(mock.deletedReactions.some((r) => r.messageId === "msg-pw-exhaust"), false, "第 1 次失败未耗尽前保留 Typing");
      await new Promise((r) => setTimeout(r, 160));
      await app.engine.drain(["effect"]);
      app.effectHooks.pwReply = origPwReply;
      assert.equal(app.ledger.get("eff:pw-exhaust")?.state, "dead");
      await waitFor(() => mock.deletedReactions.some((r) => r.messageId === "msg-pw-exhaust"));
      await getDeliveryBot(app)!.drainPendingAcks(2_000);
      assert.equal(mock.deletedReactions.find((r) => r.messageId === "msg-pw-exhaust")?.reactionType, "Typing");
      assert.equal(app.store.get("pw.agent.ack.msg-pw-exhaust"), "done");

      // 17) Restart recovery when agent_trigger was turned off (send_replies still on) symmetrically clears persisted Typing
      app.store.set("pw.agent.ack.msg-pw-off-recover", "added:Typing");
      app.cfg.delivery.gateway.agent_trigger = false;
      const offRecFx = await getDeliveryBot(app)!.onPersonalWebTrigger(
        { ...baseEv, message_id: "msg-pw-off-recover", root_id: "msg-pw-off-recover" },
        { signal: new AbortController().signal, attempt: 2 },
        hooks,
      );
      app.cfg.delivery.gateway.agent_trigger = true;
      assert.deepEqual(offRecFx, []);
      await waitFor(() => mock.deletedReactions.some((r) => r.messageId === "msg-pw-off-recover"));
      await getDeliveryBot(app)!.drainPendingAcks(2_000);
      assert.equal(app.store.get("pw.agent.ack.msg-pw-off-recover"), "done");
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
