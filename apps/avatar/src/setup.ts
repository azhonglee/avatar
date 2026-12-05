import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import YAML, { isMap } from "yaml";
import { createKernelApp, initApp, type App } from "./app.ts";
import { ConfigSchema, REPO_ROOT, ROOT, defaultConfigPath, loadConfig, migrateConfigYamlToV2, type Config, type Harness } from "./config.ts";
import {
  isPaLockHeld,
  readPaLockInfo,
  resolvePaDaemonPaths,
  startPaDaemon,
  stopPaDaemon,
  type PaDaemonMode,
  type PaLockInfo,
  type StartPaDaemonResult,
  type StopPaDaemonResult,
} from "./daemon.ts";
import {
  MIN_LARK_FOR_CARDS,
  cmpVersion,
  listLarkEventChecklist,
  parseLarkAuthStatus,
  runDoctor,
  type DoctorOptions,
  type ParsedLarkAuthStatus,
} from "./doctor.ts";
import type { DoctorCheck, DoctorReport } from "./platform-types.ts";
import {
  ENV_NAME_RE,
  expandHomePath,
  GatewayConfigSchema,
  isLoopbackHostname,
  validateLoopbackGatewayUrl,
} from "../../../packages/feishu/src/gateway-client/index.ts";
import { acpxStepSessionRetirer, inspectCodexSandbox, resolveBin } from "./harness.ts";
import { consoleBaseUrl, isLoopbackHost, resolveConsoleHost, serverToken, signLoginTicket } from "./server/index.ts";
import { applyConfigYamlPatch, validateConfig, writeConfigAtomic } from "./settings.ts";
import {
  SetupBackSignal,
  SetupCancelledError,
  createAutoPromptIO,
  createTerminalPromptIO,
  tuiIntro,
  tuiNote,
  tuiOutro,
  tuiStep,
  tuiWithSpinner,
  type ChoiceOption,
  type PromptIO,
} from "./tui.ts";
import { errMsg, expandHome, registerScrubbedEnvKeys, runProcess, scrubPersonalWebEnv, type ProcResult, type RunOpts } from "./util.ts";

export {
  SetupBackSignal,
  SetupCancelledError,
  createAutoPromptIO,
  createTerminalPromptIO,
  type ChoiceOption,
  type PromptIO,
};

/**
 * 交互式引导启动（`pa setup`）与一键联动启停（`pa up` / `pa down`）。
 *
 * 架构边界：
 *   - 绝不导入 src/gateway/ 公开白名单之外的内部模块；对 feishu-gateway 的 init/login/run/stop/status
 *     全部通过独立子进程执行，既守住独立部署边界，也能兼容 systemd / Docker 跨用户部署。
 *   - 个人 Web 通道在引导中默认保持只读（send_replies: false，绝不搬运 reply_token）。
 *   - 所有配置写入保留 YAML 注释、经 validateConfig 全量校验并原子落盘。
 *   - 交互设计采用三态分流：首次启动（依赖闭环 + Express 推荐方案卡 / 可 Esc 回退自定义）·
 *     已有配置（现状健康面板 + 非线性动作菜单）· 配置损坏/旧版迁移（诊断修复预览卡）。
 */

function assertNotCancelled(io: PromptIO): void {
  if (io.cancelled) throw new SetupCancelledError();
}

function isRemoteSshEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT);
}

/**
 * 仅允许向本机托管的 feishu-gateway 子进程透传网关自身配置/密钥/运行控制变量；
 * 严禁透传 Avatar 客户端侧的 FEISHU_GW_READ_TOKEN / FEISHU_GW_REPLY_TOKEN / CREDENTIALS_DIRECTORY，
 * 避免网关以客户端旧环境变量令牌覆盖 tokens.json 并触发外部令牌来源锁定。
 */
const GATEWAY_ALLOWED_ENV_KEYS = [
  "FEISHU_GW_CONFIG",
  "FEISHU_GW_KEY",
  "PA_FEISHU_WEB_KEY",
  "FEISHU_GW_CRED_FILE",
  "FEISHU_GW_LOG",
  "FEISHU_GW_LOCK",
  "FEISHU_GW_LOG_MAX_BYTES",
  "FEISHU_GW_RESTART_DELAY_MS",
] as const;

/** 允许向导在用户显式二次确认后代为执行的白名单依赖安装命令（严禁拼接任何用户输入）。 */
const WHITELISTED_DEPENDENCY_INSTALLS = {
  lark: {
    id: "lark",
    name: "lark-cli",
    cmd: "npm",
    args: ["i", "-g", "@larksuite/cli"] as readonly string[],
    display: "npm i -g @larksuite/cli",
  },
  acpx: {
    id: "acpx",
    name: "acpx",
    cmd: "npm",
    args: ["i", "-g", "acpx"] as readonly string[],
    display: "npm i -g acpx",
  },
} as const;

export function resolveGatewayConfigPath(
  explicit: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  rootDir = REPO_ROOT,
): string {
  const raw = explicit?.trim() || env.FEISHU_GW_CONFIG?.trim();
  if (raw) return path.resolve(expandHome(raw));
  const searchRoot = rootDir === ROOT && !fs.existsSync(path.join(rootDir, "packages", "feishu-gateway")) ? REPO_ROOT : rootDir;
  // 与 packages/feishu-gateway defaultGatewayConfigPath() 保持同一优先级：pkgCfg（若存在）> repoCfg
  const pkgCfg = path.join(searchRoot, "packages", "feishu-gateway", "gateway.yaml");
  if (fs.existsSync(pkgCfg)) return pkgCfg;
  return path.join(searchRoot, "gateway.yaml");
}

/**
 * 构造调用独立网关子进程 `feishu-gateway` 的环境变量：
 *   - 以 scrubPersonalWebEnv(env) 为基底（遵守子进程剥离红线），仅显式回填网关自身合法所需的环境变量；
 *   - 规范化 FEISHU_GW_CONFIG（展开 ~ 并转为绝对路径），避免因网关子进程 cwd=rootDir 导致相对路径不一致；
 *   - 显式移除 NOTIFY_SOCKET / INVOCATION_ID，防止在继承了 systemd 环境变量的终端/IDE 中误触发前台模式挂死。
 */
export function buildGatewaySubprocessEnv(env: NodeJS.ProcessEnv, gatewayConfig?: string): NodeJS.ProcessEnv {
  const out = scrubPersonalWebEnv(env);
  for (const key of GATEWAY_ALLOWED_ENV_KEYS) {
    const val = env[key];
    if (val !== undefined) out[key] = val;
  }
  const effectiveGwCfg = gatewayConfig?.trim() || env.FEISHU_GW_CONFIG?.trim();
  if (effectiveGwCfg) {
    out.FEISHU_GW_CONFIG = path.resolve(expandHome(effectiveGwCfg));
  }
  delete out.NOTIFY_SOCKET;
  delete out.INVOCATION_ID;
  return out;
}

export interface GatewayCliStatusJson {
  config_file: string;
  data_dir: string;
  listen: string;
  key_has_key: boolean;
  key_source: string;
  key_error: string;
  allow_reply: boolean;
  deny_chats_count: number;
  logged_in: boolean;
  credential_status: string;
  state: string;
  owner_id: string;
  owner_name: string;
  cached_events: number;
  min_seq: number;
  latest_seq: number;
  last_message_at: number | null;
  last_error: string;
  verified: boolean;
  daemon_running?: boolean;
  daemon_mode?: PaDaemonMode | "";
  daemon_pid?: number | null;
}

export interface LocalGatewayMatch {
  /** Avatar 配置是否启用了个人 Web 实时通道（delivery.enabled && delivery.gateway.enabled） */
  enabled: boolean;
  /** 目标网关端点是否与本机 gateway.yaml 匹配，适合由本机 CLI 联动启停 */
  isLocalManaged: boolean;
  gatewayConfigPath: string;
  gatewayConfigExists: boolean;
  endpointLabel: string;
  reason: string;
}

function normalizeLoopbackUrl(raw: string): string {
  try {
    const u = new URL(raw.trim());
    const port = u.port || (u.protocol === "https:" ? "443" : "80");
    const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return `${u.protocol}//${host}:${port}`;
  } catch {
    return raw.trim();
  }
}

/** 规范化可能尚不存在的文件路径：沿祖先找最近已存在目录做 realpathSync，解决 /home -> /data00/home 等符号链接差异。 */
function canonicalizePath(p: string): string {
  const resolved = path.resolve(expandHomePath(p));
  const tail: string[] = [];
  let cur = resolved;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * 纯只读判断 Avatar 配置的个人 Web 网关端点是否与本地 `gateway.yaml` 匹配。
 * 绝不自动创建网关目录或文件；显式指定却不存在的配置、语法/互斥冲突配置、或跨 OS 用户（如 /run/feishu-gateway/gateway.sock）均 fail-closed 返回 isLocalManaged=false。
 */
export function inspectLocalGatewayMatch(
  cfg: Config,
  opts: { gatewayConfig?: string; env?: NodeJS.ProcessEnv; rootDir?: string } = {},
): LocalGatewayMatch {
  const env = opts.env ?? process.env;
  const rootDir = opts.rootDir ?? ROOT;
  const explicit = opts.gatewayConfig?.trim() || env.FEISHU_GW_CONFIG?.trim();
  const gwCfgPath = resolveGatewayConfigPath(opts.gatewayConfig, env, rootDir);
  const pw = cfg.delivery.gateway;
  const cfgSock = pw.gateway_socket.trim();
  const cfgUrl = pw.gateway_url.trim();
  const endpointLabel = cfgSock ? `unix://${path.resolve(expandHome(cfgSock))}` : cfgUrl || "（未配置）";

  if (!cfg.delivery.enabled || !pw.enabled) {
    return {
      enabled: false,
      isLocalManaged: false,
      gatewayConfigPath: gwCfgPath,
      gatewayConfigExists: fs.existsSync(gwCfgPath),
      endpointLabel,
      reason: "个人 Web 通道未启用",
    };
  }

  let gwExists = false;
  let raw: unknown = {};
  try {
    raw = YAML.parse(fs.readFileSync(gwCfgPath, "utf8")) ?? {};
    gwExists = true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && !explicit) {
      raw = {};
    } else if (code === "ENOENT") {
      return {
        enabled: true,
        isLocalManaged: false,
        gatewayConfigPath: gwCfgPath,
        gatewayConfigExists: false,
        endpointLabel,
        reason: `指定的本地网关配置文件不存在：${gwCfgPath}`,
      };
    } else {
      return {
        enabled: true,
        isLocalManaged: false,
        gatewayConfigPath: gwCfgPath,
        gatewayConfigExists: false,
        endpointLabel,
        reason: `无法读取本地网关配置 ${gwCfgPath}：${errMsg(e)}`,
      };
    }
  }

  const parsed = GatewayConfigSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      enabled: true,
      isLocalManaged: false,
      gatewayConfigPath: gwCfgPath,
      gatewayConfigExists: gwExists,
      endpointLabel,
      reason: `本地网关配置 ${gwCfgPath} 格式无效`,
    };
  }

  const gwListen = parsed.data.listen;
  const gwSockRaw = gwListen.socket.trim();
  const gwHost = gwListen.host.trim().replace(/^\[|\]$/g, "");
  const gwPort = gwListen.port;
  const gwHasTcp = gwHost.length > 0 || gwPort > 0;

  // 与 src/gateway/config.ts 保持一致的 fail-closed 监听校验
  if (gwSockRaw && gwHasTcp) {
    return {
      enabled: true,
      isLocalManaged: false,
      gatewayConfigPath: gwCfgPath,
      gatewayConfigExists: gwExists,
      endpointLabel,
      reason: `本地网关配置 ${gwCfgPath} 同时配置了 listen.socket 与 listen.host/port（互斥）`,
    };
  }
  if (!gwSockRaw && !gwHasTcp) {
    return {
      enabled: true,
      isLocalManaged: false,
      gatewayConfigPath: gwCfgPath,
      gatewayConfigExists: gwExists,
      endpointLabel,
      reason: `本地网关配置 ${gwCfgPath} 缺少 listen.socket 或 listen.host/port`,
    };
  }
  if (gwHasTcp && (!gwHost || !isLoopbackHostname(gwHost) || gwPort < 1)) {
    return {
      enabled: true,
      isLocalManaged: false,
      gatewayConfigPath: gwCfgPath,
      gatewayConfigExists: gwExists,
      endpointLabel,
      reason: `本地网关配置 ${gwCfgPath} 的 TCP 监听地址不合法`,
    };
  }

  let endpointMatches = false;
  if (cfgSock && gwSockRaw) {
    endpointMatches = canonicalizePath(cfgSock) === canonicalizePath(gwSockRaw);
  } else if (cfgUrl && gwHasTcp) {
    const gwUrl = gwHost.includes(":") ? `http://[${gwHost}]:${gwPort}` : `http://${gwHost}:${gwPort}`;
    endpointMatches = normalizeLoopbackUrl(cfgUrl) === normalizeLoopbackUrl(gwUrl);
  }

  return {
    enabled: true,
    isLocalManaged: endpointMatches,
    gatewayConfigPath: gwCfgPath,
    gatewayConfigExists: gwExists,
    endpointLabel,
    reason: endpointMatches ? "匹配本机网关配置" : "指向外部或独立部署网关（如 systemd / Docker）",
  };
}

export interface DetectedHarnessOption {
  name: string;
  label: string;
  hint: string;
  detected: boolean;
  harness: Harness;
  /** 是否依赖 acpx */
  requiresAcpx: boolean;
  /** 是否支持带写权限的派单执行 */
  supportsDispatch: boolean;
}

export interface EnvironmentProbe {
  nodeVersion: string;
  nodeOk: boolean;
  larkInstalled: boolean;
  larkVersion: string;
  larkSupportsCards: boolean;
  gitInstalled: boolean;
  webDistBuilt: boolean;
  acpxInstalled: boolean;
  acpxVersion: string;
  acpxCustomAgents: Set<string>;
  detectedBins: Record<string, boolean>;
}

