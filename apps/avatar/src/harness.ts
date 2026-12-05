import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT, ROOT, type Config, type Harness } from "./config.ts";
import type { Profile } from "../../../packages/feishu/src/official/index.ts";
import { errMsg, log, runProcess, scrubPersonalWebEnv } from "./util.ts";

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
  /**
   * 任务必须具备工作区写能力（如派单执行者）：若所选 codex-exec 处于只读沙箱，直接报错而不是静默空跑。
   */
  requireWrite?: boolean;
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
  /** 反范式用量归属元数据（供 avatar.db.usage_records 跨三库记账，无需跨库 JOIN） */
  workId?: string;
  workKind?: "context" | "dispatch" | "delivery" | "chat" | "job";
  workRef?: string;
  workSummary?: string;
  stepName?: string;
  /** 仅 doubao-cli：续接既有云端会话 ID（传入 --resume <id>，且不会在调用后自动删除该会话） */
  resumeSessionId?: string;
  /** 仅 doubao-cli：新建会话后保留云端会话（不自动执行 ephemeral 删除，由调用方负责轮转与清理） */
  keepSession?: boolean;
  /** 仅主人可信核心 Brain：在子进程环境中暴露当前实例的 PA_CONFIG（便于调用 bin/pa 查询/维护图谱）；缺省 false 且剥离宿主 PA_CONFIG */
  exposePaConfig?: boolean;
  /** 严格零工具隔离（用于非可信请求与对外可见个人会话）：强制 tools="none"、lark="none"、exposePaConfig=false，并拒绝无法保证零工具的 harness/extraArgs */
  strictNoTools?: boolean;
  /**
   * 仅 acpx：使用具名持久会话（先 `sessions ensure --name <session>`，再 `-s <session> --file -` 发本轮提示词），
   * 而非一次性 `exec`。会话由 acpx 的脱离进程（queue owner）持有，调用方负责在用完后调用 `retireAcpxSession` 取消并关闭。
   * 与 strictNoTools 互斥（零工具隔离禁止复用会话）。
   */
  session?: string;
  /** 仅可信对话持久会话：显式允许在 acpx 具名会话中暴露 PA_CONFIG（并纳入会话指纹，配置路径变更自动轮转） */
  allowPersistentPaConfig?: boolean;
}

/**
 * 用量记录器：每次 harness 结束后调用（由用量模块设置），从输出里解析 token 数并写入步骤。
 * 解析失败不影响主流程。
 */
export type UsageRecorder = (run: HarnessRun, out: { stdout: string; stderr: string; code: number; durationMs?: number }) => void;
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
  /** 本次调用创建或续接的云端会话 ID（当前仅 doubao-cli 返回） */
  sessionId?: string;
  /** 错误输出摘要（当前供滚动会话识别会话失效原因） */
  stderrSummary?: string;
  /**
   * 仅 acpx 持久会话：本次非成功结束后已确认关闭该会话（`sessions close` 成功或会话已不存在，owner 及其子进程已被结束）。
   * 调用方据此可直接回检查点重跑而无需再次退役；false / 缺省表示无法确认，必须按 fail-closed 处理。
   */
  sessionClosed?: boolean;
}

export { scrubPersonalWebEnv } from "./util.ts";

const GUARD_DIR = path.join(REPO_ROOT, "packages", "feishu", "bin", "guard");
const LEGACY_GUARD_DIR = path.join(REPO_ROOT, "bin", "guard");
const TOOLS_DIR = path.join(ROOT, "bin", "tools");
const BRAIN_BIN_DIR = path.join(ROOT, "bin", "brain");

function wrapperDirSet(): Set<string> {
  return new Set([canonicalDir(GUARD_DIR), canonicalDir(LEGACY_GUARD_DIR), canonicalDir(TOOLS_DIR), canonicalDir(BRAIN_BIN_DIR)]);
}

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

/** 目标文件或其软链终点是否落在 bin/guard、bin/tools 或 bin/brain 中（防止自递归调用）。 */
function isWrapperBin(p: string): boolean {
  const skipDirs = wrapperDirSet();
  if (skipDirs.has(canonicalDir(path.dirname(p)))) return true;
  try {
    return skipDirs.has(canonicalDir(path.dirname(fs.realpathSync(p))));
  } catch {
    return false;
  }
}

export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access" | "external";

export interface CodexSandboxInfo {
  /** 最终生效的沙箱模式；"external" 表示依赖 --profile 等外部配置或未知值，无法静态确定 */
  mode: CodexSandboxMode;
  /** extraArgs 中是否已包含会决定沙箱/审批的参数（为 true 时不再主动追加 --sandbox） */
  explicitInArgs: boolean;
  /** 是否为未显式配置 sandbox 与 extraArgs 沙箱参数时的默认 read-only */
  isDefaultReadOnly: boolean;
  /** workspace-write / --full-auto / --approve-for-me 且未显式开启 network_access=true 时为 true */
  networkRestricted: boolean;
}

const KNOWN_CODEX_SANDBOX = new Set<string>(["read-only", "workspace-write", "danger-full-access"]);

function normalizeCodexSandbox(val: string | undefined): CodexSandboxMode {
  return val && KNOWN_CODEX_SANDBOX.has(val) ? (val as Exclude<CodexSandboxMode, "external">) : "external";
}

/**
 * 解析 codex-exec 的最终生效沙箱模式（单一事实来源，供 runCodexExec / setup / doctor 共用）。
 * 优先级对齐 Codex CLI：
 *   1. --dangerously-bypass-approvals-and-sandbox
 *   2. 显式 CLI 参数 -s / --sandbox / --full-auto / --approve-for-me（按顺序后写覆盖先写）
 *   3. -c / --config sandbox_mode=...
 *   4. -p / --profile（未设 harness.sandbox 时视为 external，不主动追加 --sandbox 覆盖 profile）
 *   5. harness.sandbox（显式配置项）
 *   6. 缺省默认 read-only（避免已有 codex-exec 配置升级后被静默提权）
 */
