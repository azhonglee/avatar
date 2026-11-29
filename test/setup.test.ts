import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import YAML from "yaml";
import { loadConfig } from "../src/config.ts";
import { parseLarkAuthStatus } from "../src/doctor.ts";
import { createApp } from "../src/app.ts";
import { serverToken, verifyLoginTicket } from "../src/server/index.ts";
import { writeConfigAtomic } from "../src/settings.ts";
import {
  SetupCancelledError,
  buildGatewaySubprocessEnv,
  buildHarnessCandidates,
  createTerminalPromptIO,
  inspectLocalGatewayMatch,
  runPaDown,
  runPaSetup,
  runPaUp,
  type ChoiceOption,
  type EnvironmentProbe,
  type PromptIO,
  type SetupDeps,
} from "../src/setup.ts";
import { registerScrubbedEnvKeys, type ProcResult, type RunOpts } from "../src/util.ts";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PA_CLI = path.join(ROOT, "src", "cli.ts");
const GW_CLI = path.join(ROOT, "src", "gateway", "cli.ts");

function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withTmp<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = makeTmp(prefix);
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

/** 内存脚本化 PromptIO，支持离线精确模拟所有交互选择并记录 suspend() 调用。 */
function createScriptedIO(
  answers: Array<string | boolean>,
  opts: { isTTY?: boolean } = {},
): PromptIO & { lines: string[]; recordedChoices: ChoiceOption[][]; suspendCount: number; remaining: () => number } {
  const queue = [...answers];
  const lines: string[] = [];
  const recordedChoices: ChoiceOption[][] = [];
  let suspendCount = 0;

  const next = (kind: string, prompt: string): string | boolean => {
    if (!queue.length) {
      throw new Error(`ScriptedIO 答案已耗尽（等待 ${kind}: ${prompt}）`);
    }
    return queue.shift()!;
  };

  return {
    isTTY: opts.isTTY ?? true,
    lines,
    recordedChoices,
    get suspendCount() {
      return suspendCount;
    },
    remaining: () => queue.length,
    print(line = "") {
      lines.push(line);
    },
    async ask(prompt, o = {}) {
      const a = next("ask", prompt);
      const raw = typeof a === "string" ? a : String(a);
      const val = raw === "" && o.defaultValue !== undefined ? o.defaultValue : raw;
      const err = o.validate?.(val);
      if (err) throw new Error(`ScriptedIO 校验失败：${err}`);
      return val;
    },
    async confirm(prompt, defaultYes = true) {
      const a = next("confirm", prompt);
      if (typeof a === "boolean") return a;
      if (a === "") return defaultYes;
      return ["y", "yes", "true"].includes(a.toLowerCase());
    },
    async choose<T extends string>(prompt: string, options: ChoiceOption<T>[], defaultValue?: T): Promise<T> {
      recordedChoices.push(options);
      const a = next("choose", prompt);
      const raw = String(a);
      if (raw === "") {
        const def = defaultValue ? options.find((o) => o.value === defaultValue) : undefined;
        return (def ?? options[0]).value;
      }
      const match = options.find((o) => o.value === raw);
      if (!match) {
        throw new Error(`ScriptedIO 无效选项 "${raw}"，可选：${options.map((o) => o.value).join(", ")}`);
      }
      return match.value;
    },
    suspend() {
      suspendCount += 1;
    },
    close() {
      // no-op
    },
  };
}

function makeReadyDoctorReport() {
  return {
    ready: true,
    checks: [{ id: "node", title: "Node.js 版本", status: "ok" as const, detail: "Node 22.15.0", fix: "" }],
  };
}

function mockStarted(dataDir: string, pid: number) {
  return {
    status: "started" as const,
    pid,
    logFile: path.join(dataDir, "logs", "daemon.log"),
    lockFile: path.join(dataDir, "daemon.lock"),
  };
}

function makeStubRoot(dir: string, opts: { withWebDist?: boolean; withExample?: boolean } = {}): string {
  const rootDir = path.join(dir, "repo");
  fs.mkdirSync(rootDir, { recursive: true });
  if (opts.withExample !== false) {
    fs.copyFileSync(path.join(ROOT, "config.example.yaml"), path.join(rootDir, "config.example.yaml"));
  }
  if (opts.withWebDist !== false) {
    fs.mkdirSync(path.join(rootDir, "web", "dist"), { recursive: true });
    fs.writeFileSync(path.join(rootDir, "web", "dist", "index.html"), "<html></html>", "utf8");
  }
  return rootDir;
}

function writeBasicConfig(
  dir: string,
  opts: {
    dataDir?: string;
    personalWeb?: { enabled?: boolean; gateway_socket?: string; gateway_url?: string; send_replies?: boolean };
    serverEnabled?: boolean;
    ownerOpenId?: string;
  } = {},
): string {
  const cfgFile = path.join(dir, "config.yaml");
  const dataDir = opts.dataDir ?? path.join(dir, "pa-data");
  const pw = opts.personalWeb ?? {};
  fs.writeFileSync(
    cfgFile,
    `# 保留顶部注释
owner:
  open_id: "${opts.ownerOpenId ?? "ou_owner_test"}"
  timezone: Asia/Shanghai
data_dir: ${dataDir}
lark_web: https://feishu.cn
harnesses:
  claude:
    agent: claude
roles:
  brain: claude
  reviewer: ""
dispatch:
  default_harness: claude
server:
  enabled: ${opts.serverEnabled ?? true}
  host: 127.0.0.1
  port: 7878
context:
  enabled: true # 保留行尾注释
  understand: true
  personal_web:
    enabled: ${pw.enabled ?? false}
    gateway_socket: "${pw.gateway_socket ?? ""}"
    gateway_url: "${pw.gateway_url ?? ""}"
    read_token_env: FEISHU_GW_READ_TOKEN
    reply_token_env: FEISHU_GW_REPLY_TOKEN
    send_replies: ${pw.send_replies ?? false}
`,
    "utf8",
  );
  return cfgFile;
}