function defaultIsBinExecutable(bin: string): boolean {
  try {
    const full = resolveBin(bin);
    fs.accessSync(full, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface HandshakeSendResult {
  ok: boolean;
  nonce?: string;
  cardsEnabled: boolean;
  message: string;
}

export interface PersonalWebSetupArgs {
  gatewayConfig?: string;
  socket?: string;
  url?: string;
  readTokenFile?: string;
  noReply?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface PersonalWebSetupSummary {
  configChanged: boolean;
  endpointLabel: string;
  envFile: string;
  warnings: string[];
}

export interface PersonalWebGatewayInspection {
  personalWeb: Pick<DoctorCheck, "status" | "detail" | "fix">;
  boundary: Pick<DoctorCheck, "status" | "detail" | "fix">;
}

export interface SetupDeps {
  runProc: (cmd: string, args: string[], opts?: RunOpts) => Promise<ProcResult>;
  isBinExecutable: (bin: string) => boolean;
  resolveBin: (bin: string) => string;
  createApp: (cfg: Config) => App;
  initApp: (app: App) => Promise<unknown>;
  runDoctor: (app: App, opts?: DoctorOptions) => Promise<DoctorReport>;
  runPersonalWebSetup: (app: App, opts?: PersonalWebSetupArgs) => Promise<PersonalWebSetupSummary>;
  inspectPersonalWebGateway: (app: App, opts?: { env?: NodeJS.ProcessEnv; timeoutMs?: number }) => Promise<PersonalWebGatewayInspection>;
  startPaDaemon: (opts: { dataDir: string; cliFile: string; env?: NodeJS.ProcessEnv }) => Promise<StartPaDaemonResult>;
  stopPaDaemon: (opts: {
    dataDir: string;
    cliFile?: string;
    env?: NodeJS.ProcessEnv;
    /** 强制停机后退役运行中步骤登记的外部 agent 会话（见 daemon.ts stopPaDaemon） */
    retireSessions?: (sessions: string[]) => Promise<void>;
  }) => Promise<StopPaDaemonResult>;
  isPaLockHeld: (lockFile: string, env?: NodeJS.ProcessEnv) => boolean;
  readPaLockInfo: (lockFile: string) => PaLockInfo;
  sendHandshakeCard: (cfg: Config) => Promise<HandshakeSendResult>;
  triggerContextRefresh: (cfg: Config) => Promise<{ ok: boolean; message: string }>;
  waitForHandshakeVerified: (cfg: Config, nonce: string, signal: AbortSignal) => Promise<boolean>;
  handshakeTimeoutMs: number;
  env: NodeJS.ProcessEnv;
  home: string;
  rootDir: string;
  cliFile: string;
  gatewayCliFile: string;
  nodeExecPath: string;
  nodeVersion: string;
  now: () => number;
}

function localApiBaseUrl(cfg: Config): string {
  const rawHost = cfg.server.host.trim().replace(/^\[|\]$/g, "");
  const host = !rawHost || rawHost === "0.0.0.0" ? "127.0.0.1" : rawHost === "::" ? "::1" : rawHost;
  return `http://${host.includes(":") ? `[${host}]` : host}:${cfg.server.port}`;
}

async function execDaemonOrLocalCommand(
  cfg: Config,
  createAppFn: (cfg: Config) => App,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ ok: boolean; message: string; target?: string }> {
  // 优先走本机运行中的控制台统一命令 API（POST /api/commands/:name），让后台进程立刻 kick 并推送 SSE
  if (cfg.server.enabled) {
    let token = "";
    const appForToken = createAppFn(cfg);
    try {
      token = serverToken(appForToken);
    } finally {
      appForToken.close();
    }
    try {
      const res = await fetch(`${localApiBaseUrl(cfg)}/api/commands/${encodeURIComponent(name)}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ args }),
        signal: AbortSignal.timeout(5_000),
      });
      if (res.ok) {
        return (await res.json()) as { ok: boolean; message: string; target?: string };
      }
      const errBody = (await res.json().catch(() => undefined)) as { error?: { message?: string } } | undefined;
      if (res.status >= 400 && res.status < 500) {
        return { ok: false, message: errBody?.error?.message ?? `请求失败（HTTP ${res.status}）` };
      }
    } catch {
      // 守护进程控制台尚未就绪或未开放回环时，回退到本地账本命令入队（守护进程 tick 会立即领取）
    }
  }

  const app = createAppFn(cfg);
  try {
    const r = await app.commands.exec(name, args, { source: "cli", actor: "owner" });
    return { ok: r.ok, message: r.message, target: r.target };
  } catch (e) {
    return { ok: false, message: errMsg(e) };
  } finally {
    app.close();
  }
}

async function defaultSendHandshakeCard(cfg: Config, createAppFn: (cfg: Config) => App = createKernelApp): Promise<HandshakeSendResult> {
  const r = await execDaemonOrLocalCommand(cfg, createAppFn, "setup.send_test_card", {});
  return {
    ok: r.ok,
    nonce: r.target,
    cardsEnabled: cfg.cards.enabled,
    message: r.message,
  };
}

async function defaultTriggerContextRefresh(cfg: Config, createAppFn: (cfg: Config) => App = createKernelApp): Promise<{ ok: boolean; message: string }> {
  const r = await execDaemonOrLocalCommand(cfg, createAppFn, "context.refresh", {});
  return { ok: r.ok, message: r.message };
}

function readKvReadOnly(dataDir: string, key: string): string | undefined {
  const avatarPath = path.join(dataDir, "avatar.db");
  const legacyPath = path.join(dataDir, "state.db");
  const dbPath = fs.existsSync(avatarPath) ? avatarPath : fs.existsSync(legacyPath) ? legacyPath : undefined;
  if (!dbPath) return undefined;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 1000;");
    const row = db.prepare("SELECT v FROM kv WHERE k = ?").get(key) as { v: string } | undefined;
    return row?.v;
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

async function defaultWaitForHandshakeVerified(cfg: Config, nonce: string, signal: AbortSignal): Promise<boolean> {
  while (!signal.aborted) {
    if (readKvReadOnly(cfg.dataDir, "setup.handshake.verified_nonce") === nonce) return true;
    await new Promise<void>((resolve) => {
      const onAbort = () => {
        clearTimeout(t);
        resolve();
      };
      const t = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, 600);
      t.unref();
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
  return readKvReadOnly(cfg.dataDir, "setup.handshake.verified_nonce") === nonce;
}

export function createDefaultSetupDeps(overrides: Partial<SetupDeps> = {}): SetupDeps {
  const rootDir = overrides.rootDir ?? ROOT;
  const appFactory = overrides.createApp ?? createKernelApp;
  return {
    runProc: runProcess,
    isBinExecutable: defaultIsBinExecutable,
    resolveBin,
    createApp: appFactory,
    initApp,
    runDoctor,
    runPersonalWebSetup: async (app, opts) => {
      if (!app.ext.personalWebSetup) throw new Error("个人 Web 网关接入扩展未注册，请通过完整应用入口运行 pa setup");
      return await app.ext.personalWebSetup.run(opts);
    },
    inspectPersonalWebGateway: async (app, opts) => {
      if (!app.ext.personalWebSetup) {
        const skip: DoctorCheck = { id: "personal_web", title: "个人 Web 独立网关", status: "skip", detail: "任务交付模块未注册", fix: "" };
        return { personalWeb: skip, boundary: { ...skip, id: "personal_web_boundary", title: "个人 Web 令牌隔离边界" } };
      }
      return await app.ext.personalWebSetup.inspect(opts);
    },
    startPaDaemon,
    stopPaDaemon,
    isPaLockHeld,
    readPaLockInfo,
    sendHandshakeCard: (cfg) => defaultSendHandshakeCard(cfg, appFactory),
    triggerContextRefresh: (cfg) => defaultTriggerContextRefresh(cfg, appFactory),
    waitForHandshakeVerified: defaultWaitForHandshakeVerified,
    handshakeTimeoutMs: 30_000,
    env: process.env,
    home: os.homedir(),
    rootDir,
    cliFile: path.join(rootDir, "src", "cli.ts"),
    gatewayCliFile: overrides.rootDir
      ? path.join(rootDir, "packages", "feishu-gateway", "src", "cli.ts")
      : path.join(REPO_ROOT, "packages", "feishu-gateway", "src", "cli.ts"),
    nodeExecPath: process.execPath,
    nodeVersion: process.versions.node,
    now: () => Date.now(),
    ...overrides,
  };
}

const SETUP_LOGIN_TICKET_TTL_MS = 15 * 60_000;

/**
 * 格式化控制台登录链接：
 *   - authMode="token"（默认，供显式 `bin/pa console`）：输出带长期主令牌的链接；
 *   - authMode="ticket"（供交互式 `bin/pa setup`）：输出短期无状态签名票据（默认 15 分钟有效，不暴露主令牌）。
 */
export function formatConsoleLinkLines(
  app: App,
  opts: { rotate?: boolean; authMode?: "token" | "ticket"; ticketTtlMs?: number; now?: number } = {},
): string[] {
  const { cfg } = app;
  const authMode = opts.authMode ?? "token";
  const token = serverToken(app, authMode === "token" && Boolean(opts.rotate));
  const displayHost = resolveConsoleHost(cfg.server.host);
  const base = consoleBaseUrl(displayHost, cfg.server.port);
  const ttlMin = Math.max(1, Math.round((opts.ticketTtlMs ?? SETUP_LOGIN_TICKET_TTL_MS) / 60_000));
  const loginUrl =
    authMode === "ticket"
      ? `${base}/login?ticket=${signLoginTicket(token, opts.ticketTtlMs ?? SETUP_LOGIN_TICKET_TTL_MS, opts.now)}`
      : `${base}/login?token=${token}`;
  const titlePrefix = authMode === "ticket" ? `控制台短期登录链接（${ttlMin} 分钟有效，不暴露主令牌` : "控制台登录链接（";
  const sep = authMode === "ticket" ? "；" : "";
  const lines: string[] = [];
  if (isLoopbackHost(cfg.server.host)) {
    lines.push(`${titlePrefix}${sep}仅本机监听；远程开发机请先转发端口 ${cfg.server.port}）：\n${loginUrl}`);
    lines.push(`\n端口转发示例：ssh -L ${cfg.server.port}:127.0.0.1:${cfg.server.port} <开发机>   （VS Code Remote 会自动转发）`);
  } else if (isLoopbackHost(displayHost)) {
    lines.push(`${titlePrefix}${sep}未检测到局域网 IP，已回退到本机地址）：\n${loginUrl}`);
  } else {
    lines.push(`${titlePrefix}${sep}同局域网浏览器可直接打开）：\n${loginUrl}`);
  }
  if (authMode === "ticket") {
    lines.push("提示：后续随时运行 `bin/pa console` 获取登录链接。");
  }
  if (!cfg.server.enabled) {
    lines.push("⚠️  config.yaml 里 server.enabled 为 false，常驻进程不会启动控制台");
  }
  return lines;
}

/** 格式化无凭据的控制台地址提示（供可重定向到日志的 `pa up` 与 `pa setup --yes` 使用，不泄露任何令牌）。 */
export function formatConsoleHintLines(cfg: Config): string[] {
  const displayHost = resolveConsoleHost(cfg.server.host);
  const base = consoleBaseUrl(displayHost, cfg.server.port);
  const lines: string[] = [];
  if (isLoopbackHost(cfg.server.host)) {
    lines.push(`Web 控制台地址：${base}（仅本机监听；运行 \`bin/pa console\` 获取登录链接）`);
    lines.push(`端口转发示例：ssh -L ${cfg.server.port}:127.0.0.1:${cfg.server.port} <开发机>   （VS Code Remote 会自动转发）`);
  } else {
    lines.push(`Web 控制台地址：${base}（运行 \`bin/pa console\` 获取登录链接）`);
  }
  return lines;
}

function formatGatewayRunningModeHint(mode: PaDaemonMode | "" | undefined): string {
  if (mode === "systemd") return "请使用 `sudo systemctl stop feishu-gateway`（或 `systemctl --user stop feishu-gateway`）停止";
  if (mode === "container") return "当前为容器主进程，请通过容器命令停止";
  if (mode === "foreground") return "当前在前台终端运行，请在对应终端按 Ctrl+C 停止";
  return "停止命令：bin/feishu-gateway stop";
}

function formatPaRestartHint(mode: PaDaemonMode | undefined): string {
  if (mode === "systemd") return "systemctl --user restart personal-agent";
  if (mode === "container") return "请通过容器命令重启";
  if (mode === "foreground") return "请在对应前台终端按 Ctrl+C 后重新启动";
  return "bin/pa down && bin/pa up（或 bin/pa stop && bin/pa run）";
}

/** 统一格式化不同托管模式下的停止/重启指引（供 `cli.ts` 与 `setup.ts` 共用）。 */
export function formatPaRunningModeHint(mode: PaDaemonMode | undefined): string {
  if (mode === "systemd") return "停止/重启请使用：systemctl --user stop|restart personal-agent";
  if (mode === "container") return "当前为容器主进程，请通过容器命令停止或重启";
  if (mode === "foreground") return "当前正在前台终端运行，请在对应终端按 Ctrl+C 停止";
  return "停止命令：bin/pa stop";
}

function readAcpxCustomAgents(home: string): Set<string> {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(home, ".acpx", "config.json"), "utf8")) as {
      agents?: Record<string, unknown>;
    };
    return new Set(Object.keys(raw?.agents ?? {}));
  } catch {
    return new Set();
  }
}

async function probeBinVersion(deps: SetupDeps, bin: string): Promise<{ ok: boolean; version: string }> {
  if (!deps.isBinExecutable(bin)) return { ok: false, version: "" };
  try {
    const r = await deps.runProc(deps.resolveBin(bin), ["--version"], { timeoutMs: 8_000 });
    if (r.timedOut || r.code !== 0) return { ok: false, version: "" };
    const line = (r.stdout.trim() || r.stderr.trim()).split("\n")[0] ?? "";
    return { ok: true, version: line };
  } catch {
    return { ok: false, version: "" };
  }
}

export async function probeEnvironment(deps: SetupDeps, bins = { lark: "lark-cli", acpx: "acpx" }): Promise<EnvironmentProbe> {
  const [major, minor] = deps.nodeVersion.split(".").map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 13);

  const [lark, acpx] = await Promise.all([probeBinVersion(deps, bins.lark), probeBinVersion(deps, bins.acpx)]);
  const m = lark.version.match(/(\d+)\.(\d+)\.(\d+)/);
  const larkSupportsCards = !m || cmpVersion(m.slice(1).map(Number), MIN_LARK_FOR_CARDS) >= 0;

  const gitInstalled = deps.isBinExecutable("git");
  const webDistBuilt = fs.existsSync(path.join(deps.rootDir, "web", "dist", "index.html"));
  const acpxCustomAgents = readAcpxCustomAgents(deps.home);
  const detectedBins: Record<string, boolean> = {};
  for (const name of ["claude", "codex", "gemini", "doubao", "dsh", "trae"]) {
    detectedBins[name] = deps.isBinExecutable(name);
  }

  return {
    nodeVersion: deps.nodeVersion,
    nodeOk,
    larkInstalled: lark.ok,
    larkVersion: lark.version,
    larkSupportsCards,
    gitInstalled,
    webDistBuilt,
    acpxInstalled: acpx.ok,
    acpxVersion: acpx.version,
    acpxCustomAgents,
    detectedBins,
  };
}

/** 结合本机探测结果与现有 config.yaml，生成精简、可直接落盘的 Harness 候选列表。 */
export function buildHarnessCandidates(
  probe: EnvironmentProbe,
  existingHarnesses: Record<string, Harness> = {},
  opts: { mode?: "full" | "context_only" | "deterministic" | "dispatch_only"; isBinExecutable?: (bin: string) => boolean } = {},
): DetectedHarnessOption[] {
  const options: DetectedHarnessOption[] = [];
  const seen = new Set<string>();
  const checkBin = (bin: string): boolean => {
    if (opts.isBinExecutable) return opts.isBinExecutable(bin);
    return Boolean(probe.detectedBins[bin]);
  };

  const pushOpt = (opt: DetectedHarnessOption) => {
    if (seen.has(opt.name)) return;
    seen.add(opt.name);
    options.push(opt);
  };

  const acpxPresets: Array<{ name: string; agent: string; bin: string; title: string }> = [
    { name: "claude", agent: "claude", bin: "claude", title: "Claude Code（经 acpx）" },
    { name: "codex", agent: "codex", bin: "codex", title: "Codex（经 acpx）" },
    { name: "gemini", agent: "gemini", bin: "gemini", title: "Gemini CLI（经 acpx）" },
    { name: "trae", agent: "trae", bin: "trae", title: "TRAE CLI（经 acpx）" },
    { name: "dsh", agent: "deepseek-harness", bin: "dsh", title: "DeepSeek Harness（经 acpx）" },
  ];
  const acpxPresetByName = new Map(acpxPresets.map((p) => [p.name, p]));

  const evaluateExistingHarness = (name: string, h: Harness): DetectedHarnessOption => {
    const requiresAcpx = h.type === "acpx";
    const codexSandbox = h.type === "codex-exec" ? inspectCodexSandbox(h) : undefined;
    const supportsDispatch = !codexSandbox || codexSandbox.mode !== "read-only";
    let detected = false;
    let hint = "";
    if (requiresAcpx) {
      const preset = acpxPresetByName.get(name);
      if (h.agentCommand) {
        const cmdBin = h.agentCommand.trim().split(/\s+/)[0] ?? "";
        detected = probe.acpxInstalled && Boolean(cmdBin && checkBin(cmdBin));
      } else if (h.agent) {
        const binHit = Boolean(
          (preset && checkBin(preset.bin)) || checkBin(h.agent) || probe.acpxCustomAgents.has(h.agent),
        );
        detected = probe.acpxInstalled && binHit;
      }
      hint = detected ? "已有配置，已就绪" : probe.acpxInstalled ? "已有配置（经 acpx 调用）" : "已有配置，需先安装 acpx";
    } else {
      const bin = h.cmd || (h.type === "doubao-cli" ? "doubao" : "codex");
      detected = checkBin(bin);
      hint = !supportsDispatch
        ? detected
          ? codexSandbox?.explicitInArgs
            ? "已有配置，只读沙箱（由 extraArgs 指定，不能执行写派单；如需派单请移除只读参数并设 sandbox: danger-full-access）"
            : "已有配置，只读沙箱（适合工作上下文，不能执行写派单；如需派单请设 sandbox: danger-full-access）"
          : `已有配置，未检测到 ${bin}（只读，不能执行写派单）`
        : detected
          ? "已有配置，免 acpx 直连"
          : `已有配置，未检测到 ${bin}`;
    }
    const tag = detected ? " [已检测到]" : "";
    const roSuffix = opts.mode === "dispatch_only" && !supportsDispatch ? "（只读，不能执行写派单）" : "";
    const typeLabel = h.type === "acpx" ? `acpx${h.agent ? ` ${h.agent}` : ""}` : h.type;
    return {
      name,
      label: `${name}（已有配置，${typeLabel}）${tag}${roSuffix}`,
      hint,
      detected,
      harness: h,
      requiresAcpx,
      supportsDispatch,
    };
  };

  // 1) 优先按真实类型收录 config.yaml 里已有的所有 harness（避免把自定义的 doubao-Ark 等误判为直连 CLI）
  for (const [name, h] of Object.entries(existingHarnesses)) {
    const preset = acpxPresetByName.get(name);
    const isPlainTemplatePreset =
      preset &&
      h.type === "acpx" &&
      h.agent === preset.agent &&
      !h.agentCommand &&
      !h.model &&
      Object.keys(h.env).length === 0 &&
      h.extraArgs.length === 0;
    if (isPlainTemplatePreset) continue;
    pushOpt(evaluateExistingHarness(name, h));
  }

  const directPresets: DetectedHarnessOption[] = [
    {
      name: "doubao",
      label: `doubao — 豆包 CLI 直连${checkBin("doubao") ? " [已检测到]" : ""}`,
      hint: "免 acpx，支持工作上下文与派单",
      detected: checkBin("doubao"),
      harness: {
        type: "doubao-cli",
        cmd: "doubao",
        env: {},
        extraArgs: ["--effort", "medium"],
      },
      requiresAcpx: false,
      supportsDispatch: true,
    },
    {
      name: "codex-cli",
      label: `codex-cli — Codex CLI 直连${checkBin("codex") ? " [已检测到]" : ""}`,
      hint: "免 acpx，显式启用 danger-full-access，支持工作上下文、bytedcli 与派单",
      detected: checkBin("codex"),
      harness: {
        type: "codex-exec",
        cmd: "codex",
        sandbox: "danger-full-access",
        env: {},
        extraArgs: ["-c", "model_reasoning_effort=medium"],
      },
      requiresAcpx: false,
      supportsDispatch: true,
    },
  ];

  // 无 acpx 时把免 acpx 的直连选项放前面，降低上手门槛
  if (!probe.acpxInstalled) {
    for (const d of directPresets) pushOpt(d);
  }

  for (const p of acpxPresets) {
    const binHit = Boolean(checkBin(p.bin) || probe.acpxCustomAgents.has(p.agent));
    const ready = probe.acpxInstalled && binHit;
    const tag = ready ? " [已检测到]" : probe.acpxInstalled ? " [acpx 可用]" : " [需安装 acpx]";
    pushOpt({
      name: p.name,
      label: `${p.name} — ${p.title}${tag}`,
      hint: ready ? "支持工作上下文与派单" : probe.acpxInstalled ? "通过 acpx 调用" : "请先 npm i -g acpx",
      detected: ready,
      harness: existingHarnesses[p.name] ?? {
        type: "acpx",
        agent: p.agent,
        cmd: "",
        env: {},
        extraArgs: [],
      },
      requiresAcpx: true,
      supportsDispatch: true,
    });
  }

  if (probe.acpxInstalled) {
    for (const d of directPresets) pushOpt(d);
  }

  // 派单模式下把只读项（supportsDispatch=false）降权到支持派单的项之后；同级再按已检测到优先（稳定排序）
  return options.sort((a, b) => {
    if (opts.mode === "dispatch_only" && a.supportsDispatch !== b.supportsDispatch) {
      return Number(b.supportsDispatch) - Number(a.supportsDispatch);
    }
    return Number(b.detected) - Number(a.detected);
  });
}

const FALLBACK_CONFIG_TEMPLATE = `# personal-agent 配置（v2，由 pa setup 生成，请勿提交到版本库）。
config_version: 2

owner:
  open_id: ""
  timezone: Asia/Shanghai

data_dir: ~/.personal-agent
lark_web: https://feishu.cn

harnesses:
  claude:
    agent: claude

roles:
  brain: claude
  reviewer: ""

server:
  enabled: true
  host: 0.0.0.0
  port: 7878

context:
  enabled: true
  understand: true
  harness: ""

delivery:
  enabled: true
  gateway:
    enabled: false
    gateway_socket: ""
    gateway_url: ""
    read_token_env: FEISHU_GW_READ_TOKEN
    reply_token_env: FEISHU_GW_REPLY_TOKEN
    send_replies: false
    agent_trigger: false
    deny_chats: []
  dispatch:
    default_harness: claude
    repos: {}
`;

function readConfigTemplate(rootDir: string): string {
  try {
    return fs.readFileSync(path.join(rootDir, "config.example.yaml"), "utf8");
  } catch {
    return FALLBACK_CONFIG_TEMPLATE;
  }
}

function serializeHarnessForYaml(h: Harness): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (h.type !== "acpx") out.type = h.type;
  if (h.cmd) out.cmd = h.cmd;
  if (h.sandbox) out.sandbox = h.sandbox;
  if (h.agent) out.agent = h.agent;
  if (h.agentCommand) out.agentCommand = h.agentCommand;
  if (h.model) out.model = h.model;
  if (Object.keys(h.env).length) out.env = h.env;
  if (h.extraArgs.length) out.extraArgs = h.extraArgs;
  return out;
}

