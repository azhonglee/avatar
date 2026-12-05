import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { deepFind, runProcess } from "./util.ts";

export interface LarkConfig {
  dataDir: string;
  bins: { lark: string };
  owner: { open_id: string };
}

export class LarkError extends Error {
  exitCode: number;
  type: string;
  subtype: string;
  hint: string;
  timedOut: boolean;
  constructor(message: string, exitCode: number, type = "", subtype = "", hint = "", timedOut = false) {
    super(message);
    this.exitCode = exitCode;
    this.type = type;
    this.subtype = subtype;
    this.hint = hint;
    this.timedOut = timedOut;
  }
  /** 退出码 10 是 lark-cli 的高风险写操作确认关卡：必须交给人确认，不能自动加确认参数绕过。 */
  get isHighRisk(): boolean {
    return this.exitCode === 10;
  }
}

const AMBIGUOUS_LARK_ERROR_RE =
  /\b(?:timeout|timed?\s*out|etimedout|econnreset|econnrefused|enotfound|eai_again|epipe|socket\s+hang\s+up|broken\s+pipe|(?:unexpected\s+)?eof|connection\s+(?:reset|closed|refused)|tls\s+handshake|context\s+(?:deadline\s+exceeded|canceled)|network|aborted?|429|50[0234]|internal\s+(?:server\s+)?error|service\s+unavailable|bad\s+gateway|gateway\s+timeout|rate\s*limit|too\s+many\s+requests)\b|超时|网络|中止|限流/i;

const DEFINITE_REPLY_FALLBACK_TYPE_RE =
  /^(?:validation|invalid(?:_(?:param(?:eter)?s?|arg(?:ument)?s?|request|input|flag|message|id|scope|token))?|not_found|permission(?:_\w+)?|forbidden|unauthorized|unsupported(?:_\w+)?|unknown_(?:command|flag)|bad_request)$/i;

