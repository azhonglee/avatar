import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createApp, initApp, runConfiguredJob, runDaemon, runDispatchOnce, sendBrief } from "./app.ts";
import { loadConfig } from "./config.ts";
import {
  createGatewayClientForConfig,
  formatTokenSourceLabel,
  inspectPersonalWebGateway,
  legacyPersonalWebArtifacts,
  resolveGatewayClientConfig,
  unbindPersonalWebAccount,
  verifyGatewayOwnerForWorkspace,
} from "./context/personal-web.ts";
import { runPersonalWebSetup, type SetupTokenOrigin } from "./context/personal-web-setup.ts";
import {
  acquirePaLock,
  detectPaManagedForegroundMode,
  runPaSupervisor,
  startPaDaemon,
  stopPaDaemon,
  type PaDaemonMode,
  type PaLockHandle,
} from "./daemon.ts";
import { decide, type Profile } from "./guard.ts";
import { formatReport, runDoctor } from "./doctor.ts";
import { SetupCancelledError, formatConsoleLinkLines, formatPaRunningModeHint, runPaDown, runPaSetup, runPaUp } from "./setup.ts";
import { errMsg } from "./util.ts";
import { runAgentJob, statusText } from "./workflows/agent.ts";
import { buildBrief } from "./workflows/brief.ts";