const HarnessItemSchema = ConfigSchema.shape.harnesses.valueType;

function isValidHarnessEntry(raw: unknown): boolean {
  const parsed = HarnessItemSchema.safeParse(raw);
  if (!parsed.success) return false;
  const h = parsed.data;
  if (h.type === "acpx" && !h.agent === !h.agentCommand) return false;
  return true;
}

export interface CoreConfigSelection {
  mode: "full" | "context_only" | "deterministic" | "dispatch_only";
  brain: DetectedHarnessOption;
  reviewer?: DetectedHarnessOption;
  larkWeb: string;
  serverEnabled: boolean;
  serverHost?: string;
  serverPort: number;
  pruneUnusedAcpxPlaceholders: boolean;
}

const TEMPLATE_ACPX_PLACEHOLDERS = new Set(["claude", "codex", "gemini", "dsh"]);
const DEFAULT_CONTEXT_SCHEDULE = ConfigSchema.shape.context.unwrap().shape.schedule.parse(undefined);

interface ConfigHint {
  bins: { lark: string; acpx: string };
  lark_web?: string;
  harnesses?: Record<string, Harness>;
  roles?: { brain?: string; reviewer?: string };
  server?: { enabled: boolean; host: string; port: number };
  context?: { enabled?: boolean; understand?: boolean };
  delivery?: { enabled?: boolean };
}

function asPlainObject(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/** 从可能部分受损的配置对象中按字段容错提取向导默认提示，避免修复某个字段时丢失原有域名/端口/自定义执行者。 */
function extractConfigHint(rawObj: Record<string, unknown>): ConfigHint {
  const binsParsed = ConfigSchema.shape.bins.safeParse(rawObj.bins);
  const bins = binsParsed.success ? { lark: binsParsed.data.lark, acpx: binsParsed.data.acpx } : { lark: "lark-cli", acpx: "acpx" };
  const larkWeb =
    typeof rawObj.lark_web === "string" && validateHttpUrl(rawObj.lark_web.trim()) === undefined ? rawObj.lark_web.trim() : undefined;

  const rawHarnesses = asPlainObject(rawObj.harnesses);
  let harnesses: Record<string, Harness> | undefined;
  if (rawHarnesses) {
    const valid: Record<string, Harness> = {};
    for (const [name, entry] of Object.entries(rawHarnesses)) {
      const p = HarnessItemSchema.safeParse(entry);
      if (p.success && (p.data.type !== "acpx" || Boolean(p.data.agent) !== Boolean(p.data.agentCommand))) {
        valid[name] = p.data;
      }
    }
    if (Object.keys(valid).length) harnesses = valid;
  }

  const rawRoles = asPlainObject(rawObj.roles);
  const roles = rawRoles
    ? {
        brain: typeof rawRoles.brain === "string" ? rawRoles.brain : undefined,
        reviewer: typeof rawRoles.reviewer === "string" ? rawRoles.reviewer : undefined,
      }
    : undefined;

  const serverParsed = ConfigSchema.shape.server.safeParse(rawObj.server);
  const server = serverParsed.success ? serverParsed.data : undefined;

  const rawCtx = asPlainObject(rawObj.context);
  const context = rawCtx
    ? {
        enabled: typeof rawCtx.enabled === "boolean" ? rawCtx.enabled : undefined,
        understand: typeof rawCtx.understand === "boolean" ? rawCtx.understand : undefined,
      }
    : undefined;

  // 若受损配置中声明了自定义个人 Web 令牌环境变量名，提前注册剥离清单，与正常路径 loadConfig 保持一致
  const rawDelivery = asPlainObject(rawObj.delivery);
  const delivery = rawDelivery
    ? { enabled: typeof rawDelivery.enabled === "boolean" ? rawDelivery.enabled : undefined }
    : undefined;
  const rawGw = asPlainObject(rawDelivery?.gateway) ?? asPlainObject(rawCtx?.personal_web);
  const customEnvKeys = [rawGw?.read_token_env, rawGw?.reply_token_env].filter(
    (k): k is string => typeof k === "string" && ENV_NAME_RE.test(k.trim()),
  );
  if (customEnvKeys.length) registerScrubbedEnvKeys(customEnvKeys);

  return { bins, lark_web: larkWeb, harnesses, roles, server, context, delivery };
}

/**
 * 探测校验失败的已有 config.yaml：
 *   - 空文件与纯注释文件视为可引导初始化/修复，不误报顶层非对象；
 *   - YAML 语法错误或顶层非映射对象标记 unrepairable，供配置阶段在提问前 fail-fast；
 *   - 检测到旧版字符串 context.schedule 时，移除该键后继续校验以暴露其余 schema / crossCheck 错误；
 *   - 独立于 legacySchedule 按字段容错提取 hintConfig，保证各类受损组合均不丢失合法用户配置。
 */
function inspectBrokenConfig(
  cfgFile: string,
  rawText: string,
): {
  reason?: string;
  unrepairable?: boolean;
  legacySchedule?: string;
  hintConfig?: ConfigHint;
} {
  if (rawText.trim() === "") {
    return { reason: "配置文件为空，将按默认模板初始化" };
  }
  try {
    const doc = YAML.parseDocument(rawText);
    if (doc.errors.length) {
      return {
        unrepairable: true,
        reason: `配置文件 ${cfgFile} 语法错误：${doc.errors.map((e) => e.message).join("；")}`,
      };
    }
    if (doc.contents && !isMap(doc.contents)) {
      return {
        unrepairable: true,
        reason: `配置文件 ${cfgFile} 顶层必须是 YAML 键值映射（对象），请先修正或移走该文件后重试`,
      };
    }
    const rawJs = doc.contents ? doc.toJS() : {};
    const rawObj = asPlainObject(rawJs) ?? {};
    const hintConfig = extractConfigHint(rawObj);

    const issues: Array<{ path: string; message: string }> = [];
    const seen = new Set<string>();
    const pushIssues = (list: Array<{ path: string; message: string }>) => {
      for (const it of list) {
        const key = `${it.path}\0${it.message}`;
        if (!seen.has(key)) {
          seen.add(key);
          issues.push(it);
        }
      }
    };

    const v1 = validateConfig(rawObj);
    if (!v1.ok) pushIssues(v1.errors);

    const rawCtx = asPlainObject(rawObj.context);
    const legacySchedule = typeof rawCtx?.schedule === "string" ? rawCtx.schedule : undefined;
    if (legacySchedule !== undefined) {
      const withoutLegacy = structuredClone(rawObj);
      const clonedCtx = asPlainObject(withoutLegacy.context);
      if (clonedCtx) delete clonedCtx.schedule;
      const v2 = validateConfig(withoutLegacy);
      if (!v2.ok) pushIssues(v2.errors);
    }

    const reason = issues.length ? issues.map((e) => `${e.path || "配置"}：${e.message}`).join("；") : undefined;
    return { reason, legacySchedule, hintConfig };
  } catch (e) {
    return { reason: errMsg(e) };
  }
}

/** 结合探测结果与已有配置提示，自动推导出可直接落盘的推荐基础配置（供 Express 预览卡与 --yes 共用）。 */
export function buildRecommendedSelection(
  probe: EnvironmentProbe,
  cfgHint: ConfigHint | undefined,
  opts: { isBinExecutable?: (bin: string) => boolean; isFirstRun?: boolean } = {},
): CoreConfigSelection {
  const mode: CoreConfigSelection["mode"] =
    cfgHint?.context?.enabled === false
      ? "dispatch_only"
      : cfgHint?.delivery?.enabled === false
        ? "context_only"
        : cfgHint?.context?.understand === false
          ? "deterministic"
          : "full";

  const harnessCandidates = buildHarnessCandidates(probe, cfgHint?.harnesses, {
    mode,
    isBinExecutable: opts.isBinExecutable,
  });

  const existingBrain = cfgHint?.roles?.brain;
  const existingBrainOk =
    Boolean(existingBrain) &&
    harnessCandidates.some(
      (c) =>
        c.name === existingBrain &&
        (mode !== "dispatch_only" || c.supportsDispatch) &&
        (c.detected || !harnessCandidates.some((x) => x.detected && (mode !== "dispatch_only" || x.supportsDispatch))),
    );
  const brain = (existingBrain && existingBrainOk ? harnessCandidates.find((c) => c.name === existingBrain) : undefined) ?? harnessCandidates[0];

  const existingReviewer = cfgHint?.roles?.reviewer;
  const reviewerCandidates = harnessCandidates.filter(
    (c) => c.name !== brain.name && (c.detected || !c.requiresAcpx || probe.acpxInstalled || c.name === existingReviewer),
  );
  let reviewer: DetectedHarnessOption | undefined;
  if (existingReviewer !== undefined) {
    reviewer = existingReviewer ? reviewerCandidates.find((c) => c.name === existingReviewer) : undefined;
  } else if (opts.isFirstRun) {
    // 首次启动时若本机同时装了第二个可用的派单 AI（如 claude + codex），自动推荐交叉审查
    reviewer = reviewerCandidates.find((c) => c.detected && c.supportsDispatch);
  }

  const larkWeb = (cfgHint?.lark_web ?? "https://feishu.cn").replace(/\/+$/, "");
  const serverEnabled = cfgHint?.server ? cfgHint.server.enabled : true;
  const serverPort = cfgHint?.server?.port ?? 7878;
  const existingHost = cfgHint?.server?.host.trim() ?? "";
  const hasCustomHost = Boolean(serverEnabled && existingHost && existingHost !== "0.0.0.0" && existingHost !== "127.0.0.1");
  const serverHost = !serverEnabled || hasCustomHost ? undefined : existingHost === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0";

  return {
    mode,
    brain,
    reviewer,
    larkWeb,
    serverEnabled,
    serverHost,
    serverPort,
    pruneUnusedAcpxPlaceholders: !probe.acpxInstalled && !brain.requiresAcpx && !reviewer?.requiresAcpx,
  };
}

/**
 * 新建或保注释更新 config.yaml（严格经 validateConfig 校验后原子落盘）。
 *
 * 保护策略：
 *   - 受损文件修复时以真实 doc 校验 harness 存在性，不依赖假 fallback；
 *   - 仅在新建配置、原值无效或与旧 brain 绑定时更新 dispatch.default_harness，保留自定义 dispatch/context harness；
 *   - 仅在首次从模板新建（created=true）时清理未被引用的模板 acpx 占位项，绝不误删已有配置里的自定义 harness。
 */
function saveCoreConfig(
  cfgFile: string,
  rootDir: string,
  selection: CoreConfigSelection,
  existingText?: string,
): { changed: boolean; created: boolean } {
  const isEmptyExisting = existingText !== undefined && existingText.trim() === "";
  const created = existingText === undefined || isEmptyExisting;
  const baseText = created ? readConfigTemplate(rootDir) : migrateConfigYamlToV2(existingText).yaml;
  const doc = YAML.parseDocument(baseText);
  if (doc.errors.length) {
    throw new Error(`配置文件 ${cfgFile} 语法错误：${doc.errors.map((e) => e.message).join("；")}`);
  }
  if (doc.contents && !isMap(doc.contents)) {
    throw new Error(`配置文件 ${cfgFile} 顶层必须是 YAML 键值映射（对象），请先修正或移走该文件后重试`);
  }

  const rawJs = doc.toJS();
  const rawObj: Record<string, unknown> =
    typeof rawJs === "object" && rawJs !== null && !Array.isArray(rawJs) ? (rawJs as Record<string, unknown>) : {};
  const rawHarnesses: Record<string, unknown> =
    typeof rawObj.harnesses === "object" && rawObj.harnesses !== null && !Array.isArray(rawObj.harnesses)
      ? (rawObj.harnesses as Record<string, unknown>)
      : {};

  const curParsed = ConfigSchema.safeParse(rawObj);
  const curData = curParsed.success ? curParsed.data : undefined;
  const diffBase: unknown = curData ?? {};

  const harnessesPatch: Record<string, unknown> = {};
  const willHaveHarness = new Set<string>(
    Object.entries(rawHarnesses)
      .filter(([, v]) => isValidHarnessEntry(v))
      .map(([k]) => k),
  );

  if (!willHaveHarness.has(selection.brain.name)) {
    harnessesPatch[selection.brain.name] = serializeHarnessForYaml(selection.brain.harness);
    willHaveHarness.add(selection.brain.name);
  }
  if (selection.reviewer && !willHaveHarness.has(selection.reviewer.name)) {
    harnessesPatch[selection.reviewer.name] = serializeHarnessForYaml(selection.reviewer.harness);
    willHaveHarness.add(selection.reviewer.name);
  }

  const rawRoles = asPlainObject(rawObj.roles) ?? {};
  const rawDelivery = asPlainObject(rawObj.delivery) ?? {};
  const rawDispatch = asPlainObject(rawDelivery.dispatch) ?? asPlainObject(rawObj.dispatch) ?? {};
  const rawContext = asPlainObject(rawObj.context) ?? {};
  const oldBrain = curData?.roles.brain ?? (typeof rawRoles.brain === "string" ? rawRoles.brain : undefined);
  const oldDispatchDefault =
    curData?.delivery.dispatch.default_harness ?? (typeof rawDispatch.default_harness === "string" ? rawDispatch.default_harness : "");
  const oldContextHarness =
    curData?.context.harness ?? (typeof rawContext.harness === "string" ? rawContext.harness : "");

  let nextDispatchDefault: string;
  if (created || !oldDispatchDefault || !willHaveHarness.has(oldDispatchDefault)) {
    nextDispatchDefault = selection.brain.name;
  } else if (oldDispatchDefault === oldBrain && selection.brain.supportsDispatch) {
    nextDispatchDefault = selection.brain.name;
  } else {
    nextDispatchDefault = oldDispatchDefault;
  }

  const nextContextHarness = oldContextHarness && willHaveHarness.has(oldContextHarness) ? oldContextHarness : "";

  if (created && selection.pruneUnusedAcpxPlaceholders && !selection.brain.requiresAcpx && !selection.reviewer?.requiresAcpx) {
    const referenced = new Set<string>([selection.brain.name, nextDispatchDefault]);
    if (selection.reviewer) referenced.add(selection.reviewer.name);
    if (nextContextHarness) referenced.add(nextContextHarness);
    if (curData) {
      for (const j of Object.values(curData.jobs)) {
        if (j.harness) referenced.add(j.harness);
      }
    }
    for (const [name, rawH] of Object.entries(rawHarnesses)) {
      const parsedH = HarnessItemSchema.safeParse(rawH);
      if (TEMPLATE_ACPX_PLACEHOLDERS.has(name) && parsedH.success && parsedH.data.type === "acpx" && !referenced.has(name)) {
        harnessesPatch[name] = null;
      }
    }
  }

  const serverPatch: Record<string, unknown> = {
    enabled: selection.serverEnabled,
    port: selection.serverPort,
  };
  if (selection.serverHost !== undefined) {
    serverPatch.host = selection.serverHost;
  }

  const contextPatch: Record<string, unknown> = {
    enabled: selection.mode !== "dispatch_only",
    understand: selection.mode === "full" || selection.mode === "context_only",
    harness: nextContextHarness,
  };
  if (typeof rawContext.schedule === "string") {
    contextPatch.schedule = { ...DEFAULT_CONTEXT_SCHEDULE };
  }

  const patch: Record<string, unknown> = {
    config_version: 2,
    lark_web: selection.larkWeb,
    roles: {
      brain: selection.brain.name,
      reviewer: selection.reviewer?.name ?? "",
    },
    delivery: {
      enabled: selection.mode !== "context_only",
      dispatch: {
        default_harness: nextDispatchDefault,
      },
    },
    server: serverPatch,
    context: contextPatch,
  };
  if (Object.keys(harnessesPatch).length) {
    patch.harnesses = harnessesPatch;
  }

  applyConfigYamlPatch(doc, patch, diffBase);
  const v = validateConfig(doc.toJS());
  if (!v.ok) {
    throw new Error(`生成的配置文件校验失败：${v.errors.map((e) => `${e.path || "配置"}：${e.message}`).join("；")}`);
  }
  const nextText = doc.toString();
  const changed = existingText === undefined || nextText !== existingText;
  if (changed) {
    writeConfigAtomic(cfgFile, nextText, { createMode: 0o600 });
  }
  return { changed, created };
}

/** 仅当 config.yaml 中显式开启了 delivery.gateway.enabled=true 时关闭它（保注释原子写入）。 */
function disablePersonalWebInConfig(cfgFile: string): boolean {
  const raw = fs.readFileSync(cfgFile, "utf8");
  const doc = YAML.parseDocument(raw);
  if (doc.errors.length) {
    throw new Error(`配置文件 ${cfgFile} 语法错误：${doc.errors.map((e) => e.message).join("；")}`);
  }
  if (doc.getIn(["delivery", "gateway", "enabled"]) !== true) return false;
  doc.setIn(["delivery", "gateway", "enabled"], false);
  const v = validateConfig(doc.toJS());
  if (!v.ok) {
    throw new Error(`更新配置文件校验失败：${v.errors.map((e) => `${e.path || "配置"}：${e.message}`).join("；")}`);
  }
  const nextText = doc.toString();
  if (nextText === raw) return false;
  writeConfigAtomic(cfgFile, nextText);
  return true;
}

async function checkLarkAuth(deps: SetupDeps, cfg: Config): Promise<ParsedLarkAuthStatus> {
  const r = await deps.runProc(deps.resolveBin(cfg.bins.lark), ["auth", "status", "--json"], {
    timeoutMs: 12_000,
    cwd: cfg.dataDir,
  });
  if (r.timedOut) {
    return {
      status: "fail",
      detail: "lark-cli auth status 超时",
      userAvailable: false,
      botAvailable: false,
      expired: false,
      expiringSoon: false,
      needsConfigInit: false,
    };
  }
  return parseLarkAuthStatus(r.stdout, r.stderr, r.code, deps.now());
}

/**
 * 运行交互式子进程：先释放 readline/raw-mode TTY 控制权，并在子进程执行期间临时在父进程拦截 SIGINT，
 * 避免用户在子进程（如 lark-cli / feishu-gateway login）按 Ctrl+C 时内核同步杀死父进程跳过 finally 清理。
 */
async function runInteractiveProc(
  io: PromptIO,
  deps: SetupDeps,
  cmd: string,
  args: string[],
  opts: Omit<RunOpts, "inheritStdio"> = {},
): Promise<ProcResult & { interrupted: boolean }> {
  assertNotCancelled(io);
  io.suspend();
  let interrupted = false;
  const onSigInt = () => {
    interrupted = true;
  };
  if (io.isTTY) process.on("SIGINT", onSigInt);
  try {
    const res = await deps.runProc(cmd, args, { ...opts, inheritStdio: io.isTTY });
    return { ...res, interrupted };
  } finally {
    if (io.isTTY) process.off("SIGINT", onSigInt);
  }
}

async function runGatewaySubcommand(
  deps: SetupDeps,
  subArgs: string[],
  opts: { gatewayConfig?: string; timeoutMs?: number; interactiveIo?: PromptIO } = {},
): Promise<ProcResult & { interrupted: boolean }> {
  const args = [
    "--experimental-strip-types",
    "--disable-warning=ExperimentalWarning",
    deps.gatewayCliFile,
    ...subArgs,
  ];
  if (opts.gatewayConfig?.trim()) {
    args.push("--config", path.resolve(expandHome(opts.gatewayConfig.trim())));
  }
  const runOpts: Omit<RunOpts, "inheritStdio"> = {
    cwd: deps.rootDir,
    env: buildGatewaySubprocessEnv(deps.env, opts.gatewayConfig),
    timeoutMs: opts.timeoutMs,
  };
  if (opts.interactiveIo) {
    return runInteractiveProc(opts.interactiveIo, deps, deps.nodeExecPath, args, runOpts);
  }
  const res = await deps.runProc(deps.nodeExecPath, args, runOpts);
  return { ...res, interrupted: false };
}

async function queryGatewayStatusJson(
  deps: SetupDeps,
  gatewayConfig?: string,
): Promise<GatewayCliStatusJson | undefined> {
  const r = await runGatewaySubcommand(deps, ["status", "--json"], { gatewayConfig, timeoutMs: 10_000 });
  if (r.code !== 0) return undefined;
  try {
    return JSON.parse(r.stdout.trim()) as GatewayCliStatusJson;
  } catch {
    return undefined;
  }
}

function validateLoopbackUrlInput(v: string): string | undefined {
  const err = validateHttpUrl(v);
  if (err) return err;
  try {
    validateLoopbackGatewayUrl(v.trim());
    return undefined;
  } catch (e) {
    return errMsg(e);
  }
}

function validateHttpUrl(v: string): string | undefined {
  const trimmed = v.trim();
  if (!trimmed) return "请输入合法的 https:// 或 http:// 地址";
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "地址必须以 https:// 或 http:// 开头";
    return undefined;
  } catch {
    return "URL 格式无效，例如 https://feishu.cn";
  }
}

