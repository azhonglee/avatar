import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { WebSocketServer } from "ws";
import { createApp } from "../src/modules.ts";
import { loadConfig } from "../src/config.ts";
import { ContextService } from "../src/context/index.ts";
import { PersonalWebBridge } from "../src/delivery/personal-web.ts";
import {
  assertTerminalWidthForQr,
  classifyCliExitCode,
  CliError,
  GATEWAY_EXIT_CODES,
  writeExclusive0600,
} from "../../../packages/feishu-gateway/src/cli.ts";
import { GatewayHttpError as ServerGatewayHttpError } from "../../../packages/feishu-gateway/src/protocol.ts";
import { FeishuGatewayClient, GatewayHttpError, type GatewayEvent } from "../../../packages/feishu/src/gateway-client/index.ts";
import { loadGatewayConfig } from "../../../packages/feishu-gateway/src/config.ts";
import {
  CHAT_KIND_GROUP,
  CHAT_MODE_TOPIC,
  CMD_CHAT_MODE,
  CMD_HISTORY,
  CMD_REACTION_PUSH,
  CMD_READ_MESSAGE,
  CMD_RESPONSE,
  CMD_SEND_MESSAGE,
  decodeRichText,
  encodeFrame,
  encodePacket,
  encodeRichText,
  gatewayKeyFilePath,
  MSG_FILE,
  MSG_IMAGE,
  MSG_SYSTEM,
  parseProto,
  ProtoWriter,
  REACTION_ACTION_ADDED,
  REACTION_ACTION_REMOVED,
  USER_SENDER_TYPE,
  WebLoginStore,
  type WebEndpoints,
  type WebMessage,
} from "../../../packages/feishu-gateway/src/feishu-web/index.ts";
import { initGateway } from "../../../packages/feishu-gateway/src/init.ts";
import { startGatewayServer } from "../../../packages/feishu-gateway/src/server.ts";
import { commitGatewayLogin, FeishuGatewayService, GATEWAY_BOUND_OWNER_KEY, performGatewayLogout } from "../../../packages/feishu-gateway/src/service.ts";
import { GatewayStore } from "../../../packages/feishu-gateway/src/store.ts";

function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeWebMsg(overrides: Partial<WebMessage> = {}): WebMessage {
  return {
    id: "80001",
    ownerId: "owner-1",
    kind: 4,
    messageType: "text",
    conversationId: "chat-alpha",
    conversationKind: "group",
    actorId: "actor-9",
    senderType: USER_SENDER_TYPE,
    text: "请确认独立网关上线窗口",
    createdAtMs: Date.now(),
    rootId: "",
    parentId: "",
    threadId: "",
    cid: "cid-in",
    position: 5,
    threadPosition: 0,
    sendToChat: false,
    mentions: [{ id: "owner-1", name: "@我", start: 0, end: 2 }],
    resources: [],
    partial: false,
    unsupported: false,
    ...overrides,
  };
}

function buildMessageBytes(opts: {
  id: string;
  chatId: string;
  actorId: string;
  text: string;
  rootId?: string;
  parentId?: string;
  threadId?: string;
  cid?: string;
  position?: number;
}): Buffer {
  const richContent = encodeRichText([{ text: opts.text }]);
  const w = new ProtoWriter()
    .str(1, opts.id)
    .uint(2, 4)
    .str(3, opts.actorId)
    .uint(4, Math.floor(Date.now() / 1000))
    .bytes(5, new ProtoWriter().bytes(3, richContent).finish())
    .uint(7, USER_SENDER_TYPE)
    .str(10, opts.chatId)
    .uint(13, opts.position ?? 10)
    .uint(46, CHAT_KIND_GROUP);
  if (opts.rootId) w.str(8, opts.rootId);
  if (opts.parentId) w.str(9, opts.parentId);
  if (opts.cid) w.str(12, opts.cid);
  if (opts.threadId) w.str(20, opts.threadId);
  return w.finish();
}

function buildChatBytes(chatId: string, name: string, kind = CHAT_KIND_GROUP, mode = CHAT_MODE_TOPIC): Buffer {
  const w = new ProtoWriter().str(1, chatId).uint(2, kind).str(4, name).uint(39, mode);
  if (kind !== 1) w.uint(20, 1);
  return w.finish();
}

function mapEntry(key: string, val: Buffer): Buffer {
  return new ProtoWriter().str(1, key).bytes(2, val).finish();
}

