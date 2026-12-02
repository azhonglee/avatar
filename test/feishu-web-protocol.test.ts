import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import zlib from "node:zlib";
import { WebSocketServer } from "ws";
import {
  BinaryWebSocket,
  CHAT_ALLOW_POST_FIELD,
  CHAT_IS_DELETED_FIELD,
  CHAT_IS_DISSOLVED_FIELD,
  CHAT_KIND_GROUP,
  CHAT_KIND_P2P,
  CHAT_LAST_MESSAGE_ID_FIELD,
  CHAT_LAST_VISIBLE_MESSAGE_ID_FIELD,
  CHAT_MEMBER_COUNT_FIELD,
  CHAT_OWNER_ID_FIELD,
  CHAT_ROLE_FIELD,
  CHAT_STATUS_FIELD,
  CMD_CHAT_MODE,
  CMD_PUSH_PACKET,
  CMD_REACTION_PUSH,
  CMD_READ_MESSAGE,
  CMD_RESPONSE,
  createGatewayKeyFileIfAbsent,
  decodeChatRecord,
  decodeFrame,
  decodeMessage,
  decodeReactionPush,
  decodeRichText,
  defaultCookiePath,
  downloadNativeResource,
  downloadNativeResourceRange,
  encodeAckFrame,
  encodeFrame,
  encodePacket,
  encodeReplyPacket,
  encodeResourceReplyPacket,
  encodeRichText,
  encodeQrMatrix,
  fetchWithJar,
  formatReplyRichText,
  GATEWAY_KEY_FILENAME,
  GatewayError,
  gatewayKeyFilePath,
  hasSessionCookie,
  inspectEncryptionKey,
  inspectImageMetadata,
  isAllowedFeishuHost,
  isDisallowedRemoteIp,
  MediaSizeUnknownError,
  MediaValidationError,
  MSG_FILE,
  MSG_IMAGE,
  MSG_SYSTEM,
  parseProto,
  ProtoWireError,
  ProtoWriter,
  qrTerminalWidth,
  REACTION_ACTION_ADDED,
  REACTION_ACTION_REMOVED,
  RecordingCookieJar,
  renderQrSvg,
  renderQrTerminal,
  resolveEndpoints,
  unwrapGatewayPayload,
  UPLOAD_PART_BYTES,
  uploadNativeResource,
  validateMediaFilename,
  WebHttpError,
  WebLoginStore,
} from "../src/gateway/feishu-web/index.ts";

function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("feishu-web QR code (qrcode library)", () => {
  it("encodes Feishu QR login payloads and renders theme-independent terminal ANSI + SVG", () => {
    const payload = JSON.stringify({ qrlogin: { token: "feishu-test-token-123456" } });
    const m = encodeQrMatrix(payload);
    assert.ok(m.size >= 21 && m.size % 4 === 1);
    assert.equal(m.modules.length, m.size * m.size);
    // Top-left 7x7 finder border is dark
    for (let i = 0; i < 7; i++) {
      assert.equal(m.modules[i], 1);
      assert.equal(m.modules[i * m.size], 1);
    }

    const term = renderQrTerminal(payload);
    assert.ok(term.includes("\x1b[30;47m"), "terminal QR uses explicit black-on-white ANSI");
    assert.ok(term.includes("\x1b[0m"));
    assert.ok(/[█▀▄]/.test(term));

    const svg = renderQrSvg(payload);
    assert.ok(svg.startsWith("<?xml version=\"1.0\""));
    assert.ok(svg.includes("<svg ") && svg.includes("<rect "));
  });

  it("supports long payloads > 213 bytes (ISO/IEC 18004 Versions > 10)", () => {
    const longText = "https://accounts.feishu.cn/qrlogin?" + "a".repeat(320);
    const m = encodeQrMatrix(longText);
    assert.ok(m.size > 57, `expected Version > 10 matrix size > 57, got ${m.size}`);
  });
});