export function inspectCodexSandbox(h: Pick<Harness, "sandbox" | "extraArgs">): CodexSandboxInfo {
  let bypass = false;
  let cliMode: string | undefined;
  let configSandbox: string | undefined;
  let hasProfile = false;
  let networkAccessEnabled = false;

  const parseConfigPair = (raw: string | undefined) => {
    if (!raw) return;
    const sbMatch = raw.match(/^\s*sandbox_mode\s*=\s*["']?([^"'\s]+)["']?\s*$/);
    if (sbMatch) configSandbox = sbMatch[1];
    const netMatch = raw.match(/^\s*sandbox_workspace_write\.network_access\s*=\s*(true|false)\s*$/);
    if (netMatch) networkAccessEnabled = netMatch[1] === "true";
  };

  for (let i = 0; i < h.extraArgs.length; i++) {
    const a = h.extraArgs[i];
    if (a === "--") break;
    if (a === "--dangerously-bypass-approvals-and-sandbox" || a === "--yolo") {
      bypass = true;
    } else if (a === "--full-auto" || a === "--approve-for-me") {
      cliMode = "workspace-write";
    } else if (a === "--sandbox" || a === "-s") {
      // 悬空 -s / --sandbox 仍视为显式覆盖（归一化为 external），避免穿透回 harness.sandbox
      cliMode = h.extraArgs[++i] ?? "";
    } else if (a.startsWith("--sandbox=")) {
      cliMode = a.slice("--sandbox=".length);
    } else if (a.startsWith("-s=")) {
      cliMode = a.slice("-s=".length);
    } else if (a.startsWith("-s") && a.length > 2) {
      cliMode = a.slice(2);
    } else if (a === "-c" || a === "--config") {
      parseConfigPair(h.extraArgs[++i]);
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
    }
  }

  if (bypass) {
    return { mode: "danger-full-access", explicitInArgs: true, isDefaultReadOnly: false, networkRestricted: false };
  }
  if (cliMode !== undefined) {
    const mode = normalizeCodexSandbox(cliMode);
    return { mode, explicitInArgs: true, isDefaultReadOnly: false, networkRestricted: mode === "workspace-write" && !networkAccessEnabled };
  }
  if (configSandbox !== undefined) {
    const mode = normalizeCodexSandbox(configSandbox);
    return { mode, explicitInArgs: true, isDefaultReadOnly: false, networkRestricted: mode === "workspace-write" && !networkAccessEnabled };
  }
  if (hasProfile && !h.sandbox) {
    return { mode: "external", explicitInArgs: true, isDefaultReadOnly: false, networkRestricted: false };
  }
  if (h.sandbox) {
    return {
      mode: h.sandbox,
      explicitInArgs: false,
      isDefaultReadOnly: false,
      networkRestricted: h.sandbox === "workspace-write" && !networkAccessEnabled,
    };
  }
  return { mode: "read-only", explicitInArgs: false, isDefaultReadOnly: true, networkRestricted: false };
}

/**
 * 解析 harness 基础环境变量：先剥离个人 Web / 网关敏感环境变量与宿主 PA_CONFIG，
 * 再基于已剥离环境展开 harness.env 中的 ${VAR} 占位符（供主调用与 doubao 管理子命令共用）。
 */
function resolveHarnessBaseEnv(h: Harness): { baseEnv: NodeJS.ProcessEnv; harnessPath: string | undefined } {
  const scrubbedHostEnv = scrubPersonalWebEnv(process.env);
  delete scrubbedHostEnv.PA_CONFIG;
  const harnessEnv = Object.fromEntries(
    Object.entries(h.env).map(([k, v]) => [k, v.replace(/\$\{(\w+)\}/g, (_, n: string) => scrubbedHostEnv[n] ?? "")]),
  );
  const baseEnv: NodeJS.ProcessEnv = { ...scrubbedHostEnv, ...harnessEnv };
  delete baseEnv.PA_CONFIG;
  return { baseEnv, harnessPath: harnessEnv.PATH };
}

