import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import YAML, { isMap } from "yaml";
import { createApp, initApp, type App } from "./app.ts";
import { ConfigSchema, ROOT, defaultConfigPath, loadConfig, type Config, type Harness } from "./config.ts";
import { inspectPersonalWebGateway } from "./context/personal-web.ts";
import { runPersonalWebSetup, type PersonalWebSetupOptions, type PersonalWebSetupResult } from "./context/personal-web-setup.ts";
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
import { MIN_LARK_FOR_CARDS, cmpVersion, formatReport, parseLarkAuthStatus, runDoctor, type DoctorOptions, type ParsedLarkAuthStatus } from "./doctor.ts";
import type { DoctorReport } from "./api/types.ts";
import { GatewayConfigSchema, expandHomePath } from "./gateway/config.ts";
import { ENV_NAME_RE, isLoopbackHostname, validateLoopbackGatewayUrl } from "./gateway/protocol.ts";
import { inspectCodexSandbox, resolveBin } from "./harness.ts";
import { consoleBaseUrl, isLoopbackHost, resolveConsoleHost, serverToken, signLoginTicket } from "./server/index.ts";
import { applyConfigYamlPatch, validateConfig, writeConfigAtomic } from "./settings.ts";
import { errMsg, expandHome, registerScrubbedEnvKeys, runProcess, scrubPersonalWebEnv, type ProcResult, type RunOpts } from "./util.ts";

/**
 * 交互式引导启动（`pa setup`）与一键联动启停（`pa up` / `pa down`）。
 *
 * 架构边界：
 *   - 绝不导入 src/gateway/ 公开白名单之外的内部模块；对 feishu-gateway 的 init/login/run/stop/status
 *     全部通过独立子进程执行，既守住独立部署边界，也能兼容 systemd / Docker 跨用户部署。
 *   - 个人 Web 通道在引导中默认保持只读（send_replies: false，绝不搬运 reply_token）。
 *   - 所有配置写入保留 YAML 注释、经 validateConfig 全量校验并原子落盘。
 */

export class SetupCancelledError extends Error {
  constructor(message = "已取消引导配置") {
    super(message);
    this.name = "SetupCancelledError";
  }
}

export interface ChoiceOption<T extends string = string> {
  value: T;
  label: string;
  hint?: string;
}

export interface PromptIO {
  readonly isTTY: boolean;
  /** 若用户在任意时刻（含异步探测间隙）按 Ctrl+C 取消，变为 true */
  readonly cancelled?: boolean;
  print(line?: string): void;
  ask(prompt: string, opts?: { defaultValue?: string; validate?: (value: string) => string | undefined }): Promise<string>;
  confirm(prompt: string, defaultYes?: boolean): Promise<boolean>;
  choose<T extends string>(prompt: string, options: ChoiceOption<T>[], defaultValue?: T): Promise<T>;
  /** 在启动 inheritStdio 交互子进程（如 lark-cli login / feishu-gateway login）前调用，彻底释放 TTY 控制权 */
  suspend(): void;
  close(): void;
}

function assertNotCancelled(io: PromptIO): void {
  if (io.cancelled) throw new SetupCancelledError();
}

/**
 * 基于 Node 内置 node:readline 的零依赖终端交互实现：
 *   - 区分临时 suspend() 与真实流 EOF / Ctrl+C 取消，EOF 后再次提问立刻抛 SetupCancelledError 绝不挂死；
 *   - 真实 TTY 使用 setPrompt(q) + prompt()（且默认 prompt: ""），退格/编辑行不会擦除问题文案；
 *   - 异步间隙按 Ctrl+C 会记录 cancelled=true 并关闭 rl，下一次检查立即退出，绝不静默吞掉。
 */
