import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { upsertCardViaLark } from "./cards/service.ts";
import {
  defaultFeishuConfigPath,
  FeishuConfigSchema,
  loadFeishuConfig,
  validateFeishuGatewayClientConfig,
  type FeishuConfig,
} from "./config.ts";
import {
  inspectPersonalWebGateway,
  PersonalWebBridge,
  unbindPersonalWebAccount,
  type PersonalWebHost,
} from "./gateway-client/bridge.ts";
import { runPersonalWebSetup } from "./gateway-client/setup.ts";
import { SqliteKvStore } from "./kv.ts";
import { EventSupervisor } from "./official/events.ts";
import { extractOwnerOpenId, Lark, resolveSafeDataRelPath, type Identity } from "./official/lark.ts";
import { errMsg, expandHome, FEISHU_PKG_ROOT, setLogToStderr } from "./official/util.ts";
import { z } from "zod";

function usage(): string {
  return `用法：feishu-cli <命令> [子命令] [选项]

纯飞书通道与 Schema 2.0 卡片 CLI（official / cards / gateway-client，零 Agent / 零 Ledger）

命令：
  init [--config <path>]                                  生成最小 feishu.yaml 模板
  auth status                                             查看 lark-cli 认证状态与 owner open_id
  msg send [--user-id <id>] [--markdown <text>|--file <rel>|--stdin] [--as bot|user] [--idempotency-key <k>]
  msg reply --message-id <id> [--markdown <text>|--stdin] [--in-thread] [--fallback-owner] [--as bot|user] [--idempotency-key <k>]
  msg get --message-id <id> [--as bot|user]               读取单条消息文本摘要
  msg file-send --file <relPath> [--idempotency-key <k>]  发送 data_dir 内相对路径文件给主人
  react add --message-id <id> --emoji <type> [--as bot|user]
  react delete --message-id <id> --reaction-id <id> [--as bot|user]
  card upsert --key <k> --file <json|-> [--user-id <id>] [--reply-to <mid>] [--in-thread]
  events consume <eventKey> [--as bot|user]               持续消费开放平台事件（NDJSON stdout）
  pw status [--timeout <ms>]                              检测个人 Web 独立网关状态
  pw setup [--gateway-config <p>] [--socket <s>|--url <u>] [--with-reply|--no-reply] [--verify|--no-verify]
           [--read-token-file <p>] [--reply-token-file <p>]
  pw listen                                               持续监听个人 Web 触发事件（NDJSON stdout）
  pw reply --chat-id <id> --message-id <id> [--root-id <id>] (--text <t>|--stdin) [--cid <cid>]
  pw unbind                                               解除工作区与个人 Web 账号绑定

全局选项：
  -c, --config <path>   指定配置文件路径（默认 FEISHU_CONFIG 或包目录 feishu.yaml）
  --json                输出机器可读 JSON 信封（{ ok, data | error }）
  -h, --help            显示帮助`;
}

function printOut(asJson: boolean, data: unknown, human: string): void {
  if (asJson) process.stdout.write(JSON.stringify({ ok: true, data }, null, 2) + "\n");
  else if (human) process.stdout.write(human.endsWith("\n") ? human : `${human}\n`);
}

function readStdinUtf8(): string {
  return fs.readFileSync(0, "utf8");
}

function asIdentity(raw: unknown, fallback: Identity = "bot"): Identity {
  if (raw === undefined) return fallback;
  if (raw === "bot" || raw === "user") return raw;
  throw new Error(`无效 --as 值：${String(raw)}（仅支持 bot 或 user）`);
}

function requireStr(raw: unknown, flag: string): string {
  if (typeof raw !== "string" || !raw.trim()) throw new Error(`缺少必填参数 ${flag}`);
  return raw.trim();
}