const USAGE = `用法：pa <命令>

  setup [选项]                交互式引导配置、飞书登录、可选网关接入并一键后台启动（可重复执行）
  up [--gateway-config <f>]   一键后台启动（若启用本机个人 Web 网关会一并拉起，并提示控制台地址）
  down [--gateway-config <f>] 一键优雅停止（先停 Avatar，若启用本机个人 Web 网关则顺带停止）
  doctor                      检查依赖、登录状态和初始化情况
  init                        建看板清单/分组、知识空间/节点，记录你的 open_id（可重复执行）
  run [-v]                    后台常驻运行（单实例锁 + 崩溃自动重启）；加 -v 在当前终端前台输出
  stop                        优雅停止后台常驻的 personal-agent 进程
  brief [morning|evening]     生成概览并私信给你（--print 只打印不发送）
  capture                     立即识别一轮任务
  dispatch                    立即对账“派给Agent”列并执行派单（含崩溃后未完成的），等待完成
  context run                 立即采集并理解一轮（Meego / 飞书任务 / 消息 / 妙记 / 日历），打印结果
  context today               打印「今天」：最该处理的事、冲突、草稿、今天的会
  context query <类型> [选项] 查询工作图谱（overview/projects/project/items/knowledge/updates/people/conflicts/convs/sessions）
  context sessions [--json]   查看当前活跃的大脑与项目级滚动会话
  context session-reset [范围] 重置指定或全部滚动会话（同步清理云端旧会话）
  context digest [morning|evening]   发送晨间卡 / 收尾卡（--print 只打印不发送）
  kb status [--json]          查看个人知识库状态（LLM Wiki 健康度与当前项目 / 飞书知识空间）
  kb search <词> [选项]        在 LLM Wiki 中混合检索（--top N --content --project <项目> --json）
  kb read <路径> [选项]        读取 LLM Wiki 页面全文（--project <项目> --json）
  kb files [选项]              列出 LLM Wiki 文件树（--root wiki|sources|all --project <项目> --json）
  kb graph [选项]              查询 LLM Wiki [[wikilinks]] 图谱（--q <词> --type <类型> --limit N --json）
  kb rescan [--project <项目>] 触发 LLM Wiki 重新扫描源文件并入队索引
  kb sync [--project <项目>]   将工作图谱知识同步到 LLM Wiki 源文件并触发索引
  context split <项目>        把一个大项目拆成子项目（模型归类，可重复执行）
  context web-setup [选项]           自动配置个人 Web 网关地址并同步只读令牌到 <data_dir>/gateway.env（0600）
  context web-status [--verify]      查询独立飞书个人 Web 网关的连接与缓存状态（登录/登出请使用 feishu-gateway）
  context web-unbind          解除当前工作区与个人 Web 账号的绑定并重置本地网关游标（切换网关账号时使用）
  context web-logout          删除旧版残留在本机数据目录的个人 Web 会话凭据（feishu-web.json）
  status                      最近 24 小时的派单、作业，以及重试中/失败的事件和飞书写入
  board [--json]              查看飞书看板任务清单与各分组 GUID（供按需操作看板）
  console [--rotate]          打印控制台登录链接（--rotate 作废旧链接）；常驻进程运行时可用
  command <名称> [JSON|--help] 执行命令或查看参数 schema，如 pa command context.item_create --help
  job <名称>                  立即执行 config.yaml 里定义的 agent 作业
  ask <文字>                  让 superagent 处理一句话并打印回复
  publish-doc <file.md>       把 Markdown 发布到知识库（LLM Wiki 源文档或飞书文档；--title 标题，--parent 分类或节点名）
  guard-check <profile> -- <lark-cli 参数…>   查看守卫对一条命令的判定
`;

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return void process.stdout.write(USAGE);

  if (cmd === "setup") {
    const { values } = parseArgs({
      args: rest,
      options: {
        help: { type: "boolean", short: "h" },
        config: { type: "string" },
        "gateway-config": { type: "string" },
        "no-start": { type: "boolean" },
        yes: { type: "boolean", short: "y" },
      },
      allowPositionals: false,
    });
    if (values.help) {
      console.log(`用法：pa setup [选项]

逐一引导检查环境、选择基础配置、完成飞书登录与初始化、按需接入个人 Web 网关（默认只读），并一键后台启动。

  --config <config.yaml>           指定 Avatar 配置文件路径（缺省使用 PA_CONFIG 或仓库根目录 config.yaml）
  --gateway-config <gateway.yaml>  指定本机 feishu-gateway 配置文件路径
  --no-start                       仅完成配置与初始化，不自动启动后台守护进程
  -y, --yes                        非交互快速模式：自动沿用探测/默认选项（不执行交互式登录扫码）`);
      return;
    }
    await runPaSetup({
      configPath: values.config,
      gatewayConfig: values["gateway-config"],
      noStart: values["no-start"],
      yes: values.yes,
    });
    return;
  }

  if (cmd === "up") {
    const { values } = parseArgs({
      args: rest,
      options: {
        help: { type: "boolean", short: "h" },
        config: { type: "string" },
        "gateway-config": { type: "string" },
      },
      allowPositionals: false,
    });
    if (values.help) {
      console.log(`用法：pa up [--config <config.yaml>] [--gateway-config <gateway.yaml>]

一键后台启动 Avatar；若配置启用了本机托管的个人 Web 网关，会先启动 feishu-gateway，再启动 personal-agent 并提示控制台地址。`);
      return;
    }
    await runPaUp({
      configPath: values.config,
      gatewayConfig: values["gateway-config"],
    });
    return;
  }

  if (cmd === "down") {
    const { values } = parseArgs({
      args: rest,
      options: {
        help: { type: "boolean", short: "h" },
        config: { type: "string" },
        "gateway-config": { type: "string" },
      },
      allowPositionals: false,
    });
    if (values.help) {
      console.log(`用法：pa down [--config <config.yaml>] [--gateway-config <gateway.yaml>]

一键优雅停止 Avatar；若配置启用了本机托管的个人 Web 网关，会顺带停止 feishu-gateway（外部/独立部署网关保持不变）。`);
      return;
    }
    await runPaDown({
      configPath: values.config,
      gatewayConfig: values["gateway-config"],
    });
    return;
  }

  if (cmd === "guard-check") {
    const [profile, ...args] = rest.filter((a, i) => !(a === "--" && i === 1));
    const d = decide(args, profile as Profile, process.env.PA_OWNER_OPEN_ID ?? "ou_owner");
    return void console.log(`${d.allow ? "ALLOW" : "DENY "} ${d.reason}`);
  }

  if (cmd === "stop") {
    const { values } = parseArgs({
      args: rest,
      options: {
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: false,
    });
    if (values.help) {
      console.log("用法：pa stop\n\n优雅停止后台常驻的 personal-agent 进程（兼容 `pa run` 与 `deploy/run-forever.sh`）。");
      return;
    }
    const cfg = loadConfig();
    const cliFile = fileURLToPath(import.meta.url);
    const res = await stopPaDaemon({ dataDir: cfg.dataDir, cliFile });
    if (res.status === "not_running") {
      console.log(`personal-agent 后台进程未在运行（锁文件：${res.lockFile}）`);
    } else {
      console.log(`✅ personal-agent 后台进程已停止（PID ${res.pid}${res.forced ? "，超时强制终止" : ""}）`);
    }
    return;
  }

  if (cmd === "run") {
    const { values } = parseArgs({
      args: rest,
      options: {
        help: { type: "boolean", short: "h" },
        verbose: { type: "boolean", short: "v" },
        foreground: { type: "boolean" },
        _supervisor: { type: "boolean" },
        _supervised: { type: "boolean" },
      },
      allowPositionals: false,
    });

    if (values.help) {
      console.log("用法：pa run [-v|--verbose|--foreground]\n\n默认后台常驻运行（单实例锁 + 崩溃自动重启）；加 -v 在当前终端前台输出。");
      return;
    }

    const cfg = loadConfig();
    const cliFile = fileURLToPath(import.meta.url);

    if (values._supervisor) {
      await runPaSupervisor({ dataDir: cfg.dataDir, cliFile });
      return;
    }

    const managedMode = detectPaManagedForegroundMode();
    const runForeground = !!values.verbose || !!values.foreground || !!values._supervised || !!managedMode;

    if (!runForeground) {
      const res = await startPaDaemon({ dataDir: cfg.dataDir, cliFile });
      if (res.status === "already_running") {
        const modeDesc =
          res.mode === "systemd"
            ? "由 systemd 托管运行中"
            : res.mode === "container"
              ? "在容器主进程中运行"
              : res.mode === "foreground"
                ? "在前台运行"
                : "在后台运行";
        console.log(`personal-agent 已${modeDesc}${res.pid ? `（PID ${res.pid}）` : ""}，无需重复启动。`);
        if (!res.mode || res.mode === "supervisor") console.log(`日志文件：${res.logFile}`);
        console.log(formatPaRunningModeHint(res.mode));
        return;
      }
      console.log(`✅ personal-agent 已在后台常驻启动（PID ${res.pid}）`);
      if (res.timedOutReady) console.log("⚠️  守护进程已启动但等待就绪超时，请检查日志确认运行状态。");
      console.log(`日志文件：${res.logFile}`);
      if (cfg.server.enabled) console.log("控制台链接：bin/pa console");
      console.log(`查看日志：tail -f ${res.logFile}`);
      console.log("停止命令：bin/pa stop");
      return;
    }

    // 非 supervisor 托管的前台运行（`run -v` / systemd / 容器 PID 1）也必须持同一把 daemon.lock，杜绝双实例
    let fgLock: PaLockHandle | undefined;
    if (!values._supervised) {
      const fgMode: PaDaemonMode = managedMode ?? "foreground";
      const acquired = await acquirePaLock({
        dataDir: cfg.dataDir,
        ownerPid: process.pid,
        mode: fgMode,
      });
      if (acquired.status === "conflict") {
        throw new Error(
          `personal-agent 已在运行${acquired.holderPid ? `（PID ${acquired.holderPid}${acquired.holderMode ? `，模式：${acquired.holderMode}` : ""}）` : ""}，拒绝重复启动。${formatPaRunningModeHint(acquired.holderMode)}`,
        );
      }
      fgLock = acquired.handle;
    }

    let app: ReturnType<typeof createApp> | undefined;
    try {
      app = createApp(cfg);
      await runDaemon(app, { watchParentDeath: !!values._supervised });
    } finally {
      app?.store.db.close();
      await fgLock?.release();
    }
    return;
  }

  const cfg = loadConfig();
  const app = createApp(cfg);

  switch (cmd) {
    case "doctor":
      return doctor(app);
    case "init": {
      await initApp(app);
      const kbSpace = app.store.get("kb.space");
      const kbRoot = app.store.get("kb.root");
      const kbInfo = !cfg.kb.enabled
        ? "已关闭"
        : cfg.kb.provider === "llm_wiki"
          ? `LLM Wiki（${cfg.kb.llm_wiki.url} · 项目 ${app.store.get("kb.llm_wiki.project_name") || cfg.kb.llm_wiki.project}）`
          : kbRoot
            ? `${kbSpace}（我的文档库 / 根节点 ${kbRoot}）`
            : (kbSpace ?? "未初始化");
      console.log(`✅ 初始化完成\n主人 open_id：${cfg.owner.open_id}\n看板清单：${app.store.get("board.tasklist")}\n知识库：${kbInfo}`);
      if (cfg.context.enabled && cfg.context.personal_web.enabled) {
        const icon: Record<string, string> = { ok: "✅", warn: "⚠️ ", fail: "❌", skip: "⏭️ " };
        try {
          const pw = await inspectPersonalWebGateway(app, { timeoutMs: 3_000 });
          console.log(`个人 Web 网关：${icon[pw.personalWeb.status]} ${pw.personalWeb.detail}`);
          if ((pw.personalWeb.status === "warn" || pw.personalWeb.status === "fail") && pw.personalWeb.fix) {
            console.log(`  指引：${pw.personalWeb.fix}`);
          }
          if (pw.boundary.status === "warn" || pw.boundary.status === "fail") {
            console.log(`个人 Web 边界提醒：${icon[pw.boundary.status]} ${pw.boundary.detail}`);
            if (pw.boundary.fix) console.log(`  指引：${pw.boundary.fix}`);
          }
        } catch (e) {
          console.log(`个人 Web 网关：⚠️  只读检测异常（${errMsg(e)}），可稍后运行 bin/pa doctor 核查`);
        }
      } else if (cfg.context.enabled) {
        console.log("个人 Web 网关：未启用（可选：部署独立网关后运行 bin/pa context web-setup 接入）");
      }
      return;
    }
    case "brief": {
      const { values, positionals } = parseArgs({ args: rest, options: { print: { type: "boolean" } }, allowPositionals: true });
      const mode = positionals[0] === "evening" ? "evening" : "morning";
      if (values.print) console.log(await buildBrief(cfg, app.lark, app.store, app.ledger, app.board, mode));
      else {
        await sendBrief(app, mode);
        await app.engine.drain(["effect"]);
      }
      return;
    }
    case "capture":
      return void console.log(await app.capture.run());
    case "dispatch": {
      const r = await runDispatchOnce(app);
      console.log(`新派单 ${r.enqueued} 个`);
      for (const w of r.items) if (w) console.log(`- ${w.state}${w.terminal ? "" : "（未完成，常驻进程会继续）"} ${String(w.payload.summary ?? w.ref)}`);
      const pending = app.ledger.active("effect").length;
      if (pending) console.log(`⚠️ 还有 ${pending} 条飞书写入待重试，常驻进程会继续投递`);
      return;
    }
    case "context":
      return context(app, rest);
    case "kb":
      return kbCli(app, rest);
    case "status":
      return void console.log(statusText(app.ledger));
    case "board": {
      const { values } = parseArgs({
        args: rest,
        options: { help: { type: "boolean", short: "h" }, json: { type: "boolean" } },
        allowPositionals: false,
      });
      if (values.help) {
        console.log("用法：pa board [--json]\n\n查看已初始化的飞书看板任务清单 guid 及各分组名称与 guid。");
        return;
      }
      const tasklist = app.store.get("board.tasklist") ?? "";
      const sections = Object.entries(cfg.board.sections).map(([key, name]) => ({
        key,
        name,
        guid: app.store.get(`board.section.${key}`) ?? "",
      }));
      if (values.json) {
        console.log(JSON.stringify({ name: cfg.board.name, tasklist, sections }, null, 2));
        return;
      }
      console.log(`看板名称：${cfg.board.name}`);
      console.log(`任务清单 guid：${tasklist || "（未初始化）"}`);
      console.log("看板分组（key｜名称: guid）：");
      for (const s of sections) console.log(`- ${s.key}｜${s.name}: ${s.guid || "（未初始化）"}`);
      return;
    }
    case "console": {
      for (const line of formatConsoleLinkLines(app, { rotate: rest.includes("--rotate") })) {
        console.log(line);
      }
      return;
    }
    case "command": {
      const [name, ...more] = rest;
      if (!name || name === "--help" || name === "-h" || name === "help") {
        const list = app.commands.list();
        if (more.includes("--json")) {
          console.log(JSON.stringify(list, null, 2));
          return;
        }
        console.log(
          [
            "用法：pa command <名称> '<JSON 参数>'",
            "查看单个命令参数结构：pa command <名称> --help",
            "",
            "可用命令：",
            ...list.map((c) => `  ${c.name.padEnd(26)} ${c.title}`),
          ].join("\n"),
        );
        return;
      }
      if (hasHelpFlag(more)) {
        const info = app.commands.describe(name);
        if (!info) throw new Error(`未知的命令：${name}（运行 \`pa command --help\` 查看可用命令）`);
        if (more.includes("--json")) {
          console.log(JSON.stringify(info, null, 2));
          return;
        }
        console.log(formatCommandHelp(info));
        return;
      }
      const json = more[0];
      const r = await app.commands.exec(name, json ? JSON.parse(json) : {}, { source: "cli", actor: "owner" });
      console.log(`${r.ok ? "✅" : "❌"} ${r.message}${r.target ? `（${r.target}）` : ""}${r.url ? `\n${r.url}` : ""}`);
      await app.engine.drain(["effect"]);
      return;
    }
    case "job":
      if (!rest[0]) throw new Error("用法：pa job <名称>");
      return void console.log(await runConfiguredJob(app, rest[0]));
    case "ask": {
      const text = rest.join(" ");
      const r = await runAgentJob(cfg, app.store, app.ledger, {
        name: "ask",
        task: text,
        contextExt: app.ext.context,
        trustedOwner: true,
        rollingBrain: true,
        queryText: text,
      });
      return void console.log(r.text);
    }
    case "publish-doc": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: { title: { type: "string" }, parent: { type: "string" } },
        allowPositionals: true,
      });
      const file = positionals[0];
      if (!file) throw new Error("用法：pa publish-doc <file.md> [--title 标题] [--parent 知识库分类或节点名]");
      const md = fs.readFileSync(file, "utf8");
      const title = values.title ?? md.match(/^#\s+(.+)$/m)?.[1] ?? file;
      if (cfg.kb.provider === "llm_wiki" || values.parent) {
        const r = await app.commands.exec(
          "kb.write",
          { title, content: md, ...(values.parent ? { category: values.parent } : {}) },
          { source: "cli", actor: "owner" },
        );
        console.log(`${r.ok ? "✅" : "❌"} ${r.message}${r.url ? `\n${r.url}` : ""}`);
        return;
      }
      const out = await app.lark.run(
        ["docs", "+create", "--doc-format", "markdown", "--title", title, "--parent-position", "my_library", "--content", "-"],
        { as: "user", input: md },
      );
      return void console.log(JSON.stringify(out, null, 2));
    }
    default:
      process.stdout.write(USAGE);
      process.exitCode = 2;
  }
}

