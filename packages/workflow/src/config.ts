import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import type { RepoSpec, WorkflowConfig } from "./types.ts";
import { expandHome, registerScrubbedEnvKeys, WORKFLOW_PKG_ROOT } from "./core/util.ts";

const ProviderSchema = z.object({
  type: z.enum(["github", "gitlab", "codebase"]),
  remote: z.string().default("origin"),
  base_url: z.string().default(""),
  token_env: z.string().optional(),
});

const RepoEntrySchema = z.union([
  z.string().min(1),
  z.object({
    path: z.string().min(1),
    verify: z.string().optional(),
    provider: z.string().optional(),
    target_branch: z.string().optional(),
  }),
]);

const HarnessSchema = z.object({
  type: z.enum(["acpx", "codex-exec", "exec"]).default("acpx"),
  cmd: z.string().default(""),
  sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).optional(),
  agent: z.string().optional(),
  agentCommand: z.string().optional(),
  model: z.string().optional(),
  env: z.record(z.string(), z.string()).default({}),
  extraArgs: z.array(z.string()).default([]),
});

export const WorkflowConfigSchema = z.object({
  data_dir: z.string().default("~/.avatar-workflow"),
  timezone: z.string().default("Asia/Shanghai"),
  bins: z
    .object({
      acpx: z.string().default("acpx"),
      bytedcli: z.string().default("bytedcli"),
    })
    .prefault({}),
  roles: z
    .object({
      brain: z.string().default("claude"),
      worker: z.string().default(""),
      reviewer: z.string().default(""),
    })
    .prefault({}),
  harnesses: z.record(z.string(), HarnessSchema).default({}),
  dispatch: z
    .object({
      default_harness: z.string().default(""),
      max_parallel: z.number().int().min(1).max(32).default(2),
      max_attempts: z.number().int().min(1).max(10).default(3),
      timeout_sec: z.number().int().min(10).max(14_400).default(1800),
      fix_rounds: z.number().int().min(0).max(10).default(2),
      worker_session: z.boolean().default(false),
      repos: z.record(z.string(), RepoEntrySchema).default({}),
    })
    .prefault({}),
  acceptance: z
    .object({
      on_unverified: z.enum(["needs_human", "review"]).default("needs_human"),
      verify_timeout_sec: z.number().int().min(5).max(7200).default(600),
      review_timeout_sec: z.number().int().min(5).max(7200).default(600),
      review_retries: z.number().int().min(0).max(5).default(1),
    })
    .prefault({}),
  delivery: z
    .object({
      default_provider: z.string().default(""),
      draft_pr: z.boolean().default(true),
      discard_retention_days: z.number().int().min(0).max(90).default(7),
      providers: z.record(z.string(), ProviderSchema).default({}),
    })
    .prefault({}),
  engine: z
    .object({
      lease_sec: z.number().int().min(10).max(3600).default(120),
      tick_ms: z.number().int().min(100).max(60_000).default(1000),
      retry_base_ms: z.number().int().min(100).max(300_000).default(5000),
      retry_max_ms: z.number().int().min(1000).max(3_600_000).default(300_000),
    })
    .prefault({}),
});

export function defaultWorkflowConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.WORKFLOW_CONFIG?.trim() || path.join(WORKFLOW_PKG_ROOT, "workflow.yaml");
}

export function resolveRepoSpec(cfg: Pick<WorkflowConfig, "dispatch">, ref: string): RepoSpec {
  const v = cfg.dispatch.repos[ref];
  if (v === undefined) return { path: path.resolve(expandHome(ref)) };
  if (typeof v === "string") return { path: path.resolve(expandHome(v)) };
  return { path: path.resolve(expandHome(v.path)), verify: v.verify, provider: v.provider, target_branch: v.target_branch };
}

export function loadWorkflowConfig(
  file = defaultWorkflowConfigPath(),
  opts: { required?: boolean; env?: NodeJS.ProcessEnv } = {},
): WorkflowConfig & { file: string } {
  const env = opts.env ?? process.env;
  const required = opts.required ?? Boolean(env.WORKFLOW_CONFIG?.trim());
  let raw: unknown = {};
  try {
    raw = YAML.parse(fs.readFileSync(file, "utf8")) ?? {};
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && !required) raw = {};
    else if (code === "ENOENT") throw new Error(`找不到工作流配置文件 ${file}`);
    else throw new Error(`无法读取工作流配置文件 ${file}：${e instanceof Error ? e.message : String(e)}`);
  }
  const parsed = WorkflowConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`工作流配置文件 ${file} 有误：\n${z.prettifyError(parsed.error)}`);
  }
  const d = parsed.data;
  registerScrubbedEnvKeys(Object.values(d.delivery.providers).map((p) => p.token_env ?? ""));
  const dataDir = path.resolve(expandHome(d.data_dir));
  for (const sub of ["logs", "runs", "workspace", "worktrees"]) {
    fs.mkdirSync(path.join(dataDir, sub), { recursive: true });
  }
  return {
    file,
    dataDir,
    timezone: d.timezone,
    cliPrefix: "workflow",
    bins: d.bins,
    roles: d.roles,
    harnesses: d.harnesses,
    dispatch: d.dispatch,
    acceptance: d.acceptance,
    delivery: d.delivery,
    engine: d.engine,
    cardsEnabled: false,
  };
}
