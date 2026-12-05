import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { parseArgs } from "node:util";
import { readDispatchDiffStat, readDispatchPatch } from "./attachments.ts";
import { defaultWorkflowConfigPath, loadWorkflowConfig } from "./config.ts";
import { errMsg, expandHome, setLogToStderr, WORKFLOW_PKG_ROOT } from "./core/util.ts";
import { buildDeliveryLifecycleEvent, deliveryStatusOfLedger } from "./delivery.ts";
import type { DispatchPayload } from "./dispatch.ts";
import { createWorkflowRuntime } from "./index.ts";
import { WorkflowCommandError, type WorkflowCommandName } from "./types.ts";

function usage(): string {
  return `用法：workflow <命令> [选项]

Headless 任务交付工作流 CLI（零飞书依赖，支持 --json 结构化输出）

命令：
  init [--config <path>]                              生成最小 workflow.yaml 配置模板
  create <summary> [--repo <r>] [--harness <h>] [--desc <d>] [--ref <ref>] [--dev] [--run]
                                                      创建派单（加 --run 立即执行至终态）
  run                                                 执行队列中所有待处理的 dispatch / delivery
  ls [--limit <n>] [--state <s>]                      列出派单与交付状态
  show <dispatchId>                                   查看派单详情、步骤与 outbox
  diff <dispatchId> [--stat]                          查看派单相对基线的 git diff
  log <dispatchId> [--step <name>]                    查看派单步骤日志
  retry <dispatchId> [--run]                          重试已结束的派单
  rework <dispatchId> --feedback <text> [--run]       带意见返工
  cancel <dispatchId>                                 取消进行中的派单
  switch-harness <dispatchId> --harness <h> [--run]   换执行者重试
  release-session <dispatchId>                        人工确认残留执行者会话已结束
  send-patch <dispatchId>                             生成 .patch 补丁附件
  pr <dispatchId> [--title <t>] [--draft] [--no-draft] [--run]
                                                      推送分支并创建 PR / MR
  merge <dispatchId> [--target <branch>] [--run]      快进合并到本地分支
  discard <dispatchId> [--run]                        放弃派单（按保留期延迟清理）
  restore <dispatchId> [--run]                        恢复保留期内已放弃的派单
  serve [--host 127.0.0.1] [--port 0]                 前台常驻引擎 + Loopback HTTP API

全局选项：
  -c, --config <path>   指定配置文件路径（默认 WORKFLOW_CONFIG 或包目录 workflow.yaml）
  --json                输出机器可读 JSON 信封（{ ok, data | error }）
  -h, --help            显示帮助`;
}

function printOut(asJson: boolean, data: unknown, human: string): void {
  if (asJson) process.stdout.write(JSON.stringify({ ok: true, data }, null, 2) + "\n");
  else if (human) process.stdout.write(human.endsWith("\n") ? human : `${human}\n`);
}

function stripBrackets(host: string): string {
  return host.trim().replace(/^\[|\]$/g, "");
}

function formatUrlHost(host: string): string {
  const bare = stripBrackets(host);
  return bare.includes(":") ? `[${bare}]` : bare;
}

function isLoopbackHost(host: string): boolean {
  const h = stripBrackets(host).toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

function isLoopbackHostHeader(header: string | undefined): boolean {
  if (!header) return false;
  try {
    const parsed = new URL(`http://${header.trim()}`);
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) return false;
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

function decodePathParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new WorkflowCommandError("invalid", "路径 URL 编码无效");
  }
}