/** 构造所有 harness 共用的子进程环境：剥离个人 Web 凭据、前置飞书守卫与 bytedcli 透传入口。 */
function buildHarnessEnv(cfg: Config, run: HarnessRun, h: Config["harnesses"][string]): NodeJS.ProcessEnv {
  const { baseEnv, harnessPath } = resolveHarnessBaseEnv(h);
  const hostPath = process.env.PATH ?? "";
  const basePath = baseEnv.PATH ?? "";

  // 优先按 harness.env.PATH 解析，未命中时回退到守护进程的 process.env.PATH，避免自定义 env.PATH 导致找不到宿主 lark-cli / bytedcli
  const resolveWithFallback = (bin: string): string | undefined =>
    (harnessPath !== undefined ? resolveOptionalBin(bin, harnessPath) : undefined) ?? resolveOptionalBin(bin, hostPath);

  const allowExternalTools = run.tools !== "none" && !run.strictNoTools;
  const realLark = resolveWithFallback(cfg.bins.lark);
  const realBytedcli = allowExternalTools ? resolveWithFallback(cfg.bins.bytedcli) : undefined;
  if (!realLark && run.lark !== "none") {
    log("warn", "未找到真实 lark-cli，agent 调用飞书将被守卫拒绝", { harness: run.harness, bin: cfg.bins.lark });
  }

  const wrapperDirs = wrapperDirSet();
  const cleanedBaseParts = basePath.split(path.delimiter).filter((d) => d && !wrapperDirs.has(canonicalDir(d)));
  const pathParts: string[] = [GUARD_DIR];
  if (run.exposePaConfig && allowExternalTools) pathParts.push(BRAIN_BIN_DIR);
  if (allowExternalTools && realBytedcli) pathParts.push(TOOLS_DIR);
  pathParts.push(...cleanedBaseParts);
  // 正常经 PA_BYTEDCLI_REAL 直接 exec；仅在子进程剥离 PA_* 时由末尾的 bytedDir 兜底，避免遮蔽 basePath 原有工具链
  if (allowExternalTools && realBytedcli) {
    const bytedDir = path.dirname(realBytedcli);
    const existingDirs = new Set(cleanedBaseParts.map(canonicalDir));
    if (!existingDirs.has(canonicalDir(bytedDir)) && !wrapperDirs.has(canonicalDir(bytedDir))) {
      pathParts.push(bytedDir);
    }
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
  if (allowExternalTools && realBytedcli) env.PA_BYTEDCLI_REAL = realBytedcli;
  else delete env.PA_BYTEDCLI_REAL;
  if (run.exposePaConfig && cfg.file) env.PA_CONFIG = cfg.file;
  else delete env.PA_CONFIG;
  // acpx 内置 codex 适配器（@agentclientprotocol/codex-acp）未设 CODEX_PATH 时会回退自带的旧版 @openai/codex，
  // 导致无法识别本机 ~/.codex/config.toml 中较新的模型；未显式配置且当前 PATH 存在可执行 codex 时自动透传。
  // 若需强制使用适配器内置版本，可在 harnesses.<name>.env 中显式设置 CODEX_PATH: ""。
  if (
    h.type === "acpx" &&
    !h.agentCommand &&
    h.agent?.trim().toLowerCase() === "codex" &&
    !Object.hasOwn(h.env, "CODEX_PATH") &&
    !baseEnv.CODEX_PATH?.trim()
  ) {
    const hostCodex = resolveOptionalBin("codex", basePath);
    if (hostCodex) env.CODEX_PATH = path.resolve(hostCodex);
  }
  return env;
}

function splitShellTokens(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | "" = "";
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < cmd.length) cur += cmd[++i];
      else if (ch === quote) quote = "";
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "\\" && i + 1 < cmd.length) {
      cur += cmd[++i];
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function isDangerousFlag(flag: string): boolean {
  return flag === "--yolo" || flag.startsWith("--dangerously-");
}

/**
 * 校验 harness 配置是否能够严格兑现零工具隔离（无本地文件读写、无 shell、无会话记忆续接）：
 *   - codex-exec 即使传 read-only 沙箱仍可执行只读 shell/读取本机文件，一律拒绝；
 *   - doubao-cli 禁止 --resume/-c/--continue、--yolo/--dangerously-* 与非 ask_always 的权限覆写参数；
 *   - acpx 禁止 --approve-all/--approve-reads/--terminal/--agent/--yolo/--dangerously-* 及非 deny 权限覆写（含 agentCommand 内参数）。
 */
export function assertStrictNoToolsHarness(cfg: Config, harnessName: string): void {
  const h = cfg.harnesses[harnessName];
  if (!h) throw new Error(`未定义的 harness：${harnessName}`);
  if (h.type === "codex-exec") {
    throw new Error(`harness ${harnessName} 为 codex-exec，无法真正禁用工具，拒绝在隔离模式下执行`);
  }
  if (h.type === "doubao-cli") {
    if (isDoubaoResumed(h.extraArgs)) {
      throw new Error(`harness ${harnessName}（doubao-cli）包含会话续接参数（--resume / -c / --continue），禁止在零工具隔离模式下复用历史会话`);
    }
    for (let i = 0; i < h.extraArgs.length; i++) {
      const a = h.extraArgs[i];
      if (a === "--") break;
      const low = a.toLowerCase();
      if (isDangerousFlag(low) || isDangerousFlag(low.split("=", 1)[0])) {
        throw new Error(`harness ${harnessName}（doubao-cli）extraArgs 包含越权参数 ${a}，拒绝在零工具隔离模式下执行`);
      }
      if (low === "--permission-mode") {
        const val = h.extraArgs[++i];
        if (val !== "ask_always") {
          throw new Error(`harness ${harnessName}（doubao-cli）extraArgs 包含 --permission-mode=${val ?? ""}，零工具隔离仅允许 ask_always`);
        }
      } else if (low.startsWith("--permission-mode=")) {
        const val = a.slice("--permission-mode=".length);
        if (val !== "ask_always") {
          throw new Error(`harness ${harnessName}（doubao-cli）extraArgs 包含 ${a}，零工具隔离仅允许 ask_always`);
        }
      }
    }
    return;
  }
  for (let i = 0; i < h.extraArgs.length; i++) {
    const a = h.extraArgs[i];
    if (a === "--") break;
    const low = a.toLowerCase();
    const flag = low.split("=", 1)[0];
    if (
      isDangerousFlag(flag) ||
      flag === "--approve-all" ||
      flag === "--approve-reads" ||
      flag === "--terminal" ||
      flag === "--agent"
    ) {
      throw new Error(`harness ${harnessName}（acpx）extraArgs 包含越权参数 ${a}，拒绝在零工具隔离模式下执行`);
    }
    if (low === "--non-interactive-permissions") {
      const val = h.extraArgs[++i];
      if (val !== "deny") {
        throw new Error(`harness ${harnessName}（acpx）extraArgs 包含 --non-interactive-permissions=${val ?? ""}，零工具隔离仅允许 deny`);
      }
    } else if (low.startsWith("--non-interactive-permissions=")) {
      const val = a.slice("--non-interactive-permissions=".length);
      if (val !== "deny") {
        throw new Error(`harness ${harnessName}（acpx）extraArgs 包含 ${a}，零工具隔离仅允许 deny`);
      }
    }
  }
  if (h.agentCommand) {
    const tokens = splitShellTokens(h.agentCommand);
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      const low = tok.toLowerCase();
      const eqIdx = low.indexOf("=");
      const flag = eqIdx >= 0 ? low.slice(0, eqIdx) : low;
      if (
        isDangerousFlag(flag) ||
        flag === "--approve-all" ||
        flag === "--approve-reads" ||
        flag === "--terminal" ||
        flag === "--allowedtools" ||
        flag === "--allowed-tools" ||
        flag === "--tools"
      ) {
        throw new Error(`harness ${harnessName}（acpx）agentCommand 包含越权参数 ${tok}，拒绝在零工具隔离模式下执行`);
      }
      if (flag === "--permission-mode") {
        const val = eqIdx >= 0 ? tok.slice(eqIdx + 1) : tokens[++i];
        if (val !== "ask_always" && val !== "deny") {
          throw new Error(`harness ${harnessName}（acpx）agentCommand 包含 --permission-mode=${val ?? ""}，拒绝在零工具隔离模式下执行`);
        }
      } else if (flag === "--non-interactive-permissions") {
        const val = eqIdx >= 0 ? tok.slice(eqIdx + 1) : tokens[++i];
        if (val !== "deny") {
          throw new Error(`harness ${harnessName}（acpx）agentCommand 包含 --non-interactive-permissions=${val ?? ""}，拒绝在零工具隔离模式下执行`);
        }
      }
    }
  }
}

