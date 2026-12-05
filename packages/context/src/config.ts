import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { registerScrubbedEnvKeys as registerFeishuScrubbedEnvKeys } from "../../feishu/src/official/index.ts";
import type { ContextHostConfig } from "./core/ports.ts";
import { CONTEXT_PKG_ROOT, expandHome, registerScrubbedEnvKeys, validateLlmWikiSourceSubdir, validateLlmWikiUrl } from "./core/util.ts";

const HarnessSchema = z.object({
  type: z.enum(["acpx", "codex-exec", "doubao-cli", "exec"]).default("acpx"),
  cmd: z.string().default(""),
  sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).optional(),
  agent: z.string().optional(),
  agentCommand: z.string().optional(),
  model: z.string().optional(),
  ephemeral: z.boolean().optional(),
  env: z.record(z.string(), z.string()).default({}),
  extraArgs: z.array(z.string()).default([]),
});

export const ContextStandaloneConfigSchema = z.object({
  config_version: z.literal(2, "config_version 必须为 2").default(2),
  data_dir: z.string().default("~/.avatar-context"),
  owner: z
    .object({
      open_id: z.string().default(""),
      timezone: z.string().default("Asia/Shanghai"),
    })
    .prefault({}),
  bins: z
    .object({
      lark: z.string().default("lark-cli"),
      acpx: z.string().default("acpx"),
      bytedcli: z.string().default("bytedcli"),
    })
    .prefault({}),
  applink_host: z.string().default("applink.feishu.cn"),
  lark_web: z.string().default("https://feishu.cn"),
  harnesses: z.record(z.string(), HarnessSchema).default({}),
  roles: z
    .object({
      brain: z.string().default("claude"),
      worker: z.string().default(""),
      debug: z.string().default(""),
      reviewer: z.string().default(""),
    })
    .prefault({}),
  server: z
    .object({
      enabled: z.boolean().default(true),
      host: z.string().default("127.0.0.1"),
      port: z.number().int().min(0).max(65535).default(7880),
    })
    .prefault({}),
  cards: z.object({ enabled: z.boolean().default(false) }).prefault({}),
  events: z
    .object({
      minutes: z.boolean().default(false),
      doc_comments: z.boolean().default(false),
    })
    .prefault({}),
  context: z
    .object({
      enabled: z.boolean().default(true),
      harness: z.string().default(""),
      understand: z.boolean().default(true),
      lookback_days: z.number().int().min(1).max(30).default(7),
      schedule: z
        .object({
          active_start: z.string().default("10:00"),
          active_end: z.string().default("23:30"),
          active_interval_min: z.number().int().min(1).max(1440).default(10),
          idle_interval_min: z.number().int().min(0).max(1440).default(60),
        })
        .prefault({}),
      sources: z
        .object({
          meego: z.boolean().default(false),
          im: z.boolean().default(true),
          minutes: z.boolean().default(true),
          calendar: z.boolean().default(true),
          tasks: z.boolean().default(true),
          docs: z.boolean().default(true),
        })
        .prefault({}),
      groups: z.enum(["smart", "spoken", "allowlist"]).default("smart"),
      focus: z
        .object({
          spoken_watch_hours: z.number().int().min(1).max(168).default(24),
          digest_interval_min: z.number().int().min(0).max(1440).default(180),
        })
        .prefault({}),
      session: z
        .object({
          mode: z.enum(["single", "project", "ephemeral"]).default("ephemeral"),
          max_turns: z.number().int().min(1).max(200).default(20),
          max_age_hours: z.number().int().min(1).max(168).default(24),
          delete_rotated: z.boolean().default(true),
        })
        .prefault({}),
      groups_allow: z.array(z.string()).default([]),
      groups_deny: z.array(z.string()).default([]),
      max_groups: z.number().int().min(1).max(200).default(40),
      bot_allow: z.array(z.string()).default(["Meego", "项目管理", "Codebase", "云文档", "审批", "智能纪要", "MLOps", "Bits"]),
      legacy_days: z.number().int().min(30).default(180),
      min_confidence: z.number().min(0).max(1).default(0.5),
      max_convs_per_cycle: z.number().int().min(1).default(30),
      not_important: z.array(z.string()).default(["阅读申请", "权限申请", "编辑权限", "审批待办", "临期权限", "权限.*续期"]),
      understand_parallel: z.number().int().min(1).max(8).default(2),
      proactive: z
        .object({
          morning: z.string().default("30 8 * * 1-5"),
          evening: z.string().default("30 18 * * 1-5"),
          weekly: z.string().default("0 17 * * 5"),
          nudge: z.boolean().default(true),
          autonomy: z
            .object({
              auto_close: z.boolean().default(true),
              mute_legacy: z.boolean().default(true),
              create_own_todo: z.boolean().default(false),
            })
            .prefault({}),
        })
        .prefault({}),
      kb: z
        .object({
          enabled: z.boolean().default(true),
          provider: z.enum(["feishu", "llm_wiki"]).default("feishu"),
          space_id: z.string().default(""),
          space_name: z.string().default("个人知识库"),
          nodes: z.array(z.string()).default(["00 Inbox", "会议纪要", "项目", "主题", "变更日志"]),
          minutes_notes: z.boolean().default(true),
          external_scope: z.enum(["shared_projects_and_manual", "manual_only", "off"]).default("shared_projects_and_manual"),
          llm_wiki: z
            .object({
              url: z.string().default("http://127.0.0.1:19828"),
              project: z.string().default("current"),
              token_env: z.string().default("LLM_WIKI_API_TOKEN"),
              token_file: z.string().default("~/.config/llm-wiki/api-token"),
              source_subdir: z.string().default("avatar"),
              sync_context: z.boolean().default(true),
              sync_min_confidence: z.number().min(0).max(1).default(0.7),
              rescan_cooldown_min: z.number().int().min(0).max(1440).default(120),
            })
            .prefault({}),
        })
        .prefault({}),
    })
    .prefault({}),
});

