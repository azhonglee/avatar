import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CONTEXT_PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

let logToStderr = false;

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

export function truncateLine(s: string, max: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  if (max <= 1) return flat.slice(0, Math.max(0, max));
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

export function render(tpl: string, vars: Record<string, string>): string {
  return tpl.replace(/\{\{(\w+)\}\}/g, (_, k: string) => vars[k] ?? "");
}

export function loadContextPrompt(name: string): string {
  if (path.isAbsolute(name)) return fs.readFileSync(name, "utf8");
  const base = path.basename(name);
  if (name.includes("/") && name !== `prompts/${base}`) {
    return fs.readFileSync(path.join(CONTEXT_PKG_ROOT, name), "utf8");
  }
  return fs.readFileSync(path.join(CONTEXT_PKG_ROOT, "prompts", base), "utf8");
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

export function isRealActorName(s: string): boolean {
  return !!s && !/^\d+$/.test(s);
}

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
  if (!LLM_WIKI_LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) {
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

/** 静态剥离敏感环境变量清单（与宿主 `scrubPersonalWebEnv` / `feishu` / `workflow` 保持 1:1 对齐）。 */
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

const liveGroups = new Set<number>();
process.on("exit", () => {
  for (const pgid of liveGroups) killGroup(pgid, "SIGTERM");
});

export function killGroup(pgid: number, sig: NodeJS.Signals): boolean {
  try {
    process.kill(-pgid, sig);
    return true;
  } catch {
    return false;
  }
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
  group?: boolean;
  onSpawn?: (pid: number) => void;
  signal?: AbortSignal;
}

export function runProcess(cmd: string, args: string[], opts: RunOpts = {}): Promise<ProcResult> {
  return new Promise((resolve, reject) => {
    const spawnOpts: SpawnOptions = {
      cwd: opts.cwd,
      env: opts.env ?? scrubPersonalWebEnv(process.env),
      stdio: ["pipe", "pipe", "pipe"],
      detached: Boolean(opts.group),
    };
    const child: ChildProcess = spawn(cmd, args, spawnOpts);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let hardTimer: NodeJS.Timeout | undefined;

    if (child.pid) {
      if (opts.group) liveGroups.add(child.pid);
      try {
        opts.onSpawn?.(child.pid);
      } catch {
        // ignore callback errors
      }
    }

    const cleanup = () => {
      if (killTimer) clearTimeout(killTimer);
      if (hardTimer) clearTimeout(hardTimer);
      if (opts.group && child.pid) liveGroups.delete(child.pid);
      opts.signal?.removeEventListener("abort", onAbort);
    };

    const stopChild = () => {
      if (opts.group && child.pid) killGroup(child.pid, "SIGTERM");
      else {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
      if (!hardTimer) {
        hardTimer = setTimeout(() => {
          if (opts.group && child.pid) killGroup(child.pid, "SIGKILL");
          else {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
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
    if (opts.input !== undefined) child.stdin?.end(opts.input, "utf8");
    else child.stdin?.end();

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