describe("pa setup 辅助工具与安全边界", () => {
  it("parseLarkAuthStatus 正确解析正常/过期/未初始化/机器人不可用等状态", () => {
    const now = Date.parse("2026-11-29T10:00:00Z");

    const okRes = parseLarkAuthStatus(
      JSON.stringify({
        identities: {
          user: { available: true, userName: "张三", openId: "ou_123", refreshExpiresAt: "2026-12-10T00:00:00Z" },
          bot: { available: true },
        },
      }),
      "",
      0,
      now,
    );
    assert.equal(okRes.status, "ok");
    assert.equal(okRes.userName, "张三");
    assert.equal(okRes.openId, "ou_123");
    assert.equal(okRes.needsConfigInit, false);

    const soonRes = parseLarkAuthStatus(
      JSON.stringify({
        ok: true,
        data: {
          identities: {
            user: { available: true, userName: "李四", openId: "ou_456", refreshExpiresAt: "2026-11-29T20:00:00Z" },
          },
        },
      }),
      "",
      0,
      now,
    );
    assert.equal(soonRes.status, "warn");
    assert.equal(soonRes.expiringSoon, true);

    const expiredRes = parseLarkAuthStatus(
      JSON.stringify({
        identities: {
          user: { available: true, userName: "王五", openId: "ou_789", refreshExpiresAt: "2026-11-28T00:00:00Z" },
        },
      }),
      "",
      0,
      now,
    );
    assert.equal(expiredRes.status, "fail");
    assert.equal(expiredRes.expired, true);

    const uninitRes = parseLarkAuthStatus("", "Error: app_id not configured, please run lark-cli config init", 1, now);
    assert.equal(uninitRes.status, "fail");
    assert.equal(uninitRes.needsConfigInit, true);

    const botDownRes = parseLarkAuthStatus(
      JSON.stringify({
        identities: {
          user: { available: true, userName: "张三", openId: "ou_123" },
          bot: { available: false, status: "disabled" },
        },
      }),
      "",
      0,
      now,
    );
    assert.equal(botDownRes.status, "fail");
    assert.equal(botDownRes.botAvailable, false);

    // 非对象 JSON 与 data: null 绝不抛 TypeError
    assert.equal(parseLarkAuthStatus("null", "", 0, now).status, "ok");
    assert.equal(parseLarkAuthStatus("123", "", 1, now).status, "fail");
    assert.equal(parseLarkAuthStatus("[]", "", 1, now).status, "fail");
    assert.equal(parseLarkAuthStatus(JSON.stringify({ ok: true, data: null }), "", 0, now).status, "ok");
  });

  it("buildGatewaySubprocessEnv 以 scrubPersonalWebEnv 为基底，不透传客户端令牌/CREDENTIALS_DIRECTORY 且剥离 NOTIFY_SOCKET/INVOCATION_ID", () => {
    registerScrubbedEnvKeys(["CUSTOM_SECRET_TEST_TOKEN"]);
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      PA_LOCK: "/tmp/pa.lock",
      PA_LOG: "/tmp/pa.log",
      PA_DAEMON_READY_FD: "9",
      FEISHU_GW_CONFIG: "~/custom-gw.yaml",
      FEISHU_GW_KEY: "gw-secret-key",
      FEISHU_GW_LOCK: "/tmp/gw.lock",
      FEISHU_GW_READ_TOKEN: "stale-client-read-token",
      FEISHU_GW_REPLY_TOKEN: "stale-client-reply-token",
      CREDENTIALS_DIRECTORY: "/run/credentials/personal-agent.service",
      NOTIFY_SOCKET: "/run/systemd/notify",
      INVOCATION_ID: "abc123",
      CUSTOM_SECRET_TEST_TOKEN: "should-be-scrubbed",
    };
    const outFromEnv = buildGatewaySubprocessEnv(env);
    assert.equal(outFromEnv.PATH, "/usr/bin");
    assert.equal(outFromEnv.FEISHU_GW_KEY, "gw-secret-key");
    assert.equal(outFromEnv.FEISHU_GW_LOCK, "/tmp/gw.lock");
    assert.equal(outFromEnv.FEISHU_GW_CONFIG, path.resolve(path.join(os.homedir(), "custom-gw.yaml")));
    // 绝不透传客户端侧令牌变量与 CREDENTIALS_DIRECTORY 给本机托管网关
    assert.equal(outFromEnv.FEISHU_GW_READ_TOKEN, undefined);
    assert.equal(outFromEnv.FEISHU_GW_REPLY_TOKEN, undefined);
    assert.equal(outFromEnv.CREDENTIALS_DIRECTORY, undefined);
    assert.equal(outFromEnv.NOTIFY_SOCKET, undefined);
    assert.equal(outFromEnv.INVOCATION_ID, undefined);
    assert.equal(outFromEnv.PA_LOCK, undefined);
    assert.equal(outFromEnv.PA_LOG, undefined);
    assert.equal(outFromEnv.PA_DAEMON_READY_FD, undefined);
    assert.equal(outFromEnv.CUSTOM_SECRET_TEST_TOKEN, undefined);

    const outExplicit = buildGatewaySubprocessEnv(env, "./rel-gw.yaml");
    assert.equal(outExplicit.FEISHU_GW_CONFIG, path.resolve("./rel-gw.yaml"));
  });

  it("inspectLocalGatewayMatch 精确区分本机/外部、显式缺失、互斥冲突、IPv6 与符号链接路径", async () => {
    await withTmp("pa-setup-match-", (dir) => {
      const sockPath = path.join(dir, "gw-run", "gateway.sock");
      const gwCfgFile = path.join(dir, "gateway.yaml");
      fs.writeFileSync(
        gwCfgFile,
        YAML.stringify({ data_dir: path.join(dir, "gw-data"), listen: { socket: sockPath, socket_mode: "0660" } }),
        "utf8",
      );

      // 1) 未启用
      const cfgOff = loadConfig(writeBasicConfig(dir, { personalWeb: { enabled: false } }));
      const mOff = inspectLocalGatewayMatch(cfgOff, { gatewayConfig: gwCfgFile, rootDir: dir });
      assert.equal(mOff.enabled, false);
      assert.equal(mOff.isLocalManaged, false);

      // 2) 匹配本机 socket（含符号链接路径规范化）
      const symlinkBase = path.join(dir, "link-run");
      fs.mkdirSync(path.join(dir, "gw-run"), { recursive: true });
      fs.symlinkSync(path.join(dir, "gw-run"), symlinkBase);
      const cfgLocal = loadConfig(
        writeBasicConfig(dir, { personalWeb: { enabled: true, gateway_socket: path.join(symlinkBase, "gateway.sock") } }),
      );
      const mLocal = inspectLocalGatewayMatch(cfgLocal, { gatewayConfig: gwCfgFile, rootDir: dir });
      assert.equal(mLocal.enabled, true);
      assert.equal(mLocal.isLocalManaged, true);

      // 3) 指向外部 systemd socket（不匹配本机 gateway.yaml）
      const cfgExt = loadConfig(
        writeBasicConfig(dir, { personalWeb: { enabled: true, gateway_socket: "/run/feishu-gateway/gateway.sock" } }),
      );
      const mExt = inspectLocalGatewayMatch(cfgExt, { gatewayConfig: gwCfgFile, rootDir: dir });
      assert.equal(mExt.enabled, true);
      assert.equal(mExt.isLocalManaged, false);

      // 4) 显式 --gateway-config 指向不存在的文件 -> fail-closed
      const mMissingExplicit = inspectLocalGatewayMatch(cfgLocal, {
        gatewayConfig: path.join(dir, "not-exists.yaml"),
        rootDir: dir,
      });
      assert.equal(mMissingExplicit.isLocalManaged, false);

      // 5) gateway.yaml 同时写 socket 与 host/port（互斥冲突）-> fail-closed
      const gwConflictFile = path.join(dir, "gateway-conflict.yaml");
      fs.writeFileSync(
        gwConflictFile,
        YAML.stringify({
          data_dir: path.join(dir, "gw-data"),
          listen: { socket: sockPath, host: "127.0.0.1", port: 7879 },
        }),
        "utf8",
      );
      const mConflict = inspectLocalGatewayMatch(cfgLocal, { gatewayConfig: gwConflictFile, rootDir: dir });
      assert.equal(mConflict.isLocalManaged, false);

      // 6) 匹配本机回环 TCP（含 IPv6 [::1]）
      const gwTcpFile = path.join(dir, "gateway-tcp.yaml");
      fs.writeFileSync(
        gwTcpFile,
        YAML.stringify({
          data_dir: path.join(dir, "gw-data"),
          listen: { socket: "", host: "::1", port: 7879 },
        }),
        "utf8",
      );
      const cfgTcp = loadConfig(
        writeBasicConfig(dir, { personalWeb: { enabled: true, gateway_url: "http://[::1]:7879/" } }),
      );
      const mTcp = inspectLocalGatewayMatch(cfgTcp, { gatewayConfig: gwTcpFile, rootDir: dir });
      assert.equal(mTcp.enabled, true);
      assert.equal(mTcp.isLocalManaged, true);
    });
  });

  it("buildHarnessCandidates 支持 dispatch_only 降权只读项、正确识别自定义 doubao(acpx) 与绝对路径 cmd", () => {
    const noAcpxProbe: EnvironmentProbe = {
      nodeVersion: "22.15.0",
      nodeOk: true,
      larkInstalled: true,
      larkVersion: "1.0.120",
      larkSupportsCards: true,
      gitInstalled: true,
      webDistBuilt: true,
      acpxInstalled: false,
      acpxVersion: "",
      acpxCustomAgents: new Set(),
      detectedBins: { claude: false, codex: true, gemini: false, doubao: true, dsh: false, trae: false },
    };
    const noAcpxOpts = buildHarnessCandidates(noAcpxProbe);
    assert.equal(noAcpxOpts[0].name, "doubao");
    assert.equal(noAcpxOpts[0].requiresAcpx, false);
    assert.equal(noAcpxOpts[1].name, "codex-cli");
    assert.equal(noAcpxOpts[1].supportsDispatch, true);
    assert.equal(noAcpxOpts[1].harness.sandbox, "danger-full-access");

    // 仅派单模式：默认 codex-cli（显式 danger-full-access）支持派单；
    // 未设 sandbox 的旧 codex-exec、-sread-only 与 -c sandbox_mode=read-only 均视为只读并降权到末尾
    const onlyCodexProbe: EnvironmentProbe = {
      ...noAcpxProbe,
      detectedBins: { claude: false, codex: true, gemini: false, doubao: false, dsh: false, trae: false },
    };
    const dispatchOpts = buildHarnessCandidates(
      onlyCodexProbe,
      {
        "codex-legacy": { type: "codex-exec", cmd: "codex", env: {}, extraArgs: ["-c", "model_reasoning_effort=medium"] },
        "codex-ro": { type: "codex-exec", cmd: "codex", env: {}, extraArgs: ["-sread-only"] },
        "codex-cfg-ro": { type: "codex-exec", cmd: "codex", env: {}, extraArgs: ["-c", "sandbox_mode=read-only"] },
        "codex-bypass": {
          type: "codex-exec",
          cmd: "codex",
          env: {},
          extraArgs: ["--sandbox", "read-only", "--dangerously-bypass-approvals-and-sandbox"],
        },
      },
      { mode: "dispatch_only" },
    );
    assert.equal(dispatchOpts[0].name, "codex-bypass");
    assert.equal(dispatchOpts[0].supportsDispatch, true);
    assert.equal(dispatchOpts.find((o) => o.name === "codex-cli")?.supportsDispatch, true);
    for (const roName of ["codex-legacy", "codex-ro", "codex-cfg-ro"]) {
      assert.equal(dispatchOpts.find((o) => o.name === roName)?.supportsDispatch, false, `${roName} 应视为只读`);
    }
    const tailNames = dispatchOpts.slice(-3).map((o) => o.name);
    assert.deepEqual(tailNames.sort(), ["codex-cfg-ro", "codex-legacy", "codex-ro"]);

    // 用户将 doubao 自定义为 acpx（如方舟 Ark）及自定义绝对路径 doubao-cli
    const withAcpxProbe: EnvironmentProbe = {
      ...noAcpxProbe,
      acpxInstalled: true,
      acpxVersion: "0.5.0",
      detectedBins: { claude: true, codex: false, gemini: false, doubao: false, dsh: false, trae: false },
    };
    const customOpts = buildHarnessCandidates(
      withAcpxProbe,
      {
        doubao: { type: "acpx", agent: "claude", cmd: "", model: "ark-model", env: {}, extraArgs: [] },
        "my-cli": { type: "doubao-cli", cmd: "/opt/bin/custom-doubao", env: {}, extraArgs: [] },
      },
      { isBinExecutable: (b) => b === "claude" || b === "/opt/bin/custom-doubao" },
    );
    const doubaoEntry = customOpts.find((c) => c.name === "doubao");
    assert.equal(doubaoEntry?.requiresAcpx, true);
    assert.match(doubaoEntry?.label ?? "", /acpx/);
    const myCliEntry = customOpts.find((c) => c.name === "my-cli");
    assert.equal(myCliEntry?.detected, true);
  });

  it("runPaSetup 选用 codex-cli 预设时将 sandbox: danger-full-access 持久化写入 config.yaml", async () => {
    await withTmp("pa-setup-codex-sandbox-", async (dir) => {
      const rootDir = path.join(dir, "repo");
      fs.mkdirSync(path.join(rootDir, "web", "dist"), { recursive: true });
      fs.writeFileSync(path.join(rootDir, "web", "dist", "index.html"), "<!doctype html>");
      const cfgFile = path.join(dir, "config.yaml");
      const io = createScriptedIO([
        "full", // 工作模式
        "codex-cli", // brain 选 codex-cli
        "", // reviewer 留空
        "https://feishu.cn", // 飞书域名
        "local", // 控制台仅本机
        false, // 跳过 lark-cli config init
        false, // 跳过 lark-cli auth login
        "off", // 个人 Web 保持关闭
      ]);
      const res = await runPaSetup({
        configPath: cfgFile,
        noStart: true,
        io,
        deps: {
          rootDir,
          home: dir,
          nodeVersion: "22.15.0",
          isBinExecutable: (bin) => ["lark-cli", "git", "codex"].includes(bin),
          resolveBin: (bin) => bin,
          runProc: async (cmd, args) => {
            if (args[0] === "--version") return { code: 0, stdout: "1.0.120\n", stderr: "", timedOut: false };
            if (cmd === "lark-cli") return { code: 1, stdout: "", stderr: "not logged in", timedOut: false };
            return { code: 0, stdout: "", stderr: "", timedOut: false };
          },
          runDoctor: async () => makeReadyDoctorReport(),
        },
      });
      assert.equal(res.configChanged, true);
      assert.equal(io.remaining(), 0);
      const parsed = loadConfig(cfgFile);
      assert.equal(parsed.roles.brain, "codex-cli");
      assert.equal(parsed.harnesses["codex-cli"]?.type, "codex-exec");
      assert.equal(parsed.harnesses["codex-cli"]?.sandbox, "danger-full-access");
      assert.match(fs.readFileSync(cfgFile, "utf8"), /sandbox:\s*danger-full-access/);
    });
  });

  it("writeConfigAtomic 支持 dotfiles 有效软链（原子更新目标并保留软链），拒绝悬空软链与 .bak 符号链接", async () => {
    await withTmp("pa-atomic-cfg-", (dir) => {
      const target = path.join(dir, "config.yaml");
      writeConfigAtomic(target, "a: 1\n");
      assert.equal(fs.statSync(target).mode & 0o777, 0o600);
      assert.equal(fs.existsSync(`${target}.bak`), false);

      writeConfigAtomic(target, "a: 2\n");
      assert.equal(fs.readFileSync(target, "utf8"), "a: 2\n");
      assert.equal(fs.readFileSync(`${target}.bak`, "utf8"), "a: 1\n");
      assert.equal(fs.statSync(`${target}.bak`).mode & 0o777, 0o600);

      // 有效符号链接（dotfiles 场景）：解析 realpath 原子写入真实目标并保留软链本身
      const dotfilesDir = path.join(dir, "dotfiles");
      fs.mkdirSync(dotfilesDir, { recursive: true });
      const realDotfile = path.join(dotfilesDir, "config.yaml");
      fs.writeFileSync(realDotfile, "a: 10\n", { mode: 0o600 });
      const linkTarget = path.join(dir, "link.yaml");
      fs.symlinkSync(realDotfile, linkTarget);
      writeConfigAtomic(linkTarget, "a: 20\n");
      assert.equal(fs.lstatSync(linkTarget).isSymbolicLink(), true, "原有符号链接必须保留");
      assert.equal(fs.readFileSync(realDotfile, "utf8"), "a: 20\n");
      assert.equal(fs.readFileSync(`${realDotfile}.bak`, "utf8"), "a: 10\n");

      // 悬空符号链接拒绝写入
      const danglingLink = path.join(dir, "dangling.yaml");
      fs.symlinkSync(path.join(dir, "nonexistent.yaml"), danglingLink);
      assert.throws(() => writeConfigAtomic(danglingLink, "a: 3\n"), /悬空符号链接/);

      // .bak 符号链接拒绝写入
      const target2 = path.join(dir, "cfg2.yaml");
      fs.writeFileSync(target2, "b: 1\n", { mode: 0o600 });
      fs.symlinkSync(target, `${target2}.bak`);
      assert.throws(() => writeConfigAtomic(target2, "b: 2\n"), /符号链接/);
      assert.equal(fs.readFileSync(target2, "utf8"), "b: 1\n");
    });
  });

  it("createTerminalPromptIO 支持校验重试、suspend 后恢复多轮提问、EOF 后不挂死及提问间隙 SIGINT", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let outText = "";
    output.on("data", (d: Buffer) => {
      outText += d.toString("utf8");
    });

    const io = createTerminalPromptIO(input, output, true);
    try {
      const p1 = io.ask("输入地址", {
        defaultValue: "https://feishu.cn",
        validate: (v) => (v.startsWith("https://") ? undefined : "必须 https"),
      });
      input.write("bad-url\n");
      input.write("\n");
      assert.equal(await p1, "https://feishu.cn");
      assert.match(outText, /必须 https/);

      // suspend() 释放后仍可继续多轮提问（不误置 eof）
      io.suspend();
      const p2 = io.choose(
        "选一个",
        [
          { value: "a", label: "选项A" },
          { value: "b", label: "选项B" },
        ],
        "b",
      );
      input.write("9\n1\n");
      assert.equal(await p2, "a");

      const p3 = io.confirm("继续吗", true);
      input.write("n\n");
      assert.equal(await p3, false);

      // EOF 触发取消后，再次提问也必须立刻抛 SetupCancelledError 绝不挂死
      const p4 = io.ask("将中断");
      input.end();
      await assert.rejects(p4, (err: unknown) => err instanceof SetupCancelledError);
      await assert.rejects(io.ask("EOF 后再问"), (err: unknown) => err instanceof SetupCancelledError);
    } finally {
      io.close();
    }

    // 提问间隙触发 SIGINT（模拟异步探测期间按 Ctrl+C）
    const input2 = new PassThrough();
    const output2 = new PassThrough();
    const io2 = createTerminalPromptIO(input2, output2, true);
    try {
      const first = io2.confirm("第一步", true);
      input2.write("y\n");
      assert.equal(await first, true);
      // 模拟下一次提问前 readline 收到 SIGINT（PassThrough 发送 \x03 或在无 waiter 期间通过关闭流测试）
      input2.end();
      await new Promise((r) => setTimeout(r, 10));
      await assert.rejects(io2.ask("异步之后再问"), (err: unknown) => err instanceof SetupCancelledError);
    } finally {
      io2.close();
    }
  });
});