// ───────── 文案与预览卡片格式化 ─────────

function modeLabelOf(mode: CoreConfigSelection["mode"]): string {
  if (mode === "context_only") return "仅工作上下文（信息拉取、主动服务、知识库与 Web 看板，不启任务交付）";
  if (mode === "dispatch_only") return "仅任务交付（关闭工作上下文，只启机器人交付与 Gateway 代答）";
  if (mode === "deterministic") return "仅确定性采集（采集 Meego / 飞书任务 / 日历，不发消息给模型）";
  return "完整模式（工作上下文 + 任务交付，双向同步）";
}

function modeShortName(mode: CoreConfigSelection["mode"]): string {
  if (mode === "context_only") return "仅工作上下文";
  if (mode === "dispatch_only") return "仅任务交付";
  if (mode === "deterministic") return "仅确定性采集";
  return "完整模式";
}

function modeShortLabel(cfg: Config): string {
  if (!cfg.context.enabled) return "仅任务交付";
  if (!cfg.delivery.enabled) return "仅工作上下文";
  return cfg.context.understand ? "完整模式" : "仅确定性采集";
}

function formatSelectionPreviewLines(sel: CoreConfigSelection, cfgHint: ConfigHint | undefined, isRemoteSsh: boolean): string[] {
  const effectiveHost = sel.serverHost ?? cfgHint?.server?.host ?? "0.0.0.0";
  const serverDesc = !sel.serverEnabled
    ? "已关闭（仅使用飞书卡片与 CLI）"
    : isLoopbackHost(effectiveHost)
      ? `仅本机访问（${effectiveHost}:${sel.serverPort}）`
      : `局域网可访问（${consoleBaseUrl(effectiveHost, sel.serverPort)}，令牌鉴权）`;

  const lines = [
    `工作模式    ${modeLabelOf(sel.mode)}`,
    `主力 AI     ${sel.brain.name}（${sel.brain.hint}）`,
    `代码审查    ${sel.reviewer ? `${sel.reviewer.name}（派单完成后交叉审查）` : "暂不配置（留空）"}`,
    `飞书域名    ${sel.larkWeb}`,
    `Web 控制台  ${serverDesc}`,
  ];
  if (isRemoteSsh) {
    lines.push("", "远程终端提示：飞书登录与控制台地址均可在本地浏览器打开。");
  }
  return lines;
}

function formatSelectionDiffLines(sel: CoreConfigSelection, prev: Config): string[] {
  const diffs: string[] = [];
  const prevMode: CoreConfigSelection["mode"] = !prev.context.enabled
    ? "dispatch_only"
    : !prev.delivery.enabled
      ? "context_only"
      : prev.context.understand
        ? "full"
        : "deterministic";
  if (prevMode !== sel.mode) diffs.push(`工作模式    ${modeShortName(prevMode)} → ${modeShortName(sel.mode)}`);
  if (prev.roles.brain !== sel.brain.name) diffs.push(`主力 AI     ${prev.roles.brain} → ${sel.brain.name}`);
  const nextRev = sel.reviewer?.name ?? "";
  if (prev.roles.reviewer !== nextRev) diffs.push(`代码审查    ${prev.roles.reviewer || "（无）"} → ${nextRev || "（无）"}`);
  if (prev.lark_web !== sel.larkWeb) diffs.push(`飞书域名    ${prev.lark_web} → ${sel.larkWeb}`);
  const nextHost = sel.serverHost ?? prev.server.host;
  if (prev.server.enabled !== sel.serverEnabled || (sel.serverEnabled && (prev.server.host !== nextHost || prev.server.port !== sel.serverPort))) {
    const oldS = prev.server.enabled ? `${prev.server.host}:${prev.server.port}` : "关闭";
    const newS = sel.serverEnabled ? `${nextHost}:${sel.serverPort}` : "关闭";
    diffs.push(`Web 控制台  ${oldS} → ${newS}`);
  }
  return diffs;
}

/** 构造飞书开发者后台 4 步 / 5 事件分区指引，避免遗漏「回调配置」或「发布版本」。 */
export function formatLarkEventsGuideLines(cfg: Pick<Config, "events" | "cards">): string[] {
  const items = listLarkEventChecklist(cfg).filter((i) => i.enabled);
  const events = items.filter((i) => i.kind === "event");
  const callbacks = items.filter((i) => i.kind === "callback");

  const lines: string[] = [
    "1. 安全设置 / 凭证与基础信息",
    "   ☑ 开启「刷新 user_access_token」",
  ];
  if (events.length) {
    lines.push("", "2. 事件与回调 → 事件配置（订阅方式选：使用长连接接收事件）");
    for (const e of events) lines.push(`   ☑ ${e.key}  — ${e.what}`);
  }
  if (callbacks.length) {
    lines.push("", "3. 事件与回调 → 回调配置（订阅方式选：使用长连接接收回调）");
    for (const c of callbacks) lines.push(`   ☑ ${c.key}  — ${c.what}`);
  }
  lines.push("", `${callbacks.length ? "4" : "3"}. 版本管理与发布 → 创建并发布新版本（不发布以上配置不会生效）`);
  return lines;
}

function summarizeEnvironmentLine(probe: EnvironmentProbe): string {
  const detectedAi = Object.entries(probe.detectedBins)
    .filter(([, ok]) => ok)
    .map(([name]) => name);
  const parts = [
    `Node v${probe.nodeVersion}`,
    probe.larkInstalled ? `lark-cli ${probe.larkVersion}` : "缺少 lark-cli",
    probe.gitInstalled ? "git" : "缺少 git",
    probe.acpxInstalled ? "acpx" : "无 acpx",
    `本机 AI: ${detectedAi.length ? detectedAi.join("、") : "未检测到"}`,
    probe.webDistBuilt ? "控制台已构建" : "控制台未构建",
  ];
  return parts.join(" · ");
}

function summarizeCompactDoctor(io: PromptIO, report: DoctorReport): void {
  const okCount = report.checks.filter((c) => c.status === "ok").length;
  const skipCount = report.checks.filter((c) => c.status === "skip").length;
  const warns = report.checks.filter((c) => c.status === "warn");
  const fails = report.checks.filter((c) => c.status === "fail");
  const total = report.checks.length;

  const summaryParts = [`${okCount}/${total} 项通过`];
  if (skipCount) summaryParts.push(`${skipCount} 项跳过`);
  if (warns.length) summaryParts.push(`${warns.length} 项提醒`);
  if (fails.length) summaryParts.push(`${fails.length} 项未通过`);

  const status = fails.length ? "fail" : warns.length ? "warn" : "ok";
  tuiStep(
    io,
    status,
    fails.length ? "体检发现阻断项" : warns.length ? "体检通过（有提醒项）" : "体检全部通过",
    `${summaryParts.join(" · ")}（完整报告可运行 bin/pa doctor）`,
  );

  const attention: DoctorCheck[] = [...fails, ...warns];
  if (attention.length) {
    const lines: string[] = [];
    for (const c of attention) {
      const icon = c.status === "fail" ? "✕" : "▲";
      lines.push(`${icon} ${c.title}：${c.detail}`);
      if (c.fix) {
        for (const fl of c.fix.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 3)) {
          lines.push(`    → ${fl}`);
        }
      }
    }
    tuiNote(io, fails.length ? "需处理项" : "体检提醒", lines, fails.length ? "danger" : "warn");
  }
}

// ───────── 独立子流程 ─────────

/** 步骤 1：依赖预检闭环（支持重新检测、二次确认后代执行白名单安装、或先跳过仅生成配置）。 */
async function ensureDependenciesFlow(
  io: PromptIO,
  deps: SetupDeps,
  initialProbe: EnvironmentProbe,
  bins: { lark: string; acpx: string },
  opts: { yes?: boolean; allowBlockingLoop: boolean; checkWebDist?: boolean },
): Promise<{ probe: EnvironmentProbe; skippedDeps: boolean; repaired: boolean }> {
  let probe = initialProbe;
  let skippedDeps = false;
  let repaired = false;

  if (!probe.nodeOk) {
    throw new Error(`当前 Node.js 版本为 ${probe.nodeVersion}，需要 >= 22.13。请先升级 Node 后重跑 \`bin/pa setup\`。`);
  }

  const missingInstallTargets = (p: EnvironmentProbe) => {
    const list: Array<(typeof WHITELISTED_DEPENDENCY_INSTALLS)[keyof typeof WHITELISTED_DEPENDENCY_INSTALLS]> = [];
    if (!p.larkInstalled) list.push(WHITELISTED_DEPENDENCY_INSTALLS.lark);
    const hasDirectAi = Boolean(p.detectedBins.doubao || p.detectedBins.codex);
    const hasAcpxAi = Boolean(p.detectedBins.claude || p.detectedBins.codex || p.detectedBins.gemini || p.detectedBins.trae || p.detectedBins.dsh);
    if (!p.acpxInstalled && !hasDirectAi && hasAcpxAi) {
      list.push(WHITELISTED_DEPENDENCY_INSTALLS.acpx);
    }
    return list;
  };

  if (opts.allowBlockingLoop && !opts.yes) {
    while (true) {
      assertNotCancelled(io);
      const missing = missingInstallTargets(probe);
      if (!missing.length) break;

      const noteLines: string[] = [];
      for (const m of missing) {
        const why =
          m.id === "lark"
            ? "飞书登录、看板、卡片和知识库必需"
            : "调用本机 Claude/Gemini/TRAE 等 AI 工具必需";
        noteLines.push(`✕ ${m.name} 未安装（${why}）`);
        noteLines.push(`  安装命令：${m.display}`);
      }
      if (!probe.gitInstalled) noteLines.push("▲ git 未检测到（代码派单需要 git）");
      tuiNote(io, `缺少 ${missing.length} 项必需依赖`, noteLines, "warn");

      const installSummary = missing.map((m) => m.display).join(" && ");
      const action = await io.choose<"recheck" | "install" | "skip">(
        "依赖缺失，接下来怎么做？",
        [
          { value: "recheck", label: "我已在另一终端装好，重新检测" },
          { value: "install", label: `授权向导执行安装（${installSummary}）`, hint: "执行前会再次确认" },
          { value: "skip", label: "先跳过，仅生成 config.yaml", hint: "暂不登录与启动" },
        ],
        "recheck",
        { summaryLabel: "依赖处理" },
      );

      if (action === "skip") {
        skippedDeps = true;
        tuiStep(io, "warn", "已跳过缺失依赖", "仅生成基础配置文件，装好依赖后重跑 bin/pa setup 即可续接登录与启动");
        break;
      }

      if (action === "install") {
        const confirmed = await io.confirm(`确认由向导执行 \`${installSummary}\` 吗？`, true);
        if (!confirmed) continue;
        for (const m of missing) {
          tuiStep(io, "info", `正在执行 ${m.display}…`);
          try {
            const res = await runInteractiveProc(io, deps, m.cmd, [...m.args], {
              cwd: deps.rootDir,
              timeoutMs: 180_000,
            });
            if (res.interrupted) throw new SetupCancelledError();
            if (res.code === 0) {
              repaired = true;
              tuiStep(io, "ok", `${m.name} 安装命令执行完成`);
            } else {
              tuiStep(io, "warn", `${m.name} 安装退出码 ${res.code}`, `请尝试手动执行：${m.display}`);
            }
          } catch (e) {
            if (e instanceof SetupCancelledError) throw e;
            tuiStep(io, "warn", `无法执行 ${m.display}`, errMsg(e));
          }
        }
      }

      probe = await tuiWithSpinner(io, "重新探测本地环境…", async (sp) => {
        const next = await probeEnvironment(deps, bins);
        const stillMissing = missingInstallTargets(next);
        if (!stillMissing.length) sp.succeed("本地环境就绪", summarizeEnvironmentLine(next));
        else sp.warn("仍有缺失依赖", stillMissing.map((x) => x.name).join("、"));
        return next;
      });
      assertNotCancelled(io);
    }
  } else if (!probe.larkInstalled) {
    tuiStep(io, "warn", "未检测到 lark-cli（飞书登录与读写必需）", "安装命令：npm i -g @larksuite/cli");
  }

  // 非阻断但重要的环境提醒在所有入口统一展示，避免首次引导静默吞掉
  if (probe.larkInstalled && !probe.larkSupportsCards) {
    tuiStep(io, "warn", `lark-cli ${probe.larkVersion} 版本偏低`, "建议升级至 >= 1.0.100 以支持飞书交互卡片");
  }
  if (!probe.gitInstalled) {
    tuiStep(io, "warn", "未检测到 git", "派单功能需要 git");
  }

  // Web 控制台前端构建检查（跳过缺失依赖或显式关闭检查时不打断）
  if (opts.checkWebDist !== false && !skippedDeps && !probe.webDistBuilt) {
    const shouldBuild = await io.confirm("Web 控制台尚未构建（缺少 web/dist），现在执行 `npm run build:web` 吗？", true);
    if (shouldBuild) {
      tuiStep(io, "info", "正在构建 Web 控制台（npm run build:web）…");
      try {
        const buildRes = await runInteractiveProc(io, deps, "npm", ["run", "build:web"], {
          cwd: deps.rootDir,
          timeoutMs: 180_000,
        });
        if (buildRes.interrupted) throw new SetupCancelledError();
        if (buildRes.code === 0) {
          probe = { ...probe, webDistBuilt: true };
          repaired = true;
          tuiStep(io, "ok", "Web 控制台构建完成");
        } else {
          tuiStep(io, "warn", "Web 控制台构建失败", "可稍后手动执行 npm run build:web");
        }
      } catch (e) {
        if (e instanceof SetupCancelledError) throw e;
        tuiStep(io, "warn", "无法执行 npm 构建", `${errMsg(e)}；可稍后手动执行 npm run build:web`);
      }
    }
  }

  return { probe, skippedDeps, repaired };
}