/** 通过 acpx（ACP）以无头方式调用任一 harness 跑一次性任务，返回最终回复文本。 */
export async function runHarness(cfg: Config, run: HarnessRun): Promise<HarnessResult> {
  const h = cfg.harnesses[run.harness];
  if (!h) throw new Error(`未定义的 harness：${run.harness}`);
  if (run.strictNoTools) {
    if (run.tools !== "none" || run.lark !== "none" || run.exposePaConfig) {
      throw new Error(`严格零工具隔离模式要求 tools="none"、lark="none" 且 exposePaConfig=false`);
    }
    assertStrictNoToolsHarness(cfg, run.harness);
  }
  if (run.session !== undefined) {
    if (h.type !== "acpx") throw new Error(`harness ${run.harness}（${h.type}）不支持 acpx 持久会话`);
    if (run.strictNoTools) throw new Error("严格零工具隔离模式禁止复用 acpx 持久会话");
    if (!ACPX_SESSION_NAME_RE.test(run.session)) throw new Error(`非法的 acpx 会话名：${run.session}`);
    // owner 的权限与守卫环境在首次启动时即固定，复用会话无法按次收窄；只允许执行者这一种固定画像使用
    if (run.tools !== "write" || run.lark !== "agent") throw new Error('acpx 持久会话仅用于执行者（tools="write"、lark="agent"）');
    // owner 脱离调用方长期存活，启动时的环境会被固化：默认不允许把 PA_CONFIG 交给它；仅可信对话持久会话显式放行并纳入指纹
    if (run.exposePaConfig && !run.allowPersistentPaConfig) throw new Error("acpx 持久会话禁止暴露 PA_CONFIG");
    // 建会话前先确认它的身份日后能被还原并退役（如 agent 以 - 开头、agentCommand 全空白、cwd 非绝对路径都会被拒绝），
    // 否则一旦失败就再也关不掉它
    if (!parseAcpxSessionRef(acpxSessionRef(cfg, run.harness, run.cwd, run.session, { exposePaConfig: run.exposePaConfig }))) {
      throw new Error(`harness ${run.harness} 的 acpx 会话身份无法安全还原（检查 agent / agentCommand 与工作目录），拒绝建会话`);
    }
  }
  if (h.type === "codex-exec") return runCodexExec(cfg, run, h);
  if (h.type === "doubao-cli") return runDoubaoCli(cfg, run, h);
  const globalArgs = ["--cwd", run.cwd, "--format", "quiet", "--timeout", String(run.timeoutSec)];
  globalArgs.push(run.tools === "write" ? "--approve-all" : run.tools === "read" ? "--approve-reads" : "--deny-all");
  globalArgs.push("--non-interactive-permissions", "deny");
  if (run.tools === "none") globalArgs.push("--no-terminal");
  if (h.model) globalArgs.push("--model", h.model);
  globalArgs.push(...h.extraArgs);
  const agentSel = acpxAgentSelector(h);
  // 会话提示词必须显式带 prompt 子命令：`acpx --agent <cmd> -s ...` 会被顶层解析为未知选项（acpx 0.23.0 实测 exit 2）
  const args = run.session
    ? [...globalArgs, ...agentSel, "prompt", "-s", run.session, "--file", "-"]
    : [...globalArgs, ...agentSel, "exec", "--file", "-"];

  fs.mkdirSync(run.cwd, { recursive: true });
  const env = buildHarnessEnv(cfg, run, h);
  const started = new Date().toISOString();
  let ensureLog: string[] = [];
  if (run.session) {
    // 幂等确保具名会话存在（acpx 的会话提示词不会自动建会话，缺失时退出码 4）；
    // 与提示词使用完全相同的全局参数与环境，确保脱离进程（queue owner）启动时继承同样的权限与守卫。
    const ensureArgs = [...globalArgs, ...agentSel, "sessions", "ensure", "--name", run.session];
    const e = await runProcess(cfg.bins.acpx, ensureArgs, {
      cwd: run.cwd,
      env,
      stdinFd: "ignore",
      timeoutMs: ACPX_SESSION_ENSURE_TIMEOUT_MS,
      group: true,
      signal: run.signal,
      // 也登记 ensure 的进程组：它可能冷启动适配器，崩溃接管与强制停机时需能结束它
      onSpawn: run.onSpawn,
    });
    ensureLog = [`# acpx ${ensureArgs.join(" ")}`, `# ensure exit=${e.code} timedOut=${e.timedOut}`, e.stdout.trim(), e.stderr.trim()].filter(Boolean);
    const aborted = !!run.signal?.aborted;
    if (e.code !== 0 || e.timedOut || aborted) {
      // ensure 超时 / 中止时 owner 可能已半启动：同样退役一次，确认关闭后调用方无需再退役
      const rr = await retireAcpxSession(cfg, acpxSessionRef(cfg, run.harness, run.cwd, run.session, { exposePaConfig: run.exposePaConfig }));
      fs.writeFileSync(
        run.logFile,
        [
          `# ${started} harness=${run.harness} tools=${run.tools} lark=${run.lark} cwd=${run.cwd} session=${run.session}`,
          ...ensureLog,
          `# session cancel=${rr.cancelled ? "ok" : "failed"} close=${rr.closed ? "ok" : "failed"}`,
          "## prompt",
          run.prompt,
        ].join("\n"),
      );
      const detail = (e.stderr || e.stdout).trim();
      return {
        ok: false,
        exitCode: e.code,
        text: `acpx 会话 ${run.session} 创建失败（exit ${e.code}${e.timedOut ? "，超时" : ""}）${detail ? `：${detail.slice(0, 500)}` : ""}`,
        timedOut: e.timedOut,
        aborted,
        sessionClosed: rr.closed,
      };
    }
  }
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
  // 会话模式下本轮提示词由脱离的 queue owner 执行，结束提交方进程组并不会停止它：任何非成功结束（中止、兜底超时、
  // acpx 自身超时或异常退出）都立即退役会话（协作式 cancel + 真正结束 owner 及其子进程的 sessions close），
  // 再交还调用方（调用方随后可能 reset 回检查点、换会话重跑；失败的会话本就不会再续接）。
  // 只做 cancel 不够：acpx 的 cancel 只发协作式 session/cancel、最多等 2.5 秒就以 0 退出，不保证 agent 停手。
  let cancelNote = "";
  let sessionClosed: boolean | undefined;
  if (run.session && (r.code !== 0 || r.timedOut || run.signal?.aborted)) {
    const rr = await retireAcpxSession(cfg, acpxSessionRef(cfg, run.harness, run.cwd, run.session, { exposePaConfig: run.exposePaConfig }));
    sessionClosed = rr.closed;
    cancelNote = `# session cancel=${rr.cancelled ? "ok" : "failed"} close=${rr.closed ? "ok" : "failed"}`;
  }
  fs.writeFileSync(
    run.logFile,
    [
      `# ${started} harness=${run.harness} tools=${run.tools} lark=${run.lark} cwd=${run.cwd}${run.session ? ` session=${run.session}` : ""}`,
      ...ensureLog,
      `# acpx ${args.join(" ")}`,
      `# exit=${r.code} timedOut=${r.timedOut} aborted=${!!run.signal?.aborted}`,
      ...(cancelNote ? [cancelNote] : []),
      "## prompt",
      run.prompt,
      "## stdout",
      r.stdout,
      "## stderr",
      r.stderr,
    ].join("\n"),
  );
  try {
    usageRecorder?.(run, { stdout: r.stdout, stderr: r.stderr, code: r.code, durationMs: Math.max(0, Date.now() - Date.parse(started)) });
  } catch {
    // 用量解析失败不影响主流程
  }
  const aborted = !!run.signal?.aborted;
  return {
    ok: r.code === 0 && !r.timedOut && !aborted,
    exitCode: r.code,
    text: r.stdout.trim(),
    timedOut: r.timedOut,
    aborted,
    ...(sessionClosed !== undefined ? { sessionClosed } : {}),
  };
}