describe("feishu-web cookies & encrypted WebLoginStore (tough-cookie)", () => {
  it("enforces Feishu allowlist, PSL rejection, RFC 6265 default-path & longest-path-first sorting", () => {
    assert.equal(defaultCookiePath("/accounts/qrlogin/polling"), "/accounts/qrlogin");
    assert.equal(defaultCookiePath("/single"), "/");
    assert.equal(isAllowedFeishuHost("accounts.feishu.cn"), true);
    assert.equal(isAllowedFeishuHost("open.larkoffice.com"), true);
    assert.equal(isAllowedFeishuHost("evilfeishu.cn"), false);

    const jar = new RecordingCookieJar();
    const t0 = Date.UTC(2026, 5, 1, 0, 0, 0);
    jar.setFromHeaders(
      new URL("https://accounts.feishu.cn/accounts/qrlogin/polling"),
      [
        "session=sess_1; Domain=.feishu.cn; Path=/; HttpOnly; Max-Age=60",
        "swp_csrf_token=root_csrf; Domain=.feishu.cn; Path=/",
        "evil_psl=1; Domain=cn; Path=/",
        "evil_other=1; Domain=attacker.com; Path=/",
      ],
      t0,
    );
    jar.setFromHeaders(
      new URL("https://internal-api-lark-api.feishu.cn/im/gateway/"),
      [
        "swp_csrf_token=im_csrf; Domain=.feishu.cn; Path=/im",
        "host_scoped=v1; Secure",
      ],
      t0,
    );

    const gwUrl = new URL("https://internal-api-lark-api.feishu.cn/im/gateway/");
    assert.equal(jar.cookieValue(gwUrl, "swp_csrf_token", t0 + 1000), "im_csrf", "longest path wins");
    assert.equal(jar.cookieValue(gwUrl, "session", t0 + 1000), "sess_1");
    assert.equal(jar.cookieValue(gwUrl, "host_scoped", t0 + 1000), "v1");
    assert.equal(jar.cookieValue(gwUrl, "evil_psl", t0 + 1000), "");
    assert.equal(jar.cookieValue(gwUrl, "evil_other", t0 + 1000), "");

    // Secure cookie must not be sent over non-local HTTP
    assert.equal(jar.cookieValue(new URL("http://internal-api-lark-api.feishu.cn/im/gateway/"), "host_scoped", t0 + 1000), "");

    // Expiry via Max-Age=60
    assert.equal(jar.cookieValue(gwUrl, "session", t0 + 61_000), "");

    // Deletion via Max-Age=0
    jar.setFromHeaders(gwUrl, "swp_csrf_token=; Domain=.feishu.cn; Path=/im; Max-Age=0", t0 + 2000);
    assert.equal(jar.cookieValue(gwUrl, "swp_csrf_token", t0 + 2000), "root_csrf");
    assert.equal(hasSessionCookie(jar.records(t0 + 1000)), true);
  });

  it("stages redirect cookies and discards them on 401/403 responses", async () => {
    const srv = http.createServer((req, res) => {
      if (req.url === "/step1") {
        res.writeHead(302, {
          Location: "/step2",
          "Set-Cookie": "session=rotated_bad; Path=/",
        });
        res.end();
        return;
      }
      if (req.url === "/step2") {
        res.writeHead(401, { "Set-Cookie": "swp_csrf_token=denied_csrf; Path=/" });
        res.end("unauthorized");
        return;
      }
      if (req.url === "/ok") {
        res.writeHead(200, { "Set-Cookie": "session=rotated_good; Path=/" });
        res.end("ok");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    try {
      const jar = RecordingCookieJar.fromRecords(
        [{ name: "session", value: "orig", domain: "127.0.0.1", path: "/", host_only: true }],
        ["127.0.0.1"],
      );
      const denied = await fetchWithJar(jar, {
        method: "GET",
        url: `http://127.0.0.1:${port}/step1`,
        allowInsecureHttp: true,
        extraAllowedHosts: ["127.0.0.1"],
      });
      assert.equal(denied.status, 401);
      assert.equal(denied.cookiesUpdated, false);
      assert.equal(jar.cookieValue(new URL(`http://127.0.0.1:${port}/`), "session"), "orig", "401 must not mutate jar");

      const ok = await fetchWithJar(jar, {
        method: "GET",
        url: `http://127.0.0.1:${port}/ok`,
        allowInsecureHttp: true,
        extraAllowedHosts: ["127.0.0.1"],
      });
      assert.equal(ok.status, 200);
      assert.equal(ok.cookiesUpdated, true);
      assert.equal(jar.cookieValue(new URL(`http://127.0.0.1:${port}/`), "session"), "rotated_good");
    } finally {
      srv.close();
    }
  });

  it("encrypts credentials with AES-256-GCM (0600), rejects plaintext, and guards session_id on saveIfSessionMatches", () => {
    const dir = makeTmp("pa-pw-store-");
    const prevGwKey = process.env.FEISHU_GW_KEY;
    const prevKey = process.env.PA_FEISHU_WEB_KEY;
    const prevCredDir = process.env.CREDENTIALS_DIRECTORY;
    try {
      delete process.env.FEISHU_GW_KEY;
      delete process.env.PA_FEISHU_WEB_KEY;
      delete process.env.CREDENTIALS_DIRECTORY;

      const store = new WebLoginStore(dir);
      assert.equal(WebLoginStore.hasEncryptionKey(), false);
      assert.throws(
        () => store.save({ owner_id: "1001", owner_name: "Alice", cookies: [] }),
        /PA_FEISHU_WEB_KEY/,
      );

      process.env.PA_FEISHU_WEB_KEY = "unit-test-secret-key-2026";
      const saved = store.save({
        owner_id: "1001",
        owner_name: "Alice",
        cookies: [{ name: "session", value: "super-secret-cookie", domain: "feishu.cn", path: "/" }],
      });
      assert.ok(saved.session_id);

      const rawText = fs.readFileSync(store.file, "utf8");
      assert.ok(!rawText.includes("super-secret-cookie"), "disk file must not contain plaintext cookie");
      assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);

      const loaded = store.load();
      assert.equal(loaded?.owner_id, "1001");
      assert.equal(loaded?.cookies[0]?.value, "super-secret-cookie");

      // Missing key reports missing_key
      delete process.env.PA_FEISHU_WEB_KEY;
      assert.equal(store.inspect().status, "missing_key");

      // Plaintext file rejected
      process.env.PA_FEISHU_WEB_KEY = "unit-test-secret-key-2026";
      fs.writeFileSync(store.file, JSON.stringify({ owner_id: "1001", cookies: [] }), "utf8");
      assert.equal(store.inspect().status, "plaintext_rejected");

      // Session guard: saveIfSessionMatches updates same session, refuses after logout or re-login
      const s1 = store.save({ owner_id: "1001", owner_name: "Alice", cookies: [{ name: "session", value: "v1", domain: "feishu.cn", path: "/" }] });
      const updated = store.saveIfSessionMatches({ ...s1, cookies: [{ name: "session", value: "v2", domain: "feishu.cn", path: "/" }] });
      assert.equal(updated?.cookies[0]?.value, "v2");

      // Re-login with new session_id -> old session save rejected
      const s2 = store.save({ owner_id: "1001", owner_name: "Alice", cookies: [{ name: "session", value: "v3", domain: "feishu.cn", path: "/" }] });
      assert.notEqual(s2.session_id, s1.session_id);
      assert.equal(store.saveIfSessionMatches({ ...s1, cookies: [{ name: "session", value: "stale", domain: "feishu.cn", path: "/" }] }), null);
      assert.equal(store.load()?.cookies[0]?.value, "v3");

      // Logout -> saveIfSessionMatches returns null and does not recreate file
      store.clear();
      assert.equal(store.saveIfSessionMatches(s2), null);
      assert.equal(store.exists(), false);
    } finally {
      if (prevGwKey === undefined) delete process.env.FEISHU_GW_KEY;
      else process.env.FEISHU_GW_KEY = prevGwKey;
      if (prevKey === undefined) delete process.env.PA_FEISHU_WEB_KEY;
      else process.env.PA_FEISHU_WEB_KEY = prevKey;
      if (prevCredDir === undefined) delete process.env.CREDENTIALS_DIRECTORY;
      else process.env.CREDENTIALS_DIRECTORY = prevCredDir;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads strict 0600 local gw.key with env > credential > file priority and rejects loose perms, symlinks, or invalid content", () => {
    const dir = makeTmp("pa-pw-keyfile-");
    const credDir = path.join(dir, "creds");
    const dataDir = path.join(dir, "gw-data");
    const prevGwKey = process.env.FEISHU_GW_KEY;
    const prevPaKey = process.env.PA_FEISHU_WEB_KEY;
    const prevCredDir = process.env.CREDENTIALS_DIRECTORY;
    const prevGwCredFile = process.env.FEISHU_GW_CRED_FILE;
    const prevPaCredFile = process.env.PA_FEISHU_WEB_CRED_FILE;
    try {
      delete process.env.FEISHU_GW_KEY;
      delete process.env.PA_FEISHU_WEB_KEY;
      delete process.env.CREDENTIALS_DIRECTORY;
      delete process.env.FEISHU_GW_CRED_FILE;
      delete process.env.PA_FEISHU_WEB_CRED_FILE;

      const store = new WebLoginStore(dataDir);
      assert.equal(store.keyFile, gatewayKeyFilePath(dataDir));
      assert.equal(path.basename(store.keyFile), GATEWAY_KEY_FILENAME);
      assert.equal(store.hasEncryptionKey(), false);
      assert.equal(inspectEncryptionKey(dataDir).source, "none");

      // 1) Atomic creation produces 0600 64-char hex key and is idempotent
      const first = createGatewayKeyFileIfAbsent(dataDir);
      assert.equal(first.status, "created");
      assert.equal(first.file, store.keyFile);
      assert.equal(fs.statSync(store.keyFile).mode & 0o777, 0o600);
      const keyRaw = fs.readFileSync(store.keyFile, "utf8").trim();
      assert.match(keyRaw, /^[0-9a-f]{64}$/);

      const second = createGatewayKeyFileIfAbsent(dataDir);
      assert.equal(second.status, "reused");
      assert.equal(fs.readFileSync(store.keyFile, "utf8").trim(), keyRaw);

      // 2) WebLoginStore encrypts & decrypts using gw.key with no env vars
      assert.equal(store.hasEncryptionKey(), true);
      assert.equal(WebLoginStore.hasEncryptionKey(dataDir), true);
      assert.equal(store.inspectEncryptionKey().source, "file");
      const saved = store.save({
        owner_id: "u-keyfile",
        owner_name: "KeyFile User",
        cookies: [{ name: "session", value: "cookie-from-gw-key", domain: "feishu.cn", path: "/" }],
      });
      assert.equal(saved.owner_id, "u-keyfile");
      assert.equal(store.load()?.cookies[0]?.value, "cookie-from-gw-key");

      // 3) Priority: CREDENTIALS_DIRECTORY overrides gw.key, FEISHU_GW_KEY overrides both
      fs.mkdirSync(credDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(credDir, "feishu-gw-key"), "credential-override-key\n", { mode: 0o600 });
      process.env.CREDENTIALS_DIRECTORY = credDir;
      assert.equal(store.inspectEncryptionKey().source, "credential");
      assert.equal(store.inspect().status, "invalid", "credential key differs from file key");

      process.env.FEISHU_GW_KEY = "env-override-key";
      assert.equal(store.inspectEncryptionKey().source, "env");

      // Removing overrides restores gw.key decryption
      delete process.env.FEISHU_GW_KEY;
      delete process.env.CREDENTIALS_DIRECTORY;
      assert.equal(store.load()?.owner_id, "u-keyfile");

      // 4) Loose permissions (0644) rejected fail-closed
      fs.chmodSync(store.keyFile, 0o644);
      const looseInfo = store.inspectEncryptionKey();
      assert.equal(looseInfo.hasKey, false);
      assert.equal(looseInfo.errorKind, "mode");
      assert.match(looseInfo.error ?? "", /0600/);
      const looseInspect = store.inspect();
      assert.equal(looseInspect.status, "missing_key");
      assert.match(looseInspect.keyError ?? "", /0600/);
      assert.throws(() => createGatewayKeyFileIfAbsent(dataDir), /0600/);
      assert.throws(
        () => store.save({ owner_id: "u-keyfile", owner_name: "KeyFile User", cookies: [] }),
        /0600/,
      );

      // 5) Empty, whitespace, oversized (>4KB), or multi-line key rejected
      fs.chmodSync(store.keyFile, 0o600);
      fs.writeFileSync(store.keyFile, "", { mode: 0o600 });
      assert.equal(store.inspectEncryptionKey().errorKind, "empty");
      assert.equal(store.hasEncryptionKey(), false);
      fs.writeFileSync(store.keyFile, "line1\nline2\n", { mode: 0o600 });
      assert.equal(store.inspectEncryptionKey().errorKind, "empty");
      assert.equal(store.hasEncryptionKey(), false);
      assert.throws(() => createGatewayKeyFileIfAbsent(dataDir), /为空|换行/);
      fs.writeFileSync(store.keyFile, "x".repeat(5000), { mode: 0o600 });
      assert.equal(store.inspectEncryptionKey().errorKind, "read_error");
      assert.equal(store.hasEncryptionKey(), false);
      assert.throws(() => createGatewayKeyFileIfAbsent(dataDir), /上限/);

      // 6) Symlink rejected via O_NOFOLLOW without modifying target
      const externalTarget = path.join(dir, "outside.key");
      fs.writeFileSync(externalTarget, "external-secret-key\n", { mode: 0o600 });
      fs.rmSync(store.keyFile);
      fs.symlinkSync(externalTarget, store.keyFile);
      const symInfo = store.inspectEncryptionKey();
      assert.equal(symInfo.hasKey, false);
      assert.equal(symInfo.errorKind, "file_type");
      assert.throws(() => createGatewayKeyFileIfAbsent(dataDir), /普通文件|符号链接/);
      assert.equal(fs.readFileSync(externalTarget, "utf8"), "external-secret-key\n");
    } finally {
      if (prevGwKey === undefined) delete process.env.FEISHU_GW_KEY;
      else process.env.FEISHU_GW_KEY = prevGwKey;
      if (prevPaKey === undefined) delete process.env.PA_FEISHU_WEB_KEY;
      else process.env.PA_FEISHU_WEB_KEY = prevPaKey;
      if (prevCredDir === undefined) delete process.env.CREDENTIALS_DIRECTORY;
      else process.env.CREDENTIALS_DIRECTORY = prevCredDir;
      if (prevGwCredFile === undefined) delete process.env.FEISHU_GW_CRED_FILE;
      else process.env.FEISHU_GW_CRED_FILE = prevGwCredFile;
      if (prevPaCredFile === undefined) delete process.env.PA_FEISHU_WEB_CRED_FILE;
      else process.env.PA_FEISHU_WEB_CRED_FILE = prevPaCredFile;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serializes save() across processes via SQLite kernel lock and recovers immediately on SIGKILL", async () => {
    const dir = makeTmp("pa-pw-lock-");
    const prevKey = process.env.PA_FEISHU_WEB_KEY;
    process.env.PA_FEISHU_WEB_KEY = "lock-test-key";
    try {
      const store = new WebLoginStore(dir);
      const lockFile = `${store.file}.lock.db`;
      const fd = fs.openSync(lockFile, "a", 0o600);
      fs.closeSync(fd);

      // Child holds lock, prints READY, and SIGKILLs itself after 150ms (kernel releases lock immediately)
      const holder = spawn(
        process.execPath,
        [
          "-e",
          `const { DatabaseSync } = require("node:sqlite");
           const db = new DatabaseSync(${JSON.stringify(lockFile)});
           db.exec("BEGIN IMMEDIATE");
           process.stdout.write("READY\\n");
           setTimeout(() => process.kill(process.pid, "SIGKILL"), 150);`,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      await new Promise<void>((resolve, reject) => {
        holder.once("error", reject);
        holder.stdout.once("data", () => resolve());
      });

      // store.save() blocks on SQLite lock until child self-SIGKILLs, then succeeds immediately
      try {
        const t0 = Date.now();
        const saved = store.save({
          owner_id: "1001",
          owner_name: "Alice",
          cookies: [{ name: "session", value: "after-kill", domain: "feishu.cn", path: "/" }],
        });
        assert.ok(Date.now() - t0 >= 80, "save() must wait while another process holds the lock");
        assert.equal(saved.cookies[0]?.value, "after-kill");
      } finally {
        holder.kill("SIGKILL");
      }
    } finally {
      if (prevKey === undefined) delete process.env.PA_FEISHU_WEB_KEY;
      else process.env.PA_FEISHU_WEB_KEY = prevKey;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("feishu-web BinaryWebSocket (ws library)", () => {
  it("passes custom headers, handles binary/ping/pong/read-idle reset, 401 denial, and maxFrameBytes", async () => {
    const srv = http.createServer();
    const wss = new WebSocketServer({ noServer: true });
    let capturedOrigin = "";
    let capturedUa = "";
    let serverGotPong = "";

    srv.on("upgrade", (req, socket, head) => {
      if (req.url === "/deny") {
        socket.write("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
        socket.destroy();
        return;
      }
      capturedOrigin = String(req.headers.origin ?? "");
      capturedUa = String(req.headers["user-agent"] ?? "");
      wss.handleUpgrade(req, socket, head, (client) => {
        if (req.url === "/oversize") {
          client.send(Buffer.alloc(256, 0x58), { binary: true });
          return;
        }
        client.on("pong", (p) => {
          serverGotPong = p.toString("utf8");
        });
        client.ping(Buffer.from("hb"));
        client.on("message", (data, isBin) => {
          if (isBin) {
            client.send(Buffer.concat([Buffer.from("ack:"), data as Buffer]), { binary: true });
          }
        });
      });
    });

    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;

    try {
      // 1) 401 classified as credential_denied
      await assert.rejects(
        () => BinaryWebSocket.dial(`ws://127.0.0.1:${port}/deny`),
        (err: unknown) => err instanceof WebHttpError && err.code === "credential_denied" && err.status === 401,
      );

      // 2) Normal binary echo + headers + auto-Pong
      const ws = await BinaryWebSocket.dial(`ws://127.0.0.1:${port}/ws`, {
        headers: { Origin: "https://open-dev.feishu.cn", "User-Agent": "AvatarTest/1.0" },
      });
      assert.equal(capturedOrigin, "https://open-dev.feishu.cn");
      assert.equal(capturedUa, "AvatarTest/1.0");
      await ws.writeBinary(Buffer.from("ping-payload"));
      const frame = await ws.read(3000);
      assert.equal(frame.kind, "binary");
      assert.equal(frame.data.toString("utf8"), "ack:ping-payload");
      assert.equal(serverGotPong, "hb");
      ws.close();

      // 3) maxFrameBytes enforced via ws maxPayload
      const limited = await BinaryWebSocket.dial(`ws://127.0.0.1:${port}/oversize`, { maxFrameBytes: 64 });
      await assert.rejects(() => limited.read(3000), /Max payload|关闭|error/i);
      limited.close();
    } finally {
      wss.close();
      srv.close();
    }
  });
});

describe("feishu-web protobuf & wire codec", () => {
  it("validates varint overflow, gateway envelopes, gzip frames, rich text, and reply parentId", () => {
    // 10th varint byte > 1 overflows uint64
    const badVarint = Buffer.from([0x08, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02]);
    assert.throws(() => parseProto(badVarint), ProtoWireError);

    // Gateway envelope checks (real Feishu gateway HTTP responses set field 3 to CMD_RESPONSE=1)
    const validEmpty = encodePacket(CMD_READ_MESSAGE, Buffer.alloc(0), "cid-1");
    assert.equal(unwrapGatewayPayload(validEmpty, { allowEmptyPayload: true, expectedCommand: CMD_READ_MESSAGE, expectedCid: "cid-1" }).length, 0);
    assert.throws(() => unwrapGatewayPayload(validEmpty, { allowEmptyPayload: false }), GatewayError);
    const liveChatResp = encodePacket(CMD_RESPONSE, Buffer.from("chat-meta"), "cid-chat");
    assert.equal(
      unwrapGatewayPayload(liveChatResp, { expectedCommand: CMD_CHAT_MODE, expectedCid: "cid-chat" }).toString("utf8"),
      "chat-meta",
    );
    const liveEmptyResp = new ProtoWriter().uint(3, CMD_RESPONSE).finish();
    assert.equal(
      unwrapGatewayPayload(liveEmptyResp, { allowEmptyPayload: true, expectedCommand: CMD_READ_MESSAGE }).length,
      0,
    );
    const wrongCmdResp = encodePacket(CMD_PUSH_PACKET, Buffer.from("wrong"), "cid-bad");
    assert.throws(
      () => unwrapGatewayPayload(wrongCmdResp, { expectedCommand: CMD_CHAT_MODE, expectedCid: "cid-bad" }),
      /响应命令号不匹配/,
    );
    // Arbitrary protobuf lacking valid Packet header must be rejected even with allowEmptyPayload
    const bogusProto = new ProtoWriter().str(99, "not-a-packet").finish();
    assert.throws(() => unwrapGatewayPayload(bogusProto, { allowEmptyPayload: true }), GatewayError);

    // Frame gzip roundtrip + ACK
    const inner = encodePacket(CMD_READ_MESSAGE, Buffer.from("hello"), "cid-2");
    const decoded = decodeFrame(encodeFrame(inner, 1_700_000_000_000));
    assert.equal(decoded.uint(3), CMD_READ_MESSAGE);
    assert.equal(decoded.bytes(5).toString("utf8"), "hello");
    const ack = decodeFrame(encodeAckFrame("sid-42", 1_700_000_000_000));
    assert.equal(ack.str(1), "sid-42");

    // Rich text & reply packet preserving distinct rootId and parentId
    const rich = encodeRichText([{ text: "收到，马上处理" }]);
    assert.equal(decodeRichText(rich).text, "收到，马上处理");
    const replyPkt = encodeReplyPacket("chat-1", "root-1", "cid-r1", [{ text: "好的" }], true, "parent-2");
    const pktFields = parseProto(replyPkt);
    const reqFields = parseProto(pktFields.bytes(5));
    assert.equal(reqFields.str(3), "chat-1");
    assert.equal(reqFields.str(4), "root-1");
    assert.equal(reqFields.str(5), "parent-2");
    assert.equal(reqFields.str(6), "cid-r1");
    assert.equal(reqFields.uint(12), 1);

    // Message decoding with mention of owner
    const richBuf = encodeRichText([{ text: "@我", mentionId: "7001" }, { text: " 看下这个问题" }]);
    const msgBuf = new ProtoWriter()
      .str(1, "msg-99")
      .uint(2, 4)
      .str(3, "actor-2")
      .uint(4, 1_700_000_000)
      .bytes(5, new ProtoWriter().bytes(3, richBuf).finish())
      .uint(7, 1)
      .str(10, "chat-9")
      .uint(13, 12)
      .uint(46, 2)
      .finish();
    const decodedMsg = decodeMessage(msgBuf, "7001");
    assert.equal(decodedMsg.id, "msg-99");
    assert.equal(decodedMsg.conversationKind, "group");
    assert.equal(decodedMsg.mentions.length, 1);
    assert.equal(decodedMsg.mentions[0]?.id, "7001");
    assert.ok(decodedMsg.text.includes("看下这个问题"));
  });

  it("encodeRichText encodes bold, italic, muted color, fontSize (12/14/16), and links into Feishu v2 style tables", () => {
    const plainBuf = encodeRichText([{ text: "纯文本" }]);
    const plainDict = parseProto(parseProto(plainBuf).bytes(3));
    assert.equal(plainDict.allBytes(2).length, 0, "无样式片段不应写入 style_refs");
    assert.equal(plainDict.allBytes(3).length, 0, "无样式片段不应写入 STYLE_DEFS");

    const styledBuf = encodeRichText([
      { text: "标题", bold: true, fontSize: 16 },
      { text: "\n" },
      { text: "斜体", italic: true, fontSize: 14 },
      { text: " " },
      { text: "飞书文档", url: "https://open.feishu.cn/doc", bold: true },
      { text: "\n──────────────────\nAI 代答，未经本人确认，仅供参考。", muted: true, fontSize: 12 },
    ]);
    assert.equal(
      decodeRichText(styledBuf).text,
      "标题\n斜体 飞书文档\n──────────────────\nAI 代答，未经本人确认，仅供参考。",
    );

    const rich = parseProto(styledBuf);
    assert.equal(rich.uint(13), 2);
    assert.deepEqual(
      rich.allBytes(7).map((b) => b.toString("utf8")),
      ["dt-4"],
      "链接元素必须登记在 anchor_ids (field 7)",
    );

    const dict = parseProto(rich.bytes(3));
    const styleDefs = dict.allBytes(3).map((b) => {
      const s = parseProto(b);
      return [s.str(1), s.str(2)];
    });
    assert.deepEqual(styleDefs, [
      ["fontWeight", "bold"],
      ["fontStyle", "italic"],
      ["fontSize", "14"],
      ["fontSize", "12"],
      ["color", "#646a73"],
      ["fontSize", "16"],
    ]);

    const refs = new Map<string, number[]>();
    for (const entry of dict.allBytes(2)) {
      const p = parseProto(entry);
      const idxs = parseProto(p.bytes(2)).allUints(1).map(Number);
      refs.set(p.str(1), idxs);
    }
    assert.deepEqual(refs.get("dt-0"), [0, 5]);
    assert.equal(refs.has("dt-1"), false);
    assert.deepEqual(refs.get("dt-2"), [1, 2]);
    assert.deepEqual(refs.get("dt-4"), [0]);
    assert.deepEqual(refs.get("dt-5"), [3, 4]);

    const elems = new Map<string, ReturnType<typeof parseProto>>();
    for (const entry of dict.allBytes(1)) {
      const p = parseProto(entry);
      elems.set(p.str(1), parseProto(p.bytes(2)));
    }
    const footerElem = elems.get("dt-5")!;
    const footerStyles = footerElem.allBytes(2).map((b) => {
      const kv = parseProto(b);
      return [kv.str(1), kv.str(2)];
    });
    assert.deepEqual(footerStyles, [
      ["fontSize", "12"],
      ["color", "#646a73"],
    ]);
    assert.deepEqual(
      footerElem.allBytes(5).map((b) => b.toString("utf8")),
      ["fontSize", "color"],
    );
    const linkElem = elems.get("dt-4")!;
    assert.equal(linkElem.uint(1), 6);
    const linkProp = parseProto(linkElem.bytes(3));
    assert.equal(linkProp.str(1), "https://open.feishu.cn/doc");
    assert.equal(linkProp.str(2), "飞书文档");
  });

  it("formatReplyRichText renders common Markdown and muted AI footer with deterministic readback parity", () => {
    const sample = [
      "简单说，就是弄清楚飞书通信协议：",
      "",
      "- **排查问题**：分析消息延迟与断线重连。",
      "  - 子项包含 *斜体*、***粗斜体*** 与 [官方文档](https://open.feishu.cn/wiki_(v2))。",
      "- 保留 `**行内代码**` 与 snake_case、__dunder__、2 * 3 * 4、2*3*4 原样。",
      "",
      "### C# 与标题 ###",
      "#123 不是标题",
      "> 引用：**重点**提示",
      "---",
      "```ts",
      "const raw = **not_bold**;",
      "- not_a_bullet",
      "```",
      "但**理解协议不等于获得权限**，也跳过 [危险](javascript:alert(1)) 与 [本地](file:///etc/passwd)。",
      "──────────────────",
      "AI 代答，未经本人确认，仅供参考。",
    ].join("\n");

    const formatted = formatReplyRichText(sample);
    assert.equal(
      formatted.segments.map((s) => s.text).join(""),
      formatted.plainText,
      "segments 拼接结果必须严格等于 plainText",
    );
    assert.equal(
      decodeRichText(encodeRichText(formatted.segments)).text,
      formatted.plainText,
      "encodeRichText -> decodeRichText 回读必须与 plainText 一致",
    );

    // 列表转换与加粗
    assert.ok(formatted.segments.some((s) => s.text === "排查问题" && s.bold === true));
    assert.ok(formatted.segments.some((s) => s.text.includes("• ") && !s.text.includes("- **")));
    assert.ok(formatted.segments.some((s) => s.text.includes("  ◦ ")));
    assert.ok(formatted.segments.some((s) => s.text === "斜体" && s.italic === true && !s.bold));
    assert.ok(formatted.segments.some((s) => s.text === "粗斜体" && s.bold === true && s.italic === true));
    assert.ok(formatted.segments.some((s) => s.text === "官方文档" && s.url === "https://open.feishu.cn/wiki_(v2)"));

    // 行内代码、下划线、乘法与危险协议保护
    assert.ok(formatted.plainText.includes("`**行内代码**`"));
    assert.ok(formatted.plainText.includes("snake_case、__dunder__、2 * 3 * 4、2*3*4"));
    assert.ok(!formatted.segments.some((s) => s.url?.startsWith("javascript:") || s.url?.startsWith("file:")));
    assert.ok(formatted.plainText.includes("[危险](javascript:alert(1))"));

    // 标题、引用、分隔线与代码块
    assert.ok(formatted.segments.some((s) => s.text === "C# 与标题" && s.bold === true));
    assert.ok(formatted.plainText.includes("#123 不是标题"));
    assert.ok(formatted.segments.some((s) => s.text.includes("▎ 引用：") && s.muted === true));
    assert.ok(formatted.segments.some((s) => s.text === "重点" && s.bold === true && s.muted === true));
    assert.ok(formatted.segments.some((s) => s.text === "──────────────────" && s.muted === true && s.fontSize === 12));
    assert.ok(formatted.plainText.includes("const raw = **not_bold**;\n- not_a_bullet"));
    assert.ok(!formatted.plainText.includes("```"));
    assert.ok(formatted.segments.some((s) => s.text === "理解协议不等于获得权限" && s.bold === true));

    // 末尾浅灰 12px 分隔线与免责尾标
    const last = formatted.segments[formatted.segments.length - 1];
    assert.deepEqual(last, {
      text: "──────────────────\nAI 代答，未经本人确认，仅供参考。",
      muted: true,
      fontSize: 12,
    });

    // 嵌套与边界：斜体内含链接带 *、单行三反引号、反斜杠转义、空围栏退化、未闭合截断围栏、超多段截断
    const nested = formatReplyRichText("*看 [链接](https://example.com/a*b) 和 **粗体*** 与 \\*字面\\* 和 C:\\Users\\a");
    assert.ok(nested.segments.some((s) => s.text === "链接" && s.url === "https://example.com/a*b" && s.italic === true));
    assert.ok(nested.segments.some((s) => s.text === "粗体" && s.bold === true && s.italic === true));
    assert.ok(nested.plainText.includes("*字面* 和 C:\\Users\\a"));

    const inlineTriple = formatReplyRichText("请运行 ```echo **ok**``` 即可");
    assert.equal(inlineTriple.plainText, "请运行 ```echo **ok**``` 即可");

    const emptyFence = formatReplyRichText("```\n```");
    assert.equal(emptyFence.plainText, "```\n```");

    const truncatedFence = formatReplyRichText("```py\nprint(1)\n…（回复过长已截断）\n──────────────────\nAI 代答，未经本人确认，仅供参考。");
    assert.equal(truncatedFence.plainText, "print(1)\n…（回复过长已截断）\n──────────────────\nAI 代答，未经本人确认，仅供参考。");
    assert.equal(truncatedFence.segments[truncatedFence.segments.length - 1]?.muted, true);
    assert.equal(truncatedFence.segments[truncatedFence.segments.length - 1]?.fontSize, 12);

    const huge = `${Array.from({ length: 400 }, (_, i) => `**k${i}**=v${i}`).join(" ")}\n──────────────────\nAI 代答，未经本人确认，仅供参考。`;
    const hugeFormatted = formatReplyRichText(huge);
    assert.ok(hugeFormatted.segments.length <= 512, "段数必须受上限保护，远低于 MAX_RICH_ELEMENTS");
    assert.equal(hugeFormatted.segments[hugeFormatted.segments.length - 1]?.muted, true, "触发段数上限时仍应保留尾标样式");
    assert.equal(decodeRichText(encodeRichText(hugeFormatted.segments)).text, hugeFormatted.plainText);

    // 回归：普通箱线表格/小计不应被误判为 AI 尾标
    const tableLike = formatReplyRichText("字段    值\n────────────\n**状态**  正常");
    assert.ok(tableLike.segments.some((s) => s.text === "状态" && s.bold === true && !s.muted));
    assert.equal(tableLike.segments[tableLike.segments.length - 1]?.muted, undefined);

    // 回归：波浪线 info string 含 ~ 时不应误开代码围栏
    const tildeInline = formatReplyRichText("~~~旧方案~~~ 已废弃\n\n请查看 **新方案**。");
    assert.ok(tildeInline.plainText.includes("~~~旧方案~~~ 已废弃"));
    assert.ok(tildeInline.segments.some((s) => s.text === "新方案" && s.bold === true));

    // 回归：未闭合多反引号串原子跳过（CommonMark §6.1），不拆成单反引号误吞加粗
    const atomicTicks = formatReplyRichText("`` **bold** `");
    assert.ok(atomicTicks.segments.some((s) => s.text === "bold" && s.bold === true));
    assert.equal(atomicTicks.plainText, "`` bold `");

    // 回归：严格拒绝无 //、反斜杠主机、DEL/C1 控制字符的畸形 URL
    const malformedUrls = formatReplyRichText(
      "[a](http:example.com) [b](https:\\\\evil.com/path) [c](https://example.com/a\x7fb) [d](https://example.com/a\u0085b)",
    );
    assert.equal(malformedUrls.segments.some((s) => Boolean(s.url)), false);

    // 回归：嵌套 *** 内部完整配对时不误闭合外层 **；全空白标题不产生粗体空格
    const nestedTriple = formatReplyRichText("**a ***b*** c**");
    assert.ok(nestedTriple.segments.some((s) => s.text === "a " && s.bold === true && !s.italic));
    assert.ok(nestedTriple.segments.some((s) => s.text === "b" && s.bold === true && s.italic === true));
    assert.ok(nestedTriple.segments.some((s) => s.text === " c" && s.bold === true && !s.italic));
    const blankHeading = formatReplyRichText("###   \n正文");
    assert.equal(blankHeading.segments.some((s) => s.bold === true), false);

    // 回归：大量 --- 分隔线膨胀超过 MAX_RICH_OUTPUT_CHARS 时回退原文单段，保障回读校验一致
    const expandedHr = `${"---\n".repeat(3600)}ok`;
    const hrFormatted = formatReplyRichText(expandedHr);
    assert.equal(hrFormatted.plainText, expandedHr);
    assert.equal(decodeRichText(encodeRichText(hrFormatted.segments)).text, hrFormatted.plainText);

    // 回归：对抗性 16KB 恶意输入必须线性完成，不得出现 O(n²)/O(n³) 阻塞事件循环
    const t0 = performance.now();
    formatReplyRichText("*a ".repeat(2000) + "[x](y".repeat(2000));
    formatReplyRichText(`# a${" ".repeat(15000)}#b`);
    formatReplyRichText("*a ".repeat(5000));
    formatReplyRichText("**a ***b*** ".repeat(1000));
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 500, `对抗性 16KB 输入格式化耗时过长（${elapsedMs.toFixed(1)}ms），存在复杂度退化风险`);
  });

  it("decodes native file messages with kind=3 (MSG_FILE) and rejects kind=6 (MSG_SYSTEM) as unsupported", () => {
    assert.equal(MSG_FILE, 3);
    assert.equal(MSG_SYSTEM, 6);

    const fileContent = new ProtoWriter()
      .str(1, "file_v3_key_abc")
      .str(2, "report.pdf")
      .uint(3, 12345)
      .str(4, "application/pdf")
      .finish();
    const fileMsg = new ProtoWriter()
      .str(1, "msg-file-1")
      .uint(2, MSG_FILE)
      .str(3, "7001")
      .uint(4, 1700000000)
      .bytes(5, fileContent)
      .uint(7, 1)
      .str(10, "chat-1")
      .uint(13, 12)
      .uint(46, 1)
      .finish();
    const decodedFile = decodeMessage(fileMsg, "7001");
    assert.equal(decodedFile.unsupported, false);
    assert.equal(decodedFile.messageType, "file");
    assert.equal(decodedFile.text, "[文件: report.pdf]");
    assert.deepEqual(decodedFile.resources, [
      { kind: "file", key: "file_v3_key_abc", name: "report.pdf", mime: "application/pdf", size: 12345 },
    ]);

    const sysMsg = new ProtoWriter()
      .str(1, "msg-sys-1")
      .uint(2, MSG_SYSTEM)
      .str(3, "7001")
      .uint(4, 1700000001)
      .bytes(5, new ProtoWriter().str(1, "sys_template_id").finish())
      .uint(7, 1)
      .str(10, "chat-1")
      .uint(13, 13)
      .uint(46, 2)
      .finish();
    const decodedSys = decodeMessage(sysMsg, "7001");
    assert.equal(decodedSys.unsupported, true);
    assert.equal(decodedSys.messageType, "system");
    assert.deepEqual(decodedSys.resources, []);
  });

  it("distinguishes explicit position=0 from missing position and decodes full ChatMeta writable/selfChat semantics", () => {
    // 1) positionKnown / threadPositionKnown
    const withoutPos = new ProtoWriter()
      .str(1, "m-nopos")
      .uint(2, 4)
      .str(3, "7001")
      .uint(4, 1700000000)
      .bytes(5, new ProtoWriter().str(1, "hello").finish())
      .uint(7, 1)
      .str(10, "chat-1")
      .uint(46, 1)
      .finish();
    const dNoPos = decodeMessage(withoutPos, "7001");
    assert.equal(dNoPos.positionKnown, false);
    assert.equal(dNoPos.threadPositionKnown, false);

    const withZeroPos = new ProtoWriter()
      .str(1, "m-zeropos")
      .uint(2, 4)
      .str(3, "7001")
      .uint(4, 1700000000)
      .bytes(5, new ProtoWriter().str(1, "hello").finish())
      .uint(7, 1)
      .str(10, "chat-1")
      .uint(13, 0)
      .uint(28, 0)
      .uint(46, 1)
      .finish();
    const dZero = decodeMessage(withZeroPos, "7001");
    assert.equal(dZero.positionKnown, true);
    assert.equal(dZero.position, 0);
    assert.equal(dZero.threadPositionKnown, true);
    assert.equal(dZero.threadPosition, 0);

    // 2) ChatMeta: self-chat vs peer P2P
    const selfChatRaw = new ProtoWriter()
      .str(1, "1001")
      .uint(2, CHAT_KIND_P2P)
      .str(CHAT_LAST_MESSAGE_ID_FIELD, "9001")
      .str(4, "我自己")
      .str(CHAT_OWNER_ID_FIELD, "7001")
      .uint(CHAT_MEMBER_COUNT_FIELD, 1)
      .str(CHAT_LAST_VISIBLE_MESSAGE_ID_FIELD, "9000")
      .finish();
    const selfChat = decodeChatRecord(selfChatRaw, "1001", "7001");
    assert.equal(selfChat.isSelfChat, true);
    assert.equal(selfChat.writable, true);
    assert.equal(selfChat.lastMessageId, "9001");
    assert.equal(selfChat.lastVisibleMessageId, "9000");

    const peerDmRaw = new ProtoWriter()
      .str(1, "1002")
      .uint(2, CHAT_KIND_P2P)
      .str(CHAT_OWNER_ID_FIELD, "7001")
      .uint(CHAT_MEMBER_COUNT_FIELD, 2)
      .finish();
    assert.equal(decodeChatRecord(peerDmRaw, "1002", "7001").isSelfChat, false);

    // 3) Group writable rules: member(role=1), owner/member with omitted role(role=0), visitor(role=2), thread_follower(role=3), allowPost=0, dissolved/deleted
    const memberGroup = decodeChatRecord(
      new ProtoWriter().str(1, "g1").uint(2, CHAT_KIND_GROUP).uint(CHAT_ROLE_FIELD, 1).finish(),
      "g1",
      "7001",
    );
    assert.equal(memberGroup.writable, true);

    const ownerIgnoreRoleGroup = decodeChatRecord(
      new ProtoWriter().str(1, "g2").uint(2, CHAT_KIND_GROUP).str(CHAT_OWNER_ID_FIELD, "7001").uint(CHAT_ROLE_FIELD, 0).finish(),
      "g2",
      "7001",
    );
    assert.equal(ownerIgnoreRoleGroup.writable, true);

    // 真实飞书 CMD 64 对非群主的普通成员群同样常返回 role=0（IGNORE/省略），不得误判为不可写
    const nonOwnerIgnoreRole = decodeChatRecord(
      new ProtoWriter().str(1, "g3").uint(2, CHAT_KIND_GROUP).str(CHAT_OWNER_ID_FIELD, "8888").uint(CHAT_ROLE_FIELD, 0).finish(),
      "g3",
      "7001",
    );
    assert.equal(nonOwnerIgnoreRole.writable, true);

    const visitorGroup = decodeChatRecord(
      new ProtoWriter().str(1, "g4").uint(2, CHAT_KIND_GROUP).str(CHAT_OWNER_ID_FIELD, "7001").uint(CHAT_ROLE_FIELD, 2).finish(),
      "g4",
      "7001",
    );
    assert.equal(visitorGroup.writable, false);

    const threadFollowerGroup = decodeChatRecord(
      new ProtoWriter().str(1, "g4b").uint(2, CHAT_KIND_GROUP).str(CHAT_OWNER_ID_FIELD, "8888").uint(CHAT_ROLE_FIELD, 3).finish(),
      "g4b",
      "7001",
    );
    assert.equal(threadFollowerGroup.writable, false);

    const mutedOwnerGroup = decodeChatRecord(
      new ProtoWriter()
        .str(1, "g5")
        .uint(2, CHAT_KIND_GROUP)
        .str(CHAT_OWNER_ID_FIELD, "7001")
        .uint(CHAT_ROLE_FIELD, 1)
        .uint(CHAT_ALLOW_POST_FIELD, 0)
        .finish(),
      "g5",
      "7001",
    );
    assert.equal(mutedOwnerGroup.writable, false);

    for (const field of [CHAT_STATUS_FIELD, CHAT_IS_DISSOLVED_FIELD, CHAT_IS_DELETED_FIELD]) {
      const inactive = decodeChatRecord(
        new ProtoWriter().str(1, "g6").uint(2, CHAT_KIND_GROUP).uint(CHAT_ROLE_FIELD, 1).uint(field, 1).finish(),
        "g6",
        "7001",
      );
      assert.equal(inactive.writable, false);
    }

    assert.throws(
      () => decodeChatRecord(new ProtoWriter().str(1, "other-chat").uint(2, CHAT_KIND_GROUP).finish(), "want-chat", "7001"),
      GatewayError,
    );
  });

  it("decodes CMD 27 owner reaction push and encodes image(field 10) / file(kind 3) resource packets", () => {
    const buildReactionPacket = (opts: { msgId: string; action: number; operatorId: string; emoji: string; chatId: bigint }) => {
      const detail = new ProtoWriter()
        .uint(1, opts.action)
        .str(3, opts.operatorId)
        .str(4, opts.emoji)
        .finish();
      const change = new ProtoWriter().str(1, opts.msgId).bytes(2, detail).finish();
      const payload = new ProtoWriter().bytes(2, change).finish();
      const chat = new ProtoWriter().uint(3, opts.chatId).finish();
      return parseProto(
        new ProtoWriter().str(1, "sid-r1").uint(3, CMD_REACTION_PUSH).bytes(5, payload).bytes(7, chat).finish(),
      );
    };

    const added = decodeReactionPush(
      buildReactionPacket({ msgId: "9001", action: REACTION_ACTION_ADDED, operatorId: "7001", emoji: "THUMBSUP", chatId: 7123456789012345678n }),
      "7001",
    );
    assert.deepEqual(added, {
      messageId: "9001",
      conversationId: "7123456789012345678",
      emoji: "THUMBSUP",
      removed: false,
      operatorId: "7001",
    });

    const removed = decodeReactionPush(
      buildReactionPacket({ msgId: "9001", action: REACTION_ACTION_REMOVED, operatorId: "7001", emoji: "THUMBSUP", chatId: 10001n }),
      "7001",
    );
    assert.equal(removed?.removed, true);

    const otherUser = decodeReactionPush(
      buildReactionPacket({ msgId: "9001", action: REACTION_ACTION_ADDED, operatorId: "9999", emoji: "OK", chatId: 10001n }),
      "7001",
    );
    assert.equal(otherUser, undefined, "other operators must be ignored");

    assert.throws(
      () => decodeReactionPush(buildReactionPacket({ msgId: "9001", action: 2, operatorId: "7001", emoji: "OK", chatId: 10001n }), "7001"),
      GatewayError,
    );
    assert.throws(
      () => decodeReactionPush(buildReactionPacket({ msgId: "9001", action: 0, operatorId: "7001", emoji: "OK", chatId: 0n }), "7001"),
      GatewayError,
    );

    // Image resource packet uses MSG_IMAGE (5) and Content.cryptoToken (field 10)
    const imgPkt = encodeResourceReplyPacket(
      "chat-1",
      "root-1",
      "cid-img-1",
      { kind: "image", key: "img_v3_key", name: "a.png", mime: "image/png", size: 123 },
      true,
      "parent-2",
    );
    const imgReq = parseProto(parseProto(imgPkt).bytes(5));
    assert.equal(imgReq.uint(1), MSG_IMAGE);
    assert.equal(parseProto(imgReq.bytes(2)).str(10), "img_v3_key");
    assert.equal(parseProto(imgReq.bytes(2)).str(2), "");
    assert.equal(imgReq.str(3), "chat-1");
    assert.equal(imgReq.str(4), "root-1");
    assert.equal(imgReq.str(5), "parent-2");
    assert.equal(imgReq.uint(12), 1);

    // Standalone file resource packet uses MSG_FILE (3) and fields 6/11/12/13 without root/parent/inThread
    const filePkt = encodeResourceReplyPacket(
      "chat-1",
      "",
      "cid-file-1",
      { kind: "file", key: "file_v3_key", name: "report.pdf", mime: "application/pdf", size: 4096 },
      false,
      "",
    );
    const fileReq = parseProto(parseProto(filePkt).bytes(5));
    assert.equal(fileReq.uint(1), MSG_FILE);
    const fileContent = parseProto(fileReq.bytes(2));
    assert.equal(fileContent.str(6), "file_v3_key");
    assert.equal(fileContent.str(11), "report.pdf");
    assert.equal(fileContent.str(12), "application/pdf");
    assert.equal(fileContent.uint(13), 4096);
    assert.equal(fileReq.str(4), "");
    assert.equal(fileReq.str(5), "");
    assert.equal(fileReq.uint(12), 0);
  });

  it("validates media metadata and supports whole upload, chunked CRC32 upload, full download, and Range 206 download", async () => {
    // 1) Filename validation & image dimension inspection (PNG / GIF / JPEG + 25M pixel limit)
    for (const bad of ["", ".", "..", "a/b.png", "a\\b.png", " bad.png", "bad.png ", "a\0b.png", "a\nb.png"]) {
      assert.throws(() => validateMediaFilename(bad), MediaValidationError);
    }

    const makePng = (w: number, h: number): Buffer => {
      const buf = Buffer.alloc(24);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
      buf.writeUInt32BE(13, 8);
      buf.write("IHDR", 12, "ascii");
      buf.writeUInt32BE(w, 16);
      buf.writeUInt32BE(h, 20);
      return buf;
    };
    const makeGif = (w: number, h: number): Buffer => {
      const buf = Buffer.alloc(10);
      buf.write("GIF89a", 0, "ascii");
      buf.writeUInt16LE(w, 6);
      buf.writeUInt16LE(h, 8);
      return buf;
    };
    const makeJpeg = (w: number, h: number): Buffer => {
      // SOI + APP0 (len=4) + SOF0 (len=11, precision=8, height, width) + EOI
      const buf = Buffer.alloc(2 + 6 + 13 + 2);
      buf[0] = 0xff;
      buf[1] = 0xd8;
      buf[2] = 0xff;
      buf[3] = 0xe0;
      buf.writeUInt16BE(4, 4);
      buf[8] = 0xff;
      buf[9] = 0xc0;
      buf.writeUInt16BE(11, 10);
      buf[12] = 8;
      buf.writeUInt16BE(h, 13);
      buf.writeUInt16BE(w, 15);
      buf[21] = 0xff;
      buf[22] = 0xd9;
      return buf;
    };

    assert.deepEqual(inspectImageMetadata(makePng(320, 240)), { format: "png", width: 320, height: 240, mime: "image/png" });
    assert.deepEqual(inspectImageMetadata(makeGif(64, 32)), { format: "gif", width: 64, height: 32, mime: "image/gif" });
    assert.deepEqual(inspectImageMetadata(makeJpeg(1920, 1080)), { format: "jpeg", width: 1920, height: 1080, mime: "image/jpeg" });
    assert.throws(() => inspectImageMetadata(makePng(5001, 5000)), MediaValidationError);
    assert.throws(() => inspectImageMetadata(Buffer.from("not-an-image-at-all")), MediaValidationError);

    // 2) Mock resource server testing whole (< 4 MiB), chunked (>= 4 MiB with CRC32), full download & Range 206
    const stored = new Map<string, Buffer>();
    const pendingParts = new Map<string, { chunks: Map<number, Buffer>; name: string; size: number }>();
    let observedCompleteCrc: Record<string, number> | undefined;
    let badRangeMode = false;

    const parseMultipart = (buf: Buffer, contentType: string): { meta: Record<string, unknown>; file: Buffer } => {
      const m = /boundary=([^\s;]+)/.exec(contentType);
      assert.ok(m, "missing multipart boundary");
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

    const srv = http.createServer(async (req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      const bufs: Buffer[] = [];
      for await (const c of req) bufs.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = Buffer.concat(bufs);

      if (u.pathname === "/uni_api/upload/file") {
        const { meta, file } = parseMultipart(body, String(req.headers["content-type"] ?? ""));
        const key = `file_whole_${stored.size + 1}`;
        stored.set(key, file);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, file: { file_key: key, name: meta.name, size: file.length } }));
        return;
      }
      if (u.pathname === "/uni_api/upload/create") {
        const meta = JSON.parse(body.toString("utf8")) as { name: string; size: number };
        const uploadId = "up-1";
        pendingParts.set(uploadId, { chunks: new Map(), name: meta.name, size: meta.size });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ upload_id: uploadId }));
        return;
      }
      if (u.pathname === "/uni_api/upload/part") {
        const { meta, file } = parseMultipart(body, String(req.headers["content-type"] ?? ""));
        const up = pendingParts.get(String(meta.upload_id));
        assert.ok(up);
        const part = meta.part as { part_id: number };
        up.chunks.set(part.part_id, file);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0 }));
        return;
      }
      if (u.pathname === "/uni_api/upload/complete") {
        const meta = JSON.parse(body.toString("utf8")) as { upload_id: string; name: string; part_to_crc32: Record<string, number> };
        const up = pendingParts.get(meta.upload_id)!;
        observedCompleteCrc = meta.part_to_crc32;
        const ordered = [...up.chunks.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b);
        const full = Buffer.concat(ordered);
        const key = `file_part_${stored.size + 1}`;
        stored.set(key, full);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, file: { file_key: key, name: meta.name, size: full.length } }));
        return;
      }
      if (u.pathname === "/uni_api/download/file") {
        const dataParam = JSON.parse(u.searchParams.get("data") ?? "{}") as { file_key?: string };
        const blob = stored.get(dataParam.file_key ?? "");
        if (!blob) {
          res.writeHead(404);
          res.end();
          return;
        }
        const rangeHdr = req.headers.range;
        if (typeof rangeHdr === "string") {
          if (badRangeMode) {
            res.writeHead(206, { "content-range": "bytes 0-99/99999999" });
            res.end(blob.subarray(0, 10));
            return;
          }
          const rm = /^bytes=(\d+)-(\d+)$/.exec(rangeHdr);
          assert.ok(rm);
          const start = Number.parseInt(rm[1], 10);
          const end = Math.min(Number.parseInt(rm[2], 10), blob.length - 1);
          res.writeHead(206, {
            "content-type": "application/octet-stream",
            "content-range": `bytes ${start}-${end}/${blob.length}`,
          });
          res.end(blob.subarray(start, end + 1));
          return;
        }
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(blob);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const port = (srv.address() as { port: number }).port;
      const base = `http://127.0.0.1:${port}`;
      const endpoints = resolveEndpoints({
        messengerOrigin: base,
        resourceBaseUrl: `${base}/uni_api`,
        allowInsecureHttp: true,
        extraAllowedHosts: ["127.0.0.1"],
      });
      const jar = RecordingCookieJar.fromRecords(
        [{ name: "session", value: "s1", domain: "127.0.0.1", path: "/", host_only: true }],
        ["127.0.0.1"],
      );

      // Whole upload (< 4 MiB) + full download + Range 206 download
      const smallPng = makePng(16, 16);
      const upSmall = await uploadNativeResource(jar, endpoints, { kind: "image", key: "", name: "icon.png", mime: "", size: smallPng.length }, smallPng);
      assert.ok(upSmall.key.startsWith("file_whole_"));
      const dlSmall = await downloadNativeResource(jar, endpoints, upSmall);
      assert.ok(dlSmall.equals(smallPng));

      const r1 = await downloadNativeResourceRange(jar, endpoints, upSmall, { offset: 0, limit: 10 });
      assert.equal(r1.total, smallPng.length);
      assert.ok(r1.data.equals(smallPng.subarray(0, 10)));
      const r2 = await downloadNativeResourceRange(jar, endpoints, upSmall, { offset: 10, limit: 20 });
      assert.ok(r2.data.equals(smallPng.subarray(10)));

      // Missing/unknown size rejected
      await assert.rejects(() => downloadNativeResource(jar, endpoints, { key: upSmall.key, size: 0 }), MediaSizeUnknownError);

      // Malformed/out-of-bounds Content-Range rejected
      badRangeMode = true;
      await assert.rejects(() => downloadNativeResourceRange(jar, endpoints, upSmall, { offset: 0, limit: 10 }), WebHttpError);
      badRangeMode = false;

      // Chunked upload (>= 4 MiB) with verified IEEE CRC32
      const bigFile = Buffer.alloc(UPLOAD_PART_BYTES + 1024);
      bigFile.fill(0x41, 0, UPLOAD_PART_BYTES);
      bigFile.fill(0x42, UPLOAD_PART_BYTES);
      const upBig = await uploadNativeResource(jar, endpoints, { kind: "file", key: "", name: "big.bin", mime: "", size: bigFile.length }, bigFile);
      assert.ok(upBig.key.startsWith("file_part_"));
      assert.deepEqual(observedCompleteCrc, {
        "1": zlib.crc32(bigFile.subarray(0, UPLOAD_PART_BYTES)),
        "2": zlib.crc32(bigFile.subarray(UPLOAD_PART_BYTES)),
      });
      const dlBig = await downloadNativeResource(jar, endpoints, upBig);
      assert.ok(dlBig.equals(bigFile));
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("blocks private/loopback/link-local/IPv4-mapped remote IPs, rejects hardlinked gw.key, and reports accurate QR terminal width", async () => {
    // 1) SSRF / DNS Rebinding IP classification
    for (const blocked of [
      "0.0.0.0",
      "10.0.0.1",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "198.18.0.1",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1%eth0",
      "ff02::1",
      "2001:db8::1",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.1",
      "::ffff:7f00:1",
      "::ffff:0:127.0.0.1",
      "64:ff9b::169.254.169.254",
      "64:ff9b:1::1",
      "100::1",
      "2002:0a00:0001::1",
      "not-an-ip",
    ]) {
      assert.equal(isDisallowedRemoteIp(blocked), true, `expected ${blocked} to be disallowed`);
    }
    for (const allowed of [
      "1.1.1.1",
      "8.8.8.8",
      "100.63.255.255",
      "100.128.0.1",
      "172.15.0.1",
      "172.32.0.1",
      "111.13.101.208",
      "2606:4700:4700::1111",
      "::ffff:8.8.8.8",
      "2002:0808:0808::1",
    ]) {
      assert.equal(isDisallowedRemoteIp(allowed), false, `expected ${allowed} to be allowed`);
    }

    // Production fetchWithJar (!allowInsecureHttp) rejects loopback IP & DNS resolving to loopback
    const jar = new RecordingCookieJar(["127.0.0.1", "localhost"]);
    await assert.rejects(
      () => fetchWithJar(jar, { method: "GET", url: "https://127.0.0.1/test", extraAllowedHosts: ["127.0.0.1"] }),
      (e: unknown) => e instanceof WebHttpError && e.code === "redirect_rejected",
    );
    await assert.rejects(
      () => fetchWithJar(jar, { method: "GET", url: "https://localhost/test", extraAllowedHosts: ["localhost"] }),
      (e: unknown) => e instanceof WebHttpError && e.code === "redirect_rejected",
    );

    // 2) Hardlinked gw.key must be rejected on POSIX
    if (process.platform !== "win32") {
      const dir = makeTmp("pa-key-hardlink-");
      const prevGw = process.env.FEISHU_GW_KEY;
      const prevPa = process.env.PA_FEISHU_WEB_KEY;
      const prevCred = process.env.CREDENTIALS_DIRECTORY;
      delete process.env.FEISHU_GW_KEY;
      delete process.env.PA_FEISHU_WEB_KEY;
      delete process.env.CREDENTIALS_DIRECTORY;
      try {
        const created = createGatewayKeyFileIfAbsent(dir);
        assert.equal(inspectEncryptionKey(dir).hasKey, true);
        const alias = path.join(dir, "gw.key.hardlink");
        fs.linkSync(created.file, alias);
        const inspected = inspectEncryptionKey(dir);
        assert.equal(inspected.hasKey, false);
        assert.equal(inspected.errorKind, "file_type");
        assert.match(inspected.error ?? "", /硬链接/);
      } finally {
        if (prevGw !== undefined) process.env.FEISHU_GW_KEY = prevGw;
        if (prevPa !== undefined) process.env.PA_FEISHU_WEB_KEY = prevPa;
        if (prevCred !== undefined) process.env.CREDENTIALS_DIRECTORY = prevCred;
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // 3) qrTerminalWidth matches rendered terminal line width (excluding ANSI escapes)
    const sample = JSON.stringify({ qrlogin: { token: "width-check-token" } });
    const firstLine = renderQrTerminal(sample).split("\n")[0]!.replace(/\x1b\[[0-9;]*m/g, "");
    assert.equal(qrTerminalWidth(sample), firstLine.length);
  });
});