export function createTerminalPromptIO(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
  isTTY = Boolean((input as NodeJS.ReadStream).isTTY && (output as NodeJS.WriteStream).isTTY),
): PromptIO {
  const isRealTerminal = Boolean((input as NodeJS.ReadStream).isTTY && (output as NodeJS.WriteStream).isTTY);
  let rl: readline.Interface | undefined;
  let eof = false;
  let cancelled = false;
  let suspending = false;
  const pendingLines: string[] = [];
  let waiter: { resolve: (line: string) => void; reject: (err: Error) => void } | undefined;

  const isInputEnded = (): boolean => {
    const s = input as NodeJS.ReadableStream & { readableEnded?: boolean; destroyed?: boolean };
    return Boolean(s.readableEnded || s.destroyed);
  };

  const rejectWaiter = (err: Error) => {
    const w = waiter;
    waiter = undefined;
    w?.reject(err);
  };

  const closeRlOnly = (): void => {
    if (rl) {
      const prev = rl;
      rl = undefined;
      suspending = true;
      try {
        prev.close();
      } finally {
        suspending = false;
      }
    }
    if (typeof (input as NodeJS.ReadStream).pause === "function") {
      (input as NodeJS.ReadStream).pause();
    }
  };

  const ensureRl = (): readline.Interface => {
    if (cancelled) throw new SetupCancelledError();
    if (!rl) {
      if (eof || isInputEnded()) {
        eof = true;
        throw new SetupCancelledError();
      }
      const iface = readline.createInterface({
        input,
        output,
        prompt: "",
        terminal: isRealTerminal,
      });
      iface.on("line", (line) => {
        if (waiter) {
          const w = waiter;
          waiter = undefined;
          w.resolve(line);
        } else {
          pendingLines.push(line);
        }
      });
      iface.on("SIGINT", () => {
        cancelled = true;
        pendingLines.length = 0;
        closeRlOnly();
        rejectWaiter(new SetupCancelledError());
      });
      iface.on("close", () => {
        if (rl === iface) rl = undefined;
        if (!suspending) {
          eof = true;
          rejectWaiter(new SetupCancelledError());
        }
      });
      rl = iface;
    }
    return rl;
  };

  const suspend = (): void => {
    pendingLines.length = 0;
    closeRlOnly();
  };

  const print = (line = ""): void => {
    output.write(`${line}\n`);
  };

  const rawQuestion = async (q: string): Promise<string> => {
    if (cancelled) throw new SetupCancelledError();
    if (pendingLines.length > 0) {
      output.write(`${q}\n`);
      return pendingLines.shift()!;
    }
    if (eof || isInputEnded()) {
      eof = true;
      throw new SetupCancelledError();
    }
    const iface = ensureRl();
    if (isRealTerminal) {
      iface.setPrompt(q);
      iface.prompt();
    } else {
      output.write(q);
    }
    return new Promise<string>((resolve, reject) => {
      waiter = { resolve, reject };
    });
  };

  const ask: PromptIO["ask"] = async (prompt, opts = {}) => {
    const def = opts.defaultValue;
    const suffix = def !== undefined && def !== "" ? ` [默认: ${def}]` : "";
    while (true) {
      const answer = (await rawQuestion(`${prompt}${suffix}: `)).trim();
      const val = answer === "" && def !== undefined ? def : answer;
      const err = opts.validate?.(val);
      if (!err) return val;
      print(`  ⚠️  ${err}`);
    }
  };

  const confirm: PromptIO["confirm"] = async (prompt, defaultYes = true) => {
    const tag = defaultYes ? "[Y/n]" : "[y/N]";
    while (true) {
      const answer = (await rawQuestion(`${prompt} ${tag}: `)).trim().toLowerCase();
      if (answer === "") return defaultYes;
      if (["y", "yes", "是"].includes(answer)) return true;
      if (["n", "no", "否"].includes(answer)) return false;
      print("  ⚠️  请输入 y 或 n（直接回车采用默认选项）");
    }
  };

  const choose: PromptIO["choose"] = async <T extends string>(
    prompt: string,
    options: ChoiceOption<T>[],
    defaultValue?: T,
  ): Promise<T> => {
    if (!options.length) throw new Error("choose 选项不能为空");
    const defIdx = Math.max(
      0,
      defaultValue ? options.findIndex((o) => o.value === defaultValue) : 0,
    );
    print(prompt);
    options.forEach((opt, i) => {
      const mark = i === defIdx ? " (默认)" : "";
      const hint = opt.hint ? ` — ${opt.hint}` : "";
      print(`  ${i + 1}) ${opt.label}${mark}${hint}`);
    });
    while (true) {
      const answer = (await rawQuestion(`请选择 [1-${options.length}，默认 ${defIdx + 1}]: `)).trim();
      if (answer === "") return options[defIdx].value;
      if (/^\d+$/.test(answer)) {
        const idx = Number(answer) - 1;
        if (idx >= 0 && idx < options.length) return options[idx].value;
      }
      const byVal = options.find((o) => o.value === answer);
      if (byVal) return byVal.value;
      print(`  ⚠️  请输入 1 到 ${options.length} 之间的数字`);
    }
  };

  return {
    isTTY,
    get cancelled() {
      return cancelled;
    },
    print,
    ask,
    confirm,
    choose,
    suspend,
    close: suspend,
  };
}

