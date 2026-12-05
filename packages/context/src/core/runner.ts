import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ContextAgentRunRequest, ContextAgentRunResult, ContextAgentRunner, ContextHostConfig } from "./ports.ts";
import { CONTEXT_PKG_ROOT, runProcess, scrubPersonalWebEnv } from "./util.ts";

export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";

function normalizeSandboxValue(raw: string): CodexSandboxMode {
  if (raw === "read-only" || raw === "workspace-write" || raw === "danger-full-access") return raw;
  // 悬空或未知沙箱值按 fail-closed 视为最高权限覆盖
  return "danger-full-access";
}

/**
 * 检测 codex-exec `extraArgs` 中的沙箱覆写参数（对齐 Codex CLI 优先级与 `src/harness.ts` clap 语法）：
 *   1. `--yolo` / `--dangerously-bypass-approvals-and-sandbox`
 *   2. 显式 CLI 标志 `-s` / `--sandbox` / `--full-auto` / `--approve-for-me`（后写覆盖先写）
 *   3. `-c` / `--config sandbox_mode=...`（未知值同样 fail-closed 判为 `danger-full-access`）
 *   4. `-p` / `--profile`（可能经外部 profile 启用写沙箱）
 */
export function inspectCodexExtraArgsSandbox(extraArgs: string[]): {
  bypass: boolean;
  explicitMode?: CodexSandboxMode;
  hasProfile: boolean;
} {
  let bypass = false;
  let cliMode: string | undefined;
  let configSandbox: string | undefined;
  let hasProfile = false;

  const parseConfigPair = (raw: string | undefined) => {
    if (!raw) return;
    const m = raw.match(/^\s*sandbox_mode\s*=\s*(.*)$/);
    if (!m) return;
    const val = (m[1] ?? "").trim().replace(/^["']|["']$/g, "");
    configSandbox = val;
  };

  for (let i = 0; i < extraArgs.length; i++) {
    const a = extraArgs[i] ?? "";
    if (a === "--") break;
    if (a === "--yolo" || a === "--dangerously-bypass-approvals-and-sandbox") {
      bypass = true;
    } else if (a === "--full-auto" || a === "--approve-for-me") {
      cliMode = "workspace-write";
    } else if (a === "-s" || a === "--sandbox") {
      cliMode = extraArgs[++i] ?? "";
    } else if (a.startsWith("--sandbox=")) {
      cliMode = a.slice("--sandbox=".length);
    } else if (a.startsWith("-s=")) {
      cliMode = a.slice("-s=".length);
    } else if (a.startsWith("-s") && a.length > 2) {
      cliMode = a.slice(2);
    } else if (a === "-c" || a === "--config") {
      parseConfigPair(extraArgs[++i]);
    } else if (a.startsWith("--config=")) {
      parseConfigPair(a.slice("--config=".length));
    } else if (a.startsWith("-c=")) {
      parseConfigPair(a.slice("-c=".length));
    } else if (a.startsWith("-c") && a.length > 2) {
      parseConfigPair(a.slice(2));
    } else if (a === "-p" || a === "--profile") {
      hasProfile = true;
      i++;
    } else if (a.startsWith("--profile=") || a.startsWith("-p=") || (a.startsWith("-p") && a.length > 2)) {
      hasProfile = true;
    } else if (/^\s*sandbox_mode\s*=/.test(a)) {
      parseConfigPair(a);
    }
  }

  if (bypass) {
    return { bypass: true, explicitMode: "danger-full-access", hasProfile };
  }
  if (cliMode !== undefined) {
    return { bypass: false, explicitMode: normalizeSandboxValue(cliMode), hasProfile };
  }
  if (configSandbox !== undefined) {
    return { bypass: false, explicitMode: normalizeSandboxValue(configSandbox), hasProfile };
  }
  return { bypass: false, explicitMode: undefined, hasProfile };
}

function canonicalDir(dir: string): string {
  const resolved = path.resolve(dir);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function resolveRealLarkBin(bin: string, pathEnv: string | undefined, guardDir: string): string | undefined {
  const trimmed = bin.trim();
  if (!trimmed) return undefined;
  const guardCanon = canonicalDir(guardDir);
  if (path.isAbsolute(trimmed) || trimmed.includes(path.sep)) {
    const abs = path.resolve(trimmed);
    try {
      fs.accessSync(abs, fs.constants.X_OK);
      const real = fs.realpathSync(abs);
      if (canonicalDir(path.dirname(real)) === guardCanon) return undefined;
      return abs;
    } catch {
      return undefined;
    }
  }
  for (const dir of (pathEnv ?? "").split(path.delimiter)) {
    if (!dir) continue;
    if (canonicalDir(dir) === guardCanon) continue;
    const candidate = path.join(dir, trimmed);
    try {
      const st = fs.statSync(candidate);
      if (!st.isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      const real = fs.realpathSync(candidate);
      if (canonicalDir(path.dirname(real)) === guardCanon) continue;
      return candidate;
    } catch {
      // continue searching
    }
  }
  return undefined;
}

const FEISHU_GUARD_DIR = path.resolve(CONTEXT_PKG_ROOT, "..", "feishu", "bin", "guard");

/**
 * 独立模式内置轻量 AgentRunner（支持 `acpx`、`codex-exec` 与本地脚本 `exec`）。
 * 在 Avatar 组合态下由宿主注入完整 `harness.ts` 适配器（含 `doubao-cli` 云端滚动会话、守卫 PATH 与全域用量统计）。
 */
export function createDefaultContextRunner(getCfg: () => ContextHostConfig): ContextAgentRunner {
  return {
    supportsCloudSession: () => false,
    async run(req: ContextAgentRunRequest): Promise<ContextAgentRunResult> {
      const cfg = getCfg();
      const h = cfg.harnesses[req.harness];
      if (!h) {
        return { ok: false, exitCode: 1, text: `未定义的 harness：${req.harness}`, timedOut: false, aborted: false };
      }
      fs.mkdirSync(req.cwd, { recursive: true });
      fs.mkdirSync(path.dirname(req.logFile), { recursive: true });

      const env: NodeJS.ProcessEnv = { ...scrubPersonalWebEnv(process.env), ...(h.env ?? {}) };
      delete env.PA_CONFIG;
      delete env.CONTEXT_CONFIG;
      delete env.CONTEXT_HTTP_TOKEN;
      delete env.WORKFLOW_CONFIG;
      delete env.WORKFLOW_HTTP_TOKEN;
      delete env.FEISHU_CONFIG;

      // M4/R2-L4：独立模式按 req.guardMode 注入 packages/feishu/bin/guard/lark-cli 软护栏（含 none -> 拒绝全部 lark-cli）
      if (req.guardMode === "agent" || req.guardMode === "strict" || req.guardMode === "none") {
        const profile = req.guardMode === "strict" ? "readonly" : req.guardMode;
        const realLark = resolveRealLarkBin(cfg.bins.lark || "lark-cli", env.PATH, FEISHU_GUARD_DIR);
        if (fs.existsSync(FEISHU_GUARD_DIR)) {
          const filteredPath = (env.PATH ?? "")
            .split(path.delimiter)
            .filter((d) => d && canonicalDir(d) !== canonicalDir(FEISHU_GUARD_DIR));
          env.PATH = [FEISHU_GUARD_DIR, ...filteredPath].join(path.delimiter);
        }
        env.PA_GUARD_PROFILE = profile;
        env.PA_OWNER_OPEN_ID = cfg.owner.open_id;
        env.PA_GUARD_LOG = path.join(cfg.dataDir, "logs", "lark-guard.jsonl");
        if (realLark) env.PA_LARK_REAL = realLark;
        else delete env.PA_LARK_REAL;
      } else {
        delete env.PA_GUARD_PROFILE;
        delete env.PA_LARK_REAL;
        delete env.PA_GUARD_LOG;
      }

      const extraArgs = h.extraArgs ?? [];
      const tools = req.tools ?? "write";
      let cmd: string;
      let args: string[];
      let tmpDir: string | undefined;
      let outFile: string | undefined;

      if (h.type === "acpx") {
        cmd = cfg.bins.acpx || "acpx";
        const selector = h.agentCommand ? ["--agent", h.agentCommand] : [h.agent || req.harness];
        const permFlags =
          tools === "write"
            ? ["--approve-all"]
            : tools === "read"
              ? ["--approve-reads"]
              : ["--deny-all", "--no-terminal"];
        args = [
          ...permFlags,
          "--non-interactive-permissions",
          "deny",
          "--format",
          "quiet",
          "--cwd",
          req.cwd,
          "--timeout",
          String(req.timeoutSec),
          ...(h.model ? ["--model", h.model] : []),
          ...extraArgs,
          ...selector,
          "exec",
          "--file",
          "-",
        ];
      } else if (h.type === "codex-exec") {
        const configured = h.sandbox ?? "read-only";
        const check = inspectCodexExtraArgsSandbox(extraArgs);
        const escalated = check.bypass || check.hasProfile || (check.explicitMode !== undefined && check.explicitMode !== "read-only");
        if (configured === "read-only" && escalated) {
          throw new Error(`harness ${req.harness} 未配置写沙箱（默认 read-only），禁止在 extraArgs 中静默提权或使用 -p/--profile`);
        }
        if (tools !== "write" && escalated) {
          throw new Error(`harness ${req.harness} 在非写工具档位（${tools}）下禁止使用提权 extraArgs 或 -p/--profile`);
        }
        const effective = tools !== "write" ? "read-only" : (check.explicitMode ?? configured);
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-codex-"));
        fs.chmodSync(tmpDir, 0o700);
        outFile = path.join(tmpDir, `out-${randomBytes(8).toString("hex")}.txt`);
        cmd = h.cmd || "codex";
        args = [
          "exec",
          "--skip-git-repo-check",
          "-C",
          req.cwd,
          "-s",
          effective,
          "-o",
          outFile,
          ...(h.model ? ["-m", h.model] : []),
          ...extraArgs,
          "-",
        ];
      } else if (h.type === "exec") {
        if (!h.cmd) {
          return { ok: false, exitCode: 1, text: `harness ${req.harness} 缺少 cmd`, timedOut: false, aborted: false };
        }
        cmd = h.cmd;
        args = [...extraArgs];
      } else {
        throw new Error(`独立模式内置 runner 不支持 harness 类型 ${h.type}（请在 Avatar 组合态运行或改用 acpx/codex-exec/exec）`);
      }

      try {
        const r = await runProcess(cmd, args, {
          cwd: req.cwd,
          env,
          input: req.prompt,
          timeoutMs: req.timeoutSec * 1000,
          group: true,
          onSpawn: req.onSpawn,
          signal: req.signal,
        });
        const text =
          outFile && fs.existsSync(outFile) ? fs.readFileSync(outFile, "utf8").trim() || r.stdout.trim() : r.stdout.trim();
        const aborted = Boolean(req.signal?.aborted);
        try {
          fs.writeFileSync(
            req.logFile,
            `# harness=${req.harness} type=${h.type} exit=${r.code} timedOut=${r.timedOut} aborted=${aborted}\n## stdout\n${r.stdout}\n## stderr\n${r.stderr.slice(-4000)}\n`,
            "utf8",
          );
        } catch {
          // ignore log write failures
        }
        return {
          ok: r.code === 0 && !r.timedOut && !aborted,
          exitCode: r.code,
          text,
          timedOut: r.timedOut,
          aborted,
          stderrSummary: r.stderr.trim().slice(0, 500) || undefined,
        };
      } finally {
        if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  };
}
