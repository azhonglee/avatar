import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { parseArgs } from "node:util";
import { defaultContextConfigPath, loadContextConfig } from "./config.ts";
import { ContextCommandError, type ContextRouteDef } from "./core/ports.ts";
import { CONTEXT_PKG_ROOT, errMsg, expandHome, setLogToStderr } from "./core/util.ts";
import { getContextKb } from "./kb.ts";
import { createContextRuntime } from "./runtime.ts";

function usage(): string {
  return `用法：context <命令> [选项]

工作上下文与知识库独立 CLI（支持 --json 与内聚 Web 看板 serve，零网关 / 零工作流依赖）

命令：
  init [--config <path>]                  生成最小 context.yaml 模板
  cycle                                   执行一次采集 → 理解 → 视图刷新周期
  today                                   查看「今天」工作上下文摘要
  projects [--q <text>] [--all]           列出项目
  items [--status <s|all>] [--q <text>] [--project <p>]
                                          列出事项
  drafts                                  列出待确认与近期草稿
  kb status|search <q>|sync [--project <p>]
                                          查看/检索/同步知识库
  query <overview|projects|project|items|knowledge|updates|people|convs|drafts> [target] [--q <text>]
                                          只读查询工作图谱
  digest [morning|evening]                生成晨间/收尾摘要文本
  serve [--host 127.0.0.1] [--port 7880]  启动独立工作上下文 Web 看板与 Loopback HTTP API

全局选项：
  -c, --config <path>   指定配置文件路径（默认 CONTEXT_CONFIG 或包目录 context.yaml）
  --json                输出机器可读 JSON 信封（{ ok, data | error }）
  -h, --help            显示帮助`;
}

function stripBrackets(h: string): string {
  return h.trim().replace(/^\[|\]$/g, "");
}

function formatUrlHost(h: string): string {
  const bare = stripBrackets(h);
  return bare.includes(":") ? `[${bare}]` : bare;
}

function isLoopbackHost(h: string): boolean {
  const bare = stripBrackets(h).toLowerCase();
  return bare === "127.0.0.1" || bare === "localhost" || bare === "::1";
}

function isLoopbackHostHeader(header: string | undefined): boolean {
  if (!header) return false;
  try {
    const u = new URL(`http://${header.trim()}`);
    if (u.username || u.password || u.pathname !== "/" || u.search || u.hash) return false;
    return isLoopbackHost(u.hostname);
  } catch {
    return false;
  }
}

function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function safeNext(raw: string | null): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || raw.startsWith("/\\") || /[\x00-\x1f\x7f]/.test(raw)) return "/";
  try {
    const u = new URL(raw, "http://local.invalid");
    return u.origin === "http://local.invalid" ? `${u.pathname}${u.search}${u.hash}` : "/";
  } catch {
    return "/";
  }
}

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ContextCommandError("invalid", "路径 URL 编码无效");
  }
}

async function dispatchRoute(
  routes: ContextRouteDef[],
  method: string,
  url: URL,
  readJson: () => Promise<Record<string, unknown>>,
): Promise<{ status?: number; body: unknown } | undefined> {
  const rel = url.pathname.replace(/^\/api\/?/, "");
  const seg = rel ? rel.split("/").filter(Boolean).map(decodeSegment) : [];
  const prefix = seg[0] ?? "";
  const upper = method.toUpperCase();
  for (const r of routes) {
    if ((r.method === upper || r.method === "*") && r.prefix === prefix) {
      const out = await r.handler({ method: upper, seg, url, readJson });
      if (out !== undefined) return out;
    }
  }
  return undefined;
}

class PayloadTooLargeError extends ContextCommandError {
  constructor() {
    super("invalid", "请求体过大");
  }
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 256 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    let settled = false;
    const chunks: Buffer[] = [];
    const doneOk = (v: unknown) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const doneErr = (e: unknown) => {
      if (settled) return;
      settled = true;
      reject(e);
    };
    req.on("data", (c: Buffer) => {
      if (settled) return;
      bytes += c.length;
      if (bytes > maxBytes) {
        req.pause();
        doneErr(new PayloadTooLargeError());
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return doneOk({});
      try {
        doneOk(JSON.parse(raw));
      } catch {
        doneErr(new ContextCommandError("invalid", "请求体不是合法 JSON"));
      }
    });
    req.on("error", doneErr);
    req.on("aborted", () => doneErr(new ContextCommandError("invalid", "请求连接已中断")));
  });
}

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
};

