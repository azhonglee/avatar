import { spawn, spawnSync, type ChildProcess, type SpawnOptions, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from "node:child_process";
import os from "node:os";
import path from "node:path";

/** JSON 行日志，交给 systemd/journald 或重定向文件收集。 */
export function log(level: "info" | "warn" | "error", msg: string, extra: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...extra });
  (level === "error" ? process.stderr : process.stdout).write(line + "\n");
}

export function expandHome(p: string): string {
  return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max) + `\n…（已截断，原长 ${s.length} 字符）`;
}

/** 单行紧凑截断：压平空白并在超长时仅追加单个省略号，避免列表项折行或短字段越截越长。 */
export function truncateLine(s: string, max: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  if (max <= 1) return flat.slice(0, Math.max(0, max));
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** 把 {{name}} 替换为 vars.name。 */
export function render(tpl: string, vars: Record<string, string>): string {
  return tpl.replace(/\{\{(\w+)\}\}/g, (_, k: string) => vars[k] ?? "");
}

/** 带时区偏移的 ISO 时间，lark-cli 的 --start/--end 需要这种格式。 */
export function isoWithOffset(d: Date): string {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const pad = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, "0");
  const local = new Date(d.getTime() + off * 60_000).toISOString().slice(0, 19);
  return `${local}${sign}${pad(off / 60)}:${pad(off % 60)}`;
}

