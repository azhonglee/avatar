import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FEISHU_PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

let logToStderr = false;

/** `--json` CLI 模式下将所有结构化日志重定向到 stderr，确保 stdout 仅包含机器可读 JSON/NDJSON。 */
export function setLogToStderr(enabled: boolean): void {
  logToStderr = enabled;
}

export function log(level: "info" | "warn" | "error", msg: string, extra: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...extra });
  (logToStderr || level === "error" ? process.stderr : process.stdout).write(line + "\n");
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

export function deepFind(obj: unknown, key: string): unknown {
  if (obj === null || typeof obj !== "object") return undefined;
  if (!Array.isArray(obj) && key in (obj as Record<string, unknown>)) return (obj as Record<string, unknown>)[key];
  for (const v of Object.values(obj as Record<string, unknown>)) {
    const found = deepFind(v, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

export function isRealActorName(s: string): boolean {
  return !!s && !/^\d+$/.test(s);
}

/** 剥离「私聊：」前缀并过滤占位名（“群聊(…)”/“私聊：数字”/“群聊”/“私聊”），返回可比对的真实会话/对端名。 */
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

export function isRealConvName(s: string): boolean {
  return !!realConvName(s);
}

/** 静态剥离敏感环境变量清单（与宿主 `scrubPersonalWebEnv` 保持 1:1 对齐，由跨包测试断言）。 */
export const STATIC_SCRUBBED_ENV_KEYS = [
  "PA_FEISHU_WEB_KEY",
  "PA_FEISHU_WEB_CRED_FILE",
  "PA_LOCK",
  "PA_LOG",
  "PA_LOG_MAX_BYTES",
  "PA_DAEMON_READY_FD",
  "PA_RESTART_DELAY_MS",
  "FEISHU_GW_KEY",
  "FEISHU_GW_CRED_FILE",
  "FEISHU_GW_CONFIG",
  "FEISHU_GW_READ_TOKEN",
  "FEISHU_GW_REPLY_TOKEN",
  "FEISHU_GW_LOCK",
  "FEISHU_GW_LOG",
  "FEISHU_GW_LOG_MAX_BYTES",
  "FEISHU_GW_DAEMON_READY_FD",
  "FEISHU_GW_RESTART_DELAY_MS",
  "FEISHU_CONFIG",
  "CONTEXT_CONFIG",
  "CONTEXT_HTTP_TOKEN",
  "LLM_WIKI_API_TOKEN",
  "WORKFLOW_CONFIG",
  "WORKFLOW_HTTP_TOKEN",
  "CREDENTIALS_DIRECTORY",
] as const;

const extraScrubEnvKeys = new Set<string>();

/** 登记动态敏感环境变量（如自定义 *_token_env），供宿主扇出或独立配置加载调用。 */
export function registerScrubbedEnvKeys(keys: Iterable<string>): void {
  for (const k of keys) {
    const trimmed = k.trim();
    if (trimmed) extraScrubEnvKeys.add(trimmed);
  }
}

export function scrubPersonalWebEnv(base: NodeJS.ProcessEnv, extraKeys?: Iterable<string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...base };
  for (const k of STATIC_SCRUBBED_ENV_KEYS) delete out[k];
  for (const k of extraScrubEnvKeys) delete out[k];
  if (extraKeys) {
    for (const k of extraKeys) {
      const trimmed = k.trim();
      if (trimmed) delete out[trimmed];
    }
  }
  return out;
}

export interface ProcResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface RunOpts {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export function runProcess(cmd: string, args: string[], opts: RunOpts = {}): Promise<ProcResult> {
  return new Promise((resolve, reject) => {
    const spawnOpts: SpawnOptions = {
      cwd: opts.cwd,
      env: opts.env ?? scrubPersonalWebEnv(process.env),
      stdio: ["pipe", "pipe", "pipe"],
    };
    const child: ChildProcess = spawn(cmd, args, spawnOpts);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let hardTimer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      if (killTimer) clearTimeout(killTimer);
      if (hardTimer) clearTimeout(hardTimer);
      opts.signal?.removeEventListener("abort", onAbort);
    };

    const stopChild = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      if (!hardTimer) {
        hardTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }, 5_000);
        hardTimer.unref?.();
      }
    };

    const onAbort = () => stopChild();

    if (opts.signal) {
      if (opts.signal.aborted) stopChild();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    if (opts.timeoutMs && opts.timeoutMs > 0) {
      killTimer = setTimeout(() => {
        timedOut = true;
        stopChild();
      }, opts.timeoutMs);
      killTimer.unref?.();
    }

    child.stdout?.on("data", (c: Buffer) => out.push(c));
    child.stderr?.on("data", (c: Buffer) => err.push(c));
    child.stdin?.on("error", () => undefined);
    if (opts.input !== undefined) {
      child.stdin?.end(opts.input, "utf8");
    } else {
      child.stdin?.end();
    }

    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(e);
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        code: code ?? (signal ? 1 : 0),
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        timedOut,
      });
    });
  });
}
