import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { defaultGatewayConfigPath, loadGatewayConfig } from "./config.ts";
import {
  acquireGatewayLock,
  detectManagedForegroundMode,
  isLockHeld,
  notifyGatewayDaemonReady,
  readLockInfo,
  resolveGatewayDaemonPaths,
  runGatewaySupervisor,
  startGatewayDaemon,
  stopGatewayDaemon,
  watchGatewayParentDeath,
  type GatewayDaemonMode,
  type GatewayLockHandle,
} from "./daemon.ts";
import {
  beginLogin,
  pollLogin,
  qrTerminalWidth,
  renderQrSvg,
  renderQrTerminal,
  WebHttpError,
  WebLoginStore,
  type EncryptionKeyInspection,
} from "./feishu-web/index.ts";
import { initGateway } from "./init.ts";
import {
  CID_RE,
  GatewayHttpError,
  MAX_CONTEXT_LIMIT,
  MAX_EVENTS_LIMIT,
  MAX_MEDIA_BYTES,
  MAX_RECENT_MESSAGES_LIMIT,
  MAX_REPLY_TEXT_BYTES,
} from "./protocol.ts";
import { startGatewayServer } from "./server.ts";
import { commitGatewayLogin, FeishuGatewayService, performGatewayLogout } from "./service.ts";
import { GatewayStore } from "./store.ts";

export const GATEWAY_EXIT_CODES = {
  OK: 0,
  INVALID_ARGS: 2,
  UNREACHABLE: 3,
  AUTH_ERROR: 4,
  NEEDS_LOGIN: 5,
  MANUAL_INTERVENTION: 6,
  TIMEOUT: 7,
  OUTCOME_UNKNOWN: 8,
  ERROR: 9,
  INTERRUPTED: 130,
} as const;