function isSameOrigin(req: http.IncomingMessage): boolean {
  const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
  if (!origin) return true;
  const host = typeof req.headers.host === "string" ? req.headers.host.trim() : "";
  if (!host) return false;
  try {
    const u = new URL(origin);
    return (u.protocol === "http:" || u.protocol === "https:") && u.host === host;
  } catch {
    return false;
  }
}

function isWriteMethod(method: string): boolean {
  const upper = method.toUpperCase();
  return upper !== "GET" && upper !== "HEAD" && upper !== "OPTIONS";
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
};

function printOut(asJson: boolean, data: unknown, human: string): void {
  if (asJson) process.stdout.write(JSON.stringify({ ok: true, data }, null, 2) + "\n");
  else if (human) process.stdout.write(human.endsWith("\n") ? human : `${human}\n`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (!argv.length || argv[0] === "help" || argv[0] === "--help" || argv[0] === "-h") {
    process.stdout.write(usage() + "\n");
    return;
  }

  const parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: {
      config: { type: "string", short: "c" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      q: { type: "string" },
      all: { type: "boolean", default: false },
      status: { type: "string" },
      project: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      days: { type: "string" },
      limit: { type: "string" },
    },
  });

  const asJson = Boolean(parsed.values.json);
  if (asJson) setLogToStderr(true);
  if (parsed.values.help) {
    process.stdout.write(usage() + "\n");
    return;
  }

  const [cmd, ...rest] = parsed.positionals;
  const cfgPath =
    typeof parsed.values.config === "string" && parsed.values.config.trim()
      ? path.resolve(expandHome(parsed.values.config.trim()))
      : defaultContextConfigPath();

  try {
    if (cmd === "init") {
      if (fs.existsSync(cfgPath)) {
        printOut(asJson, { configFile: cfgPath, status: "reused" }, `配置文件已存在：${cfgPath}`);
        return;
      }
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
      const tpl = fs.readFileSync(path.join(CONTEXT_PKG_ROOT, "context.example.yaml"), "utf8");
      fs.writeFileSync(cfgPath, tpl, { encoding: "utf8", mode: 0o600 });
      printOut(asJson, { configFile: cfgPath, status: "created" }, `已生成配置文件：${cfgPath}`);
      return;
    }

    const cfg = loadContextConfig(cfgPath, { required: typeof parsed.values.config === "string" ? true : undefined });
    let dynamicConsoleBase = "";
    const rt = createContextRuntime({
      cfg,
      ...(cmd === "serve" ? { consoleUrl: () => ({ consoleBase: dynamicConsoleBase }) } : {}),
    });
    try {
      const requireApi = () => {
        if (!rt.api || !rt.service) throw new ContextCommandError("unavailable", "工作上下文未启用（context.enabled = false）");
        return { api: rt.api, service: rt.service };
      };

      switch (cmd) {
        case "cycle": {
          const { service } = requireApi();
          const report = await service.cycle("manual:cycle", new AbortController().signal);
          await rt.flushEffects();
          const collected = report.sources.reduce((sum, s) => sum + s.count, 0);
          printOut(asJson, report, `采集周期完成：新观测 ${collected}，新建事项 ${report.created}，关闭 ${report.closed}`);
          return;
        }
        case "today": {
          const { api } = requireApi();
          const data = api.today();
          const text = `今天：关注事项 ${data.focus.length}，待确认冲突 ${data.conflicts.length}，待发草稿 ${data.drafts.length}，会议 ${data.meetings.length}`;
          printOut(asJson, data, text);
          return;
        }
        case "projects": {
          const { api } = requireApi();
          const q = typeof parsed.values.q === "string" ? parsed.values.q.trim().toLowerCase() : "";
          const list = api
            .projects({ legacy: Boolean(parsed.values.all) })
            .filter((p) => !q || p.name.toLowerCase().includes(q) || (p.description ?? "").toLowerCase().includes(q));
          const text = list.length ? list.map((p) => `${p.id}\t${p.health}\t${p.name}`).join("\n") : "暂无项目";
          printOut(asJson, { items: list }, text);
          return;
        }
        case "items": {
          const { api } = requireApi();
          const status = typeof parsed.values.status === "string" ? parsed.values.status.trim() : "open";
          const q = typeof parsed.values.q === "string" ? parsed.values.q.trim() : undefined;
          const project = typeof parsed.values.project === "string" ? parsed.values.project.trim() : undefined;
          const list = api.items({ status: status === "all" ? undefined : status, q, project });
          const text = list.length ? list.map((it) => `${it.id}\t[${it.status}]\t${it.priority}\t${it.title}`).join("\n") : "暂无事项";
          printOut(asJson, { items: list }, text);
          return;
        }
        case "drafts": {
          const { api } = requireApi();
          const list = api.drafts();
          const text = list.length ? list.map((d) => `${d.id}\t[${d.status}]\t${d.kind}\t${d.target_label}`).join("\n") : "暂无草稿";
          printOut(asJson, { items: list }, text);
          return;
        }
        case "kb": {
          const sub = rest[0] ?? "status";
          if (sub === "status") {
            const summary = rt.provider?.kbSummary?.() ?? { initialized: false, enabled: false, provider: cfg.context.kb.provider };
            printOut(asJson, summary, `知识库：${summary.enabled ? `${summary.provider}（${summary.initialized ? "已就绪" : "未初始化"}）` : "未启用"}`);
            return;
          }
          const kb = getContextKb(rt.host);
          if (!kb) throw new ContextCommandError("unavailable", "知识库未初始化");
          if (sub === "search") {
            const q = rest.slice(1).join(" ").trim();
            if (!q) throw new ContextCommandError("invalid", "请提供检索关键词");
            const limit = parsed.values.limit ? Number(parsed.values.limit) : undefined;
            const res = await kb.searchForAccess(
              { channel: "cli", actorId: "owner" },
              q,
              { topK: limit && Number.isFinite(limit) && limit > 0 ? limit : 8 },
            );
            printOut(asJson, res, res.text || "（无命中）");
            return;
          }
          if (sub === "sync") {
            const project = typeof parsed.values.project === "string" ? parsed.values.project : undefined;
            const res = await rt.execCommand("kb.sync", project ? { project } : {});
            printOut(asJson, res, res.message);
            return;
          }
          throw new ContextCommandError("invalid", `未知 kb 子命令：${sub}`);
        }
        case "query": {
          const { api } = requireApi();
          const kind = (rest[0] ?? "overview") as Parameters<typeof api.query>[0]["kind"];
          const key = rest[1];
          const res = api.query({
            kind,
            key,
            q: typeof parsed.values.q === "string" ? parsed.values.q : undefined,
            project: typeof parsed.values.project === "string" ? parsed.values.project : undefined,
            status: typeof parsed.values.status === "string" ? parsed.values.status : undefined,
            legacy: Boolean(parsed.values.all),
            days: parsed.values.days ? Number(parsed.values.days) : undefined,
            limit: parsed.values.limit ? Number(parsed.values.limit) : undefined,
          });
          printOut(asJson, res, res.text);
          return;
        }
        case "digest": {
          const { service } = requireApi();
          const mode = rest[0] === "evening" ? "evening" : "morning";
          const text = service.digestText(mode);
          printOut(asJson, { mode, text }, text);
          return;
        }
        case "serve": {
          const rawHost = typeof parsed.values.host === "string" && parsed.values.host.trim() ? parsed.values.host.trim() : cfg.server.host || "127.0.0.1";
          const host = stripBrackets(rawHost);
          if (!isLoopbackHost(host)) {
            throw new ContextCommandError("invalid", `出于安全要求，context serve 仅允许监听回环地址（127.0.0.1 / localhost / ::1），拒绝：${rawHost}`);
          }
          const port = parsed.values.port !== undefined ? Number(parsed.values.port) : cfg.server.port;
          if (!Number.isInteger(port) || port < 0 || port > 65535) {
            throw new ContextCommandError("invalid", `无效端口：${String(parsed.values.port ?? cfg.server.port)}`);
          }
          const envToken = process.env.CONTEXT_HTTP_TOKEN?.trim();
          let token = envToken || rt.db.get("server.token")?.trim() || "";
          const tokenSource: "env" | "kv" | "generated" = envToken ? "env" : token ? "kv" : "generated";
          if (!token) {
            token = randomBytes(32).toString("hex");
            rt.db.set("server.token", token);
          }
          const sessionSig = createHmac("sha256", token).update("context-session").digest("base64url");
          const distDir = path.join(CONTEXT_PKG_ROOT, "web", "dist");
          const version = (JSON.parse(fs.readFileSync(path.join(CONTEXT_PKG_ROOT, "package.json"), "utf8")) as { version?: string }).version ?? "0.1.0";

          const isAuthed = (req: http.IncomingMessage): boolean => {
            const auth = req.headers.authorization;
            if (auth && safeEq(auth, `Bearer ${token}`)) return true;
            const ck = parseCookies(req.headers.cookie).ctx_session;
            return Boolean(ck && safeEq(ck, sessionSig));
          };

          let boundOrigin = `http://${formatUrlHost(host)}:${port}`;
          dynamicConsoleBase = boundOrigin;
          const sseClients = new Set<http.ServerResponse>();
          const broadcastSse = (payload: string) => {
            for (const c of [...sseClients]) {
              if (c.destroyed || c.writableEnded) {
                sseClients.delete(c);
                continue;
              }
              try {
                c.write(payload);
              } catch {
                sseClients.delete(c);
                try {
                  c.destroy();
                } catch {
                  // ignore
                }
              }
            }
          };
          const server = http.createServer(async (req, res) => {
            const sendJson = (status: number, body: unknown, closeAfter = false) => {
              if (res.destroyed || res.writableEnded) return;
              if (res.headersSent) {
                try {
                  res.end();
                } catch {
                  // ignore
                }
                if (closeAfter) req.destroy();
                return;
              }
              const headers: Record<string, string> = {
                "Content-Type": "application/json; charset=utf-8",
                "Cache-Control": "no-store",
                ...SECURITY_HEADERS,
              };
              if (closeAfter) headers.Connection = "close";
              res.writeHead(status, headers);
              res.end(JSON.stringify(body), () => {
                if (closeAfter) req.destroy();
              });
            };
            try {
              if (!isLoopbackHostHeader(req.headers.host)) {
                return sendJson(403, { error: { code: "forbidden", message: "拒绝非回环 Host 请求头" } });
              }
              const method = (req.method ?? "GET").toUpperCase();
              const url = new URL(req.url ?? "/", boundOrigin);

              if (method === "GET" && url.pathname === "/login") {
                const tk = url.searchParams.get("token") ?? "";
                if (!tk || !safeEq(tk, token)) {
                  return sendJson(401, { error: { code: "unauthorized", message: "登录令牌无效" } });
                }
                const next = safeNext(url.searchParams.get("next"));
                res.writeHead(302, {
                  Location: next,
                  "Set-Cookie": `ctx_session=${sessionSig}; HttpOnly; SameSite=Lax; Path=/`,
                  "Cache-Control": "no-store",
                  ...SECURITY_HEADERS,
                });
                res.end();
                return;
              }
              if (method === "POST" && url.pathname === "/logout") {
                if (!isSameOrigin(req)) return sendJson(403, { error: { code: "forbidden", message: "拒绝跨源 Origin 请求" } });
                res.writeHead(200, {
                  "Content-Type": "application/json; charset=utf-8",
                  "Set-Cookie": "ctx_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0",
                  "Cache-Control": "no-store",
                  ...SECURITY_HEADERS,
                });
                res.end('{"ok":true}');
                return;
              }

              if (url.pathname.startsWith("/api/") || url.pathname === "/health") {
                if (!isAuthed(req)) {
                  return sendJson(401, { error: { code: "unauthorized", message: "缺少或无效的鉴权令牌" } });
                }
                if (isWriteMethod(method)) {
                  if (!isSameOrigin(req)) {
                    return sendJson(403, { error: { code: "forbidden", message: "拒绝跨源 Origin 请求" } });
                  }
                  const ct = typeof req.headers["content-type"] === "string" ? req.headers["content-type"].trim().toLowerCase() : "";
                  if (!ct.startsWith("application/json")) {
                    return sendJson(415, { error: { code: "invalid", message: "写请求 Content-Type 必须为 application/json" } });
                  }
                }
                if (method === "GET" && url.pathname === "/health") {
                  return sendJson(200, { ok: true, status: "ok", contextEnabled: cfg.context.enabled });
                }
                if (method === "GET" && url.pathname === "/api/meta") {
                  const defaultHarness = cfg.context.harness || cfg.roles.brain;
                  return sendJson(200, {
                    version,
                    owner: { open_id: cfg.owner.open_id, timezone: cfg.owner.timezone },
                    harnesses: Object.keys(cfg.harnesses),
                    roles: { brain: cfg.roles.brain, reviewer: cfg.roles.reviewer ?? cfg.roles.brain, default_harness: defaultHarness },
                    repos: [],
                    providers: [],
                    features: {
                      cards: cfg.cards.enabled,
                      delivery: false,
                      usage: false,
                      settings: false,
                      doctor: false,
                      context: cfg.context.enabled,
                    },
                    delivery_capabilities: rt.host.sync.deliveryCapabilities(),
                    lark_web: cfg.lark_web,
                  });
                }
                if (method === "GET" && url.pathname === "/api/events") {
                  res.writeHead(200, {
                    "Content-Type": "text/event-stream; charset=utf-8",
                    "Cache-Control": "no-cache, no-store",
                    Connection: "keep-alive",
                    ...SECURITY_HEADERS,
                  });
                  res.write(`data: ${JSON.stringify({ type: "ping", at: Date.now() })}\n\n`);
                  sseClients.add(res);
                  const drop = () => sseClients.delete(res);
                  req.on("close", drop);
                  res.on("error", drop);
                  return;
                }
                if (method === "POST" && url.pathname.startsWith("/api/commands/")) {
                  const name = decodeSegment(url.pathname.slice("/api/commands/".length));
                  const body = (await readJsonBody(req)) as { args?: unknown } | undefined;
                  const result = await rt.execCommand(name, body && typeof body === "object" && "args" in body ? body.args : body, { source: "web" });
                  return sendJson(200, result);
                }
                const matched = await dispatchRoute(rt.routes, method, url, async () => {
                  const body = await readJsonBody(req);
                  if (!body || typeof body !== "object" || Array.isArray(body)) {
                    throw new ContextCommandError("invalid", "请求体必须为 JSON 对象");
                  }
                  return body as Record<string, unknown>;
                });
                if (matched) {
                  return sendJson(matched.status ?? 200, matched.body);
                }
                return sendJson(404, { error: { code: "not_found", message: "未找到 API 路由" } });
              }

              // 静态托管 packages/context/web/dist（支持 GET/HEAD、URL 解码、realpath 防软链逃逸与流错误处理）
              if ((method === "GET" || method === "HEAD") && fs.existsSync(distDir)) {
                const realDist = fs.realpathSync(distDir);
                const decodedSegs = url.pathname.split("/").filter(Boolean).map(decodeSegment);
                const reqRel = decodedSegs.length ? path.join(...decodedSegs) : "index.html";
                const candidate = path.resolve(realDist, reqRel);
                let filePath: string | undefined;
                if (candidate.startsWith(realDist + path.sep) && fs.existsSync(candidate)) {
                  const realCand = fs.realpathSync(candidate);
                  if (realCand.startsWith(realDist + path.sep) && fs.statSync(realCand).isFile()) {
                    filePath = realCand;
                  }
                }
                if (!filePath) {
                  const fallback = path.join(realDist, "index.html");
                  if (fs.existsSync(fallback)) filePath = fallback;
                }
                if (filePath) {
                  const ext = path.extname(filePath);
                  const relServed = path.relative(realDist, filePath).split(path.sep).join("/");
                  const cacheControl =
                    ext === ".html"
                      ? "no-store"
                      : relServed.startsWith("assets/")
                        ? "public, max-age=31536000, immutable"
                        : "no-cache";
                  res.writeHead(200, {
                    "Content-Type": MIME[ext] ?? "application/octet-stream",
                    "Cache-Control": cacheControl,
                    ...SECURITY_HEADERS,
                  });
                  if (method === "HEAD") {
                    res.end();
                    return;
                  }
                  const stream = fs.createReadStream(filePath);
                  stream.on("error", () => {
                    if (!res.headersSent) sendJson(500, { error: { code: "internal", message: "读取静态资源失败" } });
                    else if (!res.destroyed) res.destroy();
                  });
                  stream.pipe(res);
                  return;
                }
              }
              return sendJson(404, { error: { code: "not_found", message: "未找到页面（可先运行 npm run build:web 构建独立看板）" } });
            } catch (e) {
              if (e instanceof PayloadTooLargeError) {
                return sendJson(413, { error: { code: "invalid", message: e.message } }, true);
              }
              if (e instanceof ContextCommandError) {
                const status =
                  e.code === "not_found"
                    ? 404
                    : e.code === "conflict"
                      ? 409
                      : e.code === "unavailable"
                        ? 501
                        : e.code === "forbidden"
                          ? 403
                          : e.code === "internal"
                            ? 500
                            : 400;
                return sendJson(status, { error: { code: e.code, message: e.message } });
              }
              sendJson(500, { error: { code: "internal", message: errMsg(e) } });
            }
          });

          await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(port, host, () => {
              const addr = server.address();
              const boundPort = typeof addr === "object" && addr ? addr.port : port;
              const boundHost = typeof addr === "object" && addr ? addr.address : host;
              boundOrigin = `http://${formatUrlHost(boundHost)}:${boundPort}`;
              dynamicConsoleBase = boundOrigin;
              resolve();
            });
          });

          let lastTs = rt.db.maxUpdated();
          const poll = setInterval(() => {
            if (!sseClients.size) return;
            try {
              const cur = rt.db.maxUpdated();
              if (cur > lastTs) {
                lastTs = cur;
                broadcastSse(`data: ${JSON.stringify({ type: "refresh" })}\n\n`);
              }
            } catch {
              // ignore transient poll error during shutdown
            }
          }, 1_500);
          poll.unref?.();
          const pingTimer = setInterval(() => {
            if (!sseClients.size) return;
            broadcastSse(`data: ${JSON.stringify({ type: "ping", at: Date.now() })}\n\n`);
          }, 15_000);
          pingTimer.unref?.();

          const svcHandle = rt.startServices();
          try {
            const authHint =
              tokenSource === "env"
                ? "Bearer 令牌来自环境变量 CONTEXT_HTTP_TOKEN"
                : "Bearer 令牌已持久化至 context.db 的 ctx_kv['server.token']（也可通过 CONTEXT_HTTP_TOKEN 指定）";
            printOut(asJson, { url: boundOrigin, auth: "bearer", tokenSource }, `context serve 已启动：${boundOrigin}（${authHint}）`);
            await new Promise<void>((resolve) => {
              const shutdown = () => {
                clearInterval(poll);
                clearInterval(pingTimer);
                for (const c of [...sseClients]) {
                  try {
                    c.end();
                  } catch {
                    // ignore
                  }
                }
                sseClients.clear();
                server.close(() => resolve());
              };
              process.once("SIGINT", shutdown);
              process.once("SIGTERM", shutdown);
            });
          } finally {
            clearInterval(poll);
            clearInterval(pingTimer);
            await svcHandle.stop();
          }
          return;
        }
        default:
          throw new ContextCommandError("invalid", `未知命令：${cmd}`);
      }
    } finally {
      rt.close();
    }
  } catch (e) {
    const code = e instanceof ContextCommandError ? e.code : "internal";
    const msg = errMsg(e);
    if (asJson) process.stdout.write(JSON.stringify({ ok: false, error: { code, message: msg } }, null, 2) + "\n");
    else process.stderr.write(`错误：${msg}\n`);
    process.exitCode = 1;
  }
}

void main();