// ───────────────────────── acpx 持久会话 ─────────────────────────

/** acpx 会话名白名单（作为命令行参数传给 acpx，拒绝空白、引号、路径分隔符与以 - 开头的值）。 */
const ACPX_SESSION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** sessions ensure 的进程兜底超时：首次可能冷启动适配器（如 npx 拉包），给足时间。 */
const ACPX_SESSION_ENSURE_TIMEOUT_MS = 180_000;
/**
 * cancel / close 的进程兜底超时。runProcess 超时后还有约 10 秒 SIGTERM→SIGKILL 宽限，一次退役（cancel + close）
 * 最坏约 50 秒；加上中止提交方本身，优雅退出路径约 60 秒，仍在守护进程 90 秒优雅退出窗口内。
 */
const ACPX_SESSION_CANCEL_TIMEOUT_MS = 10_000; // acpx 只发协作式 session/cancel 并最多等 2.5 秒
const ACPX_SESSION_CLOSE_TIMEOUT_MS = 20_000; // 结束 owner 及其记录的子进程树
/** acpx 文档约定的退出码 4：会话不存在。 */
const ACPX_EXIT_NO_SESSION = 4;
/** acpx 0.23.0 对不存在的会话执行 sessions close 时以 1 退出，错误行形如 `[acpx] error: RUNTIME No named session ...`。 */
const ACPX_NO_SESSION_RE = /^\[acpx\] error:\s+(?:RUNTIME\s+)?No named session\b/m;

/**
 * 一个 acpx 具名会话的身份。acpx 按 (agent 选择器, cwd, name) 定位会话：`selector` 是建会话时的 `<agent>` 或
 * `--agent <cmd>`，cancel / close 默认只带它（不带 extraArgs，避免无关参数如失效的 --mcp-config 阻碍退役）；
 * `fingerprint` 记录建会话时的 --model 与 extraArgs：用于判断后续轮次能否续接（配置变了就换新会话），以及只带选择器的
 * close 报「会话不存在」时，带上其中的 extraArgs（不含 --model）再确认一次。
 */
export interface AcpxSessionRef {
  harness: string;
  name: string;
  cwd: string;
  selector: string[];
  fingerprint: string[];
}

function acpxAgentSelector(h: Harness): string[] {
  return h.agentCommand ? ["--agent", h.agentCommand] : [h.agent!];
}

/** 该 harness 能否使用 acpx 持久会话（codex-exec / doubao-cli 不经 acpx，回退为无状态调用）。 */
export function supportsAcpxSession(cfg: Config, harnessName: string): boolean {
  return cfg.harnesses[harnessName]?.type === "acpx";
}

/** 按当前 harness 配置构造会话身份（调用方应在建会话时持久化它）。 */
export function acpxSessionRef(
  cfg: Config,
  harnessName: string,
  cwd: string,
  name: string,
  opts: { exposePaConfig?: boolean } = {},
): AcpxSessionRef {
  const h = cfg.harnesses[harnessName];
  if (!h || h.type !== "acpx") throw new Error(`harness ${harnessName} 不是 acpx 类型`);
  const paCfg = opts.exposePaConfig && cfg.file ? [`--pa-config=${cfg.file}`] : [];
  return {
    harness: harnessName,
    name,
    cwd,
    selector: acpxAgentSelector(h),
    fingerprint: [...(h.model ? ["--model", h.model] : []), ...paCfg, ...h.extraArgs],
  };
}