async function context(app: ReturnType<typeof createApp>, rest: string[]): Promise<void> {
  const [sub, ...more] = rest;

  // 清理旧版（进程内个人 Web）遗留在 Avatar 数据目录内的会话凭据；外部 PA_FEISHU_WEB_CRED_FILE 仅提示不自动删（避免误删新网关凭据）
  if (sub === "web-logout") {
    const legacy = legacyPersonalWebArtifacts(app.cfg);
    const removed: string[] = [];
    const failed: string[] = [];
    for (const f of legacy.files) {
      try {
        fs.rmSync(f, { force: true });
        removed.push(f);
      } catch (e) {
        failed.push(`${f}（${errMsg(e)}）`);
      }
    }
    console.log(removed.length ? `已删除数据目录内的旧版个人 Web 凭据：\n${removed.map((f) => `  ${f}`).join("\n")}` : "数据目录内未发现旧版个人 Web 凭据文件。");
    if (failed.length) {
      console.log(`⚠️ 以下文件删除失败，请检查权限后手动删除：\n${failed.map((f) => `  ${f}`).join("\n")}`);
    }
    if (legacy.externalFiles.length) {
      console.log(
        `⚠️ 检测到数据目录外的 PA_FEISHU_WEB_CRED_FILE 文件（为避免误删独立网关凭据未自动删除，请核实后再手动处理）：\n${legacy.externalFiles.map((f) => `  ${f}`).join("\n")}`,
      );
    }
    if (legacy.envKeys.length) {
      console.log(
        `请从 Avatar 的运行环境（shell / systemd 单元）中移除：${legacy.envKeys.join("、")}，然后重启常驻进程（后台模式：\`bin/pa stop && bin/pa run\`；systemd：\`systemctl --user restart personal-agent\`）。`,
      );
    }
    console.log("旧会话在飞书侧仍可能有效：请在飞书 App 的登录设备管理中移除对应的网页登录；网关的登录/登出请使用 feishu-gateway login / logout。");
    return;
  }
  // 解除当前工作区绑定的个人 Web 账号并清空网关游标/db_epoch/状态缓存（供切换网关账号时使用）
  if (sub === "web-unbind") {
    const { previousOwnerId } = unbindPersonalWebAccount(app);
    console.log(
      previousOwnerId
        ? `已解除当前工作区与个人 Web 账号 ${previousOwnerId} 的绑定，并重置网关游标与状态缓存。`
        : "当前工作区尚未绑定个人 Web 账号，已重置网关游标与状态缓存。",
    );
    console.log("下次连接个人 Web 网关时将自动绑定网关当前账号并从新事件库重新同步（历史观测不会被删除）。");
    return;
  }
  // 自动配置个人 Web 网关地址并同步/更新只读令牌到 <data_dir>/gateway.env（0600，不依赖 context.enabled）
  if (sub === "web-setup") {
    if (more.includes("--help") || more.includes("-h")) {
      console.log(
        `用法：pa context web-setup [选项]

  --gateway-config <file>    指定网关 gateway.yaml 路径（缺省查找 FEISHU_GW_CONFIG 或仓库根目录 gateway.yaml）
  --socket <path>            显式指定网关 Unix Socket 路径（与 --url 二选一）
  --url <http://127.0.0.1:…> 显式指定网关回环 HTTP 地址（与 --socket 二选一）
  --read-token-file <path>   从文件读取只读令牌（如 /etc/feishu-gateway/secrets/read-token，推荐用于跨用户部署）
  --read-token <token>       显式传入只读令牌
  --with-reply               显式开启 send_replies 并同步回复令牌（需网关侧同时开启 allow_reply）
  --reply-token-file <path>  配合 --with-reply 从文件读取回复令牌
  --reply-token <token>      配合 --with-reply 显式传入回复令牌
  --no-reply                 显式关闭 send_replies 并从 gateway.env 清理回复令牌
  --verify                   额外执行飞书在线会话核验（GET /v1/status?verify=1）
  --no-verify                跳过网关连通性与鉴权探测，仅校验格式并写入文件`,
      );
      return;
    }
    const { values } = parseArgs({
      args: more,
      options: {
        "gateway-config": { type: "string" },
        socket: { type: "string" },
        url: { type: "string" },
        "read-token": { type: "string" },
        "read-token-file": { type: "string" },
        "with-reply": { type: "boolean" },
        "no-reply": { type: "boolean" },
        "reply-token": { type: "string" },
        "reply-token-file": { type: "string" },
        verify: { type: "boolean" },
        "no-verify": { type: "boolean" },
      },
      allowPositionals: false,
    });
    const res = await runPersonalWebSetup(app, {
      gatewayConfig: values["gateway-config"],
      socket: values.socket,
      url: values.url,
      readToken: values["read-token"],
      readTokenFile: values["read-token-file"],
      withReply: values["with-reply"],
      noReply: values["no-reply"],
      replyToken: values["reply-token"],
      replyTokenFile: values["reply-token-file"],
      verify: values.verify,
      noVerify: values["no-verify"],
    });
    const originLabel = (o: SetupTokenOrigin): string => {
      switch (o) {
        case "gateway_tokens":
          return "本地网关 tokens.json";
        case "file":
          return "指定令牌文件";
        case "arg":
          return "命令行参数";
        case "env":
          return "环境变量";
        case "credential":
          return "systemd 凭据";
        case "env_file":
          return "已有 gateway.env";
      }
    };
    console.log(`✅ 个人 Web 网关配置已完成`);
    console.log(`配置文件：${res.configFile}${res.configChanged ? "（已更新，原文件备份为 .bak）" : "（无变化）"}`);
    console.log(`凭据文件：${res.envFile}（权限 0600）`);
    console.log(`网关地址：${res.endpointLabel}`);
    console.log(`只读令牌：${res.readTokenEnv}（来源：${originLabel(res.readTokenOrigin)}）`);
    console.log(
      `回复通道：${res.sendReplies ? "已开启" : "已关闭"}（回复令牌：${res.replyTokenStored ? `${res.replyTokenEnv} 已同步` : res.removedReplyTokenFromEnvFile ? "已从 gateway.env 清理" : "未写入"}）`,
    );
    if (res.reachable && res.gatewayStatus) {
      const st = res.gatewayStatus;
      console.log(
        `网关状态：${st.logged_in ? `${st.owner_name || st.owner_id}（ID: ${st.owner_id}）` : `未登录（${st.credential_status}）`}，state=${st.state}，allow_reply=${st.allow_reply}，缓存事件 ${st.cached_events} 条（seq ${st.min_seq}..${st.latest_seq}）`,
      );
      if (res.verifiedOnline) {
        console.log(`✅ 飞书在线会话核验通过：${st.owner_name || st.owner_id}（ID: ${st.owner_id}）`);
      }
    }
    for (const w of res.warnings) console.log(`⚠️  ${w}`);
    if (res.daemonRunning) {
      console.log(
        "提示：检测到 Avatar 常驻进程正在运行，请重启以使新配置生效（后台模式：`bin/pa stop && bin/pa run`；systemd：`systemctl --user restart personal-agent`）。",
      );
    }
    return;
  }

  // 查询独立个人 Web 网关状态（只读，不依赖 context.enabled）
  if (sub === "web-status") {
    const verify = more.includes("--verify");
    const pwCfg = app.cfg.context.personal_web;
    const resolved = resolveGatewayClientConfig(pwCfg, process.env, { dataDir: app.cfg.dataDir });
    const fmtTok = (has: boolean, src: typeof resolved.readTokenSource) => (has ? `已配置（${formatTokenSourceLabel(src)}）` : "未配置");
    console.log(
      `启用状态：${pwCfg.enabled ? "已启用" : "未启用"}（send_replies=${pwCfg.send_replies}，agent_trigger=${pwCfg.agent_trigger}）`,
    );
    console.log(`网关地址：${resolved.endpointLabel}（只读令牌：${fmtTok(!!resolved.readToken, resolved.readTokenSource)}，回复令牌：${fmtTok(!!resolved.replyToken, resolved.replyTokenSource)}）`);
    if (resolved.envFileError) console.log(`⚠️  凭据文件异常：${resolved.envFileError}`);
    if (!resolved.socketPath && !resolved.baseUrl) {
      if (verify) throw new Error("未配置 context.personal_web.gateway_socket 或 gateway_url");
      return;
    }
    const client = createGatewayClientForConfig(pwCfg, process.env, { dataDir: app.cfg.dataDir });
    const st = await client.status({ verify });
    if (st.owner_id) verifyGatewayOwnerForWorkspace(app, st.owner_id);
    console.log(`网关账号：${st.logged_in ? `${st.owner_name || st.owner_id}（ID: ${st.owner_id}）` : `未登录（${st.credential_status}）`}`);
    console.log(`运行状态：${st.state}，网关回复开关 allow_reply=${st.allow_reply}，缓存事件 ${st.cached_events} 条（seq ${st.min_seq}..${st.latest_seq}）`);
    console.log(`本地游标：seq=${app.store.get("ctx.pw_gateway.cursor") ?? "0"}`);
    if (st.last_message_at) {
      console.log(`最近消息：${new Date(st.last_message_at).toLocaleString("zh-CN", { timeZone: app.cfg.owner.timezone, hour12: false })}`);
    }
    if (st.last_error) console.log(`最近错误：${st.last_error}`);
    if (verify) {
      console.log(`✅ 网关在线核验通过：${st.owner_name || st.owner_id}（ID: ${st.owner_id}）`);
    }
    return;
  }

  if (sub === "query" && (more[0] === "help" || hasHelpFlag(more, CONTEXT_QUERY_VALUE_OPTS))) {
    console.log(CONTEXT_QUERY_HELP);
    return;
  }

  const ctx = app.ext.context;
  if (!ctx) throw new Error("工作上下文未启用（config.yaml 里 context.enabled）");
  if (sub === "run") {
    const r = await ctx.runOnce();
    for (const s of r.sources) console.log(`${s.error ? "⚠️" : "✅"} ${s.source}：${s.error || `${s.count} 条`}`);
    console.log(`理解 ${r.convs} 个会话：新事项 ${r.created}，关闭 ${r.closed}，知识 ${r.knowledge}，动态 ${r.updates}，冲突 ${r.conflicts}，丢弃无证据 ${r.rejected}，提醒 ${r.nudged}`);
    for (const e of r.errors) console.log(`⚠️ ${e}`);
    return;
  }
  if (sub === "today") {
    const t = ctx.today();
    const line = (i: { title: string; project_name: string; why: string[]; kind: string }) => `- ${i.title}${i.project_name ? `（${i.project_name}）` : ""}  [${i.why.join(" · ")}]`;
    console.log(`今天 ${t.date}\n\n先做这几件：\n${t.focus.map(line).join("\n") || "（无）"}`);
    if (t.conflicts.length) console.log(`\n需要你判断：\n${t.conflicts.map((c) => `- ${c.topic}：${c.claims.map((x) => x.claim).join(" / ")}`).join("\n")}`);
    if (t.drafts.length) console.log(`\n待确认草稿：\n${t.drafts.map((d) => `- ${d.target_label}`).join("\n")}`);
    if (t.needs_review.length) console.log(`\n待确认识别：${t.needs_review.length} 件`);
    console.log(`\n共 ${t.status.totals.projects} 个项目、${t.status.totals.open_items} 件未完成、${t.status.totals.knowledge} 条知识`);
    return;
  }
  if (sub === "split") {
    if (!more[0]) throw new Error("用法：pa context split <项目名或 ID>");
    const r = await ctx.split(more.join(" "));
    console.log(`「${r.project}」拆成 ${r.subprojects.length} 个子项目：`);
    for (const s of r.subprojects) console.log(`- ${s.name}（${s.moved} 条）`);
    console.log(`留在原项目：${r.left} 条`);
    return;
  }
  if (sub === "query") {
    const { values, positionals } = parseArgs({
      args: more,
      options: {
        project: { type: "string" },
        q: { type: "string" },
        status: { type: "string" },
        tier: { type: "string" },
        days: { type: "string" },
        limit: { type: "string" },
        all: { type: "boolean" },
        json: { type: "boolean" },
      },
      allowPositionals: true,
    });
    const validKinds = new Set(["overview", "projects", "project", "items", "knowledge", "updates", "people", "conflicts", "convs", "sessions"]);
    const kind = positionals[0] ?? "overview";
    if (!validKinds.has(kind)) {
      throw new Error("用法：pa context query <overview|projects|project|items|knowledge|updates|people|conflicts|convs|sessions> [项目名或ID] [--project ...] [--q ...] [--status ...] [--tier ...] [--days N] [--limit N] [--all] [--json]");
    }
    const key = positionals.slice(1).join(" ").trim() || undefined;
    const parsePosInt = (raw: string | undefined, name: string, max: number): number | undefined => {
      if (raw === undefined) return undefined;
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`无效的 --${name}：${raw}（需要 1~${max} 的整数）`);
      return n;
    };
    const days = parsePosInt(values.days, "days", 365);
    const limit = parsePosInt(values.limit, "limit", 500);
    const validTiers = new Set(["focus", "digest", "cold", "muted", "all"]);
    if (values.tier !== undefined && !validTiers.has(values.tier)) {
      throw new Error(`无效的 --tier：${values.tier}（可选 focus|digest|cold|muted|all）`);
    }
    const validStatuses = new Set(["open", "done", "snoozed", "dismissed", "resolved", "all"]);
    if (values.status !== undefined && !validStatuses.has(values.status)) {
      throw new Error(`无效的 --status：${values.status}（可选 open|done|snoozed|dismissed|resolved|all）`);
    }
    const res = ctx.query({
      kind: kind as "overview",
      key,
      project: values.project,
      q: values.q,
      status: values.status,
      tier: values.tier as "all" | undefined,
      days,
      limit,
      legacy: values.all,
    });
    console.log(values.json ? JSON.stringify(res.data, null, 2) : res.text);
    return;
  }
  if (sub === "sessions") {
    const res = ctx.query({ kind: "sessions" });
    console.log(more.includes("--json") ? JSON.stringify(res.data, null, 2) : res.text);
    return;
  }
  if (sub === "session-reset") {
    const scope = more[0]?.trim() || undefined;
    const r = await app.commands.exec("context.session_reset", scope ? { scope } : {}, { source: "cli", actor: "owner" });
    console.log(`${r.ok ? "✅" : "❌"} ${r.message}`);
    return;
  }
  if (sub === "digest") {
    const { values, positionals } = parseArgs({ args: more, options: { print: { type: "boolean" } }, allowPositionals: true });
    const mode = positionals[0] === "evening" ? "evening" : "morning";
    if (values.print) return void console.log(JSON.stringify(ctx.today(), null, 2));
    ctx.sendDigest(mode);
    await app.engine.drain(["effect"]);
    return;
  }
  throw new Error("用法：pa context run | today | query <类型> | sessions | session-reset [范围] | split <项目> | digest [morning|evening] [--print] | web-setup [选项] | web-status [--verify] | web-unbind | web-logout（个人 Web 扫码登录/登出请使用独立网关命令 feishu-gateway login / logout）");
}

