import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import type { Config } from "./config.ts";
import { errMsg, expandHome, log } from "./util.ts";

/**
 * 本机 LLM Wiki HTTP API（v1）客户端与安全源文件写入器。
 *
 * 契约：
 *   - 仅访问回环地址（默认 http://127.0.0.1:19828），通过 node:http/node:https 直连，绕过宿主 HTTP_PROXY；
 *   - 令牌仅在进程内从环境变量或令牌文件读取，通过 Authorization: Bearer 发送，绝不打印、落日志或拼进 URL；
 *   - 写入严格限制在目标项目的 `<realpath(project.path)>/raw/sources/<source_subdir>/` 目录下，
 *     创建任何目录前逐段以 lstat 拦截软链（含悬空软链），原子写入（O_EXCL | O_NOFOLLOW）后自动调用 `sources/rescan`。
 */

export interface LlmWikiHealth {
  ok: boolean;
  status: string;
  version: string;
  enabled: boolean;
  authRequired: boolean;
  authConfigured: boolean;
  allowUnauthenticated: boolean;
  tokenSource: string;
}

export interface LlmWikiProject {
  id: string;
  name: string;
  path: string;
  current: boolean;
}

export interface LlmWikiFileNode {
  name: string;
  path: string;
  isDir: boolean;
  size: number | null;
  children: LlmWikiFileNode[] | null;
}

export interface LlmWikiFilesResult {
  ok: boolean;
  projectId: string;
  root: string;
  files: LlmWikiFileNode[];
  truncated: boolean;
}

export interface LlmWikiSearchHit {
  path: string;
  title: string;
  snippet: string;
  titleMatch: boolean;
  score: number;
  vectorScore?: number | null;
  images?: { url: string; alt: string }[];
  content?: string | null;
  /** 结果来源：wiki = LLM Wiki 已编织页面/向量索引；raw_source = Avatar 托管的待编织源文档兜底命中 */
  source?: "wiki" | "raw_source";
}

export interface LlmWikiSearchResult {
  ok: boolean;
  projectId: string;
  mode: string;
  tokenHits: number;
  vectorHits: number;
  fallbackHits?: number;
  results: LlmWikiSearchHit[];
}

export interface LlmWikiGraphNode {
  id: string;
  label: string;
  nodeType: string;
  path: string;
  linkCount: number;
}

export interface LlmWikiGraphEdge {
  source: string;
  target: string;
  weight: number;
}

export interface LlmWikiGraphResult {
  ok: boolean;
  projectId: string;
  nodes: LlmWikiGraphNode[];
  edges: LlmWikiGraphEdge[];
}

export interface LlmWikiRescanResult {
  ok: boolean;
  projectId: string;
  changedCount: number;
  changedTasks: { id?: string; path?: string; kind?: string }[];
}

export class LlmWikiError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "LlmWikiError";
    this.status = status;
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const SAFE_SEGMENT_RE = /^[A-Za-z0-9\u4e00-\u9fff._-]+$/;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_FALLBACK_FILES = 500;
const MAX_FALLBACK_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FALLBACK_DEPTH = 6;

/** 校验 LLM Wiki API URL 必须为回环根地址（防止 SSRF 与令牌泄露到远端）。 */
export function validateLlmWikiUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Error(`无效的 LLM Wiki 地址：${raw}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`LLM Wiki 地址仅允许 http:// 或 https://：${raw}`);
  }
  if (u.username || u.password) {
    throw new Error("LLM Wiki 地址不得内嵌用户名或密码");
  }
  if (u.pathname && u.pathname !== "/") {
    throw new Error(`LLM Wiki 地址不应包含路径前缀：${raw}`);
  }
  if (u.search || u.hash) {
    throw new Error("LLM Wiki 地址不得包含查询参数或锚点");
  }
  const host = u.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`LLM Wiki 地址仅允许本机回环地址（127.0.0.1 / localhost / [::1]），当前为：${u.hostname}`);
  }
  return u;
}

/** 校验 source_subdir 为安全的相对路径（不含绝对路径、..、反斜杠或隐藏段）。 */
export function validateLlmWikiSourceSubdir(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) throw new Error("kb.llm_wiki.source_subdir 不能为空");
  if (trimmed.length > 80) throw new Error("kb.llm_wiki.source_subdir 过长（最多 80 字符）");
  if (trimmed.startsWith("/") || trimmed.includes("\\") || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`无效的 source_subdir：${raw}`);
  }
  const segs = trimmed.split("/");
  for (const s of segs) {
    if (!s || s === "." || s === ".." || s.startsWith(".") || !SAFE_SEGMENT_RE.test(s)) {
      throw new Error(`source_subdir 含有不安全路径段「${s}」`);
    }
  }
  return segs.join("/");
}