function validSelector(v: unknown): v is string[] {
  if (!Array.isArray(v) || !v.every((a) => typeof a === "string" && a.trim() !== "")) return false;
  if (v.length === 1) return !v[0].startsWith("-");
  return v.length === 2 && v[0] === "--agent";
}

/**
 * 从持久化数据（账本 payload / steps 表）还原会话身份；字段不合法时返回 undefined，绝不把可疑值拼进命令行。
 * fingerprint 只校验为字符串数组：它来自建会话时我们自己的 harness 配置（extraArgs），与 runHarness 传给 acpx 的参数同源。
 */
export function parseAcpxSessionRef(v: unknown): AcpxSessionRef | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.harness !== "string" || typeof o.name !== "string" || typeof o.cwd !== "string" || !path.isAbsolute(o.cwd)) return undefined;
  if (!ACPX_SESSION_NAME_RE.test(o.name)) return undefined;
  if (!validSelector(o.selector)) return undefined;
  if (!Array.isArray(o.fingerprint) || !o.fingerprint.every((a) => typeof a === "string")) return undefined;
  return { harness: o.harness, name: o.name, cwd: o.cwd, selector: [...o.selector], fingerprint: [...(o.fingerprint as string[])] };
}

/**
 * 会话管理命令：只带建会话时记录的定位选择器；环境走与 harness 相同的守卫构造（零工具、零飞书），不暴露 PA_CONFIG。
 * 返回 ok（成功或会话已不存在）与 missing（会话已不存在）。
 */
async function runAcpxSessionMgmt(
  cfg: Config,
  ref: AcpxSessionRef,
  tail: string[],
  timeoutMs: number,
  extraArgs: string[] = [],
): Promise<{ ok: boolean; missing: boolean; detail: string }> {
  if (!parseAcpxSessionRef(ref)) return { ok: false, missing: false, detail: "会话身份不完整" };
  const h = cfg.harnesses[ref.harness];
  const mgmtRun: HarnessRun = { harness: ref.harness, prompt: "", cwd: ref.cwd, tools: "none", lark: "none", timeoutSec: 30, logFile: "" };
  const env = h ? buildHarnessEnv(cfg, mgmtRun, h) : scrubPersonalWebEnv(process.env);
  delete env.PA_CONFIG;
  const args = ["--cwd", ref.cwd, "--format", "quiet", ...extraArgs, ...ref.selector, ...tail];
  try {
    const r = await runProcess(cfg.bins.acpx, args, {
      cwd: fs.existsSync(ref.cwd) ? ref.cwd : undefined,
      env,
      stdinFd: "ignore",
      timeoutMs,
      group: true,
    });
    const detail = `${r.stderr}\n${r.stdout}`.trim().slice(0, 300);
    if (r.timedOut) return { ok: false, missing: false, detail: `超时 ${detail}` };
    // 会话不存在：文档约定退出码 4；acpx 0.23.0 的 sessions close 以 1 退出并打印 No named session（按行首锚定错误前缀，
    // 避免路径里恰好含这几个字的普通错误被误判）
    const missing = r.code === ACPX_EXIT_NO_SESSION || (r.code === 1 && ACPX_NO_SESSION_RE.test(`${r.stderr}\n${r.stdout}`));
    return { ok: r.code === 0 || missing, missing, detail };
  } catch (e) {
    return { ok: false, missing: false, detail: errMsg(e) };
  }
}

/**
 * 协作式取消会话里正在跑的提示词（acpx `cancel -s`：只发 session/cancel、最多等 2.5 秒，没有在跑或会话不存在时也以 0 退出）。
 * 成功只代表请求已送达，**不代表** agent 已停手；能确认停止的只有 sessions close。绝不抛错。
 */
async function cancelAcpxSession(cfg: Config, ref: AcpxSessionRef): Promise<boolean> {
  const r = await runAcpxSessionMgmt(cfg, ref, ["cancel", "-s", ref.name], ACPX_SESSION_CANCEL_TIMEOUT_MS);
  if (!r.ok) log("warn", "取消 acpx 会话提示词失败", { harness: ref.harness, session: ref.name, err: r.detail });
  return r.ok;
}

/**
 * 退役一个具名会话：先协作式取消在跑的提示词（给 agent 体面收尾的机会），再 `sessions close`（acpx 结束 queue owner
 * 及其记录的子进程树）。绝不抛错。`closed` 为 true（关闭成功或会话已不存在）才代表旧执行者确已停止；
 * 否则调用方必须按「无法确认旧执行者已停止」保守处理（fail-closed）——cancel 的成功不能替代 close。
 */
export async function retireAcpxSession(cfg: Config, ref: AcpxSessionRef): Promise<{ cancelled: boolean; closed: boolean }> {
  const cancelled = await cancelAcpxSession(cfg, ref);
  const close = ["sessions", "close", ref.name];
  let r = await runAcpxSessionMgmt(cfg, ref, close, ACPX_SESSION_CLOSE_TIMEOUT_MS);
  // 只带定位选择器时报「会话不存在」，可能是 extraArgs（如 --config 重定义了 agent）改变了 acpx 的会话定位：
  // 带上建会话时的 extraArgs 再确认一次（--model 不影响定位，不带），仍不存在（或关闭成功）才算已关闭，其它失败一律按未确认处理
  const lookupArgs = withoutModelArg(ref.fingerprint);
  if (r.missing && lookupArgs.length) r = await runAcpxSessionMgmt(cfg, ref, close, ACPX_SESSION_CLOSE_TIMEOUT_MS, lookupArgs);
  if (!r.ok) log("warn", "关闭 acpx 会话失败", { harness: ref.harness, session: ref.name, err: r.detail });
  return { cancelled, closed: r.ok };
}

