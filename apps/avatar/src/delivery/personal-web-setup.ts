import { z } from "zod";
import {
  readGatewayYamlReadOnly as readGatewayYamlCore,
  runPersonalWebSetup as runPersonalWebSetupCore,
  type PersonalWebSetupOptions,
  type PersonalWebSetupResult,
  type SetupTokenOrigin,
} from "../../../../packages/feishu/src/gateway-client/index.ts";
import type { App } from "../app.ts";
import { ConfigSchema, REPO_ROOT, validateGatewayConfig } from "../config.ts";

export type { PersonalWebSetupOptions, PersonalWebSetupResult, SetupTokenOrigin };

export function readGatewayYamlReadOnly(
  explicitPath: string | undefined,
  env: NodeJS.ProcessEnv,
  rootDir = REPO_ROOT,
) {
  return readGatewayYamlCore(explicitPath, env, rootDir);
}

function isDaemonRunning(app: App): boolean {
  const hb = app.store.get("daemon.heartbeat");
  if (!hb) return false;
  const idx = hb.lastIndexOf("|");
  if (idx < 0) return false;
  const ms = Number(hb.slice(idx + 1));
  return Number.isFinite(ms) && Date.now() - ms < 60_000;
}

export function runPersonalWebSetup(app: App, opts: PersonalWebSetupOptions = {}): Promise<PersonalWebSetupResult> {
  return runPersonalWebSetupCore(
    {
      cfgFile: app.cfg.file,
      dataDir: app.cfg.dataDir,
      kv: app.store,
      currentGateway: app.cfg.delivery.gateway,
      yamlPath: ["delivery", "gateway"],
      rootDir: REPO_ROOT,
      configLabel: "Avatar",
      validateDocument: (jsObj) => {
        const parsedNext = ConfigSchema.safeParse(jsObj);
        if (!parsedNext.success) {
          throw new Error(`更新后的配置文件校验失败：\n${z.prettifyError(parsedNext.error)}`);
        }
        const pwIssues = validateGatewayConfig(parsedNext.data.delivery.gateway);
        if (pwIssues.length) {
          throw new Error(`个人 Web 网关配置校验失败：\n${pwIssues.map((i) => `- ${i.path}: ${i.message}`).join("\n")}`);
        }
        return {
          deliveryEnabled: parsedNext.data.delivery.enabled,
          gateway: parsedNext.data.delivery.gateway,
        };
      },
      applyGateway: (next) => {
        app.cfg.delivery.gateway = next;
      },
      isDaemonRunning: () => isDaemonRunning(app),
    },
    opts,
  );
}
