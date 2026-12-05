import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const WORKFLOW_PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

let forceStderrLog = false;
/** `--json` CLI 模式下将结构化日志重定向到 stderr，保证 stdout 始终是纯净 JSON 信封。 */
export function setLogToStderr(enabled: boolean): void {
  forceStderrLog = enabled;
}

export function log(level: "info" | "warn" | "error", msg: string, extra: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...extra });
  (forceStderrLog || level === "error" ? process.stderr : process.stdout).write(line + "\n");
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

export function render(tpl: string, vars: Record<string, string>): string {
  return tpl.replace(/\{\{(\w+)\}\}/g, (_, k: string) => vars[k] ?? "");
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

export interface ProcResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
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
  stdinFd?: number | "ignore";
  timeoutMs?: number;
  group?: boolean;
  onSpawn?: (pid: number) => void;
  signal?: AbortSignal;
}

/** 显式剥离清单（与宿主保持一致，并支持由宿主扇出动态登记自定义 *_token_env）。 */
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

/** 登记当前配置使用的令牌等敏感环境变量名，确保所有子进程一律剥离。 */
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

export function runProcess(cmd: string, args: string[], opts: RunOpts = {}): Promise<ProcResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? scrubPersonalWebEnv(process.env),
      stdio: [opts.stdinFd ?? "pipe", "pipe", "pipe"],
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
      if (timer) clearTimeout(timer);
      if (killer) clearTimeout(killer);
      opts.signal?.removeEventListener("abort", onAbort);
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
      child.stdin.on("error", () => undefined);
      if (opts.input) child.stdin.end(opts.input);
      else child.stdin.end();
    }
  });
}

export function loadWorkflowPrompt(name: string): string {
  const p = path.isAbsolute(name) ? name : path.join(WORKFLOW_PKG_ROOT, "prompts", path.basename(name));
  return fs.readFileSync(p, "utf8");
}

const DEFAULT_ATTACHMENT_MAX_AGE_MS = 14 * 86_400_000;
const DEFAULT_ATTACHMENT_MAX_FILES = 200;
const DEFAULT_ATTACHMENT_GRACE_MS = 60_000;

export function pruneAttachmentFiles(
  dataDir: string,
  opts: { maxAgeMs?: number; maxFiles?: number; minGraceMs?: number; now?: number } = {},
): number {
  const dir = path.join(path.resolve(dataDir), "attachments");
  let entries: fs.Dirent[];
  try {
    if (fs.lstatSync(dir).isSymbolicLink()) return 0;
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const now = opts.now ?? Date.now();
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_ATTACHMENT_MAX_AGE_MS;
  const maxFiles = opts.maxFiles ?? DEFAULT_ATTACHMENT_MAX_FILES;
  const minGraceMs = opts.minGraceMs ?? DEFAULT_ATTACHMENT_GRACE_MS;

  const files: { full: string; mtimeMs: number }[] = [];
  for (const ent of entries) {
    if (!ent.isFile() || ent.isSymbolicLink()) continue;
    const full = path.join(dir, ent.name);
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      files.push({ full, mtimeMs: st.mtimeMs });
    } catch {
      // ignore races
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let removed = 0;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const age = now - f.mtimeMs;
    if (age < minGraceMs) continue;
    if (age > maxAgeMs || i >= maxFiles) {
      try {
        fs.unlinkSync(f.full);
        removed++;
      } catch {
        // ignore
      }
    }
  }
  return removed;
}

/** 原子安全写入 `<dataDir>/attachments/<safeName>`（拒绝符号链接逃逸，O_EXCL|O_NOFOLLOW + rename）。 */
export function writeAttachmentFile(dataDir: string, filename: string, content: string): string {
  const safe = path.basename(filename).replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "") || `file-${Date.now()}.txt`;
  const root = path.resolve(dataDir);
  fs.mkdirSync(root, { recursive: true });
  const dir = path.join(root, "attachments");
  try {
    if (fs.lstatSync(dir).isSymbolicLink()) throw new Error(`附件目录不允许符号链接：${dir}`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  fs.mkdirSync(dir, { recursive: true });
  const realRoot = fs.realpathSync(root);
  const realDir = fs.realpathSync(dir);
  if (!realDir.startsWith(realRoot + path.sep)) {
    throw new Error(`附件目录越界（符号链接逃逸）：${dir}`);
  }
  const tmp = path.join(realDir, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(tmp, flags, 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
  } catch (e) {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw e;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(tmp, path.join(realDir, safe));
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw e;
  }
  pruneAttachmentFiles(realRoot);
  return `attachments/${safe}`;
}