function withoutModelArg(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--model") i++;
    else if (!args[i].startsWith("--model=") && !args[i].startsWith("--pa-config=")) out.push(args[i]);
  }
  return out;
}

/**
 * 供 `pa stop` / `pa down` / setup 重启等强制停机路径使用：并发退役运行中步骤登记的会话（steps.session 原始 JSON），
 * 避免多个并发派单时串行累加等待。不合法的记录直接跳过，绝不拼进命令行。
 */
export function acpxStepSessionRetirer(cfg: Config): (sessions: string[]) => Promise<void> {
  return async (sessions) => {
    const refs: AcpxSessionRef[] = [];
    for (const raw of sessions) {
      try {
        const ref = parseAcpxSessionRef(JSON.parse(raw));
        if (ref) refs.push(ref);
      } catch {
        // 不合法的记录跳过
      }
    }
    await Promise.allSettled(refs.map((ref) => retireAcpxSession(cfg, ref)));
  };
}

/** 守卫与透传入口需要真实可执行文件的绝对路径，否则会递归调用自己。 */
export function resolveBin(bin: string, searchPath = process.env.PATH ?? ""): string {
  if (path.isAbsolute(bin)) return bin;
  if (bin.includes(path.sep)) return path.resolve(bin);
  const skipDirs = wrapperDirSet();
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
  if (path.isAbsolute(name)) return fs.readFileSync(name, "utf8");
  const rel = name.includes("/") ? name : `prompts/${name}`;
  const direct = path.join(ROOT, rel);
  if (fs.existsSync(direct)) return fs.readFileSync(direct, "utf8");
  // 兼容已迁入 packages/workflow/prompts/ 与 packages/context/prompts/ 的提示词
  if (rel === `prompts/${path.basename(rel)}`) {
    const base = path.basename(rel);
    const wfPrompt = path.join(REPO_ROOT, "packages", "workflow", "prompts", base);
    if (fs.existsSync(wfPrompt)) return fs.readFileSync(wfPrompt, "utf8");
    const ctxPrompt = path.join(REPO_ROOT, "packages", "context", "prompts", base);
    if (fs.existsSync(ctxPrompt)) return fs.readFileSync(ctxPrompt, "utf8");
  }
  return fs.readFileSync(direct, "utf8");
}

/**
 * codex-exec：直接调用本机已登录的 codex CLI（不保存会话），提示词从标准输入传入，
 * 最终回复写到临时文件读回；沙箱档位由 inspectCodexSandbox(h) 决定（未显式配置时默认 read-only），
 * 并接通飞书守卫 / bytedcli PATH。
 */