/** 支持 Esc 返回上一步的自定义核心配置表单（5 个核心字段）。 */
async function runCustomCoreForm(
  io: PromptIO,
  deps: SetupDeps,
  probe: EnvironmentProbe,
  cfgHint: ConfigHint | undefined,
): Promise<CoreConfigSelection> {
  let mode: CoreConfigSelection["mode"] =
    cfgHint?.context?.enabled === false
      ? "dispatch_only"
      : cfgHint?.delivery?.enabled === false
        ? "context_only"
        : cfgHint?.context?.understand === false
          ? "deterministic"
          : "full";
  let brainName = cfgHint?.roles?.brain ?? "";
  let reviewerName = cfgHint?.roles?.reviewer ?? "";
  let larkWeb = cfgHint?.lark_web ?? "https://feishu.cn";

  const serverPort = cfgHint?.server?.port ?? 7878;
  const existingHost = cfgHint?.server?.host.trim() ?? "";
  const hasCustomHost = Boolean(
    cfgHint?.server?.enabled && existingHost && existingHost !== "0.0.0.0" && existingHost !== "127.0.0.1",
  );
  let serverMode: "keep" | "lan" | "local" | "off" = cfgHint?.server
    ? !cfgHint.server.enabled
      ? "off"
      : hasCustomHost
        ? "keep"
        : existingHost === "127.0.0.1"
          ? "local"
          : "lan"
    : "lan";

  let harnessCandidates = buildHarnessCandidates(probe, cfgHint?.harnesses, {
    mode,
    isBinExecutable: deps.isBinExecutable,
  });
  let brainOpt: DetectedHarnessOption = harnessCandidates[0];
  let reviewerOpt: DetectedHarnessOption | undefined;
  let skippedReviewer = false;

  let stepIdx = 0;
  while (stepIdx < 5) {
    assertNotCancelled(io);
    try {
      if (stepIdx === 0) {
        mode = await io.choose<CoreConfigSelection["mode"]>(
          "选择工作模式",
          [
            { value: "full", label: "完整模式（工作上下文 + 任务交付）", hint: "两侧全部启用并双向同步（推荐）" },
            { value: "context_only", label: "仅工作上下文（信息整理与 Web 看板）", hint: "只做拉取/主动服务/知识库/看板，不启派单与 Gateway" },
            { value: "dispatch_only", label: "仅任务交付（机器人交付与 Gateway 代答）", hint: "关闭工作上下文，只做飞书卡片交付与代码派单" },
            { value: "deterministic", label: "仅确定性采集（不发消息给模型）", hint: "只采集 Meego / 飞书任务 / 日历" },
          ],
          mode,
          { allowBack: true, summaryLabel: "工作模式" },
        );
        stepIdx = 1;
      } else if (stepIdx === 1) {
        harnessCandidates = buildHarnessCandidates(probe, cfgHint?.harnesses, {
          mode,
          isBinExecutable: deps.isBinExecutable,
        });
        const existingBrainOk =
          Boolean(brainName) &&
          harnessCandidates.some(
            (c) =>
              c.name === brainName &&
              (mode !== "dispatch_only" || c.supportsDispatch) &&
              (c.detected || !harnessCandidates.some((x) => x.detected && (mode !== "dispatch_only" || x.supportsDispatch))),
          );
        const preferredBrain = brainName && existingBrainOk ? brainName : harnessCandidates[0].name;
        brainName = await io.choose(
          "选择主力 AI 工具（理解、对话与默认派单）",
          harnessCandidates.map((c) => ({ value: c.name, label: c.label, hint: c.hint })),
          preferredBrain,
          { allowBack: true, summaryLabel: "主力 AI" },
        );
        brainOpt = harnessCandidates.find((c) => c.name === brainName) ?? harnessCandidates[0];
        if (!brainOpt.supportsDispatch && mode !== "deterministic" && mode !== "context_only") {
          const sbHint =
            brainOpt.harness.type === "codex-exec" && inspectCodexSandbox(brainOpt.harness).explicitInArgs
              ? "如需派单与完整工具请移除 extraArgs 中的只读沙箱参数并设置 sandbox: danger-full-access"
              : "如需派单与完整工具请在 config.yaml 设置 sandbox: danger-full-access";
          tuiStep(io, "info", "提示：所选执行者为只读沙箱（codex-exec read-only）", `可用于工作上下文理解，但不能执行需要写代码的派单；${sbHint}`);
        }
        stepIdx = 2;
      } else if (stepIdx === 2) {
        const reviewerCandidates = harnessCandidates.filter(
          (c) => c.name !== brainOpt.name && (c.detected || !c.requiresAcpx || probe.acpxInstalled || c.name === reviewerName),
        );
        if (mode === "context_only" || reviewerCandidates.length === 0) {
          reviewerOpt = undefined;
          skippedReviewer = true;
          stepIdx = 3;
        } else {
          skippedReviewer = false;
          const defaultReviewer =
            reviewerName && reviewerCandidates.some((c) => c.name === reviewerName) ? reviewerName : "";
          const picked = await io.choose(
            "选择代码交叉审查 AI（可选，派单完成后交叉把关）",
            [
              { value: "", label: "暂不配置交叉审查（留空）" },
              ...reviewerCandidates.map((c) => ({ value: c.name, label: c.label, hint: c.hint })),
            ],
            defaultReviewer,
            { allowBack: true, summaryLabel: "代码审查" },
          );
          reviewerName = picked;
          reviewerOpt = picked ? reviewerCandidates.find((c) => c.name === picked) : undefined;
          stepIdx = 3;
        }
      } else if (stepIdx === 3) {
        larkWeb = await io.ask("飞书网页域名（企业租户填 https://<租户>.feishu.cn）", {
          defaultValue: larkWeb,
          allowBack: true,
          validate: validateHttpUrl,
        });
        stepIdx = 4;
      } else if (stepIdx === 4) {
        const serverOptions: ChoiceOption<"keep" | "lan" | "local" | "off">[] = [];
        if (hasCustomHost) {
          serverOptions.push({
            value: "keep",
            label: `保持当前（${existingHost}:${serverPort}）`,
            hint: "保留你自定义的监听地址",
          });
        }
        serverOptions.push(
          { value: "lan", label: `局域网可访问（0.0.0.0:${serverPort}）`, hint: "带令牌鉴权，同局域网浏览器直连" },
          { value: "local", label: `仅本机访问（127.0.0.1:${serverPort}）`, hint: "远程开发机需 SSH / VS Code 端口转发" },
          { value: "off", label: "关闭 Web 控制台", hint: "仅使用飞书卡片与 CLI" },
        );
        serverMode = await io.choose<"keep" | "lan" | "local" | "off">(
          "Web 控制台访问范围",
          serverOptions,
          serverMode,
          { allowBack: true, summaryLabel: "Web 控制台" },
        );
        stepIdx = 5;
      }
    } catch (e) {
      if (e instanceof SetupBackSignal) {
        if (stepIdx === 0) throw e;
        stepIdx = stepIdx === 3 && skippedReviewer ? 1 : stepIdx - 1;
        continue;
      }
      throw e;
    }
  }

  return {
    mode,
    brain: brainOpt,
    reviewer: reviewerOpt,
    larkWeb: larkWeb.replace(/\/+$/, ""),
    serverEnabled: serverMode !== "off",
    serverHost:
      serverMode === "off" || serverMode === "keep" ? undefined : serverMode === "local" ? "127.0.0.1" : "0.0.0.0",
    serverPort,
    pruneUnusedAcpxPlaceholders: !probe.acpxInstalled && !brainOpt.requiresAcpx && !reviewerOpt?.requiresAcpx,
  };
}

/** 飞书开放平台登录 + 显性 5 事件清单 + 自动初始化看板与知识库。 */
async function runLarkAuthAndInitFlow(
  io: PromptIO,
  deps: SetupDeps,
  cfg: Config,
  probe: EnvironmentProbe,
  opts: { yes?: boolean; forceShowGuide?: boolean },
): Promise<{ larkLoggedIn: boolean; initialized: boolean }> {
  let larkLoggedIn = false;
  let initialized = false;
  const remoteSsh = isRemoteSshEnv(deps.env);

  if (!probe.larkInstalled) {
    tuiStep(io, "warn", "未检测到 lark-cli，跳过飞书登录与初始化", "装好 @larksuite/cli 后重跑 bin/pa setup 即可补齐");
    return { larkLoggedIn, initialized };
  }

  let auth = await tuiWithSpinner(io, "检查飞书开放平台登录状态…", async (sp) => {
    const res = await checkLarkAuth(deps, cfg);
    if (res.status === "ok") sp.succeed("飞书开放平台已登录", res.detail);
    else if (res.status === "warn") sp.warn("飞书登录即将过期", res.detail);
    else sp.warn("尚未完成飞书登录", res.detail);
    return res;
  });
  assertNotCancelled(io);

  if (opts.forceShowGuide) {
    tuiNote(io, "飞书开发者后台必配清单（缺项会导致卡片按钮或私聊无响应）", formatLarkEventsGuideLines(cfg), "info");
  }

  if (auth.status === "ok" || auth.status === "warn") {
    larkLoggedIn = true;
    const askRefresh = auth.expiringSoon || opts.forceShowGuide;
    if (askRefresh && !opts.yes) {
      const prompt = auth.expiringSoon ? "飞书登录即将过期，现在重新授权刷新吗？" : "需要重新执行飞书授权登录（lark-cli auth login --recommend）吗？";
      if (await io.confirm(prompt, false)) {
        if (remoteSsh) tuiStep(io, "info", "远程终端提示", "如终端打印授权链接，请复制到本地浏览器完成确认");
        const r = await runInteractiveProc(io, deps, deps.resolveBin(cfg.bins.lark), ["auth", "login", "--recommend"], {
          cwd: cfg.dataDir,
        });
        if (r.interrupted) throw new SetupCancelledError();
        auth = await checkLarkAuth(deps, cfg);
        larkLoggedIn = auth.status !== "fail";
        tuiStep(io, larkLoggedIn ? "ok" : "warn", larkLoggedIn ? "飞书授权已刷新" : "刷新后仍未检测到有效登录", auth.detail);
      }
    }
  } else if (opts.yes) {
    tuiStep(io, "warn", "--yes 模式跳过交互式浏览器登录", "请手动运行 lark-cli config init --new 与 lark-cli auth login --recommend");
  } else {
    if (!opts.forceShowGuide) {
      tuiNote(io, "飞书开发者后台必配清单（缺项会导致卡片按钮或私聊无响应）", formatLarkEventsGuideLines(cfg), "info");
    }
    if (remoteSsh) {
      tuiStep(io, "info", "远程终端提示", "终端打印授权 URL 后，复制到本地浏览器打开即可完成登录");
    }

    let authLoop = true;
    while (authLoop) {
      assertNotCancelled(io);
      const defaultAction = auth.needsConfigInit ? "init_and_login" : "login_only";
      const action = await io.choose<"init_and_login" | "login_only" | "skip">(
        "如何完成飞书开放平台授权？",
        [
          {
            value: "init_and_login",
            label: "创建/绑定飞书自建应用并授权登录",
            hint: "依次运行 lark-cli config init --new 与 auth login --recommend",
          },
          {
            value: "login_only",
            label: "已配置过应用，直接浏览器授权登录",
            hint: "运行 lark-cli auth login --recommend",
          },
          { value: "skip", label: "稍后再说（跳过登录与初始化）" },
        ],
        defaultAction,
        { summaryLabel: "飞书接入" },
      );

      if (action === "skip") {
        authLoop = false;
        break;
      }

      if (action === "init_and_login") {
        tuiStep(io, "info", "正在启动 `lark-cli config init --new`，请按提示在浏览器完成应用配置…");
        const rInit = await runInteractiveProc(io, deps, deps.resolveBin(cfg.bins.lark), ["config", "init", "--new"], {
          cwd: cfg.dataDir,
        });
        if (rInit.interrupted) throw new SetupCancelledError();
        if (rInit.code !== 0) {
          tuiStep(io, "warn", `lark-cli config init 退出码 ${rInit.code}`);
        } else {
          tuiStep(io, "ok", "应用配置向导已结束", "请确认上方 4 步后台配置均已勾选并发布新版本");
        }
      }

      tuiStep(io, "info", "正在启动 `lark-cli auth login --recommend`，请在浏览器完成授权…");
      const rLogin = await runInteractiveProc(io, deps, deps.resolveBin(cfg.bins.lark), ["auth", "login", "--recommend"], {
        cwd: cfg.dataDir,
      });
      if (rLogin.interrupted) throw new SetupCancelledError();
      if (rLogin.code !== 0) tuiStep(io, "warn", `lark-cli auth login 退出码 ${rLogin.code}`);

      auth = await checkLarkAuth(deps, cfg);
      larkLoggedIn = auth.status !== "fail";
      if (larkLoggedIn) {
        tuiStep(io, "ok", "飞书登录成功", auth.detail);
        authLoop = false;
      } else {
        tuiStep(io, "warn", "仍未检测到有效飞书登录", auth.detail);
        authLoop = await io.confirm("是否重试飞书登录？（选否将跳过此步继续）", false);
      }
    }
  }

  // 自动初始化主人身份与个人知识库
  const app = deps.createApp(cfg);
  try {
    const hasOwner = Boolean(app.cfg.owner.open_id);
    const hasKb =
      !app.cfg.context.enabled ||
      !app.cfg.context.kb.enabled ||
      app.cfg.context.kb.provider === "llm_wiki" ||
      app.sync.kbSummary().initialized;
    if (hasOwner && hasKb) {
      initialized = true;
      tuiStep(io, "ok", "主人身份与知识库已就绪", `主人 ${app.cfg.owner.open_id}`);
    } else if (!larkLoggedIn) {
      tuiStep(io, "skip", "飞书尚未登录，暂跳过主人身份与知识库初始化", "完成登录后重跑 bin/pa setup 或 bin/pa init 即可");
    } else {
      let initLoop = true;
      while (initLoop) {
        assertNotCancelled(io);
        try {
          await tuiWithSpinner(io, "正在初始化主人身份与个人知识库…", async (sp) => {
            await deps.initApp(app);
            sp.succeed("主人身份与知识库初始化完成", `主人 ${app.cfg.owner.open_id}`);
          });
          initialized = true;
          initLoop = false;
        } catch (e) {
          tuiStep(io, "warn", "初始化失败", errMsg(e));
          if (opts.yes) {
            initLoop = false;
          } else {
            initLoop = await io.confirm("是否重试初始化主人身份与知识库？", false);
          }
        }
      }
    }
  } finally {
    app.close();
  }

  return { larkLoggedIn, initialized };
}

/** 可选增强：个人 Web 实时通道（人话说明卡 + 默认只读 + 本地/外部切换）。 */
async function runPersonalWebFlow(
  io: PromptIO,
  deps: SetupDeps,
  cfgFile: string,
  cfg: Config,
  childEnv: NodeJS.ProcessEnv,
  opts: { gatewayConfig?: string; yes?: boolean },
): Promise<{
  mode: PaSetupResult["personalWebMode"];
  configChanged: boolean;
  gatewayStarted: boolean;
}> {
  if (!cfg.delivery.enabled) {
    tuiStep(io, "skip", "个人 Web 实时通道已跳过", "当前未启用任务交付域（delivery.enabled=false）");
    return { mode: "skipped", configChanged: false, gatewayStarted: false };
  }

  let configChanged = false;
  let gatewayStarted = false;
  let mode: PaSetupResult["personalWebMode"] = "skipped";
  const remoteSsh = isRemoteSshEnv(deps.env);

  const app = deps.createApp(cfg);
  try {
    const currentlyEnabled = cfg.delivery.gateway.enabled;
    let currentHealthy = false;
    if (currentlyEnabled) {
      try {
        const inspected = await deps.inspectPersonalWebGateway(app, { env: childEnv, timeoutMs: 3_000 });
        currentHealthy = inspected.personalWeb.status === "ok";
        tuiStep(io, currentHealthy ? "ok" : "warn", "个人 Web 实时通道当前状态", inspected.personalWeb.detail);
      } catch (e) {
        tuiStep(io, "warn", "个人 Web 实时通道探测失败", errMsg(e));
      }
    } else {
      tuiNote(
        io,
        "可选增强：个人 Web 实时通道（和刚才的飞书登录有什么区别？）",
        [
          "· 开放平台登录（必选）：只能看已拉机器人的会话、你的任务 / 日历 / 妙记。",
          "· 个人 Web 通道（可选）：经独立进程 feishu-gateway，仅用于 IM 中本人消息开头 @自己",
          "                         实时触发 Agent 并回复消息（不写入工作上下文与知识库）。",
          "· 安全边界            ：引导默认只读（绝不自动发消息），会话凭证 AES-256-GCM 隔离加密。",
        ],
        "info",
      );
    }

    const pwOptions: ChoiceOption<"keep" | "off" | "local" | "external">[] = [];
    if (currentlyEnabled) {
      pwOptions.push({
        value: "keep",
        label: "保持当前个人 Web 网关配置不变",
        hint: currentHealthy ? "已连通可用" : "沿用现有设置",
      });
    }
    pwOptions.push(
      { value: "off", label: "暂不启用个人 Web 通道", hint: "定时采集 + 开放平台长连接已满足日常使用" },
      { value: "local", label: "本机一键启用 feishu-gateway（默认只读）", hint: "初始化加密密钥 + 飞书扫码 + 后台常驻" },
      { value: "external", label: "接入已部署的独立网关（systemd / Docker，默认只读）", hint: "推荐用于跨 OS 用户隔离部署" },
    );

    const defaultPwChoice: "keep" | "off" | "local" | "external" = currentlyEnabled ? "keep" : "off";
    let pwDone = false;
    while (!pwDone) {
      assertNotCancelled(io);
      const pwChoice = await io.choose("个人 Web 实时通道方案", pwOptions, defaultPwChoice, {
        summaryLabel: "个人 Web 通道",
      });
      mode = pwChoice;

      try {
        if (pwChoice === "off") {
          if (disablePersonalWebInConfig(cfgFile)) {
            configChanged = true;
            tuiStep(io, "ok", "已关闭个人 Web 通道（config.yaml）");
          } else {
            tuiStep(io, "ok", "个人 Web 通道保持关闭", "后续随时运行 bin/pa setup 可开启");
          }
          pwDone = true;
        } else if (pwChoice === "keep") {
          tuiStep(io, "ok", "沿用当前个人 Web 网关配置");
          pwDone = true;
        } else if (pwChoice === "local") {
          tuiStep(
            io,
            "info",
            "安全提示：本机同用户模式便于快速上手",
            "生产如需彻底隔离 worker，请改用 packages/feishu-gateway/deploy/feishu-gateway.service 或 Docker 部署",
          );
          const localGwCfg = resolveGatewayConfigPath(opts.gatewayConfig, deps.env, deps.rootDir);

          await tuiWithSpinner(io, "1/4 初始化网关配置、0600 密钥（gw.key）与读写双令牌…", async (sp) => {
            const initRes = await runGatewaySubcommand(deps, ["init"], { gatewayConfig: localGwCfg, timeoutMs: 15_000 });
            if (initRes.code !== 0) {
              throw new Error(`feishu-gateway init 失败：${(initRes.stderr || initRes.stdout).trim()}`);
            }
            sp.succeed("网关密钥与配置初始化完成");
          });
          assertNotCancelled(io);

          const gwStatusBefore = await queryGatewayStatusJson(deps, localGwCfg);
          assertNotCancelled(io);
          if (gwStatusBefore?.logged_in) {
            tuiStep(io, "ok", "网关已登录，跳过扫码", gwStatusBefore.owner_name || gwStatusBefore.owner_id);
          } else if (opts.yes) {
            tuiStep(io, "warn", "--yes 模式跳过交互扫码", "请稍后运行 bin/feishu-gateway login");
          } else {
            if (remoteSsh) {
              tuiStep(io, "info", "远程终端扫码提示", "如二维码因字体变形无法扫，可另开终端运行 `bin/feishu-gateway login --out qr.svg`");
            }
            tuiStep(io, "info", "2/4 即将展示飞书登录二维码，请使用本人飞书 App 扫码确认…");
            const loginRes = await runGatewaySubcommand(deps, ["login"], {
              gatewayConfig: localGwCfg,
              interactiveIo: io,
            });
            if (loginRes.interrupted) throw new SetupCancelledError();
            if (loginRes.code !== 0) {
              tuiStep(io, "warn", "网关扫码登录未完成", "可稍后运行 bin/feishu-gateway login 补登");
            }
          }
          assertNotCancelled(io);

          await tuiWithSpinner(io, "3/4 后台常驻启动 feishu-gateway…", async (sp) => {
            const runRes = await runGatewaySubcommand(deps, ["run"], { gatewayConfig: localGwCfg, timeoutMs: 25_000 });
            if (runRes.code !== 0) {
              throw new Error(`feishu-gateway run 启动失败：${(runRes.stderr || runRes.stdout).trim()}`);
            }
            const firstLine = runRes.stdout.trim().split("\n").find((l) => l.trim().length > 0);
            sp.succeed("feishu-gateway 已就绪", firstLine);
          });
          assertNotCancelled(io);
          gatewayStarted = true;

          await tuiWithSpinner(io, "4/4 同步只读令牌到 gateway.env（0600）并接入 config.yaml…", async (sp) => {
            const setupRes = await deps.runPersonalWebSetup(app, {
              gatewayConfig: localGwCfg,
              noReply: true,
              env: childEnv,
            });
            if (setupRes.configChanged) configChanged = true;
            sp.succeed("个人 Web 网关只读接入完成", `${setupRes.endpointLabel} · 凭据 ${setupRes.envFile}`);
            for (const w of setupRes.warnings) tuiStep(io, "warn", w);
          });
          assertNotCancelled(io);
          pwDone = true;
        } else if (pwChoice === "external") {
          const transport = await io.choose<"socket" | "url">(
            "选择外部网关连接方式",
            [
              { value: "socket", label: "Unix Domain Socket（推荐）", hint: "例如 /run/feishu-gateway/gateway.sock" },
              { value: "url", label: "本机回环 HTTP URL", hint: "例如 http://127.0.0.1:7879" },
            ],
            "socket",
            { summaryLabel: "网关连接方式" },
          );
          let socket: string | undefined;
          let url: string | undefined;
          if (transport === "socket") {
            socket = await io.ask("网关 Socket 路径", {
              defaultValue: cfg.delivery.gateway.gateway_socket || "/run/feishu-gateway/gateway.sock",
              validate: (v) => (v.trim() ? undefined : "Socket 路径不能为空"),
            });
          } else {
            url = await io.ask("网关回环 HTTP 地址", {
              defaultValue: cfg.delivery.gateway.gateway_url || "http://127.0.0.1:7879",
              validate: validateLoopbackUrlInput,
            });
          }
          const readTokenFile = (
            await io.ask("只读令牌文件路径（如 /etc/feishu-gateway/secrets/read-token，留空沿用环境变量或已有凭据）", {
              defaultValue: "",
            })
          ).trim();

          await tuiWithSpinner(io, "正在校验外部网关并同步只读凭据…", async (sp) => {
            const setupRes = await deps.runPersonalWebSetup(app, {
              socket,
              url,
              readTokenFile: readTokenFile || undefined,
              noReply: true,
              env: childEnv,
            });
            if (setupRes.configChanged) configChanged = true;
            sp.succeed("外部个人 Web 网关只读接入完成", setupRes.endpointLabel);
            for (const w of setupRes.warnings) tuiStep(io, "warn", w);
          });
          pwDone = true;
        }
      } catch (e) {
        if (e instanceof SetupCancelledError) throw e;
        tuiStep(io, "warn", "个人 Web 网关配置失败", errMsg(e));
        if (opts.yes || !(await io.confirm("是否重新选择个人 Web 网关方案？（选否将跳过此步继续）", false))) {
          mode = "skipped";
          pwDone = true;
        }
      }
    }
  } finally {
    app.close();
  }

  return { mode, configChanged, gatewayStarted };
}