/** 在任意嵌套对象中找第一个名为 key 的字段（飞书各接口返回结构不完全一致，按字段名取更稳）。 */
export function deepFind(obj: unknown, key: string): unknown {
  if (obj === null || typeof obj !== "object") return undefined;
  if (!Array.isArray(obj) && key in (obj as Record<string, unknown>)) return (obj as Record<string, unknown>)[key];
  for (const v of Object.values(obj as Record<string, unknown>)) {
    const found = deepFind(v, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** 找第一个“元素都含有 key 字段”的数组，例如消息列表（message_id）、任务列表（guid）。 */
export function findItems(obj: unknown, key: string): Record<string, unknown>[] {
  if (obj === null || typeof obj !== "object") return [];
  if (Array.isArray(obj)) {
    if (obj.length > 0 && obj.every((x) => x && typeof x === "object" && key in x)) return obj as Record<string, unknown>[];
    for (const x of obj) {
      const r = findItems(x, key);
      if (r.length) return r;
    }
    return [];
  }
  for (const v of Object.values(obj as Record<string, unknown>)) {
    const r = findItems(v, key);
    if (r.length) return r;
  }
  return [];
}

export interface ProcResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** 本进程启动的、以独立进程组运行的子进程（harness）。退出时一并结束，避免孤儿进程继续改 worktree。 */
const liveGroups = new Set<number>();
process.on("exit", () => {
  for (const pgid of liveGroups) killGroup(pgid, "SIGTERM");
});

/** 给整个进程组发信号（acpx 会再起 agent 子进程，只杀 acpx 不够）。 */
export function killGroup(pgid: number, sig: NodeJS.Signals): boolean {
  try {
    process.kill(-pgid, sig);
    return true;
  } catch {
    return false;
  }
}

/** 进程是否还活着（EPERM 说明存在但不属于我们，也算活着）。 */
export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface RunOpts {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  /** 用已打开的文件描述符（或 "ignore"）作为 stdin（普通文件 FD 或 /dev/null，避免部分程序拒绝 Node spawn 的 Unix socketpair） */
  stdinFd?: number | "ignore";
  /** 直接继承当前终端 stdio（仅用于交互式 CLI 登录/扫码/构建，仍默认剥离个人 Web 凭据环境变量） */
  inheritStdio?: boolean;
  timeoutMs?: number;
  /** 以独立进程组运行：超时/中止时结束整个进程组，崩溃后也能按 pgid 清理。 */
  group?: boolean;
  /** 子进程启动后回调（pid；group 模式下即 pgid），用于持久化以便崩溃恢复时清理。 */
  onSpawn?: (pid: number) => void;
  /** 中止：结束子进程（group 模式下结束整个进程组）。 */
  signal?: AbortSignal;
}

const extraScrubEnvKeys = new Set<string>();
const scrubKeyListeners = new Set<(keys: Iterable<string>) => void>();

/** 订阅动态敏感环境变量登记（用于将宿主 loadConfig/setup 登记的 *_token_env 扇出到各独立子包，防单例分裂）。 */
export function onScrubbedEnvKeysRegistered(cb: (keys: Iterable<string>) => void): () => void {
  scrubKeyListeners.add(cb);
  if (extraScrubEnvKeys.size > 0) cb([...extraScrubEnvKeys]);
  return () => {
    scrubKeyListeners.delete(cb);
  };
}

/** 登记当前配置使用的网关令牌等敏感环境变量名，确保所有子进程一律剥离。 */
export function registerScrubbedEnvKeys(keys: Iterable<string>): void {
  const added: string[] = [];
  for (const k of keys) {
    const trimmed = k.trim();
    if (trimmed) {
      extraScrubEnvKeys.add(trimmed);
      added.push(trimmed);
    }
  }
  if (added.length) {
    for (const cb of scrubKeyListeners) cb(added);
  }
}

/**
 * 去掉个人 Web 凭据与网关令牌相关变量（密钥、密文路径、网关读写令牌、systemd 凭据目录），
 * 子进程一律默认不继承：校验命令、git hooks、harness 等都会执行仓库里的代码。
 */
export function scrubPersonalWebEnv(base: NodeJS.ProcessEnv, extraKeys?: Iterable<string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...base };
  delete out.PA_FEISHU_WEB_KEY;
  delete out.PA_FEISHU_WEB_CRED_FILE;
  delete out.PA_LOCK;
  delete out.PA_LOG;
  delete out.PA_LOG_MAX_BYTES;
  delete out.PA_DAEMON_READY_FD;
  delete out.PA_RESTART_DELAY_MS;
  delete out.FEISHU_GW_KEY;
  delete out.FEISHU_GW_CRED_FILE;
  delete out.FEISHU_GW_CONFIG;
  delete out.FEISHU_GW_READ_TOKEN;
  delete out.FEISHU_GW_REPLY_TOKEN;
  delete out.FEISHU_GW_LOCK;
  delete out.FEISHU_GW_LOG;
  delete out.FEISHU_GW_LOG_MAX_BYTES;
  delete out.FEISHU_GW_DAEMON_READY_FD;
  delete out.FEISHU_GW_RESTART_DELAY_MS;
  delete out.FEISHU_CONFIG;
  delete out.CONTEXT_CONFIG;
  delete out.CONTEXT_HTTP_TOKEN;
  delete out.LLM_WIKI_API_TOKEN;
  delete out.WORKFLOW_CONFIG;
  delete out.WORKFLOW_HTTP_TOKEN;
  delete out.CREDENTIALS_DIRECTORY;
  for (const k of extraScrubEnvKeys) delete out[k];
  if (extraKeys) {
    for (const k of extraKeys) {
      const trimmed = k.trim();
      if (trimmed) delete out[trimmed];
    }
  }
  return out;
}

/** 运行子进程并收集输出；超时或中止时先 SIGTERM，10 秒后 SIGKILL。默认环境已去掉个人 Web 凭据变量。 */
export function runProcess(cmd: string, args: string[], opts: RunOpts = {}): Promise<ProcResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? scrubPersonalWebEnv(process.env),
      stdio: opts.inheritStdio ? "inherit" : [opts.stdinFd ?? "pipe", "pipe", "pipe"],
      detached: !!opts.group,
    });
    const pid = child.pid;
    if (opts.group && pid) liveGroups.add(pid);
    if (pid) opts.onSpawn?.(pid);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let killer: NodeJS.Timeout | undefined;
    const kill = (sig: NodeJS.Signals) => {
      if (opts.group && pid) killGroup(pid, sig);
      else child.kill(sig);
    };
    const stop = () => {
      kill("SIGTERM");
      killer ??= setTimeout(() => kill("SIGKILL"), 10_000);
    };
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          stop();
        }, opts.timeoutMs)
      : undefined;
    const onAbort = () => stop();
    if (opts.signal?.aborted) stop();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", (e) => {
      if (pid) liveGroups.delete(pid);
      reject(e);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (killer) clearTimeout(killer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (pid) liveGroups.delete(pid);
      resolve({ code: code ?? -1, stdout, stderr, timedOut });
    });
    if (child.stdin) {
      // 子进程可能不读 stdin 就先退出（如 git），此时写入会 EPIPE；忽略它，结果以退出码为准
      child.stdin.on("error", () => undefined);
      if (opts.input) child.stdin.end(opts.input);
      else child.stdin.end();
    }
  });
}

/**
 * 显式豁免的子进程启动入口：仅供 Avatar 自身守护进程管理（src/daemon.ts）拉起自身 supervisor / worker / flock 锁进程。
 * - 默认同样以 scrubPersonalWebEnv(process.env) 剥离敏感环境变量；
 * - 仅当 preserveHostEnv: true（自拉起 pa supervisor/worker 需要保留 PA_CONFIG、网关只读令牌等宿主配置）时保留调用方传入的完整 env。
 * 严禁用于执行外部仓库代码、git hooks、校验命令或 harness。
 */
export function spawnDaemonProcess(
  cmd: string,
  args: string[],
  opts: Omit<SpawnOptions, "env"> & { env?: NodeJS.ProcessEnv; preserveHostEnv?: boolean } = {},
): ChildProcess {
  const { env, preserveHostEnv, ...rest } = opts;
  const finalEnv = preserveHostEnv ? (env ?? { ...process.env }) : scrubPersonalWebEnv(env ?? process.env);
  return spawn(cmd, args, { ...rest, env: finalEnv });
}

/**
 * 显式豁免的同步探测入口：仅供 src/daemon.ts 执行短期 flock 状态探测，强制剥离所有敏感环境变量。
 */