function makePwHost(cfg: FeishuConfig, kv: SqliteKvStore, lark: Lark): PersonalWebHost {
  return {
    getConfig: () => ({
      dataDir: cfg.dataDir,
      timezone: cfg.owner.timezone,
      deliveryEnabled: true,
      gateway: cfg.gateway,
    }),
    kv,
    getChatName: (ocId, opts) => lark.getChatName(ocId, opts),
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (!argv.length || argv[0] === "help" || argv[0] === "--help" || argv[0] === "-h") {
    process.stdout.write(usage() + "\n");
    return;
  }

  const parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: {
      config: { type: "string", short: "c" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      as: { type: "string" },
      "user-id": { type: "string" },
      "chat-id": { type: "string" },
      "message-id": { type: "string" },
      "root-id": { type: "string" },
      "reaction-id": { type: "string" },
      "reply-to": { type: "string" },
      "in-thread": { type: "boolean", default: false },
      "fallback-owner": { type: "boolean", default: false },
      markdown: { type: "string" },
      text: { type: "string" },
      file: { type: "string" },
      stdin: { type: "boolean", default: false },
      emoji: { type: "string" },
      key: { type: "string" },
      cid: { type: "string" },
      "idempotency-key": { type: "string" },
      timeout: { type: "string" },
      "gateway-config": { type: "string" },
      socket: { type: "string" },
      url: { type: "string" },
      "read-token": { type: "string" },
      "read-token-file": { type: "string" },
      "reply-token": { type: "string" },
      "reply-token-file": { type: "string" },
      "with-reply": { type: "boolean", default: false },
      "no-reply": { type: "boolean", default: false },
      verify: { type: "boolean", default: false },
      "no-verify": { type: "boolean", default: false },
    },
  });

  const asJson = Boolean(parsed.values.json);
  const [group, sub, ...rest] = parsed.positionals;
  // events consume / pw listen 以 NDJSON 写 stdout，日志同样重定向到 stderr
  if (asJson || (group === "events" && sub === "consume") || (group === "pw" && sub === "listen")) {
    setLogToStderr(true);
  }
  if (parsed.values.help) {
    process.stdout.write(usage() + "\n");
    return;
  }

  const cfgPath =
    typeof parsed.values.config === "string" && parsed.values.config.trim()
      ? path.resolve(expandHome(parsed.values.config.trim()))
      : defaultFeishuConfigPath();

  try {
    if (group === "init") {
      if (fs.existsSync(cfgPath)) {
        printOut(asJson, { configFile: cfgPath, status: "reused" }, `配置文件已存在：${cfgPath}`);
        return;
      }
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
      const tpl = fs.readFileSync(path.join(FEISHU_PKG_ROOT, "feishu.example.yaml"), "utf8");
      fs.writeFileSync(cfgPath, tpl, { encoding: "utf8", mode: 0o600 });
      printOut(asJson, { configFile: cfgPath, status: "created" }, `已生成配置文件：${cfgPath}`);
      return;
    }

    const cfg = loadFeishuConfig(cfgPath, { required: typeof parsed.values.config === "string" ? true : undefined });
    const lark = new Lark(cfg);
    const kv = new SqliteKvStore(cfg.dataDir);
    try {
      if (group === "auth" && sub === "status") {
        const status = await lark.authStatus();
        const ownerOpenId = extractOwnerOpenId(status);
        printOut(asJson, { status, ownerOpenId }, `lark-cli 认证正常${ownerOpenId ? `（open_id: ${ownerOpenId}）` : ""}`);
        return;
      }

      if (group === "msg") {
        const identity = asIdentity(parsed.values.as, "bot");
        const idem = typeof parsed.values["idempotency-key"] === "string" ? parsed.values["idempotency-key"].trim() : undefined;
        if (sub === "send") {
          const userId = (typeof parsed.values["user-id"] === "string" && parsed.values["user-id"].trim()) || cfg.owner.open_id;
          if (!userId) throw new Error("缺少接收者 --user-id（或在 feishu.yaml 配置 owner.open_id）");
          const relFile = typeof parsed.values.file === "string" ? parsed.values.file.trim() : "";
          if (relFile) {
            const safe = resolveSafeDataRelPath(cfg.dataDir, relFile);
            const args = ["im", "+messages-send", "--user-id", userId, "--file", safe.relPosix];
            if (idem) args.push("--idempotency-key", idem.slice(0, 50));
            const data = await lark.run(args, { as: identity });
            printOut(asJson, data, `已发送文件 ${safe.relPosix}`);
            return;
          }
          const markdown = parsed.values.stdin ? readStdinUtf8() : requireStr(parsed.values.markdown, "--markdown 或 --stdin");
          const args = ["im", "+messages-send", "--user-id", userId, "--markdown", "-"];
          if (idem) args.push("--idempotency-key", idem.slice(0, 50));
          const data = await lark.run(args, { as: identity, input: markdown });
          printOut(asJson, data, "已发送消息");
          return;
        }
        if (sub === "reply") {
          const mid = requireStr(parsed.values["message-id"], "--message-id");
          const markdown = parsed.values.stdin ? readStdinUtf8() : requireStr(parsed.values.markdown, "--markdown 或 --stdin");
          if (parsed.values["fallback-owner"] && parsed.values["in-thread"] && identity === "bot" && cfg.owner.open_id) {
            const replyId = await lark.replyOwnerInThread(mid, markdown, idem);
            printOut(asJson, { message_id: replyId, fallback: !replyId }, replyId ? `已回复话题：${replyId}` : "已降级私信主人");
            return;
          }
          const args = [
            "im",
            "+messages-reply",
            "--message-id",
            mid,
            ...(parsed.values["in-thread"] ? ["--reply-in-thread"] : []),
            "--markdown",
            "-",
            ...(idem ? ["--idempotency-key", idem.slice(0, 50)] : []),
          ];
          const data = await lark.run(args, { as: identity, input: markdown });
          printOut(asJson, data, "已回复消息");
          return;
        }
        if (sub === "get") {
          const mid = requireStr(parsed.values["message-id"], "--message-id");
          const text = await lark.getMessageText(mid, { as: identity });
          printOut(asJson, { message_id: mid, text }, text);
          return;
        }
        if (sub === "file-send") {
          if (!cfg.owner.open_id) throw new Error("feishu.yaml 缺少 owner.open_id");
          const rel = requireStr(parsed.values.file, "--file");
          await lark.sendOwnerFile(rel, idem);
          printOut(asJson, { file: rel, sent: true }, `已发送文件：${rel}`);
          return;
        }
      }

      if (group === "react") {
        const identity = asIdentity(parsed.values.as, "bot");
        const mid = requireStr(parsed.values["message-id"], "--message-id");
        if (sub === "add") {
          const emoji = requireStr(parsed.values.emoji, "--emoji");
          const reactionId = await lark.addReaction(mid, emoji, { as: identity });
          printOut(asJson, { message_id: mid, emoji, reaction_id: reactionId ?? "" }, reactionId ? `已添加表情：${reactionId}` : "已添加表情");
          return;
        }
        if (sub === "delete") {
          const rid = requireStr(parsed.values["reaction-id"], "--reaction-id");
          await lark.deleteReaction(mid, rid, { as: identity });
          printOut(asJson, { message_id: mid, reaction_id: rid, deleted: true }, "已撤回表情");
          return;
        }
      }

      if (group === "card" && sub === "upsert") {
        const key = requireStr(parsed.values.key, "--key");
        const file = requireStr(parsed.values.file, "--file");
        const owner = (typeof parsed.values["user-id"] === "string" && parsed.values["user-id"].trim()) || cfg.owner.open_id;
        if (!owner) throw new Error("缺少 --user-id（或在 feishu.yaml 配置 owner.open_id）");
        const raw = file === "-" ? readStdinUtf8() : fs.readFileSync(path.resolve(expandHome(file)), "utf8");
        const cardJson = JSON.parse(raw) as Record<string, unknown>;
        if (!cardJson || typeof cardJson !== "object" || Array.isArray(cardJson)) {
          throw new Error("卡片 JSON 必须为对象");
        }
        const messageId = await upsertCardViaLark(lark, kv, owner, key, cardJson, {
          replyTo: typeof parsed.values["reply-to"] === "string" ? parsed.values["reply-to"] : undefined,
          replyInThread: Boolean(parsed.values["in-thread"]),
        });
        printOut(asJson, { key, message_id: messageId }, `卡片已投递：${key}${messageId ? ` (${messageId})` : ""}`);
        return;
      }

      if (group === "events" && sub === "consume") {
        const eventKey = requireStr(rest[0], "<eventKey>");
        const identity = asIdentity(parsed.values.as, "bot");
        const sup = new EventSupervisor(cfg, (key, eventId, ev) => {
          process.stdout.write(JSON.stringify({ key, eventId, event: ev }) + "\n");
        });
        sup.start([{ key: eventKey, as: identity }]);
        await new Promise<void>((resolve) => {
          const shutdown = () => void sup.stop().finally(resolve);
          process.once("SIGINT", shutdown);
          process.once("SIGTERM", shutdown);
        });
        return;
      }

      if (group === "pw") {
        const host = makePwHost(cfg, kv, lark);
        if (sub === "status") {
          const timeoutMs = parsed.values.timeout ? Number(parsed.values.timeout) : undefined;
          const res = await inspectPersonalWebGateway(host, {
            timeoutMs: timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : undefined,
          });
          printOut(asJson, res, `${res.personalWeb.status}: ${res.personalWeb.detail}`);
          return;
        }
        if (sub === "setup") {
          const res = await runPersonalWebSetup(
            {
              cfgFile: cfg.file,
              dataDir: cfg.dataDir,
              kv,
              currentGateway: cfg.gateway,
              yamlPath: ["gateway"],
              configLabel: "飞书",
              validateDocument: (jsObj) => {
                const p = FeishuConfigSchema.safeParse(jsObj);
                if (!p.success) throw new Error(`更新后的配置文件校验失败：\n${z.prettifyError(p.error)}`);
                const issues = validateFeishuGatewayClientConfig(p.data.gateway);
                if (issues.length) throw new Error(`个人 Web 网关配置校验失败：\n${issues.map((i) => `- ${i.path}: ${i.message}`).join("\n")}`);
                return { deliveryEnabled: true, gateway: p.data.gateway };
              },
              applyGateway: (next) => {
                cfg.gateway = next;
              },
            },
            {
              gatewayConfig: typeof parsed.values["gateway-config"] === "string" ? parsed.values["gateway-config"] : undefined,
              socket: typeof parsed.values.socket === "string" ? parsed.values.socket : undefined,
              url: typeof parsed.values.url === "string" ? parsed.values.url : undefined,
              readToken: typeof parsed.values["read-token"] === "string" ? parsed.values["read-token"] : undefined,
              readTokenFile: typeof parsed.values["read-token-file"] === "string" ? parsed.values["read-token-file"] : undefined,
              replyToken: typeof parsed.values["reply-token"] === "string" ? parsed.values["reply-token"] : undefined,
              replyTokenFile: typeof parsed.values["reply-token-file"] === "string" ? parsed.values["reply-token-file"] : undefined,
              withReply: Boolean(parsed.values["with-reply"]),
              noReply: Boolean(parsed.values["no-reply"]),
              verify: Boolean(parsed.values.verify),
              noVerify: Boolean(parsed.values["no-verify"]),
            },
          );
          printOut(asJson, res, `已更新个人 Web 网关配置：${res.endpointLabel}（${res.configFile}）`);
          return;
        }
        if (sub === "listen") {
          if (!cfg.gateway.enabled) {
            throw new Error("个人 Web 网关未启用（请在 feishu.yaml 中将 gateway.enabled 设为 true 或先运行 feishu-cli pw setup）");
          }
          const bridge = new PersonalWebBridge(host, {
            onAgentTrigger: (t) => {
              process.stdout.write(JSON.stringify({ type: "trigger", trigger: t }) + "\n");
            },
            onNeedsLogin: (reason) => {
              process.stdout.write(JSON.stringify({ type: "needs_login", reason }) + "\n");
            },
            onMessageDeleted: (ev) => {
              process.stdout.write(JSON.stringify({ type: "delete", ...ev }) + "\n");
            },
            onChatDenied: (ev) => {
              process.stdout.write(JSON.stringify({ type: "chat_denied", ...ev }) + "\n");
            },
            onAlert: (ev) => {
              process.stdout.write(JSON.stringify({ type: "alert", ...ev }) + "\n");
            },
          });
          const handle = bridge.start();
          await new Promise<void>((resolve) => {
            const shutdown = () => {
              handle.stop();
              resolve();
            };
            process.once("SIGINT", shutdown);
            process.once("SIGTERM", shutdown);
          });
          return;
        }
        if (sub === "reply") {
          if (!cfg.gateway.enabled) {
            throw new Error("个人 Web 网关未启用（请在 feishu.yaml 中将 gateway.enabled 设为 true）");
          }
          const chatId = requireStr(parsed.values["chat-id"], "--chat-id");
          const messageId = requireStr(parsed.values["message-id"], "--message-id");
          const text = parsed.values.stdin ? readStdinUtf8() : requireStr(parsed.values.text, "--text 或 --stdin");
          const rootId = typeof parsed.values["root-id"] === "string" && parsed.values["root-id"].trim() ? parsed.values["root-id"].trim() : undefined;
          const cid =
            typeof parsed.values.cid === "string" && parsed.values.cid.trim()
              ? parsed.values.cid.trim()
              : crypto.createHash("sha256").update(`feishu-cli\0${chatId}\0${messageId}\0${text.trim()}`).digest("hex").slice(0, 32);
          const bridge = new PersonalWebBridge(host, { onNeedsLogin: () => undefined });
          const res = await bridge.sendVerifiedReply({ chat_id: chatId, message_id: messageId, root_id: rootId, text, cid });
          printOut(asJson, res, `已发送个人 Web 回复（replyId: ${res.replyId || "pending"}）`);
          return;
        }
        if (sub === "unbind") {
          const res = unbindPersonalWebAccount(kv);
          printOut(asJson, res, res.previousOwnerId ? `已解绑个人 Web 账号：${res.previousOwnerId}` : "当前未绑定个人 Web 账号（已清理残留状态）");
          return;
        }
      }

      throw new Error(`未知命令：${[group, sub].filter(Boolean).join(" ")}`);
    } finally {
      kv.close();
    }
  } catch (e) {
    const msg = errMsg(e);
    if (asJson) process.stdout.write(JSON.stringify({ ok: false, error: { message: msg } }, null, 2) + "\n");
    else process.stderr.write(`错误：${msg}\n`);
    process.exitCode = 1;
  }
}

void main();
