import fs from "node:fs";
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
import { beginLogin, pollLogin, renderQrSvg, renderQrTerminal, WebLoginStore, type EncryptionKeyInspection } from "./feishu-web/index.ts";
import { initGateway } from "./init.ts";
import { startGatewayServer } from "./server.ts";
import { commitGatewayLogin, FeishuGatewayService } from "./service.ts";
import { GatewayStore } from "./store.ts";

const USAGE = `用法：feishu-gateway <命令> [选项]

  init [--config <gateway.yaml>] [--force-file]     初始化网关配置、0600 本地加密密钥（gw.key）与双令牌（幂等，不修改 shell rc）
  run [-v] [--config <gateway.yaml>] [--force-file] 后台常驻运行网关（单实例锁 + 崩溃自动重启）；加 -v 在当前终端前台输出
  stop [--config <gateway.yaml>]                    优雅停止后台常驻的飞书个人 Web 网关
  login [--config <file>] [--out qr.svg] [--force-switch-account]
                                                    扫码登录并保存 AES-256-GCM 加密凭据（自动读取 gw.key / FEISHU_GW_KEY / LoadCredential）
  status [--config <file>] [--verify] [--json]      查看网关凭据、缓存与连接状态（--verify 在线核验飞书会话）
  logout [--config <file>]                          清除网关本地加密凭据（运行中的网关将在数秒内自动断开）
  tokens [--config <file>] [--rotate-read] [--rotate-reply] [--force-file]
                                                    查看或轮换读写分离双令牌（read_token / reply_token）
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

  const { values } = parseArgs({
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
    console.log(`  ${res.loggedIn ? "2" : "3"}. bin/pa context web-setup      # 自动接入 Avatar 并同步只读令牌`);
    return;
  }

  const cfg = loadGatewayConfig(cfgPath, { required: !!explicitCfg });
  const cliFile = fileURLToPath(import.meta.url);
  const forwardRunArgs: string[] = [];
  if (explicitCfg) forwardRunArgs.push("--config", cfgPath);
  if (values["force-file"]) forwardRunArgs.push("--force-file");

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
      throw new Error(
        `feishu-gateway 已在运行${acquired.holderPid ? `（PID ${acquired.holderPid}${acquired.holderMode ? `，模式：${acquired.holderMode}` : ""}）` : ""}，拒绝重复启动。${formatRunningModeHint(acquired.holderMode, explicitCfg, cfgPath)}`,
      );
    }
    fgLock = acquired.handle;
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
          throw new Error(
            `执行 feishu-gateway login 前必须配置加密密钥${reason}：请先运行 \`feishu-gateway init\` 生成 0600 密钥文件，或设置 FEISHU_GW_KEY / systemd LoadCredential=feishu-gw-key:...，拒绝明文写入会话 Cookie`,
          );
        }
        console.log("正在向飞书申请个人 Web 登录二维码…");
        const challenge = await beginLogin();
        console.log("\n" + renderQrTerminal(challenge.qrCode) + "\n");
        if (values.out) {
          fs.writeFileSync(values.out, renderQrSvg(challenge.qrCode), "utf8");
          console.log(`已将二维码写入：${values.out}`);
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
            console.log("提示：如 Avatar 工作区此前绑定了旧账号，请在 Avatar 侧执行 `pa context web-unbind` 解除绑定后再重新同步。");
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
        loginStore.clear();
        store.deleteKv("state");
        console.log(`已清除网关个人 Web 登录凭据（${loginStore.file}）。若 feishu-gateway run 正在运行，将在数秒内自动断开。`);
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

      default:
        process.stdout.write(USAGE);
        process.exitCode = 2;
    }
  } finally {
    store?.close();
    await fgLock?.release();
  }
}

main().catch((e) => {
  console.error(`错误：${errMsg(e)}`);
  process.exit(1);
});
