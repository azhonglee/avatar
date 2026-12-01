import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultGatewayConfigPath, loadGatewayConfig } from "./config.ts";
import {
  createGatewayKeyFileIfAbsent,
  WebLoginStore,
  writeFile0600IfAbsent,
  type EncryptionKeySource,
  type WebLoginInspectResult,
} from "./feishu-web/index.ts";
import { GatewayStore, type ResolvedGatewayTokens } from "./store.ts";

const GATEWAY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const FALLBACK_GATEWAY_YAML = `# feishu-gateway 独立常驻网关配置（由 feishu-gateway init 生成，请勿提交到版本库）。
data_dir: ~/.feishu-gateway

listen:
  socket: ~/.feishu-gateway/run/gateway.sock
  socket_mode: "0660"
  host: ""
  port: 0

allow_reply: false
deny_chats: []
retention_days: 7
delivery_retention_days: 30
timezone: Asia/Shanghai
`;

export interface InitGatewayOptions {
  /** 指定网关配置文件路径；缺省使用 FEISHU_GW_CONFIG 或仓库根目录 gateway.yaml */
  configPath?: string;
  /** 若最近一次网关运行使用的是 systemd LoadCredential / 环境变量令牌，显式允许切换为本地文件模式 */
  forceFile?: boolean;
}

export interface InitGatewayResult {
  configFile: string;
  configStatus: "created" | "reused";
  dataDir: string;
  keyStatus: "created" | "reused" | "external";
  keySource: Exclude<EncryptionKeySource, "none">;
  keyFile?: string;
  tokens: ResolvedGatewayTokens;
  tokensStatus: "created" | "reused" | "external";
  credentialStatus: WebLoginInspectResult["status"];
  loggedIn: boolean;
  ownerLabel: string;
}

function readGatewayTemplate(): string {
  const examplePath = path.join(GATEWAY_ROOT, "gateway.example.yaml");
  try {
    return fs.readFileSync(examplePath, "utf8");
  } catch {
    return FALLBACK_GATEWAY_YAML;
  }
}

/** 仅当目标配置文件不存在时原子创建（0600），绝不覆盖已有配置。 */
function ensureGatewayConfigFile(cfgPath: string): "created" | "reused" {
  try {
    const st = fs.lstatSync(cfgPath);
    if (st.isDirectory()) {
      throw new Error(`配置文件路径 ${cfgPath} 是目录，无法作为 gateway.yaml`);
    }
    return "reused";
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }

  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  return writeFile0600IfAbsent(cfgPath, readGatewayTemplate()) === "created" ? "created" : "reused";
}

/**
 * 幂等初始化独立飞书个人 Web 网关（默认单机模式，不修改任何 shell rc 文件）：
 *   1. 若 gateway.yaml 不存在则从模板创建（0600），已存在则原样保留；
 *   2. 校验或生成严格 0600 的本地加密密钥 `<data_dir>/gw.key`（若环境变量或 systemd LoadCredential 已提供密钥则直接沿用，绝不覆盖已有密钥，且当已有加密会话文件却缺少原密钥时 fail-closed 中止）；
 *   3. 校验或生成读写分离双令牌 `tokens.json`（保留与 systemd LoadCredential / 环境变量令牌的防冲突保护）。
 */
export function initGateway(opts: InitGatewayOptions = {}): InitGatewayResult {
  const cfgPath = path.resolve(opts.configPath?.trim() || defaultGatewayConfigPath());
  const configStatus = ensureGatewayConfigFile(cfgPath);
  const cfg = loadGatewayConfig(cfgPath, { required: true });

  // 先完成密钥与已有会话文件前置校验，fail-closed 中止时不提前创建 gateway.db 或 tokens.json
  const loginStore = new WebLoginStore(cfg.dataDir);
  const keyInfo = loginStore.inspectEncryptionKey();

  let keyStatus: InitGatewayResult["keyStatus"];
  let keySource: InitGatewayResult["keySource"];
  let keyFile: string | undefined;
  let needsKeyFile = false;

  if (keyInfo.hasKey && (keyInfo.source === "env" || keyInfo.source === "credential")) {
    keyStatus = "external";
    keySource = keyInfo.source;
  } else if (keyInfo.hasKey && keyInfo.source === "file") {
    keyStatus = "reused";
    keySource = "file";
    keyFile = keyInfo.file ?? loginStore.keyFile;
  } else if (keyInfo.error) {
    const fix =
      keyInfo.errorKind === "mode"
        ? `；请执行 \`chmod 600 ${loginStore.keyFile}\` 修复权限后重试`
        : keyInfo.errorKind === "file_type"
          ? `；请移除异常的符号链接或非普通文件 ${loginStore.keyFile} 后重试`
          : "";
    throw new Error(`${keyInfo.error}${fix}`);
  } else {
    if (loginStore.exists()) {
      throw new Error(
        `检测到已有会话凭据文件 ${loginStore.file}，但当前未提供原加密密钥且缺少 ${loginStore.keyFile}；为避免生成不匹配的随机密钥导致旧会话无法解密，已中止初始化。请提供原 FEISHU_GW_KEY（或将原密钥写入 ${loginStore.keyFile} 并设为 0600），或先执行 \`feishu-gateway logout --local-only\` 清除旧凭据后再运行 \`feishu-gateway init\`。`,
      );
    }
    needsKeyFile = true;
    keyStatus = "created";
    keySource = "file";
    keyFile = loginStore.keyFile;
  }

  const store = new GatewayStore(cfg.dataDir);
  try {
    const tokensExisted = fs.existsSync(store.tokensFile);
    const tokens = store.resolveTokens({
      rejectConflictingFileGeneration: !opts.forceFile,
    });
    const tokensStatus: InitGatewayResult["tokensStatus"] =
      tokens.readSource !== "file" && tokens.replySource !== "file"
        ? "external"
        : tokensExisted
          ? "reused"
          : "created";

    if (needsKeyFile) {
      const created = createGatewayKeyFileIfAbsent(cfg.dataDir);
      keyStatus = created.status;
      keySource = "file";
      keyFile = created.file;
    }

    const inspected = loginStore.inspect();
    const loggedIn = inspected.status === "ok";
    const ownerLabel = loggedIn ? inspected.login.owner_name || inspected.login.owner_id : "";

    return {
      configFile: cfg.file,
      configStatus,
      dataDir: cfg.dataDir,
      keyStatus,
      keySource,
      ...(keyFile ? { keyFile } : {}),
      tokens,
      tokensStatus,
      credentialStatus: inspected.status,
      loggedIn,
      ownerLabel,
    };
  } finally {
    store.close();
  }
}
