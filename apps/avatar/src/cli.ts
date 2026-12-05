import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { initApp, runConfiguredJob, type App } from "./app.ts";
import { runDaemon } from "./runtime.ts";
import { ConfigMigrationError, loadConfig } from "./config.ts";
import {
  acquirePaLock,
  detectPaManagedForegroundMode,
  runPaSupervisor,
  startPaDaemon,
  stopPaDaemon,
  type PaDaemonMode,
  type PaLockHandle,
} from "./daemon.ts";
import { formatReport, runDoctor } from "./doctor.ts";
import { decide, type Profile } from "../../../packages/feishu/src/official/index.ts";
import { statusText } from "./jobs.ts";
import { DbMigrationError, migrateStateDbToThreeDbs } from "./migrate.ts";
import { createApp } from "./modules.ts";
import {
  SetupCancelledError,
  formatConsoleLinkLines,
  formatPaRunningModeHint,
  runPaConfigRepair,
  runPaDown,
  runPaSetup,
  runPaUp,
} from "./setup.ts";
import { acpxStepSessionRetirer } from "./harness.ts";
import { errMsg, expandHome } from "./util.ts";

const USAGE = `用法：pa <命令>

  setup [选项]                交互式引导配置、飞书登录、可选网关接入并一键后台启动（可重复执行）
  setup repair [--config <f>] 将旧版 v1 / 半迁移 config.yaml 一键保注释迁移到 config_version: 2（自动备份 .bak）
  up [--gateway-config <f>]   一键后台启动（若启用本机个人 Web 网关会一并拉起，并提示控制台地址）
  down [--gateway-config <f>] 一键优雅停止（先停 Avatar，若启用本机个人 Web 网关则顺带停止）
  doctor                      检查依赖、登录状态和初始化情况
  init                        初始化个人知识库，记录你的 open_id（可重复执行）
  run [-v]                    后台常驻运行（单实例锁 + 崩溃自动重启）；加 -v 在当前终端前台输出
  stop                        优雅停止后台常驻的 personal-agent 进程
  dispatch                    执行当前排队中的派单（含崩溃后未完成的），等待完成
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
  delivery ls [--state <过滤>] [--limit N]  列出当前活跃与近期派单（all|active|attention|review|done）
  delivery diff <dispatchId> [--stat]       查看指定派单相对基线的完整 git diff / diff --stat
  delivery log <dispatchId> [--step <步骤>]  查看指定派单的步骤记录与执行日志
  delivery propose-kb <dispatchId> [选项]    将派单结论提交为待确认的知识沉淀草稿（须主人确认后才写入知识库）
  delivery sessions ls        列出当前活跃的对话代理会话（chat_session，无正文）
  delivery sessions reset <key|--all>  重置指定或全部对话代理会话并回收底层进程/云端会话
  delivery web-setup [选项]          自动配置个人 Web 网关地址并同步只读令牌到 <data_dir>/gateway.env（0600）
  delivery web-status [--verify]     查询独立飞书个人 Web 网关的连接与缓存状态（登录/登出请使用 feishu-gateway）
  delivery web-unbind         解除当前工作区与个人 Web 账号的绑定并重置本地网关游标（切换网关账号时使用）
  delivery web-logout         删除旧版残留在本机数据目录的个人 Web 会话凭据（feishu-web.json）
  status                      最近 24 小时的派单、作业，以及重试中/失败的事件和飞书写入
  console [--rotate]          打印控制台登录链接（--rotate 作废旧链接）；常驻进程运行时可用
  command <名称> [JSON|--help] 执行命令或查看参数 schema，如 pa command context.item_create --help
  job <名称>                  立即执行 config.yaml 里定义的 agent 作业
  ask [--new] <文字>          让 superagent 处理一句话并打印回复（--new 开启新会话）
  publish-doc <file.md>       把 Markdown 发布到知识库（LLM Wiki 源文档或飞书文档；--title 标题，--parent 分类或节点名）
  guard-check <profile> -- <lark-cli 参数…>   查看守卫对一条命令的判定
`;

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return void process.stdout.write(USAGE);

  if (cmd === "setup") {
    if (rest[0] === "migrate-dbs") {
      const { values } = parseArgs({
        args: rest.slice(1),
        options: {
          help: { type: "boolean", short: "h" },
          config: { type: "string", short: "c" },
          "export-card-keys": { type: "boolean" },
          json: { type: "boolean" },
        },
        strict: true,
      });
      if (values.help) {
        console.log(`用法：bin/pa setup migrate-dbs [选项]

将旧版单库 state.db 幂等、fail-closed 拆分为 avatar.db / workflow.db / context.db（保留原库与 state.db.bak.<ts> 备份）。

选项：
  -c, --config <path>    指定 config.yaml 路径（默认 $PA_CONFIG 或 apps/avatar/config.yaml）
  --export-card-keys     将 card.msg.ctx-* 一并复制到 context.db（供日后独立运行 packages/context）
  --json                 输出 JSON 报告`);
        return;
      }
      const cfg = loadConfig(values.config ? path.resolve(expandHome(values.config)) : undefined);
      const report = migrateStateDbToThreeDbs(cfg.dataDir, { exportCardKeys: Boolean(values["export-card-keys"]) });
      if (values.json) {
        console.log(JSON.stringify({ ok: true, data: report }, null, 2));
        return;
      }
      if (report.status === "skipped_fresh") {
        console.log(`ℹ️  未发现旧版 state.db，全新安装无需迁移（数据目录：${report.dataDir}）`);
      } else if (report.status === "skipped_done") {
        console.log(`✅ 三库迁移已完成（标记：${report.marker}），跳过重复执行`);
      } else {
        const c = report.counts!;
        console.log(
          `✅ 拆库迁移完成（数据目录：${report.dataDir}）\n` +
            `备份文件：${report.backupFile}\n` +
            `work：${c.sourceWork} → avatar(${c.avatarWork}) + workflow(${c.workflowWork}) + context(${c.contextWork}) + ctx_effect(${c.contextEffects})\n` +
            `steps：${c.sourceSteps} → avatar(${c.avatarSteps}) + workflow(${c.workflowSteps}) · usage_records(${c.usageRecords})\n` +
            `audit：${c.sourceAudit} → avatar(${c.avatarAudit}) + workflow(${c.workflowAudit}) + context(${c.contextAudit})\n` +
            `ctx_* 领域表：${c.ctxDomainTables.length} 张` +
            (c.remappedLegacyPwKeys ? ` · 旧 v1 pw 键重映射：${c.remappedLegacyPwKeys}` : "") +
            (c.exportedCardKeys ? ` · 导出卡片键：${c.exportedCardKeys}` : "") +
            `\n提示：原 state.db 与备份已保留，观察稳定后可手动清理。`,
        );
      }
      return;
    }
    if (rest[0] === "repair") {
      const { values } = parseArgs({
        args: rest.slice(1),
        options: {
          help: { type: "boolean", short: "h" },
          config: { type: "string" },
        },
        allowPositionals: false,
      });
      if (values.help) {
        console.log(`用法：pa setup repair [--config <config.yaml>]

将旧版 v1 或半迁移的 config.yaml 一键保注释迁移到 config_version: 2（原文件备份为 .bak）。`);
        return;
      }
      runPaConfigRepair({ configPath: values.config });
      return;
    }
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
    const createMigratedApp = (c: Parameters<typeof createApp>[0]) => {
      migrateStateDbToThreeDbs(c.dataDir);
      return createApp(c);
    };
    await runPaSetup({
      configPath: values.config,
      gatewayConfig: values["gateway-config"],
      noStart: values["no-start"],
      yes: values.yes,
      deps: { createApp: createMigratedApp },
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
    const createMigratedApp = (c: Parameters<typeof createApp>[0]) => {
      migrateStateDbToThreeDbs(c.dataDir);
      return createApp(c);
    };
    await runPaUp({
      configPath: values.config,
      gatewayConfig: values["gateway-config"],
      deps: { createApp: createMigratedApp },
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
    const createMigratedApp = (c: Parameters<typeof createApp>[0]) => {
      migrateStateDbToThreeDbs(c.dataDir);
      return createApp(c);
    };
    await runPaDown({
      configPath: values.config,
      gatewayConfig: values["gateway-config"],
      deps: { createApp: createMigratedApp },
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
    const res = await stopPaDaemon({
      dataDir: cfg.dataDir,
      cliFile,
      // 超时强杀后：acpx 持久会话由脱离的 owner 执行，进程组清理覆盖不到，并发退役（cancel + sessions close）
      retireSessions: acpxStepSessionRetirer(cfg),
    });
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

    let app: App | undefined;
    try {
      // 在打开三库前执行 fail-closed 自动拆库检查（跳过自身已持有的前台锁）
      migrateStateDbToThreeDbs(cfg.dataDir, { isLockHeld: () => false });
      app = createApp(cfg);
      await runDaemon(app, { watchParentDeath: !!values._supervised });
    } finally {
      app?.close();
      await fgLock?.release();
    }
    return;
  }

  const cfg = loadConfig();
  migrateStateDbToThreeDbs(cfg.dataDir);
  const app = createApp(cfg);
  try {
    // 优先分发给各域注册的 CLI 子命令（如 context / kb / delivery）
    const domainCli = app.cli.get(cmd);
    if (domainCli) {
      await domainCli(rest);
      return;
    }

    switch (cmd) {
      case "doctor":
        return await doctor(app);
      case "init": {
        const notes = await initApp(app);
        const kbSum = app.sync.kbSummary();
        const kbCfg = cfg.context.kb;
        const kbInfo = !cfg.context.enabled || !kbCfg.enabled
          ? "已关闭"
          : kbCfg.provider === "llm_wiki"
            ? `LLM Wiki（${kbCfg.llm_wiki.url} · 项目 ${kbSum.llmWikiProjectName || kbCfg.llm_wiki.project}）`
            : kbSum.rootToken
              ? `${kbSum.spaceId}（我的文档库 / 根节点 ${kbSum.rootToken}）`
              : (kbSum.spaceId ?? "未初始化");
        console.log(`✅ 初始化完成\n主人 open_id：${cfg.owner.open_id}\n知识库：${kbInfo}`);
        for (const line of notes) console.log(line);
        return;
      }
      case "status":
        return void console.log(statusText(app.ledger, app.stores));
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
        if (cfg.context.kb.provider === "llm_wiki" || values.parent) {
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
  } finally {
    app.close();
  }
}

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

async function doctor(app: App): Promise<void> {
  const report = await runDoctor(app);
  console.log(formatReport(report));
  if (!report.ready) process.exitCode = 1;
}

main().catch((e) => {
  if (e instanceof SetupCancelledError) {
    if (!e.reported) console.log(`\n${e.message}`);
    process.exit(130);
  }
  if (e instanceof ConfigMigrationError || e instanceof DbMigrationError) {
    console.error(`错误：${e.message}`);
    process.exit(e.exitCode);
  }
  console.error(`错误：${errMsg(e)}`);
  process.exit(1);
});