async function kbCli(app: ReturnType<typeof createApp>, rest: string[]): Promise<void> {
  const [sub, ...more] = rest;
  if (!sub || sub === "--help" || sub === "-h" || sub === "help" || hasHelpFlag(more, KB_VALUE_OPTS)) {
    console.log(`用法：pa kb <子命令> [选项]

  status [--json]                                  查看知识库后端健康度与可用项目
  search <词> [--top 8] [--content] [--project P] [--json]   混合检索（关键词 + 向量）
  read <路径> [--project P] [--json]               读取指定页面全文（如 wiki/concepts/xxx.md）
  files [--root wiki|sources|all] [--limit N] [--project P] [--json]  浏览文件目录
  graph [--q <词>] [--type <类型>] [--limit 100] [--project P] [--json]  查询 [[wikilinks]] 知识图谱
  rescan [--project P] [--json]                    触发重新扫描源文件并入队索引
  sync [--project P]                               将工作图谱知识同步到 LLM Wiki 并触发索引

写入源文档：pa command kb.write '{"title":"标题","category":"notes|projects|minutes|topics","content":"Markdown"}'`);
    return;
  }
  const cfg = app.cfg;
  if (!cfg.kb.enabled) throw new Error("知识库未启用（config.yaml 里 kb.enabled = false）");

  if (sub === "status") {
    const asJson = more.includes("--json");
    if (cfg.kb.provider !== "llm_wiki") {
      const data = {
        provider: cfg.kb.provider,
        space: app.store.get("kb.space") ?? "",
        root: app.store.get("kb.root") ?? "",
        space_name: cfg.kb.space_name,
      };
      console.log(asJson ? JSON.stringify(data, null, 2) : `知识库后端：飞书个人知识库（${data.space || "未初始化"}）`);
      return;
    }
    const health = await app.kb.llmWiki.health();
    const projects = health.enabled && (health.authConfigured || health.allowUnauthenticated) ? await app.kb.llmWiki.projects() : [];
    const data = {
      provider: "llm_wiki",
      url: cfg.kb.llm_wiki.url,
      configured_project: cfg.kb.llm_wiki.project,
      source_subdir: cfg.kb.llm_wiki.source_subdir,
      sync_context: cfg.kb.llm_wiki.sync_context,
      health,
      projects,
    };
    if (asJson) return void console.log(JSON.stringify(data, null, 2));
    console.log(`知识库后端：LLM Wiki（${cfg.kb.llm_wiki.url}，v${health.version || "未知"}，status=${health.status}）`);
    console.log(`自动同步工作图谱：${cfg.kb.llm_wiki.sync_context ? "已开启" : "已关闭"}（目录 raw/sources/${cfg.kb.llm_wiki.source_subdir}/）`);
    if (!projects.length) {
      console.log("项目列表：（空 — 请先在 LLM Wiki 应用中打开或新建一个知识库项目）");
    } else {
      console.log("可用项目：");
      for (const p of projects) console.log(`- [${p.id}] ${p.name}${p.current ? "（当前）" : ""}｜${p.path}`);
    }
    return;
  }

  if (cfg.kb.provider !== "llm_wiki") {
    throw new Error(`命令 \`pa kb ${sub ?? ""}\` 仅在 kb.provider = llm_wiki 时可用（当前为 ${cfg.kb.provider}）`);
  }

  const parsePosInt = (raw: string | undefined, name: string, max: number): number | undefined => {
    if (raw === undefined) return undefined;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`无效的 --${name}：${raw}（需要 1~${max} 的整数）`);
    return n;
  };

  if (sub === "search") {
    const { values, positionals } = parseArgs({
      args: more,
      options: { top: { type: "string" }, content: { type: "boolean" }, project: { type: "string" }, json: { type: "boolean" } },
      allowPositionals: true,
    });
    const q = positionals.join(" ").trim();
    if (!q) throw new Error("用法：pa kb search <查询词> [--top 8] [--content] [--project <项目>] [--json]");
    const res = await app.kb.llmWiki.search(q, {
      project: values.project,
      topK: parsePosInt(values.top, "top", 50),
      includeContent: values.content,
    });
    if (values.json) return void console.log(JSON.stringify(res, null, 2));
    console.log(`项目：${res.project.name}｜检索模式：${res.mode}（命中 ${res.results.length} 条）`);
    if (!res.results.length) return void console.log("（未命中相关页面）");
    for (const h of res.results) {
      const score = typeof h.score === "number" && Number.isFinite(h.score) ? h.score : null;
      const vec = typeof h.vectorScore === "number" && Number.isFinite(h.vectorScore) ? h.vectorScore : null;
      const scoreText =
        score !== null
          ? vec !== null
            ? `score=${score.toFixed(4)}, vec=${vec.toFixed(2)}`
            : `score=${score.toFixed(2)}`
          : "";
      const badge = h.source === "raw_source" ? " [源文档]" : "";
      console.log(`- [${h.path}] ${h.title}${badge}${scoreText ? `（${scoreText}）` : ""}`);
      if (h.snippet) console.log(`  ${h.snippet.replace(/\s+/g, " ").trim()}`);
      if (values.content && h.content) console.log(`\n${h.content.trim()}\n`);
    }
    return;
  }

  if (sub === "read") {
    const { values, positionals } = parseArgs({
      args: more,
      options: { project: { type: "string" }, json: { type: "boolean" } },
      allowPositionals: true,
    });
    const p = positionals[0]?.trim();
    if (!p) throw new Error("用法：pa kb read <相对路径> [--project <项目>] [--json]");
    const res = await app.kb.llmWiki.readFile(p, { project: values.project });
    if (values.json) return void console.log(JSON.stringify(res, null, 2));
    console.log(`# ${res.path}（项目：${res.project.name}）\n\n${res.content}`);
    return;
  }

  if (sub === "files") {
    const { values } = parseArgs({
      args: more,
      options: { root: { type: "string" }, project: { type: "string" }, limit: { type: "string" }, json: { type: "boolean" } },
      allowPositionals: false,
    });
    const root = values.root ?? "wiki";
    if (root !== "wiki" && root !== "sources" && root !== "all") {
      throw new Error(`无效的 --root：${root}（可选 wiki|sources|all）`);
    }
    const res = await app.kb.llmWiki.files({
      project: values.project,
      root,
      maxFiles: parsePosInt(values.limit, "limit", 10_000),
    });
    if (values.json) return void console.log(JSON.stringify(res, null, 2));
    console.log(`项目：${res.project.name}｜目录范围：${res.root}${res.truncated ? "（已截断）" : ""}`);
    const printTree = (nodes: typeof res.files, depth = 0) => {
      for (const n of nodes) {
        console.log(`${"  ".repeat(depth)}${n.isDir ? "📁" : "📄"} ${n.path}`);
        if (n.children?.length) printTree(n.children, depth + 1);
      }
    };
    if (!res.files.length) {
      console.log(
        res.root === "wiki"
          ? "（wiki/ 暂无已编织页面；可用 `pa kb files --root sources` 或 `--root all` 查看原始源文档）"
          : "（暂无文件）",
      );
    } else printTree(res.files);
    return;
  }

  if (sub === "graph") {
    const { values } = parseArgs({
      args: more,
      options: { q: { type: "string" }, type: { type: "string" }, limit: { type: "string" }, project: { type: "string" }, json: { type: "boolean" } },
      allowPositionals: false,
    });
    const res = await app.kb.llmWiki.graph({
      project: values.project,
      q: values.q,
      nodeType: values.type,
      limit: parsePosInt(values.limit, "limit", 1000),
    });
    if (values.json) return void console.log(JSON.stringify(res, null, 2));
    console.log(`项目：${res.project.name}｜节点 ${res.nodes.length} 个、关联边 ${res.edges.length} 条`);
    for (const n of res.nodes.slice(0, 60)) {
      console.log(`- [${n.id}] ${n.label}（${n.nodeType || "page"}，度 ${n.linkCount}）｜${n.path}`);
    }
    return;
  }

  if (sub === "rescan") {
    const { values } = parseArgs({ args: more, options: { project: { type: "string" }, json: { type: "boolean" } }, allowPositionals: false });
    const res = await app.kb.llmWiki.rescan(values.project);
    if (values.json) return void console.log(JSON.stringify(res, null, 2));
    console.log(`✅ 已触发 LLM Wiki「${res.project.name}」重新扫描：检测到 ${res.changedCount} 个变更文件已入队处理`);
    return;
  }

  if (sub === "sync") {
    const { values } = parseArgs({ args: more, options: { project: { type: "string" } }, allowPositionals: false });
    const r = await app.commands.exec("kb.sync", values.project ? { project: values.project } : {}, { source: "cli", actor: "owner" });
    console.log(`${r.ok ? "✅" : "❌"} ${r.message}`);
    return;
  }

  throw new Error("用法：pa kb status | search <词> | read <路径> | files | graph | rescan | sync");
}