/** 把任意标题或分类清洗为安全文件名/目录名片段（保留中文、字母、数字、连字符与下划线，绝不产出隐藏文件）。 */
export function sanitizeWikiSegment(raw: string, fallback = "note"): string {
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .trim()
    .replace(/[\\/:*?"<>|#%]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 72)
    .replace(/^[.-]+|[.-]+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") return fallback;
  return cleaned;
}

/** 把中文/历史节点名映射到干净的源文件子目录名 */
export function mapKbCategory(raw: string): string {
  const t = raw.trim();
  const map: Record<string, string> = {
    "00 Inbox": "inbox",
    "会议纪要": "minutes",
    "项目": "projects",
    "主题": "topics",
    "变更日志": "changelog",
    "周报": "weekly",
    "知识": "knowledge",
    "笔记": "notes",
  };
  return map[t] ?? sanitizeWikiSegment(t, "notes");
}

/** 从环境变量或本机令牌文件解析 LLM Wiki API 令牌（不在任何日志/异常中回显令牌值）。 */
export function resolveLlmWikiToken(
  cfg: Config["kb"]["llm_wiki"],
  env: NodeJS.ProcessEnv = process.env,
): { token: string; source: "env" | "file" | "none"; error?: string } {
  const envKey = cfg.token_env.trim();
  if (envKey) {
    const fromEnv = env[envKey]?.trim();
    if (fromEnv) return { token: fromEnv, source: "env" };
  }
  const filePath = cfg.token_file.trim();
  if (filePath) {
    const abs = path.resolve(expandHome(filePath));
    try {
      if (fs.existsSync(abs)) {
        const fromFile = fs.readFileSync(abs, "utf8").trim();
        if (fromFile) return { token: fromFile, source: "file" };
      }
    } catch (e) {
      return { token: "", source: "none", error: `无法读取令牌文件 ${abs}：${errMsg(e)}` };
    }
  }
  return { token: "", source: "none" };
}

export function lstatOrUndefined(p: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

/**
 * 基于 `realpathSync(projectPath)` 逐段安全遍历（可选创建）`raw/sources/<source_subdir>` 根目录：
 *   - 支持项目父目录包含合法软链（如 `/home/user -> /data00/home/user` 或 macOS `/var -> /private/var`）；
 *   - 在任何 `mkdirSync` 之前，逐段以 `lstatSync` 检查每个组件，遇到任何符号链接（含悬空软链）或非目录立刻拒绝。
 */
export function resolveSafeManagedRoot(
  projectPath: string,
  sourceSubdir: string,
  opts: { create: boolean },
): { realProjectRoot: string; managedRoot: string; exists: boolean } {
  if (!projectPath || !fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory()) {
    throw new LlmWikiError(`LLM Wiki 项目路径不可访问：${projectPath}`);
  }
  const realProjectRoot = fs.realpathSync(projectPath);
  const subdir = validateLlmWikiSourceSubdir(sourceSubdir);
  const segs = ["raw", "sources", ...subdir.split("/")];
  let cur = realProjectRoot;
  let exists = true;

  for (const seg of segs) {
    if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\")) {
      throw new LlmWikiError(`非法路径段：${seg}`);
    }
    cur = path.join(cur, seg);
    const relFromRoot = path.relative(realProjectRoot, cur);
    if (relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
      throw new LlmWikiError(`目标路径越界：${cur}`);
    }
    const st = lstatOrUndefined(cur);
    if (st) {
      if (st.isSymbolicLink()) {
        throw new LlmWikiError(`检测到越界软链，拒绝访问：${cur}`);
      }
      if (!st.isDirectory()) {
        throw new LlmWikiError(`路径组件不是目录：${cur}`);
      }
    } else if (opts.create) {
      try {
        fs.mkdirSync(cur);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const raced = lstatOrUndefined(cur);
        if (!raced || raced.isSymbolicLink() || !raced.isDirectory()) {
          throw new LlmWikiError(`并发创建目录异常或检测到软链：${cur}`);
        }
      }
    } else {
      exists = false;
    }
  }
  return { realProjectRoot, managedRoot: cur, exists };
}

/**
 * 基于 `realpathSync(projectPath)` 逐段安全遍历（可选创建）`raw/sources/<source_subdir>/<category>`：
 *   - 最终返回 `{ realProjectRoot, managedRoot, targetDir }`，保证全部严格位于 `<realProjectRoot>/raw/sources/<source_subdir>` 内。
 */
export function resolveSafeManagedDir(
  projectPath: string,
  sourceSubdir: string,
  category: string,
  opts: { create: boolean },
): { realProjectRoot: string; managedRoot: string; targetDir: string; exists: boolean } {
  const { realProjectRoot, managedRoot, exists: rootExists } = resolveSafeManagedRoot(projectPath, sourceSubdir, opts);
  const cat = mapKbCategory(category);
  if (!cat || cat === "." || cat === ".." || cat.includes("/") || cat.includes("\\")) {
    throw new LlmWikiError(`非法路径段：${cat}`);
  }
  const targetDir = path.join(managedRoot, cat);
  const relFromManaged = path.relative(managedRoot, targetDir);
  if (relFromManaged.startsWith("..") || path.isAbsolute(relFromManaged)) {
    throw new LlmWikiError(`分类目录越出受管范围：${targetDir}`);
  }
  let exists = rootExists;
  if (rootExists || opts.create) {
    const st = lstatOrUndefined(targetDir);
    if (st) {
      if (st.isSymbolicLink()) {
        throw new LlmWikiError(`检测到越界软链，拒绝访问：${targetDir}`);
      }
      if (!st.isDirectory()) {
        throw new LlmWikiError(`路径组件不是目录：${targetDir}`);
      }
    } else if (opts.create) {
      try {
        fs.mkdirSync(targetDir);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const raced = lstatOrUndefined(targetDir);
        if (!raced || raced.isSymbolicLink() || !raced.isDirectory()) {
          throw new LlmWikiError(`并发创建目录异常或检测到软链：${targetDir}`);
        }
      }
    } else {
      exists = false;
    }
  }
  return { realProjectRoot, managedRoot, targetDir, exists };
}

function extractMarkdownTitle(content: string, fallbackName: string): { title: string; body: string } {
  let body = content;
  let fmTitle = "";
  const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (fmMatch) {
    body = content.slice(fmMatch[0].length);
    const titleLine = fmMatch[1].match(/^title:\s*(.+)$/m);
    if (titleLine) {
      const raw = titleLine[1].trim();
      try {
        fmTitle = raw.startsWith('"') && raw.endsWith('"') ? String(JSON.parse(raw)) : raw.replace(/^['"]|['"]$/g, "");
      } catch {
        fmTitle = raw.replace(/^['"]|['"]$/g, "");
      }
    }
  }
  const h1 = body.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? "";
  return { title: fmTitle || h1 || fallbackName.replace(/\.md$/i, ""), body };
}

function buildSnippet(body: string, anchor: string): string {
  const flat = body.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const idx = anchor ? flat.toLowerCase().indexOf(anchor.toLowerCase()) : -1;
  if (idx < 0) return flat.slice(0, 160) + (flat.length > 160 ? "…" : "");
  const start = Math.max(0, idx - 50);
  const end = Math.min(flat.length, idx + anchor.length + 110);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

/**
 * 对 `<realpath(projectPath)>/raw/sources/<source_subdir>/**\/*.md` 执行有界只读关键词兜底检索：
 *   - 保障 Avatar 写入/同步的源文档在 LLM Wiki 尚未完成异步编织（或未配置 LLM 编织模型）前即可立即可搜可读；
 *   - 严格跳过任何符号链接与隐藏文件，限制扫描数量与单文件体积，绝不越界读取项目外文件。
 */
export function searchManagedSources(
  projectPath: string,
  sourceSubdir: string,
  query: string,
  limit: number,
  includeContent: boolean,
): LlmWikiSearchHit[] {
  const q = query.trim();
  if (!q || limit <= 0) return [];
  const { realProjectRoot, managedRoot, exists } = resolveSafeManagedRoot(projectPath, sourceSubdir, { create: false });
  if (!exists) return [];

  const qLower = q.toLowerCase();
  const terms = [...new Set(qLower.split(/[\s,，。；;、/\\|()（）【】[\]<>:："'`?!！？]+/).filter(Boolean))];
  const cjkRuns = terms.filter((t) => /^[\u4e00-\u9fff]{4,}$/.test(t));
  const cjkBigrams = cjkRuns.flatMap((t) => {
    const out: string[] = [];
    for (let i = 0; i < t.length - 1; i++) out.push(t.slice(i, i + 2));
    return out;
  });

  const hits: LlmWikiSearchHit[] = [];
  const stack: { dir: string; depth: number }[] = [{ dir: managedRoot, depth: 0 }];
  let scanned = 0;

  while (stack.length && scanned < MAX_FALLBACK_FILES) {
    const { dir, depth } = stack.pop()!;
    let names: string[];
    try {
      names = fs.readdirSync(dir).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      if (scanned >= MAX_FALLBACK_FILES) break;
      if (name.startsWith(".")) continue;
      const abs = path.join(dir, name);
      const st = lstatOrUndefined(abs);
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (depth < MAX_FALLBACK_DEPTH) stack.push({ dir: abs, depth: depth + 1 });
        continue;
      }
      if (!st.isFile() || !/\.md$/i.test(name) || st.size > MAX_FALLBACK_FILE_BYTES) continue;
      scanned++;
      let content: string;
      try {
        content = fs.readFileSync(abs, "utf8");
      } catch {
        continue;
      }
      const { title, body } = extractMarkdownTitle(content, name);
      const titleLower = title.toLowerCase();
      const bodyLower = body.toLowerCase();

      let score = 0;
      let titleMatch = false;
      let anchor = "";

      if (titleLower.includes(qLower)) {
        score += 120;
        titleMatch = true;
        anchor = q;
      }
      if (bodyLower.includes(qLower)) {
        score += 60;
        if (!anchor) anchor = q;
      }
      if (terms.length > 0) {
        let matchedTerms = 0;
        for (const t of terms) {
          const inTitle = titleLower.includes(t);
          const inBody = bodyLower.includes(t);
          if (inTitle || inBody) {
            matchedTerms++;
            if (inTitle) {
              score += 25;
              titleMatch = true;
            }
            if (inBody) score += 10;
            if (!anchor) anchor = t;
          }
        }
        if (terms.length > 1 && matchedTerms < Math.ceil(terms.length / 2) && !titleLower.includes(qLower) && !bodyLower.includes(qLower)) {
          score = 0;
        } else if (terms.length > 1 && matchedTerms === terms.length) {
          score += 30;
        }
      }
      if (score === 0 && cjkBigrams.length >= 2) {
        const uniq = [...new Set(cjkBigrams)];
        let matched = 0;
        for (const bg of uniq) {
          if (titleLower.includes(bg) || bodyLower.includes(bg)) {
            matched++;
            if (titleLower.includes(bg)) titleMatch = true;
            if (!anchor) anchor = bg;
          }
        }
        if (matched >= Math.max(2, Math.ceil(uniq.length * 0.5))) {
          score = matched * 5;
        }
      }
      if (score <= 0) continue;

      const relPath = path.relative(realProjectRoot, abs).split(path.sep).join("/");
      hits.push({
        path: relPath,
        title,
        snippet: buildSnippet(body, anchor),
        titleMatch,
        score,
        images: [],
        source: "raw_source",
        ...(includeContent ? { content } : {}),
      });
    }
  }

  return hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, limit);
}

/** 原子写入文件（O_EXCL | O_NOFOLLOW 防竞态与符号链接覆盖），失败自动清理临时文件。 */
function writeFileAtomicNoFollow(targetDir: string, safeFile: string, content: string): void {
  const absPath = path.join(targetDir, safeFile);
  const tmpName = `.${safeFile}.${process.pid}.${Date.now()}.${randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(targetDir, tmpName);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, flags, 0o644);
    fs.writeFileSync(fd, content, "utf8");
    fs.closeSync(fd);
    fd = undefined;
    // 二次核验目标路径未在写盘期间被替换为符号链接
    const st = lstatOrUndefined(absPath);
    if (st && (st.isSymbolicLink() || !st.isFile())) {
      throw new LlmWikiError(`目标文件为软链或非普通文件，拒绝覆写：${absPath}`);
    }
    fs.renameSync(tmpPath, absPath);
  } catch (e) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭异常
      }
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // 忽略清理异常
    }
    throw e;
  }
}

export class LlmWikiClient {
  cfg: Config;
  env: NodeJS.ProcessEnv;
  constructor(cfg: Config, env: NodeJS.ProcessEnv = process.env) {
    this.cfg = cfg;
    this.env = env;
  }

  private get wcfg() {
    return this.cfg.kb.llm_wiki;
  }

  private baseUrl(): URL {
    return validateLlmWikiUrl(this.wcfg.url);
  }

  private request<T>(
    method: "GET" | "POST",
    apiPath: string,
    opts: { auth?: boolean; body?: unknown; timeoutMs?: number } = {},
  ): Promise<T> {
    const base = this.baseUrl();
    const url = new URL(apiPath.startsWith("/") ? apiPath : `/${apiPath}`, base);
    const headers: Record<string, string> = { Accept: "application/json" };
    let tokenErr = "";
    if (opts.auth !== false) {
      const tok = resolveLlmWikiToken(this.wcfg, this.env);
      if (tok.error) {
        tokenErr = tok.error;
        log("warn", "读取 LLM Wiki 令牌失败", { err: tok.error });
      }
      if (tok.token) headers.Authorization = `Bearer ${tok.token}`;
    }
    let payload: Buffer | undefined;
    if (opts.body !== undefined) {
      payload = Buffer.from(JSON.stringify(opts.body), "utf8");
      headers["Content-Type"] = "application/json; charset=utf-8";
      headers["Content-Length"] = String(payload.length);
    }

    const mod = url.protocol === "https:" ? https : http;
    const timeoutMs = opts.timeoutMs ?? 20_000;
    const hostname = url.hostname.replace(/^\[|\]$/g, "");

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const doneErr = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const doneOk = (val: T) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };

      const req = mod.request(
        {
          protocol: url.protocol,
          hostname,
          port: url.port || (url.protocol === "https:" ? 443 : 80),
          path: `${url.pathname}${url.search}`,
          method,
          headers,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on("data", (c: Buffer) => {
            totalBytes += c.length;
            if (totalBytes > MAX_RESPONSE_BYTES) {
              res.destroy();
              req.destroy();
              doneErr(new LlmWikiError(`LLM Wiki API 响应体超过上限（${MAX_RESPONSE_BYTES} 字节）`));
              return;
            }
            chunks.push(c);
          });
          res.on("error", (err) => {
            doneErr(new LlmWikiError(`读取 LLM Wiki 响应流失败：${errMsg(err)}`));
          });
          res.on("end", () => {
            if (settled) return;
            const raw = Buffer.concat(chunks).toString("utf8");
            const code = res.statusCode ?? 0;
            let parsed: unknown;
            let jsonOk = false;
            try {
              parsed = JSON.parse(raw);
              jsonOk = !!parsed && typeof parsed === "object" && !Array.isArray(parsed);
            } catch {
              jsonOk = false;
            }
            if (code >= 200 && code < 300) {
              if (!jsonOk) {
                doneErr(new LlmWikiError(`LLM Wiki API 返回非 JSON 响应（HTTP ${code}）：${raw.trim().slice(0, 120)}`, code));
                return;
              }
              const obj = parsed as Record<string, unknown>;
              if (obj.ok === false) {
                doneErr(new LlmWikiError(String(obj.error ?? "LLM Wiki API 返回失败"), code));
                return;
              }
              doneOk(obj as T);
              return;
            }
            const errObj = jsonOk ? (parsed as Record<string, unknown>) : undefined;
            const detail = errObj?.error ? String(errObj.error) : raw.trim().slice(0, 200) || `HTTP ${code}`;
            if (code === 401) {
              doneErr(
                new LlmWikiError(
                  `LLM Wiki 鉴权失败（401）：请检查令牌文件 ${this.wcfg.token_file} 或环境变量 ${this.wcfg.token_env}${tokenErr ? `（${tokenErr}）` : ""}`,
                  401,
                ),
              );
              return;
            }
            doneErr(new LlmWikiError(`LLM Wiki API 错误（${code}）：${detail}`, code));
          });
        },
      );
      req.on("timeout", () => {
        req.destroy(new LlmWikiError(`LLM Wiki API 请求超时（${timeoutMs}ms）`));
      });
      req.on("error", (err) => {
        if (err instanceof LlmWikiError) doneErr(err);
        else doneErr(new LlmWikiError(`无法连接本机 LLM Wiki（${base.origin}）：${errMsg(err)}`));
      });
      if (payload) req.write(payload);
      req.end();
    });
  }

  async health(): Promise<LlmWikiHealth> {
    const r = await this.request<Record<string, unknown>>("GET", "/api/v1/health", { auth: false, timeoutMs: 8_000 });
    return {
      ok: Boolean(r.ok),
      status: String(r.status ?? ""),
      version: String(r.version ?? ""),
      enabled: Boolean(r.enabled),
      authRequired: Boolean(r.authRequired),
      authConfigured: Boolean(r.authConfigured),
      allowUnauthenticated: Boolean(r.allowUnauthenticated),
      tokenSource: String(r.tokenSource ?? ""),
    };
  }

  async projects(opts: { timeoutMs?: number } = {}): Promise<LlmWikiProject[]> {
    const r = await this.request<{ projects?: LlmWikiProject[] }>("GET", "/api/v1/projects", { timeoutMs: opts.timeoutMs });
    return Array.isArray(r.projects) ? r.projects : [];
  }

  /**
   * 按配置或参数从给定项目列表解析目标项目（支持 current / UUID / 绝对路径 / 精确名 / 名称子串）。
   */
  selectProject(list: LlmWikiProject[], spec?: string): LlmWikiProject {
    const wanted = (spec ?? this.wcfg.project).trim() || "current";
    if (!list.length) {
      throw new LlmWikiError("LLM Wiki 中尚未创建或打开任何项目，请先在 LLM Wiki 应用里打开/新建一个知识库项目");
    }
    if (wanted === "current") {
      const cur = list.find((p) => p.current);
      if (cur) return cur;
      if (list.length === 1) return list[0];
      throw new LlmWikiError(`LLM Wiki 当前未选中活跃项目；可用项目：${list.map((p) => p.name).join("、")}。请在配置 kb.llm_wiki.project 中指定项目名或 ID`);
    }
    const exactIdOrPath = list.find((p) => p.id === wanted || p.path === wanted || path.resolve(p.path) === path.resolve(expandHome(wanted)));
    if (exactIdOrPath) return exactIdOrPath;
    const lower = wanted.toLowerCase();
    const exactName = list.filter((p) => p.name.toLowerCase() === lower);
    if (exactName.length === 1) return exactName[0];
    const matches = list.filter((p) => p.name.toLowerCase().includes(lower));
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new LlmWikiError(`项目名「${wanted}」匹配到多个 LLM Wiki 项目：${matches.map((p) => `${p.name}（${p.path}）`).join("；")}，请改用项目 ID 或路径`);
    }
    throw new LlmWikiError(`未找到 LLM Wiki 项目「${wanted}」；可用项目：${list.map((p) => p.name).join("、")}`);
  }

  /**
   * 按配置或参数解析目标项目（绝不静默伪造项目）。
   */
  async resolveProject(spec?: string, opts: { timeoutMs?: number } = {}): Promise<LlmWikiProject> {
    const list = await this.projects(opts);
    return this.selectProject(list, spec);
  }

  async search(
    query: string,
    opts: { project?: string; topK?: number; includeContent?: boolean; timeoutMs?: number } = {},
  ): Promise<LlmWikiSearchResult & { project: LlmWikiProject }> {
    const q = query.trim();
    if (!q) throw new LlmWikiError("搜索关键词不能为空");
    const deadline = opts.timeoutMs !== undefined ? Date.now() + Math.max(1, opts.timeoutMs) : undefined;
    const remaining = (): number | undefined => {
      if (deadline === undefined) return undefined;
      const left = deadline - Date.now();
      if (left <= 0) throw new LlmWikiError(`LLM Wiki API 请求超时（${opts.timeoutMs}ms）`);
      return left;
    };
    const project = await this.resolveProject(opts.project, { timeoutMs: remaining() });
    const topK = Math.max(1, Math.min(50, Math.floor(opts.topK ?? 8)));
    const includeContent = Boolean(opts.includeContent);
    const r = await this.request<LlmWikiSearchResult>("POST", `/api/v1/projects/${encodeURIComponent(project.id)}/search`, {
      body: { query: q, topK, includeContent },
      timeoutMs: remaining(),
    });
    const nativeResults: LlmWikiSearchHit[] = (Array.isArray(r.results) ? r.results : []).map((h) => ({
      ...h,
      source: "wiki",
    }));
    let fallback: LlmWikiSearchHit[] = [];
    if (nativeResults.length < topK && project.path) {
      try {
        const seen = new Set(nativeResults.map((h) => h.path));
        fallback = searchManagedSources(project.path, this.wcfg.source_subdir, q, topK, includeContent)
          .filter((h) => !seen.has(h.path))
          .slice(0, topK - nativeResults.length);
      } catch (e) {
        log("warn", "LLM Wiki 源文档兜底检索失败（保留原生检索结果）", { err: errMsg(e) });
      }
    }
    const mode = nativeResults.length > 0 ? r.mode : fallback.length > 0 ? "raw_source_fallback" : r.mode;
    return {
      ...r,
      mode,
      fallbackHits: fallback.length,
      results: [...nativeResults, ...fallback],
      project,
    };
  }

  async files(opts: { project?: string; root?: "wiki" | "sources" | "all"; recursive?: boolean; maxFiles?: number } = {}): Promise<LlmWikiFilesResult & { project: LlmWikiProject }> {
    const project = await this.resolveProject(opts.project);
    const qs = new URLSearchParams({
      root: opts.root ?? "wiki",
      recursive: String(opts.recursive ?? true),
      maxFiles: String(Math.max(1, Math.min(10_000, Math.floor(opts.maxFiles ?? 2000)))),
    });
    const r = await this.request<LlmWikiFilesResult>("GET", `/api/v1/projects/${encodeURIComponent(project.id)}/files?${qs.toString()}`);
    return { ...r, files: Array.isArray(r.files) ? r.files : [], project };
  }

  async readFile(filePath: string, opts: { project?: string } = {}): Promise<{ project: LlmWikiProject; path: string; content: string }> {
    const cleanPath = filePath.trim();
    if (!cleanPath) throw new LlmWikiError("请指定要读取的文件相对路径");
    const project = await this.resolveProject(opts.project);
    const qs = new URLSearchParams({ path: cleanPath });
    const r = await this.request<{ path?: string; content?: string }>("GET", `/api/v1/projects/${encodeURIComponent(project.id)}/files/content?${qs.toString()}`);
    return { project, path: r.path ?? cleanPath, content: String(r.content ?? "") };
  }

  async graph(opts: { project?: string; q?: string; nodeType?: string; limit?: number } = {}): Promise<LlmWikiGraphResult & { project: LlmWikiProject }> {
    const project = await this.resolveProject(opts.project);
    const qs = new URLSearchParams({
      limit: String(Math.max(1, Math.min(1000, Math.floor(opts.limit ?? 100)))),
    });
    if (opts.q?.trim()) qs.set("q", opts.q.trim());
    if (opts.nodeType?.trim()) qs.set("nodeType", opts.nodeType.trim());
    const r = await this.request<LlmWikiGraphResult>("GET", `/api/v1/projects/${encodeURIComponent(project.id)}/graph?${qs.toString()}`);
    return {
      ...r,
      nodes: Array.isArray(r.nodes) ? r.nodes : [],
      edges: Array.isArray(r.edges) ? r.edges : [],
      project,
    };
  }

  async rescan(projectSpec?: string | LlmWikiProject): Promise<LlmWikiRescanResult & { project: LlmWikiProject }> {
    const project = typeof projectSpec === "object" && projectSpec ? projectSpec : await this.resolveProject(projectSpec);
    const r = await this.request<{ ok?: boolean; projectId?: string; result?: { changedTasks?: { id?: string; path?: string; kind?: string }[] } }>(
      "POST",
      `/api/v1/projects/${encodeURIComponent(project.id)}/sources/rescan`,
    );
    const changedTasks = Array.isArray(r.result?.changedTasks) ? r.result.changedTasks : [];
    return {
      ok: r.ok !== false,
      projectId: r.projectId ?? project.id,
      changedCount: changedTasks.length,
      changedTasks,
      project,
    };
  }

  /**
   * 原子写入一篇源 Markdown 到 `<realpath(project.path)>/raw/sources/<source_subdir>/<category>/<filename>.md`
   * 并在内容确实变化且 rescan !== false 时调用 `sources/rescan`。
   */
  async writeSource(opts: {
    category: string;
    filename: string;
    content: string;
    project?: string;
    resolvedProject?: LlmWikiProject;
    rescan?: boolean;
  }): Promise<{ project: LlmWikiProject; relPath: string; absPath: string; changed: boolean; rescanned: boolean }> {
    const project = opts.resolvedProject ?? (await this.resolveProject(opts.project));
    const { realProjectRoot, targetDir } = resolveSafeManagedDir(project.path, this.wcfg.source_subdir, opts.category, { create: true });

    const rawName = opts.filename.replace(/\.md$/i, "");
    const safeFile = `${sanitizeWikiSegment(rawName, "doc")}.md`;
    const absPath = path.join(targetDir, safeFile);
    const relPath = path.relative(realProjectRoot, absPath).split(path.sep).join("/");

    const normalized = opts.content.endsWith("\n") ? opts.content : `${opts.content}\n`;
    const existingStat = lstatOrUndefined(absPath);
    if (existingStat) {
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        throw new LlmWikiError(`目标文件为软链或非普通文件，拒绝覆写：${absPath}`);
      }
    }

    let changed = true;
    if (existingStat) {
      const prev = fs.readFileSync(absPath, "utf8");
      if (prev === normalized) changed = false;
    }

    if (changed) {
      writeFileAtomicNoFollow(targetDir, safeFile, normalized);
    }

    let rescanned = false;
    if (changed && opts.rescan !== false) {
      try {
        await this.rescan(project);
        rescanned = true;
      } catch (e) {
        log("warn", "写入 LLM Wiki 源文件后触发 rescan 失败（文件已保存）", { relPath, err: errMsg(e) });
      }
    }
    return { project, relPath, absPath, changed, rescanned };
  }

  /** 删除 `<realpath(project.path)>/raw/sources/<source_subdir>/` 下 Avatar 托管的过期源文件（严格校验无软链逃逸） */
  async removeManagedSource(opts: {
    category: string;
    filename: string;
    project?: string;
    resolvedProject?: LlmWikiProject;
    rescan?: boolean;
  }): Promise<boolean> {
    const project = opts.resolvedProject ?? (await this.resolveProject(opts.project));
    if (!project.path || !fs.existsSync(project.path)) return false;
    const { targetDir, exists } = resolveSafeManagedDir(project.path, this.wcfg.source_subdir, opts.category, { create: false });
    if (!exists) return false;
    const rawName = opts.filename.replace(/\.md$/i, "");
    const safeFile = `${sanitizeWikiSegment(rawName, "doc")}.md`;
    const absPath = path.join(targetDir, safeFile);
    const st = lstatOrUndefined(absPath);
    if (!st) return false;
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new LlmWikiError(`目标文件为软链或非普通文件，拒绝删除：${absPath}`);
    }
    fs.rmSync(absPath, { force: true });
    if (opts.rescan !== false) {
      try {
        await this.rescan(project);
      } catch (e) {
        log("warn", "删除 LLM Wiki 源文件后触发 rescan 失败", { absPath, err: errMsg(e) });
      }
    }
    return true;
  }
}

/** 生成带 YAML frontmatter 的规范 Markdown 源文档（若输入已含 frontmatter 或同标题一级标题则避免重复叠加） */
export function formatWikiSourceDoc(
  meta: { title: string; category: string; project?: string; updated?: string; extra?: Record<string, string> },
  body: string,
): string {
  const cleanTitle = meta.title.replace(/[\r\n]+/g, " ").trim();
  const trimmedBody = body.trim();
  if (/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.test(trimmedBody)) {
    return `${trimmedBody}\n`;
  }
  const esc = (v: string) => JSON.stringify(v.replace(/[\r\n]+/g, " ").trim());
  const lines = [
    "---",
    `title: ${esc(cleanTitle)}`,
    "source: avatar",
    `category: ${esc(meta.category)}`,
  ];
  if (meta.project) lines.push(`project: ${esc(meta.project)}`);
  lines.push(`updated: ${esc(meta.updated ?? new Date().toISOString().slice(0, 10))}`);
  if (meta.extra) {
    for (const [k, v] of Object.entries(meta.extra)) {
      if (v.trim()) lines.push(`${k}: ${esc(v)}`);
    }
  }
  const firstLine = trimmedBody.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const alreadyHasH1 = firstLine === `# ${cleanTitle}`;
  lines.push("---", "");
  if (!alreadyHasH1) lines.push(`# ${cleanTitle}`, "");
  lines.push(trimmedBody, "");
  return lines.join("\n");
}
