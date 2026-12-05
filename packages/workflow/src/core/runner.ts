import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentRunRequest, AgentRunResult, AgentRunner, WorkflowConfig } from "../types.ts";
import { runProcess, scrubPersonalWebEnv } from "./util.ts";

function normalizeCodexSandboxMode(raw: string): "read-only" | "workspace-write" | "danger-full-access" {
  if (raw === "read-only" || raw === "workspace-write" || raw === "danger-full-access") return raw;
  // 悬空或未知沙箱值按 fail-closed 视为提权覆盖
  return "danger-full-access";
}

/** 检测 codex-exec `extraArgs` 中显式出现的沙箱覆写参数（对齐 Codex CLI 优先级 bypass > cli > config > profile）。 */
export function inspectCodexExtraArgsSandbox(extraArgs: string[]): {
  bypass: boolean;
  explicitMode?: "read-only" | "workspace-write" | "danger-full-access";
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
    configSandbox = (m[1] ?? "").trim().replace(/^["']|["']$/g, "");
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
  if (bypass) return { bypass: true, explicitMode: "danger-full-access", hasProfile };
  if (cliMode !== undefined) return { bypass: false, explicitMode: normalizeCodexSandboxMode(cliMode), hasProfile };
  if (configSandbox !== undefined) return { bypass: false, explicitMode: normalizeCodexSandboxMode(configSandbox), hasProfile };
  return { bypass: false, explicitMode: undefined, hasProfile };
}

/**
 * 独立模式内置的轻量 AgentRunner（支持 `acpx`、`codex-exec` 与本地脚本 `exec`）。
 * 在 Avatar 组合态下，由宿主注入完整的 `harness.ts` 适配器（含 doubao-cli、守卫 PATH 与全域用量统计）。
 */
export function createDefaultCliRunner(cfg: WorkflowConfig): AgentRunner {
  const resolveRole = (role: "brain" | "worker" | "reviewer" | "debug", explicit?: string): string => {
    if (explicit && cfg.harnesses[explicit]) return explicit;
    if (role === "worker") {
      return cfg.roles.worker || cfg.dispatch.default_harness || cfg.roles.brain || Object.keys(cfg.harnesses)[0] || "";
    }
    if (role === "reviewer") return cfg.roles.reviewer || "";
    return cfg.roles.brain || Object.keys(cfg.harnesses)[0] || "";
  };

  return {
    listHarnesses: () => Object.keys(cfg.harnesses),
    defaultHarness: (role) => resolveRole(role ?? "worker"),
    resolveRoleHarness: resolveRole,
    supportsNamedSession: () => false,
    async run(req: AgentRunRequest): Promise<AgentRunResult> {
      const h = cfg.harnesses[req.harness];
      if (!h) {
        return { ok: false, text: `未定义的执行者：${req.harness}`, exitCode: 1, timedOut: false };
      }
      const started = Date.now();
      const timeoutSec = req.timeoutSec ?? cfg.dispatch.timeout_sec;
      const timeoutMs = timeoutSec * 1000;
      const env: NodeJS.ProcessEnv = { ...scrubPersonalWebEnv(process.env), ...(h.env ?? {}) };
      delete env.PA_CONFIG;
      delete env.WORKFLOW_CONFIG;
      delete env.WORKFLOW_HTTP_TOKEN;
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
          ...(req.cwd ? ["--cwd", req.cwd] : []),
          "--timeout",
          String(timeoutSec),
          ...(h.model ? ["--model", h.model] : []),
          ...extraArgs,
          ...selector,
          "exec",
          "--file",
          "-",
        ];
      } else if (h.type === "codex-exec") {
        const configuredSandbox = h.sandbox ?? "read-only";
        const extraCheck = inspectCodexExtraArgsSandbox(extraArgs);
        const escalated = extraCheck.bypass || extraCheck.hasProfile || (extraCheck.explicitMode !== undefined && extraCheck.explicitMode !== "read-only");
        if (configuredSandbox === "read-only" && escalated) {
          throw new Error(
            `harness ${req.harness} 未配置写沙箱（默认 read-only），禁止在 extraArgs 中静默提权或使用 -p/--profile（请显式配置 sandbox: danger-full-access）`,
          );
        }
        const effectiveSandbox = tools !== "write" ? "read-only" : (extraCheck.explicitMode ?? configuredSandbox);
        if (req.requireWrite && effectiveSandbox === "read-only") {
          throw new Error(
            `harness ${req.harness} 是只读 codex-exec（sandbox=read-only），不能执行需要写权限的任务；请移除只读 extraArgs 并设置 sandbox: danger-full-access`,
          );
        }
        if (tools !== "write" && escalated) {
          throw new Error(`harness ${req.harness} 在非写工具档位（${tools}）下禁止使用提权 extraArgs 或 -p/--profile`);
        }
        cmd = h.cmd || "codex";
        // 私有 0700 临时目录 + 随机文件名，防止并发冲突与共享 /tmp 符号链接覆盖
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-codex-"));
        fs.chmodSync(tmpDir, 0o700);
        outFile = path.join(tmpDir, `out-${randomBytes(6).toString("hex")}.txt`);
        args = [
          "exec",
          "-s",
          effectiveSandbox,
          ...(h.model ? ["-m", h.model] : []),
          "-o",
          outFile,
          ...extraArgs,
          "-",
        ];
      } else if (h.type === "exec") {
        if (!h.cmd) throw new Error(`exec 类型 harness ${req.harness} 缺少 cmd`);
        cmd = h.cmd;
        args = [...extraArgs];
      } else {
        throw new Error(`独立模式默认 runner 不支持 harness 类型：${h.type}（请改用 acpx / codex-exec / exec 或注入自定义 AgentRunner）`);
      }

      try {
        const r = await runProcess(cmd, args, {
          cwd: req.cwd,
          env,
          input: req.prompt,
          timeoutMs,
          group: true,
          signal: req.signal,
          onSpawn: req.onSpawn,
        });
        let text = r.stdout.trim();
        if (outFile && fs.existsSync(outFile)) {
          const fileOut = fs.readFileSync(outFile, "utf8").trim();
          if (fileOut) text = fileOut;
        }
        if (!text && r.stderr.trim()) text = r.stderr.trim();
        if (req.logFile) {
          fs.mkdirSync(path.dirname(req.logFile), { recursive: true });
          fs.writeFileSync(req.logFile, `# exit=${r.code} timedOut=${r.timedOut}\n${r.stdout}\n${r.stderr ? `--- stderr ---\n${r.stderr}` : ""}`);
        }
        const aborted = Boolean(req.signal?.aborted);
        return {
          ok: r.code === 0 && !r.timedOut && !aborted,
          text,
          exitCode: r.code,
          timedOut: r.timedOut,
          aborted,
          usage: { durationMs: Date.now() - started },
        };
      } finally {
        if (tmpDir) {
          try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          } catch {
            // ignore
          }
        }
      }
    },
  };
}