const CONTEXT_QUERY_VALUE_OPTS = new Set(["--project", "--q", "--status", "--tier", "--days", "--limit"]);
const KB_VALUE_OPTS = new Set(["--top", "--project", "--root", "--limit", "--q", "--type"]);

const CONTEXT_QUERY_HELP = `用法：pa context query <类型> [项目名或ID] [选项]

类型：
  overview    完整全局工作图谱概览（含项目树、今日待办、冲突与近期知识）
  projects    列出项目（--q 过滤，--all 含历史遗留）
  project     拉取指定顶层项目的完整跨群上下文包（Layer 2），如 pa context query project <项目名或ID>
  items       检索事项（--project <项目> --status open|done|snoozed|dismissed|all --q <词>）
  knowledge   检索知识与决策（--project <项目> --q <词>）
  updates     检索近期动态（--project <项目> --days 14 --q <词>）
  people      检索联系人（--project <项目> --q <词>）
  conflicts   查看冲突（--project <项目> --status open|resolved|all）
  convs       查看会话关注分级（--tier focus|digest|cold|muted|all --q <词>）
  sessions    查看当前活跃的滚动会话

通用选项：--limit <N>  --json`;

/** 仅扫描 `--` 之前且非带值选项值的参数，避免误把 `--q -h` 或 `-- "--help"` 当成帮助开关。 */
function hasHelpFlag(args: string[], valueOpts?: Set<string>): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") return false;
    if (a === "--help" || a === "-h") return true;
    if (valueOpts?.has(a)) i++;
  }
  return false;
}