async function runCodexExec(cfg: Config, run: HarnessRun, h: Config["harnesses"][string]): Promise<HarnessResult> {
  const sb = inspectCodexSandbox(h);
  if (run.requireWrite && sb.mode === "read-only") {
    const howFix = sb.explicitInArgs
      ? "请先移除 extraArgs 中的只读沙箱参数（-s / --sandbox / -c sandbox_mode=read-only）并设置 sandbox: danger-full-access，或改用 acpx / doubao-cli"
      : "请在配置中设置 sandbox: danger-full-access 或改用 acpx / doubao-cli";
    throw new Error(`harness ${run.harness} 是只读 codex-exec（sandbox=read-only），不能执行需要写权限的任务；${howFix}`);
  }
  const cmd = h.cmd || "codex";
  fs.mkdirSync(run.cwd, { recursive: true });
  const outFile = path.join(run.cwd, `.codex-last-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
  // -o 用相对 cwd 的文件名：codex 0.169 在部分路径（如经符号链接的家目录）下打开绝对路径会报 "Not a directory"
  const args = ["exec", "--skip-git-repo-check"];
  if (!sb.explicitInArgs) {
    const effective = run.tools === "write" ? (sb.mode === "external" ? "read-only" : sb.mode) : "read-only";
    args.push("--sandbox", effective);
  }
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
    usageRecorder?.(run, { stdout: r.stdout, stderr: r.stderr, code: r.code, durationMs: Math.max(0, Date.now() - Date.parse(started)) });
  } catch {
    // 忽略
  }
  const aborted = !!run.signal?.aborted;
  return { ok: r.code === 0 && !r.timedOut && !aborted, exitCode: r.code, text, timedOut: r.timedOut, aborted };
}

const DOUBAO_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** 从 doubao CLI 的 stderr 中提取启动建会话时输出的首条会话 ID（正序扫描，防止后续工具输出伪造 JSON 行删错他人会话）。 */
export function extractDoubaoSessionId(stderr: string): string | undefined {
  const lines = stderr.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith("{")) continue;
    try {
      const obj = JSON.parse(line) as { type?: unknown; session_id?: unknown };
      if (obj.type === "session" && typeof obj.session_id === "string" && DOUBAO_SESSION_ID_RE.test(obj.session_id)) {
        return obj.session_id;
      }
    } catch {
      // 忽略非 JSON 行
    }
  }
  return undefined;
}

export function isDoubaoResumed(extraArgs: string[]): boolean {
  return extraArgs.some((a) => a === "--resume" || a.startsWith("--resume=") || a === "-c" || a === "--continue");
}

function buildDoubaoMgmtEnv(h: Harness): NodeJS.ProcessEnv {
  const { baseEnv } = resolveHarnessBaseEnv(h);
  return {
    ...baseEnv,
    DOUBAO_CLI_NO_UPDATE_CHECK: "1",
  };
}

/** 删除指定的 doubao-cli 云端会话（stdinFd: "ignore" 规避 Linux socketpair；绝不抛错中断主流程）。 */
export async function deleteDoubaoSession(
  cfg: Config,
  harnessName: string,
  sessionId: string,
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<{ ok: boolean; detail: string }> {
  if (!DOUBAO_SESSION_ID_RE.test(sessionId)) return { ok: false, detail: "invalid session_id" };
  const h = cfg.harnesses[harnessName];
  if (!h || h.type !== "doubao-cli") return { ok: false, detail: "not doubao-cli" };
  const cmd = h.cmd || "doubao";
  try {
    const del = await runProcess(cmd, ["delete", sessionId, "--yes"], {
      cwd: opts.cwd ?? cfg.dataDir,
      env: opts.env ?? buildDoubaoMgmtEnv(h),
      stdinFd: "ignore",
      timeoutMs: opts.timeoutMs ?? 15_000,
      group: true,
    });
    if (del.code === 0 && !del.timedOut) return { ok: true, detail: "" };
    const detail = (del.stderr || del.stdout || `exit ${del.code}`).trim().slice(0, 200);
    log("warn", "清理豆包会话失败", { harness: harnessName, session_id: sessionId, err: detail });
    return { ok: false, detail };
  } catch (e) {
    const detail = errMsg(e).slice(0, 200);
    log("warn", "清理豆包会话异常", { harness: harnessName, session_id: sessionId, err: detail });
    return { ok: false, detail };
  }
}

/** 重命名指定的 doubao-cli 云端会话（best-effort，失败仅记日志不抛错）。 */
export async function renameDoubaoSession(
  cfg: Config,
  harnessName: string,
  sessionId: string,
  title: string,
  opts: { cwd?: string; timeoutMs?: number } = {},
): Promise<boolean> {
  const cleanTitle = title.replace(/[\r\n]+/g, " ").trim().slice(0, 80);
  if (!cleanTitle || !DOUBAO_SESSION_ID_RE.test(sessionId)) return false;
  const h = cfg.harnesses[harnessName];
  if (!h || h.type !== "doubao-cli") return false;
  const cmd = h.cmd || "doubao";
  try {
    const r = await runProcess(cmd, ["rename", sessionId, cleanTitle], {
      cwd: opts.cwd ?? cfg.dataDir,
      env: buildDoubaoMgmtEnv(h),
      stdinFd: "ignore",
      timeoutMs: opts.timeoutMs ?? 15_000,
      group: true,
    });
    if (r.code === 0 && !r.timedOut) return true;
    log("warn", "重命名豆包会话失败", { harness: harnessName, session_id: sessionId, title: cleanTitle, err: (r.stderr || r.stdout || `exit ${r.code}`).trim().slice(0, 200) });
    return false;
  } catch (e) {
    log("warn", "重命名豆包会话异常", { harness: harnessName, session_id: sessionId, title: cleanTitle, err: errMsg(e) });
    return false;
  }
}

/**
 * doubao-cli：直接调用本机已登录的豆包 CLI（`doubao -p -`，提示词走标准输入），
 * 接通飞书守卫 / bytedcli PATH 与权限档位（write → always_allow，read → ask_risky，none → ask_always）。
 * 当 ephemeral !== false、未指定 keepSession 且未续接已有会话时，调用结束后自动执行 `doubao delete <session_id> --yes` 清理云端临时会话。
 */
async function runDoubaoCli(cfg: Config, run: HarnessRun, h: Config["harnesses"][string]): Promise<HarnessResult> {
  const cmd = h.cmd || "doubao";
  fs.mkdirSync(run.cwd, { recursive: true });
  const perm = run.strictNoTools ? "ask_always" : run.tools === "write" ? "always_allow" : run.tools === "read" ? "ask_risky" : "ask_always";
  const hasPermOverride = h.extraArgs.some((a) => a === "--permission-mode" || a.startsWith("--permission-mode=") || a === "--dangerously-bypass-approvals-and-sandbox");
  const extraResumed = isDoubaoResumed(h.extraArgs);
  const resumeId = !run.strictNoTools && !extraResumed && run.resumeSessionId && DOUBAO_SESSION_ID_RE.test(run.resumeSessionId) ? run.resumeSessionId : "";
  const keepSession = run.strictNoTools ? false : Boolean(run.keepSession);
  const args = ["-C", run.cwd];
  if (!hasPermOverride) args.push("--permission-mode", perm);
  if (h.model) args.push("--model", h.model);
  if (resumeId) args.push("--resume", resumeId);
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
  const sessionId = extractDoubaoSessionId(r.stderr) ?? (resumeId || undefined);
  let cleanupNote = "";
  if (!keepSession && !resumeId && h.ephemeral !== false && !extraResumed && sessionId) {
    // 必须使用 stdinFd: "ignore"（/dev/null）而非默认 pipe（Linux 上为 socketpair，doubao 会直接拒绝启动）；
    // 主调用已中止（如守护进程停机）时不透传已中止 signal 以尽力清理孤儿会话，同时将清理超时缩至 5s 避免拖慢停机。
    const del = await deleteDoubaoSession(cfg, run.harness, sessionId, {
      cwd: run.cwd,
      env,
      timeoutMs: run.signal?.aborted ? 5_000 : 15_000,
    });
    cleanupNote = del.ok ? `deleted:${sessionId}` : `failed:${sessionId}(${del.detail})`;
  }
  const text = r.stdout.trim();
  fs.writeFileSync(
    run.logFile,
    [
      `# ${started} harness=${run.harness} type=doubao-cli tools=${run.tools} lark=${run.lark} cwd=${run.cwd}${resumeId ? ` resume=${resumeId}` : ""}${sessionId ? ` session=${sessionId}` : ""}${cleanupNote ? ` cleanup=${cleanupNote}` : ""}`,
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
    usageRecorder?.(run, { stdout: r.stdout, stderr: r.stderr, code: r.code, durationMs: Math.max(0, Date.now() - Date.parse(started)) });
  } catch {
    // 忽略
  }
  const aborted = !!run.signal?.aborted;
  const stderrSummary = r.stderr.trim().slice(0, 500) || undefined;
  return { ok: r.code === 0 && !r.timedOut && !aborted, exitCode: r.code, text, timedOut: r.timedOut, aborted, sessionId, stderrSummary };
}