export function defaultContextConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.CONTEXT_CONFIG?.trim() || path.join(CONTEXT_PKG_ROOT, "context.yaml");
}

export function loadContextConfig(
  file = defaultContextConfigPath(),
  opts: { required?: boolean; env?: NodeJS.ProcessEnv } = {},
): ContextHostConfig & { file: string } {
  const env = opts.env ?? process.env;
  const required = opts.required ?? Boolean(env.CONTEXT_CONFIG?.trim());
  let raw: unknown = {};
  let fileExisted = false;
  try {
    raw = YAML.parse(fs.readFileSync(file, "utf8")) ?? {};
    fileExisted = true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && !required) raw = {};
    else if (code === "ENOENT") throw new Error(`找不到工作上下文配置文件 ${file}`);
    else throw new Error(`无法读取工作上下文配置文件 ${file}：${e instanceof Error ? e.message : String(e)}`);
  }
  if (fileExisted) {
    const ver = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>).config_version : undefined;
    if (ver !== 2) {
      throw new Error(`工作上下文配置文件 ${file} 缺少或使用旧版 config_version（当前：${String(ver)}，要求：2）`);
    }
  }
  const parsed = ContextStandaloneConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`工作上下文配置文件 ${file} 有误：\n${z.prettifyError(parsed.error)}`);
  }
  const d = parsed.data;
  if (d.context.kb.provider === "llm_wiki") {
    validateLlmWikiUrl(d.context.kb.llm_wiki.url);
    validateLlmWikiSourceSubdir(d.context.kb.llm_wiki.source_subdir);
  }
  const tokenEnv = d.context.kb.llm_wiki.token_env?.trim();
  if (tokenEnv) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv)) {
      throw new Error(`工作上下文配置文件 ${file} 的 context.kb.llm_wiki.token_env 非法环境变量名：${tokenEnv}`);
    }
    registerScrubbedEnvKeys([tokenEnv]);
    registerFeishuScrubbedEnvKeys([tokenEnv]);
  }
  const dataDir = path.resolve(expandHome(d.data_dir));
  for (const sub of ["logs", "runs", "workspace/context"]) {
    fs.mkdirSync(path.join(dataDir, sub), { recursive: true });
  }
  return {
    file,
    dataDir,
    owner: d.owner,
    bins: d.bins,
    applink_host: d.applink_host,
    lark_web: d.lark_web,
    harnesses: d.harnesses,
    roles: d.roles,
    server: d.server,
    cards: d.cards,
    events: d.events,
    context: d.context,
  };
}