function formatSchemaType(prop: Record<string, unknown>): string {
  const parts: string[] = [];
  if (Array.isArray(prop.enum)) {
    parts.push(prop.enum.map((v) => JSON.stringify(v)).join(" | "));
  } else {
    const t = typeof prop.type === "string" ? prop.type : "any";
    if (t === "array" && prop.items && typeof prop.items === "object") {
      const inner = formatSchemaType(prop.items as Record<string, unknown>);
      parts.push(inner.includes("，") || inner.includes("|") ? `(${inner})[]` : `${inner}[]`);
    } else {
      parts.push(t);
    }
  }
  if (prop.default !== undefined) parts.push(`默认=${JSON.stringify(prop.default)}`);
  if (typeof prop.minLength === "number" || typeof prop.maxLength === "number") {
    parts.push(`长度 ${prop.minLength ?? 0}..${prop.maxLength ?? "∞"}`);
  }
  if (typeof prop.minimum === "number" || typeof prop.maximum === "number") {
    parts.push(`范围 ${prop.minimum ?? "-∞"}..${prop.maximum ?? "∞"}`);
  }
  return parts.join("，");
}

function formatCommandHelp(info: { name: string; title: string; schema: Record<string, unknown> }): string {
  const props = (info.schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set(Array.isArray(info.schema.required) ? (info.schema.required as string[]) : []);
  const keys = Object.keys(props);
  const lines = [`命令：${info.name} — ${info.title}`, `用法：pa command ${info.name} '${keys.length ? "{...}" : "{}"}'`];
  if (!keys.length) {
    lines.push("参数：（无需参数，传 {} 或省略即可）");
  } else {
    lines.push("参数：");
    for (const k of keys) {
      lines.push(`  - ${k}（${required.has(k) ? "必填" : "可选"}）：${formatSchemaType(props[k])}`);
    }
  }
  return lines.join("\n");
}

async function doctor(app: ReturnType<typeof createApp>): Promise<void> {
  const report = await runDoctor(app);
  console.log(formatReport(report));
  if (!report.ready) process.exitCode = 1;
}

main().catch((e) => {
  if (e instanceof SetupCancelledError) {
    if (!e.reported) console.log(`\n${e.message}`);
    process.exit(130);
  }
  console.error(`错误：${errMsg(e)}`);
  process.exit(1);
});