async function startMockFeishu() {
  const OWNER_ID = "10001";
  const chats = new Map<string, Buffer>([
    ["chat-alpha", buildChatBytes("chat-alpha", "架构评审群")],
    ["chat-secret", buildChatBytes("chat-secret", "高管私密群")],
  ]);
  const messages = new Map<string, Buffer>([
    ["orig-100", buildMessageBytes({ id: "orig-100", chatId: "chat-alpha", actorId: "actor-9", text: "请确认上线窗口", cid: "c-orig", position: 10 })],
  ]);
  const resources = new Map<string, { data: Buffer; name: string; mime: string }>();
  let corruptNextDownload = false;
  let onDownloadHook: (() => void) | undefined;
  let sendCount = 0;
  let uploadCount = 0;
  let seq = 200;

  const parseMultipart = (buf: Buffer, contentType: string): { meta: Record<string, unknown>; file: Buffer } => {
    const m = /boundary=([^\s;]+)/.exec(contentType);
    if (!m) throw new Error("missing boundary");
    const delim = Buffer.from(`--${m[1]}`);
    const p1 = buf.indexOf(delim);
    const p2 = buf.indexOf(delim, p1 + delim.length);
    const p3 = buf.indexOf(delim, p2 + delim.length);
    const part1 = buf.subarray(p1 + delim.length + 2, p2 - 2);
    const part2 = buf.subarray(p2 + delim.length + 2, p3 - 2);
    const sep1 = part1.indexOf("\r\n\r\n");
    const sep2 = part2.indexOf("\r\n\r\n");
    return {
      meta: JSON.parse(part1.subarray(sep1 + 4).toString("utf8")) as Record<string, unknown>,
      file: Buffer.from(part2.subarray(sep2 + 4)),
    };
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const body = Buffer.concat(chunks);

    if (url.pathname === "/uni_api/upload/file") {
      uploadCount++;
      const { meta, file } = parseMultipart(body, String(req.headers["content-type"] ?? ""));
      const key = `res_v3_${uploadCount}`;
      resources.set(key, {
        data: file,
        name: String(meta.name ?? ""),
        mime: String(meta.mime ?? "application/octet-stream"),
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 0, file: { file_key: key, name: meta.name, size: file.length } }));
      return;
    }
    if (url.pathname === "/uni_api/download/file") {
      const dataParam = JSON.parse(url.searchParams.get("data") ?? "{}") as { file_key?: string };
      const item = resources.get(dataParam.file_key ?? "");
      if (!item) {
        res.writeHead(404);
        res.end();
        return;
      }
      const out = Buffer.from(item.data);
      if (onDownloadHook) {
        const hook = onDownloadHook;
        onDownloadHook = undefined;
        hook();
      }
      if (corruptNextDownload) {
        corruptNextDownload = false;
        out[0] = out[0] ^ 0xff;
      }
      res.writeHead(200, { "content-type": item.mime || "application/octet-stream" });
      res.end(out);
      return;
    }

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
    if (url.pathname === "/suite/passport/frontier_ticket/") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 0, ticket: "ticket-gw" }));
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
        const reqFields = parseProto(payload);
        const reqChat = reqFields.str(1);
        const wanted = new Set(reqFields.allUints(2).map(Number));
        const out = new ProtoWriter();
        for (const [id, buf] of messages) {
          const parsedMsg = parseProto(buf);
          if (reqChat && parsedMsg.str(10) !== reqChat) continue;
          const pos = parsedMsg.int32(13);
          if (wanted.size > 0 && !wanted.has(pos)) continue;
          out.bytes(1, mapEntry(id, buf));
        }
        res.writeHead(200, { "content-type": "application/x-protobuf" });
        res.end(encodePacket(CMD_RESPONSE, out.finish(), cid));
        return;
      }
      if (cmd === CMD_SEND_MESSAGE) {
        sendCount++;
        const reqFields = parseProto(payload);
        const msgKind = reqFields.uint(1);
        const contentFields = parseProto(reqFields.bytes(2));
        const chatId = reqFields.str(3);
        const rootId = reqFields.str(4);
        const parentId = reqFields.str(5);
        const msgCid = reqFields.str(6);
        const inThread = reqFields.uint(12) === 1;
        const replyId = `rep-${++seq}`;
        let replyBuf: Buffer;
        if (msgKind === MSG_IMAGE) {
          const imgKey = contentFields.str(10);
          const stored = resources.get(imgKey);
          const imgContent = new ProtoWriter()
            .bytes(2, new ProtoWriter().str(1, imgKey).finish())
            .uint(4, stored?.data.length ?? 0)
            .finish();
          const w = new ProtoWriter()
            .str(1, replyId)
            .uint(2, MSG_IMAGE)
            .str(3, OWNER_ID)
            .uint(4, Math.floor(Date.now() / 1000))
            .bytes(5, imgContent)
            .uint(7, USER_SENDER_TYPE)
            .str(10, chatId)
            .str(12, msgCid)
            .uint(13, 11)
            .uint(46, CHAT_KIND_GROUP);
          if (rootId) w.str(8, rootId);
          if (parentId) w.str(9, parentId);
          if (rootId && (inThread || chats.has(chatId))) w.str(20, `th-${rootId}`);
          replyBuf = w.finish();
        } else if (msgKind === MSG_FILE) {
          const fileKey = contentFields.str(6);
          const fileName = contentFields.str(11);
          const fileMime = contentFields.str(12);
          const fileSize = contentFields.uint(13);
          const fileContent = new ProtoWriter()
            .str(1, fileKey)
            .str(2, fileName)
            .uint(3, fileSize)
            .str(4, fileMime)
            .finish();
          const w = new ProtoWriter()
            .str(1, replyId)
            .uint(2, MSG_FILE)
            .str(3, OWNER_ID)
            .uint(4, Math.floor(Date.now() / 1000))
            .bytes(5, fileContent)
            .uint(7, USER_SENDER_TYPE)
            .str(10, chatId)
            .str(12, msgCid)
            .uint(13, 11)
            .uint(46, CHAT_KIND_GROUP);
          if (rootId) w.str(8, rootId);
          if (parentId) w.str(9, parentId);
          if (rootId && (inThread || chats.has(chatId))) w.str(20, `th-${rootId}`);
          replyBuf = w.finish();
        } else {
          const sentText = decodeRichText(contentFields.bytes(14)).text;
          replyBuf = buildMessageBytes({
            id: replyId,
            chatId,
            actorId: OWNER_ID,
            text: sentText,
            rootId,
            parentId,
            threadId: inThread || chats.has(chatId) ? `th-${rootId}` : "",
            cid: msgCid,
            position: 11,
          });
        }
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

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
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
    resourceBaseUrl: `${base}/uni_api`,
    allowInsecureHttp: true,
    extraAllowedHosts: ["127.0.0.1"],
  };
  return {
    endpoints,
    chats,
    messages,
    resources,
    wss,
    setCorruptNextDownload: (v: boolean) => {
      corruptNextDownload = v;
    },
    setNextDownloadHook: (fn: (() => void) | undefined) => {
      onDownloadHook = fn;
    },
    getSendCount: () => sendCount,
    getUploadCount: () => uploadCount,
    async close() {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("independent feishu-gateway daemon (Unix socket, scope isolation, SSE cursor replay, idempotent replies)", () => {
  it("enforces socket permissions, live-socket protection, loopback-only TCP, and distinct token invariants", async () => {
    const dir = makeTmp("pa-gw-sec-");
    const gwDir = path.join(dir, "gw-data");
    const sockPath = path.join(dir, "run", "gateway.sock");
    try {
      // 1) World-accessible socket_mode rejected
      const badModeCfg = path.join(dir, "bad-mode.yaml");
      fs.writeFileSync(badModeCfg, YAML.stringify({ data_dir: gwDir, listen: { socket: sockPath, socket_mode: "0666" } }));
      assert.throws(() => loadGatewayConfig(badModeCfg), /socket_mode/);

      // 2) Wildcard / non-loopback TCP host rejected & required missing config throws (fail-closed)
      const badHostCfg = path.join(dir, "bad-host.yaml");
      fs.writeFileSync(badHostCfg, YAML.stringify({ data_dir: gwDir, listen: { socket: "", host: "0.0.0.0", port: 7879 } }));
      assert.throws(() => loadGatewayConfig(badHostCfg), /回环地址/);
      assert.throws(() => loadGatewayConfig(path.join(dir, "missing-gateway.yaml"), { required: true }), /找不到网关配置文件/);

      // 3) Start live gateway on Unix socket with 0660 mode
      const okCfgPath = path.join(dir, "gateway.yaml");
      fs.writeFileSync(okCfgPath, YAML.stringify({ data_dir: gwDir, listen: { socket: sockPath, socket_mode: "0660" } }));
      const cfg = loadGatewayConfig(okCfgPath);
      const store = new GatewayStore(cfg.dataDir);
      const service = new FeishuGatewayService(cfg, store);

      // Equal read_token and reply_token rejected
      const prevR = process.env.FEISHU_GW_READ_TOKEN;
      const prevW = process.env.FEISHU_GW_REPLY_TOKEN;
      process.env.FEISHU_GW_READ_TOKEN = "same-token-1234567890";
      process.env.FEISHU_GW_REPLY_TOKEN = "same-token-1234567890";
      assert.throws(() => store.resolveTokens(), /必须严格不同/);

      // Env-provided read_token must NOT be written into tokens.json when reply_token is generated
      process.env.FEISHU_GW_READ_TOKEN = "env-read-token-1234567890";
      delete process.env.FEISHU_GW_REPLY_TOKEN;
      const mixed = store.resolveTokens();
      assert.equal(mixed.readSource, "env");
      assert.equal(mixed.replySource, "file");
      const tokenDisk = JSON.parse(fs.readFileSync(store.tokensFile, "utf8")) as Record<string, string>;
      assert.equal(tokenDisk.read_token, undefined, "环境变量提供的令牌不得落盘到 tokens.json");
      assert.equal(tokenDisk.reply_token, mixed.replyToken);

      if (prevR === undefined) delete process.env.FEISHU_GW_READ_TOKEN;
      else process.env.FEISHU_GW_READ_TOKEN = prevR;
      if (prevW === undefined) delete process.env.FEISHU_GW_REPLY_TOKEN;
      else process.env.FEISHU_GW_REPLY_TOKEN = prevW;

      const tokens = store.resolveTokens();
      const server = await startGatewayServer(cfg, service, tokens);
      try {
        const mode = fs.statSync(sockPath).mode & 0o777;
        assert.equal(mode, 0o660);
        assert.equal(fs.statSync(gwDir).mode & 0o777, 0o700, "gateway data_dir must be 0700");
        assert.equal(fs.statSync(store.dbPath).mode & 0o777, 0o600, "gateway.db must be 0600");

        // Malformed unauthenticated HTTP target must return 400 invalid_url and NOT crash the server
        const rawResp = await new Promise<string>((resolve, reject) => {
          const sock = net.connect(sockPath, () => {
            sock.write("GET //[invalid HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
          });
          let out = "";
          sock.setEncoding("utf8");
          sock.on("data", (d) => (out += d));
          sock.on("end", () => resolve(out));
          sock.on("error", reject);
        });
        assert.match(rawResp, /400 Bad Request/);
        assert.match(rawResp, /invalid_url/);

        // Starting a second server on the SAME live Unix socket must fail without unlinking the live socket
        await assert.rejects(startGatewayServer(cfg, service, tokens), /已被另一个运行中的网关实例占用/);
        const client = new FeishuGatewayClient({ socketPath: sockPath, readToken: tokens.readToken, replyToken: tokens.replyToken });
        const health = await client.health();
        assert.equal(health.ok, true);

        // Refuses to unlink a regular file disguised as socket path
        const regularFile = path.join(dir, "not-a-socket");
        fs.writeFileSync(regularFile, "keep-me");
        const badFileCfgPath = path.join(dir, "bad-file.yaml");
        fs.writeFileSync(badFileCfgPath, YAML.stringify({ data_dir: gwDir, listen: { socket: regularFile, socket_mode: "0600" } }));
        await assert.rejects(startGatewayServer(loadGatewayConfig(badFileCfgPath), service, tokens), /不是 Unix Socket/);
        assert.equal(fs.readFileSync(regularFile, "utf8"), "keep-me");

        // Strict scope separation: read_token rejected on /v1/replies; reply_token rejected on /v1/status & /v1/events
        const readOnlyClient = new FeishuGatewayClient({ socketPath: sockPath, readToken: tokens.readToken, replyToken: tokens.readToken });
        await assert.rejects(
          readOnlyClient.sendReply({ chat_id: "c1", message_id: "m1", text: "hi", cid: "cid-scope-test-01" }),
          (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 403 && e.code === "insufficient_scope",
        );

        const replyAsReadClient = new FeishuGatewayClient({ socketPath: sockPath, readToken: tokens.replyToken });
        await assert.rejects(
          replyAsReadClient.status(),
          (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 403 && e.code === "insufficient_scope",
        );
        await assert.rejects(
          replyAsReadClient.listEvents(0, 10),
          (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 403 && e.code === "insufficient_scope",
        );

        // POST /v1/context rejects unsafe anchor.position (> MAX_SAFE_INTEGER / int32) and non-finite limit
        await assert.rejects(
          client.readContext({
            anchor: { id: "1", conversationId: "chat-alpha", rootId: "", parentId: "", threadId: "", position: 1e17, createdAtMs: Date.now() },
          }),
          (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 400 && e.code === "invalid_request",
        );
        await assert.rejects(
          client.readContext({
            anchor: { id: "1", conversationId: "chat-alpha", rootId: "", parentId: "", threadId: "", position: 5, createdAtMs: Date.now() },
            limit: Number.NaN,
          }),
          (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 400 && e.code === "invalid_request",
        );

        // Missing token rejects Promise asynchronously (does not throw synchronously)
        const noTokClient = new FeishuGatewayClient({ socketPath: sockPath });
        await assert.rejects(
          () => noTokClient.health(),
          (e: unknown) => e instanceof GatewayHttpError && e.code === "missing_read_token",
        );
      } finally {
        await server.stop();
        store.close();
      }
      assert.equal(fs.existsSync(sockPath), false, "stopping server cleans up owned Unix socket");

      // Stale Unix socket (left behind after SIGKILL -> ECONNREFUSED) is safely recovered on startup
      const staleSock = path.join(dir, "run", "stale.sock");
      spawnSync(process.execPath, [
        "-e",
        `const net = require("node:net"); const s = net.createServer(); s.listen(${JSON.stringify(staleSock)}, () => process.kill(process.pid, "SIGKILL"));`,
      ]);
      assert.equal(fs.lstatSync(staleSock).isSocket(), true, "SIGKILL 模拟的陈旧 socket 文件应存在");
      const staleCfgPath = path.join(dir, "stale.yaml");
      fs.writeFileSync(staleCfgPath, YAML.stringify({ data_dir: gwDir, listen: { socket: staleSock, socket_mode: "0600" } }));
      const staleStore = new GatewayStore(gwDir);
      const staleSvc = new FeishuGatewayService(loadGatewayConfig(staleCfgPath), staleStore);
      const staleTokens = staleStore.resolveTokens();
      const staleSrv = await startGatewayServer(loadGatewayConfig(staleCfgPath), staleSvc, staleTokens);
      try {
        const staleClient = new FeishuGatewayClient({ socketPath: staleSock, readToken: staleTokens.readToken });
        assert.equal((await staleClient.health()).ok, true);
      } finally {
        await staleSrv.stop();
        staleStore.close();
      }

      // IPv4 + IPv6 loopback TCP (`[::1]`) works end-to-end (including config host bracket normalization)
      const ipv6CfgPath = path.join(dir, "tcp-ipv6.yaml");
      fs.writeFileSync(ipv6CfgPath, YAML.stringify({ data_dir: gwDir, listen: { socket: "", host: "[::1]", port: 7879 } }));
      assert.equal(loadGatewayConfig(ipv6CfgPath).listen.host, "::1");

      for (const host of ["127.0.0.1", "[::1]"]) {
        const tcpStore = new GatewayStore(gwDir);
        const tcpTokens = tcpStore.resolveTokens();
        const tcpCfg = { ...loadGatewayConfig(okCfgPath), socketPath: "", listen: { socket: "", socket_mode: "0600", host: host.replace(/^\[|\]$/g, ""), port: 0 } };
        const tcpSvc = new FeishuGatewayService(tcpCfg, tcpStore);
        let tcpSrv;
        try {
          tcpSrv = await startGatewayServer(tcpCfg, tcpSvc, tcpTokens);
        } catch (e) {
          tcpStore.close();
          if (host === "[::1]" && ["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes((e as NodeJS.ErrnoException).code ?? "")) continue;
          throw e;
        }
        try {
          const tcpClient = new FeishuGatewayClient({ baseUrl: tcpSrv.url!, readToken: tcpTokens.readToken });
          const h = await tcpClient.health();
          assert.equal(h.ok, true);
        } finally {
          await tcpSrv.stop();
          tcpStore.close();
        }
      }

      // SSE catch-up error after writeHead(200) must cleanly drop ONLY that stream without crashing server (no ERR_HTTP_HEADERS_SENT)
      const errSock = path.join(dir, "run", "sse-err.sock");
      const errCfgPath = path.join(dir, "sse-err.yaml");
      fs.writeFileSync(errCfgPath, YAML.stringify({ data_dir: gwDir, listen: { socket: errSock, socket_mode: "0600" } }));
      const errStore = new GatewayStore(gwDir);
      const errSvc = new FeishuGatewayService(loadGatewayConfig(errCfgPath), errStore);
      const origList = errSvc.listEvents.bind(errSvc);
      let failOnce = true;
      errSvc.listEvents = ((after?: number, limit?: number) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("simulated transient SQLITE_BUSY");
        }
        return origList(after, limit);
      }) as typeof errSvc.listEvents;
      const errTokens = errStore.resolveTokens();
      const errSrv = await startGatewayServer(loadGatewayConfig(errCfgPath), errSvc, errTokens);
      try {
        const errClient = new FeishuGatewayClient({ socketPath: errSock, readToken: errTokens.readToken });
        await assert.rejects(
          errClient.streamEvents({ after: 0, signal: new AbortController().signal, onEvent: () => undefined }),
          /stream_closed|socket hang up|ECONNRESET/i,
        );
        // Server must still be alive and healthy after the failed stream
        assert.equal((await errClient.health()).ok, true);
      } finally {
        await errSrv.stop();
        errStore.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("streams live events over Unix socket SSE, scrubs recalls, enforces gateway deny_chats, and catches up after Avatar restart with zero loss", async () => {
    const dir = makeTmp("pa-gw-e2e-");
    const gwDir = path.join(dir, "gw");
    const appDir = path.join(dir, "avatar");
    const sockPath = path.join(dir, "gateway.sock");
    const gwCfgPath = path.join(dir, "gateway.yaml");
    const appCfgPath = path.join(dir, "config.yaml");

    fs.writeFileSync(
      gwCfgPath,
      YAML.stringify({
        data_dir: gwDir,
        listen: { socket: sockPath, socket_mode: "0600" },
        allow_reply: false,
        deny_chats: ["chat-secret", "机密"],
      }),
    );
    fs.writeFileSync(
      appCfgPath,
      YAML.stringify({
        config_version: 2,
        data_dir: appDir,
        owner: { open_id: "ou_owner" },
        cards: { enabled: false },
        harnesses: { brain: { type: "acpx", agent: "claude" } },
        roles: { brain: "brain", reviewer: "brain" },
        context: {
          enabled: true,
          understand: true,
          groups: "spoken",
        },
        delivery: {
          enabled: true,
          gateway: {
            enabled: true,
            gateway_socket: sockPath,
            send_replies: false,
            agent_trigger: true,
          },
        },
      }),
    );

    const gwCfg = loadGatewayConfig(gwCfgPath);
    const gwStore = new GatewayStore(gwCfg.dataDir);
    const gwService = new FeishuGatewayService(gwCfg, gwStore);
    const tokens = gwStore.resolveTokens();
    const gwServer = await startGatewayServer(gwCfg, gwService, tokens, { heartbeatMs: 1_000 });

    const app = createApp(loadConfig(appCfgPath));
    const svc = new ContextService(app);
    const gwClient = new FeishuGatewayClient({ socketPath: sockPath, readToken: tokens.readToken, replyToken: tokens.replyToken });
    const agentTriggers: { message_id: string; prompt: string }[] = [];

    const bridge = new PersonalWebBridge(app, {
      gatewayClient: gwClient,
      watchIntervalMs: 100,
      onAgentTrigger: (t) => agentTriggers.push({ message_id: t.message_id, prompt: t.prompt }),
      onNeedsLogin: () => undefined,
    });

    try {
      // 1) Gateway-side deny_chats drops denied message before SQLite ingest
      const dropped = await gwService.handleMessage(makeWebMsg({ id: "m-secret", actorId: "owner-1", conversationId: "chat-secret", text: "@我 高管机密" }));
      assert.equal(dropped, null);
      assert.equal(gwStore.listEvents(0, 50).events.length, 0);

      // 2) Start Avatar bridge -> receive live Agent trigger message 1 over SSE without writing to ctx_obs
      bridge.start();
      await gwService.handleMessage(makeWebMsg({ id: "m-live-1", actorId: "owner-1", conversationId: "chat-alpha", text: "@我 第一条实时消息" }));
      const waitUntil = async (cond: () => boolean, ms = 3_000) => {
        const deadline = Date.now() + ms;
        while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
        assert.ok(cond(), "condition timed out");
      };
      await waitUntil(() => agentTriggers.some((t) => t.message_id === "m-live-1") && bridge.cursor() >= 1);
      assert.equal(agentTriggers[0].prompt, "第一条实时消息");
      assert.equal(svc.store.obs("pw:m-live-1"), undefined, "实时网关消息不得写入 ctx_obs");
      const cursorBeforeRestart = bridge.cursor();

      // 3) Simulate Avatar restart: stop bridge while gateway stays up and ingests m-missed-2 + recalls m-live-1
      bridge.stop();
      await gwService.handleMessage(makeWebMsg({ id: "m-missed-2", actorId: "owner-1", conversationId: "chat-alpha", text: "@我 主进程重启期间到达的消息" }));
      await gwService.handleMessage(makeWebMsg({ id: "m-live-1", conversationId: "chat-alpha", text: "", unsupported: true }));

      // Verify gateway scrubbed historical payload of recalled m-live-1 from SQLite
      const rawEvents = gwStore.listEvents(0, 50).events;
      assert.equal(
        rawEvents.some((e: GatewayEvent) => e.kind === "message" && e.message_id === "m-live-1"),
        false,
        "撤回消息的历史正文必须已从网关缓存擦除",
      );
      assert.equal(
        rawEvents.some((e: GatewayEvent) => e.kind === "delete" && e.message_id === "m-live-1"),
        true,
      );

      // 4) Restart Avatar bridge -> catches up seamlessly from persisted cursor without losing m-missed-2
      const bridge2 = new PersonalWebBridge(app, {
        gatewayClient: gwClient,
        watchIntervalMs: 100,
        onAgentTrigger: (t) => agentTriggers.push({ message_id: t.message_id, prompt: t.prompt }),
        onNeedsLogin: () => undefined,
      });
      bridge2.start();
      try {
        await waitUntil(() => agentTriggers.some((t) => t.message_id === "m-missed-2") && bridge2.cursor() > cursorBeforeRestart);
        assert.deepEqual(agentTriggers.map((t) => t.message_id), ["m-live-1", "m-missed-2"]);
        assert.equal(agentTriggers[1].prompt, "主进程重启期间到达的消息");
        assert.equal(svc.store.obs("pw:m-missed-2"), undefined);
      } finally {
        bridge2.stop();
      }

      // 5) Full prune (min_seq=0, latest_seq>0) sets truncated=true
      gwStore.db.prepare("DELETE FROM gw_events").run();
      const emptyGap = await gwClient.listEvents(1, 50);
      assert.equal(emptyGap.truncated, true, "全量清空后 min_seq=0 且 after < latest_seq 仍必须报 truncated=true");

      // 6) Newly added deny_chats scrubs already-cached history on gateway restart
      await gwService.handleMessage(makeWebMsg({ id: "m-newly-denied", conversationId: "chat-to-ban", text: "旧敏感消息" }));
      assert.ok(gwStore.listEvents(0, 50).events.some((e) => e.message_id === "m-newly-denied"));
      const gwCfgWithBan = { ...gwCfg, deny_chats: [...gwCfg.deny_chats, "chat-to-ban"] };
      const gwSvcAfterBan = new FeishuGatewayService(gwCfgWithBan, gwStore);
      assert.equal(
        gwSvcAfterBan.listEvents(0, 50).events.some((e) => e.message_id === "m-newly-denied"),
        false,
        "新增 deny_chats 重启后必须擦除已缓存的敏感消息",
      );

      // 7) Gateway DB reset (local cursor > latest_seq): SSE emits gap, bridge resets cursor, and receives new seq=1 trigger
      const freshDir = path.join(dir, "gw-reset");
      const resetSock = path.join(dir, "gw-reset.sock");
      const resetCfgPath = path.join(dir, "gw-reset.yaml");
      fs.writeFileSync(resetCfgPath, YAML.stringify({ data_dir: freshDir, listen: { socket: resetSock, socket_mode: "0600" } }));
      const resetCfg = loadGatewayConfig(resetCfgPath);
      const resetStore = new GatewayStore(resetCfg.dataDir);
      const resetSvc = new FeishuGatewayService(resetCfg, resetStore);
      const resetTokens = resetStore.resolveTokens();
      const resetServer = await startGatewayServer(resetCfg, resetSvc, resetTokens, { heartbeatMs: 1_000 });
      const resetClient = new FeishuGatewayClient({ socketPath: resetSock, readToken: resetTokens.readToken });
      app.store.set("pw.gateway.cursor", "9999");
      const resetTriggers: string[] = [];
      const bridge3 = new PersonalWebBridge(app, {
        gatewayClient: resetClient,
        watchIntervalMs: 50,
        onAgentTrigger: (t) => resetTriggers.push(t.message_id),
        onNeedsLogin: () => undefined,
      });
      try {
        bridge3.start();
        await waitUntil(() => bridge3.cursor() === 0);
        await resetSvc.handleMessage(makeWebMsg({ id: "m-new-db-1", actorId: "owner-1", conversationId: "chat-alpha", text: "@我 新库第一条消息" }));
        await waitUntil(() => resetTriggers.includes("m-new-db-1") && bridge3.cursor() === 1);
        assert.deepEqual(resetTriggers, ["m-new-db-1"]);
        assert.equal(svc.store.obs("pw:m-new-db-1"), undefined);
      } finally {
        bridge3.stop();
        await resetSvc.stop();
        await resetServer.stop();
        resetStore.close();
      }

      // 8) Slow onEvent consumer (> idleTimeoutMs) must NOT be killed by idleTimer while paused in pump()
      const slowCtrl = new AbortController();
      let slowSeen = 0;
      const slowStream = gwClient.streamEvents({
        after: 0,
        signal: slowCtrl.signal,
        idleTimeoutMs: 120,
        onEvent: async () => {
          slowSeen++;
          await new Promise((r) => setTimeout(r, 200));
          slowCtrl.abort();
        },
      });
      await gwService.handleMessage(makeWebMsg({ id: "m-slow-1", conversationId: "chat-alpha", text: "慢消费测试" }));
      await slowStream;
      assert.ok(slowSeen >= 1, "慢消费回调超过 idleTimeoutMs 时不得误报 stream_idle_timeout");
    } finally {
      bridge.stop();
      await gwService.stop();
      await gwServer.stop();
      gwStore.close();
      app.store.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces gateway allow_reply gate, cid idempotency, cid mismatch, ambiguous sending lock, and readback-only recovery end-to-end", async () => {
    const dir = makeTmp("pa-gw-reply-");
    const gwDir = path.join(dir, "gw");
    const sockPath = path.join(dir, "gateway.sock");
    const gwCfgPath = path.join(dir, "gateway.yaml");
    const prevKey = process.env.FEISHU_GW_KEY;
    process.env.FEISHU_GW_KEY = "reply-test-encryption-key-012345";

    const mockFeishu = await startMockFeishu();
    fs.writeFileSync(
      gwCfgPath,
      YAML.stringify({
        data_dir: gwDir,
        listen: { socket: sockPath, socket_mode: "0600" },
        allow_reply: false,
        deny_chats: ["chat-secret"],
      }),
    );

    const gwCfg = loadGatewayConfig(gwCfgPath);
    const gwStore = new GatewayStore(gwCfg.dataDir);
    const gwService = new FeishuGatewayService(gwCfg, gwStore, {
      clientOptions: { endpoints: mockFeishu.endpoints },
    });
    gwService.loginStore.save({
      owner_id: "10001",
      owner_name: "Owner",
      owner_open_id: "ou_owner",
      cookies: [{ name: "session", value: "s-live", domain: "127.0.0.1", path: "/" }],
    });
    const tokens = gwStore.resolveTokens();
    const gwServer = await startGatewayServer(gwCfg, gwService, tokens);
    const client = new FeishuGatewayClient({ socketPath: sockPath, readToken: tokens.readToken, replyToken: tokens.replyToken });

    try {
      // 1) allow_reply: false -> permanent 403 reply_disabled
      await assert.rejects(
        client.sendReply({ chat_id: "chat-alpha", message_id: "orig-100", text: "收到，周四上线", cid: "cid-reply-0001" }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 403 && e.code === "reply_disabled" && e.permanent === true,
      );
      assert.equal(mockFeishu.getSendCount(), 0);

      // 2) Enable allow_reply -> first call sends & verifies; second call with same cid returns cached verified without re-sending
      gwCfg.allow_reply = true;
      const r1 = await client.sendReply({ chat_id: "chat-alpha", message_id: "orig-100", text: "收到，周四上线", cid: "cid-reply-0001" });
      assert.equal(r1.verified, true);
      assert.equal(mockFeishu.getSendCount(), 1);

      const r2 = await client.sendReply({ chat_id: "chat-alpha", message_id: "orig-100", text: "收到，周四上线", cid: "cid-reply-0001" });
      assert.equal(r2.replyId, r1.replyId);
      assert.equal(mockFeishu.getSendCount(), 1, "同 cid 重试绝不二次发包");

      // 2b) 客户端已关闭发送（readback_only）：没有 created 记录时拒绝新发送
      await assert.rejects(
        client.sendReply({ chat_id: "chat-alpha", message_id: "orig-100", text: "关掉开关后不应发出", cid: "cid-readback-only-1", readback_only: true }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 403 && e.code === "reply_disabled" && e.permanent === true,
      );
      // 2c) 客户端关键字规则按实时会话名（“架构评审群”）核对，精确规则 client_deny_exact 不做子串误拦
      await assert.rejects(
        client.sendReply({ chat_id: "chat-alpha", message_id: "orig-100", text: "客户端规则命中", cid: "cid-client-deny-1", client_deny: ["评审"] }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 403 && e.code === "chat_denied" && e.permanent === true,
      );
      await assert.rejects(
        client.sendReply({ chat_id: "chat-alpha", message_id: "orig-100", text: "精确名命中", cid: "cid-client-exact-hit", client_deny_exact: ["架构评审群"] }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 403 && e.code === "chat_denied" && e.permanent === true,
      );
      await assert.rejects(
        client.sendReply({
          chat_id: "chat-alpha",
          message_id: "orig-100",
          text: "非法规则",
          cid: "cid-bad-exact-1",
          client_deny_exact: [123 as unknown as string],
        }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 400 && e.code === "invalid_request",
      );
      assert.equal(mockFeishu.getSendCount(), 1, "readback_only 与客户端排除规则都不能发包");
      // 精确名 "架构" 不得误拦 "架构评审群"（允许发送）
      const rExactNoHit = await client.sendReply({
        chat_id: "chat-alpha",
        message_id: "orig-100",
        text: "短精确名不误拦",
        cid: "cid-client-exact-ok",
        client_deny_exact: ["架构"],
      });
      assert.equal(rExactNoHit.verified, true);
      assert.equal(mockFeishu.getSendCount(), 2);

      // 2d) 事件库实例标识稳定，续拉游标覆盖被过滤的事件
      const st1 = await client.status();
      const st2 = await client.status();
      assert.ok(st1.db_epoch && st1.db_epoch === st2.db_epoch);
      assert.equal(gwStore.listEvents(0, 10).next_after, 0, "空库时 next_after 保持原游标");

      // 3) Reusing same cid with different text or different message_id -> permanent 409 cid_mismatch
      await assert.rejects(
        client.sendReply({ chat_id: "chat-alpha", message_id: "orig-100", text: "改成周五上线", cid: "cid-reply-0001" }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 409 && e.code === "cid_mismatch" && e.permanent === true,
      );
      await assert.rejects(
        client.sendReply({ chat_id: "chat-alpha", message_id: "orig-other", text: "收到，周四上线", cid: "cid-reply-0001" }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 409 && e.code === "cid_mismatch" && e.permanent === true,
      );

      // 3b) expected_owner_id mismatch -> permanent 409 account_mismatch
      await assert.rejects(
        client.sendReply({ chat_id: "chat-alpha", message_id: "orig-100", text: "新回复", cid: "cid-owner-mismatch", expected_owner_id: "99999" }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 409 && e.code === "account_mismatch" && e.permanent === true,
      );

      // 4) Gateway deny_chats blocks reply with permanent 403 chat_denied
      await assert.rejects(
        client.sendReply({ chat_id: "chat-secret", message_id: "orig-100", text: "不允许发", cid: "cid-reply-denied-1" }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 403 && e.code === "chat_denied" && e.permanent === true,
      );

      // 5) Ambiguous sending record -> permanent 409 ambiguous_delivery; concurrent in-flight cid -> retryable 409 delivery_in_flight
      gwStore.saveDelivery({
        cid: "cid-ambiguous-01",
        status: "sending",
        reply_id: "",
        chat_id: "chat-alpha",
        root_id: "orig-100",
        parent_id: "orig-100",
        threaded: false,
        thread_id: "",
        text_hash: gwStore.getDelivery("cid-reply-0001")!.text_hash,
        updated_at: Date.now(),
      });
      await assert.rejects(
        client.sendReply({ chat_id: "chat-alpha", message_id: "orig-100", text: "收到，周四上线", cid: "cid-ambiguous-01" }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 409 && e.code === "ambiguous_delivery" && e.permanent === true,
      );
      (gwService as unknown as { inFlightCids: Set<string> }).inFlightCids.add("cid-ambiguous-01");
      try {
        await assert.rejects(
          client.sendReply({ chat_id: "chat-alpha", message_id: "orig-100", text: "收到，周四上线", cid: "cid-ambiguous-01" }),
          (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 409 && e.code === "delivery_in_flight" && e.permanent === false,
        );
      } finally {
        (gwService as unknown as { inFlightCids: Set<string> }).inFlightCids.delete("cid-ambiguous-01");
      }
      assert.equal(mockFeishu.getSendCount(), 2);

      // 6) Created (readback-only) completes verification even after allow_reply is turned back to false AND client sends readback_only=true
      const prevSendCount = mockFeishu.getSendCount();
      gwCfg.allow_reply = false;
      gwStore.saveDelivery({
        cid: "cid-reply-0001",
        status: "created",
        reply_id: r1.replyId,
        chat_id: "chat-alpha",
        root_id: r1.rootId,
        parent_id: r1.parentId,
        threaded: false,
        thread_id: "",
        text_hash: gwStore.getDelivery("cid-reply-0001")!.text_hash,
        updated_at: Date.now(),
      });
      const rRecovered = await client.sendReply({
        chat_id: "chat-alpha",
        message_id: "orig-100",
        text: "收到，周四上线",
        cid: "cid-reply-0001",
        readback_only: true,
      });
      assert.equal(rRecovered.verified, true);
      assert.equal(gwStore.getDelivery("cid-reply-0001")?.status, "verified", "回读恢复后必须落库为 verified");
      assert.equal(mockFeishu.getSendCount(), prevSendCount, "created 状态回读恢复绝不二次发包，即使 allow_reply=false 且 readback_only=true 也可完成核验");

      // 6a) 富文本 Markdown 回复与升级前旧版纯文本 created 记录均可通过网关 readbackOnly 恢复核验
      gwCfg.allow_reply = true;
      const mdReplyText = "- **排查问题**：已确认原因。\n──────────────────\nAI 代答，未经本人确认，仅供参考。";
      const rMd = await client.sendReply({
        chat_id: "chat-alpha",
        message_id: "orig-100",
        text: mdReplyText,
        cid: "cid-reply-md-01",
      });
      assert.equal(rMd.verified, true);
      const sendsAfterMd = mockFeishu.getSendCount();
      gwCfg.allow_reply = false;
      gwStore.saveDelivery({
        cid: "cid-reply-md-01",
        status: "created",
        reply_id: rMd.replyId,
        chat_id: "chat-alpha",
        root_id: rMd.rootId,
        parent_id: rMd.parentId,
        threaded: false,
        thread_id: "",
        text_hash: gwStore.getDelivery("cid-reply-md-01")!.text_hash,
        updated_at: Date.now(),
      });
      const rMdRecovered = await client.sendReply({
        chat_id: "chat-alpha",
        message_id: "orig-100",
        text: mdReplyText,
        cid: "cid-reply-md-01",
        readback_only: true,
      });
      assert.equal(rMdRecovered.verified, true);
      assert.equal(gwStore.getDelivery("cid-reply-md-01")?.status, "verified");
      assert.equal(mockFeishu.getSendCount(), sendsAfterMd, "富文本回复 readbackOnly 恢复不得二次发包");

      const legacyText = "**升级前旧版原样发送**";
      mockFeishu.messages.set(
        "rep-legacy-md-1",
        buildMessageBytes({
          id: "rep-legacy-md-1",
          chatId: "chat-alpha",
          actorId: "10001",
          text: legacyText,
          rootId: "orig-100",
          parentId: "orig-100",
          threadId: "th-orig-100",
          cid: "cid-reply-legacy-01",
          position: 12,
        }),
      );
      gwStore.saveDelivery({
        cid: "cid-reply-legacy-01",
        status: "created",
        reply_id: "rep-legacy-md-1",
        chat_id: "chat-alpha",
        root_id: "orig-100",
        parent_id: "orig-100",
        threaded: true,
        thread_id: "",
        text_hash: crypto.createHash("sha256").update(legacyText, "utf8").digest("hex"),
        updated_at: Date.now(),
      });
      const rLegacyRecovered = await client.sendReply({
        chat_id: "chat-alpha",
        message_id: "orig-100",
        text: legacyText,
        cid: "cid-reply-legacy-01",
        readback_only: true,
      });
      assert.equal(rLegacyRecovered.verified, true);
      assert.equal(gwStore.getDelivery("cid-reply-legacy-01")?.status, "verified");
      assert.equal(mockFeishu.getSendCount(), sendsAfterMd, "旧版纯文本 created 恢复走 allowRawTextFallback 且不得二次发包");

      // 6b) 查会话名失败且无缓存名拒绝 ACK；readChat 成功返回空名（私聊）正常落库且标记 chatNameResolved=true
      const failingClient = {
        owner: () => ({ id: "10001", name: "Owner" }),
        readChat: async () => {
          throw new Error("readChat timeout");
        },
      } as unknown as Parameters<FeishuGatewayService["handleMessage"]>[1];
      const emptyNameClient = {
        owner: () => ({ id: "10001", name: "Owner" }),
        readChat: async () => ({ id: "dm-empty", name: "", kind: 1, mode: 0 }),
      } as unknown as Parameters<FeishuGatewayService["handleMessage"]>[1];
      const unnamed = makeWebMsg({ id: "msg-unnamed-1", conversationId: "chat-unnamed", text: "@Owner 帮忙看下" });
      const prevDeny = gwCfg.deny_chats;
      gwCfg.deny_chats = [];
      try {
        await assert.rejects(gwService.handleMessage(unnamed, failingClient), /查询会话名称失败/, "网关没有排除规则时也不能在查名失败且无缓存的情况下放行");
        const evDmEmpty = await gwService.handleMessage(
          makeWebMsg({ id: "msg-dm-empty", conversationId: "dm-empty", conversationKind: "dm", text: "你好" }),
          emptyNameClient,
        );
        assert.equal(evDmEmpty?.kind, "message");
        assert.equal(evDmEmpty.kind === "message" ? evDmEmpty.message.chatNameResolved : false, true, "readChat 成功返回空名应标记 chatNameResolved=true");
        gwStore.upsertChat("chat-unnamed", "临时项目群");
        const ev = await gwService.handleMessage(unnamed, failingClient);
        assert.equal(ev?.kind === "message" ? ev.message.chatName : "", "临时项目群", "有缓存名时用缓存名下发");
        assert.equal(ev?.kind === "message" ? ev.message.chatNameResolved : false, true);
      } finally {
        gwCfg.deny_chats = prevDeny;
      }
      const page = gwStore.listEvents(0, 1);
      assert.equal(page.next_after, page.events[0]?.seq);

      // 7) Live start()/stop() graceful shutdown completes cleanly before store.close()
      gwService.start();
      const waitLive = Date.now() + 3_000;
      while (gwService.status().state !== "listening" && Date.now() < waitLive) await new Promise((r) => setTimeout(r, 20));
      assert.equal(gwService.status().state, "listening");
      // Also test POST /v1/context on live connected gateway (allowed chat + denied chat)
      const ctxResp = await client.readContext({
        anchor: { id: "msg-trigger-11", conversationId: "chat-alpha", rootId: "", parentId: "", threadId: "", position: 11, createdAtMs: Date.now() },
        limit: 5,
      });
      assert.equal(ctxResp.owner_id, "10001");
      assert.ok(ctxResp.messages.some((m) => m.id === "orig-100"));
      await assert.rejects(
        client.readContext({
          anchor: { id: "msg-trigger-11", conversationId: "chat-secret", rootId: "", parentId: "", threadId: "", position: 11, createdAtMs: Date.now() },
        }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 403 && e.code === "chat_denied",
      );
    } finally {
      await gwService.stop();
      await gwServer.stop();
      gwStore.close();
      await mockFeishu.close();
      if (prevKey === undefined) delete process.env.FEISHU_GW_KEY;
      else process.env.FEISHU_GW_KEY = prevKey;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resets event cache/chats/deliveries and rotates db_epoch on --force-switch-account, drops stale-owner pushes, and guards tokens against conflicting file generation", async () => {
    const dir = makeTmp("pa-gw-switch-");
    const gwDir = path.join(dir, "gw");
    const credDir = path.join(dir, "creds");
    const gwCfgPath = path.join(dir, "gateway.yaml");
    const prevKey = process.env.FEISHU_GW_KEY;
    const prevCredDir = process.env.CREDENTIALS_DIRECTORY;
    const prevRead = process.env.FEISHU_GW_READ_TOKEN;
    const prevReply = process.env.FEISHU_GW_REPLY_TOKEN;
    process.env.FEISHU_GW_KEY = "switch-account-test-key-01234567";
    delete process.env.CREDENTIALS_DIRECTORY;
    delete process.env.FEISHU_GW_READ_TOKEN;
    delete process.env.FEISHU_GW_REPLY_TOKEN;

    fs.writeFileSync(
      gwCfgPath,
      YAML.stringify({
        data_dir: gwDir,
        listen: { socket: path.join(dir, "gateway.sock"), socket_mode: "0600" },
        allow_reply: false,
      }),
    );

    const gwCfg = loadGatewayConfig(gwCfgPath);
    const gwStore = new GatewayStore(gwCfg.dataDir);
    const loginStore = new WebLoginStore(gwCfg.dataDir);
    const gwService = new FeishuGatewayService(gwCfg, gwStore);

    try {
      // 1) 首次登录账号 10001 并写入事件、会话名、投递记录与运行状态
      const first = commitGatewayLogin(gwStore, loginStore, {
        owner_id: "10001",
        owner_name: "Alice",
        cookies: [{ name: "session", value: "s-alice", domain: "feishu.cn", path: "/" }],
      });
      assert.equal(first.switched, false);
      const epochBefore = gwStore.dbEpoch();
      const ev1 = gwStore.appendMessage({
        id: "old-msg-1",
        conversationId: "chat-old",
        conversationKind: "group",
        chatName: "旧账号群",
        chatNameResolved: true,
        actorId: "u1",
        senderType: 1,
        text: "旧账号消息",
        rootId: "",
        parentId: "",
        threadId: "",
        position: 1,
        createdAtMs: Date.now(),
        mentions: [],
        resources: [],
        ownerId: "10001",
        ownerName: "Alice",
      });
      assert.equal(ev1.seq, 1);
      gwStore.saveDelivery({
        cid: "cid-old-1",
        status: "verified",
        reply_id: "r1",
        chat_id: "chat-old",
        root_id: "old-msg-1",
        parent_id: "old-msg-1",
        threaded: false,
        thread_id: "",
        text_hash: "abc",
        updated_at: Date.now(),
      });
      gwStore.saveState({
        state: "listening",
        owner_id: "10001",
        owner_name: "Alice",
        since: Date.now(),
        last_message_at: Date.now(),
        last_error: "",
      });

      // 2) 未传 forceSwitch 切换账号 -> 拒绝且保留旧库
      assert.throws(
        () =>
          commitGatewayLogin(gwStore, loginStore, {
            owner_id: "20002",
            owner_name: "Bob",
            cookies: [{ name: "session", value: "s-bob", domain: "feishu.cn", path: "/" }],
          }),
        /不一致/,
      );
      assert.equal(gwStore.seqStats().cached_events, 1);
      assert.equal(gwStore.dbEpoch(), epochBefore);

      // 3) --force-switch-account -> 原子清空旧事件/消息/会话/投递与 state，轮换 db_epoch，重置 seq 从 1 开始
      const switched = commitGatewayLogin(
        gwStore,
        loginStore,
        {
          owner_id: "20002",
          owner_name: "Bob",
          cookies: [{ name: "session", value: "s-bob", domain: "feishu.cn", path: "/" }],
        },
        { forceSwitch: true },
      );
      assert.equal(switched.switched, true);
      assert.equal(switched.previousOwnerId, "10001");
      assert.ok(switched.dbEpoch && switched.dbEpoch !== epochBefore);
      assert.equal(gwStore.dbEpoch(), switched.dbEpoch);
      assert.equal(gwStore.getKv(GATEWAY_BOUND_OWNER_KEY), "20002");
      assert.deepEqual(gwStore.seqStats(), { min_seq: 0, latest_seq: 0, cached_events: 0 });
      assert.equal(gwStore.getChatName("chat-old"), "");
      assert.equal(gwStore.hasKnownMessage("old-msg-1"), false);
      assert.equal(gwStore.getDelivery("cid-old-1"), undefined);
      assert.equal(gwStore.loadState(), undefined);

      // 4) 运行中的旧账号长连接若在断开前收到残留推送（含跨 await readChat 的 TOCTOU 竞态），必须丢弃不得污染新库
      const stalePush = await gwService.handleMessage(
        makeWebMsg({ id: "stale-from-alice", conversationId: "chat-old", ownerId: "10001", text: "旧连接残留" }),
      );
      assert.equal(stalePush, null);
      assert.equal(gwStore.seqStats().cached_events, 0);

      // 4b) 复现 handleMessage 在 await client.readChat 期间发生切号的 TOCTOU 竞态：事务内核对 bound_owner_id 必须回滚并丢弃
      let releaseReadChat!: () => void;
      const readChatStarted = new Promise<void>((resolve) => {
        const fakeBobClient = {
          owner: () => ({ id: "20002", name: "Bob" }),
          readChat: async () => {
            resolve();
            await new Promise<void>((r) => {
              releaseReadChat = r;
            });
            return { id: "chat-toctou", name: "Bob旧群", kind: 2, mode: 0 };
          },
          readContext: async () => [],
        } as unknown as Parameters<FeishuGatewayService["handleMessage"]>[1];
        (gwService as unknown as { client?: unknown }).client = fakeBobClient;
      });
      const inFlightMsg = gwService.handleMessage(
        makeWebMsg({ id: "toctou-bob-1", conversationId: "chat-toctou", ownerId: "20002", text: "切号前发出的推送" }),
        (gwService as unknown as { client?: Parameters<FeishuGatewayService["handleMessage"]>[1] }).client,
      );
      await readChatStarted;
      // 在 readChat 挂起期间强制切换到第三个账号 30003
      commitGatewayLogin(
        gwStore,
        loginStore,
        {
          owner_id: "30003",
          owner_name: "Carol",
          cookies: [{ name: "session", value: "s-carol", domain: "feishu.cn", path: "/" }],
        },
        { forceSwitch: true },
      );
      releaseReadChat();
      const toctouEv = await inFlightMsg;
      assert.equal(toctouEv, null, "跨 readChat 发生切号后事务内必须放弃写入旧账号消息");
      assert.equal(gwStore.seqStats().cached_events, 0);
      assert.equal(gwStore.getChatName("chat-toctou"), "");

      // 4c) 切号后 watchTimer 未触发前 this.client 仍为旧账号 20002：readContext 与 sendReply 均不得复用旧 client
      await assert.rejects(
        gwService.readContext({
          anchor: { id: "m1", conversationId: "chat-toctou", rootId: "", parentId: "", threadId: "", position: 1, createdAtMs: Date.now() },
        }),
        (e: unknown) => e instanceof ServerGatewayHttpError && e.statusCode === 503 && e.code === "offline",
        "过期旧账号 client 不得响应 readContext",
      );
      gwCfg.allow_reply = true;
      await assert.rejects(
        gwService.sendReply({
          chat_id: "chat-toctou",
          message_id: "m1",
          text: "旧账号期望回复",
          cid: "cid-stale-owner-01",
          expected_owner_id: "20002",
        }),
        (e: unknown) => e instanceof ServerGatewayHttpError && e.statusCode === 409 && e.code === "account_mismatch",
        "bound_owner_id 优先于过期 this.client，必须拒绝旧 expected_owner_id",
      );
      gwCfg.allow_reply = false;
      (gwService as unknown as { client?: unknown }).client = undefined;

      // 新账号第一条消息 seq 从 1 开始
      const freshEv = await gwService.handleMessage(
        makeWebMsg({ id: "carol-msg-1", conversationId: "chat-carol", ownerId: "30003", text: "新账号首条消息" }),
      );
      assert.equal(freshEv?.seq, 1);

      // 5) systemd LoadCredential / env / 混合模式下记录 token_sources 后，无对应外部令牌时拒绝静默生成冲突 tokens.json
      fs.mkdirSync(credDir, { recursive: true });
      fs.writeFileSync(path.join(credDir, "read-token"), "cred-read-token-0123456789abcdef\n", { mode: 0o600 });
      fs.writeFileSync(path.join(credDir, "reply-token"), "cred-reply-token-0123456789abcdef\n", { mode: 0o600 });
      process.env.CREDENTIALS_DIRECTORY = credDir;
      const fromCred = gwStore.resolveTokens({ rejectConflictingFileGeneration: true });
      assert.equal(fromCred.readSource, "credential");
      assert.equal(fromCred.replySource, "credential");
      gwStore.recordTokenSources(fromCred);
      assert.equal(fs.existsSync(gwStore.tokensFile), false, "LoadCredential 模式不生成 tokens.json");

      // 模拟用户在普通交互式 shell 运行 feishu-gateway tokens / run（无 CREDENTIALS_DIRECTORY）
      delete process.env.CREDENTIALS_DIRECTORY;
      assert.throws(
        () => gwStore.resolveTokens({ rejectConflictingFileGeneration: true }),
        /secrets\/read-token.*--force-file/s,
      );
      assert.equal(fs.existsSync(gwStore.tokensFile), false, "被保护拦截后绝不能静默创建 tokens.json");

      // env 模式与混合模式（read=env, reply=file）同样拒绝在缺环境变量时静默建文件
      gwStore.recordTokenSources({ readSource: "env", replySource: "file" });
      assert.throws(
        () => gwStore.resolveTokens({ rejectConflictingFileGeneration: true }),
        /FEISHU_GW_READ_TOKEN.*--force-file/s,
      );
      assert.equal(fs.existsSync(gwStore.tokensFile), false);

      // 显式 --force-file 允许切换回文件模式
      const forced = gwStore.resolveTokens({ rejectConflictingFileGeneration: false });
      assert.equal(forced.readSource, "file");
      assert.equal(fs.existsSync(gwStore.tokensFile), true);
    } finally {
      gwStore.close();
      if (prevKey === undefined) delete process.env.FEISHU_GW_KEY;
      else process.env.FEISHU_GW_KEY = prevKey;
      if (prevCredDir === undefined) delete process.env.CREDENTIALS_DIRECTORY;
      else process.env.CREDENTIALS_DIRECTORY = prevCredDir;
      if (prevRead === undefined) delete process.env.FEISHU_GW_READ_TOKEN;
      else process.env.FEISHU_GW_READ_TOKEN = prevRead;
      if (prevReply === undefined) delete process.env.FEISHU_GW_REPLY_TOKEN;
      else process.env.FEISHU_GW_REPLY_TOKEN = prevReply;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("initGateway idempotently initializes gateway.yaml, 0600 gw.key, and tokens.json without mutating shell rc, while guarding existing sessions and external creds", () => {
    const dir = makeTmp("pa-gw-init-");
    const prevHome = process.env.HOME;
    const prevKey = process.env.FEISHU_GW_KEY;
    const prevPaKey = process.env.PA_FEISHU_WEB_KEY;
    const prevCredDir = process.env.CREDENTIALS_DIRECTORY;
    const prevRead = process.env.FEISHU_GW_READ_TOKEN;
    const prevReply = process.env.FEISHU_GW_REPLY_TOKEN;
    const prevCfg = process.env.FEISHU_GW_CONFIG;
    const prevGwCredFile = process.env.FEISHU_GW_CRED_FILE;
    const prevPaCredFile = process.env.PA_FEISHU_WEB_CRED_FILE;
    try {
      delete process.env.FEISHU_GW_KEY;
      delete process.env.PA_FEISHU_WEB_KEY;
      delete process.env.CREDENTIALS_DIRECTORY;
      delete process.env.FEISHU_GW_READ_TOKEN;
      delete process.env.FEISHU_GW_REPLY_TOKEN;
      delete process.env.FEISHU_GW_CONFIG;
      delete process.env.FEISHU_GW_CRED_FILE;
      delete process.env.PA_FEISHU_WEB_CRED_FILE;

      // 1) Fresh init creates gateway.yaml (0600), gw.key (0600), and tokens.json (0600) under temp HOME without touching .zshrc
      const fakeHome = path.join(dir, "home");
      fs.mkdirSync(fakeHome, { recursive: true });
      const zshrc = path.join(fakeHome, ".zshrc");
      fs.writeFileSync(zshrc, "# user zshrc sentinel\n", "utf8");
      process.env.HOME = fakeHome;

      const freshCfgPath = path.join(dir, "fresh", "gateway.yaml");
      const first = initGateway({ configPath: freshCfgPath });
      assert.equal(first.configFile, freshCfgPath);
      assert.equal(first.configStatus, "created");
      assert.equal(first.dataDir, path.join(fakeHome, ".feishu-gateway"));
      assert.equal(first.keyStatus, "created");
      assert.equal(first.keySource, "file");
      assert.equal(first.keyFile, gatewayKeyFilePath(first.dataDir));
      assert.equal(first.tokensStatus, "created");
      assert.equal(first.loggedIn, false);
      assert.equal(fs.statSync(freshCfgPath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(first.keyFile!).mode & 0o777, 0o600);
      assert.equal(fs.statSync(first.tokens.file).mode & 0o777, 0o600);
      assert.equal(fs.readFileSync(zshrc, "utf8"), "# user zshrc sentinel\n");

      const firstKey = fs.readFileSync(first.keyFile!, "utf8");
      const firstReadToken = first.tokens.readToken;
      const firstReplyToken = first.tokens.replyToken;

      // Second init is fully idempotent
      const second = initGateway({ configPath: freshCfgPath });
      assert.equal(second.configStatus, "reused");
      assert.equal(second.keyStatus, "reused");
      assert.equal(second.tokensStatus, "reused");
      assert.equal(fs.readFileSync(first.keyFile!, "utf8"), firstKey);
      assert.equal(second.tokens.readToken, firstReadToken);
      assert.equal(second.tokens.replyToken, firstReplyToken);

      // Gateway login + service status work immediately using gw.key without FEISHU_GW_KEY env
      const gwCfg = loadGatewayConfig(freshCfgPath);
      const gwStore = new GatewayStore(gwCfg.dataDir);
      const loginStore = new WebLoginStore(gwCfg.dataDir);
      const svc = new FeishuGatewayService(gwCfg, gwStore);
      try {
        commitGatewayLogin(gwStore, loginStore, {
          owner_id: "init-owner-1",
          owner_name: "InitUser",
          cookies: [{ name: "session", value: "s-init-1", domain: "feishu.cn", path: "/" }],
        });
        const st = svc.status();
        assert.equal(st.logged_in, true);
        assert.equal(st.owner_id, "init-owner-1");
      } finally {
        gwStore.close();
      }
      const afterLogin = initGateway({ configPath: freshCfgPath });
      assert.equal(afterLogin.loggedIn, true);
      assert.equal(afterLogin.ownerLabel, "InitUser");

      // 2) Reuses manually pre-created 0600 gw.key (e.g. umask 077 && openssl rand -hex 32 > gw.key)
      const manualDir = path.join(dir, "manual");
      const manualData = path.join(manualDir, "data");
      const manualCfg = path.join(manualDir, "gateway.yaml");
      fs.mkdirSync(manualData, { recursive: true, mode: 0o700 });
      const manualKeyPath = gatewayKeyFilePath(manualData);
      fs.writeFileSync(manualKeyPath, "deadbeef".repeat(8) + "\n", { mode: 0o600 });
      fs.writeFileSync(
        manualCfg,
        YAML.stringify({ data_dir: manualData, listen: { socket: path.join(manualDir, "gw.sock"), socket_mode: "0600" } }),
        "utf8",
      );
      const manualRes = initGateway({ configPath: manualCfg });
      assert.equal(manualRes.keyStatus, "reused");
      assert.equal(fs.readFileSync(manualKeyPath, "utf8").trim(), "deadbeef".repeat(8));

      // 3) External FEISHU_GW_KEY or CREDENTIALS_DIRECTORY active -> skips creating local gw.key
      const extDir = path.join(dir, "external");
      const extData = path.join(extDir, "data");
      const extCfg = path.join(extDir, "gateway.yaml");
      fs.mkdirSync(extDir, { recursive: true });
      fs.writeFileSync(
        extCfg,
        YAML.stringify({ data_dir: extData, listen: { socket: path.join(extDir, "gw.sock"), socket_mode: "0600" } }),
        "utf8",
      );
      process.env.FEISHU_GW_KEY = "external-env-key-only";
      const extRes = initGateway({ configPath: extCfg });
      assert.equal(extRes.keyStatus, "external");
      assert.equal(extRes.keySource, "env");
      assert.equal(fs.existsSync(gatewayKeyFilePath(extData)), false);
      delete process.env.FEISHU_GW_KEY;

      const extCredDir = path.join(dir, "ext-creds");
      const extCredData = path.join(dir, "ext-cred-data");
      const extCredCfg = path.join(dir, "ext-cred-gateway.yaml");
      fs.mkdirSync(extCredDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(extCredDir, "feishu-gw-key"), "cred-key-secret-0123456789abcdef\n", { mode: 0o600 });
      fs.writeFileSync(path.join(extCredDir, "read-token"), "cred-read-token-0123456789abcdef\n", { mode: 0o600 });
      fs.writeFileSync(path.join(extCredDir, "reply-token"), "cred-reply-token-0123456789abcdef\n", { mode: 0o600 });
      fs.writeFileSync(
        extCredCfg,
        YAML.stringify({ data_dir: extCredData, listen: { socket: path.join(dir, "ext-cred.sock"), socket_mode: "0600" } }),
        "utf8",
      );
      process.env.CREDENTIALS_DIRECTORY = extCredDir;
      const extCredRes = initGateway({ configPath: extCredCfg });
      assert.equal(extCredRes.keyStatus, "external");
      assert.equal(extCredRes.keySource, "credential");
      assert.equal(extCredRes.tokensStatus, "external");
      assert.equal(fs.existsSync(gatewayKeyFilePath(extCredData)), false);
      assert.equal(fs.existsSync(path.join(extCredData, "tokens.json")), false);
      delete process.env.CREDENTIALS_DIRECTORY;

      // 4) Existing encrypted feishu-web.json without gw.key and without env key -> fail-closed without creating gw.key, tokens.json, or gateway.db
      const orphanDir = path.join(dir, "orphan");
      const orphanData = path.join(orphanDir, "data");
      const orphanCfg = path.join(orphanDir, "gateway.yaml");
      fs.mkdirSync(orphanData, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        orphanCfg,
        YAML.stringify({ data_dir: orphanData, listen: { socket: path.join(orphanDir, "gw.sock"), socket_mode: "0600" } }),
        "utf8",
      );
      process.env.FEISHU_GW_KEY = "legacy-secret-key";
      new WebLoginStore(orphanData).save({
        owner_id: "orphan-1",
        owner_name: "Orphan",
        cookies: [{ name: "session", value: "s-orphan", domain: "feishu.cn", path: "/" }],
      });
      delete process.env.FEISHU_GW_KEY;
      assert.throws(() => initGateway({ configPath: orphanCfg }), /feishu-gateway logout/);
      assert.equal(fs.existsSync(gatewayKeyFilePath(orphanData)), false);
      assert.equal(fs.existsSync(path.join(orphanData, "tokens.json")), false);
      assert.equal(fs.existsSync(path.join(orphanData, "gateway.db")), false);

      // 5) Unsafe gw.key permissions (0644) -> fail-closed before touching tokens.json or gateway.db
      const unsafeDir = path.join(dir, "unsafe");
      const unsafeData = path.join(unsafeDir, "data");
      const unsafeCfg = path.join(unsafeDir, "gateway.yaml");
      fs.mkdirSync(unsafeData, { recursive: true, mode: 0o700 });
      fs.writeFileSync(gatewayKeyFilePath(unsafeData), "a".repeat(64) + "\n", { mode: 0o644 });
      fs.chmodSync(gatewayKeyFilePath(unsafeData), 0o644);
      fs.writeFileSync(
        unsafeCfg,
        YAML.stringify({ data_dir: unsafeData, listen: { socket: path.join(unsafeDir, "gw.sock"), socket_mode: "0600" } }),
        "utf8",
      );
      assert.throws(() => initGateway({ configPath: unsafeCfg }), /chmod 600/);
      assert.equal(fs.existsSync(path.join(unsafeData, "tokens.json")), false);
      assert.equal(fs.existsSync(path.join(unsafeData, "gateway.db")), false);

      // 6) systemd LoadCredential conflict guard prevents creating gw.key and tokens.json unless forceFile=true
      const credModeDir = path.join(dir, "cred-mode");
      const credModeData = path.join(credModeDir, "data");
      const credModeCfg = path.join(credModeDir, "gateway.yaml");
      fs.mkdirSync(credModeDir, { recursive: true });
      fs.writeFileSync(
        credModeCfg,
        YAML.stringify({ data_dir: credModeData, listen: { socket: path.join(credModeDir, "gw.sock"), socket_mode: "0600" } }),
        "utf8",
      );
      const credStore = new GatewayStore(credModeData);
      try {
        credStore.recordTokenSources({ readSource: "credential", replySource: "credential" });
      } finally {
        credStore.close();
      }
      assert.throws(() => initGateway({ configPath: credModeCfg }), /--force-file/);
      assert.equal(fs.existsSync(gatewayKeyFilePath(credModeData)), false);
      assert.equal(fs.existsSync(path.join(credModeData, "tokens.json")), false);

      const forcedRes = initGateway({ configPath: credModeCfg, forceFile: true });
      assert.equal(forcedRes.keyStatus, "created");
      assert.equal(forcedRes.tokensStatus, "created");
      assert.equal(fs.existsSync(gatewayKeyFilePath(credModeData)), true);
      assert.equal(fs.existsSync(path.join(credModeData, "tokens.json")), true);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevKey === undefined) delete process.env.FEISHU_GW_KEY;
      else process.env.FEISHU_GW_KEY = prevKey;
      if (prevPaKey === undefined) delete process.env.PA_FEISHU_WEB_KEY;
      else process.env.PA_FEISHU_WEB_KEY = prevPaKey;
      if (prevCredDir === undefined) delete process.env.CREDENTIALS_DIRECTORY;
      else process.env.CREDENTIALS_DIRECTORY = prevCredDir;
      if (prevRead === undefined) delete process.env.FEISHU_GW_READ_TOKEN;
      else process.env.FEISHU_GW_READ_TOKEN = prevRead;
      if (prevReply === undefined) delete process.env.FEISHU_GW_REPLY_TOKEN;
      else process.env.FEISHU_GW_REPLY_TOKEN = prevReply;
      if (prevCfg === undefined) delete process.env.FEISHU_GW_CONFIG;
      else process.env.FEISHU_GW_CONFIG = prevCfg;
      if (prevGwCredFile === undefined) delete process.env.FEISHU_GW_CRED_FILE;
      else process.env.FEISHU_GW_CRED_FILE = prevGwCredFile;
      if (prevPaCredFile === undefined) delete process.env.PA_FEISHU_WEB_CRED_FILE;
      else process.env.PA_FEISHU_WEB_CRED_FILE = prevPaCredFile;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("CLI `feishu-gateway init` creates 0600 gw.key without printing secret or touching ~/.zshrc, and `status` / `login` recognize it", () => {
    const dir = makeTmp("pa-gw-cli-init-");
    const fakeHome = path.join(dir, "home");
    const cfgPath = path.join(dir, "gateway.yaml");
    const dataDir = path.join(dir, "gw-data");
    const cliFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../packages/feishu-gateway/src/cli.ts");
    try {
      fs.mkdirSync(fakeHome, { recursive: true });
      const zshrc = path.join(fakeHome, ".zshrc");
      fs.writeFileSync(zshrc, "# untouched\n", "utf8");
      fs.writeFileSync(
        cfgPath,
        YAML.stringify({ data_dir: dataDir, listen: { socket: path.join(dir, "gw.sock"), socket_mode: "0600" } }),
        "utf8",
      );

      const cleanEnv: NodeJS.ProcessEnv = { ...process.env, HOME: fakeHome };
      delete cleanEnv.FEISHU_GW_KEY;
      delete cleanEnv.PA_FEISHU_WEB_KEY;
      delete cleanEnv.CREDENTIALS_DIRECTORY;
      delete cleanEnv.FEISHU_GW_READ_TOKEN;
      delete cleanEnv.FEISHU_GW_REPLY_TOKEN;
      delete cleanEnv.FEISHU_GW_CONFIG;
      delete cleanEnv.FEISHU_GW_CRED_FILE;
      delete cleanEnv.PA_FEISHU_WEB_CRED_FILE;

      const runCli = (args: string[]) =>
        spawnSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", cliFile, ...args], {
          env: cleanEnv,
          encoding: "utf8",
        });

      // Before init: login fails closed and guides user to `feishu-gateway init`
      const loginBefore = runCli(["login", "--config", cfgPath]);
      assert.notEqual(loginBefore.status, 0);
      assert.match(loginBefore.stderr, /feishu-gateway init/);

      // Run init
      const initRun = runCli(["init", "--config", cfgPath]);
      assert.equal(initRun.status, 0, initRun.stderr);
      const keyFile = gatewayKeyFilePath(dataDir);
      assert.equal(fs.existsSync(keyFile), true);
      assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
      const keySecret = fs.readFileSync(keyFile, "utf8").trim();
      assert.match(keySecret, /^[0-9a-f]{64}$/);
      assert.ok(!initRun.stdout.includes(keySecret), "CLI init must never print raw gw.key secret");
      assert.ok(!initRun.stderr.includes(keySecret), "CLI init must never print raw gw.key secret to stderr");
      const tokenFileJson = JSON.parse(fs.readFileSync(path.join(dataDir, "tokens.json"), "utf8")) as {
        read_token: string;
        reply_token: string;
      };
      assert.ok(!initRun.stdout.includes(tokenFileJson.read_token), "CLI init must not print raw read_token");
      assert.ok(!initRun.stdout.includes(tokenFileJson.reply_token), "CLI init must not print raw reply_token");
      assert.ok(!initRun.stderr.includes(tokenFileJson.read_token), "CLI init must not print raw read_token to stderr");
      assert.ok(!initRun.stderr.includes(tokenFileJson.reply_token), "CLI init must not print raw reply_token to stderr");
      assert.equal(fs.readFileSync(zshrc, "utf8"), "# untouched\n");

      // Status picks up gw.key without FEISHU_GW_KEY env
      const statusRun = runCli(["status", "--config", cfgPath]);
      assert.equal(statusRun.status, 0, statusRun.stderr);
      assert.match(statusRun.stdout, /加密密钥：file（.*gw\.key）/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces durable logout_fence on unknown official logout, blocks session restore, supports --local-only, and clears fence on fresh login", async () => {
    const dir = makeTmp("pa-gw-logout-fence-");
    const gwCfgPath = path.join(dir, "gateway.yaml");
    const gwDir = path.join(dir, "gw-data");
    const prevKey = process.env.FEISHU_GW_KEY;
    process.env.FEISHU_GW_KEY = "logout-fence-test-key-0123456789";

    let failCsrf = true;
    let failLogout = true;
    let revoked = false;
    const srv = http.createServer(async (req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      for await (const _ of req) {
        // drain
      }
      if (u.pathname === "/accounts/web/user") {
        if (revoked) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(`{"code":401}`);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(`{"code":0,"data":{"user":{"id":"10001","name":"Owner"}}}`);
        return;
      }
      if (u.pathname === "/accounts/csrf") {
        if (failCsrf) {
          res.writeHead(502);
          res.end(`{"code":500}`);
          return;
        }
        res.writeHead(200, { "content-type": "application/json", "set-cookie": "swp_csrf_token=csrf-1; Path=/" });
        res.end(`{"code":0}`);
        return;
      }
      if (u.pathname === "/accounts/logout/web") {
        if (failLogout) {
          res.writeHead(502);
          res.end(`{"code":500}`);
          return;
        }
        revoked = true;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(`{"code":0}`);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    const endpoints: WebEndpoints = {
      messengerUrl: `${base}/messenger/`,
      qrInitUrl: `${base}/accounts/qrlogin/init`,
      qrPollUrl: `${base}/accounts/qrlogin/polling`,
      qrRedirectUri: `${base}/next/messenger`,
      profileUrl: `${base}/accounts/web/user?app_id=12`,
      gatewayUrl: `${base}/im/gateway/`,
      ticketUrl: `${base}/suite/passport/frontier_ticket/`,
      websocketUrl: `ws://127.0.0.1:${port}/ws/v2`,
      accountsOrigin: base,
      accountsReferer: `${base}/accounts/page/login`,
      messengerOrigin: base,
      csrfUrl: `${base}/accounts/csrf`,
      logoutUrl: `${base}/accounts/logout/web`,
      allowInsecureHttp: true,
      extraAllowedHosts: ["127.0.0.1"],
    };

    fs.writeFileSync(
      gwCfgPath,
      YAML.stringify({ data_dir: gwDir, listen: { socket: path.join(dir, "gw.sock"), socket_mode: "0600" } }),
    );
    const gwCfg = loadGatewayConfig(gwCfgPath);
    const gwStore = new GatewayStore(gwCfg.dataDir);
    const loginStore = new WebLoginStore(gwCfg.dataDir);
    const gwService = new FeishuGatewayService(gwCfg, gwStore, { clientOptions: { endpoints } });

    try {
      commitGatewayLogin(gwStore, loginStore, {
        owner_id: "10001",
        owner_name: "Owner",
        cookies: [{ name: "session", value: "sess-1", domain: "127.0.0.1", path: "/" }],
      });
      assert.equal(gwService.status().logged_in, true);

      // 0) M2 回归：前置 /accounts/csrf 失败发生在真正注销请求发出之前，不得写入 unknown 护栏，且允许继续重试官方注销
      const preFail = await performGatewayLogout(gwStore, loginStore, { endpoints });
      assert.equal(preFail.ok, false);
      assert.equal(preFail.state, "failed");
      assert.equal(gwStore.getLogoutFence(), undefined, "pre-logout CSRF failure must not lock logout_fence");
      assert.equal(gwService.status().logged_in, true);
      failCsrf = false;

      // 1) Unknown official logout leaves fence=unknown, blocks status()/verifyStatus(), and refuses blind retry
      const unknownRes = await performGatewayLogout(gwStore, loginStore, { endpoints });
      assert.equal(unknownRes.ok, false);
      assert.equal(unknownRes.state, "unknown");
      assert.equal(gwStore.getLogoutFence()?.state, "unknown");
      assert.equal(gwService.status().logged_in, false);
      assert.equal(gwService.status().state, "needs_login");
      await assert.rejects(
        () => gwService.verifyStatus(),
        (e: unknown) => e instanceof ServerGatewayHttpError && e.code === "logout_fence_active",
      );

      // Second official logout attempt refuses blind retry while fence is unknown
      const blockedRetry = await performGatewayLogout(gwStore, loginStore, { endpoints });
      assert.equal(blockedRetry.ok, false);
      assert.equal(blockedRetry.state, "unknown");

      // 2) Fresh login clears logout_fence and restores logged_in=true
      commitGatewayLogin(gwStore, loginStore, {
        owner_id: "10001",
        owner_name: "Owner",
        cookies: [{ name: "session", value: "sess-2", domain: "127.0.0.1", path: "/" }],
      });
      assert.equal(gwStore.getLogoutFence(), undefined);
      assert.equal(gwService.status().logged_in, true);

      // 3) Confirmed official logout revokes session, sets confirmed fence, and deletes local credential file
      failLogout = false;
      const okRes = await performGatewayLogout(gwStore, loginStore, { endpoints });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.state, "confirmed");
      assert.equal(okRes.serverAccepted, true);
      assert.equal(okRes.sessionRevoked, true);
      assert.equal(loginStore.exists(), false);
      assert.equal(gwService.status().logged_in, false);

      // 4) --local-only clears local file and any unknown fence
      commitGatewayLogin(gwStore, loginStore, {
        owner_id: "10001",
        owner_name: "Owner",
        cookies: [{ name: "session", value: "sess-3", domain: "127.0.0.1", path: "/" }],
      });
      gwStore.setLogoutFence({ state: "unknown", owner_id: "10001", session_id: "s", updated_at: Date.now() });
      const localRes = await performGatewayLogout(gwStore, loginStore, { localOnly: true });
      assert.equal(localRes.ok, true);
      assert.equal(localRes.mode, "local_only");
      assert.equal(loginStore.exists(), false);
      assert.equal(gwStore.getLogoutFence(), undefined);
    } finally {
      gwStore.close();
      await new Promise<void>((r) => srv.close(() => r()));
      if (prevKey === undefined) delete process.env.FEISHU_GW_KEY;
      else process.env.FEISHU_GW_KEY = prevKey;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports GET /v1/chats/:id, anchor-free POST /v1/messages/list with HMAC cursor binding, writable guards, and owner DM takeover events", async () => {
    const dir = makeTmp("pa-gw-chat-paging-");
    const mockFeishu = await startMockFeishu();
    const prevKey = process.env.FEISHU_GW_KEY;
    process.env.FEISHU_GW_KEY = "chat-paging-test-key-01234567890";

    const readToken = "read-token-paging-0123456789abcd";
    const replyToken = "reply-token-paging-0123456789abc";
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
      owner_id: "10001",
      owner_name: "Owner",
      cookies: [{ name: "session", value: "sess-1", domain: "127.0.0.1", path: "/" }],
    });

    // Seed self-chat, writable group with 3 messages, and read-only muted group
    mockFeishu.chats.set(
      "chat-self",
      new ProtoWriter().str(1, "chat-self").uint(2, 1).str(3, "m3").str(4, "自聊").str(6, "10001").uint(12, 1).str(32, "m3").finish(),
    );
    mockFeishu.chats.set(
      "chat-muted",
      new ProtoWriter().str(1, "chat-muted").uint(2, CHAT_KIND_GROUP).str(4, "禁言公告群").uint(20, 1).uint(111, 0).finish(),
    );
    mockFeishu.chats.set(
      "chat-secret",
      new ProtoWriter().str(1, "chat-secret").uint(2, CHAT_KIND_GROUP).str(4, "高管私密群").uint(20, 1).uint(111, 0).finish(),
    );
    const nowSec = Math.floor(Date.now() / 1000);
    mockFeishu.messages.set(
      "m1",
      buildMessageBytes({ id: "m1", chatId: "chat-self", actorId: "10001", text: "第一条", position: 1 }),
    );
    mockFeishu.messages.set(
      "m2",
      buildMessageBytes({ id: "m2", chatId: "chat-self", actorId: "10001", text: "第二条", position: 2 }),
    );
    mockFeishu.messages.set(
      "m3",
      buildMessageBytes({ id: "m3", chatId: "chat-self", actorId: "10001", text: "第三条", position: 3 }),
    );
    mockFeishu.messages.set(
      "m-muted",
      buildMessageBytes({ id: "m-muted", chatId: "chat-muted", actorId: "2002", text: "公告", position: 1 }),
    );
    mockFeishu.messages.set(
      "m-secret",
      buildMessageBytes({ id: "m-secret", chatId: "chat-secret", actorId: "2002", text: "机密", position: 1 }),
    );
    void nowSec;

    const gwService = new FeishuGatewayService(gwCfg, gwStore, {
      clientOptions: { endpoints: mockFeishu.endpoints },
    });
    const gwServer = await startGatewayServer(gwCfg, gwService, {
      readToken,
      replyToken,
      readSource: "env",
      replySource: "env",
      file: path.join(dir, "tokens.json"),
    });
    const client = new FeishuGatewayClient({ socketPath: sockPath, readToken, replyToken });

    try {
      gwService.start();
      const deadline = Date.now() + 3_000;
      while (gwService.status().state !== "listening" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      assert.equal(gwService.status().state, "listening");

      // 1) GET /v1/chats/:id reports self_chat & writable, and blocks denied chats
      const selfMeta = await client.getChat("chat-self");
      assert.equal(selfMeta.self_chat, true);
      assert.equal(selfMeta.writable, true);
      assert.equal(selfMeta.member_count, 1);

      const mutedMeta = await client.getChat("chat-muted");
      assert.equal(mutedMeta.writable, false);
      assert.equal(mutedMeta.self_chat, false);

      await assert.rejects(
        () => client.getChat("chat-secret"),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 403 && e.code === "chat_denied",
      );

      // 2) POST /v1/messages/list pages newest-first and binds HMAC cursor to owner+chat
      const p1 = await client.listChatMessages({ chat_id: "chat-self", limit: 2 });
      assert.equal(p1.snapshot, false);
      assert.deepEqual(p1.messages.map((m) => m.id), ["m3", "m2"]);
      assert.equal(p1.truncated, true);
      assert.ok(p1.next_cursor.length > 10);

      const p2 = await client.listChatMessages({ chat_id: "chat-self", limit: 2, cursor: p1.next_cursor });
      assert.deepEqual(p2.messages.map((m) => m.id), ["m1"]);
      // M5 回归：扫描到 position=0 末页且未截断时，truncated=false 且不签发无效 next_cursor
      assert.equal(p2.truncated, false);
      assert.equal(p2.next_cursor, "");

      // M5 回归：最新消息为 MSG_SYSTEM（unsupported/空正文）时自动跳过并拉回更早的真实消息
      mockFeishu.messages.set(
        "m4-sys",
        new ProtoWriter()
          .str(1, "m4-sys")
          .uint(2, MSG_SYSTEM)
          .str(3, "10001")
          .uint(4, Math.floor(Date.now() / 1000))
          .uint(7, USER_SENDER_TYPE)
          .str(10, "chat-self")
          .uint(13, 4)
          .uint(46, 1)
          .finish(),
      );
      mockFeishu.chats.set(
        "chat-self",
        new ProtoWriter().str(1, "chat-self").uint(2, 1).str(3, "m4-sys").str(4, "自聊").str(6, "10001").uint(12, 1).str(32, "m4-sys").finish(),
      );
      const pSys = await client.listChatMessages({ chat_id: "chat-self", limit: 2 });
      assert.deepEqual(pSys.messages.map((m) => m.id), ["m3", "m2"], "latest MSG_SYSTEM anchor must be skipped");

      // Reusing cursor on a different chat or tampering with signature must fail with 400 invalid_cursor
      await assert.rejects(
        () => client.listChatMessages({ chat_id: "chat-muted", limit: 2, cursor: p1.next_cursor }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 400 && e.code === "invalid_cursor",
      );
      await assert.rejects(
        () => client.listChatMessages({ chat_id: "chat-self", limit: 2, cursor: `${p1.next_cursor}tamper` }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 400 && e.code === "invalid_cursor",
      );
      await assert.rejects(
        () => client.listChatMessages({ chat_id: "chat-secret", limit: 5 }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 403 && e.code === "chat_denied",
      );

      // 3) Non-writable group returns 403 chat_not_writable (without dirty sending delivery); denied+non-writable still returns 403 chat_denied
      await assert.rejects(
        () => client.sendReply({ chat_id: "chat-muted", message_id: "m-muted", text: "尝试回复", cid: "cid-muted-01" }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 403 && e.code === "chat_not_writable",
      );
      assert.equal(gwStore.getDelivery("cid-muted-01"), undefined, "rejected non-writable reply must not leave sending lock");

      await assert.rejects(
        () => client.sendReply({ chat_id: "chat-secret", message_id: "m-secret", text: "尝试探测", cid: "cid-secret-01" }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 403 && e.code === "chat_denied",
      );

      // 4) H2 回归：Owner DM unsupported message (takeover signal) is retained as message(unsupported=true),
      //    and duplicate push/redelivery must NOT misclassify it as recall/delete or wipe its payload!
      const takeoverMsg = makeWebMsg({
        id: "dm-takeover-1",
        ownerId: "10001",
        actorId: "10001",
        conversationId: "chat-self",
        conversationKind: "dm",
        text: "",
        unsupported: true,
      });
      const takeoverEv = await gwService.handleMessage(takeoverMsg);
      assert.equal(takeoverEv?.kind, "message");
      assert.equal(takeoverEv?.kind === "message" ? takeoverEv.message.unsupported : false, true);

      const dupTakeoverEv = await gwService.handleMessage(takeoverMsg);
      assert.equal(dupTakeoverEv?.kind, "message", "duplicate owner DM takeover signal must not become delete tombstone");
      const takeoverEvents = gwStore.listEvents(0, 50).events.filter((e) => e.message_id === "dm-takeover-1");
      assert.equal(takeoverEvents.every((e) => e.kind === "message"), true);
      assert.equal(takeoverEvents.length, 2, "original takeover event payload must remain intact");

      // 5) M1 回归：已确认 logout_fence=confirmed 后，在 watchTimer 尚未触发前，活跃 client 读写请求立即被阻断
      gwStore.setLogoutFence({ state: "confirmed", owner_id: "10001", session_id: "", updated_at: Date.now() });
      await assert.rejects(
        () => client.getChat("chat-self"),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 503 && e.code === "offline",
      );
      await assert.rejects(
        () => client.sendReply({ chat_id: "chat-self", message_id: "m3", text: "注销后禁止发送", cid: "cid-after-logout" }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 503 && e.code === "needs_login",
      );
    } finally {
      await gwService.stop();
      await gwServer.stop();
      gwStore.close();
      await mockFeishu.close();
      if (prevKey === undefined) delete process.env.FEISHU_GW_KEY;
      else process.env.FEISHU_GW_KEY = prevKey;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("streams CMD 27 owner reaction pushes and supports verified native media send & original download", async () => {
    const dir = makeTmp("pa-gw-w3-");
    const gwDir = path.join(dir, "gw-data");
    const sockPath = path.join(dir, "gateway.sock");
    const prevKey = process.env.FEISHU_GW_KEY;
    process.env.FEISHU_GW_KEY = crypto.randomBytes(32).toString("base64");

    const mockFeishu = await startMockFeishu();
    mockFeishu.chats.set("700100", buildChatBytes("700100", "研发联调群"));
    mockFeishu.chats.set("700200", buildChatBytes("700200", "高管私密群"));
    // Non-writable chat for media guard
    mockFeishu.chats.set(
      "700300",
      new ProtoWriter().str(1, "700300").uint(2, CHAT_KIND_GROUP).str(4, "全员禁言群").uint(20, 1).uint(111, 0).finish(),
    );
    mockFeishu.messages.set(
      "orig-w3",
      buildMessageBytes({ id: "orig-w3", chatId: "700100", actorId: "actor-9", text: "发一下截图", position: 10 }),
    );
    // Message with unknown media size (size=0) for 409 check
    mockFeishu.messages.set(
      "img-no-size",
      new ProtoWriter()
        .str(1, "img-no-size")
        .uint(2, MSG_IMAGE)
        .str(3, "10001")
        .uint(4, Math.floor(Date.now() / 1000))
        .bytes(5, new ProtoWriter().bytes(2, new ProtoWriter().str(1, "res_nosize").finish()).finish())
        .uint(7, USER_SENDER_TYPE)
        .str(10, "700100")
        .uint(13, 12)
        .uint(46, CHAT_KIND_GROUP)
        .finish(),
    );

    const cfgPath = path.join(dir, "gateway.yaml");
    fs.writeFileSync(
      cfgPath,
      YAML.stringify({
        data_dir: gwDir,
        allow_reply: true,
        deny_chats: ["高管私密"],
        listen: { socket: sockPath },
      }),
    );
    const gwCfg = loadGatewayConfig(cfgPath);
    const gwStore = new GatewayStore(gwCfg.dataDir);
    const loginStore = new WebLoginStore(gwCfg.dataDir);
    loginStore.save({
      owner_id: "10001",
      owner_name: "Owner",
      cookies: [{ name: "session", value: "s-w3", domain: "127.0.0.1", path: "/", host_only: true }],
      updated_at: new Date().toISOString(),
    });
    const tokens = gwStore.resolveTokens();
    const gwService = new FeishuGatewayService(gwCfg, gwStore, { clientOptions: { endpoints: mockFeishu.endpoints } });
    const gwServer = await startGatewayServer(gwCfg, gwService, tokens);
    gwService.start();

    try {
      const deadline = Date.now() + 5_000;
      while (gwService.status().state !== "listening" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(gwService.status().state, "listening");

      const client = new FeishuGatewayClient({
        socketPath: sockPath,
        readToken: tokens.readToken,
        replyToken: tokens.replyToken,
      });

      // 1) Push CMD 27 reactions over live WSS: owner add, non-owner (ignored), denied chat (dropped), owner remove
      const makeReactionFrame = (sid: string, msgId: string, action: number, operatorId: string, emoji: string, chatId: bigint) => {
        const detail = new ProtoWriter().uint(1, action).str(3, operatorId).str(4, emoji).finish();
        const change = new ProtoWriter().str(1, msgId).bytes(2, detail).finish();
        const payload = new ProtoWriter().bytes(2, change).finish();
        const chat = new ProtoWriter().uint(3, chatId).finish();
        const pkt = new ProtoWriter().str(1, sid).uint(3, CMD_REACTION_PUSH).bytes(5, payload).bytes(7, chat).finish();
        return encodeFrame(pkt);
      };

      const wsClient = [...mockFeishu.wss.clients][0];
      assert.ok(wsClient, "expected active gateway WSS client");
      wsClient.send(makeReactionFrame("sid-1", "orig-w3", REACTION_ACTION_ADDED, "10001", "THUMBSUP", 700100n));
      wsClient.send(makeReactionFrame("sid-2", "orig-w3", REACTION_ACTION_ADDED, "99999", "OK", 700100n));
      wsClient.send(makeReactionFrame("sid-3", "orig-secret", REACTION_ACTION_ADDED, "10001", "OK", 700200n));
      wsClient.send(makeReactionFrame("sid-4", "orig-w3", REACTION_ACTION_REMOVED, "10001", "THUMBSUP", 700100n));

      const evDeadline = Date.now() + 3_000;
      while (Date.now() < evDeadline) {
        const page = await client.listEvents(0, 50);
        if (page.events.filter((e) => e.kind === "reaction").length >= 2) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      const events = (await client.listEvents(0, 50)).events.filter((e) => e.kind === "reaction");
      assert.equal(events.length, 2, "only owner reactions in allowed chats must be stored");
      assert.equal(events[0]?.kind === "reaction" && events[0].reaction.emoji, "THUMBSUP");
      assert.equal(events[0]?.kind === "reaction" && events[0].reaction.removed, false);
      assert.equal(events[1]?.kind === "reaction" && events[1].reaction.removed, true);

      // scrubDeniedMessages must also scrub reaction events when deny rule is later added
      const scrubbed = gwStore.scrubDeniedMessages((cid) => cid === "700100");
      assert.equal(scrubbed, 2);
      assert.equal((await client.listEvents(0, 50)).events.filter((e) => e.kind === "reaction").length, 0);

      // 2) Verified PNG image upload + send + readback + idempotent replay + cid conflict + download
      const pngBytes = Buffer.alloc(24);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngBytes, 0);
      pngBytes.writeUInt32BE(13, 8);
      pngBytes.write("IHDR", 12, "ascii");
      pngBytes.writeUInt32BE(128, 16);
      pngBytes.writeUInt32BE(64, 20);
      const pngSha = crypto.createHash("sha256").update(pngBytes).digest("hex");

      const sentImg = await client.sendMedia({
        chat_id: "700100",
        media_kind: "image",
        name: "shot.png",
        data_base64: pngBytes.toString("base64"),
        reply_to: "orig-w3",
        cid: "cid-media-img-01",
      });
      assert.equal(sentImg.verified, true);
      assert.equal(sentImg.mediaKind, "image");
      assert.equal(sentImg.size, pngBytes.length);
      assert.equal(sentImg.sha256, pngSha);
      assert.equal(sentImg.parentId, "orig-w3");
      assert.ok(sentImg.resourceKey.startsWith("res_v3_"));
      const sendsAfterFirst = mockFeishu.getSendCount();
      const uploadsAfterFirst = mockFeishu.getUploadCount();

      // Idempotent replay with same cid + payload must NOT re-upload or re-send
      const replayedImg = await client.sendMedia({
        chat_id: "700100",
        media_kind: "image",
        name: "shot.png",
        data_base64: pngBytes.toString("base64"),
        reply_to: "orig-w3",
        cid: "cid-media-img-01",
      });
      assert.deepEqual(replayedImg, sentImg);
      assert.equal(mockFeishu.getSendCount(), sendsAfterFirst);
      assert.equal(mockFeishu.getUploadCount(), uploadsAfterFirst);

      // Same cid with different filename -> 409 cid_mismatch
      await assert.rejects(
        () =>
          client.sendMedia({
            chat_id: "700100",
            media_kind: "image",
            name: "other.png",
            data_base64: pngBytes.toString("base64"),
            reply_to: "orig-w3",
            cid: "cid-media-img-01",
          }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 409 && e.code === "cid_mismatch",
      );

      // 3) Verified file send (standalone without reply_to) + original download
      const fileBytes = Buffer.from("quarterly architecture report\n", "utf8");
      const fileSha = crypto.createHash("sha256").update(fileBytes).digest("hex");
      const sentFile = await client.sendMedia({
        chat_id: "700100",
        media_kind: "file",
        name: "report.txt",
        data_base64: fileBytes.toString("base64"),
        cid: "cid-media-file-01",
      });
      assert.equal(sentFile.verified, true);
      assert.equal(sentFile.mediaKind, "file");
      assert.equal(sentFile.sha256, fileSha);

      const downloaded = await client.downloadMedia("700100", sentFile.messageId);
      assert.equal(downloaded.quality, "original");
      assert.equal(downloaded.kind, "file");
      assert.equal(downloaded.name, "report.txt");
      assert.equal(downloaded.sha256, fileSha);
      assert.ok(Buffer.from(downloaded.data_base64, "base64").equals(fileBytes));

      // L4 回归：下载图片时应从头部推断出 image/png MIME（而非空串）
      const downloadedImg = await client.downloadMedia("700100", sentImg.messageId);
      assert.equal(downloadedImg.kind, "image");
      assert.equal(downloadedImg.mime, "image/png");
      assert.equal(downloadedImg.sha256, pngSha);

      // M3 回归：上传/回读期间若外部触发切号或 logout_fence，onBeforeSend 必须二次拦截且不发 CMD 5、不落 sending 锁
      const sendsBeforeToctou = mockFeishu.getSendCount();
      mockFeishu.setNextDownloadHook(() => {
        gwStore.setLogoutFence({ state: "pending", owner_id: "10001", session_id: "", updated_at: Date.now() });
      });
      await assert.rejects(
        () =>
          client.sendMedia({
            chat_id: "700100",
            media_kind: "file",
            name: "toctou.bin",
            data_base64: Buffer.from("toctou-payload").toString("base64"),
            cid: "cid-media-toctou-01",
          }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 503 && e.code === "needs_login",
      );
      assert.equal(mockFeishu.getSendCount(), sendsBeforeToctou, "TOCTOU logout_fence must block CMD_SEND_MESSAGE");
      assert.equal(gwStore.getDelivery("cid-media-toctou-01"), undefined, "TOCTOU block must not write sending lock");
      gwStore.clearLogoutFence();

      // M6 回归：已中止的 signal 不得在 handleReactionPush 中写库（即使无 deny_chats）
      const abortedCtrl = new AbortController();
      abortedCtrl.abort();
      const seqBeforeAbort = gwStore.seqStats().latest_seq;
      const abortedReaction = await gwService.handleReactionPush(
        { messageId: "orig-w3", conversationId: "700100", emoji: "OK", removed: false, operatorId: "10001" },
        undefined,
        abortedCtrl.signal,
      );
      assert.equal(abortedReaction, null);
      assert.equal(gwStore.seqStats().latest_seq, seqBeforeAbort);

      // 4) Upload integrity corruption aborts BEFORE CMD_SEND_MESSAGE and does NOT leave a sending lock
      mockFeishu.setCorruptNextDownload(true);
      const sendsBeforeCorrupt = mockFeishu.getSendCount();
      await assert.rejects(
        () =>
          client.sendMedia({
            chat_id: "700100",
            media_kind: "file",
            name: "corrupt.bin",
            data_base64: Buffer.from("clean-bytes").toString("base64"),
            cid: "cid-media-corrupt-01",
          }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 502 && e.code === "media_send_failed",
      );
      assert.equal(mockFeishu.getSendCount(), sendsBeforeCorrupt, "corrupted upload must abort before CMD_SEND_MESSAGE");
      assert.equal(gwStore.getDelivery("cid-media-corrupt-01"), undefined, "pre-send upload failure must not lock cid");

      // 5) Security & validation guards on sendMedia and downloadMedia
      await assert.rejects(
        () =>
          client.sendMedia({
            chat_id: "700100",
            media_kind: "image",
            name: "bad.png",
            data_base64: Buffer.from("not-a-png").toString("base64"),
            cid: "cid-media-bad-img",
          }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 400 && e.code === "invalid_media",
      );
      await assert.rejects(
        () =>
          client.sendMedia({
            chat_id: "700200",
            media_kind: "file",
            name: "secret.txt",
            data_base64: fileBytes.toString("base64"),
            cid: "cid-media-denied",
          }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 403 && e.code === "chat_denied",
      );
      await assert.rejects(
        () =>
          client.sendMedia({
            chat_id: "700300",
            media_kind: "file",
            name: "muted.txt",
            data_base64: fileBytes.toString("base64"),
            cid: "cid-media-muted",
          }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 403 && e.code === "chat_not_writable",
      );
      await assert.rejects(
        () => client.downloadMedia("700100", "img-no-size"),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 409 && e.code === "media_size_unknown",
      );
      await assert.rejects(
        () => client.downloadMedia("chat-alpha", sentFile.messageId),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 403 && e.code === "message_scope_mismatch",
      );
      await assert.rejects(
        () => client.downloadMedia("700200", sentFile.messageId),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 403 && e.code === "chat_denied",
      );

      // Scope separation: read_token cannot sendMedia; reply_token cannot downloadMedia
      const readOnlyClient = new FeishuGatewayClient({ socketPath: sockPath, readToken: tokens.readToken, replyToken: tokens.readToken });
      await assert.rejects(
        () =>
          readOnlyClient.sendMedia({
            chat_id: "700100",
            media_kind: "file",
            name: "a.txt",
            data_base64: fileBytes.toString("base64"),
            cid: "cid-media-scope-1",
          }),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 403 && e.code === "insufficient_scope",
      );
      const replyOnlyClient = new FeishuGatewayClient({ socketPath: sockPath, readToken: tokens.replyToken, replyToken: tokens.replyToken });
      await assert.rejects(
        () => replyOnlyClient.downloadMedia("700100", sentFile.messageId),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 403 && e.code === "insufficient_scope",
      );
    } finally {
      await gwService.stop();
      await gwServer.stop();
      gwStore.close();
      await mockFeishu.close();
      if (prevKey === undefined) delete process.env.FEISHU_GW_KEY;
      else process.env.FEISHU_GW_KEY = prevKey;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hardens loopback HTTP headers (Host/Origin/query token/nosniff), exposes GET /v1/deliveries/:cid, and supports CLI capabilities/delivery/UX guards", async () => {
    const dir = makeTmp("pa-gw-w4-");
    const gwDir = path.join(dir, "gw-data");
    const cfgPath = path.join(dir, "gateway.yaml");
    fs.writeFileSync(
      cfgPath,
      YAML.stringify({
        data_dir: gwDir,
        allow_reply: true,
        deny_chats: ["chat-denied-del"],
        listen: { socket: "", host: "127.0.0.1", port: 17879 },
      }),
    );
    const gwCfg = loadGatewayConfig(cfgPath);
    const gwStore = new GatewayStore(gwCfg.dataDir);
    const tokens = gwStore.resolveTokens();
    const gwService = new FeishuGatewayService(gwCfg, gwStore);
    const gwServer = await startGatewayServer({ ...gwCfg, listen: { ...gwCfg.listen, port: 0 } }, gwService, tokens);

    const rawHttp = (opts: {
      path: string;
      headers?: Record<string, string>;
    }): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> =>
      new Promise((resolve, reject) => {
        const u = new URL(gwServer.url!);
        const req = http.request(
          {
            hostname: u.hostname,
            port: u.port,
            path: opts.path,
            method: "GET",
            headers: opts.headers,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks).toString("utf8"),
              }),
            );
          },
        );
        req.on("error", reject);
        req.end();
      });

    try {
      // 1) Host rebinding, browser Origin, query token rejection, and nosniff header
      const badHost = await rawHttp({
        path: "/v1/health",
        headers: { host: "evil.example.com:7879", authorization: `Bearer ${tokens.readToken}` },
      });
      assert.equal(badHost.status, 403);
      assert.equal(JSON.parse(badHost.body).code, "host_rejected");
      assert.equal(badHost.headers["x-content-type-options"], "nosniff");

      const badOrigin = await rawHttp({
        path: "/v1/health",
        headers: { origin: "https://evil.example.com", authorization: `Bearer ${tokens.readToken}` },
      });
      assert.equal(badOrigin.status, 403);
      assert.equal(JSON.parse(badOrigin.body).code, "browser_origin_rejected");

      const badQueryToken = await rawHttp({
        path: `/v1/health?token=${tokens.readToken}`,
        headers: { authorization: `Bearer ${tokens.readToken}` },
      });
      assert.equal(badQueryToken.status, 400);
      assert.equal(JSON.parse(badQueryToken.body).code, "query_token_rejected");

      const okHealth = await rawHttp({
        path: "/v1/health",
        headers: { authorization: `Bearer ${tokens.readToken}` },
      });
      assert.equal(okHealth.status, 200);
      assert.equal(okHealth.headers["x-content-type-options"], "nosniff");

      // 2) GET /v1/deliveries/:cid (found with cached name, M4 fail-closed on missing name while offline, 404, 400, denied chat 403, reply_token 403)
      gwStore.upsertChat("chat-ok", "正常研发群", "group");
      gwStore.saveDelivery({
        cid: "cid-w4-inspect-01",
        status: "verified",
        reply_id: "rep-900",
        chat_id: "chat-ok",
        root_id: "root-1",
        parent_id: "orig-1",
        threaded: true,
        thread_id: "th-1",
        text_hash: "a".repeat(64),
        resource_key: "res_v3_900",
        updated_at: 1_700_000_000_000,
      });
      gwStore.saveDelivery({
        cid: "cid-w4-unknown-01",
        status: "verified",
        reply_id: "rep-902",
        chat_id: "chat-no-cached-name",
        root_id: "root-3",
        parent_id: "orig-3",
        threaded: false,
        thread_id: "",
        text_hash: "c".repeat(64),
        updated_at: 1_700_000_000_000,
      });
      gwStore.saveDelivery({
        cid: "cid-w4-denied-01",
        status: "verified",
        reply_id: "rep-901",
        chat_id: "chat-denied-del",
        root_id: "root-2",
        parent_id: "orig-2",
        threaded: false,
        thread_id: "",
        text_hash: "b".repeat(64),
        updated_at: 1_700_000_000_000,
      });

      const client = new FeishuGatewayClient({
        baseUrl: gwServer.url!,
        readToken: tokens.readToken,
        replyToken: tokens.replyToken,
      });
      const del = await client.getDelivery("cid-w4-inspect-01");
      assert.equal(del.status, "verified");
      assert.equal(del.reply_id, "rep-900");
      assert.equal(del.resource_key, "res_v3_900");

      // M4 回归：存在 deny_chats 且离线缺失会话名缓存时，必须 fail-closed 返回 503 chat_lookup_failed
      await assert.rejects(
        () => client.getDelivery("cid-w4-unknown-01"),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 503 && e.code === "chat_lookup_failed",
      );

      await assert.rejects(
        () => client.getDelivery("cid-does-not-exist"),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 404 && e.code === "delivery_not_found",
      );
      await assert.rejects(
        () => client.getDelivery("bad"),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 400 && e.code === "invalid_cid",
      );
      await assert.rejects(
        () => client.getDelivery("cid-w4-denied-01"),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 403 && e.code === "chat_denied",
      );
      const replyOnlyClient = new FeishuGatewayClient({
        baseUrl: gwServer.url!,
        readToken: tokens.replyToken,
        replyToken: tokens.replyToken,
      });
      await assert.rejects(
        () => replyOnlyClient.getDelivery("cid-w4-inspect-01"),
        (e: unknown) => e instanceof GatewayHttpError && e.statusCode === 403 && e.code === "insufficient_scope",
      );

      // 3) writeExclusive0600 (0600 perms, refuses existing file & symlink), QR terminal width check, semantic exit codes
      const qrFile = path.join(dir, "login-qr.svg");
      writeExclusive0600(qrFile, "<svg/>");
      if (process.platform !== "win32") {
        assert.equal(fs.statSync(qrFile).mode & 0o777, 0o600);
      }
      assert.throws(
        () => writeExclusive0600(qrFile, "<svg/>"),
        (e: unknown) => e instanceof CliError && e.exitCode === GATEWAY_EXIT_CODES.INVALID_ARGS,
      );
      const qrSymlink = path.join(dir, "login-qr-link.svg");
      fs.symlinkSync(path.join(dir, "nonexistent-target.svg"), qrSymlink);
      assert.throws(
        () => writeExclusive0600(qrSymlink, "<svg/>"),
        (e: unknown) => e instanceof CliError && e.exitCode === GATEWAY_EXIT_CODES.INVALID_ARGS,
      );

      const sampleQr = JSON.stringify({ qrlogin: { token: "test-width-token" } });
      assert.throws(
        () => assertTerminalWidthForQr(sampleQr, 20, false),
        (e: unknown) => e instanceof CliError && e.exitCode === GATEWAY_EXIT_CODES.INVALID_ARGS,
      );
      assert.equal(assertTerminalWidthForQr(sampleQr, 20, true), false);
      assert.equal(assertTerminalWidthForQr(sampleQr, 120, false), true);

      assert.equal(classifyCliExitCode(new ServerGatewayHttpError(401, "unauthorized", "bad")), GATEWAY_EXIT_CODES.AUTH_ERROR);
      assert.equal(classifyCliExitCode(new ServerGatewayHttpError(409, "ambiguous_delivery", "unknown")), GATEWAY_EXIT_CODES.OUTCOME_UNKNOWN);
      assert.equal(classifyCliExitCode(new ServerGatewayHttpError(409, "logout_fence_active", "fence")), GATEWAY_EXIT_CODES.NEEDS_LOGIN);
      assert.equal(classifyCliExitCode(new ServerGatewayHttpError(409, "account_mismatch", "mismatch")), GATEWAY_EXIT_CODES.MANUAL_INTERVENTION);
      assert.equal(classifyCliExitCode(new ServerGatewayHttpError(504, "timeout", "slow")), GATEWAY_EXIT_CODES.TIMEOUT);

      // 4) Subprocess CLI: capabilities (side-effect-free) and delivery <cid>
      const cliFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../packages/feishu-gateway/src/cli.ts");
      const freshDataDir = path.join(dir, "fresh-caps-data");
      const freshCfgPath = path.join(dir, "fresh-caps.yaml");
      fs.writeFileSync(freshCfgPath, YAML.stringify({ data_dir: freshDataDir, allow_reply: false, listen: { socket: path.join(dir, "c.sock") } }));

      const capsRun = spawnSync(
        process.execPath,
        ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", cliFile, "capabilities", "--config", freshCfgPath, "--json"],
        { encoding: "utf8" },
      );
      assert.equal(capsRun.status, 0, capsRun.stderr);
      assert.equal(fs.existsSync(path.join(freshDataDir, "gateway.db")), false, "capabilities must not initialize gateway.db");
      const capsJson = JSON.parse(capsRun.stdout) as {
        service: string;
        protocol_version: number;
        allow_reply: boolean;
        capabilities: Record<string, boolean>;
        exit_codes: Record<string, number>;
      };
      assert.equal(capsJson.service, "feishu-gateway");
      assert.equal(capsJson.protocol_version, 1);
      assert.equal(capsJson.allow_reply, false);
      assert.equal(capsJson.capabilities.official_logout, true);
      assert.equal(capsJson.capabilities.media_send, false);
      assert.equal(capsJson.exit_codes.OUTCOME_UNKNOWN, 8);

      const delOk = spawnSync(
        process.execPath,
        ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", cliFile, "delivery", "cid-w4-inspect-01", "--config", cfgPath, "--json"],
        { encoding: "utf8" },
      );
      assert.equal(delOk.status, 0, delOk.stderr);
      const delOkJson = JSON.parse(delOk.stdout) as { ok: boolean; found: boolean; delivery: { reply_id: string } };
      assert.equal(delOkJson.ok, true);
      assert.equal(delOkJson.found, true);
      assert.equal(delOkJson.delivery.reply_id, "rep-900");

      const delMissing = spawnSync(
        process.execPath,
        ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", cliFile, "delivery", "cid-not-present-1", "--config", cfgPath, "--json"],
        { encoding: "utf8" },
      );
      assert.equal(delMissing.status, GATEWAY_EXIT_CODES.ERROR);
      assert.equal(JSON.parse(delMissing.stdout).found, false);

      const delBadCid = spawnSync(
        process.execPath,
        ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", cliFile, "delivery", "x", "--config", cfgPath, "--json"],
        { encoding: "utf8" },
      );
      assert.equal(delBadCid.status, GATEWAY_EXIT_CODES.INVALID_ARGS);
    } finally {
      await gwServer.stop();
      gwStore.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