const DEFINITE_REPLY_FALLBACK_CODE_RE =
  /(?:^|[\s:=(,\[{"'])(?:230001|230002|230006|230011|230014|230025|230027|230028|230040|231003|99991668|99991672)(?=$|[\s:),\]}"'])/;

const DEFINITE_REPLY_FALLBACK_MSG_RE =
  /\b(?:unsupported|not\s+support(?:ed)?|reply[-_]in[-_]thread.{0,24}(?:invalid|not\s+allow(?:ed)?|forbidden|unsupported|not\s+support(?:ed)?)|message\s+not\s+found|withdrawn|recalled|permission\s+denied|no\s+permission|forbidden|unauthorized|missing\s+scope|invalid\s+message|unknown\s+(?:flag|command))\b|不支持|消息不存在|已撤回|已删除|无权限|权限不足/i;

/**
 * 判断 `im +messages-reply` 的失败是否属于「确定未创建回复」的前置/能力/权限错误，
 * 仅此时才允许降级改调 `im +messages-send`；超时、网络抖动、5xx 或未知报错一律 fail-closed 不降级，避免跨接口重复发信。
 */
export function isDefiniteReplyFallbackError(err: unknown): boolean {
  if (err instanceof LarkError && err.timedOut) return false;
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (AMBIGUOUS_LARK_ERROR_RE.test(msg)) return false;
  if (err instanceof LarkError) {
    if (err.type && AMBIGUOUS_LARK_ERROR_RE.test(err.type)) return false;
    if (err.subtype && AMBIGUOUS_LARK_ERROR_RE.test(err.subtype)) return false;
    if (err.type && DEFINITE_REPLY_FALLBACK_TYPE_RE.test(err.type.trim())) return true;
    if (err.subtype && DEFINITE_REPLY_FALLBACK_TYPE_RE.test(err.subtype.trim())) return true;
  }
  return DEFINITE_REPLY_FALLBACK_CODE_RE.test(msg) || DEFINITE_REPLY_FALLBACK_MSG_RE.test(msg);
}

export type Identity = "user" | "bot";

/** lark-cli 的薄封装：统一身份、JSON 信封解析和错误处理。只有守护进程（superagent）用它写飞书。 */
export class Lark {
  cfg: LarkConfig;
  constructor(cfg: LarkConfig) {
    this.cfg = cfg;
  }

  /**
   * 执行一条 lark-cli 命令并返回信封里的 data。
   * 长文本内容请放到 input（配合命令里的 `-` 参数走 stdin），lark-cli 只接受相对路径的 @file。
   */
  async run(args: string[], opts: { as?: Identity; input?: string; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<unknown> {
    const full = opts.as ? [...args, "--as", opts.as] : args;
    const r = await runProcess(this.cfg.bins.lark, full, {
      cwd: this.cfg.dataDir,
      input: opts.input,
      timeoutMs: opts.timeoutMs ?? 120_000,
      signal: opts.signal,
    });
    if (r.timedOut) {
      throw new LarkError(`lark-cli ${args.slice(0, 2).join(" ")} 超时`, r.code === 0 ? 1 : r.code, "timeout", "", "", true);
    }
    const env = parseEnvelope(r.stdout) ?? parseEnvelope(r.stderr);
    if (r.code === 0 && env?.ok === true) return env.data ?? env;
    if (r.code === 0 && env === undefined && r.stdout.trim()) return r.stdout;
    const e = (env?.error ?? {}) as Record<string, string>;
    throw new LarkError(
      `lark-cli ${args.slice(0, 2).join(" ")} 失败：${e.message ?? (r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`)}`,
      r.code === 0 ? 1 : r.code,
      e.type,
      e.subtype,
      e.hint,
      false,
    );
  }

  /**
   * 读取 lark-cli auth status：新版输出裸 JSON（无 ok/data 信封），旧版与测试桩带信封，两者都兼容。
   */
  async authStatus(): Promise<Record<string, unknown>> {
    const r = await runProcess(this.cfg.bins.lark, ["auth", "status", "--json"], {
      cwd: this.cfg.dataDir,
      timeoutMs: 30_000,
    });
    if (r.timedOut) throw new LarkError("lark-cli auth status 超时", 1, "timeout", "", "", true);
    const s = parseEnvelope(r.stdout) ?? parseEnvelope(r.stderr);
    if (r.code !== 0 || !s || s.ok === false) {
      const e = (s?.error ?? {}) as Record<string, string>;
      const topMsg = typeof (s as Record<string, unknown> | undefined)?.message === "string" ? String((s as Record<string, unknown>).message) : undefined;
      const msg = e.message ?? topMsg ?? (r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`);
      throw new LarkError(`lark-cli auth status 失败：${msg}`, r.code === 0 ? 1 : r.code, e.type, e.subtype, e.hint);
    }
    return (s.ok === true && s.data !== undefined && typeof s.data === "object" && s.data !== null ? s.data : s) as Record<string, unknown>;
  }

  /** 以机器人身份给本人发 Markdown 私信（机器人只给主人发消息）。 */
  async notifyOwner(markdown: string, idempotencyKey?: string): Promise<void> {
    const args = ["im", "+messages-send", "--user-id", this.cfg.owner.open_id, "--markdown", "-"];
    if (idempotencyKey) args.push("--idempotency-key", idempotencyKey.slice(0, 50));
    await this.run(args, { as: "bot", input: markdown });
  }

  /** 以机器人身份在指定消息的话题内回复 Markdown；若当前私聊不支持话题回复则由调用方或本方法降级到主窗口私信。 */
  async replyOwnerInThread(messageId: string, markdown: string, idempotencyKey?: string): Promise<string> {
    const mid = messageId.trim();
    if (!mid) {
      await this.notifyOwner(markdown, idempotencyKey);
      return "";
    }
    const args = ["im", "+messages-reply", "--message-id", mid, "--reply-in-thread", "--markdown", "-"];
    if (idempotencyKey) args.push("--idempotency-key", idempotencyKey.slice(0, 50));
    try {
      const out = await this.run(args, { as: "bot", input: markdown });
      const id = deepFind(out, "message_id");
      return typeof id === "string" ? id.trim() : "";
    } catch (err) {
      if (!isDefiniteReplyFallbackError(err)) throw err;
      await this.notifyOwner(markdown, idempotencyKey);
      return "";
    }
  }

  /** 按 message_id 只读查询单条消息内容摘要（用于机器人私聊话题冷启动时补读话题根消息）。 */
  async getMessageText(messageId: string, opts: { as?: Identity; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<string> {
    const mid = messageId.trim();
    if (!mid) return "";
    try {
      const out = await this.run(["im", "+messages-mget", "--message-ids", mid, "--no-reactions"], {
        as: opts.as ?? "bot",
        timeoutMs: opts.timeoutMs ?? 8_000,
        signal: opts.signal,
      });
      const content = deepFind(out, "content") ?? deepFind(out, "text");
      return typeof content === "string" ? content.trim() : "";
    } catch {
      return "";
    }
  }

  /**
   * 以机器人身份给本人发送文件消息（如完整 .patch 补丁或超长审查/校验报告）。
   * relPath 必须是相对 dataDir 的安全路径（不含 .. 且不越界），与 lark-cli --file 约束一致。
   */
  async sendOwnerFile(relPath: string, idempotencyKey?: string): Promise<void> {
    const clean = resolveSafeDataRelPath(this.cfg.dataDir, relPath);
    const args = ["im", "+messages-send", "--user-id", this.cfg.owner.open_id, "--file", clean.relPosix];
    if (idempotencyKey) args.push("--idempotency-key", idempotencyKey.slice(0, 50));
    await this.run(args, { as: "bot" });
  }

  /** 给指定消息添加飞书表情回应（默认以机器人身份调用开放平台 im.reactions.create），返回 reaction_id（若有）。 */
  async addReaction(
    messageId: string,
    emojiType: string,
    opts: { as?: Identity; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<string | undefined> {
    const mid = messageId.trim();
    const emoji = emojiType.trim();
    if (!mid || !emoji) return undefined;
    const out = await this.run(
      [
        "im",
        "reactions",
        "create",
        "--params",
        JSON.stringify({ message_id: mid }),
        "--data",
        JSON.stringify({ reaction_type: { emoji_type: emoji } }),
      ],
      { as: opts.as ?? "bot", timeoutMs: opts.timeoutMs ?? 10_000, signal: opts.signal },
    );
    const id = deepFind(out, "reaction_id");
    return typeof id === "string" && id.trim() ? id.trim() : undefined;
  }

  /** 撤回本身份在指定消息上添加的飞书表情回应（调用开放平台 im.reactions.delete）。 */
  async deleteReaction(
    messageId: string,
    reactionId: string,
    opts: { as?: Identity; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<void> {
    const mid = messageId.trim();
    const rid = reactionId.trim();
    if (!mid || !rid) return;
    await this.run(
      [
        "im",
        "reactions",
        "delete",
        "--params",
        JSON.stringify({ message_id: mid, reaction_id: rid }),
      ],
      { as: opts.as ?? "bot", timeoutMs: opts.timeoutMs ?? 10_000, signal: opts.signal },
    );
  }

  /** 按开放平台 chat_id（`oc_*`）查询群名称；用于模式 2 独立解析 `delivery.gateway.deny_chats` 中的 `oc_*` 规则。 */
  async getChatName(openChatId: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<string> {
    const cid = openChatId.trim();
    if (!cid.startsWith("oc_")) return "";
    const args = ["im", "chats", "get", "--params", JSON.stringify({ chat_id: cid })];
    const timeoutMs = opts.timeoutMs ?? 5_000;
    for (const as of ["user", "bot"] as const) {
      if (opts.signal?.aborted) return "";
      try {
        const out = await this.run(args, { as, timeoutMs, signal: opts.signal });
        const name = deepFind(out, "name");
        if (typeof name === "string" && name.trim()) return name.trim();
      } catch {
        // 降级尝试另一身份或返回空交由调用方 fail-closed 处理
      }
    }
    return "";
  }
}

/** 从 lark-cli auth status（裸 JSON 或信封解包后）里提取当前用户的 open_id。 */
export function extractOwnerOpenId(status: Record<string, unknown>): string {
  const ids = (status.identities ?? {}) as Record<string, { openId?: string; open_id?: string } | undefined>;
  const id = ids.user?.openId ?? ids.user?.open_id ?? deepFind(status, "open_id") ?? deepFind(status, "user_open_id") ?? deepFind(status, "openId") ?? "";
  return String(id);
}

/** 校验并规范化相对 dataDir 的附件路径（拒绝绝对路径、..、符号链接与 realpath 越界）。 */
export function resolveSafeDataRelPath(dataDir: string, relPath: string): { relPosix: string; fullPath: string } {
  const raw = relPath.trim().replace(/\\/g, "/");
  if (!raw || raw.startsWith("/") || raw.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new Error(`非法的附件相对路径：${relPath}`);
  }
  const root = path.resolve(dataDir);
  const fullPath = path.resolve(root, raw);
  if (!fullPath.startsWith(root + path.sep)) {
    throw new Error(`附件路径越界：${relPath}`);
  }
  if (!fs.existsSync(fullPath)) {
    throw new Error(`附件文件不存在：${raw}`);
  }
  const lst = fs.lstatSync(fullPath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`附件文件非法或不允许符号链接：${raw}`);
  }
  const realRoot = fs.realpathSync(root);
  const realFull = fs.realpathSync(fullPath);
  if (!realFull.startsWith(realRoot + path.sep)) {
    throw new Error(`附件路径越界（符号链接逃逸）：${relPath}`);
  }
  return { relPosix: path.relative(realRoot, realFull).split(path.sep).join("/"), fullPath: realFull };
}

const DEFAULT_ATTACHMENT_MAX_AGE_MS = 14 * 86_400_000;
const DEFAULT_ATTACHMENT_MAX_FILES = 200;
const DEFAULT_ATTACHMENT_GRACE_MS = 60_000;

/**
 * 清理 `<dataDir>/attachments/` 下过旧或超额的补丁/报告附件（防止磁盘无限累积）。
 * 跳过符号链接、子目录与最近 minGraceMs（默认 60s）内写入的在途附件。
 */
export function pruneAttachmentFiles(
  dataDir: string,
  opts: { maxAgeMs?: number; maxFiles?: number; minGraceMs?: number; now?: number } = {},
): number {
  const dir = path.join(path.resolve(dataDir), "attachments");
  let entries: fs.Dirent[];
  try {
    if (fs.lstatSync(dir).isSymbolicLink()) return 0;
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const now = opts.now ?? Date.now();
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_ATTACHMENT_MAX_AGE_MS;
  const maxFiles = opts.maxFiles ?? DEFAULT_ATTACHMENT_MAX_FILES;
  const minGraceMs = opts.minGraceMs ?? DEFAULT_ATTACHMENT_GRACE_MS;

  const files: { full: string; mtimeMs: number }[] = [];
  for (const ent of entries) {
    if (!ent.isFile() || ent.isSymbolicLink()) continue;
    const full = path.join(dir, ent.name);
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      files.push({ full, mtimeMs: st.mtimeMs });
    } catch {
      // ignore races
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let removed = 0;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const age = now - f.mtimeMs;
    if (age < minGraceMs) continue;
    if (age > maxAgeMs || i >= maxFiles) {
      try {
        fs.unlinkSync(f.full);
        removed++;
      } catch {
        // ignore
      }
    }
  }
  return removed;
}

/** 将内容写入 `<dataDir>/attachments/<safeName>`，返回供 `file.send` / `lark-cli --file` 使用的相对路径。 */
export function writeAttachmentFile(dataDir: string, filename: string, content: string): string {
  const safe = path.basename(filename).replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "") || `file-${Date.now()}.txt`;
  const root = path.resolve(dataDir);
  fs.mkdirSync(root, { recursive: true });
  const dir = path.join(root, "attachments");
  try {
    if (fs.lstatSync(dir).isSymbolicLink()) throw new Error(`附件目录不允许符号链接：${dir}`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  fs.mkdirSync(dir, { recursive: true });
  const realRoot = fs.realpathSync(root);
  const realDir = fs.realpathSync(dir);
  if (!realDir.startsWith(realRoot + path.sep)) {
    throw new Error(`附件目录越界（符号链接逃逸）：${dir}`);
  }
  // 独占临时文件（O_CREAT | O_EXCL | O_NOFOLLOW）+ 原子 rename 覆盖目标（rename 替换而非跟随符号链接，消除 TOCTOU）
  const tmp = path.join(realDir, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(tmp, flags, 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
  } catch (e) {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw e;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(tmp, path.join(realDir, safe));
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw e;
  }
  pruneAttachmentFiles(realRoot);
  return `attachments/${safe}`;
}

function parseEnvelope(text: string): { ok?: boolean; data?: unknown; error?: unknown } | undefined {
  const t = text.trim();
  if (!t.startsWith("{")) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}
