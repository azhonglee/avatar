/**
 * 回归测试：acpx 内置 codex 适配器（@agentclientprotocol/codex-acp）未设 CODEX_PATH 时会回退内置旧版
 * @openai/codex，导致无法识别本机 ~/.codex/config.toml 中较新的模型。
 * 验证 buildHarnessEnv 通过 runHarness 仅在合适条件下自动透传 CODEX_PATH。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { runHarness } from "../src/harness.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-acpx-codex-path-"));
const binWithCodex = path.join(tmp, "bin-with-codex");
const binWithoutCodex = path.join(tmp, "bin-without-codex");
const binNonExecCodex = path.join(tmp, "bin-non-exec-codex");
const workDir = path.join(tmp, "work");
const fakeAcpx = path.join(tmp, "fake-acpx.sh");
const fakeLark = path.join(tmp, "fake-lark.sh");
const fakeCodex = path.join(binWithCodex, "codex");

fs.mkdirSync(binWithCodex, { recursive: true });
fs.mkdirSync(binWithoutCodex, { recursive: true });
fs.mkdirSync(binNonExecCodex, { recursive: true });
fs.mkdirSync(workDir, { recursive: true });

fs.writeFileSync(fakeCodex, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
fs.writeFileSync(path.join(binNonExecCodex, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o644 });
fs.writeFileSync(fakeLark, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
const quotedNode = `'${process.execPath.replace(/'/g, "'\\''")}'`;
// 兼容 exec 与 sessions ensure / prompt：将当前进程看到的 CODEX_PATH 状态以 JSON 行写入指定文件
fs.writeFileSync(
  fakeAcpx,
  [
    "#!/bin/sh",
    `exec ${quotedNode} -e '`,
    'const fs = require("node:fs");',
    'const out = process.env.CAPTURE_FILE;',
    'const rec = { argv: process.argv.slice(1), has: Object.hasOwn(process.env, "CODEX_PATH"), value: process.env.CODEX_PATH ?? null };',
    'if (out) fs.appendFileSync(out, JSON.stringify(rec) + "\\n");',
    'process.stdout.write("OK\\n");',
    `' -- "$@"`,
    "",
  ].join("\n"),
  { mode: 0o755 },
);

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface CapturedEnv {
  argv: string[];
  has: boolean;
  value: string | null;
}

let seq = 0;

async function invoke(
  harnessYaml: string,
  opts: {
    harnessName?: string;
    hostCodexPath?: string | undefined;
    session?: string;
    tools?: "none" | "read" | "write";
    lark?: "none" | "readonly" | "agent";
    strictNoTools?: boolean;
    mutateCfg?: (cfg: ReturnType<typeof loadConfig>) => void;
  } = {},
): Promise<CapturedEnv[]> {
  const id = ++seq;
  const captureFile = path.join(tmp, `capture-${id}.ndjson`);
  const cfgFile = path.join(tmp, `config-${id}.yaml`);
  const logFile = path.join(tmp, `run-${id}.log`);
  const harnessName = opts.harnessName ?? "codex";
  fs.writeFileSync(
    cfgFile,
    [
      "config_version: 2",
      `data_dir: ${JSON.stringify(path.join(tmp, "data"))}`,
      "bins:",
      `  acpx: ${JSON.stringify(fakeAcpx)}`,
      `  lark: ${JSON.stringify(fakeLark)}`,
      "harnesses:",
      harnessYaml,
      "roles:",
      `  brain: ${harnessName}`,
      "",
    ].join("\n"),
  );
  const cfg = loadConfig(cfgFile);
  opts.mutateCfg?.(cfg);

  const prevCapture = process.env.CAPTURE_FILE;
  const prevCodexPath = process.env.CODEX_PATH;
  const hadCodexPath = Object.hasOwn(process.env, "CODEX_PATH");
  process.env.CAPTURE_FILE = captureFile;
  if (opts.hostCodexPath === undefined) delete process.env.CODEX_PATH;
  else process.env.CODEX_PATH = opts.hostCodexPath;

  try {
    const res = await runHarness(cfg, {
      harness: harnessName,
      prompt: "ping",
      cwd: workDir,
      tools: opts.tools ?? "write",
      lark: opts.lark ?? "agent",
      strictNoTools: opts.strictNoTools,
      session: opts.session,
      timeoutSec: 30,
      logFile,
    });
    assert.equal(res.ok, true, `runHarness 失败：${res.text}`);
  } finally {
    if (prevCapture === undefined) delete process.env.CAPTURE_FILE;
    else process.env.CAPTURE_FILE = prevCapture;
    if (hadCodexPath) process.env.CODEX_PATH = prevCodexPath;
    else delete process.env.CODEX_PATH;
  }

  return fs
    .readFileSync(captureFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as CapturedEnv);
}

describe("acpx codex CODEX_PATH 自动透传", () => {
  it("内置 agent=codex 且未配置 CODEX_PATH 时，自动注入 PATH 中解析到的可执行 codex", async () => {
    const calls = await invoke(
      [
        "  codex:",
        "    agent: codex",
        "    env:",
        `      PATH: ${JSON.stringify(`${binNonExecCodex}${path.delimiter}${binWithCodex}`)}`,
      ].join("\n"),
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].has, true);
    assert.equal(calls[0].value, fakeCodex);
  });

  it("agent 名称大小写与首尾空白按 acpx 规范归一化识别", async () => {
    const calls = await invoke(
      [
        "  codex:",
        '    agent: " Codex "',
        "    env:",
        `      PATH: ${JSON.stringify(binWithCodex)}`,
      ].join("\n"),
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].value, fakeCodex);
  });

  it("持久会话的 sessions ensure 与 prompt 均继承自动注入的 CODEX_PATH", async () => {
    const calls = await invoke(
      [
        "  codex:",
        "    agent: codex",
        "    env:",
        `      PATH: ${JSON.stringify(binWithCodex)}`,
      ].join("\n"),
      { session: "sess-codex-1" },
    );
    assert.equal(calls.length, 2);
    assert.ok(calls[0].argv.includes("sessions") && calls[0].argv.includes("ensure"));
    assert.ok(calls[1].argv.includes("prompt"));
    assert.equal(calls[0].value, fakeCodex);
    assert.equal(calls[1].value, fakeCodex);
  });

  it("strictNoTools 零工具隔离模式下同样透传 CODEX_PATH", async () => {
    const calls = await invoke(
      [
        "  codex:",
        "    agent: codex",
        "    env:",
        `      PATH: ${JSON.stringify(binWithCodex)}`,
      ].join("\n"),
      { tools: "none", lark: "none", strictNoTools: true },
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].value, fakeCodex);
  });

  it("harness.env 显式设置 CODEX_PATH 时保持原值不覆盖", async () => {
    const calls = await invoke(
      [
        "  codex:",
        "    agent: codex",
        "    env:",
        `      PATH: ${JSON.stringify(binWithCodex)}`,
        "      CODEX_PATH: /custom/bin/codex",
      ].join("\n"),
    );
    assert.equal(calls[0].has, true);
    assert.equal(calls[0].value, "/custom/bin/codex");
  });

  it('harness.env 显式设置 CODEX_PATH: "" 时视为退回适配器内置版本，不自动注入且覆盖宿主值', async () => {
    const harnessYaml = [
      "  codex:",
      "    agent: codex",
      "    env:",
      `      PATH: ${JSON.stringify(binWithCodex)}`,
      '      CODEX_PATH: ""',
    ].join("\n");
    const calls = await invoke(harnessYaml);
    assert.equal(calls[0].has, true);
    assert.equal(calls[0].value, "");

    const overrideHost = await invoke(harnessYaml, { hostCodexPath: "/host/bin/codex" });
    assert.equal(overrideHost[0].has, true);
    assert.equal(overrideHost[0].value, "");
  });

  it("宿主环境已有非空 CODEX_PATH 时优先保留；为空白时回退自动解析", async () => {
    const harnessYaml = [
      "  codex:",
      "    agent: codex",
      "    env:",
      `      PATH: ${JSON.stringify(binWithCodex)}`,
    ].join("\n");
    const kept = await invoke(harnessYaml, { hostCodexPath: "/host/bin/codex" });
    assert.equal(kept[0].value, "/host/bin/codex");

    const filled = await invoke(harnessYaml, { hostCodexPath: "   " });
    assert.equal(filled[0].value, fakeCodex);
  });

  it("PATH 含相对路径时，自动注入的 CODEX_PATH 归一为绝对路径", async () => {
    const relBin = path.relative(process.cwd(), binWithCodex) || ".";
    assert.equal(path.isAbsolute(relBin), false);
    const calls = await invoke(
      [
        "  codex:",
        "    agent: codex",
        "    env:",
        `      PATH: ${JSON.stringify(relBin)}`,
      ].join("\n"),
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].value, fakeCodex);
    assert.equal(path.isAbsolute(calls[0].value!), true);
  });

  it("harness PATH 中找不到 codex 时不设置 CODEX_PATH，也不越界读取宿主 PATH", async () => {
    const prevPath = process.env.PATH;
    process.env.PATH = `${binWithCodex}${path.delimiter}${prevPath ?? ""}`;
    try {
      const calls = await invoke(
        [
          "  codex:",
          "    agent: codex",
          "    env:",
          `      PATH: ${JSON.stringify(binWithoutCodex)}`,
        ].join("\n"),
      );
      assert.equal(calls[0].has, false);
      assert.equal(calls[0].value, null);
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
  });

  it("未配置 harness.env.PATH 时，默认从宿主 process.env.PATH 解析 codex", async () => {
    const prevPath = process.env.PATH;
    process.env.PATH = `${binWithCodex}${path.delimiter}${prevPath ?? ""}`;
    try {
      const calls = await invoke(["  codex:", "    agent: codex"].join("\n"));
      assert.equal(calls.length, 1);
      assert.equal(calls[0].has, true);
      assert.equal(calls[0].value, fakeCodex);
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
  });

  it("非内置 codex 适配器（其他 agent 或 agentCommand）不注入 CODEX_PATH", async () => {
    const claudeCalls = await invoke(
      [
        "  claude:",
        "    agent: claude",
        "    env:",
        `      PATH: ${JSON.stringify(binWithCodex)}`,
      ].join("\n"),
      { harnessName: "claude" },
    );
    assert.equal(claudeCalls[0].has, false);

    const customCmdCalls = await invoke(
      [
        "  custom:",
        "    agentCommand: npx -y @agentclientprotocol/codex-acp@2.13.0",
        "    env:",
        `      PATH: ${JSON.stringify(binWithCodex)}`,
      ].join("\n"),
      { harnessName: "custom" },
    );
    assert.equal(customCmdCalls[0].has, false);

    // 内存构造的 Config 同时含 agent="codex" 与 agentCommand 时，与 acpxAgentSelector 一致优先走 agentCommand，不注入
    const bothCalls = await invoke(
      [
        "  both:",
        "    agentCommand: npx -y @agentclientprotocol/codex-acp@2.13.0",
        "    env:",
        `      PATH: ${JSON.stringify(binWithCodex)}`,
      ].join("\n"),
      {
        harnessName: "both",
        mutateCfg: (cfg) => {
          cfg.harnesses.both.agent = "codex";
        },
      },
    );
    assert.equal(bothCalls[0].has, false);
  });
});