export class CliError extends Error {
  readonly exitCode: number;
  constructor(exitCode: number, message: string) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

export function classifyCliExitCode(err: unknown): number {
  if (err instanceof CliError) return err.exitCode;
  if (err instanceof GatewayHttpError) {
    if (err.statusCode === 400) return GATEWAY_EXIT_CODES.INVALID_ARGS;
    if (err.statusCode === 401 || err.statusCode === 403) return GATEWAY_EXIT_CODES.AUTH_ERROR;
    if (err.statusCode === 409) {
      if (err.code === "ambiguous_delivery") return GATEWAY_EXIT_CODES.OUTCOME_UNKNOWN;
      if (err.code === "logout_fence_active" || err.code.startsWith("credential_")) return GATEWAY_EXIT_CODES.NEEDS_LOGIN;
      return GATEWAY_EXIT_CODES.MANUAL_INTERVENTION;
    }
    if (err.statusCode === 503) {
      return err.code === "needs_login" ? GATEWAY_EXIT_CODES.NEEDS_LOGIN : GATEWAY_EXIT_CODES.UNREACHABLE;
    }
    if (err.statusCode === 504) return GATEWAY_EXIT_CODES.TIMEOUT;
    return GATEWAY_EXIT_CODES.ERROR;
  }
  if (err instanceof WebHttpError) {
    if (err.code === "aborted") return GATEWAY_EXIT_CODES.INTERRUPTED;
    if (err.code === "credential_denied") return GATEWAY_EXIT_CODES.NEEDS_LOGIN;
    if (err.code === "transport") {
      return /超时|timeout/i.test(err.message) ? GATEWAY_EXIT_CODES.TIMEOUT : GATEWAY_EXIT_CODES.UNREACHABLE;
    }
    return GATEWAY_EXIT_CODES.ERROR;
  }
  const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
  if (code.startsWith("ERR_PARSE_ARGS")) return GATEWAY_EXIT_CODES.INVALID_ARGS;
  if (code === "EADDRINUSE" || code === "ECONNREFUSED") return GATEWAY_EXIT_CODES.UNREACHABLE;
  const msg = errMsg(err);
  if (/--force-switch-account/.test(msg)) return GATEWAY_EXIT_CODES.MANUAL_INTERVENTION;
  if (/加密密钥/.test(msg)) return GATEWAY_EXIT_CODES.AUTH_ERROR;
  if (/超时|已过期/.test(msg)) return GATEWAY_EXIT_CODES.TIMEOUT;
  if (/已取消|aborted/i.test(msg)) return GATEWAY_EXIT_CODES.INTERRUPTED;
  return GATEWAY_EXIT_CODES.ERROR;
}

/** 原子独占写入 0600 文件（拒绝覆盖已有文件、拒绝跟随符号链接），用于 `login --out` 导出二维码。 */
export function writeExclusive0600(filePath: string, content: string): void {
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, flags, 0o600);
    if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      throw new CliError(GATEWAY_EXIT_CODES.INVALID_ARGS, `目标二维码文件已存在（拒绝覆盖）：${filePath}`);
    }
    if (code === "ELOOP") {
      throw new CliError(GATEWAY_EXIT_CODES.INVALID_ARGS, `目标二维码路径为符号链接（拒绝写入）：${filePath}`);
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * 校验当前终端列数是否足以无折行渲染登录二维码：
 *   - 若指定了 `--out`，终端偏窄时跳过终端字符图、仅靠 SVG 扫码（返回 `false`）；
 *   - 若未指定 `--out` 且终端列数不足，直接中止并提示拉宽终端或加 `--out`。
 */
export function assertTerminalWidthForQr(qrText: string, columns: number | undefined, hasOutFile: boolean): boolean {
  const needed = qrTerminalWidth(qrText);
  if (typeof columns === "number" && columns > 0 && columns < needed) {
    if (hasOutFile) return false;
    throw new CliError(
      GATEWAY_EXIT_CODES.INVALID_ARGS,
      `当前终端宽度（${columns} 列）不足以完整显示登录二维码（至少需要 ${needed} 列，折行会导致无法扫码）；请拉宽终端窗口，或使用 \`--out <qr.svg>\` 导出 SVG 后扫码`,
    );
  }
  return true;
}

const USAGE = `用法：feishu-gateway <命令> [选项]

  init [--config <gateway.yaml>] [--force-file]     初始化网关配置、0600 本地加密密钥（gw.key）与双令牌（幂等，不修改 shell rc）
  run [-v] [--config <gateway.yaml>] [--force-file] 后台常驻运行网关（单实例锁 + 崩溃自动重启）；加 -v 在当前终端前台输出
  stop [--config <gateway.yaml>]                    优雅停止后台常驻的飞书个人 Web 网关
  login [--config <file>] [--out qr.svg] [--force-switch-account]
                                                    扫码登录并保存 AES-256-GCM 加密凭据（自动读取 gw.key / FEISHU_GW_KEY / LoadCredential）
  status [--config <file>] [--verify] [--json]      查看网关凭据、缓存与连接状态（--verify 在线核验飞书会话）
  logout [--config <file>] [--local-only] [--json]  官方注销当前飞书 Web 会话（scope=current 并核验吊销）后清除本地凭据；--local-only 仅清本地
  tokens [--config <file>] [--rotate-read] [--rotate-reply] [--force-file]
                                                    查看或轮换读写分离双令牌（read_token / reply_token）
  capabilities [--config <file>] [--json]           输出网关能力清单、协议上限与语义退出码约定
  delivery <cid> [--config <file>] [--json]         只读查询单个发送幂等键（gw_deliveries）的脱敏投递状态（不依赖常驻进程）
`;

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function formatRunningModeHint(mode: GatewayDaemonMode | undefined, explicitCfg: string | undefined, cfgPath: string): string {
  if (mode === "systemd") return "停止/重启请使用：sudo systemctl stop|restart feishu-gateway（或 systemctl --user）";
  if (mode === "container") return "当前为容器主进程，请通过容器命令停止或重启";
  if (mode === "foreground") return "当前正在前台终端运行，请在对应终端按 Ctrl+C 停止";
  return `停止命令：bin/feishu-gateway stop${explicitCfg ? ` --config ${cfgPath}` : ""}`;
}

function formatKeyStatus(keyInfo: EncryptionKeyInspection): string {
  if (keyInfo.hasKey) {
    return keyInfo.source === "file" && keyInfo.file ? `file（${keyInfo.file}）` : keyInfo.source;
  }
  if (keyInfo.error) return `异常（${keyInfo.error}）`;
  return "未配置（运行 feishu-gateway init 生成 0600 gw.key，或配置 FEISHU_GW_KEY / LoadCredential）";
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    process.stdout.write(USAGE);
    return;
  }

  const { values, positionals } = parseArgs({
    args: rest,
    options: {
      config: { type: "string" },
      out: { type: "string" },
      verify: { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      verbose: { type: "boolean", short: "v" },
      foreground: { type: "boolean" },
      _supervisor: { type: "boolean" },
      _supervised: { type: "boolean" },
      "force-switch-account": { type: "boolean" },
      "rotate-read": { type: "boolean" },
      "rotate-reply": { type: "boolean" },
      "force-file": { type: "boolean" },
      "local-only": { type: "boolean" },
    },
    allowPositionals: true,
  });

  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }

  const explicitCfg = values.config?.trim() || process.env.FEISHU_GW_CONFIG?.trim();
  const cfgPath = explicitCfg || defaultGatewayConfigPath();

  if (cmd === "init") {
    const res = initGateway({
      configPath: cfgPath,
      forceFile: !!values["force-file"],
    });
    const configTag = res.configStatus === "created" ? "已创建（0600）" : "已存在（沿用）";
    const keyDesc =
      res.keyStatus === "external"
        ? `外部注入（${res.keySource}，未生成本地 gw.key）`
        : `${res.keyStatus === "created" ? "已生成（0600）" : "已存在（沿用）"}：${res.keyFile}`;
    const tokensDesc =
      res.tokensStatus === "external"
        ? `外部注入（read=${res.tokens.readSource}，reply=${res.tokens.replySource}）`
        : `${res.tokensStatus === "created" ? "已生成（0600）" : "已存在（沿用）"}：${res.tokens.file}（read=${res.tokens.readSource}，reply=${res.tokens.replySource}）`;

    console.log("✅ 飞书个人 Web 网关初始化完成（无需修改 ~/.zshrc 等 shell 配置）");
    console.log(`配置文件：${res.configFile}（${configTag}）`);
    console.log(`数据目录：${res.dataDir}`);
    console.log(`加密密钥：${keyDesc}`);
    console.log(`读写令牌：${tokensDesc}`);
    if (res.loggedIn) {
      console.log(`登录状态：已登录（${res.ownerLabel}）`);
    } else if (res.credentialStatus === "invalid" || res.credentialStatus === "plaintext_rejected") {
      console.log(`登录状态：⚠️ 已有凭据异常（${res.credentialStatus}），请核对密钥或重新执行 \`bin/feishu-gateway login\``);
    } else {
      console.log("登录状态：尚未扫码登录");
    }
    console.log("\n下一步：");
    if (!res.loggedIn) console.log("  1. bin/feishu-gateway login      # 扫码登录本人飞书网页会话");
    console.log(`  ${res.loggedIn ? "1" : "2"}. bin/feishu-gateway run        # 后台常驻启动网关（前台调试加 -v，停止用 stop）`);
    console.log(`  ${res.loggedIn ? "2" : "3"}. bin/pa delivery web-setup     # 自动接入 Avatar 并同步只读令牌`);
    return;
  }

  const cfg = loadGatewayConfig(cfgPath, { required: !!explicitCfg });
  const cliFile = fileURLToPath(import.meta.url);
  const forwardRunArgs: string[] = [];
  if (explicitCfg) forwardRunArgs.push("--config", cfgPath);
  if (values["force-file"]) forwardRunArgs.push("--force-file");

  if (cmd === "capabilities") {
    const info = {
      service: "feishu-gateway",
      protocol_version: 1,
      transport: cfg.socketPath ? "unix_socket" : "loopback_http",
      allow_reply: cfg.allow_reply,
      deny_chats_count: cfg.deny_chats.length,
      capabilities: {
        events_stream: true,
        context_read: true,
        chat_details: true,
        messages_list: true,
        owner_reaction_push: true,
        official_logout: true,
        replies: cfg.allow_reply,
        reactions: cfg.allow_reply,
        media_send: cfg.allow_reply,
        media_download: true,
        delivery_inspect: true,
      },
      limits: {
        max_reply_text_bytes: MAX_REPLY_TEXT_BYTES,
        max_media_bytes: MAX_MEDIA_BYTES,
        max_context_limit: MAX_CONTEXT_LIMIT,
        max_recent_messages_limit: MAX_RECENT_MESSAGES_LIMIT,
        max_events_limit: MAX_EVENTS_LIMIT,
      },
      exit_codes: GATEWAY_EXIT_CODES,
    };
    if (values.json) {
      console.log(JSON.stringify(info));
    } else {
      console.log(`服务：${info.service} (protocol v${info.protocol_version}, transport=${info.transport})`);
      console.log(`写权限：allow_reply=${info.allow_reply}，排除规则=${info.deny_chats_count} 条`);
      console.log(
        `已启用能力：${Object.entries(info.capabilities)
          .filter(([, on]) => on)
          .map(([k]) => k)
          .join(", ")}`,
      );
      console.log(
        `协议上限：reply<=${MAX_REPLY_TEXT_BYTES}B, media<=${MAX_MEDIA_BYTES}B, context<=${MAX_CONTEXT_LIMIT}, messages_list<=${MAX_RECENT_MESSAGES_LIMIT}`,
      );
    }
    return;
  }

  if (cmd === "stop") {
    const res = await stopGatewayDaemon({ dataDir: cfg.dataDir, cliFile });
    if (res.status === "not_running") {
      console.log(`feishu-gateway 后台进程未在运行（锁文件：${res.lockFile}）`);
    } else {
      console.log(`✅ feishu-gateway 后台进程已停止（PID ${res.pid}${res.forced ? "，超时强制终止" : ""}）`);
    }
    return;
  }

  if (cmd === "run" && values._supervisor) {
    await runGatewaySupervisor({
      dataDir: cfg.dataDir,
      cliFile,
      workerArgs: forwardRunArgs,
    });
    return;
  }

  const managedMode = detectManagedForegroundMode();
  const runForeground = !!values.verbose || !!values.foreground || !!values._supervised || !!managedMode;

  if (cmd === "run" && !runForeground) {
    const res = await startGatewayDaemon({
      dataDir: cfg.dataDir,
      cliFile,
      forwardArgs: forwardRunArgs,
    });
    if (res.status === "already_running") {
      const modeDesc =
        res.mode === "systemd"
          ? "由 systemd 托管运行中"
          : res.mode === "container"
            ? "在容器主进程中运行"
            : res.mode === "foreground"
              ? "在前台运行"
              : "在后台运行";
      console.log(`feishu-gateway 已${modeDesc}${res.pid ? `（PID ${res.pid}）` : ""}，无需重复启动。`);
      if (!res.mode || res.mode === "supervisor") console.log(`日志文件：${res.logFile}`);
      console.log(formatRunningModeHint(res.mode, explicitCfg, cfgPath));
      return;
    }
    console.log(`✅ 飞书个人 Web 网关已在后台常驻启动（PID ${res.pid}）`);
    if (res.address) console.log(`监听地址：${res.address}`);
    if (res.timedOutReady) console.log("⚠️  守护进程已启动但等待就绪超时，请检查日志确认运行状态。");
    console.log(`日志文件：${res.logFile}`);
    console.log(`前台查看：bin/feishu-gateway status${explicitCfg ? ` --config ${cfgPath}` : ""} / tail -f ${res.logFile}`);
    console.log(`停止命令：bin/feishu-gateway stop${explicitCfg ? ` --config ${cfgPath}` : ""}`);
    return;
  }

  // 非 supervisor 托管的前台运行（`run -v` / systemd / 容器 PID 1）也必须持同一把 daemon.lock，杜绝双实例
  let fgLock: GatewayLockHandle | undefined;
  if (cmd === "run" && !values._supervised) {
    const fgMode: GatewayDaemonMode = managedMode ?? "foreground";
    const acquired = await acquireGatewayLock({
      dataDir: cfg.dataDir,
      ownerPid: process.pid,
      mode: fgMode,
    });
    if (acquired.status === "conflict") {
      throw new CliError(
        GATEWAY_EXIT_CODES.UNREACHABLE,
        `feishu-gateway 已在运行${acquired.holderPid ? `（PID ${acquired.holderPid}${acquired.holderMode ? `，模式：${acquired.holderMode}` : ""}）` : ""}，拒绝重复启动。${formatRunningModeHint(acquired.holderMode, explicitCfg, cfgPath)}`,
      );
    }
    fgLock = acquired.handle;
  }

  if (!["run", "login", "logout", "status", "tokens", "delivery"].includes(cmd)) {
    process.stdout.write(USAGE);
    process.exitCode = GATEWAY_EXIT_CODES.INVALID_ARGS;
    return;
  }
  if (cmd === "delivery") {
    const cid = (positionals[0] ?? "").trim();
    if (!cid || !CID_RE.test(cid)) {
      throw new CliError(GATEWAY_EXIT_CODES.INVALID_ARGS, "请提供有效的幂等键 <cid>（8-128 位字母/数字/._:-）");
    }
  }

  let store: GatewayStore | undefined;
  try {
    store = new GatewayStore(cfg.dataDir);
    switch (cmd) {
      case "run": {
        const tokens = store.resolveTokens({
          rejectConflictingFileGeneration: !values["force-file"],
        });
        const loginStore = new WebLoginStore(cfg.dataDir);
        const keyInfo = loginStore.inspectEncryptionKey();
        const service = new FeishuGatewayService(cfg, store);
        const server = await startGatewayServer(cfg, service, tokens);
        store.recordTokenSources(tokens);
        service.start();
        notifyGatewayDaemonReady({ address: server.address });
        const st = service.status();
        console.log(`✅ 飞书个人 Web 网关已启动`);
        console.log(`监听地址：${server.address}${server.socketPath ? `（mode ${cfg.listen.socket_mode}）` : ""}`);
        console.log(`数据目录：${cfg.dataDir}`);
        console.log(`加密密钥：${formatKeyStatus(keyInfo)}`);
        console.log(`回复总闸门（allow_reply）：${cfg.allow_reply ? "已开启" : "已关闭（默认安全模式）"}`);
        console.log(`强制排除规则（deny_chats）：${cfg.deny_chats.length} 条`);
        console.log(`令牌来源：read=${tokens.readSource}，reply=${tokens.replySource}`);
        console.log(`登录状态：${st.logged_in ? `${st.owner_name || st.owner_id}` : `${st.credential_status}（运行 feishu-gateway login 扫码）`}`);

        await new Promise<void>((resolve) => {
          let done = false;
          let unwatchParent: (() => void) | undefined;
          const shutdown = () => {
            if (done) return;
            done = true;
            process.off("SIGINT", shutdown);
            process.off("SIGTERM", shutdown);
            unwatchParent?.();
            resolve();
          };
          process.once("SIGINT", shutdown);
          process.once("SIGTERM", shutdown);
          if (values._supervised) {
            unwatchParent = watchGatewayParentDeath(shutdown);
          }
        });
        console.log("正在停止飞书个人 Web 网关…");
        await service.stop();
        await server.stop();
        return;
      }

      case "login": {
        const loginStore = new WebLoginStore(cfg.dataDir);
        const keyInfo = loginStore.inspectEncryptionKey();
        if (!keyInfo.hasKey) {
          const reason = keyInfo.error ? `（${keyInfo.error}）` : "";
          throw new CliError(
            GATEWAY_EXIT_CODES.AUTH_ERROR,
            `执行 feishu-gateway login 前必须配置加密密钥${reason}：请先运行 \`feishu-gateway init\` 生成 0600 密钥文件，或设置 FEISHU_GW_KEY / systemd LoadCredential=feishu-gw-key:...，拒绝明文写入会话 Cookie`,
          );
        }
        if (values.out) {
          try {
            fs.lstatSync(values.out);
            throw new CliError(GATEWAY_EXIT_CODES.INVALID_ARGS, `目标二维码文件已存在（拒绝覆盖）：${values.out}`);
          } catch (err) {
            if (err instanceof CliError) throw err;
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          }
        }
        console.log("正在向飞书申请个人 Web 登录二维码…");
        const challenge = await beginLogin();
        const canPrintTerminalQr = assertTerminalWidthForQr(
          challenge.qrCode,
          process.stdout.columns,
          Boolean(values.out),
        );
        if (values.out) {
          writeExclusive0600(values.out, renderQrSvg(challenge.qrCode));
          console.log(`已将二维码写入（0600）：${values.out}`);
        }
        if (canPrintTerminalQr) {
          console.log("\n" + renderQrTerminal(challenge.qrCode) + "\n");
        } else {
          console.log(`当前终端较窄，已跳过终端字符二维码，请直接打开 ${values.out} 扫码。`);
        }
        const deadline = new Date(challenge.expiresAtMs).toLocaleTimeString("zh-CN", { timeZone: cfg.timezone, hour12: false });
        console.log(`请用本人飞书 App 扫码确认（有效期至 ${deadline}，按 Ctrl+C 取消）…`);
        const ctrl = new AbortController();
        const onSig = () => ctrl.abort();
        process.once("SIGINT", onSig);
        process.once("SIGTERM", onSig);
        try {
          const login = await pollLogin(challenge, {
            signal: ctrl.signal,
            onProgress: (st) => {
              if (st === "scanned") console.log("📱 已扫码，请在手机飞书上点击「确认登录」…");
              if (st === "approved") console.log("✅ 已确认，正在验证账号并保存加密凭据…");
            },
          });
          const { saved, switched, previousOwnerId, dbEpoch } = commitGatewayLogin(store, loginStore, login, {
            forceSwitch: !!values["force-switch-account"],
          });
          console.log(`✅ 网关个人 Web 登录成功：${saved.owner_name || "(无昵称)"}（ID: ${saved.owner_id}）`);
          if (switched) {
            console.log(`⚠️ 已强制切换绑定账号（${previousOwnerId} -> ${saved.owner_id}）：已清空旧账号的事件日志、会话缓存与投递账本，并轮换 db_epoch=${dbEpoch}。`);
            console.log("提示：如 Avatar 工作区此前绑定了旧账号，请在 Avatar 侧执行 `pa delivery web-unbind` 解除绑定后再重新同步。");
          }
          console.log(`加密凭据（AES-256-GCM, 0600）已保存到：${loginStore.file}`);
          console.log("提示：若 `feishu-gateway run` 正在运行，将在数秒内自动加载新凭据并建立长连接。");
        } finally {
          process.off("SIGINT", onSig);
          process.off("SIGTERM", onSig);
        }
        return;
      }

      case "logout": {
        const loginStore = new WebLoginStore(cfg.dataDir);
        const report = await performGatewayLogout(store, loginStore, {
          localOnly: !!values["local-only"],
        });
        if (values.json) {
          console.log(JSON.stringify(report));
        } else if (report.ok) {
          console.log(`✅ ${report.message}`);
          if (report.mode !== "noop") {
            console.log("若 feishu-gateway run 正在运行，将在数秒内自动断开。");
          }
        } else {
          console.error(`⚠️ ${report.message}`);
        }
        if (!report.ok) {
          process.exitCode =
            report.state === "unknown"
              ? GATEWAY_EXIT_CODES.OUTCOME_UNKNOWN
              : report.state === "failed"
                ? GATEWAY_EXIT_CODES.UNREACHABLE
                : GATEWAY_EXIT_CODES.ERROR;
        }
        return;
      }

      case "status": {
        const loginStore = new WebLoginStore(cfg.dataDir);
        const keyInfo = loginStore.inspectEncryptionKey();
        const service = new FeishuGatewayService(cfg, store);
        let st = service.status();
        const listenDesc = cfg.socketPath ? `unix://${cfg.socketPath} (mode ${cfg.listen.socket_mode})` : `http://${cfg.listen.host}:${cfg.listen.port}`;
        if (values.json) {
          if (values.verify) {
            st = await service.verifyStatus();
          }
          const daemonPaths = resolveGatewayDaemonPaths(cfg.dataDir);
          const daemonRunning = isLockHeld(daemonPaths.lockFile);
          const daemonLock = daemonRunning ? readLockInfo(daemonPaths.lockFile) : {};
          // 仅输出公开非敏感状态字段（不含密钥、Cookie 或令牌）
          console.log(
            JSON.stringify({
              config_file: cfg.file,
              data_dir: cfg.dataDir,
              listen: listenDesc,
              key_has_key: keyInfo.hasKey,
              key_source: keyInfo.source,
              key_error: keyInfo.error ?? "",
              allow_reply: cfg.allow_reply,
              deny_chats_count: cfg.deny_chats.length,
              logged_in: st.logged_in,
              credential_status: st.credential_status,
              state: st.state,
              owner_id: st.owner_id,
              owner_name: st.owner_name,
              cached_events: st.cached_events,
              min_seq: st.min_seq,
              latest_seq: st.latest_seq,
              last_message_at: st.last_message_at,
              last_error: st.last_error,
              verified: !!values.verify,
              daemon_running: daemonRunning,
              daemon_mode: daemonLock.mode ?? "",
              daemon_pid: daemonLock.pid ?? null,
            }),
          );
          return;
        }
        console.log(`配置文件：${cfg.file}`);
        console.log(`数据目录：${cfg.dataDir}`);
        console.log(`监听目标：${listenDesc}`);
        console.log(`加密密钥：${formatKeyStatus(keyInfo)}`);
        console.log(`回复开关：allow_reply=${cfg.allow_reply}，网关排除规则=${cfg.deny_chats.length} 条`);
        console.log(`凭据状态：${st.credential_status}${st.logged_in ? `（${st.owner_name || st.owner_id}）` : ""}`);
        console.log(`运行状态：${st.state}，缓存事件 ${st.cached_events} 条（seq ${st.min_seq}..${st.latest_seq}）`);
        if (st.last_message_at) {
          console.log(`最近消息：${new Date(st.last_message_at).toLocaleString("zh-CN", { timeZone: cfg.timezone, hour12: false })}`);
        }
        if (st.last_error) console.log(`最近错误：${st.last_error}`);
        if (values.verify) {
          const verified = await service.verifyStatus();
          console.log(`✅ 在线核验通过：${verified.owner_name || verified.owner_id}（ID: ${verified.owner_id}）`);
        }
        return;
      }

      case "tokens": {
        const tokens = store.resolveTokens({
          rotateRead: !!values["rotate-read"],
          rotateReply: !!values["rotate-reply"],
          rejectConflictingFileGeneration: !values["force-file"],
        });
        if (tokens.readSource === "file" || tokens.replySource === "file") {
          console.log(`令牌文件：${tokens.file}`);
        } else {
          console.log("令牌来源：外部注入（环境变量 / systemd LoadCredential，未使用本地 tokens.json）");
        }
        console.log(`read_token  (${tokens.readSource}): ${tokens.readToken}`);
        console.log(`reply_token (${tokens.replySource}): ${tokens.replyToken}`);
        console.log("\nAvatar 客户端环境变量示例（仅只读消费时无需提供 REPLY 令牌）：");
        console.log(`  export FEISHU_GW_READ_TOKEN='${tokens.readToken}'`);
        if (cfg.allow_reply) {
          console.log(`  export FEISHU_GW_REPLY_TOKEN='${tokens.replyToken}'`);
        } else {
          console.log("  # 当前 gateway.yaml 的 allow_reply 为 false，未开启回复能力");
        }
        if (values["rotate-read"] || values["rotate-reply"]) {
          console.log(
            "\n⚠️ 令牌已轮换：请重启网关（后台模式：`bin/feishu-gateway stop && bin/feishu-gateway run`；systemd：`sudo systemctl restart feishu-gateway`）并更新客户端环境变量。",
          );
        }
        return;
      }

      case "delivery": {
        const cid = (positionals[0] ?? "").trim();
        const rec = store.getDelivery(cid);
        if (!rec) {
          if (values.json) {
            console.log(JSON.stringify({ ok: false, found: false, code: "delivery_not_found", cid }));
          } else {
            console.error(`未找到幂等键 ${cid} 对应的投递记录。`);
          }
          process.exitCode = GATEWAY_EXIT_CODES.ERROR;
          return;
        }
        const sanitized = {
          cid: rec.cid,
          status: rec.status,
          reply_id: rec.reply_id,
          chat_id: rec.chat_id,
          root_id: rec.root_id,
          parent_id: rec.parent_id,
          threaded: rec.threaded,
          thread_id: rec.thread_id,
          text_hash: rec.text_hash,
          ...(rec.resource_key ? { resource_key: rec.resource_key } : {}),
          updated_at: rec.updated_at,
        };
        if (values.json) {
          console.log(JSON.stringify({ ok: true, found: true, delivery: sanitized }));
        } else {
          console.log(`幂等键：${sanitized.cid}`);
          console.log(`状态：${sanitized.status}`);
          console.log(`会话：${sanitized.chat_id}`);
          if (sanitized.reply_id) console.log(`消息 ID：${sanitized.reply_id}`);
          if (sanitized.parent_id) console.log(`父消息 ID：${sanitized.parent_id}`);
          if (sanitized.thread_id) console.log(`话题 ID：${sanitized.thread_id}`);
          if (sanitized.resource_key) console.log(`媒体资源键：${sanitized.resource_key}`);
          console.log(`摘要：${sanitized.text_hash}`);
          console.log(`更新时间：${new Date(sanitized.updated_at).toLocaleString("zh-CN", { timeZone: cfg.timezone, hour12: false })}`);
        }
        return;
      }

      default:
        process.stdout.write(USAGE);
        process.exitCode = GATEWAY_EXIT_CODES.INVALID_ARGS;
    }
  } finally {
    store?.close();
    await fgLock?.release();
  }
}

function isDirectMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(path.resolve(entry)) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectMain()) {
  main().catch((e) => {
    console.error(`错误：${errMsg(e)}`);
    process.exit(classifyCliExitCode(e));
  });
}
