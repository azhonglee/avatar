/**
 * 跨包契约测试：
 *   1. `packages/feishu-gateway`（协议真源）与 `packages/feishu/src/gateway-client`（独立客户端副本）
 *      的导出符号、常量、错误类、URL 校验函数与 `GatewayConfigSchema` 默认值严格一致，防止零源码导入后的协议漂移；
 *   2. 静态敏感环境变量剥离清单在 `src/util.ts`、`packages/feishu`、`packages/workflow` 三处 1:1 对齐，
 *      且宿主 `registerScrubbedEnvKeys` 动态扇出实时生效于 `packages/feishu` 的 `runProcess`。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as gwConfig from "../../../packages/feishu-gateway/src/config.ts";
import * as gwProtocol from "../../../packages/feishu-gateway/src/protocol.ts";
import * as clientConfig from "../../../packages/feishu/src/gateway-client/config.ts";
import * as clientProtocol from "../../../packages/feishu/src/gateway-client/protocol.ts";
import {
  runProcess as contextRunProcess,
  STATIC_SCRUBBED_ENV_KEYS as CONTEXT_STATIC_KEYS,
} from "../../../packages/context/src/index.ts";
import {
  runProcess as feishuRunProcess,
  STATIC_SCRUBBED_ENV_KEYS as FEISHU_STATIC_KEYS,
} from "../../../packages/feishu/src/official/index.ts";
import {
  runProcess as wfRunProcess,
  STATIC_SCRUBBED_ENV_KEYS as WF_STATIC_KEYS,
} from "../../../packages/workflow/src/index.ts";
import "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import "../src/context/index.ts";
import "../src/delivery/index.ts";
import { registerScrubbedEnvKeys, runProcess as avatarRunProcess } from "../src/util.ts";

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(APP_ROOT, "..", "..");

test("协议一致性契约：feishu-gateway/protocol.ts 与 feishu/gateway-client/protocol.ts 完全一致", () => {
  assert.deepEqual(Object.keys(clientProtocol).sort(), Object.keys(gwProtocol).sort());
  const gwSrc = fs.readFileSync(path.join(ROOT, "packages", "feishu-gateway", "src", "protocol.ts"), "utf8");
  const clientSrc = fs.readFileSync(path.join(ROOT, "packages", "feishu", "src", "gateway-client", "protocol.ts"), "utf8");
  assert.equal(clientSrc, gwSrc, "gateway-client/protocol.ts 与 feishu-gateway/protocol.ts 出现漂移，请同步更新");

  assert.equal(clientProtocol.MAX_REPLY_TEXT_BYTES, gwProtocol.MAX_REPLY_TEXT_BYTES);
  assert.equal(clientProtocol.MAX_CLIENT_DENY_RULES, gwProtocol.MAX_CLIENT_DENY_RULES);
  assert.equal(clientProtocol.MAX_CLIENT_DENY_RULE_LEN, gwProtocol.MAX_CLIENT_DENY_RULE_LEN);
  assert.equal(clientProtocol.GATEWAY_USER_SENDER_TYPE, gwProtocol.GATEWAY_USER_SENDER_TYPE);
  assert.equal(clientProtocol.ENV_NAME_RE.source, gwProtocol.ENV_NAME_RE.source);

  const errGw = new gwProtocol.GatewayHttpError(403, "chat_denied", "denied", true);
  const errCl = new clientProtocol.GatewayHttpError(403, "chat_denied", "denied", true);
  assert.equal(errCl.statusCode, errGw.statusCode);
  assert.equal(errCl.code, errGw.code);
  assert.equal(errCl.permanent, errGw.permanent);

  for (const host of ["127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0", "192.168.1.1"]) {
    assert.equal(clientProtocol.isLoopbackHostname(host), gwProtocol.isLoopbackHostname(host), `host=${host}`);
  }
  assert.equal(
    clientProtocol.validateLoopbackGatewayUrl("http://127.0.0.1:8787").toString(),
    gwProtocol.validateLoopbackGatewayUrl("http://127.0.0.1:8787").toString(),
  );
});

test("配置与客户端契约：GatewayConfigSchema 默认值与 client.ts 保持同步", () => {
  assert.deepEqual(clientConfig.GatewayConfigSchema.parse({}), gwConfig.GatewayConfigSchema.parse({}));
  assert.deepEqual(Object.keys(clientConfig).sort(), Object.keys(gwConfig).sort());
  const gwClientSrc = fs.readFileSync(path.join(ROOT, "packages", "feishu-gateway", "src", "client.ts"), "utf8");
  const feishuClientSrc = fs.readFileSync(path.join(ROOT, "packages", "feishu", "src", "gateway-client", "client.ts"), "utf8");
  assert.equal(feishuClientSrc, gwClientSrc, "gateway-client/client.ts 与 feishu-gateway/client.ts 出现漂移，请同步更新");
});

test("安全边界：静态剥离清单四包 1:1 对齐且宿主 registerScrubbedEnvKeys 实时扇出到 packages/feishu 与 packages/context", async () => {
  const utilSrc = fs.readFileSync(path.join(APP_ROOT, "src", "util.ts"), "utf8");
  const hostStaticKeys = [...utilSrc.matchAll(/delete out\.([A-Z0-9_]+);/g)].map((m) => m[1]!).sort();
  assert.deepEqual([...FEISHU_STATIC_KEYS].sort(), hostStaticKeys);
  assert.deepEqual([...WF_STATIC_KEYS].sort(), hostStaticKeys);
  assert.deepEqual([...CONTEXT_STATIC_KEYS].sort(), hostStaticKeys);

  const key = "TEST_CROSS_PKG_FANOUT_TOKEN";
  const prev = process.env[key];
  process.env[key] = "top-secret-cross-pkg-token";
  registerScrubbedEnvKeys([key]);
  try {
    const rf = await feishuRunProcess(process.execPath, ["-e", `process.stdout.write(String(process.env.${key} ?? "SCRUBBED"))`]);
    assert.equal(rf.code, 0);
    assert.equal(rf.stdout, "SCRUBBED");

    const rc = await contextRunProcess(process.execPath, ["-e", `process.stdout.write(String(process.env.${key} ?? "SCRUBBED"))`]);
    assert.equal(rc.code, 0);
    assert.equal(rc.stdout, "SCRUBBED");

    const rw = await wfRunProcess(process.execPath, ["-e", `process.stdout.write(String(process.env.${key} ?? "SCRUBBED"))`]);
    assert.equal(rw.code, 0);
    assert.equal(rw.stdout, "SCRUBBED");

    const ra = await avatarRunProcess(process.execPath, ["-e", `process.stdout.write(String(process.env.${key} ?? "SCRUBBED"))`]);
    assert.equal(ra.code, 0);
    assert.equal(ra.stdout, "SCRUBBED");
  } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }

  // 端到端校验 loadConfig() 注册自定义 *_token_env 后自动扇出剥离至全部四包 runProcess
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "avatar-scrub-contract-"));
  const customKeys = [
    "CUSTOM_PW_GW_READ_TOKEN_TEST",
    "CUSTOM_PW_GW_REPLY_TOKEN_TEST",
    "CUSTOM_WIKI_TOKEN_TEST",
    "CUSTOM_PROVIDER_TOKEN_TEST",
  ] as const;
  const saved = new Map<string, string | undefined>();
  for (const k of customKeys) {
    saved.set(k, process.env[k]);
    process.env[k] = `secret-${k}`;
  }
  try {
    const cfgFile = path.join(tmp, "config.yaml");
    fs.writeFileSync(
      cfgFile,
      [
        "config_version: 2",
        `data_dir: ${JSON.stringify(path.join(tmp, "data"))}`,
        "owner:",
        '  open_id: "ou_owner"',
        "harnesses:",
        '  brain: { agent: "claude" }',
        "roles:",
        '  brain: "brain"',
        '  reviewer: "brain"',
        "delivery:",
        "  gateway:",
        `    read_token_env: ${customKeys[0]}`,
        `    reply_token_env: ${customKeys[1]}`,
        "  providers:",
        "    gh:",
        "      type: github",
        `      token_env: ${customKeys[3]}`,
        "context:",
        "  kb:",
        "    llm_wiki:",
        `      token_env: ${customKeys[2]}`,
        "",
      ].join("\n"),
    );
    loadConfig(cfgFile);
    const probe = `process.stdout.write(${JSON.stringify([...customKeys])}.map((k) => process.env[k] ?? "OK").join(":"))`;
    for (const [label, fn] of [
      ["avatar", avatarRunProcess],
      ["feishu", feishuRunProcess],
      ["workflow", wfRunProcess],
      ["context", contextRunProcess],
    ] as const) {
      const r = await fn(process.execPath, ["-e", probe]);
      assert.equal(r.code, 0, label);
      assert.equal(r.stdout, "OK:OK:OK:OK", `${label} runProcess 必须剥离 loadConfig 注册的自定义 *_token_env`);
    }
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
