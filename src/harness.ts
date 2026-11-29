import fs from "node:fs";
import path from "node:path";
import { ROOT, type Config } from "./config.ts";
import type { Profile } from "./guard.ts";
import { runProcess, scrubPersonalWebEnv } from "./util.ts";

export interface HarnessRun {
  harness: string;
  prompt: string;
  cwd: string;
  /**
   * 工具权限：
   *   none  —— 拒绝工具调用，只要文本输出
   *   read  —— 只自动批准只读/搜索类工具
   *   write —— 全部批准（可执行命令、读写文件、调用 bytedcli / lark-cli 等全部工具）
   */
  tools: "none" | "read" | "write";
  /** agent 调 lark-cli 时的守卫策略，见 guard.ts */
  lark: Profile;
  timeoutSec: number;
  logFile: string;
  /** 中止（取消 / 优雅退出）：结束整个 harness 进程组 */
  signal?: AbortSignal;
  /** harness 进程组启动后回调 pgid，调用方持久化它，崩溃恢复时据此清理遗留进程 */
  onSpawn?: (pgid: number) => void;
  /** 对应的步骤 id（用量记录用） */
  stepId?: number;
}

/**
 * 用量记录器：每次 harness 结束后调用（由用量模块设置），从输出里解析 token 数并写入步骤。
 * 解析失败不影响主流程。
 */
export type UsageRecorder = (run: HarnessRun, out: { stdout: string; stderr: string; code: number }) => void;
let usageRecorder: UsageRecorder | undefined;
export function setUsageRecorder(fn: UsageRecorder | undefined): void {
  usageRecorder = fn;
}

export interface HarnessResult {
  ok: boolean;
  exitCode: number;
  text: string;
  timedOut: boolean;
  aborted: boolean;
}

export { scrubPersonalWebEnv } from "./util.ts";

const GUARD_DIR = path.join(ROOT, "bin", "guard");
const TOOLS_DIR = path.join(ROOT, "bin", "tools");

function canonicalDir(dir: string): string {
  const resolved = path.resolve(dir);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isExecutableFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile() && (fs.accessSync(p, fs.constants.X_OK), true);
  } catch {
    return false;
  }
}

/** 目标文件或其软链终点是否落在 bin/guard 或 bin/tools 中（防止自递归调用）。 */
function isWrapperBin(p: string): boolean {
  const skipDirs = new Set([canonicalDir(GUARD_DIR), canonicalDir(TOOLS_DIR)]);
  if (skipDirs.has(canonicalDir(path.dirname(p)))) return true;
  try {
    return skipDirs.has(canonicalDir(path.dirname(fs.realpathSync(p))));
  } catch {
    return false;
  }
}

/** 构造所有 harness 共用的子进程环境：剥离个人 Web 凭据、前置飞书守卫与 bytedcli 透传入口。 */
function buildHarnessEnv(cfg: Config, run: HarnessRun, h: Config["harnesses"][string]): NodeJS.ProcessEnv {
  // harness.env 的值支持 ${VAR} 引用守护进程的环境变量，密钥不必写进配置文件
  const harnessEnv = Object.fromEntries(
    Object.entries(h.env).map(([k, v]) => [k, v.replace(/\$\{(\w+)\}/g, (_, n: string) => process.env[n] ?? "")]),
  );
  const baseEnv = { ...scrubPersonalWebEnv(process.env), ...harnessEnv };
  const basePath = baseEnv.PATH ?? "";
  const realLark = resolveOptionalBin(cfg.bins.lark, basePath);
  const realBytedcli = resolveOptionalBin(cfg.bins.bytedcli, basePath);

  const pathParts: string[] = [GUARD_DIR];
  if (realBytedcli) pathParts.push(TOOLS_DIR);
  if (basePath) pathParts.push(basePath);
  // 正常经 PA_BYTEDCLI_REAL 直接 exec；仅在子进程剥离 PA_* 时由末尾的 bytedDir 兜底，避免遮蔽 basePath 原有工具链
  if (realBytedcli) {
    const bytedDir = path.dirname(realBytedcli);
    const existingDirs = new Set(basePath.split(path.delimiter).filter(Boolean).map(canonicalDir));
    if (!existingDirs.has(canonicalDir(bytedDir))) pathParts.push(bytedDir);
  }

  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    PATH: pathParts.join(path.delimiter),
    PA_GUARD_PROFILE: run.lark,
    PA_OWNER_OPEN_ID: cfg.owner.open_id,
    PA_GUARD_LOG: path.join(cfg.dataDir, "logs", "guard.log"),
  };
  if (realLark) env.PA_LARK_REAL = realLark;
  else delete env.PA_LARK_REAL;
  if (realBytedcli) env.PA_BYTEDCLI_REAL = realBytedcli;
  else delete env.PA_BYTEDCLI_REAL;
  return env;
}