class PayloadTooLargeError extends WorkflowCommandError {
  constructor() {
    super("invalid", "请求体过大");
  }
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 256 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    let settled = false;
    const chunks: Buffer[] = [];
    const finishResolve = (v: unknown) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const finishReject = (e: unknown) => {
      if (settled) return;
      settled = true;
      reject(e);
    };
    req.on("data", (c: Buffer) => {
      if (settled) return;
      bytes += c.length;
      if (bytes > maxBytes) {
        req.pause();
        finishReject(new PayloadTooLargeError());
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return finishResolve({});
      try {
        finishResolve(JSON.parse(raw));
      } catch {
        finishReject(new WorkflowCommandError("invalid", "请求体不是合法 JSON"));
      }
    });
    req.on("error", (e) => finishReject(e));
    req.on("aborted", () => finishReject(new WorkflowCommandError("invalid", "请求连接已中断")));
  });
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
      repo: { type: "string" },
      harness: { type: "string" },
      desc: { type: "string" },
      ref: { type: "string" },
      dev: { type: "boolean", default: false },
      run: { type: "boolean", default: false },
      limit: { type: "string" },
      state: { type: "string" },
      stat: { type: "boolean", default: false },
      step: { type: "string" },
      feedback: { type: "string" },
      title: { type: "string" },
      draft: { type: "boolean" },
      "no-draft": { type: "boolean" },
      target: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
    },
  });

  const asJson = Boolean(parsed.values.json);
  if (asJson) setLogToStderr(true);
  if (parsed.values.help) {
    process.stdout.write(usage() + "\n");
    return;
  }

  const [cmd, ...rest] = parsed.positionals;
  const cfgPath = typeof parsed.values.config === "string" && parsed.values.config.trim()
    ? path.resolve(expandHome(parsed.values.config.trim()))
    : defaultWorkflowConfigPath();

  try {
    if (cmd === "init") {
      if (fs.existsSync(cfgPath)) {
        printOut(asJson, { configFile: cfgPath, status: "reused" }, `配置文件已存在：${cfgPath}`);
        return;
      }
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
      const tpl = fs.readFileSync(path.join(WORKFLOW_PKG_ROOT, "workflow.example.yaml"), "utf8");
      fs.writeFileSync(cfgPath, tpl, { encoding: "utf8", mode: 0o600 });
      printOut(asJson, { configFile: cfgPath, status: "created" }, `已生成配置文件：${cfgPath}`);
      return;
    }

    const cfg = loadWorkflowConfig(cfgPath, { required: typeof parsed.values.config === "string" ? true : undefined });
    const events: Array<Record<string, unknown>> = [];
    const rt = createWorkflowRuntime({
      cfg,
      sink: {
        notify: (ev) => {
          events.push({ type: "notify", ...ev });
          if (!asJson) process.stderr.write(`${ev.markdown}\n`);
        },
        sendFile: (ev) => {
          events.push({ type: "file", ...ev });
          if (!asJson) process.stderr.write(`[artifact] ${ev.relPath}\n`);
        },
      },
    });
    const ledger = rt.db.ledgerPort();

    const maybeDrain = async (kinds: Array<"dispatch" | "delivery">) => {
      if (parsed.values.run) await rt.engine.drain(kinds);
    };

    try {
      switch (cmd) {
        case "create": {
          const summary = rest.join(" ").trim();
          const res = await rt.execCommand("dispatch.create", {
            summary,
            description: typeof parsed.values.desc === "string" ? parsed.values.desc : undefined,
            repo: typeof parsed.values.repo === "string" ? parsed.values.repo : undefined,
            harness: typeof parsed.values.harness === "string" ? parsed.values.harness : undefined,
            ref: typeof parsed.values.ref === "string" ? parsed.values.ref : undefined,
            task_kind: parsed.values.dev ? "dev" : "general",
          });
          await maybeDrain(["dispatch"]);
          const item = res.target ? ledger.get<DispatchPayload>(res.target) : undefined;
          printOut(
            asJson,
            { result: res, dispatch: item, lifecycle: res.target ? buildDeliveryLifecycleEvent(ledger, res.target) : undefined, events },
            `${res.message}（ID: ${res.target ?? ""}${item ? `，状态: ${item.state}` : ""}）`,
          );
          break;
        }
        case "run": {
          await rt.engine.drain(["dispatch", "delivery"]);
          const recent = ledger.list<DispatchPayload>({ kinds: ["dispatch"], limit: 20 });
          printOut(
            asJson,
            { dispatches: recent.map((w) => buildDeliveryLifecycleEvent(ledger, w.id)), events },
            `已排空工作流队列（最近派单 ${recent.length} 条，投递事件 ${events.length} 条）`,
          );
          break;
        }
        case "ls": {
          const limit = parsed.values.limit ? Number(parsed.values.limit) : 20;
          const states = typeof parsed.values.state === "string" && parsed.values.state.trim() ? [parsed.values.state.trim()] : undefined;
          const items = ledger.list<DispatchPayload>({ kinds: ["dispatch"], states, limit: Number.isFinite(limit) ? limit : 20 });
          const rows = items.map((w) => {
            const del = deliveryStatusOfLedger(ledger, w.id);
            return {
              id: w.id,
              ref: w.ref,
              state: w.state,
              reason: w.reason,
              delivery: del.status,
              deliveryUrl: del.url,
              harness: w.payload.harness ?? "",
              branch: w.payload.branch ?? "",
              summary: w.payload.summary ?? "",
              updated: w.updated,
            };
          });
          const text = rows.length
            ? rows.map((r) => `${r.id}\t${r.state}\t${r.delivery}\t${r.branch || "-"}\t${r.summary}`).join("\n")
            : "暂无派单记录";
          printOut(asJson, { items: rows }, text);
          break;
        }
        case "show": {
          const id = rest[0] ?? "";
          const w = ledger.get<DispatchPayload>(id);
          if (!w || w.kind !== "dispatch") throw new WorkflowCommandError("not_found", `没有这项派单：${id}`);
          const data = {
            dispatch: w,
            lifecycle: buildDeliveryLifecycleEvent(ledger, w.id),
            steps: rt.db.stepsOf(w.id),
            deliveries: ledger.list({ kinds: ["delivery"], ref: w.id, limit: 20 }),
            outbox: rt.db.allOutbox([w.id, `patch:${w.id}`]),
          };
          printOut(asJson, data, `${w.id} [${w.state}] ${w.payload.summary}\n分支：${w.payload.branch || "无"}\n目录：${w.payload.cwd || "无"}`);
          break;
        }
        case "diff": {
          const id = rest[0] ?? "";
          const w = ledger.get<DispatchPayload>(id);
          if (!w || w.kind !== "dispatch") throw new WorkflowCommandError("not_found", `没有这项派单：${id}`);
          const content = parsed.values.stat
            ? await readDispatchDiffStat(w.payload.cwd, w.payload.base)
            : await readDispatchPatch(w.payload.cwd, w.payload.base);
          printOut(asJson, { id: w.id, stat: Boolean(parsed.values.stat), diff: content }, content || "（无改动）");
          break;
        }
        case "log": {
          const id = rest[0] ?? "";
          const w = ledger.get<DispatchPayload>(id);
          if (!w || w.kind !== "dispatch") throw new WorkflowCommandError("not_found", `没有这项派单：${id}`);
          const stepFilter = typeof parsed.values.step === "string" ? parsed.values.step.trim() : "";
          const steps = rt.db.stepsOf(w.id).filter((s) => !stepFilter || s.name === stepFilter);
          const logs = steps.map((s) => ({
            id: s.id,
            name: s.name,
            harness: s.harness,
            status: s.status,
            summary: s.summary,
            logFile: s.log,
            content: s.log && fs.existsSync(s.log) ? fs.readFileSync(s.log, "utf8") : "",
          }));
          const text = logs.map((l) => `=== ${l.name} (${l.status}) ===\n${l.content || l.summary}`).join("\n\n");
          printOut(asJson, { id: w.id, steps: logs }, text || "（无步骤日志）");
          break;
        }
        case "retry": {
          const res = await rt.execCommand("dispatch.retry", { id: rest[0] ?? "" });
          await maybeDrain(["dispatch"]);
          printOut(asJson, { result: res, events }, `${res.message}（ID: ${res.target ?? ""}）`);
          break;
        }
        case "rework": {
          const res = await rt.execCommand("dispatch.rework", {
            id: rest[0] ?? "",
            feedback: typeof parsed.values.feedback === "string" ? parsed.values.feedback : "",
          });
          await maybeDrain(["dispatch"]);
          printOut(asJson, { result: res, events }, `${res.message}（ID: ${res.target ?? ""}）`);
          break;
        }
        case "cancel": {
          const res = await rt.execCommand("dispatch.cancel", { id: rest[0] ?? "" });
          printOut(asJson, { result: res }, res.message);
          break;
        }
        case "switch-harness": {
          const res = await rt.execCommand("dispatch.switch_harness", {
            id: rest[0] ?? "",
            harness: typeof parsed.values.harness === "string" ? parsed.values.harness : "",
          });
          await maybeDrain(["dispatch"]);
          printOut(asJson, { result: res, events }, `${res.message}（ID: ${res.target ?? ""}）`);
          break;
        }
        case "release-session": {
          const res = await rt.execCommand("dispatch.release_session", { id: rest[0] ?? "" });
          printOut(asJson, { result: res }, res.message);
          break;
        }
        case "send-patch": {
          const res = await rt.execCommand("dispatch.send_patch", { id: rest[0] ?? "" });
          await rt.db.flushOutbox(rt.sink);
          printOut(asJson, { result: res, events }, res.message);
          break;
        }
        case "pr": {
          const draft = parsed.values["no-draft"] ? false : parsed.values.draft ? true : undefined;
          const res = await rt.execCommand("delivery.create_pr", {
            id: rest[0] ?? "",
            title: typeof parsed.values.title === "string" ? parsed.values.title : undefined,
            draft,
          });
          await maybeDrain(["delivery"]);
          printOut(asJson, { result: res, lifecycle: rest[0] ? buildDeliveryLifecycleEvent(ledger, rest[0]) : undefined, events }, res.message);
          break;
        }
        case "merge": {
          const res = await rt.execCommand("delivery.merge_local", {
            id: rest[0] ?? "",
            target_branch: typeof parsed.values.target === "string" ? parsed.values.target : undefined,
          });
          await maybeDrain(["delivery"]);
          printOut(asJson, { result: res, lifecycle: rest[0] ? buildDeliveryLifecycleEvent(ledger, rest[0]) : undefined, events }, res.message);
          break;
        }
        case "discard": {
          const res = await rt.execCommand("delivery.discard", { id: rest[0] ?? "" });
          await maybeDrain(["delivery"]);
          printOut(asJson, { result: res, lifecycle: rest[0] ? buildDeliveryLifecycleEvent(ledger, rest[0]) : undefined, events }, res.message);
          break;
        }
        case "restore": {
          const res = await rt.execCommand("delivery.restore", { id: rest[0] ?? "" });
          await maybeDrain(["delivery"]);
          printOut(asJson, { result: res, lifecycle: rest[0] ? buildDeliveryLifecycleEvent(ledger, rest[0]) : undefined, events }, res.message);
          break;
        }
        case "serve": {
          const rawHost = typeof parsed.values.host === "string" && parsed.values.host.trim() ? parsed.values.host.trim() : "127.0.0.1";
          const host = stripBrackets(rawHost);
          if (!isLoopbackHost(host)) {
            throw new WorkflowCommandError("invalid", `出于安全要求，workflow serve 仅允许监听回环地址（127.0.0.1 / localhost / ::1），拒绝：${rawHost}`);
          }
          const port = parsed.values.port ? Number(parsed.values.port) : 0;
          if (!Number.isInteger(port) || port < 0 || port > 65535) {
            throw new WorkflowCommandError("invalid", `无效端口：${String(parsed.values.port)}`);
          }
          const envToken = process.env.WORKFLOW_HTTP_TOKEN?.trim();
          let token = envToken || rt.db.get("server.token")?.trim() || "";
          const tokenSource: "env" | "kv" | "generated" = envToken ? "env" : token ? "kv" : "generated";
          if (!token) {
            token = randomBytes(32).toString("hex");
            rt.db.set("server.token", token);
          }
          const expectedAuth = Buffer.from(`Bearer ${token}`, "utf8");
          const isAuthorized = (authHeader: string | undefined): boolean => {
            if (!authHeader) return false;
            const got = Buffer.from(authHeader, "utf8");
            return got.length === expectedAuth.length && timingSafeEqual(got, expectedAuth);
          };

          let boundOrigin = `http://${formatUrlHost(host)}:${port}`;
          const server = http.createServer(async (req, res) => {
            const send = (status: number, body: unknown, closeAfter = false) => {
              if (res.destroyed || res.writableEnded) return;
              const headers: Record<string, string> = {
                "Content-Type": "application/json; charset=utf-8",
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
                "X-Frame-Options": "DENY",
              };
              if (closeAfter) headers.Connection = "close";
              res.writeHead(status, headers);
              res.end(JSON.stringify(body), () => {
                if (closeAfter) req.destroy();
              });
            };
            try {
              if (!isLoopbackHostHeader(req.headers.host)) {
                return send(403, { ok: false, error: { code: "forbidden", message: "拒绝非回环 Host 请求头" } });
              }
              if (!isAuthorized(req.headers.authorization)) {
                return send(401, { ok: false, error: { code: "unauthorized", message: "缺少或无效的 Bearer 令牌" } });
              }
              const url = new URL(req.url ?? "/", boundOrigin);
              if (req.method === "GET" && url.pathname === "/health") {
                return send(200, { ok: true, data: { status: "ok", activeDispatches: ledger.active("dispatch").length } });
              }
              if (req.method === "GET" && url.pathname === "/v1/dispatches") {
                const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit") ?? 50) || 50, 200));
                const list = ledger.list<DispatchPayload>({ kinds: ["dispatch"], limit }).map((w) => buildDeliveryLifecycleEvent(ledger, w.id));
                return send(200, { ok: true, data: { items: list } });
              }
              if (req.method === "GET" && url.pathname.startsWith("/v1/dispatches/")) {
                const id = decodePathParam(url.pathname.slice("/v1/dispatches/".length));
                const w = ledger.get<DispatchPayload>(id);
                if (!w || w.kind !== "dispatch") return send(404, { ok: false, error: { code: "not_found", message: `没有这项派单：${id}` } });
                return send(200, { ok: true, data: { dispatch: w, lifecycle: buildDeliveryLifecycleEvent(ledger, w.id), steps: rt.db.stepsOf(w.id) } });
              }
              if (req.method === "POST" && url.pathname.startsWith("/v1/commands/")) {
                const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
                if (origin && origin !== boundOrigin) {
                  return send(403, { ok: false, error: { code: "forbidden", message: "拒绝跨源 Origin 请求" } });
                }
                const ct = typeof req.headers["content-type"] === "string" ? req.headers["content-type"].trim().toLowerCase() : "";
                if (!ct.startsWith("application/json")) {
                  return send(415, { ok: false, error: { code: "unsupported_media_type", message: "POST 请求 Content-Type 必须为 application/json" } });
                }
                const name = decodePathParam(url.pathname.slice("/v1/commands/".length)) as WorkflowCommandName;
                const body = await readJsonBody(req);
                const result = await rt.execCommand(name, body, { source: "http" });
                return send(200, { ok: true, data: result });
              }
              send(404, { ok: false, error: { code: "not_found", message: "未找到路由" } });
            } catch (e) {
              if (e instanceof PayloadTooLargeError) {
                return send(413, { ok: false, error: { code: "payload_too_large", message: e.message } }, true);
              }
              if (e instanceof WorkflowCommandError) {
                const status = e.code === "not_found" ? 404 : e.code === "conflict" ? 409 : 400;
                return send(status, { ok: false, error: { code: e.code, message: e.message } });
              }
              send(500, { ok: false, error: { code: "internal", message: errMsg(e) } });
            }
          });
          await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(port, host, () => {
              const addr = server.address();
              const boundPort = typeof addr === "object" && addr ? addr.port : port;
              const boundHost = typeof addr === "object" && addr ? addr.address : host;
              boundOrigin = `http://${formatUrlHost(boundHost)}:${boundPort}`;
              resolve();
            });
          });
          let engineStarted = false;
          try {
            rt.engine.start();
            engineStarted = true;
            const authHint =
              tokenSource === "env"
                ? "Bearer 令牌来自环境变量 WORKFLOW_HTTP_TOKEN"
                : "Bearer 令牌已持久化至 workflow.db 的 wf_kv['server.token']（也可通过 WORKFLOW_HTTP_TOKEN 指定）";
            printOut(asJson, { url: boundOrigin, auth: "bearer", tokenSource }, `workflow serve 已启动：${boundOrigin}（${authHint}）`);
            await new Promise<void>((resolve) => {
              const shutdown = () => {
                server.close(() => resolve());
              };
              process.once("SIGINT", shutdown);
              process.once("SIGTERM", shutdown);
            });
          } finally {
            if (engineStarted) await rt.engine.stop();
          }
          break;
        }
        default:
          throw new WorkflowCommandError("invalid", `未知命令：${cmd}`);
      }
    } finally {
      rt.close();
    }
  } catch (e) {
    const code = e instanceof WorkflowCommandError ? e.code : "internal";
    const msg = errMsg(e);
    if (asJson) process.stdout.write(JSON.stringify({ ok: false, error: { code, message: msg } }, null, 2) + "\n");
    else process.stderr.write(`错误：${msg}\n`);
    process.exitCode = 1;
  }
}

void main();
