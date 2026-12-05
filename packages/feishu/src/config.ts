import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { expandHome, FEISHU_PKG_ROOT, registerScrubbedEnvKeys } from "./official/util.ts";
import { ENV_NAME_RE, validateLoopbackGatewayUrl } from "./gateway-client/protocol.ts";

export const FeishuGatewayClientConfigSchema = z.object({
  enabled: z.boolean().default(false),
  gateway_socket: z.string().default(""),
  gateway_url: z.string().default(""),
  read_token_env: z.string().default("FEISHU_GW_READ_TOKEN"),
  reply_token_env: z.string().default("FEISHU_GW_REPLY_TOKEN"),
  agent_trigger: z.boolean().default(false),
  send_replies: z.boolean().default(false),
  deny_chats: z.array(z.string()).default([]),
});

export type FeishuGatewayClientConfig = z.infer<typeof FeishuGatewayClientConfigSchema>;

export const FeishuConfigSchema = z.object({
  data_dir: z.string().default("~/.avatar-feishu"),
  bins: z
    .object({
      lark: z.string().default("lark-cli"),
    })
    .prefault({}),
  owner: z
    .object({
      open_id: z.string().default(""),
      timezone: z.string().default("Asia/Shanghai"),
    })
    .prefault({}),
  gateway: FeishuGatewayClientConfigSchema.prefault({}),
});

export interface FeishuConfig {
  file: string;
  dataDir: string;
  bins: { lark: string };
  owner: { open_id: string; timezone: string };
  gateway: FeishuGatewayClientConfig;
}

export function validateFeishuGatewayClientConfig(gw: FeishuGatewayClientConfig): Array<{ path: string; message: string }> {
  const issues: Array<{ path: string; message: string }> = [];
  const readEnv = gw.read_token_env.trim();
  const replyEnv = gw.reply_token_env.trim();
  if (readEnv && !ENV_NAME_RE.test(readEnv)) {
    issues.push({ path: "gateway.read_token_env", message: `环境变量名不合法：${readEnv}` });
  }
  if (replyEnv && !ENV_NAME_RE.test(replyEnv)) {
    issues.push({ path: "gateway.reply_token_env", message: `环境变量名不合法：${replyEnv}` });
  }
  if (readEnv && replyEnv && readEnv === replyEnv) {
    issues.push({ path: "gateway.reply_token_env", message: "read_token_env 与 reply_token_env 不能使用同一个环境变量名" });
  }
  const sock = gw.gateway_socket.trim();
  const url = gw.gateway_url.trim();
  if (gw.enabled && !sock && !url) {
    issues.push({ path: "gateway", message: "启用 gateway 时必须配置 gateway_socket 或 gateway_url" });
  }
  if (sock && url) {
    issues.push({ path: "gateway", message: "gateway_socket 与 gateway_url 不能同时设置" });
  }
  if (url) {
    try {
      validateLoopbackGatewayUrl(url);
    } catch (e) {
      issues.push({ path: "gateway.gateway_url", message: e instanceof Error ? e.message : String(e) });
    }
  }
  return issues;
}

export function defaultFeishuConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.FEISHU_CONFIG?.trim() || path.join(FEISHU_PKG_ROOT, "feishu.yaml");
}

export function loadFeishuConfig(
  file = defaultFeishuConfigPath(),
  opts: { required?: boolean; env?: NodeJS.ProcessEnv } = {},
): FeishuConfig {
  const env = opts.env ?? process.env;
  const required = opts.required ?? Boolean(env.FEISHU_CONFIG?.trim());
  let raw: unknown = {};
  try {
    raw = YAML.parse(fs.readFileSync(file, "utf8")) ?? {};
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && !required) raw = {};
    else if (code === "ENOENT") throw new Error(`找不到飞书配置文件 ${file}`);
    else throw new Error(`无法读取飞书配置文件 ${file}：${e instanceof Error ? e.message : String(e)}`);
  }
  const parsed = FeishuConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`飞书配置文件 ${file} 有误：\n${z.prettifyError(parsed.error)}`);
  }
  const issues = validateFeishuGatewayClientConfig(parsed.data.gateway);
  if (issues.length) {
    throw new Error(`飞书网关客户端配置有误：\n${issues.map((i) => `- ${i.path}: ${i.message}`).join("\n")}`);
  }
  registerScrubbedEnvKeys([parsed.data.gateway.read_token_env, parsed.data.gateway.reply_token_env]);
  const dataDir = path.resolve(expandHome(parsed.data.data_dir));
  fs.mkdirSync(dataDir, { recursive: true });
  return {
    file,
    dataDir,
    bins: parsed.data.bins,
    owner: parsed.data.owner,
    gateway: parsed.data.gateway,
  };
}