/** 通过 acpx（ACP）以无头方式调用任一 harness 跑一次性任务，返回最终回复文本。 */
export async function runHarness(cfg: Config, run: HarnessRun): Promise<HarnessResult> {
  const h = cfg.harnesses[run.harness];
  if (!h) throw new Error(`未定义的 harness：${run.harness}`);
  if (h.type === "codex-exec") return runCodexExec(cfg, run, h);
  if (h.type === "doubao-cli") return runDoubaoCli(cfg, run, h);
  const args = ["--cwd", run.cwd, "--format", "quiet", "--timeout", String(run.timeoutSec)];
  args.push(run.tools === "write" ? "--approve-all" : run.tools === "read" ? "--approve-reads" : "--deny-all");
  args.push("--non-interactive-permissions", "deny");
  if (run.tools === "none") args.push("--no-terminal");
  if (h.model) args.push("--model", h.model);
  args.push(...h.extraArgs);
  if (h.agentCommand) args.push("--agent", h.agentCommand, "exec", "--file", "-");
  else args.push(h.agent!, "exec", "--file", "-");

  fs.mkdirSync(run.cwd, { recursive: true });
  const env = buildHarnessEnv(cfg, run, h);
  const started = new Date().toISOString();
  const r = await runProcess(cfg.bins.acpx, args, {
    cwd: run.cwd,
    env,
    input: run.prompt,
    // acpx 自己有 --timeout；这里多留 2 分钟兜底，防止进程卡死
    timeoutMs: (run.timeoutSec + 120) * 1000,
    group: true,
    signal: run.signal,
    onSpawn: run.onSpawn,
  });
  fs.writeFileSync(
    run.logFile,
    [
      `# ${started} harness=${run.harness} tools=${run.tools} lark=${run.lark} cwd=${run.cwd}`,
      `# acpx ${args.join(" ")}`,
      `# exit=${r.code} timedOut=${r.timedOut} aborted=${!!run.signal?.aborted}`,
      "## prompt",
      run.prompt,
      "## stdout",
      r.stdout,
      "## stderr",
      r.stderr,
    ].join("\n"),
  );
  try {
    usageRecorder?.(run, { stdout: r.stdout, stderr: r.stderr, code: r.code });
  } catch {
    // 用量解析失败不影响主流程
  }
  const aborted = !!run.signal?.aborted;
  return { ok: r.code === 0 && !r.timedOut && !aborted, exitCode: r.code, text: r.stdout.trim(), timedOut: r.timedOut, aborted };
}

/** 守卫与透传入口需要真实可执行文件的绝对路径，否则会递归调用自己。 */
export function resolveBin(bin: string, searchPath = process.env.PATH ?? ""): string {
  if (path.isAbsolute(bin)) return bin;
  if (bin.includes(path.sep)) return path.resolve(bin);
  const skipDirs = new Set([canonicalDir(GUARD_DIR), canonicalDir(TOOLS_DIR)]);
  for (const dir of searchPath.split(path.delimiter)) {
    if (!dir || skipDirs.has(canonicalDir(dir))) continue;
    const p = path.join(dir, bin);
    if (isExecutableFile(p) && !isWrapperBin(p)) return p;
  }
  throw new Error(`在 PATH 中找不到 ${bin}`);
}

/** 可选解析可执行文件：仅当目标存在、可执行且非本仓库守卫/透传包装器时返回绝对路径，否则返回 undefined。 */
export function resolveOptionalBin(bin: string, searchPath = process.env.PATH ?? ""): string | undefined {
  if (!bin.trim()) return undefined;
  if (path.isAbsolute(bin) || bin.includes(path.sep)) {
    const full = path.resolve(bin);
    return isExecutableFile(full) && !isWrapperBin(full) ? full : undefined;
  }
  try {
    return resolveBin(bin, searchPath);
  } catch {
    return undefined;
  }
}

export function loadPrompt(name: string): string {
  const p = path.isAbsolute(name) ? name : path.join(ROOT, name.includes("/") ? name : `prompts/${name}`);
  return fs.readFileSync(p, "utf8");
}

/**
 * codex-exec：直接调用本机已登录的 codex CLI（不保存会话），提示词从标准输入传入，
 * 最终回复写到临时文件读回；接通飞书守卫 / bytedcli PATH 与沙箱权限档位（write → danger-full-access，其余 → read-only）。
 */
