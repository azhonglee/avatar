import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CardServiceBase,
  decide,
  evaluateLocalGatewayDenyChats,
  extractOwnerOpenId,
  failureCard,
  FeishuConfigSchema,
  GATEWAY_USER_SENDER_TYPE,
  hasTrailingPwDisclaimer,
  isDefiniteReplyFallbackError,
  Lark,
  LarkError,
  matchPersonalWebAgentTrigger,
  MemoryKvStore,
  migratePersonalWebKv,
  parseAction,
  parseEventStderr,
  PermanentGatewayReplyError,
  PersonalWebBridge,
  readGatewayYamlReadOnly,
  registerScrubbedEnvKeys,
  resolveConsoleLink,
  resolveSafeDataRelPath,
  runPersonalWebSetup,
  runProcess,
  setupHandshakeCard,
  SqliteKvStore,
  unbindPersonalWebAccount,
  upsertCardViaLark,
  validateFeishuGatewayClientConfig,
  writeAttachmentFile,
} from "../src/index.ts";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(PKG_ROOT, "bin", "feishu-cli");
const GUARD_BIN = path.join(PKG_ROOT, "bin", "guard", "lark-cli");

function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("packages/feishu official channel & guard", () => {
  it("parses lark-cli JSON envelopes, owner open_id, and fail-closed reply fallback classification", async () => {
    const tmp = makeTmp("feishu-lark-");
    const fakeLark = path.join(tmp, "fake-lark.sh");
    fs.writeFileSync(
      fakeLark,
      `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  echo '{"identities":{"user":{"openId":"ou_owner_123"}}}'
  exit 0
fi
if [ "$1" = "im" ] && [ "$2" = "+messages-send" ]; then
  echo '{"ok":true,"data":{"message_id":"om_sent_1"}}'
  exit 0
fi
if [ "$1" = "im" ] && [ "$2" = "messages" ] && [ "$3" = "patch" ]; then
  echo '{"ok":true,"data":{}}'
  exit 0
fi
echo '{"ok":false,"error":{"type":"validation","message":"invalid message"}}' >&2
exit 1
`,
      { mode: 0o755 },
    );
    try {
      const lark = new Lark({ dataDir: tmp, bins: { lark: fakeLark }, owner: { open_id: "ou_owner_123" } });
      const st = await lark.authStatus();
      assert.equal(extractOwnerOpenId(st), "ou_owner_123");

      // upsertCardViaLark persists card.msg.<key> and patches on second call
      const kv = new MemoryKvStore();
      const mid1 = await upsertCardViaLark(lark, kv, "ou_owner_123", "demo:1", { schema: "2.0" });
      assert.equal(mid1, "om_sent_1");
      assert.equal(kv.get("card.msg.demo:1"), "om_sent_1");
      const mid2 = await upsertCardViaLark(lark, kv, "ou_owner_123", "demo:1", { schema: "2.0", v: 2 });
      assert.equal(mid2, "om_sent_1");

      // upsertCardViaLark 缺少 message_id 时 fail-closed 抛错
      const badLark = path.join(tmp, "bad-lark.sh");
      fs.writeFileSync(badLark, `#!/bin/sh\necho '{"ok":true,"data":{}}'\n`, { mode: 0o755 });
      await assert.rejects(
        () => upsertCardViaLark(new Lark({ dataDir: tmp, bins: { lark: badLark }, owner: { open_id: "ou_owner_123" } }), kv, "ou_owner_123", "demo:no-mid", { schema: "2.0" }),
        /发送卡片失败/,
      );

      // safe attachment path blocks traversal & symlinks
      const rel = writeAttachmentFile(tmp, "note.txt", "hello");
      assert.equal(resolveSafeDataRelPath(tmp, rel).relPosix, "attachments/note.txt");
      assert.throws(() => resolveSafeDataRelPath(tmp, "../escape.txt"));

      // fail-closed fallback classification
      assert.equal(isDefiniteReplyFallbackError(new LarkError("timeout", 1, "timeout", "", "", true)), false);
      assert.equal(isDefiniteReplyFallbackError(new LarkError("502 bad gateway", 1)), false);
      assert.equal(isDefiniteReplyFallbackError(new LarkError("unknown oops", 1)), false);
      assert.equal(isDefiniteReplyFallbackError(new LarkError("unsupported", 1, "validation")), true);
      assert.equal(isDefiniteReplyFallbackError(new LarkError("code 230001 invalid", 1)), true);

      // parseEventStderr extracts multiline JSON envelope
      const parsedErr = parseEventStderr(["noise", "{", '  "error": {"message": "not subscribed", "subtype": "failed_precondition", "hint": "enable it"}', "}"]);
      assert.deepEqual(parsedErr, { message: "not subscribed", subtype: "failed_precondition", hint: "enable it" });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces guard policies (none / readonly / agent) and rejects via bin/guard/lark-cli with exit 13", () => {
    assert.equal(decide(["im", "+chat-messages-list"], "none", "ou_1").allow, false);
    assert.equal(decide(["im", "+chat-messages-list"], "readonly", "ou_1").allow, true);
    assert.equal(decide(["task", "+create"], "readonly", "ou_1").allow, false);
    assert.equal(decide(["task", "+create"], "agent", "ou_1").allow, true);
    assert.equal(decide(["im", "+messages-send", "--as", "bot", "--user-id", "ou_other"], "agent", "ou_1").allow, false);
    assert.equal(decide(["im", "+messages-send", "--as", "bot", "--user-id", "ou_1"], "agent", "ou_1").allow, true);
    assert.equal(decide(["auth", "login"], "agent", "ou_1").allow, false);

    let exitCode = 0;
    try {
      execFileSync(GUARD_BIN, ["auth", "status"], {
        env: { ...process.env, PA_GUARD_PROFILE: "agent", PA_OWNER_OPEN_ID: "ou_1", PA_LARK_REAL: "/bin/true" },
        stdio: "pipe",
      });
    } catch (e) {
      exitCode = (e as { status?: number }).status ?? 0;
    }
    assert.equal(exitCode, 13);
  });

  it("scrubs static and dynamically registered env keys in runProcess", async () => {
    const dyn = "TEST_FEISHU_CUSTOM_TOKEN";
    registerScrubbedEnvKeys([dyn]);
    const prevDyn = process.env[dyn];
    const prevCfg = process.env.FEISHU_CONFIG;
    process.env[dyn] = "secret-dyn";
    process.env.FEISHU_CONFIG = "/tmp/secret-feishu.yaml";
    try {
      const r = await runProcess(process.execPath, [
        "-e",
        `process.stdout.write(JSON.stringify({ dyn: process.env.${dyn} ?? null, cfg: process.env.FEISHU_CONFIG ?? null }))`,
      ]);
      assert.equal(r.code, 0);
      assert.deepEqual(JSON.parse(r.stdout), { dyn: null, cfg: null });
    } finally {
      if (prevDyn === undefined) delete process.env[dyn];
      else process.env[dyn] = prevDyn;
      if (prevCfg === undefined) delete process.env.FEISHU_CONFIG;
      else process.env.FEISHU_CONFIG = prevCfg;
    }
  });
});

describe("packages/feishu KvStore & CardServiceBase", () => {
  it("supports SqliteKvStore findKeyByValue, prefix scan/delete, and tx rollback", () => {
    const tmp = makeTmp("feishu-kv-");
    const kv = new SqliteKvStore(tmp);
    try {
      kv.set("card.msg.demo:1", "om_abc");
      kv.set("card.msg.demo_2", "om_def");
      assert.equal(kv.findKeyByValue("card.msg.", "om_abc"), "card.msg.demo:1");
      assert.equal(kv.findKeyByValue("card.msg.", "om_missing"), undefined);
      assert.equal(kv.listPrefix("card.msg.demo_").length, 1);

      assert.throws(() =>
        kv.tx(() => {
          kv.set("k.rollback", "1");
          throw new Error("boom");
        }),
      );
      assert.equal(kv.get("k.rollback"), undefined);
      assert.equal(kv.deletePrefix("card.msg.demo_"), 1);
      assert.equal(kv.get("card.msg.demo:1"), "om_abc");
    } finally {
      kv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("authenticates owner, deduplicates callbacks via op.card.action.*, reverses message_id, and supports custom formatConsoleLink", async () => {
    const kv = new MemoryKvStore();
    kv.set("card.msg.item:42", "om_card_42");
    const execCalls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
    const emitted: string[] = [];
    const svc = new CardServiceBase({
      kv,
      getOwnerOpenId: () => "ou_owner",
      getRenderCtx: (notice) => ({
        harnesses: ["claude"],
        consoleBase: "http://127.0.0.1:7878",
        formatConsoleLink: (p) => `https://custom.local${p}`,
        timezone: "Asia/Shanghai",
        notice,
      }),
      emitCard: (key) => emitted.push(key),
      emitNotify: () => undefined,
      execCommand: async (cmd, args) => {
        execCalls.push({ cmd, args });
        return { ok: true, message: "done", target: String(args.id ?? "") };
      },
    });
    svc.register(
      "item",
      (id) => svc.emit(`item:${id}`, { schema: "2.0" }),
      (id) => ({ id }),
    );

    // Non-owner ignored
    await svc.onAction({ event_id: "e1", operator_id: "ou_stranger", message_id: "om_card_42", action_value: { cmd: "context.item_done", args: {} } });
    assert.equal(execCalls.length, 0);

    // Owner accepted + reverse lookup card key from message_id + deduplicated on replay
    const ev = { event_id: "e2", operator_id: "ou_owner", message_id: "om_card_42", action_value: { cmd: "context.item_done", args: { id: "42" } } };
    await svc.onAction(ev);
    await svc.onAction(ev);
    assert.equal(execCalls.length, 1);
    assert.ok(kv.get("op.card.action.e2"));
    assert.equal(emitted.filter((k) => k === "item:42").length, 2);

    // parseAction rejects invalid cmd format
    assert.equal(parseAction({ operator_id: "ou_owner", action_value: { cmd: "INVALID" } }, "ou_owner").ok, false);

    // formatConsoleLink & fallback safeNextPath
    assert.equal(resolveConsoleLink({ consoleBase: "http://127.0.0.1:7878", formatConsoleLink: (p) => `https://x${p}` }, "/health"), "https://x/health");
    assert.equal(resolveConsoleLink({ consoleBase: "http://127.0.0.1:7878", consoleTicket: "tk" }, "//evil.com"), "http://127.0.0.1:7878/login?ticket=tk");
    const fc = failureCard(
      { id: "w1", kind: "job", state: "dead", terminal: true, acknowledged: false, title: "Fail", detail: "d", impact: "i", error: "err", attempts: 1, updated: Date.now(), canRetry: true, canAcknowledge: true },
      svc.ctx(),
    );
    assert.match(JSON.stringify(fc), /https:\/\/custom\.local\/health/);
    const sc = setupHandshakeCard({ nonce: "n1" }, svc.ctx());
    assert.match(JSON.stringify(sc), /https:\/\/custom\.local\/setup/);
  });
});

describe("packages/feishu gateway-client bridge, setup & CLI", () => {
  it("migrates legacy v1 pw kv keys, unbinds cleanly, and emits decoupled onMessageDeleted / onChatDenied callbacks", async () => {
    const tmp = makeTmp("feishu-pw-");
    const kv = new SqliteKvStore(tmp);
    try {
      kv.set("ctx.personal_web.bound_owner_id", "u_1");
      kv.set("ctx.pw_gateway.cursor", "99");
      kv.set("ctx.pw_reply_started.cid1", "1000");
      kv.set("ctx.personal_web.spoken_groups", "legacy");
      assert.equal(migratePersonalWebKv(kv), 3);
      assert.equal(kv.get("pw.bound_owner_id"), "u_1");
      assert.equal(kv.get("pw.gateway.cursor"), "99");
      assert.equal(kv.get("pw.reply_started.cid1"), "1000");
      assert.equal(kv.get("ctx.personal_web.spoken_groups"), undefined);

      const deleted: Array<{ chatId: string; messageId: string }> = [];
      const denied: Array<{ chatId: string }> = [];
      const triggered: string[] = [];
      const bridge = new PersonalWebBridge(
        {
          kv,
          getConfig: () => ({
            dataDir: tmp,
            timezone: "Asia/Shanghai",
            deliveryEnabled: true,
            gateway: {
              enabled: true,
              gateway_socket: path.join(tmp, "gw.sock"),
              gateway_url: "",
              read_token_env: "FEISHU_GW_READ_TOKEN",
              reply_token_env: "FEISHU_GW_REPLY_TOKEN",
              agent_trigger: true,
              send_replies: false,
              deny_chats: ["机密群"],
            },
          }),
        },
        {
          onNeedsLogin: () => undefined,
          onMessageDeleted: (ev) => {
            deleted.push(ev);
          },
          onChatDenied: (ev) => {
            denied.push(ev);
          },
          onAgentTrigger: (t) => {
            triggered.push(t.prompt);
          },
          now: () => 1_700_000_000_000,
        },
      );

      await bridge.handleGatewayEvent({ seq: 1, kind: "delete", chat_id: "c_1", message_id: "m_1", created_at: 1_700_000_000_000 });
      assert.deepEqual(deleted, [{ chatId: "c_1", messageId: "m_1" }]);

      // Denied chat invokes onChatDenied and does not trigger
      bridge.handleGatewayMessage({
        id: "m_2",
        conversationId: "c_secret",
        conversationKind: "group",
        chatName: "核心机密群",
        chatNameResolved: true,
        actorId: "u_1",
        ownerId: "u_1",
        ownerName: "Me",
        senderType: GATEWAY_USER_SENDER_TYPE,
        text: "/dev leak",
        mentions: [],
        resources: [],
        position: 1,
        createdAtMs: 1_700_000_000_000,
        rootId: "",
        parentId: "",
        threadId: "",
      });
      assert.deepEqual(denied, [{ chatId: "c_secret" }]);
      assert.equal(triggered.length, 0);

      // sendVerifiedReply throws PermanentGatewayReplyError when send_replies is false
      await assert.rejects(
        () => bridge.sendVerifiedReply({ chat_id: "c_ok", message_id: "m_3", text: "hi", cid: "cid-new" }),
        PermanentGatewayReplyError,
      );

      // Trigger parser + disclaimer detector + fail-closed deny evaluation
      assert.equal(matchPersonalWebAgentTrigger("/dev fix bug", [], "u_1", true)?.trigger_kind, "command");
      assert.equal(hasTrailingPwDisclaimer("hello\n──────────────────\nAI 代答，未经本人确认，仅供参考。"), true);
      assert.equal(evaluateLocalGatewayDenyChats(["机密"], ["c_1"], "", false), true);

      // unbind clears keys
      let unboundCalled = false;
      const u = unbindPersonalWebAccount(kv, () => {
        unboundCalled = true;
      });
      assert.equal(u.previousOwnerId, "u_1");
      assert.equal(unboundCalled, true);
      assert.equal(kv.get("pw.bound_owner_id"), undefined);
      assert.equal(kv.get("pw.reply_started.cid1"), undefined);

      // runPersonalWebSetup standalone adapter (--no-verify)
      const cfgFile = path.join(tmp, "feishu.yaml");
      fs.writeFileSync(cfgFile, `data_dir: ${tmp}\ngateway:\n  enabled: false\n`, { mode: 0o600 });
      const res = await runPersonalWebSetup(
        {
          cfgFile,
          dataDir: tmp,
          kv,
          currentGateway: FeishuConfigSchema.parse({}).gateway,
          yamlPath: ["gateway"],
          rootDir: tmp,
          validateDocument: (js) => {
            const p = FeishuConfigSchema.parse(js);
            const issues = validateFeishuGatewayClientConfig(p.gateway);
            assert.deepEqual(issues, []);
            return { deliveryEnabled: true, gateway: p.gateway };
          },
        },
        { url: "http://127.0.0.1:9999", readToken: "tok_read_123456", noVerify: true },
      );
      assert.equal(res.gatewayUrl, "http://127.0.0.1:9999");
      assert.equal(fs.existsSync(res.envFile), true);
    } finally {
      kv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports feishu-cli --help, init --json, and fails closed when FEISHU_CONFIG points to missing file", async () => {
    const tmp = makeTmp("feishu-cli-");
    const cfgFile = path.join(tmp, "feishu.yaml");
    const cliEnv = { ...process.env, HOME: tmp, XDG_CONFIG_HOME: path.join(tmp, ".config") };
    try {
      const help = execFileSync(BIN, ["--help"], { encoding: "utf8", env: cliEnv });
      assert.match(help, /feishu-cli/);
      const out = JSON.parse(execFileSync(BIN, ["init", "--config", cfgFile, "--json"], { encoding: "utf8", env: cliEnv })) as {
        ok: boolean;
        data: { status: string };
      };
      assert.equal(out.ok, true);
      assert.equal(out.data.status, "created");

      assert.throws(() =>
        execFileSync(BIN, ["pw", "status", "--json"], {
          encoding: "utf8",
          env: { ...cliEnv, FEISHU_CONFIG: path.join(tmp, "missing-feishu.yaml") },
        }),
      );

      // M2: gateway.enabled=false 时 pw listen 与 pw reply 立即 fail-closed 报错而非挂起或绕过发信
      assert.throws(() =>
        execFileSync(BIN, ["pw", "listen", "--config", cfgFile], { encoding: "utf8", stdio: "pipe", timeout: 5_000, env: cliEnv }),
      );
      assert.throws(() =>
        execFileSync(BIN, ["pw", "reply", "--chat-id", "c1", "--message-id", "m1", "--text", "hi", "--config", cfgFile, "--json"], {
          encoding: "utf8",
          stdio: "pipe",
          timeout: 5_000,
          env: cliEnv,
        }),
      );

      // M1: msg reply --in-thread 失败时默认不静默降级私信主人
      const sendMarker = path.join(tmp, "sent-owner.marker");
      const mockLark = path.join(tmp, "mock-reply-lark.sh");
      fs.writeFileSync(
        mockLark,
        `#!/bin/sh
if [ "$1" = "im" ] && [ "$2" = "+messages-send" ]; then
  echo sent > "${sendMarker}"
  echo '{"ok":true,"data":{"message_id":"om_owner_dm"}}'
  exit 0
fi
echo '{"ok":false,"error":{"type":"validation","message":"message not found"}}' >&2
exit 1
`,
        { mode: 0o755 },
      );
      const replyCfg = path.join(tmp, "reply.yaml");
      fs.writeFileSync(replyCfg, `data_dir: ${tmp}\nbins:\n  lark: ${mockLark}\nowner:\n  open_id: ou_owner\n`, { mode: 0o600 });
      assert.throws(() =>
        execFileSync(BIN, ["msg", "reply", "--message-id", "om_gone", "--markdown", "hi", "--in-thread", "--config", replyCfg, "--json"], {
          encoding: "utf8",
          stdio: "pipe",
        }),
      );
      assert.equal(fs.existsSync(sendMarker), false);

      // M3: feishu.example.yaml gateway_socket 为空，且 readGatewayYamlReadOnly 无 rootDir 时使用 defaultGatewayConfigPath
      const initText = fs.readFileSync(cfgFile, "utf8");
      assert.match(initText, /gateway_socket:\s*""/);
      const gwProbe = readGatewayYamlReadOnly(undefined, {});
      assert.ok(!gwProbe.file.includes(path.join("packages", "feishu", "packages", "feishu-gateway")));

      // oc_ 排除群无法解析时触发 onAlert 回调
      const alerts: Array<{ key: string; markdown: string }> = [];
      const kvAlert = new MemoryKvStore();
      const alertBridge = new PersonalWebBridge(
        {
          kv: kvAlert,
          getConfig: () => ({
            dataDir: tmp,
            timezone: "Asia/Shanghai",
            deliveryEnabled: true,
            gateway: {
              enabled: true,
              gateway_socket: "",
              gateway_url: "http://127.0.0.1:9999",
              read_token_env: "FEISHU_GW_READ_TOKEN",
              reply_token_env: "FEISHU_GW_REPLY_TOKEN",
              agent_trigger: true,
              send_replies: false,
              deny_chats: ["oc_unknown_group"],
            },
          }),
          getChatName: async () => "",
        },
        {
          onNeedsLogin: () => undefined,
          onAlert: (ev) => alerts.push({ key: ev.key, markdown: ev.markdown }),
        },
      );
      await alertBridge.handleGatewayEvent({
        seq: 1,
        kind: "message",
        chat_id: "c_x",
        message_id: "m_x",
        created_at: Date.now(),
        message: {
          id: "m_x",
          conversationId: "c_x",
          conversationKind: "group",
          chatName: "普通群",
          chatNameResolved: true,
          actorId: "u_1",
          ownerId: "u_1",
          ownerName: "Me",
          senderType: GATEWAY_USER_SENDER_TYPE,
          text: "hello",
          mentions: [],
          resources: [],
          position: 1,
          createdAtMs: Date.now(),
          rootId: "",
          parentId: "",
          threadId: "",
        },
      });
      assert.equal(alerts.length, 1);
      assert.equal(alerts[0]?.key, "pw.deny_oc_unresolved:oc_unknown_group");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