/** 非交互自动采用默认值的 PromptIO（供 `pa setup --yes` 使用）。 */
export function createAutoPromptIO(printFn: (line: string) => void = (line) => console.log(line)): PromptIO {
  return {
    isTTY: false,
    cancelled: false,
    print(line = "") {
      printFn(line);
    },
    async ask(_prompt, opts = {}) {
      const val = opts.defaultValue ?? "";
      const err = opts.validate?.(val);
      if (err) throw new Error(err);
      return val;
    },
    async confirm(_prompt, defaultYes = true) {
      return defaultYes;
    },
    async choose<T extends string>(_prompt: string, options: ChoiceOption<T>[], defaultValue?: T): Promise<T> {
      if (!options.length) throw new Error("choose 选项不能为空");
      const found = defaultValue ? options.find((o) => o.value === defaultValue) : undefined;
      return (found ?? options[0]).value;
    },
    suspend() {
      // no-op
    },
    close() {
      // no-op
    },
  };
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

export function resolveGatewayConfigPath(
  explicit: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  rootDir = ROOT,
): string {
  const raw = explicit?.trim() || env.FEISHU_GW_CONFIG?.trim();
  return raw ? path.resolve(expandHome(raw)) : path.join(rootDir, "gateway.yaml");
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
  /** Avatar 配置是否启用了个人 Web 实时通道（context.enabled && personal_web.enabled） */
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
  const pw = cfg.context.personal_web;
  const cfgSock = pw.gateway_socket.trim();
  const cfgUrl = pw.gateway_url.trim();
  const endpointLabel = cfgSock ? `unix://${path.resolve(expandHome(cfgSock))}` : cfgUrl || "（未配置）";

  if (!cfg.context.enabled || !pw.enabled) {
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

export interface SetupDeps {
  runProc: (cmd: string, args: string[], opts?: RunOpts) => Promise<ProcResult>;
  isBinExecutable: (bin: string) => boolean;
  resolveBin: (bin: string) => string;
  createApp: (cfg: Config) => App;
  initApp: (app: App) => Promise<void>;
  runDoctor: (app: App, opts?: DoctorOptions) => Promise<DoctorReport>;
  runPersonalWebSetup: (app: App, opts?: PersonalWebSetupOptions) => Promise<PersonalWebSetupResult>;
  inspectPersonalWebGateway: typeof inspectPersonalWebGateway;
  startPaDaemon: (opts: { dataDir: string; cliFile: string; env?: NodeJS.ProcessEnv }) => Promise<StartPaDaemonResult>;
  stopPaDaemon: (opts: { dataDir: string; cliFile?: string; env?: NodeJS.ProcessEnv }) => Promise<StopPaDaemonResult>;
  isPaLockHeld: (lockFile: string, env?: NodeJS.ProcessEnv) => boolean;
  readPaLockInfo: (lockFile: string) => PaLockInfo;
  env: NodeJS.ProcessEnv;
  home: string;
  rootDir: string;
  cliFile: string;
  gatewayCliFile: string;
  nodeExecPath: string;
  nodeVersion: string;
  now: () => number;
}

export function createDefaultSetupDeps(overrides: Partial<SetupDeps> = {}): SetupDeps {
  const rootDir = overrides.rootDir ?? ROOT;
  return {
    runProc: runProcess,
    isBinExecutable: defaultIsBinExecutable,
    resolveBin,
    createApp,
    initApp,
    runDoctor,
    runPersonalWebSetup,
    inspectPersonalWebGateway,
    startPaDaemon,
    stopPaDaemon,
    isPaLockHeld,
    readPaLockInfo,
    env: process.env,
    home: os.homedir(),
    rootDir,
    cliFile: path.join(rootDir, "src", "cli.ts"),
    gatewayCliFile: path.join(rootDir, "src", "gateway", "cli.ts"),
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
  opts: { mode?: "full" | "deterministic" | "dispatch_only"; isBinExecutable?: (bin: string) => boolean } = {},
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
    // 若与标准模板内置 acpx 项完全一致（未自定义 model/env/extraArgs/agentCommand），留给下方带友好名称的预设展示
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

const FALLBACK_CONFIG_TEMPLATE = `# personal-agent 配置（由 pa setup 生成，请勿提交到版本库）。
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

dispatch:
  default_harness: claude
  repos: {}

server:
  enabled: true
  host: 0.0.0.0
  port: 7878

context:
  enabled: true
  understand: true
  harness: ""
  personal_web:
    enabled: false
    gateway_socket: ""
    gateway_url: ""
    read_token_env: FEISHU_GW_READ_TOKEN
    reply_token_env: FEISHU_GW_REPLY_TOKEN
    send_replies: false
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

interface CoreConfigSelection {
  mode: "full" | "deterministic" | "dispatch_only";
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
  const rawPw = asPlainObject(rawCtx?.personal_web);
  const customEnvKeys = [rawPw?.read_token_env, rawPw?.reply_token_env].filter(
    (k): k is string => typeof k === "string" && ENV_NAME_RE.test(k.trim()),
  );
  if (customEnvKeys.length) registerScrubbedEnvKeys(customEnvKeys);

  return { bins, lark_web: larkWeb, harnesses, roles, server, context };
}

/**
 * 探测校验失败的已有 config.yaml：
 *   - 空文件与纯注释文件视为可引导初始化/修复，不误报顶层非对象；
 *   - YAML 语法错误或顶层非映射对象标记 unrepairable，供步骤 2 在提问前 fail-fast；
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
  const baseText = created ? readConfigTemplate(rootDir) : existingText;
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
  // 当已有文件校验失败需要修复时，传入空对象强制落盘本次选择的全部核心字段，避免跳过坏值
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

  // 计算是否保留已有自定义的 dispatch.default_harness 与 context.harness（受损文件修复时也从原始对象回读）
  const rawRoles = asPlainObject(rawObj.roles) ?? {};
  const rawDispatch = asPlainObject(rawObj.dispatch) ?? {};
  const rawContext = asPlainObject(rawObj.context) ?? {};
  const oldBrain = curData?.roles.brain ?? (typeof rawRoles.brain === "string" ? rawRoles.brain : undefined);
  const oldDispatchDefault =
    curData?.dispatch.default_harness ?? (typeof rawDispatch.default_harness === "string" ? rawDispatch.default_harness : "");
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

  // 仅在从模板新建且本机无 acpx + 全直连时清理模板占位项，绝不删已有配置文件中的用户定义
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
    understand: selection.mode === "full",
    harness: nextContextHarness,
  };
  if (typeof rawContext.schedule === "string") {
    // 旧版 cron 字符串写法已移除：引导修复时重置为新版分时段默认调度，后续可在控制台热调整
    contextPatch.schedule = { ...DEFAULT_CONTEXT_SCHEDULE };
  }

  const patch: Record<string, unknown> = {
    lark_web: selection.larkWeb,
    roles: {
      brain: selection.brain.name,
      reviewer: selection.reviewer?.name ?? "",
    },
    dispatch: {
      default_harness: nextDispatchDefault,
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

/** 仅当 config.yaml 中显式开启了 personal_web.enabled=true 时关闭它（保注释原子写入）。 */
function disablePersonalWebInConfig(cfgFile: string): boolean {
  const raw = fs.readFileSync(cfgFile, "utf8");
  const doc = YAML.parseDocument(raw);
  if (doc.errors.length) {
    throw new Error(`配置文件 ${cfgFile} 语法错误：${doc.errors.map((e) => e.message).join("；")}`);
  }
  if (doc.getIn(["context", "personal_web", "enabled"]) !== true) return false;
  doc.setIn(["context", "personal_web", "enabled"], false);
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
 * 运行交互式子进程：先释放 readline TTY 控制权，并在子进程执行期间临时在父进程拦截 SIGINT，
 * 避免用户在子进程（如 lark-cli / feishu-gateway login）按 Ctrl+C 时内核同步杀死父进程跳过 finally 清理。
 */
async function runInteractiveProc(
  io: PromptIO,
  deps: SetupDeps,
  cmd: string,
  args: string[],
  opts: Omit<RunOpts, "inheritStdio"> = {},
): Promise<ProcResult & { interrupted: boolean }> {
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

function summarizeExistingConfig(cfg: Config): string[] {
  const modeLabel = !cfg.context.enabled
    ? "仅派单模式"
    : cfg.context.understand
      ? "完整模式（工作上下文 + 派单）"
      : "仅确定性采集（不把消息发给模型）";
  const serverLabel = cfg.server.enabled ? `${cfg.server.host}:${cfg.server.port}` : "已关闭";
  const pwLabel =
    cfg.context.enabled && cfg.context.personal_web.enabled
      ? `已启用（${cfg.context.personal_web.gateway_socket || cfg.context.personal_web.gateway_url}，${cfg.context.personal_web.send_replies ? "含回复" : "只读"}）`
      : "未启用";
  return [
    `  · 使用模式：${modeLabel}`,
    `  · 模型执行者：brain=${cfg.roles.brain}${cfg.roles.reviewer ? `，reviewer=${cfg.roles.reviewer}` : "（不交叉审查）"}`,
    `  · 飞书域名：${cfg.lark_web}`,
    `  · Web 控制台：${serverLabel}`,
    `  · 个人 Web 通道：${pwLabel}`,
  ];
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
}

/**
 * `pa setup` 主流程：逐一引导配置、登录、初始化与可选个人 Web 网关接入，最后一键后台启动并打印控制台链接。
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

  try {
    io.print("🚀 Avatar（personal-agent）引导启动向导");
    io.print("   已完成项会自动跳过，随时按 Ctrl+C 取消。\n");

    // ── 步骤 1/6：环境与依赖探测 ──
    io.print("【1/6】检查本地运行环境与可用工具…");
    let existingCfgRaw: string | undefined;
    let existingCfgParsed: Config | undefined;
    let existingCfgErr: string | undefined;
    let brokenCfg: ReturnType<typeof inspectBrokenConfig> = {};
    if (fs.existsSync(cfgFile)) {
      existingCfgRaw = fs.readFileSync(cfgFile, "utf8");
      try {
        existingCfgParsed = loadConfig(cfgFile);
      } catch (e) {
        // 已有配置文件损坏或不完整时，在步骤 2 中展示原因并引导修复
        existingCfgErr = errMsg(e);
        brokenCfg = inspectBrokenConfig(cfgFile, existingCfgRaw);
      }
    }
    const cfgHint: ConfigHint | undefined = existingCfgParsed ?? brokenCfg.hintConfig;

    const probe = await probeEnvironment(deps, {
      lark: cfgHint?.bins.lark ?? "lark-cli",
      acpx: cfgHint?.bins.acpx ?? "acpx",
    });
    assertNotCancelled(io);

    if (!probe.nodeOk) {
      throw new Error(`当前 Node.js 版本为 ${probe.nodeVersion}，需要 >= 22.13。请先升级 Node 后重跑 \`bin/pa setup\`。`);
    }
    io.print(`  ✅ Node.js ${probe.nodeVersion}`);
    if (probe.larkInstalled) {
      io.print(`  ✅ lark-cli ${probe.larkVersion}${probe.larkSupportsCards ? "" : "（建议升级至 >= 1.0.100 以支持交互卡片）"}`);
    } else {
      io.print("  ⚠️  未检测到 lark-cli（飞书登录与读写必需）。安装命令：npm i -g @larksuite/cli");
    }
    io.print(probe.gitInstalled ? "  ✅ git 可用" : "  ⚠️  未检测到 git（派单功能需要 git）");

    const detectedCliNames = Object.entries(probe.detectedBins)
      .filter(([, ok]) => ok)
      .map(([name]) => name);
    io.print(
      `  ${probe.acpxInstalled || detectedCliNames.length ? "✅" : "⚠️ "} 模型工具：acpx ${probe.acpxInstalled ? "可用" : "未安装"}；本机 CLI：${detectedCliNames.length ? detectedCliNames.join("、") : "未检测到"}`,
    );

    if (!probe.webDistBuilt) {
      const shouldBuild = await io.confirm("  Web 控制台尚未构建（缺少 web/dist），现在执行 `npm run build:web` 吗？", true);
      if (shouldBuild) {
        io.print("  正在构建 Web 控制台…");
        try {
          const buildRes = await runInteractiveProc(io, deps, "npm", ["run", "build:web"], {
            cwd: deps.rootDir,
            timeoutMs: 180_000,
          });
          if (buildRes.interrupted) throw new SetupCancelledError();
          if (buildRes.code === 0) {
            io.print("  ✅ Web 控制台构建完成");
          } else {
            io.print("  ⚠️  Web 控制台构建失败，可稍后手动执行 `npm run build:web`");
          }
        } catch (e) {
          if (e instanceof SetupCancelledError) throw e;
          io.print(`  ⚠️  无法执行 npm 构建（${errMsg(e)}），可稍后手动执行 \`npm run build:web\``);
        }
      }
    } else {
      io.print("  ✅ Web 控制台（web/dist）已就绪");
    }

    // ── 步骤 2/6：基础配置（config.yaml） ──
    assertNotCancelled(io);
    io.print(`\n【2/6】基础配置（${cfgFile}）`);
    let shouldConfigureCore = !existingCfgParsed;
    if (existingCfgParsed) {
      io.print("检测到已有配置文件，当前摘要：");
      for (const line of summarizeExistingConfig(existingCfgParsed)) io.print(line);
      shouldConfigureCore = !(await io.confirm("沿用当前基础配置直接进入下一步吗？", true));
    } else if (existingCfgRaw !== undefined) {
      if (brokenCfg.unrepairable) {
        throw new Error(brokenCfg.reason ?? existingCfgErr ?? `配置文件 ${cfgFile} 无法自动修复，请先修正或移走该文件后重试`);
      }
      io.print(`⚠️  检测到已有 ${cfgFile} 但当前校验未通过，将引导修复核心字段。`);
      const reason = brokenCfg.reason ?? existingCfgErr;
      if (reason) io.print(`  原因：${reason.replace(/\s*\n\s*/g, " ")}`);
      if (brokenCfg.legacySchedule !== undefined) {
        io.print(
          `  ℹ️  检测到旧版 cron 字符串 context.schedule（${JSON.stringify(brokenCfg.legacySchedule)}），保存时将自动更新为新版分时段默认调度（活跃 ${DEFAULT_CONTEXT_SCHEDULE.active_start}–${DEFAULT_CONTEXT_SCHEDULE.active_end} 每 ${DEFAULT_CONTEXT_SCHEDULE.active_interval_min} 分钟、非活跃每 ${DEFAULT_CONTEXT_SCHEDULE.idle_interval_min} 分钟）。`,
        );
      }
      shouldConfigureCore = true;
    }

    if (shouldConfigureCore) {
      const defaultMode: CoreConfigSelection["mode"] =
        cfgHint?.context?.enabled === false
          ? "dispatch_only"
          : cfgHint?.context?.understand === false
            ? "deterministic"
            : "full";
      const mode = await io.choose<CoreConfigSelection["mode"]>(
        "1) 选择工作模式：",
        [
          { value: "full", label: "完整模式（工作上下文 + 派单）", hint: "自动识别事项/冲突/草稿，并支持派单" },
          { value: "deterministic", label: "仅确定性采集（不发消息给模型）", hint: "只采集 Meego / 飞书任务 / 日历" },
          { value: "dispatch_only", label: "仅派单模式", hint: "关闭工作上下文，只做看板派单与交付" },
        ],
        defaultMode,
      );

      const harnessCandidates = buildHarnessCandidates(probe, cfgHint?.harnesses, {
        mode,
        isBinExecutable: deps.isBinExecutable,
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
      const preferredBrain = existingBrain && existingBrainOk ? existingBrain : harnessCandidates[0].name;

      const brainName = await io.choose(
        "2) 选择主模型执行者（roles.brain）：",
        harnessCandidates.map((c) => ({ value: c.name, label: c.label, hint: c.hint })),
        preferredBrain,
      );
      const brainOpt = harnessCandidates.find((c) => c.name === brainName) ?? harnessCandidates[0];
      if (!brainOpt.supportsDispatch && mode !== "deterministic") {
        const sbHint =
          brainOpt.harness.type === "codex-exec" && inspectCodexSandbox(brainOpt.harness).explicitInArgs
            ? "如需派单与完整工具请移除 extraArgs 中的只读沙箱参数并设置 sandbox: danger-full-access。"
            : "如需派单与完整工具请在 config.yaml 设置 sandbox: danger-full-access。";
        io.print(`  ℹ️  提示：所选执行者为只读沙箱（codex-exec read-only），可用于工作上下文理解，但不能执行需要写代码的派单；${sbHint}`);
      }

      let reviewerOpt: DetectedHarnessOption | undefined;
      const existingReviewer = cfgHint?.roles?.reviewer;
      const reviewerCandidates = harnessCandidates.filter(
        (c) => c.name !== brainOpt.name && (c.detected || !c.requiresAcpx || probe.acpxInstalled || c.name === existingReviewer),
      );
      if (reviewerCandidates.length > 0) {
        const defaultReviewer =
          existingReviewer && reviewerCandidates.some((c) => c.name === existingReviewer) ? existingReviewer : "";
        const reviewerChoice = await io.choose(
          "   选择派单交叉审查者（roles.reviewer，可选）：",
          [
            { value: "", label: "暂不配置交叉审查（留空）" },
            ...reviewerCandidates.map((c) => ({ value: c.name, label: c.label, hint: c.hint })),
          ],
          defaultReviewer,
        );
        if (reviewerChoice) {
          reviewerOpt = reviewerCandidates.find((c) => c.name === reviewerChoice);
        }
      }

      const larkWeb = await io.ask("3) 飞书网页域名（企业租户填 https://<租户>.feishu.cn）", {
        defaultValue: cfgHint?.lark_web ?? "https://feishu.cn",
        validate: validateHttpUrl,
      });

      const serverPort = cfgHint?.server?.port ?? 7878;
      const existingHost = cfgHint?.server?.host.trim() ?? "";
      const hasCustomHost = Boolean(
        cfgHint?.server?.enabled && existingHost && existingHost !== "0.0.0.0" && existingHost !== "127.0.0.1",
      );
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
      const defaultServerMode: "keep" | "lan" | "local" | "off" = cfgHint?.server
        ? !cfgHint.server.enabled
          ? "off"
          : hasCustomHost
            ? "keep"
            : existingHost === "127.0.0.1"
              ? "local"
              : "lan"
        : "lan";
      const serverMode = await io.choose<"keep" | "lan" | "local" | "off">(
        "4) Web 控制台监听范围：",
        serverOptions,
        defaultServerMode,
      );

      const saved = saveCoreConfig(
        cfgFile,
        deps.rootDir,
        {
          mode,
          brain: brainOpt,
          reviewer: reviewerOpt,
          larkWeb: larkWeb.replace(/\/+$/, ""),
          serverEnabled: serverMode !== "off",
          serverHost:
            serverMode === "off" || serverMode === "keep" ? undefined : serverMode === "local" ? "127.0.0.1" : "0.0.0.0",
          serverPort,
          pruneUnusedAcpxPlaceholders: !probe.acpxInstalled && !brainOpt.requiresAcpx && !reviewerOpt?.requiresAcpx,
        },
        existingCfgRaw,
      );
      configCreated = saved.created;
      configChanged = configChanged || saved.changed;
      io.print(
        saved.created
          ? `  ✅ 已创建 ${cfgFile}（权限 0600，进阶配置可在 Web 控制台「设置」页调整）`
          : saved.changed
            ? `  ✅ 已更新 ${cfgFile}（保留原有注释，原文件备份为 .bak）`
            : `  ✅ ${cfgFile} 无变化`,
      );
    }

    // 加载生效配置
    let cfg = loadConfig(cfgFile);
    const childEnv: NodeJS.ProcessEnv = { ...deps.env, PA_CONFIG: cfgFile };

    // ── 步骤 3/6：飞书开放平台登录（lark-cli） ──
    assertNotCancelled(io);
    io.print("\n【3/6】检查飞书开放平台登录（lark-cli）");
    if (!probe.larkInstalled) {
      io.print("  ⚠️  未检测到 lark-cli，跳过登录；请先安装 `npm i -g @larksuite/cli` 后重跑 `bin/pa setup`。");
    } else {
      let auth = await checkLarkAuth(deps, cfg);
      assertNotCancelled(io);
      if (auth.status === "ok" || auth.status === "warn") {
        larkLoggedIn = true;
        io.print(`  ${auth.status === "ok" ? "✅" : "⚠️ "} ${auth.detail}`);
        if (auth.expiringSoon && (await io.confirm("  登录即将过期，现在重新授权刷新吗？", false))) {
          const r = await runInteractiveProc(io, deps, deps.resolveBin(cfg.bins.lark), ["auth", "login", "--recommend"], {
            cwd: cfg.dataDir,
          });
          if (r.interrupted) throw new SetupCancelledError();
          auth = await checkLarkAuth(deps, cfg);
          larkLoggedIn = auth.status !== "fail";
        }
      } else {
        io.print(`  ℹ️  当前未完成飞书登录（${auth.detail}）`);
        if (opts.yes) {
          io.print("  ⚠️  --yes 模式下跳过交互式浏览器登录，请手动运行 `lark-cli config init --new` 与 `lark-cli auth login --recommend`。");
        } else {
          if (await io.confirm("  是否需要初始化飞书自建应用（lark-cli config init --new）？", auth.needsConfigInit)) {
            io.print("  即将启动 `lark-cli config init --new`，请按提示在浏览器完成应用配置…");
            const rInit = await runInteractiveProc(io, deps, deps.resolveBin(cfg.bins.lark), ["config", "init", "--new"], {
              cwd: cfg.dataDir,
            });
            if (rInit.interrupted) throw new SetupCancelledError();
            if (rInit.code !== 0) io.print(`  ⚠️  lark-cli config init 退出码 ${rInit.code}`);
            io.print(
              "  📌 提醒：请在飞书开发者后台开启「刷新 user_access_token」并在「事件与回调 → 长连接」订阅事件后发布应用版本。",
            );
          }
          if (await io.confirm("  现在执行 `lark-cli auth login --recommend` 完成飞书登录吗？", true)) {
            const rLogin = await runInteractiveProc(io, deps, deps.resolveBin(cfg.bins.lark), ["auth", "login", "--recommend"], {
              cwd: cfg.dataDir,
            });
            if (rLogin.interrupted) throw new SetupCancelledError();
            if (rLogin.code !== 0) io.print(`  ⚠️  lark-cli auth login 退出码 ${rLogin.code}`);
            auth = await checkLarkAuth(deps, cfg);
            larkLoggedIn = auth.status !== "fail";
            io.print(larkLoggedIn ? `  ✅ 飞书登录成功：${auth.detail}` : `  ⚠️  仍未检测到有效登录（${auth.detail}），可稍后重跑 \`bin/pa setup\``);
          }
        }
      }
    }

    // ── 步骤 4/6：初始化飞书看板与知识库（pa init） ──
    assertNotCancelled(io);
    io.print("\n【4/6】检查飞书「Agent 看板」与「个人知识库」初始化");
    {
      const app = deps.createApp(cfg);
      try {
        const hasOwner = Boolean(app.cfg.owner.open_id);
        const hasBoard = Boolean(app.store.get("board.tasklist")) && app.board.isInitialized();
        const hasKb = !app.cfg.kb.enabled || Boolean(app.store.get("kb.space"));
        if (hasOwner && hasBoard && hasKb) {
          initialized = true;
          io.print(`  ✅ 已完成初始化（主人：${app.cfg.owner.open_id}，看板：${app.store.get("board.tasklist")}）`);
        } else if (!larkLoggedIn) {
          io.print("  ⏭️  飞书尚未登录，暂跳过初始化（完成登录后运行 `bin/pa init` 或重跑 `bin/pa setup` 即可）");
        } else {
          io.print("  正在自动初始化主人身份、Agent 看板与个人知识库…");
          try {
            await deps.initApp(app);
            initialized = true;
            io.print(`  ✅ 初始化完成（主人：${app.cfg.owner.open_id}，看板：${app.store.get("board.tasklist")}）`);
          } catch (e) {
            io.print(`  ⚠️  初始化失败：${errMsg(e)}（可修复后运行 \`bin/pa init\` 或重跑 \`bin/pa setup\`）`);
          }
        }
      } finally {
        app.store.db.close();
      }
    }

    // ── 步骤 5/6：个人 Web 实时通道（可选，默认只读） ──
    assertNotCancelled(io);
    io.print("\n【5/6】个人 Web 实时通道（可选，默认只读）");
    if (!cfg.context.enabled) {
      personalWebMode = "skipped";
      io.print("  ⏭️  当前未启用工作上下文（context.enabled=false），跳过个人 Web 通道。");
    } else {
      const app = deps.createApp(cfg);
      try {
        const currentlyEnabled = cfg.context.personal_web.enabled;
        let currentHealthy = false;
        if (currentlyEnabled) {
          try {
            const inspected = await deps.inspectPersonalWebGateway(app, { env: childEnv, timeoutMs: 3_000 });
            currentHealthy = inspected.personalWeb.status === "ok";
            io.print(`  当前状态：${currentHealthy ? "✅" : "⚠️ "} ${inspected.personalWeb.detail}`);
          } catch (e) {
            io.print(`  当前状态：⚠️  探测失败（${errMsg(e)}）`);
          }
        } else {
          io.print("  说明：启用后可通过独立网关 feishu-gateway 接收任意群 @我 与私聊的秒级推送；本引导默认只读（不开启发回复）。");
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
          { value: "off", label: "暂不启用个人 Web 通道", hint: "仅用定时采集 + 开放平台长连接事件" },
          { value: "local", label: "本机一键初始化、扫码并后台启动 feishu-gateway（默认只读）", hint: "适合个人开发机快速上手" },
          { value: "external", label: "接入已部署的独立网关（systemd / Docker，默认只读）", hint: "推荐用于跨 OS 用户隔离部署" },
        );

        const defaultPwChoice: "keep" | "off" | "local" | "external" = currentlyEnabled ? "keep" : "off";
        let pwDone = false;
        while (!pwDone) {
          assertNotCancelled(io);
          const pwChoice = await io.choose("选择个人 Web 通道方案：", pwOptions, defaultPwChoice);
          personalWebMode = pwChoice;

          try {
            if (pwChoice === "off") {
              if (disablePersonalWebInConfig(cfgFile)) {
                configChanged = true;
                io.print("  ✅ 已在 config.yaml 关闭 context.personal_web.enabled");
              } else {
                io.print("  ✅ 个人 Web 通道保持关闭");
              }
              pwDone = true;
            } else if (pwChoice === "keep") {
              io.print("  ✅ 沿用当前个人 Web 网关配置");
              pwDone = true;
            } else if (pwChoice === "local") {
              io.print("  ℹ️  边界提示：本机同 OS 用户托管模式便于快速上手；如需防止派单 worker 接触网关令牌，生产请改用 deploy/feishu-gateway.service 或 Docker 隔离部署。");
              // 显式解析本机 gateway.yaml 路径，确保当原 config.yaml 曾指向外部网关时能明确切换回本机网关
              const localGwCfg = resolveGatewayConfigPath(opts.gatewayConfig, deps.env, deps.rootDir);
              io.print("  1/4 初始化网关配置、0600 密钥（gw.key）与双令牌…");
              const initRes = await runGatewaySubcommand(deps, ["init"], { gatewayConfig: localGwCfg, timeoutMs: 15_000 });
              if (initRes.code !== 0) {
                throw new Error(`feishu-gateway init 失败：${(initRes.stderr || initRes.stdout).trim()}`);
              }

              const gwStatusBefore = await queryGatewayStatusJson(deps, localGwCfg);
              if (gwStatusBefore?.logged_in) {
                io.print(`  2/4 ✅ 网关已登录（${gwStatusBefore.owner_name || gwStatusBefore.owner_id}），跳过扫码`);
              } else if (opts.yes) {
                io.print("  2/4 ⚠️  网关尚未扫码登录（--yes 模式下跳过交互扫码，请稍后运行 `bin/feishu-gateway login`）");
              } else {
                io.print("  2/4 即将展示飞书登录二维码，请使用本人飞书 App 扫码确认…");
                const loginRes = await runGatewaySubcommand(deps, ["login"], {
                  gatewayConfig: localGwCfg,
                  interactiveIo: io,
                });
                if (loginRes.interrupted) throw new SetupCancelledError();
                if (loginRes.code !== 0) {
                  io.print("  ⚠️  网关扫码登录未完成，可稍后运行 `bin/feishu-gateway login` 补登");
                }
              }

              io.print("  3/4 后台常驻启动 feishu-gateway…");
              const runRes = await runGatewaySubcommand(deps, ["run"], { gatewayConfig: localGwCfg, timeoutMs: 25_000 });
              if (runRes.code !== 0) {
                throw new Error(`feishu-gateway run 启动失败：${(runRes.stderr || runRes.stdout).trim()}`);
              }
              gatewayStarted = true;
              const runLine = runRes.stdout
                .trim()
                .split("\n")
                .find((l) => l.trim().length > 0);
              if (runLine) io.print(`      ${runLine}`);

              io.print("  4/4 同步只读令牌到 gateway.env（0600）并更新 config.yaml…");
              const setupRes = await deps.runPersonalWebSetup(app, {
                gatewayConfig: localGwCfg,
                noReply: true,
                env: childEnv,
              });
              if (setupRes.configChanged) configChanged = true;
              io.print(`  ✅ 个人 Web 网关只读接入完成（${setupRes.endpointLabel}，凭据：${setupRes.envFile}）`);
              for (const w of setupRes.warnings) io.print(`  ⚠️  ${w}`);
              pwDone = true;
            } else if (pwChoice === "external") {
              const transport = await io.choose<"socket" | "url">(
                "  选择外部网关连接方式：",
                [
                  { value: "socket", label: "Unix Domain Socket（推荐）", hint: "例如 /run/feishu-gateway/gateway.sock" },
                  { value: "url", label: "本机回环 HTTP URL", hint: "例如 http://127.0.0.1:7879" },
                ],
                "socket",
              );
              let socket: string | undefined;
              let url: string | undefined;
              if (transport === "socket") {
                socket = await io.ask("  网关 Socket 路径", {
                  defaultValue: cfg.context.personal_web.gateway_socket || "/run/feishu-gateway/gateway.sock",
                  validate: (v) => (v.trim() ? undefined : "Socket 路径不能为空"),
                });
              } else {
                url = await io.ask("  网关回环 HTTP 地址", {
                  defaultValue: cfg.context.personal_web.gateway_url || "http://127.0.0.1:7879",
                  validate: validateLoopbackUrlInput,
                });
              }
              const readTokenFile = (
                await io.ask("  只读令牌文件路径（如 /etc/feishu-gateway/secrets/read-token，留空沿用环境变量或已有凭据）", {
                  defaultValue: "",
                })
              ).trim();

              const setupRes = await deps.runPersonalWebSetup(app, {
                socket,
                url,
                readTokenFile: readTokenFile || undefined,
                noReply: true,
                env: childEnv,
              });
              if (setupRes.configChanged) configChanged = true;
              io.print(`  ✅ 外部个人 Web 网关只读接入完成（${setupRes.endpointLabel}）`);
              for (const w of setupRes.warnings) io.print(`  ⚠️  ${w}`);
              pwDone = true;
            }
          } catch (e) {
            if (e instanceof SetupCancelledError) throw e;
            io.print(`  ⚠️  个人 Web 网关配置失败：${errMsg(e)}`);
            if (opts.yes || !(await io.confirm("  是否重新选择个人 Web 网关方案？（选 n 将跳过此步继续）", false))) {
              personalWebMode = "skipped";
              pwDone = true;
            }
          }
        }
      } finally {
        app.store.db.close();
      }
    }

    // ── 步骤 6/6：最终体检、一键启动与输出直达入口 ──
    assertNotCancelled(io);
    io.print("\n【6/6】运行最终体检与启动检查…");
    cfg = loadConfig(cfgFile);
    let consoleLines: string[] = [];
    {
      const app = deps.createApp(cfg);
      try {
        const report = await deps.runDoctor(app, { env: childEnv, home: deps.home, now: deps.now });
        assertNotCancelled(io);
        doctorReady = report.ready;
        io.print(formatReport(report));
        if (cfg.server.enabled) {
          // 交互终端输出短期签名票据（15 分钟有效，不暴露长期主令牌）；--yes 非交互模式不打印任何凭据 URL
          consoleLines =
            io.isTTY && !opts.yes
              ? formatConsoleLinkLines(app, { authMode: "ticket", now: deps.now() })
              : formatConsoleHintLines(cfg);
        }
      } finally {
        app.store.db.close();
      }
    }

    if (opts.noStart) {
      const daemonPaths = resolvePaDaemonPaths(cfg.dataDir, childEnv);
      const alreadyHeld = deps.isPaLockHeld(daemonPaths.lockFile, childEnv);
      const lockInfo = alreadyHeld ? deps.readPaLockInfo(daemonPaths.lockFile) : {};
      io.print("\n已完成引导配置（因指定 `--no-start` 暂未启动或重启后台进程）。");
      if (alreadyHeld) {
        paRunning = true;
        if (configChanged) {
          io.print(
            `⚠️  检测到 personal-agent 当前正在运行${lockInfo.pid ? `（PID ${lockInfo.pid}）` : ""}且配置已变更，需重启使新配置生效：${formatPaRestartHint(lockInfo.mode)}`,
          );
        } else {
          io.print(`ℹ️  personal-agent 当前已在运行${lockInfo.pid ? `（PID ${lockInfo.pid}）` : ""}，配置无变化。`);
        }
      } else {
        io.print("后续一键启动：bin/pa up");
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
      };
    }

    let shouldStartPa = doctorReady;
    if (!doctorReady) {
      if (opts.yes) {
        io.print("\n⚠️  存在未通过的体检项，--yes 模式下暂不强制启动；修完上述问题后运行 `bin/pa up` 即可启动。");
        shouldStartPa = false;
      } else {
        shouldStartPa = await io.confirm("\n体检仍有未通过项，是否仍尝试启动 personal-agent 后台进程？", false);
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
        if (configChanged) {
          if (!lockInfo.mode || lockInfo.mode === "supervisor") {
            const doRestart = await io.confirm("检测到 personal-agent 已在后台运行且配置已更新，现在重启使其生效吗？", true);
            if (doRestart) {
              await deps.stopPaDaemon({ dataDir: cfg.dataDir, cliFile: deps.cliFile, env: childEnv });
              const started = await deps.startPaDaemon({ dataDir: cfg.dataDir, cliFile: deps.cliFile, env: childEnv });
              paRestarted = true;
              paStarted = started.status === "started";
              daemonPid = started.pid;
              daemonLogFile = started.logFile;
              io.print(`✅ personal-agent 已重启${started.pid ? `（PID ${started.pid}）` : ""}`);
              if (started.status === "started" && started.timedOutReady) {
                io.print("⚠️  守护进程已启动但等待就绪超时，请检查日志确认运行状态。");
              }
            }
          } else {
            io.print(`ℹ️  personal-agent 当前处于 ${lockInfo.mode} 模式，配置改动需按以下方式重启生效：`);
            io.print(`   ${formatPaRunningModeHint(lockInfo.mode)}`);
          }
        } else {
          io.print(`✅ personal-agent 已在运行${daemonPid ? `（PID ${daemonPid}）` : ""}，无需重复启动。`);
        }
      } else {
        const started = await deps.startPaDaemon({ dataDir: cfg.dataDir, cliFile: deps.cliFile, env: childEnv });
        paRunning = true;
        daemonPid = started.pid;
        daemonLogFile = started.logFile;
        if (started.status === "started") {
          paStarted = true;
          io.print(`✅ personal-agent 已在后台常驻启动（PID ${started.pid}）`);
          if (started.timedOutReady) {
            io.print("⚠️  守护进程已启动但等待就绪超时，请检查日志确认运行状态。");
          }
        } else {
          io.print(`✅ personal-agent 已在运行${started.pid ? `（PID ${started.pid}）` : ""}`);
        }
      }
    }

    io.print("\n================ 启动总览 ================");
    if (cfg.context.enabled && cfg.context.personal_web.enabled) {
      const pwEndpoint = cfg.context.personal_web.gateway_socket || cfg.context.personal_web.gateway_url;
      const pwModeText = cfg.context.personal_web.send_replies ? "含回复" : "只读";
      io.print(`个人 Web 网关：${pwEndpoint}（${pwModeText}）`);
    } else if (gatewayStarted) {
      io.print("个人 Web 网关：本机 feishu-gateway 已启动，但尚未接入 config.yaml（可运行 `bin/pa context web-setup` 接入）");
    }
    if (paRunning) {
      io.print(`Avatar 守护进程：运行中${daemonPid ? `（PID ${daemonPid}）` : ""}`);
      if (daemonLogFile) io.print(`运行日志：${daemonLogFile}`);
      if (consoleLines.length) {
        io.print("");
        for (const line of consoleLines) io.print(line);
        consoleLinkPrinted = true;
      }
    } else {
      io.print("Avatar 守护进程：未启动（修完问题后执行 `bin/pa up` 启动，届时用 `bin/pa console` 获取控制台链接）");
    }
    io.print("\n常用命令：");
    io.print("  bin/pa up       # 一键后台启动（若启用本机网关会一并拉起）");
    io.print("  bin/pa down     # 一键优雅停止");
    io.print("  bin/pa console  # 随时重新打印 Web 控制台登录链接");
    io.print("  bin/pa setup    # 重新运行本引导（随时调整基础配置或网关）");
    io.print("提示：仓库别名、交付平台、预算与免打扰等进阶项可直接在 Web 控制台「设置」页配置。");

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
    };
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