async function runCodexExec(cfg: Config, run: HarnessRun, h: Config["harnesses"][string]): Promise<HarnessResult> {
  const cmd = h.cmd || "codex";
  fs.mkdirSync(run.cwd, { recursive: true });
  const outFile = path.join(run.cwd, `.codex-last-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
  const hasSandboxOverride = h.extraArgs.some(
    (a) =>
      a === "-s" ||
      a === "--sandbox" ||
      a.startsWith("--sandbox=") ||
      (a.startsWith("-s") && a.length > 2) ||
      a === "--approve-for-me" ||
      a === "--full-auto" ||
      a === "--dangerously-bypass-approvals-and-sandbox",
  );
  const sandbox = run.tools === "write" ? "danger-full-access" : "read-only";
  // -o 用相对 cwd 的文件名：codex 0.169 在部分路径（如经符号链接的家目录）下打开绝对路径会报 "Not a directory"
  const args = ["exec", "--skip-git-repo-check"];
  if (!hasSandboxOverride) args.push("--sandbox", sandbox);
  args.push("--ephemeral", "--color", "never", "-o", path.basename(outFile));
  if (h.model) args.push("-m", h.model);
  args.push(...h.extraArgs, "-");
  const env = buildHarnessEnv(cfg, run, h);
  const started = new Date().toISOString();
  let r: Awaited<ReturnType<typeof runProcess>>;
  let text = "";
  try {
    r = await runProcess(cmd, args, {
      cwd: run.cwd,
      env,
      input: run.prompt,
      timeoutMs: (run.timeoutSec + 60) * 1000,
      group: true,
      signal: run.signal,
      onSpawn: run.onSpawn,
    });
    try {
      text = fs.readFileSync(outFile, "utf8").trim();
    } catch {
      text = r.stdout.trim();
    }
  } finally {
    fs.rmSync(outFile, { force: true });
  }
  fs.writeFileSync(
    run.logFile,
    [
      `# ${started} harness=${run.harness} type=codex-exec tools=${run.tools} lark=${run.lark} cwd=${run.cwd}`,
      `# ${cmd} ${args.join(" ")}`,
      `# exit=${r.code} timedOut=${r.timedOut} aborted=${!!run.signal?.aborted}`,
      "## prompt",
      run.prompt,
      "## reply",
      text,
      "## stderr",
      r.stderr.slice(-4000),
    ].join("\n"),
  );
  try {
    usageRecorder?.(run, { stdout: r.stdout, stderr: r.stderr, code: r.code });
  } catch {
    // 忽略
  }
  const aborted = !!run.signal?.aborted;
  return { ok: r.code === 0 && !r.timedOut && !aborted, exitCode: r.code, text, timedOut: r.timedOut, aborted };
}

/**
 * doubao-cli：直接调用本机已登录的豆包 CLI（`doubao -p -`，提示词走标准输入），
 * 接通飞书守卫 / bytedcli PATH 与权限档位（write → always_allow，read → ask_risky，none → ask_always）。
 */
async function runDoubaoCli(cfg: Config, run: HarnessRun, h: Config["harnesses"][string]): Promise<HarnessResult> {
  const cmd = h.cmd || "doubao";
  fs.mkdirSync(run.cwd, { recursive: true });
  const perm = run.tools === "write" ? "always_allow" : run.tools === "read" ? "ask_risky" : "ask_always";
  const hasPermOverride = h.extraArgs.some((a) => a === "--permission-mode" || a.startsWith("--permission-mode=") || a === "--dangerously-bypass-approvals-and-sandbox");
  const args = ["-C", run.cwd];
  if (!hasPermOverride) args.push("--permission-mode", perm);
  if (h.model) args.push("--model", h.model);
  args.push(...h.extraArgs, "-p", "-");

  const env: NodeJS.ProcessEnv = {
    ...buildHarnessEnv(cfg, run, h),
    DOUBAO_CLI_NO_UPDATE_CHECK: "1",
  };
  const started = new Date().toISOString();
  // Node.js spawn 的 stdio:"pipe" 在 Linux 上是 Unix socketpair（S_IFSOCK），doubao 会报
  // "stdin must be a terminal, pipe or regular file"；写到 0600 临时普通文件以 FD 传入，用完立即删除。
  const promptDir = path.join(cfg.dataDir, "runs");
  fs.mkdirSync(promptDir, { recursive: true });
  const promptFile = path.join(promptDir, `.doubao-in-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
  fs.writeFileSync(promptFile, run.prompt, { mode: 0o600 });
  const fd = fs.openSync(promptFile, "r");
  let r: Awaited<ReturnType<typeof runProcess>>;
  try {
    r = await runProcess(cmd, args, {
      cwd: run.cwd,
      env,
      stdinFd: fd,
      timeoutMs: (run.timeoutSec + 60) * 1000,
      group: true,
      signal: run.signal,
      onSpawn: run.onSpawn,
    });
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    fs.rmSync(promptFile, { force: true });
  }
  const text = r.stdout.trim();
  fs.writeFileSync(
    run.logFile,
    [
      `# ${started} harness=${run.harness} type=doubao-cli tools=${run.tools} lark=${run.lark} cwd=${run.cwd}`,
      `# ${cmd} ${args.join(" ")}`,
      `# exit=${r.code} timedOut=${r.timedOut} aborted=${!!run.signal?.aborted}`,
      "## prompt",
      run.prompt,
      "## stdout",
      r.stdout,
      "## stderr",
      r.stderr.slice(-4000),
    ].join("\n"),
  );
  try {
    usageRecorder?.(run, { stdout: r.stdout, stderr: r.stderr, code: r.code });
  } catch {
    // 忽略
  }
  const aborted = !!run.signal?.aborted;
  return { ok: r.code === 0 && !r.timedOut && !aborted, exitCode: r.code, text, timedOut: r.timedOut, aborted };
}