/** 飞书握手测试卡 + 可选首轮工作上下文采集闭环验证。 */
async function runHandshakeAndFirstCycleFlow(
  io: PromptIO,
  deps: SetupDeps,
  cfg: Config,
  opts: { askConfirm: boolean; offerFirstCycle?: boolean },
): Promise<{ handshakeSent: boolean; handshakeVerified: boolean; contextRefreshed: boolean }> {
  let handshakeSent = false;
  let handshakeVerified = false;
  let contextRefreshed = false;

  const hasPreviousCycle = Boolean(Number(readKvReadOnly(cfg.dataDir, "ctx.last_cycle") ?? 0));
  const shouldTriggerFirstCycle = Boolean(opts.offerFirstCycle && cfg.context.enabled && !hasPreviousCycle);

  if (opts.askConfirm) {
    const label = shouldTriggerFirstCycle
      ? "发一张「欢迎测试卡」到你的飞书验证长连接回调，并立即跑一轮工作上下文吗？"
      : "发一张「欢迎测试卡」到你的飞书验证长连接回调吗？";
    const go = await io.confirm(label, true);
    if (!go) return { handshakeSent, handshakeVerified, contextRefreshed };
  }

  const sendRes = await tuiWithSpinner(io, "正在向你的飞书发送欢迎联通测试卡…", async (sp) => {
    const r = await deps.sendHandshakeCard(cfg);
    if (r.ok) sp.succeed("已向你的飞书发送联通测试卡", r.message);
    else sp.warn("发送测试卡未成功", r.message);
    return r;
  });
  assertNotCancelled(io);
  handshakeSent = sendRes.ok;

  if (shouldTriggerFirstCycle) {
    const refRes = await deps.triggerContextRefresh(cfg);
    if (refRes.ok) {
      contextRefreshed = true;
      tuiStep(io, "ok", "已触发后台首轮工作上下文采集", "几分钟内即可在控制台「今天」页看到整理结果");
    }
  }

  if (sendRes.ok && sendRes.cardsEnabled && sendRes.nonce) {
    const timeoutSec = Math.max(1, Math.round(deps.handshakeTimeoutMs / 1000));
    const ac = new AbortController();
    let skippedByUser = false;
    let cancelledByUser = false;
    const timer = setTimeout(() => ac.abort(), deps.handshakeTimeoutMs);
    timer.unref();
    let skipPromise: Promise<void> = Promise.resolve();

    try {
      handshakeVerified = await tuiWithSpinner(
        io,
        `等待你在飞书点击「点我验证长连接回调」…（${timeoutSec}s 超时，Enter 跳过）`,
        async (sp) => {
          // 必须在 spinner 启动并完成 closeRlOnly() 之后再开启 raw mode 按键监听，避免被 spinner 关掉
          if (io.waitForSkipKey) {
            skipPromise = io.waitForSkipKey(
              ac.signal,
              () => {
                skippedByUser = true;
                ac.abort();
              },
              () => {
                cancelledByUser = true;
                ac.abort();
              },
            );
          }
          const verified = await deps.waitForHandshakeVerified(cfg, sendRes.nonce!, ac.signal);
          if (cancelledByUser || io.cancelled) {
            sp.stop();
            return false;
          }
          if (verified) {
            sp.succeed("飞书双向通信已打通！", "长连接与 card.action.trigger 回调工作正常");
          } else if (skippedByUser) {
            sp.warn("已跳过等待卡片回调", "稍后仍可在飞书卡片上点按钮，或进控制台「初始化向导」查看验证状态");
          } else {
            sp.warn(
              `${timeoutSec} 秒内未收到卡片回调`,
              "如果飞书收到了卡片但点按钮没反应，请检查开发者后台「事件与回调 → 回调配置」中是否已开启 card.action.trigger 并发布新版本",
            );
          }
          return verified;
        },
      );
    } finally {
      clearTimeout(timer);
      ac.abort();
      await skipPromise.catch(() => undefined);
    }
    if (cancelledByUser || io.cancelled) throw new SetupCancelledError();
  }

  return { handshakeSent, handshakeVerified, contextRefreshed };
}

/** 最终体检、启动/重启守护进程、可选握手验证并打印总览卡片与无框线控制台链接。 */
async function finalizeBootAndOverview(
  io: PromptIO,
  deps: SetupDeps,
  cfgFile: string,
  childEnv: NodeJS.ProcessEnv,
  state: {
    configChanged: boolean;
    recommendRestart?: boolean;
    larkLoggedIn: boolean;
    initialized: boolean;
    gatewayStarted: boolean;
    noStart?: boolean;
    yes?: boolean;
    runVerifyPrompt?: boolean;
  },
): Promise<{
  doctorReady: boolean;
  paStarted: boolean;
  paRestarted: boolean;
  paRunning: boolean;
  consoleLinkPrinted: boolean;
  handshakeSent: boolean;
  handshakeVerified: boolean;
  contextRefreshed: boolean;
}> {
  let doctorReady = false;
  let paStarted = false;
  let paRestarted = false;
  let paRunning = false;
  let consoleLinkPrinted = false;
  let handshakeSent = false;
  let handshakeVerified = false;
  let contextRefreshed = false;

  const cfg = loadConfig(cfgFile);
  let consoleLines: string[] = [];

  const report = await tuiWithSpinner(io, "运行最终体检…", async (sp) => {
    const app = deps.createApp(cfg);
    try {
      const r = await deps.runDoctor(app, { env: childEnv, home: deps.home, now: deps.now });
      if (cfg.server.enabled) {
        // 交互终端输出短期签名票据（15 分钟有效，不暴露长期主令牌）；--yes 非交互模式不打印任何凭据 URL
        consoleLines =
          io.isTTY && !state.yes
            ? formatConsoleLinkLines(app, { authMode: "ticket", now: deps.now() })
            : formatConsoleHintLines(cfg);
      }
      sp.stop();
      return r;
    } finally {
      app.close();
    }
  });
  assertNotCancelled(io);

  doctorReady = report.ready;
  summarizeCompactDoctor(io, report);

  if (state.noStart) {
    const daemonPaths = resolvePaDaemonPaths(cfg.dataDir, childEnv);
    const alreadyHeld = deps.isPaLockHeld(daemonPaths.lockFile, childEnv);
    const lockInfo = alreadyHeld ? deps.readPaLockInfo(daemonPaths.lockFile) : {};
    if (alreadyHeld) {
      paRunning = true;
      if (state.configChanged) {
        tuiStep(
          io,
          "warn",
          `检测到 personal-agent 正在运行${lockInfo.pid ? `（PID ${lockInfo.pid}）` : ""}且配置已变更`,
          `需重启使新配置生效：${formatPaRestartHint(lockInfo.mode)}`,
        );
      } else {
        tuiStep(io, "info", `personal-agent 已在运行${lockInfo.pid ? `（PID ${lockInfo.pid}）` : ""}`, "配置无变化");
      }
    } else {
      tuiStep(io, "info", "因指定 `--no-start` 暂未启动后台进程", "后续一键启动：bin/pa up");
    }
    tuiOutro(io, "已完成引导配置。");
    return {
      doctorReady,
      paStarted,
      paRestarted,
      paRunning,
      consoleLinkPrinted,
      handshakeSent,
      handshakeVerified,
      contextRefreshed,
    };
  }

  let shouldStartPa = doctorReady;
  if (!doctorReady) {
    if (state.yes) {
      tuiStep(io, "warn", "存在未通过的体检项，--yes 模式下暂不强制启动", "修完上述问题后运行 bin/pa up 即可启动");
      shouldStartPa = false;
    } else {
      shouldStartPa = await io.confirm("体检仍有未通过项，是否仍尝试启动 personal-agent 后台进程？", false);
    }
  }

  let daemonLogFile = "";
  let daemonPid: number | undefined;

  if (shouldStartPa) {
    const daemonPaths = resolvePaDaemonPaths(cfg.dataDir, childEnv);
    const alreadyHeld = deps.isPaLockHeld(daemonPaths.lockFile, childEnv);
    const lockInfo = alreadyHeld ? deps.readPaLockInfo(daemonPaths.lockFile) : {};

    if (alreadyHeld) {
      paRunning = true;
      daemonPid = lockInfo.pid;
      daemonLogFile = daemonPaths.logFile;
      if (state.configChanged || state.recommendRestart) {
        if (!lockInfo.mode || lockInfo.mode === "supervisor") {
          const reasonText = state.configChanged ? "配置已更新" : "已完成未就绪项修复";
          const doRestart = await io.confirm(`检测到 personal-agent 已在后台运行且${reasonText}，现在重启使其生效吗？`, true);
          if (doRestart) {
            await tuiWithSpinner(io, "正在优雅重启 personal-agent…", async (sp) => {
              await deps.stopPaDaemon({ dataDir: cfg.dataDir, cliFile: deps.cliFile, env: childEnv, retireSessions: acpxStepSessionRetirer(cfg) });
              const started = await deps.startPaDaemon({ dataDir: cfg.dataDir, cliFile: deps.cliFile, env: childEnv });
              paRestarted = true;
              paStarted = started.status === "started";
              daemonPid = started.pid;
              daemonLogFile = started.logFile;
              if (started.status === "started" && started.timedOutReady) {
                sp.warn(`personal-agent 已重启（PID ${started.pid}）`, "等待就绪超时，请检查日志确认运行状态");
              } else {
                sp.succeed(`personal-agent 已重启${started.pid ? `（PID ${started.pid}）` : ""}`);
              }
            });
            assertNotCancelled(io);
          }
        } else {
          tuiStep(io, "info", `personal-agent 当前处于 ${lockInfo.mode} 模式`, formatPaRunningModeHint(lockInfo.mode));
        }
      } else {
        tuiStep(io, "ok", `personal-agent 已在运行${daemonPid ? `（PID ${daemonPid}）` : ""}`, "无需重复启动");
      }
    } else {
      await tuiWithSpinner(io, "正在后台常驻启动 personal-agent…", async (sp) => {
        const started = await deps.startPaDaemon({ dataDir: cfg.dataDir, cliFile: deps.cliFile, env: childEnv });
        paRunning = true;
        daemonPid = started.pid;
        daemonLogFile = started.logFile;
        if (started.status === "started") {
          paStarted = true;
          if (started.timedOutReady) {
            sp.warn(`personal-agent 已启动（PID ${started.pid}）`, "等待就绪超时，请检查日志确认运行状态");
          } else {
            sp.succeed(`personal-agent 已在后台常驻启动（PID ${started.pid}）`);
          }
        } else {
          sp.succeed(`personal-agent 已在运行${started.pid ? `（PID ${started.pid}）` : ""}`);
        }
      });
      assertNotCancelled(io);
    }
  }

  // 启动成功后：可选发送飞书联通测试卡 +（尚无历史采集时）触发首轮工作上下文采集
  assertNotCancelled(io);
  if (
    state.runVerifyPrompt !== false &&
    paRunning &&
    state.larkLoggedIn &&
    state.initialized &&
    !state.yes &&
    io.isTTY
  ) {
    const verify = await runHandshakeAndFirstCycleFlow(io, deps, cfg, { askConfirm: true, offerFirstCycle: true });
    handshakeSent = verify.handshakeSent;
    handshakeVerified = verify.handshakeVerified;
    contextRefreshed = verify.contextRefreshed;
  }

  // 启动总览卡片（不含超长 URL，避免带右边框破坏复制）
  const overviewLines: string[] = [];
  if (paRunning) {
    overviewLines.push(`后台进程    运行中${daemonPid ? `（PID ${daemonPid}）` : ""}`);
    if (daemonLogFile) overviewLines.push(`运行日志    ${daemonLogFile}`);
  } else {
    overviewLines.push("后台进程    未启动（修完问题后执行 bin/pa up 启动）");
  }
  if (cfg.delivery.enabled && cfg.delivery.gateway.enabled) {
    const pwEndpoint = cfg.delivery.gateway.gateway_socket || cfg.delivery.gateway.gateway_url;
    const pwModeText = cfg.delivery.gateway.send_replies ? "含回复" : "只读";
    overviewLines.push(`个人 Web    ${pwEndpoint}（${pwModeText}）`);
  } else if (state.gatewayStarted) {
    overviewLines.push("个人 Web    本机 feishu-gateway 已启动，尚未接入 config.yaml（可运行 bin/pa delivery web-setup）");
  } else {
    overviewLines.push("个人 Web    未启用（随时运行 bin/pa setup 可开启）");
  }
  if (handshakeVerified) {
    overviewLines.push("飞书回调    已通过握手验证 ✓");
  }
  overviewLines.push(
    "",
    "常用命令    bin/pa up | down | console | setup | doctor",
  );
  tuiNote(io, paRunning ? "Avatar 已就绪" : "启动总览", overviewLines, paRunning ? "success" : "warn");

  // 控制台登录链接独立裸行输出，无右边框干扰，三击可直接完整复制
  if (paRunning && consoleLines.length) {
    for (const line of consoleLines) io.print(line);
    io.print("");
    consoleLinkPrinted = true;
  }

  tuiOutro(io, "代码仓库、交付平台、预算与免打扰等进阶项可直接进 Web 控制台「设置」页配置。");

  return {
    doctorReady,
    paStarted,
    paRestarted,
    paRunning,
    consoleLinkPrinted,
    handshakeSent,
    handshakeVerified,
    contextRefreshed,
  };
}

// ───────── 已有配置：现状仪表盘与非线性管理菜单 ─────────

interface ExistingStatusSnapshot {
  daemonRunning: boolean;
  daemonPid?: number;
  daemonMode?: PaDaemonMode;
  larkAuth?: ParsedLarkAuthStatus;
  larkLoggedIn: boolean;
  initialized: boolean;
  personalWebEnabled: boolean;
  personalWebHealthy: boolean;
  personalWebDetail: string;
  issueCount: number;
}