export function spawnDaemonProbeSync(
  cmd: string,
  args: string[],
  opts: Omit<SpawnSyncOptionsWithStringEncoding, "env" | "encoding"> & { env?: NodeJS.ProcessEnv } = {},
): SpawnSyncReturns<string> {
  const { env, ...rest } = opts;
  return spawnSync(cmd, args, {
    ...rest,
    env: scrubPersonalWebEnv(env ?? process.env),
    encoding: "utf8",
  });
}

const LLM_WIKI_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const LLM_WIKI_SAFE_SEGMENT_RE = /^[A-Za-z0-9\u4e00-\u9fff._-]+$/;

/** 校验 LLM Wiki API URL 必须为回环根地址（防止 SSRF 与令牌泄露到远端）。 */
export function validateLlmWikiUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Error(`无效的 LLM Wiki 地址：${raw}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`LLM Wiki 地址仅允许 http:// 或 https://：${raw}`);
  }
  if (u.username || u.password) {
    throw new Error("LLM Wiki 地址不得内嵌用户名或密码");
  }
  if (u.pathname && u.pathname !== "/") {
    throw new Error(`LLM Wiki 地址不应包含路径前缀：${raw}`);
  }
  if (u.search || u.hash) {
    throw new Error("LLM Wiki 地址不得包含查询参数或锚点");
  }
  const host = u.hostname.toLowerCase();
  if (!LLM_WIKI_LOOPBACK_HOSTS.has(host)) {
    throw new Error(`LLM Wiki 地址仅允许本机回环地址（127.0.0.1 / localhost / [::1]），当前为：${u.hostname}`);
  }
  return u;
}

/** 校验 source_subdir 为安全的相对路径（不含绝对路径、..、反斜杠或隐藏段）。 */
export function validateLlmWikiSourceSubdir(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) throw new Error("kb.llm_wiki.source_subdir 不能为空");
  if (trimmed.length > 80) throw new Error("kb.llm_wiki.source_subdir 过长（最多 80 字符）");
  if (trimmed.startsWith("/") || trimmed.includes("\\") || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`无效的 source_subdir：${raw}`);
  }
  const segs = trimmed.split("/");
  for (const s of segs) {
    if (!s || s === "." || s === ".." || s.startsWith(".") || !LLM_WIKI_SAFE_SEGMENT_RE.test(s)) {
      throw new Error(`source_subdir 含有不安全路径段「${s}」`);
    }
  }
  return segs.join("/");
}

/** 解析 "HH:MM"（也接受 "H:MM"），返回当天第几分钟；格式不对返回 undefined。 */
export function parseHHMM(s: string): number | undefined {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) return undefined;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return undefined;
  return h * 60 + mi;
}

export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 校验个人 Web 网关 TCP 地址仅允许回环 http://（与 src/gateway/protocol.ts 规则一致，避免 config.ts 依赖 gateway/）。 */
export function validateLoopbackGatewayUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`无效的网关地址：${raw}`);
  }
  if (u.protocol !== "http:") {
    throw new Error(`网关 HTTP 地址仅支持 http:// 回环地址，收到协议：${u.protocol}`);
  }
  const h = u.hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (h !== "127.0.0.1" && h !== "localhost" && h !== "::1" && h !== "0:0:0:0:0:0:0:1") {
    throw new Error(`出于安全边界限制，网关 TCP 地址仅允许回环地址（127.0.0.1 / localhost / [::1]），拒绝：${u.hostname}`);
  }
  if (u.username || u.password) {
    throw new Error("网关地址不允许内嵌用户名或密码，请使用独立的令牌环境变量");
  }
  if (u.pathname && u.pathname !== "/") {
    throw new Error(`网关地址不应包含路径后缀：${u.pathname}`);
  }
  if (u.search || u.hash) {
    throw new Error("网关地址不应包含查询参数或片段");
  }
  return u;
}

/** 个人 Web 拿不到姓名时 actor_name 是原生数字 ID，不能用来比对 */
export function isRealActorName(s: string): boolean {
  return !!s && !/^\d+$/.test(s);
}

/** 剥离「私聊：」前缀并过滤占位名（“群聊(…)”/“私聊：数字”/“群聊”/“私聊”），返回可比对的真实会话/对端名 */
export function realConvName(s: string): string {
  const t = s.trim();
  if (!t) return "";
  if (t.startsWith("私聊：")) {
    const rest = t.slice("私聊：".length).trim();
    if (!rest || rest === "私聊" || rest === "本人" || !isRealActorName(rest)) return "";
    return rest;
  }
  if (/^(群聊|私聊)($|\()/.test(t)) return "";
  return t;
}

/** 占位会话名（个人 Web 未查到名称时的“群聊(…)”/“私聊：数字”，或 lark-cli 缺 chat_name 时的“群聊”/“私聊”）不能证明是同一会话 */
export function isRealConvName(s: string): boolean {
  return !!realConvName(s);
}