describe("pa setup 交互引导全流程（离线模拟）", () => {
  it("冷启动完整引导：无 acpx 选豆包直连、自动清理未用 acpx 占位项、自动初始化并一键启动打印控制台链接", async () => {
    await withTmp("pa-setup-cold-", async (dir) => {
      const rootDir = makeStubRoot(dir, { withWebDist: true });
      const cfgFile = path.join(dir, "config.yaml");
      const dataDir = path.join(dir, "pa-data");

      // 在模板中把 data_dir 指向临时目录，绝不触碰 ~/.personal-agent
      const tplPath = path.join(rootDir, "config.example.yaml");
      fs.writeFileSync(
        tplPath,
        fs.readFileSync(tplPath, "utf8").replace("data_dir: ~/.personal-agent", `data_dir: ${dataDir}`),
        "utf8",
      );

      const io = createScriptedIO([
        "full", // 1) 工作模式
        "doubao", // 2) 主模型
        "", //    不配 reviewer
        "https://acme.feishu.cn/", // 3) 飞书域名（自动去末尾斜杠）
        "local", // 4) 仅本机 127.0.0.1
        "off", // 5) 暂不启用个人 Web
      ]);

      let initCalled = false;
      let startCalled = false;
      const deps: Partial<SetupDeps> = {
        rootDir,
        home: dir,
        nodeVersion: "22.15.0",
        isBinExecutable: (bin) => ["lark-cli", "git", "doubao"].includes(bin),
        resolveBin: (bin) => bin,
        runProc: async (cmd, args): Promise<ProcResult> => {
          if (cmd === "lark-cli" && args[0] === "--version") return { code: 0, stdout: "lark-cli 1.0.120\n", stderr: "", timedOut: false };
          if (cmd === "lark-cli" && args[0] === "auth") {
            return {
              code: 0,
              stdout: JSON.stringify({
                identities: {
                  user: { available: true, userName: "测试用户", openId: "ou_cold_1" },
                  bot: { available: true },
                },
              }),
              stderr: "",
              timedOut: false,
            };
          }
          return { code: 1, stdout: "", stderr: "unexpected", timedOut: false };
        },
        initApp: async (app) => {
          initCalled = true;
          app.cfg.owner.open_id = "ou_cold_1";
          app.store.set("owner.open_id", "ou_cold_1");
          app.store.set("board.tasklist", "tl_cold");
          app.store.set("kb.space", "sp_cold");
        },
        runDoctor: async () => makeReadyDoctorReport(),
        isPaLockHeld: () => false,
        startPaDaemon: async ({ dataDir: d }) => {
          startCalled = true;
          return mockStarted(d, 43210);
        },
      };

      const res = await runPaSetup({ configPath: cfgFile, io, deps });
      assert.equal(io.remaining(), 0);
      assert.equal(res.configCreated, true);
      assert.equal(res.configChanged, true);
      assert.equal(res.larkLoggedIn, true);
      assert.equal(res.initialized, true);
      assert.equal(res.personalWebMode, "off");
      assert.equal(res.doctorReady, true);
      assert.equal(res.paStarted, true);
      assert.equal(res.paRunning, true);
      assert.equal(res.consoleLinkPrinted, true);
      assert.equal(initCalled, true);
      assert.equal(startCalled, true);

      // 校验落盘 config.yaml 权限、注释与内容
      const stat = fs.statSync(cfgFile);
      assert.equal(stat.mode & 0o777, 0o600);
      const rawText = fs.readFileSync(cfgFile, "utf8");
      assert.match(rawText, /# personal-agent 配置/);

      const parsed = loadConfig(cfgFile);
      assert.equal(parsed.roles.brain, "doubao");
      assert.equal(parsed.roles.reviewer, "");
      assert.equal(parsed.dispatch.default_harness, "doubao");
      assert.equal(parsed.harnesses.doubao.type, "doubao-cli");
      // 模板中未被引用的 acpx 占位项已被清理，确保无 acpx 环境下 doctor 不误报
      assert.equal(Object.values(parsed.harnesses).some((h) => h.type === "acpx"), false);
      assert.equal(parsed.lark_web, "https://acme.feishu.cn");
      assert.equal(parsed.server.host, "127.0.0.1");
      assert.equal(parsed.context.personal_web.enabled, false);
      // 交互引导输出短期签名票据链接，绝不暴露永不过期的长期主令牌
      assert.equal(io.lines.some((l) => l.includes("/login?token=")), false);
      const ticketLine = io.lines.find((l) => l.includes("/login?ticket="));
      assert.ok(ticketLine, "交互引导应输出短期 ticket 登录链接");
      const m = ticketLine.match(/\/login\?ticket=([^\s]+)/);
      assert.ok(m?.[1]);
      const checkApp = createApp(parsed);
      try {
        assert.equal(verifyLoginTicket(serverToken(checkApp), m[1]), true);
      } finally {
        checkApp.store.db.close();
      }
    });
  });

  it("飞书未初始化未登录时，释放 TTY 依次引导 config init 与 auth login，再自动执行 initApp", async () => {
    await withTmp("pa-setup-login-", async (dir) => {
      const rootDir = makeStubRoot(dir);
      const cfgFile = writeBasicConfig(dir, { ownerOpenId: "" });

      let loggedIn = false;
      const calls: Array<{ cmd: string; args: string[]; inherit?: boolean }> = [];
      const io = createScriptedIO([
        true, // 沿用已有基础配置
        true, // 确认执行 lark-cli config init --new
        true, // 确认执行 lark-cli auth login --recommend
        "off", // 暂不启用个人 Web
      ]);

      const deps: Partial<SetupDeps> = {
        rootDir,
        home: dir,
        nodeVersion: "22.15.0",
        isBinExecutable: (bin) => ["lark-cli", "git", "acpx", "claude"].includes(bin),
        resolveBin: (bin) => bin,
        runProc: async (cmd, args, o?: RunOpts): Promise<ProcResult> => {
          calls.push({ cmd, args, inherit: o?.inheritStdio });
          if (args[0] === "--version") return { code: 0, stdout: "1.0.120\n", stderr: "", timedOut: false };
          if (cmd === "lark-cli" && args[0] === "auth" && args[1] === "status") {
            if (!loggedIn) {
              return { code: 1, stdout: "", stderr: "app_id not configured; run lark-cli config init", timedOut: false };
            }
            return {
              code: 0,
              stdout: JSON.stringify({
                identities: {
                  user: { available: true, userName: "小明", openId: "ou_xm" },
                  bot: { available: true },
                },
              }),
              stderr: "",
              timedOut: false,
            };
          }
          if (cmd === "lark-cli" && args[0] === "config" && args[1] === "init") {
            return { code: 0, stdout: "", stderr: "", timedOut: false };
          }
          if (cmd === "lark-cli" && args[0] === "auth" && args[1] === "login") {
            loggedIn = true;
            return { code: 0, stdout: "", stderr: "", timedOut: false };
          }
          return { code: 0, stdout: "", stderr: "", timedOut: false };
        },
        initApp: async (app) => {
          app.cfg.owner.open_id = "ou_xm";
          app.store.set("owner.open_id", "ou_xm");
          app.store.set("board.tasklist", "tl_xm");
          app.store.set("kb.space", "sp_xm");
        },
        runDoctor: async () => makeReadyDoctorReport(),
        isPaLockHeld: () => false,
        startPaDaemon: async ({ dataDir }) => mockStarted(dataDir, 10002),
      };

      const res = await runPaSetup({ configPath: cfgFile, io, deps });
      assert.equal(res.larkLoggedIn, true);
      assert.equal(res.initialized, true);
      assert.ok(io.suspendCount >= 2, "拉起两次交互式 lark-cli 前均应释放 TTY");
      assert.ok(calls.some((c) => c.cmd === "lark-cli" && c.args.join(" ") === "config init --new" && c.inherit === true));
      assert.ok(calls.some((c) => c.cmd === "lark-cli" && c.args.join(" ") === "auth login --recommend" && c.inherit === true));
    });
  });

  it("个人 Web 本机一键托管模式：init → 未登录时释放 TTY 扫码 login → run → 强制只读（noReply: true）接入", async () => {
    await withTmp("pa-setup-pw-local-", async (dir) => {
      const rootDir = makeStubRoot(dir);
      const cfgFile = writeBasicConfig(dir);
      const gwCfgFile = path.join(dir, "gateway.yaml");
      const gwSubCalls: Array<{ sub: string; inherit?: boolean }> = [];
      let receivedSetupOpts: Record<string, unknown> | undefined;

      const io = createScriptedIO([
        true, // 沿用基础配置
        "local", // 选择本机一键托管个人 Web 网关
      ]);

      const deps: Partial<SetupDeps> = {
        rootDir,
        home: dir,
        nodeVersion: "22.15.0",
        isBinExecutable: (bin) => ["lark-cli", "git", "acpx", "claude"].includes(bin),
        resolveBin: (bin) => bin,
        runProc: async (cmd, args, o?: RunOpts): Promise<ProcResult> => {
          if (args[0] === "--version") return { code: 0, stdout: "1.0.120\n", stderr: "", timedOut: false };
          if (cmd === "lark-cli" && args[0] === "auth") {
            return {
              code: 0,
              stdout: JSON.stringify({ identities: { user: { available: true, openId: "ou_owner_test" }, bot: { available: true } } }),
              stderr: "",
              timedOut: false,
            };
          }
          // 拦截通过 node 运行 src/gateway/cli.ts 的子进程调用
          const gwIdx = args.findIndex((a) => a.endsWith(path.join("src", "gateway", "cli.ts")));
          if (gwIdx >= 0) {
            const sub = args[gwIdx + 1];
            gwSubCalls.push({ sub, inherit: o?.inheritStdio });
            if (sub === "init") return { code: 0, stdout: "✅ 初始化完成\n", stderr: "", timedOut: false };
            if (sub === "status") {
              return {
                code: 0,
                stdout: JSON.stringify({ logged_in: false, credential_status: "missing" }),
                stderr: "",
                timedOut: false,
              };
            }
            if (sub === "login") return { code: 0, stdout: "✅ 登录成功\n", stderr: "", timedOut: false };
            if (sub === "run") return { code: 0, stdout: "✅ 飞书个人 Web 网关已在后台常驻启动（PID 5555）\n", stderr: "", timedOut: false };
          }
          return { code: 0, stdout: "", stderr: "", timedOut: false };
        },
        initApp: async (app) => {
          app.store.set("owner.open_id", "ou_owner_test");
          app.store.set("board.tasklist", "tl_1");
          app.store.set("kb.space", "sp_1");
        },
        runPersonalWebSetup: async (_app, o) => {
          receivedSetupOpts = o as Record<string, unknown>;
          return {
            configFile: cfgFile,
            configChanged: true,
            envFile: path.join(dir, "pa-data", "gateway.env"),
            endpointLabel: `unix://${path.join(dir, "gw.sock")}`,
            gatewaySocket: path.join(dir, "gw.sock"),
            gatewayUrl: "",
            sendReplies: false,
            readTokenEnv: "FEISHU_GW_READ_TOKEN",
            replyTokenEnv: "FEISHU_GW_REPLY_TOKEN",
            readTokenOrigin: "gateway_tokens",
            replyTokenStored: false,
            removedReplyTokenFromEnvFile: false,
            reachable: true,
            verifiedOnline: false,
            daemonRunning: false,
            warnings: [],
          };
        },
        runDoctor: async () => makeReadyDoctorReport(),
        isPaLockHeld: () => false,
        startPaDaemon: async ({ dataDir }) => mockStarted(dataDir, 6666),
      };

      const res = await runPaSetup({ configPath: cfgFile, gatewayConfig: gwCfgFile, io, deps });
      assert.equal(res.personalWebMode, "local");
      assert.equal(res.gatewayStarted, true);
      assert.equal(res.paStarted, true);
      assert.deepEqual(
        gwSubCalls.map((c) => c.sub),
        ["init", "status", "login", "run"],
      );
      assert.equal(gwSubCalls.find((c) => c.sub === "login")?.inherit, true);
      assert.ok(io.suspendCount >= 1);
      // 必须严格强制只读（noReply: true），绝不开启回复
      assert.equal(receivedSetupOpts?.noReply, true);
      assert.equal(receivedSetupOpts?.withReply, undefined);
      assert.equal(receivedSetupOpts?.gatewayConfig, gwCfgFile);
    });
  });

  it("重复运行修改配置且 daemon 正在 supervisor 运行时，自动提示并优雅重启", async () => {
    await withTmp("pa-setup-restart-", async (dir) => {
      const rootDir = makeStubRoot(dir);
      const cfgFile = writeBasicConfig(dir);
      const stopCalls: string[] = [];
      const startCalls: string[] = [];

      const io = createScriptedIO([
        false, // 不沿用，重新选择基础配置
        "deterministic", // 改为仅确定性采集
        "claude", // brain
        "", // reviewer 留空
        "", // 飞书域名沿用默认
        "lan", // 改为局域网 0.0.0.0
        "off", // 个人 Web 保持关闭
        true, // 确认重启已运行的 daemon
      ]);

      const deps: Partial<SetupDeps> = {
        rootDir,
        home: dir,
        nodeVersion: "22.15.0",
        isBinExecutable: (bin) => ["lark-cli", "git", "acpx", "claude"].includes(bin),
        resolveBin: (bin) => bin,
        runProc: async (cmd, args): Promise<ProcResult> => {
          if (args[0] === "--version") return { code: 0, stdout: "1.0.120\n", stderr: "", timedOut: false };
          if (cmd === "lark-cli" && args[0] === "auth") {
            return {
              code: 0,
              stdout: JSON.stringify({ identities: { user: { available: true, openId: "ou_owner_test" }, bot: { available: true } } }),
              stderr: "",
              timedOut: false,
            };
          }
          return { code: 0, stdout: "", stderr: "", timedOut: false };
        },
        initApp: async (app) => {
          app.store.set("owner.open_id", "ou_owner_test");
          app.store.set("board.tasklist", "tl_1");
          app.store.set("kb.space", "sp_1");
        },
        runDoctor: async () => makeReadyDoctorReport(),
        isPaLockHeld: () => true,
        readPaLockInfo: () => ({ pid: 7777, mode: "supervisor" }),
        stopPaDaemon: async ({ dataDir }) => {
          stopCalls.push(dataDir);
          return { status: "stopped", pid: 7777, forced: false, lockFile: path.join(dataDir, "daemon.lock") };
        },
        startPaDaemon: async ({ dataDir }) => {
          startCalls.push(dataDir);
          return mockStarted(dataDir, 8888);
        },
      };

      const res = await runPaSetup({ configPath: cfgFile, io, deps });
      assert.equal(res.configChanged, true);
      assert.equal(res.paRestarted, true);
      assert.equal(stopCalls.length, 1);
      assert.equal(startCalls.length, 1);

      // 注释保留且备份了 .bak
      assert.ok(fs.existsSync(`${cfgFile}.bak`));
      const text = fs.readFileSync(cfgFile, "utf8");
      assert.match(text, /# 保留顶部注释/);
      assert.match(text, /# 保留行尾注释/);
      const updated = loadConfig(cfgFile);
      assert.equal(updated.context.understand, false);
      assert.equal(updated.server.host, "0.0.0.0");
    });
  });

  it("非 TTY 且未传 --yes 时直接报错拒绝；--yes --no-start 可非交互安全完成", async () => {
    await withTmp("pa-setup-non-tty-", async (dir) => {
      const rootDir = makeStubRoot(dir);
      const cfgFile = writeBasicConfig(dir);

      const nonTtyIo = createScriptedIO([], { isTTY: false });
      await assert.rejects(
        () => runPaSetup({ configPath: cfgFile, io: nonTtyIo, deps: { rootDir, home: dir } }),
        /TTY/,
      );

      let started = false;
      const res = await runPaSetup({
        configPath: cfgFile,
        yes: true,
        noStart: true,
        deps: {
          rootDir,
          home: dir,
          nodeVersion: "22.15.0",
          isBinExecutable: (bin) => ["lark-cli", "git", "acpx", "claude"].includes(bin),
          resolveBin: (bin) => bin,
          runProc: async (cmd, args) => {
            if (args[0] === "--version") return { code: 0, stdout: "1.0.120\n", stderr: "", timedOut: false };
            if (cmd === "lark-cli" && args[0] === "auth") {
              return {
                code: 0,
                stdout: JSON.stringify({ identities: { user: { available: true, openId: "ou_owner_test" }, bot: { available: true } } }),
                stderr: "",
                timedOut: false,
              };
            }
            return { code: 0, stdout: "", stderr: "", timedOut: false };
          },
          initApp: async (app) => {
            app.store.set("owner.open_id", "ou_owner_test");
            app.store.set("board.tasklist", "tl_1");
            app.store.set("kb.space", "sp_1");
          },
          runDoctor: async () => makeReadyDoctorReport(),
          startPaDaemon: async ({ dataDir }) => {
            started = true;
            return mockStarted(dataDir, 9999);
          },
        },
      });
      assert.equal(started, false);
      assert.equal(res.paStarted, false);
      assert.equal(res.doctorReady, true);
    });
  });

  it("受损的 config.yaml 经引导重选可强制覆写坏值并通过校验", async () => {
    await withTmp("pa-setup-repair-", async (dir) => {
      const rootDir = makeStubRoot(dir);
      const cfgFile = path.join(dir, "config.yaml");
      const dataDir = path.join(dir, "pa-data");
      fs.writeFileSync(
        cfgFile,
        `data_dir: ${dataDir}
lark_web: https://feishu.cn
harnesses:
  claude:
    agent: claude
roles:
  brain: nonexistent_harness
`,
        "utf8",
      );

      const io = createScriptedIO([
        "full", // 工作模式
        "claude", // brain
        "", // reviewer 留空
        "https://feishu.cn", // 飞书域名
        "local", // 控制台仅本机
        false, // 跳过 lark-cli config init
        false, // 跳过 lark-cli auth login
        "off", // 个人 Web 保持关闭
      ]);

      const res = await runPaSetup({
        configPath: cfgFile,
        noStart: true,
        io,
        deps: {
          rootDir,
          home: dir,
          nodeVersion: "22.15.0",
          isBinExecutable: (bin) => ["lark-cli", "git", "acpx", "claude"].includes(bin),
          resolveBin: (bin) => bin,
          runProc: async (cmd, args) => {
            if (args[0] === "--version") return { code: 0, stdout: "1.0.120\n", stderr: "", timedOut: false };
            if (cmd === "lark-cli" && args[0] === "auth") {
              return { code: 1, stdout: "", stderr: "not logged in", timedOut: false };
            }
            return { code: 0, stdout: "", stderr: "", timedOut: false };
          },
          runDoctor: async () => makeReadyDoctorReport(),
        },
      });
      assert.equal(res.configChanged, true);
      const repaired = loadConfig(cfgFile);
      assert.equal(repaired.roles.brain, "claude");
    });
  });

  it("含旧版字符串 context.schedule 及各类受损 config.yaml 的修复、错误展示、默认保留与 fail-fast", async () => {
    await withTmp("pa-setup-legacy-sched-", async (dir) => {
      const rootDir = makeStubRoot(dir);
      const cfgFile = path.join(dir, "config.yaml");
      const dataDir = path.join(dir, "pa-data");
      // 替换模板中的 data_dir 指向临时目录，确保空文件初始化等场景绝不触碰 ~/.personal-agent
      const tplPath = path.join(rootDir, "config.example.yaml");
      fs.writeFileSync(
        tplPath,
        fs.readFileSync(tplPath, "utf8").replace("data_dir: ~/.personal-agent", `data_dir: ${dataDir}`),
        "utf8",
      );
      const customSock = path.join(dir, "custom-gw.sock");
      const origYaml = `# 用户自定义注释
data_dir: ${dataDir}
bins:
  lark: /custom/bin/lark-cli
  acpx: /custom/bin/acpx
lark_web: https://tenant.feishu.cn
harnesses:
  claude:
    agent: claude
  codex-ro:
    type: codex-exec
    cmd: codex
  my-worker:
    type: doubao-cli
    cmd: doubao
roles:
  brain: claude
  reviewer: codex-ro
dispatch:
  default_harness: my-worker
server:
  enabled: true
  host: 100.64.0.1
  port: 8899
context:
  enabled: true
  understand: true
  harness: codex-ro
  schedule: "*/10 * * * *"
  lookback_days: 14
  personal_web:
    enabled: false
    gateway_socket: ${customSock}
    read_token_env: CUSTOM_GW_READ_TOKEN
`;
      fs.writeFileSync(cfgFile, origYaml, "utf8");

      // 场景 1：仅旧版字符串 schedule 导致校验失败——提前输出原因与升级提示，保留自定义 bins/域名/host/端口/harness/personal_web 与注释
      const probedBins: string[] = [];
      const io = createScriptedIO([
        "", // 沿用默认工作模式 full
        "doubao", // brain 改选 doubao
        "trae", // reviewer 改选 trae
        "", // 飞书域名沿用原有 https://tenant.feishu.cn
        "", // Web 控制台默认选 keep（保留 100.64.0.1:8899）
        false, // 跳过 lark-cli config init
        false, // 跳过 lark-cli auth login
        "off", // 个人 Web 保持关闭
      ]);
      const res = await runPaSetup({
        configPath: cfgFile,
        noStart: true,
        io,
        deps: {
          rootDir,
          home: dir,
          nodeVersion: "22.15.0",
          isBinExecutable: (bin) => {
            probedBins.push(bin);
            return ["/custom/bin/lark-cli", "/custom/bin/acpx", "git", "codex", "doubao"].includes(bin);
          },
          resolveBin: (bin) => bin,
          runProc: async (cmd, args) => {
            if (args[0] === "--version") return { code: 0, stdout: "1.0.120\n", stderr: "", timedOut: false };
            if (cmd === "/custom/bin/lark-cli") return { code: 1, stdout: "", stderr: "not logged in", timedOut: false };
            return { code: 0, stdout: "", stderr: "", timedOut: false };
          },
          runDoctor: async () => makeReadyDoctorReport(),
        },
      });
      assert.equal(res.configChanged, true);
      assert.equal(io.remaining(), 0, "所有脚本答案应被精确消费");
      assert.ok(probedBins.includes("/custom/bin/lark-cli"), "修复模式探测阶段应沿用自定义 bins.lark");
      assert.ok(probedBins.includes("/custom/bin/acpx"), "修复模式探测阶段应沿用自定义 bins.acpx");
      assert.ok(io.lines.some((l) => l.includes("原因：") && l.includes("context.schedule")), "应提前展示校验失败原因");
      assert.ok(io.lines.some((l) => l.includes("自动更新为新版分时段默认调度")), "应提示旧版 schedule 将自动升级");
      assert.equal(fs.readFileSync(`${cfgFile}.bak`, "utf8"), origYaml, "应保留 .bak 原文件备份");
      const rawAfter = fs.readFileSync(cfgFile, "utf8");
      assert.ok(rawAfter.includes("# 用户自定义注释"), "应保留原有 YAML 注释");
      const repaired = loadConfig(cfgFile);
      assert.deepEqual(repaired.context.schedule, {
        active_start: "10:00",
        active_end: "23:30",
        active_interval_min: 10,
        idle_interval_min: 60,
      });
      assert.equal(repaired.context.lookback_days, 14);
      assert.equal(repaired.context.harness, "codex-ro");
      assert.equal(repaired.context.personal_web.gateway_socket, customSock);
      assert.equal(repaired.context.personal_web.read_token_env, "CUSTOM_GW_READ_TOKEN");
      assert.equal(repaired.dispatch.default_harness, "my-worker");
      assert.equal(repaired.roles.brain, "doubao");
      assert.equal(repaired.roles.reviewer, "trae");
      assert.equal(repaired.lark_web, "https://tenant.feishu.cn");
      assert.equal(repaired.server.host, "100.64.0.1");
      assert.equal(repaired.server.port, 8899);

      const baseDeps = {
        rootDir,
        home: dir,
        nodeVersion: "22.15.0",
        isBinExecutable: (bin: string) => ["lark-cli", "git", "acpx", "claude"].includes(bin),
        resolveBin: (bin: string) => bin,
        runProc: async (cmd: string, args: string[]) => {
          if (args[0] === "--version") return { code: 0, stdout: "1.0.120\n", stderr: "", timedOut: false };
          if (cmd === "lark-cli") return { code: 1, stdout: "", stderr: "not logged in", timedOut: false };
          return { code: 0, stdout: "", stderr: "", timedOut: false };
        },
        runDoctor: async () => makeReadyDoctorReport(),
      };

      // 场景 2：旧版字符串 schedule + 失效 roles.brain 并存——不遮蔽交叉校验错误，且保留自定义域名/host/端口
      const dualBroken = path.join(dir, "dual-broken.yaml");
      fs.writeFileSync(
        dualBroken,
        `data_dir: ${dataDir}
lark_web: https://dual.feishu.cn
harnesses:
  claude:
    agent: claude
roles:
  brain: missing_harness
server:
  enabled: true
  host: 100.64.0.2
  port: 8877
context:
  schedule: "*/5 * * * *"
`,
        "utf8",
      );
      const ioDual = createScriptedIO(["", "claude", "", "", "", false, false, "off"]);
      await runPaSetup({ configPath: dualBroken, noStart: true, io: ioDual, deps: baseDeps });
      assert.equal(ioDual.remaining(), 0);
      const dualReasonLine = ioDual.lines.find((l) => l.includes("原因：")) ?? "";
      assert.match(dualReasonLine, /context\.schedule/, "应包含旧版 schedule 错误");
      assert.match(dualReasonLine, /roles\.brain/, "旧版 schedule 不得遮蔽 roles.brain 交叉校验错误");
      const repairedDual = loadConfig(dualBroken);
      assert.equal(repairedDual.roles.brain, "claude");
      assert.equal(repairedDual.lark_web, "https://dual.feishu.cn");
      assert.equal(repairedDual.server.host, "100.64.0.2");
      assert.equal(repairedDual.server.port, 8877);
      assert.deepEqual(repairedDual.context.schedule, {
        active_start: "10:00",
        active_end: "23:30",
        active_interval_min: 10,
        idle_interval_min: 60,
      });

      // 场景 3：无旧版 schedule 的其他受损配置（仅 roles.brain 失效）——同样保留原有域名与自定义 host/端口
      const nonLegacyBroken = path.join(dir, "non-legacy-broken.yaml");
      fs.writeFileSync(
        nonLegacyBroken,
        `data_dir: ${dataDir}
lark_web: https://corp.feishu.cn
harnesses:
  claude:
    agent: claude
roles:
  brain: missing_harness
server:
  enabled: true
  host: 100.64.0.3
  port: 8866
`,
        "utf8",
      );
      const ioNonLegacy = createScriptedIO(["", "claude", "", "", "", false, false, "off"]);
      await runPaSetup({ configPath: nonLegacyBroken, noStart: true, io: ioNonLegacy, deps: baseDeps });
      assert.equal(ioNonLegacy.remaining(), 0);
      const repairedNonLegacy = loadConfig(nonLegacyBroken);
      assert.equal(repairedNonLegacy.lark_web, "https://corp.feishu.cn");
      assert.equal(repairedNonLegacy.server.host, "100.64.0.3");
      assert.equal(repairedNonLegacy.server.port, 8866);

      // 场景 4：context: null 受损配置可正常引导修复
      const nullCtxCfg = path.join(dir, "null-ctx.yaml");
      fs.writeFileSync(
        nullCtxCfg,
        `data_dir: ${dataDir}
harnesses:
  claude:
    agent: claude
roles:
  brain: claude
context: null
`,
        "utf8",
      );
      const ioNullCtx = createScriptedIO(["full", "claude", "", "", "local", false, false, "off"]);
      await runPaSetup({ configPath: nullCtxCfg, noStart: true, io: ioNullCtx, deps: baseDeps });
      assert.equal(loadConfig(nullCtxCfg).context.enabled, true);

      // 场景 5：空文件不误报顶层非对象；YAML 语法错误与顶层数组在提问前 fail-fast
      const emptyCfg = path.join(dir, "empty.yaml");
      fs.writeFileSync(emptyCfg, "   \n", "utf8");
      const ioEmpty = createScriptedIO(["full", "claude", "", "", "local", false, false, "off"]);
      await runPaSetup({ configPath: emptyCfg, noStart: true, io: ioEmpty, deps: baseDeps });
      assert.equal(ioEmpty.remaining(), 0);
      assert.ok(ioEmpty.lines.some((l) => l.includes("配置文件为空")), "空文件应给出清晰空文件提示");
      assert.ok(!ioEmpty.lines.some((l) => l.includes("顶层必须是 YAML 键值映射")), "空文件不得误报顶层非对象");
      const repairedEmpty = loadConfig(emptyCfg);
      assert.equal(repairedEmpty.dataDir, dataDir, "空文件初始化不得触碰 ~/.personal-agent");
      assert.equal(repairedEmpty.roles.brain, "claude");

      const syntaxErrCfg = path.join(dir, "syntax-err.yaml");
      fs.writeFileSync(syntaxErrCfg, "roles: [unclosed\n", "utf8");
      const ioSyntax = createScriptedIO(["full"]);
      await assert.rejects(() => runPaSetup({ configPath: syntaxErrCfg, noStart: true, io: ioSyntax, deps: baseDeps }), /语法错误/);
      assert.equal(ioSyntax.remaining(), 1, "YAML 语法错误应在交互提问前 fail-fast");

      const arrayTopCfg = path.join(dir, "array-top.yaml");
      fs.writeFileSync(arrayTopCfg, "- item1\n- item2\n", "utf8");
      const ioArray = createScriptedIO(["full"]);
      await assert.rejects(() => runPaSetup({ configPath: arrayTopCfg, noStart: true, io: ioArray, deps: baseDeps }), /顶层必须是 YAML 键值映射/);
      assert.equal(ioArray.remaining(), 1, "顶层非映射对象应在交互提问前 fail-fast");

      // 场景 6：pa setup --yes --no-start 非交互升级旧版字符串 schedule 并保留自定义字段
      const yesCfg = path.join(dir, "yes-legacy.yaml");
      fs.writeFileSync(
        yesCfg,
        `data_dir: ${dataDir}
lark_web: https://auto.feishu.cn
harnesses:
  claude:
    agent: claude
roles:
  brain: claude
server:
  enabled: true
  host: 100.64.0.9
  port: 8999
context:
  schedule: "*/10 * * * *"
`,
        "utf8",
      );
      await runPaSetup({ configPath: yesCfg, yes: true, noStart: true, deps: baseDeps });
      const repairedYes = loadConfig(yesCfg);
      assert.equal(repairedYes.lark_web, "https://auto.feishu.cn");
      assert.equal(repairedYes.server.host, "100.64.0.9");
      assert.equal(repairedYes.server.port, 8999);
      assert.deepEqual(repairedYes.context.schedule, {
        active_start: "10:00",
        active_end: "23:30",
        active_interval_min: 10,
        idle_interval_min: 60,
      });
    });
  });

  it("缺失 harnesses 段的受损 config.yaml 选 claude 成功修复；重跑保护已有自定义 harnesses/dispatch/context/server.host", async () => {
    await withTmp("pa-setup-preserve-", async (dir) => {
      const rootDir = makeStubRoot(dir);
      const dataDir = path.join(dir, "pa-data");

      // 场景 1：缺失 harnesses 段且选 claude
      const brokenCfg = path.join(dir, "broken.yaml");
      fs.writeFileSync(
        brokenCfg,
        `data_dir: ${dataDir}
lark_web: https://feishu.cn
roles:
  brain: claude
`,
        "utf8",
      );
      const ioRepair = createScriptedIO(["full", "claude", "", "https://feishu.cn", "local", false, false, "off"]);
      await runPaSetup({
        configPath: brokenCfg,
        noStart: true,
        io: ioRepair,
        deps: {
          rootDir,
          home: dir,
          nodeVersion: "22.15.0",
          isBinExecutable: (bin) => ["lark-cli", "git", "acpx", "claude"].includes(bin),
          resolveBin: (bin) => bin,
          runProc: async (cmd, args) => {
            if (args[0] === "--version") return { code: 0, stdout: "1.0.120\n", stderr: "", timedOut: false };
            if (cmd === "lark-cli") return { code: 1, stdout: "", stderr: "not logged in", timedOut: false };
            return { code: 0, stdout: "", stderr: "", timedOut: false };
          },
          runDoctor: async () => makeReadyDoctorReport(),
        },
      });
      const repaired = loadConfig(brokenCfg);
      assert.equal(repaired.harnesses.claude.agent, "claude");

      // 场景 2：已有自定义 dispatch.default_harness / context.harness / custom claude model / server.host=127.0.0.1，
      // 即使本机无 acpx 且改选 doubao + 关闭控制台 + 最小配置（省略 personal_web）选 off，也不误删或覆盖
      const customCfg = path.join(dir, "custom.yaml");
      fs.writeFileSync(
        customCfg,
        `data_dir: ${dataDir}
lark_web: https://feishu.cn
harnesses:
  claude:
    agent: claude
    model: claude-custom
  codex-ro:
    type: codex-exec
    cmd: codex
  my-worker:
    type: doubao-cli
    cmd: doubao
roles:
  brain: claude
  reviewer: codex-ro
dispatch:
  default_harness: my-worker
server:
  enabled: true
  host: 127.0.0.1
  port: 8899
context:
  enabled: true
  understand: true
  harness: codex-ro
`,
        "utf8",
      );
      const ioKeepCustom = createScriptedIO([
        false, // 重配基础项
        "deterministic", // 仅确定性采集
        "doubao", // brain 改选 doubao
        "codex-ro", // 保留 reviewer
        "", // 飞书域名沿用
        "off", // 关闭控制台（保留 127.0.0.1）
        false, // 跳过 lark init
        false, // 跳过 lark login
        "off", // 省略 personal_web 块时选 off 不触发冗余写盘
      ]);
      const resCustom = await runPaSetup({
        configPath: customCfg,
        noStart: true,
        io: ioKeepCustom,
        deps: {
          rootDir,
          home: dir,
          nodeVersion: "22.15.0",
          isBinExecutable: (bin) => ["lark-cli", "git", "doubao", "codex"].includes(bin),
          resolveBin: (bin) => bin,
          runProc: async (cmd, args) => {
            if (args[0] === "--version") return { code: 0, stdout: "1.0.120\n", stderr: "", timedOut: false };
            if (cmd === "lark-cli") return { code: 1, stdout: "", stderr: "not logged in", timedOut: false };
            return { code: 0, stdout: "", stderr: "", timedOut: false };
          },
          runDoctor: async () => makeReadyDoctorReport(),
        },
      });
      assert.equal(resCustom.configChanged, true);
      const afterCustom = loadConfig(customCfg);
      assert.equal(afterCustom.roles.brain, "doubao");
      assert.equal(afterCustom.roles.reviewer, "codex-ro");
      assert.equal(afterCustom.dispatch.default_harness, "my-worker");
      assert.equal(afterCustom.context.harness, "codex-ro");
      assert.equal(afterCustom.harnesses.claude.model, "claude-custom");
      assert.equal(afterCustom.server.enabled, false);
      assert.equal(afterCustom.server.host, "127.0.0.1");
      assert.equal(afterCustom.server.port, 8899);
      assert.ok(ioKeepCustom.recordedChoices.some((opts) => opts.some((o) => o.label.includes("0.0.0.0:8899"))));

      // 场景 3：省略 personal_web 块的配置沿用基础配置并选 off，不得误报 configChanged
      const minimalCfg = path.join(dir, "minimal.yaml");
      fs.writeFileSync(
        minimalCfg,
        `owner:
  open_id: ou_min
data_dir: ${dataDir}
harnesses:
  claude:
    agent: claude
roles:
  brain: claude
`,
        "utf8",
      );
      const ioMin = createScriptedIO([true, "off"]);
      const resMin = await runPaSetup({
        configPath: minimalCfg,
        noStart: true,
        io: ioMin,
        deps: {
          rootDir,
          home: dir,
          nodeVersion: "22.15.0",
          isBinExecutable: (bin) => ["lark-cli", "git", "acpx", "claude"].includes(bin),
          resolveBin: (bin) => bin,
          runProc: async (cmd, args) => {
            if (args[0] === "--version") return { code: 0, stdout: "1.0.120\n", stderr: "", timedOut: false };
            return {
              code: 0,
              stdout: JSON.stringify({ identities: { user: { available: true, openId: "ou_min" }, bot: { available: true } } }),
              stderr: "",
              timedOut: false,
            };
          },
          initApp: async (app) => {
            app.store.set("owner.open_id", "ou_min");
            app.store.set("board.tasklist", "tl_min");
            app.store.set("kb.space", "sp_min");
          },
          runDoctor: async () => makeReadyDoctorReport(),
        },
      });
      assert.equal(resMin.configChanged, false);
      assert.equal(fs.existsSync(`${minimalCfg}.bak`), false);
    });
  });

  it("原配置指向外部网关时，在步骤 5 选 local 未传 --gateway-config 也会显式切回本机 gateway.yaml", async () => {
    await withTmp("pa-setup-switch-local-", async (dir) => {
      const rootDir = makeStubRoot(dir);
      const cfgFile = writeBasicConfig(dir, {
        personalWeb: { enabled: true, gateway_socket: "/run/feishu-gateway/gateway.sock" },
      });
      let receivedGwCfg: string | undefined;

      const io = createScriptedIO([true, "local"]);
      await runPaSetup({
        configPath: cfgFile,
        noStart: true,
        io,
        deps: {
          rootDir,
          home: dir,
          nodeVersion: "22.15.0",
          isBinExecutable: (bin) => ["lark-cli", "git", "acpx", "claude"].includes(bin),
          resolveBin: (bin) => bin,
          runProc: async (cmd, args) => {
            if (args[0] === "--version") return { code: 0, stdout: "1.0.120\n", stderr: "", timedOut: false };
            if (cmd === "lark-cli") {
              return {
                code: 0,
                stdout: JSON.stringify({ identities: { user: { available: true, openId: "ou_owner_test" }, bot: { available: true } } }),
                stderr: "",
                timedOut: false,
              };
            }
            const gwIdx = args.findIndex((a) => a.endsWith(path.join("src", "gateway", "cli.ts")));
            if (gwIdx >= 0 && args[gwIdx + 1] === "status") {
              return { code: 0, stdout: JSON.stringify({ logged_in: true, owner_id: "u1" }), stderr: "", timedOut: false };
            }
            return { code: 0, stdout: "ok\n", stderr: "", timedOut: false };
          },
          inspectPersonalWebGateway: async () => ({
            personalWeb: { status: "warn", detail: "旧外部网关不可达", fix: "" },
            boundary: { status: "ok", detail: "ok", fix: "" },
          }),
          initApp: async (app) => {
            app.store.set("owner.open_id", "ou_owner_test");
            app.store.set("board.tasklist", "tl_1");
            app.store.set("kb.space", "sp_1");
          },
          runPersonalWebSetup: async (_app, o) => {
            receivedGwCfg = o?.gatewayConfig;
            return {
              configFile: cfgFile,
              configChanged: true,
              envFile: path.join(dir, "pa-data", "gateway.env"),
              endpointLabel: "unix:///tmp/local.sock",
              gatewaySocket: "/tmp/local.sock",
              gatewayUrl: "",
              sendReplies: false,
              readTokenEnv: "FEISHU_GW_READ_TOKEN",
              replyTokenEnv: "FEISHU_GW_REPLY_TOKEN",
              readTokenOrigin: "gateway_tokens",
              replyTokenStored: false,
              removedReplyTokenFromEnvFile: false,
              reachable: true,
              verifiedOnline: false,
              daemonRunning: false,
              warnings: [],
            };
          },
          runDoctor: async () => makeReadyDoctorReport(),
        },
      });
      assert.equal(receivedGwCfg, path.join(rootDir, "gateway.yaml"));
    });
  });

  it("交互式子进程（feishu-gateway login）期间收到 SIGINT 与 lark-cli 一致抛出 SetupCancelledError，绝不继续启动网关或改配置", async () => {
    await withTmp("pa-setup-sigint-child-", async (dir) => {
      const rootDir = makeStubRoot(dir);
      const cfgFile = writeBasicConfig(dir);
      const io = createScriptedIO([true, "local"]);
      const sigintCountBefore = process.listenerCount("SIGINT");
      let gwRunCalled = false;
      let pwSetupCalled = false;

      await assert.rejects(
        () =>
          runPaSetup({
            configPath: cfgFile,
            noStart: true,
            io,
            deps: {
              rootDir,
              home: dir,
              nodeVersion: "22.15.0",
              isBinExecutable: (bin) => ["lark-cli", "git", "acpx", "claude"].includes(bin),
              resolveBin: (bin) => bin,
              runProc: async (cmd, args) => {
                if (args[0] === "--version") return { code: 0, stdout: "1.0.120\n", stderr: "", timedOut: false };
                if (cmd === "lark-cli") {
                  return {
                    code: 0,
                    stdout: JSON.stringify({ identities: { user: { available: true, openId: "ou_owner_test" }, bot: { available: true } } }),
                    stderr: "",
                    timedOut: false,
                  };
                }
                const gwIdx = args.findIndex((a) => a.endsWith(path.join("src", "gateway", "cli.ts")));
                if (gwIdx >= 0) {
                  const sub = args[gwIdx + 1];
                  if (sub === "status") return { code: 0, stdout: JSON.stringify({ logged_in: false }), stderr: "", timedOut: false };
                  if (sub === "run") gwRunCalled = true;
                  if (sub === "login") {
                    // 模拟用户在扫码子进程期间按 Ctrl+C，父进程应已挂载临时 SIGINT 守卫而不崩溃
                    assert.equal(process.listenerCount("SIGINT"), sigintCountBefore + 1);
                    process.emit("SIGINT");
                    return { code: 130, stdout: "", stderr: "", timedOut: false };
                  }
                }
                return { code: 0, stdout: "ok\n", stderr: "", timedOut: false };
              },
              initApp: async (app) => {
                app.store.set("owner.open_id", "ou_owner_test");
                app.store.set("board.tasklist", "tl_1");
                app.store.set("kb.space", "sp_1");
              },
              runPersonalWebSetup: async () => {
                pwSetupCalled = true;
                throw new Error("should not be called");
              },
              runDoctor: async () => makeReadyDoctorReport(),
            },
          }),
        (err: unknown) => err instanceof SetupCancelledError,
      );
      assert.equal(process.listenerCount("SIGINT"), sigintCountBefore, "SIGINT 临时监听器必须在子进程结束后移除");
      assert.equal(gwRunCalled, false, "扫码被 Ctrl+C 中断后不得继续后台启动 feishu-gateway");
      assert.equal(pwSetupCalled, false, "扫码被 Ctrl+C 中断后不得修改 config.yaml / gateway.env");
    });
  });

  it("重配核心项时默认保留自定义 server.host（如 Tailscale IP），且 --no-start 在 daemon 已运行+配置变更时明确提示重启", async () => {
    await withTmp("pa-setup-custom-host-nostart-", async (dir) => {
      const rootDir = makeStubRoot(dir);
      const dataDir = path.join(dir, "pa-data");
      const cfgFile = path.join(dir, "config.yaml");
      fs.writeFileSync(
        cfgFile,
        `owner:
  open_id: ou_ts
data_dir: ${dataDir}
lark_web: https://feishu.cn
harnesses:
  claude:
    agent: claude
  codex:
    agent: codex
roles:
  brain: claude
  reviewer: ""
server:
  enabled: true
  host: 100.64.0.5
  port: 7878
context:
  enabled: true
  understand: true
`,
        "utf8",
      );

      // 重配：换 brain 为 codex，其余一路直接回车采用默认（含 server.host 应默认选中 keep 保留 100.64.0.5）
      const io = createScriptedIO([
        false, // 不沿用，进入重配
        "", // 模式沿用默认 full
        "codex", // 切换主模型
        "", // reviewer 沿用默认
        "", // 飞书域名沿用默认
        "", // Web 控制台监听范围直接回车 -> 应默认选中 keep 保留 100.64.0.5
        "off", // 个人 Web 保持关闭
      ]);
      const res = await runPaSetup({
        configPath: cfgFile,
        noStart: true,
        io,
        deps: {
          rootDir,
          home: dir,
          nodeVersion: "22.15.0",
          isBinExecutable: (bin) => ["lark-cli", "git", "acpx", "claude", "codex"].includes(bin),
          resolveBin: (bin) => bin,
          runProc: async (cmd, args) => {
            if (args[0] === "--version") return { code: 0, stdout: "1.0.120\n", stderr: "", timedOut: false };
            return {
              code: 0,
              stdout: JSON.stringify({ identities: { user: { available: true, openId: "ou_ts" }, bot: { available: true } } }),
              stderr: "",
              timedOut: false,
            };
          },
          initApp: async (app) => {
            app.store.set("owner.open_id", "ou_ts");
            app.store.set("board.tasklist", "tl_ts");
            app.store.set("kb.space", "sp_ts");
          },
          runDoctor: async () => makeReadyDoctorReport(),
          isPaLockHeld: () => true,
          readPaLockInfo: () => ({ pid: 9090, mode: "systemd" }),
        },
      });
      assert.equal(io.remaining(), 0);
      assert.equal(res.configChanged, true);
      assert.equal(res.paRunning, true);
      const after = loadConfig(cfgFile);
      assert.equal(after.roles.brain, "codex");
      assert.equal(after.server.host, "100.64.0.5", "自定义 Tailscale IP 不得被覆写为 0.0.0.0");
      assert.ok(
        io.lines.some((l) => l.includes("systemctl --user restart personal-agent")),
        "--no-start 且已运行+配置变更时应打印对应模式重启命令",
      );
    });
  });

  it("个人 Web 本机网关已登录时跳过扫码；外部独立网关接入失败后支持选择跳过继续", async () => {
    await withTmp("pa-setup-pw-skip-and-ext-", async (dir) => {
      const rootDir = makeStubRoot(dir);
      const cfgFile = writeBasicConfig(dir);

      // 场景 A：网关已登录 -> 跳过 login 扫码
      const gwSubs: string[] = [];
      const ioLocal = createScriptedIO([true, "local"]);
      const resA = await runPaSetup({
        configPath: cfgFile,
        noStart: true,
        io: ioLocal,
        deps: {
          rootDir,
          home: dir,
          nodeVersion: "22.15.0",
          isBinExecutable: (bin) => ["lark-cli", "git", "acpx", "claude"].includes(bin),
          resolveBin: (bin) => bin,
          runProc: async (cmd, args) => {
            if (args[0] === "--version") return { code: 0, stdout: "1.0.120\n", stderr: "", timedOut: false };
            if (cmd === "lark-cli" && args[0] === "auth") {
              return {
                code: 0,
                stdout: JSON.stringify({ identities: { user: { available: true, openId: "ou_owner_test" }, bot: { available: true } } }),
                stderr: "",
                timedOut: false,
              };
            }
            const gwIdx = args.findIndex((a) => a.endsWith(path.join("src", "gateway", "cli.ts")));
            if (gwIdx >= 0) {
              const sub = args[gwIdx + 1];
              gwSubs.push(sub);
              if (sub === "status") {
                return { code: 0, stdout: JSON.stringify({ logged_in: true, owner_name: "已登用户", owner_id: "u1" }), stderr: "", timedOut: false };
              }
              return { code: 0, stdout: "ok\n", stderr: "", timedOut: false };
            }
            return { code: 0, stdout: "", stderr: "", timedOut: false };
          },
          initApp: async (app) => {
            app.store.set("owner.open_id", "ou_owner_test");
            app.store.set("board.tasklist", "tl_1");
            app.store.set("kb.space", "sp_1");
          },
          runPersonalWebSetup: async () => ({
            configFile: cfgFile,
            configChanged: false,
            envFile: path.join(dir, "pa-data", "gateway.env"),
            endpointLabel: `unix://${path.join(dir, "gw.sock")}`,
            gatewaySocket: path.join(dir, "gw.sock"),
            gatewayUrl: "",
            sendReplies: false,
            readTokenEnv: "FEISHU_GW_READ_TOKEN",
            replyTokenEnv: "FEISHU_GW_REPLY_TOKEN",
            readTokenOrigin: "gateway_tokens",
            replyTokenStored: false,
            removedReplyTokenFromEnvFile: false,
            reachable: true,
            verifiedOnline: false,
            daemonRunning: false,
            warnings: [],
          }),
          runDoctor: async () => makeReadyDoctorReport(),
        },
      });
      assert.equal(resA.personalWebMode, "local");
      assert.deepEqual(gwSubs, ["init", "status", "run"]);

      // 场景 B：外部网关首次接入抛错 -> 选择不重试，优雅跳过并继续完成体检
      const ioExt = createScriptedIO([
        true, // 沿用基础配置
        "external", // 选择外部独立网关
        "socket", // Unix Socket
        "/run/feishu-gateway/gateway.sock", // socket 路径
        "/etc/feishu-gateway/secrets/read-token", // readTokenFile
        false, // 出错后不重试，跳过此步继续
      ]);
      let extSetupOpts: Record<string, unknown> | undefined;
      const resB = await runPaSetup({
        configPath: cfgFile,
        noStart: true,
        io: ioExt,
        deps: {
          rootDir,
          home: dir,
          nodeVersion: "22.15.0",
          isBinExecutable: (bin) => ["lark-cli", "git", "acpx", "claude"].includes(bin),
          resolveBin: (bin) => bin,
          runProc: async (cmd, args) => {
            if (args[0] === "--version") return { code: 0, stdout: "1.0.120\n", stderr: "", timedOut: false };
            if (cmd === "lark-cli" && args[0] === "auth") {
              return {
                code: 0,
                stdout: JSON.stringify({ identities: { user: { available: true, openId: "ou_owner_test" }, bot: { available: true } } }),
                stderr: "",
                timedOut: false,
              };
            }
            return { code: 0, stdout: "", stderr: "", timedOut: false };
          },
          initApp: async (app) => {
            app.store.set("owner.open_id", "ou_owner_test");
            app.store.set("board.tasklist", "tl_1");
            app.store.set("kb.space", "sp_1");
          },
          runPersonalWebSetup: async (_app, o) => {
            extSetupOpts = o as Record<string, unknown>;
            throw new Error("EACCES: permission denied");
          },
          runDoctor: async () => makeReadyDoctorReport(),
        },
      });
      assert.equal(extSetupOpts?.socket, "/run/feishu-gateway/gateway.sock");
      assert.equal(extSetupOpts?.readTokenFile, "/etc/feishu-gateway/secrets/read-token");
      assert.equal(extSetupOpts?.noReply, true);
      assert.equal(resB.personalWebMode, "skipped");
      assert.equal(resB.doctorReady, true);
    });
  });
});

describe("pa up / pa down 一键联动启停", () => {
  it("启用本机匹配网关时，up 先启网关再启 Avatar 且不泄露控制台主令牌；down 先停 Avatar 再查状态停本机网关", async () => {
    await withTmp("pa-updown-local-", async (dir) => {
      const sockPath = path.join(dir, "gw-run", "gateway.sock");
      const gwCfgFile = path.join(dir, "gateway.yaml");
      fs.writeFileSync(
        gwCfgFile,
        YAML.stringify({ data_dir: path.join(dir, "gw-data"), listen: { socket: sockPath, socket_mode: "0660" } }),
        "utf8",
      );
      const cfgFile = writeBasicConfig(dir, {
        personalWeb: { enabled: true, gateway_socket: sockPath },
      });

      const order: string[] = [];
      const lines: string[] = [];
      const deps: Partial<SetupDeps> = {
        rootDir: dir,
        runProc: async (_cmd, args) => {
          const idx = args.findIndex((a) => a.endsWith(path.join("src", "gateway", "cli.ts")));
          const sub = idx >= 0 ? args[idx + 1] : "unknown";
          order.push(`gw:${sub}`);
          if (sub === "status") {
            return {
              code: 0,
              stdout: JSON.stringify({ daemon_running: true, daemon_mode: "supervisor", daemon_pid: 3001 }),
              stderr: "",
              timedOut: false,
            };
          }
          return {
            code: 0,
            stdout: sub === "run" ? "✅ 飞书个人 Web 网关已在后台常驻启动（PID 3001）\n" : "✅ feishu-gateway 后台进程已停止（PID 3001）\n",
            stderr: "",
            timedOut: false,
          };
        },
        startPaDaemon: async ({ dataDir }) => {
          order.push("pa:start");
          return mockStarted(dataDir, 4001);
        },
        stopPaDaemon: async ({ dataDir }) => {
          order.push("pa:stop");
          return { status: "stopped", pid: 4001, forced: false, lockFile: path.join(dataDir, "daemon.lock") };
        },
      };

      const upRes = await runPaUp({ configPath: cfgFile, gatewayConfig: gwCfgFile, deps, print: (l) => lines.push(l) });
      assert.equal(upRes.gatewayAction, "started");
      assert.equal(upRes.paResult.status, "started");
      assert.deepEqual(order, ["gw:run", "pa:start"]);
      // pa up 绝不向 stdout/日志打印任何长期 token 或 ticket 凭据，仅提示 bin/pa console
      assert.equal(lines.some((l) => l.includes("/login?token=") || l.includes("/login?ticket=")), false);
      assert.ok(lines.some((l) => l.includes("bin/pa console")));

      order.length = 0;
      const downRes = await runPaDown({ configPath: cfgFile, gatewayConfig: gwCfgFile, deps, print: () => undefined });
      assert.equal(downRes.paStopped, true);
      assert.equal(downRes.gatewayAction, "stopped");
      assert.deepEqual(order, ["pa:stop", "gw:status", "gw:stop"]);
    });
  });

  it("同用户的本机网关由 systemd 或前台托管运行时，pa down 优雅跳过停止并正常返回 0", async () => {
    await withTmp("pa-down-gw-systemd-", async (dir) => {
      const sockPath = path.join(dir, "gw-run", "gateway.sock");
      const gwCfgFile = path.join(dir, "gateway.yaml");
      fs.writeFileSync(
        gwCfgFile,
        YAML.stringify({ data_dir: path.join(dir, "gw-data"), listen: { socket: sockPath, socket_mode: "0660" } }),
        "utf8",
      );
      const cfgFile = writeBasicConfig(dir, {
        personalWeb: { enabled: true, gateway_socket: sockPath },
      });

      for (const mode of ["systemd", "foreground"] as const) {
        let stopCalled = false;
        const lines: string[] = [];
        const downRes = await runPaDown({
          configPath: cfgFile,
          gatewayConfig: gwCfgFile,
          print: (l) => lines.push(l),
          deps: {
            rootDir: dir,
            stopPaDaemon: async ({ dataDir }) => ({
              status: "stopped",
              pid: 4200,
              forced: false,
              lockFile: path.join(dataDir, "daemon.lock"),
            }),
            runProc: async (_cmd, args) => {
              const idx = args.findIndex((a) => a.endsWith(path.join("src", "gateway", "cli.ts")));
              const sub = idx >= 0 ? args[idx + 1] : "unknown";
              if (sub === "status") {
                return {
                  code: 0,
                  stdout: JSON.stringify({ daemon_running: true, daemon_mode: mode, daemon_pid: 3333 }),
                  stderr: "",
                  timedOut: false,
                };
              }
              if (sub === "stop") stopCalled = true;
              return { code: 1, stdout: "", stderr: "should not stop", timedOut: false };
            },
          },
        });
        assert.equal(stopCalled, false, `${mode} 托管模式不得调用 feishu-gateway stop`);
        assert.equal(downRes.paStopped, true);
        assert.equal(downRes.gatewayAction, "external_skipped");
        assert.ok(
          lines.some((l) => (mode === "systemd" ? l.includes("systemctl") : l.includes("Ctrl+C"))),
          `${mode} 模式应打印对应停止指引`,
        );
      }
    });
  });

  it("启用外部独立网关时，up / down 绝不启停本机网关", async () => {
    await withTmp("pa-updown-ext-", async (dir) => {
      const cfgFile = writeBasicConfig(dir, {
        personalWeb: { enabled: true, gateway_socket: "/run/feishu-gateway/gateway.sock" },
      });
      let gwTouched = false;
      const deps: Partial<SetupDeps> = {
        rootDir: dir,
        runProc: async () => {
          gwTouched = true;
          return { code: 0, stdout: "", stderr: "", timedOut: false };
        },
        startPaDaemon: async ({ dataDir }) => mockStarted(dataDir, 4100),
        stopPaDaemon: async ({ dataDir }) => ({ status: "stopped", pid: 4100, forced: false, lockFile: path.join(dataDir, "daemon.lock") }),
      };

      const upRes = await runPaUp({ configPath: cfgFile, deps, print: () => undefined });
      assert.equal(upRes.gatewayAction, "external_skipped");
      assert.equal(gwTouched, false);

      const downRes = await runPaDown({ configPath: cfgFile, deps, print: () => undefined });
      assert.equal(downRes.gatewayAction, "external_skipped");
      assert.equal(gwTouched, false);
    });
  });

  it("缺少 config.yaml 时，pa up 明确引导用户先运行 bin/pa setup", async () => {
    await withTmp("pa-up-missing-", async (dir) => {
      await assert.rejects(
        () => runPaUp({ configPath: path.join(dir, "missing.yaml"), print: () => undefined }),
        /bin\/pa setup/,
      );
    });
  });

  it("pa up 在本机网关启动失败时中止启动 Avatar；pa down 在 Avatar 停机失败时不误停本机网关", async () => {
    await withTmp("pa-updown-failclosed-", async (dir) => {
      const sockPath = path.join(dir, "gw-run", "gateway.sock");
      const gwCfgFile = path.join(dir, "gateway.yaml");
      fs.writeFileSync(
        gwCfgFile,
        YAML.stringify({ data_dir: path.join(dir, "gw-data"), listen: { socket: sockPath, socket_mode: "0660" } }),
        "utf8",
      );
      const cfgFile = writeBasicConfig(dir, {
        personalWeb: { enabled: true, gateway_socket: sockPath },
      });

      // 1) 网关启动失败 -> 绝不继续启动 Avatar
      let paStartCalled = false;
      await assert.rejects(
        () =>
          runPaUp({
            configPath: cfgFile,
            gatewayConfig: gwCfgFile,
            print: () => undefined,
            deps: {
              rootDir: dir,
              runProc: async () => ({ code: 1, stdout: "", stderr: "gateway boom", timedOut: false }),
              startPaDaemon: async ({ dataDir }) => {
                paStartCalled = true;
                return mockStarted(dataDir, 1);
              },
            },
          }),
        /启动本机 feishu-gateway 失败/,
      );
      assert.equal(paStartCalled, false);

      // 2) Avatar 停止失败（例如 systemd 托管）-> 绝不误停运行中依赖的本机网关
      let gwStopCalled = false;
      await assert.rejects(
        () =>
          runPaDown({
            configPath: cfgFile,
            gatewayConfig: gwCfgFile,
            print: () => undefined,
            deps: {
              rootDir: dir,
              stopPaDaemon: async () => {
                throw new Error("当前 personal-agent 由 systemd 托管运行");
              },
              runProc: async () => {
                gwStopCalled = true;
                return { code: 0, stdout: "", stderr: "", timedOut: false };
              },
            },
          }),
        /systemd/,
      );
      assert.equal(gwStopCalled, false);
    });
  });

  it("未启用个人 Web 时，pa up / pa down 仅操作 Avatar 且正确处理 already_running / not_running", async () => {
    await withTmp("pa-updown-not-enabled-", async (dir) => {
      const cfgFile = writeBasicConfig(dir, { personalWeb: { enabled: false } });
      let gwCalled = false;
      const deps: Partial<SetupDeps> = {
        rootDir: dir,
        runProc: async () => {
          gwCalled = true;
          return { code: 0, stdout: "", stderr: "", timedOut: false };
        },
        startPaDaemon: async ({ dataDir }) => ({
          status: "already_running",
          pid: 5100,
          mode: "supervisor",
          logFile: path.join(dataDir, "logs/daemon.log"),
          lockFile: path.join(dataDir, "daemon.lock"),
        }),
        stopPaDaemon: async ({ dataDir }) => ({
          status: "not_running",
          lockFile: path.join(dataDir, "daemon.lock"),
        }),
      };

      const upRes = await runPaUp({ configPath: cfgFile, deps, print: () => undefined });
      assert.equal(upRes.gatewayAction, "not_enabled");
      assert.equal(upRes.paResult.status, "already_running");
      assert.equal(gwCalled, false);

      const downRes = await runPaDown({ configPath: cfgFile, deps, print: () => undefined });
      assert.equal(downRes.gatewayAction, "not_enabled");
      assert.equal(downRes.paNotRunning, true);
      assert.equal(gwCalled, false);
    });
  });
});

describe("CLI 子进程集成检查（feishu-gateway status --json 与 pa setup/up/down --help）", () => {
  it("feishu-gateway status --json 输出结构化公开状态且不泄露密钥或令牌", async () => {
    await withTmp("pa-gw-status-json-", async (dir) => {
      const gwCfgFile = path.join(dir, "gateway.yaml");
      const gwDataDir = path.join(dir, "gw-data");
      fs.writeFileSync(
        gwCfgFile,
        YAML.stringify({ data_dir: gwDataDir, listen: { socket: path.join(dir, "gw.sock"), socket_mode: "0660" } }),
        "utf8",
      );

      const { stdout } = await execFileAsync(
        process.execPath,
        ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", GW_CLI, "status", "--json", "--config", gwCfgFile],
        { env: { ...process.env, FEISHU_GW_KEY: "super-secret-do-not-print-123456" } },
      );
      const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
      assert.equal(parsed.logged_in, false);
      assert.equal(parsed.credential_status, "missing");
      assert.equal(parsed.key_has_key, true);
      assert.equal(parsed.allow_reply, false);
      assert.equal(parsed.daemon_running, false);
      assert.equal(parsed.daemon_mode, "");
      assert.equal(parsed.daemon_pid, null);
      assert.equal(stdout.includes("super-secret-do-not-print"), false);
      assert.equal("read_token" in parsed, false);
      assert.equal("reply_token" in parsed, false);
    });
  });

  it("pa setup/up/down --help 正常输出用法帮助", async () => {
    for (const sub of ["setup", "up", "down"]) {
      const { stdout } = await execFileAsync(process.execPath, [
        "--experimental-strip-types",
        "--disable-warning=ExperimentalWarning",
        PA_CLI,
        sub,
        "--help",
      ]);
      assert.match(stdout, new RegExp(`用法：pa ${sub}`));
    }
  });
});