async function collectExistingStatusSnapshot(
  deps: SetupDeps,
  cfg: Config,
  probe: EnvironmentProbe,
  childEnv: NodeJS.ProcessEnv,
): Promise<ExistingStatusSnapshot> {
  const daemonPaths = resolvePaDaemonPaths(cfg.dataDir, childEnv);
  const daemonRunning = deps.isPaLockHeld(daemonPaths.lockFile, childEnv);
  const lockInfo = daemonRunning ? deps.readPaLockInfo(daemonPaths.lockFile) : {};

  const app = deps.createApp(cfg);
  let initialized = false;
  let personalWebHealthy = false;
  let personalWebDetail = "未启用";
  const personalWebEnabled = Boolean(cfg.delivery.enabled && cfg.delivery.gateway.enabled);
  try {
    const hasOwner = Boolean(app.cfg.owner.open_id);
    const hasKb =
      !app.cfg.context.enabled ||
      !app.cfg.context.kb.enabled ||
      app.cfg.context.kb.provider === "llm_wiki" ||
      app.sync.kbSummary().initialized;
    initialized = hasOwner && hasKb;

    const [larkAuth, pwInspected] = await Promise.all([
      probe.larkInstalled ? checkLarkAuth(deps, cfg) : Promise.resolve(undefined),
      personalWebEnabled
        ? deps.inspectPersonalWebGateway(app, { env: childEnv, timeoutMs: 3_000 }).catch((e) => ({
            personalWeb: { status: "warn" as const, detail: `探测失败（${errMsg(e)}）` },
          }))
        : Promise.resolve(undefined),
    ]);

    const larkLoggedIn = Boolean(larkAuth && larkAuth.status !== "fail");
    if (pwInspected) {
      personalWebHealthy = pwInspected.personalWeb.status === "ok";
      personalWebDetail = pwInspected.personalWeb.detail;
    }

    let issueCount = 0;
    if (!probe.larkInstalled || !larkLoggedIn) issueCount += 1;
    if (!initialized) issueCount += 1;
    if (personalWebEnabled && !personalWebHealthy) issueCount += 1;
    if (!probe.webDistBuilt && cfg.server.enabled) issueCount += 1;

    return {
      daemonRunning,
      daemonPid: lockInfo.pid,
      daemonMode: lockInfo.mode,
      larkAuth,
      larkLoggedIn,
      initialized,
      personalWebEnabled,
      personalWebHealthy,
      personalWebDetail,
      issueCount,
    };
  } finally {
    app.close();
  }
}

export interface PaSetupOptions {
  configPath?: string;
  gatewayConfig?: string;
  noStart?: boolean;
  yes?: boolean;
  io?: PromptIO;
  deps?: Partial<SetupDeps>;
}

export interface PaSetupResult {
  configFile: string;
  configCreated: boolean;
  configChanged: boolean;
  larkLoggedIn: boolean;
  initialized: boolean;
  personalWebMode: "skipped" | "keep" | "off" | "local" | "external";
  gatewayStarted: boolean;
  doctorReady: boolean;
  paStarted: boolean;
  paRestarted: boolean;
  paRunning: boolean;
  consoleLinkPrinted: boolean;
  entryFlow?: "first_run" | "manage" | "repair";
  handshakeSent?: boolean;
  handshakeVerified?: boolean;
  contextRefreshed?: boolean;
}

/**
 * `pa setup` 主流程：
 *   - 首次启动（无配置/空文件）：环境预检闭环 → 推荐方案预览卡（Express 一键采用 / 可 Esc 回退自定义）→
 *     飞书接入与显性 5 事件清单 → 自动初始化 → 可选个人 Web 实时通道 → 启动、握手验证与总览；
 *   - 已有合法配置：秒级现状诊断面板 + 非线性动作菜单（一键修复并启动 / 改核心配置 / 飞书与事件 / 个人 Web / 握手验证与控制台）；
 *   - 配置损坏或旧版 schema：展示诊断与修复预览卡 → 一键修复或自定义修正（保留合法字段，升级旧版 context.schedule）。
 */
export async function runPaSetup(opts: PaSetupOptions = {}): Promise<PaSetupResult> {
  const deps = createDefaultSetupDeps(opts.deps);
  const io = opts.io ?? (opts.yes ? createAutoPromptIO() : createTerminalPromptIO());
  const ownsIo = !opts.io;

  if (!opts.yes && !io.isTTY) {
    throw new Error(
      "交互式引导需要在终端（TTY）中运行；如需非交互自动沿用默认值请加 `--yes`，或在准备好 config.yaml 后直接运行 `bin/pa run`。",
    );
  }

  const cfgFile = path.resolve(expandHome(opts.configPath?.trim() || defaultConfigPath(deps.env)));
  const childEnv: NodeJS.ProcessEnv = { ...deps.env, PA_CONFIG: cfgFile };
  const remoteSsh = isRemoteSshEnv(deps.env);

  let configCreated = false;
  let configChanged = false;
  let larkLoggedIn = false;
  let initialized = false;
  let personalWebMode: PaSetupResult["personalWebMode"] = "skipped";
  let gatewayStarted = false;
  let doctorReady = false;
  let paStarted = false;
  let paRestarted = false;
  let paRunning = false;
  let consoleLinkPrinted = false;
  let handshakeSent = false;
  let handshakeVerified = false;
  let contextRefreshed = false;
  let entryFlow: PaSetupResult["entryFlow"] = "first_run";

  try {
    // ── 预检配置文件与本地环境 ──
    let existingCfgRaw: string | undefined;
    let existingCfgParsed: Config | undefined;
    let existingCfgErr: string | undefined;
    let brokenCfg: ReturnType<typeof inspectBrokenConfig> = {};

    if (fs.existsSync(cfgFile)) {
      existingCfgRaw = fs.readFileSync(cfgFile, "utf8");
      try {
        existingCfgParsed = loadConfig(cfgFile);
      } catch (e) {
        existingCfgErr = errMsg(e);
        brokenCfg = inspectBrokenConfig(cfgFile, existingCfgRaw);
      }
    }

    const isEmptyExisting = existingCfgRaw !== undefined && existingCfgRaw.trim() === "";
    const isBrokenExisting = existingCfgRaw !== undefined && !existingCfgParsed && !isEmptyExisting;
    entryFlow = existingCfgParsed ? "manage" : isBrokenExisting ? "repair" : "first_run";

    tuiIntro(
      io,
      entryFlow === "manage" ? "Avatar · 配置与启动管理" : "Avatar · 引导启动",
      "已完成项会自动跳过，随时按 Ctrl+C 安全退出（已保存进度不会丢失）。",
    );

    const cfgHint: ConfigHint | undefined = existingCfgParsed ?? brokenCfg.hintConfig;
    const bins = { lark: cfgHint?.bins.lark ?? "lark-cli", acpx: cfgHint?.bins.acpx ?? "acpx" };

    let probe = await tuiWithSpinner(io, "正在探测本地环境与可用 AI 工具…", async (sp) => {
      const p = await probeEnvironment(deps, bins);
      if (!p.nodeOk) {
        sp.fail(`Node.js ${p.nodeVersion} 版本过低`, "需要 >= 22.13");
      } else {
        sp.succeed("本地环境探测完成", summarizeEnvironmentLine(p));
      }
      return p;
    });
    assertNotCancelled(io);

    if (!probe.nodeOk) {
      throw new Error(`当前 Node.js 版本为 ${probe.nodeVersion}，需要 >= 22.13。请先升级 Node 后重跑 \`bin/pa setup\`。`);
    }

    // 不可自动修复的 YAML 语法/顶层类型错误：fail-fast，避免白回答问题
    if (isBrokenExisting && brokenCfg.unrepairable) {
      throw new Error(brokenCfg.reason ?? existingCfgErr ?? `配置文件 ${cfgFile} 无法自动修复，请先修正或移走该文件后重试`);
    }

    // ════════════════════════════════════════════════════════════════
    // 路径 B：已有合法配置 + 交互态 → 状态仪表盘与非线性管理菜单
    // ════════════════════════════════════════════════════════════════
    if (entryFlow === "manage" && existingCfgParsed && !opts.yes) {
      let cfg = existingCfgParsed;
      let keepRunningMenu = true;
      let finalized = false;

      while (keepRunningMenu) {
        assertNotCancelled(io);
        const snap = await tuiWithSpinner(io, "正在检测当前运行状态…", async (sp) => {
          const s = await collectExistingStatusSnapshot(deps, cfg, probe, childEnv);
          sp.stop();
          return s;
        });
        assertNotCancelled(io);

        larkLoggedIn = snap.larkLoggedIn;
        initialized = snap.initialized;
        paRunning = snap.daemonRunning;

        const daemonLine = snap.daemonRunning
          ? `● 后台进程      运行中${snap.daemonPid ? `（PID ${snap.daemonPid}）` : ""}${cfg.server.enabled ? ` · Web :${cfg.server.port}` : ""}${configChanged ? " [配置已改，待重启]" : ""}`
          : "○ 后台进程      未运行";
        const coreLine = `● 基础配置      ${modeShortLabel(cfg)} · 主力 ${cfg.roles.brain}${cfg.roles.reviewer ? ` · 审查 ${cfg.roles.reviewer}` : ""}`;
        const larkLine = !probe.larkInstalled
          ? "✕ 飞书开放平台  未安装 lark-cli"
          : snap.larkLoggedIn
            ? `${snap.initialized ? "●" : "▲"} 飞书开放平台  ${snap.larkAuth?.detail ?? "已登录"} · ${snap.initialized ? "已初始化" : "尚未初始化"}`
            : `✕ 飞书开放平台  未登录（${snap.larkAuth?.detail ?? "需授权"}）`;
        const pwLine = !cfg.delivery.enabled
          ? "○ 个人 Web 网关 未启用任务交付"
          : snap.personalWebEnabled
            ? `${snap.personalWebHealthy ? "●" : "▲"} 个人 Web 网关 ${snap.personalWebDetail}`
            : "○ 个人 Web 网关 未启用（可选增强）";

        tuiNote(
          io,
          `当前状态总览（${cfgFile}）`,
          [daemonLine, coreLine, larkLine, pwLine],
          snap.issueCount > 0 ? "warn" : "info",
        );

        type ManageAction = "fix_boot" | "core" | "lark" | "personal_web" | "verify_console" | "exit";
        const menuOpts: ChoiceOption<ManageAction>[] = [];
        const needsBootOrFix = snap.issueCount > 0 || !snap.daemonRunning || configChanged;

        if (!opts.noStart && needsBootOrFix) {
          const label =
            snap.issueCount > 0
              ? `一键修复未就绪项并${snap.daemonRunning ? "重启" : "启动"}服务`
              : configChanged && snap.daemonRunning
                ? "应用配置变更并重启后台服务"
                : "立即启动后台服务并获取控制台链接";
          menuOpts.push({
            value: "fix_boot",
            label,
            hint: snap.issueCount > 0 ? `检测到 ${snap.issueCount} 项待处理` : "完成后可发飞书联通测试卡",
          });
        }

        menuOpts.push(
          { value: "core", label: "修改工作模式 / AI 工具 / 飞书域名 / 控制台" },
          { value: "lark", label: "飞书登录授权 / 查看 5 事件配置清单 / 初始化看板" },
          { value: "personal_web", label: "配置或切换个人 Web 实时通道" },
          { value: "verify_console", label: "发送飞书联通测试卡 / 获取控制台登录链接" },
          { value: "exit", label: "退出向导" },
        );

        const defaultAct: ManageAction = menuOpts[0].value;
        const action = await io.choose<ManageAction>("你想做什么？", menuOpts, defaultAct, {
          summaryLabel: "操作",
        });

        if (action === "core") {
          try {
            const rawBefore = fs.readFileSync(cfgFile, "utf8");
            const nextSel = await runCustomCoreForm(io, deps, probe, {
              bins: cfg.bins,
              lark_web: cfg.lark_web,
              harnesses: cfg.harnesses,
              roles: cfg.roles,
              server: cfg.server,
              context: { enabled: cfg.context.enabled, understand: cfg.context.understand },
              delivery: { enabled: cfg.delivery.enabled },
            });
            const diffs = formatSelectionDiffLines(nextSel, cfg);
            if (diffs.length) {
              tuiNote(io, "即将保存以下配置变更", diffs, "info");
              if (!(await io.confirm("确认写入 config.yaml 吗？", true))) continue;
            }
            const saved = saveCoreConfig(cfgFile, deps.rootDir, nextSel, rawBefore);
            configChanged = configChanged || saved.changed;
            cfg = loadConfig(cfgFile);
            tuiStep(
              io,
              "ok",
              saved.changed ? `已更新 ${cfgFile}` : `${cfgFile} 无变化`,
              saved.changed ? "保留原有注释，原文件备份为 .bak" : undefined,
            );
          } catch (e) {
            if (e instanceof SetupBackSignal) continue;
            throw e;
          }
        } else if (action === "lark") {
          const depRes = await ensureDependenciesFlow(io, deps, probe, cfg.bins, {
            yes: false,
            allowBlockingLoop: true,
            checkWebDist: false,
          });
          probe = depRes.probe;
          if (!depRes.skippedDeps) {
            const r = await runLarkAuthAndInitFlow(io, deps, cfg, probe, { yes: false, forceShowGuide: true });
            larkLoggedIn = r.larkLoggedIn;
            initialized = r.initialized;
          }
        } else if (action === "personal_web") {
          const pwRes = await runPersonalWebFlow(io, deps, cfgFile, cfg, childEnv, {
            gatewayConfig: opts.gatewayConfig,
            yes: false,
          });
          personalWebMode = pwRes.mode;
          if (pwRes.configChanged) configChanged = true;
          if (pwRes.gatewayStarted) gatewayStarted = true;
          cfg = loadConfig(cfgFile);
        } else if (action === "verify_console") {
          if (snap.daemonRunning && snap.larkLoggedIn && snap.initialized) {
            const verify = await runHandshakeAndFirstCycleFlow(io, deps, cfg, {
              askConfirm: true,
              offerFirstCycle: false,
            });
            handshakeSent = handshakeSent || verify.handshakeSent;
            handshakeVerified = handshakeVerified || verify.handshakeVerified;
            contextRefreshed = contextRefreshed || verify.contextRefreshed;
          } else {
            tuiStep(io, "warn", "当前无法发送握手测试卡", "请先确保飞书已登录、已完成初始化且后台服务运行中");
          }
          if (cfg.server.enabled) {
            const app = deps.createApp(cfg);
            try {
              for (const line of formatConsoleLinkLines(app, { authMode: "ticket", now: deps.now() })) {
                io.print(line);
              }
              io.print("");
              consoleLinkPrinted = true;
            } finally {
              app.close();
            }
          }
        } else if (action === "fix_boot") {
          let repairedAnything = false;
          const depRes = await ensureDependenciesFlow(io, deps, probe, cfg.bins, {
            yes: false,
            allowBlockingLoop: true,
            checkWebDist: cfg.server.enabled,
          });
          probe = depRes.probe;
          if (depRes.repaired) repairedAnything = true;

          if (!depRes.skippedDeps && (!snap.larkLoggedIn || !snap.initialized)) {
            const r = await runLarkAuthAndInitFlow(io, deps, cfg, probe, { yes: false });
            larkLoggedIn = r.larkLoggedIn;
            initialized = r.initialized;
            if (r.larkLoggedIn || r.initialized) repairedAnything = true;
          }
          if (snap.personalWebEnabled && !snap.personalWebHealthy) {
            const pwRes = await runPersonalWebFlow(io, deps, cfgFile, cfg, childEnv, {
              gatewayConfig: opts.gatewayConfig,
              yes: false,
            });
            personalWebMode = pwRes.mode;
            if (pwRes.configChanged) configChanged = true;
            if (pwRes.gatewayStarted) {
              gatewayStarted = true;
              repairedAnything = true;
            }
            cfg = loadConfig(cfgFile);
          }
          const boot = await finalizeBootAndOverview(io, deps, cfgFile, childEnv, {
            configChanged,
            recommendRestart: configChanged || repairedAnything,
            larkLoggedIn,
            initialized,
            gatewayStarted,
            noStart: opts.noStart,
            yes: false,
          });
          doctorReady = boot.doctorReady;
          paStarted = boot.paStarted;
          paRestarted = boot.paRestarted;
          paRunning = boot.paRunning;
          consoleLinkPrinted = consoleLinkPrinted || boot.consoleLinkPrinted;
          handshakeSent = handshakeSent || boot.handshakeSent;
          handshakeVerified = handshakeVerified || boot.handshakeVerified;
          contextRefreshed = contextRefreshed || boot.contextRefreshed;
          finalized = true;
          keepRunningMenu = false;
        } else if (action === "exit") {
          keepRunningMenu = false;
        }
      }

      if (!finalized) {
        const daemonPaths = resolvePaDaemonPaths(cfg.dataDir, childEnv);
        const alreadyHeld = deps.isPaLockHeld(daemonPaths.lockFile, childEnv);
        const lockInfo = alreadyHeld ? deps.readPaLockInfo(daemonPaths.lockFile) : {};
        paRunning = alreadyHeld;

        if (configChanged) {
          if (alreadyHeld) {
            if (!opts.noStart && (!lockInfo.mode || lockInfo.mode === "supervisor")) {
              const doRestart = await io.confirm("检测到 personal-agent 正在后台运行且配置已更新，现在重启使其生效吗？", true);
              if (doRestart) {
                await tuiWithSpinner(io, "正在优雅重启 personal-agent…", async (sp) => {
                  await deps.stopPaDaemon({ dataDir: cfg.dataDir, cliFile: deps.cliFile, env: childEnv, retireSessions: acpxStepSessionRetirer(cfg) });
                  const started = await deps.startPaDaemon({ dataDir: cfg.dataDir, cliFile: deps.cliFile, env: childEnv });
                  paRestarted = true;
                  paStarted = started.status === "started";
                  sp.succeed(`personal-agent 已重启${started.pid ? `（PID ${started.pid}）` : ""}`);
                });
                assertNotCancelled(io);
              }
            } else {
              tuiStep(
                io,
                "warn",
                `检测到 personal-agent 正在运行${lockInfo.pid ? `（PID ${lockInfo.pid}）` : ""}且配置已变更`,
                `需重启使新配置生效：${formatPaRestartHint(lockInfo.mode)}`,
              );
            }
          } else {
            tuiStep(io, "info", "配置已保存（后台服务尚未运行）", "运行 bin/pa up 即可按新配置启动");
          }
        }
        tuiOutro(io, "已退出引导。后续随时可运行 `bin/pa setup` 管理配置与服务。");
      }

      return {
        configFile: cfgFile,
        configCreated,
        configChanged,
        larkLoggedIn,
        initialized,
        personalWebMode,
        gatewayStarted,
        doctorReady,
        paStarted,
        paRestarted,
        paRunning,
        consoleLinkPrinted,
        entryFlow,
        handshakeSent,
        handshakeVerified,
        contextRefreshed,
      };
    }

    // ════════════════════════════════════════════════════════════════
    // 路径 A（首次启动） & 路径 C（受损/旧版修复） & --yes 非交互模式
    // ════════════════════════════════════════════════════════════════

    // 步骤 1：依赖预检闭环
    const depCheck = await ensureDependenciesFlow(io, deps, probe, bins, {
      yes: opts.yes,
      allowBlockingLoop: entryFlow === "first_run",
      checkWebDist: cfgHint?.server?.enabled !== false,
    });
    probe = depCheck.probe;
    assertNotCancelled(io);

    // 步骤 2：基础配置（首次 Express/Custom、受损修复卡、或 --yes 沿用）
    if (entryFlow === "repair") {
      const diagLines: string[] = [];
      const reason = brokenCfg.reason ?? existingCfgErr;
      if (reason) diagLines.push(`校验问题：${reason.replace(/\s*\n\s*/g, " ")}`);
      if (brokenCfg.legacySchedule !== undefined) {
        diagLines.push(
          `旧版升级：检测到旧版 cron 字符串 context.schedule（${JSON.stringify(brokenCfg.legacySchedule)}），`,
          `          将自动升级为分时段默认调度（活跃 ${DEFAULT_CONTEXT_SCHEDULE.active_start}–${DEFAULT_CONTEXT_SCHEDULE.active_end} 每 ${DEFAULT_CONTEXT_SCHEDULE.active_interval_min} 分钟、非活跃每 ${DEFAULT_CONTEXT_SCHEDULE.idle_interval_min} 分钟）。`,
        );
      }
      diagLines.push("修复保护：所有合法的自定义域名、端口、执行者与注释都将保留。");
      tuiNote(io, `检测到 ${cfgFile} 需要修复`, diagLines, "warn");

      const recommended = buildRecommendedSelection(probe, cfgHint, {
        isBinExecutable: deps.isBinExecutable,
        isFirstRun: false,
      });

      let chosenSelection: CoreConfigSelection = recommended;
      if (!opts.yes) {
        while (true) {
          tuiNote(io, "推荐修复方案预览", formatSelectionPreviewLines(recommended, cfgHint, remoteSsh), "info");
          const repairChoice = await io.choose<"quick" | "custom">(
            "如何修复核心配置？",
            [
              { value: "quick", label: "一键采用推荐方案修复并保留合法字段（最快）" },
              { value: "custom", label: "逐项核对并自定义核心字段（支持 Esc 返回）" },
            ],
            "quick",
            { summaryLabel: "修复方式" },
          );
          if (repairChoice === "quick") {
            chosenSelection = recommended;
            break;
          }
          try {
            chosenSelection = await runCustomCoreForm(io, deps, probe, cfgHint);
            break;
          } catch (e) {
            if (e instanceof SetupBackSignal) continue;
            throw e;
          }
        }
      }

      const saved = saveCoreConfig(cfgFile, deps.rootDir, chosenSelection, existingCfgRaw);
      configCreated = saved.created;
      configChanged = configChanged || saved.changed;
      tuiStep(io, "ok", `已修复并保存 ${cfgFile}`, "保留原有注释，原文件备份为 .bak");
    } else if (entryFlow === "first_run") {
      if (isEmptyExisting) {
        tuiStep(io, "info", `检测到配置文件为空（${cfgFile}）`, "将按默认模板初始化");
      }
      const recommended = buildRecommendedSelection(probe, cfgHint, {
        isBinExecutable: deps.isBinExecutable,
        isFirstRun: true,
      });

      let chosenSelection: CoreConfigSelection = recommended;
      if (!opts.yes) {
        while (true) {
          tuiNote(
            io,
            "推荐启动方案（已根据本机环境自动匹配）",
            formatSelectionPreviewLines(recommended, cfgHint, remoteSsh),
            "info",
          );
          const pick = await io.choose<"express" | "custom">(
            "确认这套基础配置吗？",
            [
              { value: "express", label: "采用推荐配置并继续（最快，后续随时可在控制台「设置」页修改）" },
              { value: "custom", label: "自定义调整（逐项修改模式、AI 工具、企业租户域名、端口监听范围）" },
            ],
            "express",
            { summaryLabel: "基础配置" },
          );
          if (pick === "express") {
            chosenSelection = recommended;
            break;
          }
          try {
            chosenSelection = await runCustomCoreForm(io, deps, probe, cfgHint);
            break;
          } catch (e) {
            if (e instanceof SetupBackSignal) continue;
            throw e;
          }
        }
      }

      const saved = saveCoreConfig(cfgFile, deps.rootDir, chosenSelection, existingCfgRaw);
      configCreated = saved.created;
      configChanged = configChanged || saved.changed;
      tuiStep(
        io,
        "ok",
        saved.created ? `已创建 ${cfgFile}（权限 0600）` : `已更新 ${cfgFile}`,
        "进阶配置可在 Web 控制台「设置」页随时热调整",
      );
    } else if (existingCfgParsed) {
      // --yes 模式下沿用已有合法配置
      tuiStep(io, "ok", `沿用已有配置 ${cfgFile}`, `${modeShortLabel(existingCfgParsed)} · 主力 ${existingCfgParsed.roles.brain}`);
    }

    // 加载生效配置
    let cfg = loadConfig(cfgFile);

    // 若用户在依赖缺失阶段选择了「先跳过，仅生成 config.yaml（暂不登录与启动）」，直接清晰收尾退出
    if (depCheck.skippedDeps) {
      tuiOutro(io, "已生成基础配置（暂未执行登录与启动）。安装缺失依赖后重跑 `bin/pa setup` 即可继续完成启动。");
      return {
        configFile: cfgFile,
        configCreated,
        configChanged,
        larkLoggedIn,
        initialized,
        personalWebMode,
        gatewayStarted,
        doctorReady,
        paStarted,
        paRestarted,
        paRunning,
        consoleLinkPrinted,
        entryFlow,
        handshakeSent,
        handshakeVerified,
        contextRefreshed,
      };
    }

    // 步骤 3 & 4：飞书开放平台登录 + 显性 5 事件清单 + 自动初始化看板与知识库
    assertNotCancelled(io);
    const larkRes = await runLarkAuthAndInitFlow(io, deps, cfg, probe, { yes: opts.yes });
    larkLoggedIn = larkRes.larkLoggedIn;
    initialized = larkRes.initialized;

    // 步骤 5：可选增强 — 个人 Web 实时通道（默认只读）
    assertNotCancelled(io);
    const pwRes = await runPersonalWebFlow(io, deps, cfgFile, cfg, childEnv, {
      gatewayConfig: opts.gatewayConfig,
      yes: opts.yes,
    });
    personalWebMode = pwRes.mode;
    if (pwRes.configChanged) configChanged = true;
    if (pwRes.gatewayStarted) gatewayStarted = true;
    cfg = loadConfig(cfgFile);

    // 步骤 6：精简体检、一键启动/重启、可选握手验证与总览
    assertNotCancelled(io);
    const boot = await finalizeBootAndOverview(io, deps, cfgFile, childEnv, {
      configChanged,
      larkLoggedIn,
      initialized,
      gatewayStarted,
      noStart: opts.noStart,
      yes: opts.yes,
    });
    doctorReady = boot.doctorReady;
    paStarted = boot.paStarted;
    paRestarted = boot.paRestarted;
    paRunning = boot.paRunning;
    consoleLinkPrinted = boot.consoleLinkPrinted;
    handshakeSent = boot.handshakeSent;
    handshakeVerified = boot.handshakeVerified;
    contextRefreshed = boot.contextRefreshed;

    return {
      configFile: cfgFile,
      configCreated,
      configChanged,
      larkLoggedIn,
      initialized,
      personalWebMode,
      gatewayStarted,
      doctorReady,
      paStarted,
      paRestarted,
      paRunning,
      consoleLinkPrinted,
      entryFlow,
      handshakeSent,
      handshakeVerified,
      contextRefreshed,
    };
  } catch (e) {
    if (e instanceof SetupCancelledError) {
      tuiOutro(io, "已取消引导。已保存的配置与登录态均已保留，随时重跑 `bin/pa setup` 可从断点继续。");
      e.reported = true;
    }
    throw e;
  } finally {
    if (ownsIo) io.close();
  }
}

