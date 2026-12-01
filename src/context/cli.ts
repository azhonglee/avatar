import fs from "node:fs";
import { parseArgs } from "node:util";
import type { App } from "../app.ts";
import { errMsg } from "../util.ts";
import type { KnowledgeBase } from "./kb.ts";
import {
  createGatewayClientForConfig,
  formatTokenSourceLabel,
  legacyPersonalWebArtifacts,
  resolveGatewayClientConfig,
  unbindPersonalWebAccount,
  verifyGatewayOwnerForWorkspace,
} from "./personal-web.ts";
import { runPersonalWebSetup, type SetupTokenOrigin } from "./personal-web-setup.ts";
import type { ContextApi } from "./index.ts";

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

function hasHelpFlag(args: string[], valueOpts?: Set<string>): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") return false;
    if (a === "--help" || a === "-h") return true;
    if (valueOpts?.has(a)) i++;
  }
  return false;
}

export async function runContextCli(app: App, ctx: ContextApi | undefined, rest: string[]): Promise<void> {
  const [sub, ...more] = rest;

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

export async function runKbCli(app: App, kb: KnowledgeBase, rest: string[]): Promise<void> {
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
    const health = await kb.llmWiki.health();
    const projects = health.enabled && (health.authConfigured || health.allowUnauthenticated) ? await kb.llmWiki.projects() : [];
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
    const res = await kb.llmWiki.search(q, {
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
    const res = await kb.llmWiki.readFile(p, { project: values.project });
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
    const res = await kb.llmWiki.files({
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
    const res = await kb.llmWiki.graph({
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
    const res = await kb.llmWiki.rescan(values.project);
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