export interface PaUpDownOptions {
  configPath?: string;
  gatewayConfig?: string;
  deps?: Partial<SetupDeps>;
  print?: (line: string) => void;
}

export interface PaUpResult {
  gatewayAction: "started" | "already_running" | "external_skipped" | "not_enabled";
  paResult: StartPaDaemonResult;
}

/**
 * `pa up`：一键后台联动启动（若配置启用了本机托管的个人 Web 网关则先启动网关，再启动 Avatar 并打印控制台入口）。
 */
export async function runPaUp(opts: PaUpDownOptions = {}): Promise<PaUpResult> {
  const deps = createDefaultSetupDeps(opts.deps);
  const print = opts.print ?? ((line: string) => console.log(line));
  const cfgFile = path.resolve(expandHome(opts.configPath?.trim() || defaultConfigPath(deps.env)));

  if (!fs.existsSync(cfgFile)) {
    throw new Error(`找不到配置文件 ${cfgFile}。请先运行 \`bin/pa setup\` 完成交互式引导配置与启动。`);
  }

  const cfg = loadConfig(cfgFile);
  const childEnv: NodeJS.ProcessEnv = { ...deps.env, PA_CONFIG: cfgFile };
  const gwMatch = inspectLocalGatewayMatch(cfg, {
    gatewayConfig: opts.gatewayConfig,
    env: childEnv,
    rootDir: deps.rootDir,
  });

  let gatewayAction: PaUpResult["gatewayAction"] = "not_enabled";
  if (gwMatch.enabled) {
    if (gwMatch.isLocalManaged) {
      const gwRes = await runGatewaySubcommand(deps, ["run"], {
        gatewayConfig: gwMatch.gatewayConfigExists || opts.gatewayConfig ? gwMatch.gatewayConfigPath : undefined,
        timeoutMs: 25_000,
      });
      if (gwRes.code !== 0) {
        throw new Error(`启动本机 feishu-gateway 失败：${(gwRes.stderr || gwRes.stdout).trim()}`);
      }
      const already = /无需重复启动|已在.*运行/.test(gwRes.stdout);
      gatewayAction = already ? "already_running" : "started";
      for (const line of gwRes.stdout.trim().split("\n").filter(Boolean)) {
        print(`[gateway] ${line}`);
      }
    } else {
      gatewayAction = "external_skipped";
      print(`ℹ️  检测到外部/独立部署的个人 Web 网关（${gwMatch.endpointLabel}，${gwMatch.reason}），跳过本地网关启动。`);
    }
  }

  const paResult = await deps.startPaDaemon({
    dataDir: cfg.dataDir,
    cliFile: deps.cliFile,
    env: childEnv,
  });

  if (paResult.status === "already_running") {
    const modeDesc =
      paResult.mode === "systemd"
        ? "由 systemd 托管运行中"
        : paResult.mode === "container"
          ? "在容器主进程中运行"
          : paResult.mode === "foreground"
            ? "在前台运行"
            : "在后台运行";
    print(`personal-agent 已${modeDesc}${paResult.pid ? `（PID ${paResult.pid}）` : ""}，无需重复启动。`);
    if (!paResult.mode || paResult.mode === "supervisor") print(`日志文件：${paResult.logFile}`);
    print(formatPaRunningModeHint(paResult.mode));
  } else {
    print(`✅ personal-agent 已在后台常驻启动（PID ${paResult.pid}）`);
    if (paResult.timedOutReady) print("⚠️  守护进程已启动但等待就绪超时，请检查日志确认运行状态。");
    print(`日志文件：${paResult.logFile}`);
    print(`查看日志：tail -f ${paResult.logFile}`);
    print("停止命令：bin/pa down（或单独 bin/pa stop）");
  }

  if (cfg.server.enabled) {
    // pa up 常用于自动化脚本/日志重定向，绝不打印长期主令牌，仅提示访问地址与 bin/pa console
    print("");
    for (const line of formatConsoleHintLines(cfg)) print(line);
  }

  return { gatewayAction, paResult };
}

export interface PaDownResult {
  paStopped: boolean;
  paNotRunning: boolean;
  paError?: string;
  gatewayAction: "stopped" | "not_running" | "external_skipped" | "not_enabled" | "failed";
  gatewayError?: string;
}

/**
 * `pa down`：一键优雅停止（先停 Avatar，仅当 Avatar 已停止或未运行时才顺带停止本机个人 Web 网关；外部网关保持不变）。
 */
export async function runPaDown(opts: PaUpDownOptions = {}): Promise<PaDownResult> {
  const deps = createDefaultSetupDeps(opts.deps);
  const print = opts.print ?? ((line: string) => console.log(line));
  const cfgFile = path.resolve(expandHome(opts.configPath?.trim() || defaultConfigPath(deps.env)));

  if (!fs.existsSync(cfgFile)) {
    throw new Error(`找不到配置文件 ${cfgFile}，尚未初始化。`);
  }

  const cfg = loadConfig(cfgFile);
  const childEnv: NodeJS.ProcessEnv = { ...deps.env, PA_CONFIG: cfgFile };

  let paStopped = false;
  let paNotRunning = false;
  let paError: string | undefined;

  try {
    const res: StopPaDaemonResult = await deps.stopPaDaemon({
      dataDir: cfg.dataDir,
      cliFile: deps.cliFile,
      env: childEnv,
      retireSessions: acpxStepSessionRetirer(cfg),
    });
    if (res.status === "not_running") {
      paNotRunning = true;
      print(`personal-agent 后台进程未在运行（锁文件：${res.lockFile}）`);
    } else {
      paStopped = true;
      print(`✅ personal-agent 后台进程已停止（PID ${res.pid}${res.forced ? "，超时强制终止" : ""}）`);
    }
  } catch (e) {
    paError = errMsg(e);
    print(`⚠️  停止 personal-agent 失败：${paError}`);
  }

  const gwMatch = inspectLocalGatewayMatch(cfg, {
    gatewayConfig: opts.gatewayConfig,
    env: childEnv,
    rootDir: deps.rootDir,
  });

  if (paError) {
    if (gwMatch.enabled && gwMatch.isLocalManaged) {
      print("ℹ️  因 personal-agent 尚未停止，跳过停止本机 feishu-gateway（避免中断运行中服务）。");
    }
    throw new Error(paError);
  }

  let gatewayAction: PaDownResult["gatewayAction"] = "not_enabled";
  let gatewayError: string | undefined;

  if (gwMatch.enabled) {
    if (gwMatch.isLocalManaged) {
      const gwCfgArg = gwMatch.gatewayConfigExists || opts.gatewayConfig ? gwMatch.gatewayConfigPath : undefined;
      const gwStatus = await queryGatewayStatusJson(deps, gwCfgArg);
      const nonSupervisorManaged =
        gwStatus?.daemon_running === true &&
        Boolean(gwStatus.daemon_mode) &&
        gwStatus.daemon_mode !== "supervisor";

      if (nonSupervisorManaged) {
        gatewayAction = "external_skipped";
        print(
          `ℹ️  本机 feishu-gateway 当前以 ${gwStatus.daemon_mode} 模式运行${gwStatus.daemon_pid ? `（PID ${gwStatus.daemon_pid}）` : ""}，已跳过自动停止（${formatGatewayRunningModeHint(gwStatus.daemon_mode)}）。`,
        );
      } else {
        const gwRes = await runGatewaySubcommand(deps, ["stop"], {
          gatewayConfig: gwCfgArg,
          timeoutMs: 35_000,
        });
        if (gwRes.code !== 0) {
          gatewayAction = "failed";
          gatewayError = (gwRes.stderr || gwRes.stdout).trim() || `退出码 ${gwRes.code}`;
          print(`⚠️  停止本机 feishu-gateway 失败：${gatewayError}`);
        } else {
          const notRunning = /未在运行/.test(gwRes.stdout);
          gatewayAction = notRunning ? "not_running" : "stopped";
          for (const line of gwRes.stdout.trim().split("\n").filter(Boolean)) {
            print(`[gateway] ${line}`);
          }
        }
      }
    } else {
      gatewayAction = "external_skipped";
      print(`ℹ️  外部/独立部署的个人 Web 网关（${gwMatch.endpointLabel}）保持不变。`);
    }
  }

  if (gatewayError) {
    throw new Error(gatewayError);
  }

  return { paStopped, paNotRunning, gatewayAction };
}

export interface PaConfigRepairOptions {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  print?: (line: string) => void;
}

export interface PaConfigRepairResult {
  configFile: string;
  backupFile: string;
  changed: boolean;
  moved: string[];
  removed: string[];
  warnings: string[];
}

/**
 * `pa setup repair`：非交互式一键保注释将 v1 / 半迁移 `config.yaml` 迁移到 `config_version: 2`。
 * 迁移结果经 validateConfig + loadConfig 校验后原子落盘，并保留 `.bak` 原文件备份。
 */
export function runPaConfigRepair(opts: PaConfigRepairOptions = {}): PaConfigRepairResult {
  const env = opts.env ?? process.env;
  const print = opts.print ?? ((line: string) => console.log(line));
  const cfgFile = path.resolve(expandHome(opts.configPath?.trim() || defaultConfigPath(env)));
  if (!fs.existsSync(cfgFile)) {
    throw new Error(`找不到配置文件 ${cfgFile}。请先运行 \`bin/pa setup\` 或复制 config.example.yaml`);
  }
  const rawText = fs.readFileSync(cfgFile, "utf8");
  const migrated = migrateConfigYamlToV2(rawText);
  const parsedObj: unknown = YAML.parse(migrated.yaml) ?? {};
  const v = validateConfig(parsedObj);
  if (!v.ok) {
    throw new Error(
      `迁移后的配置文件 ${cfgFile} 仍有校验错误，未修改原文件：\n` +
        v.errors.map((e) => `  - ${e.path || "（根）"}：${e.message}`).join("\n"),
    );
  }

  const backupFile = `${cfgFile}.bak`;
  if (migrated.changed) {
    writeConfigAtomic(cfgFile, migrated.yaml);
    print(`✅ 已完成配置迁移到 config_version: 2（原文件已备份为 ${backupFile}）`);
    for (const m of migrated.moved) print(`  • ${m}`);
    for (const r of migrated.removed) print(`  - 移除废弃字段：${r}`);
    for (const w of migrated.warnings) print(`  ⚠️  ${w}`);
  } else {
    print(`✅ 配置文件 ${cfgFile} 已是有效的 config_version: 2，无需迁移。`);
  }

  return {
    configFile: cfgFile,
    backupFile,
    changed: migrated.changed,
    moved: migrated.moved,
    removed: migrated.removed,
    warnings: migrated.warnings,
  };
}
