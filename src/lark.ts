import fs from "node:fs";
import path from "node:path";
import type { Config } from "./config.ts";
import { deepFind, runProcess } from "./util.ts";

export class LarkError extends Error {
  exitCode: number;
  type: string;
  subtype: string;
  hint: string;
  constructor(message: string, exitCode: number, type = "", subtype = "", hint = "") {
    super(message);
    this.exitCode = exitCode;
    this.type = type;
    this.subtype = subtype;
    this.hint = hint;
  }
  /** 退出码 10 是 lark-cli 的高风险写操作确认关卡：必须交给人确认，不能自动加确认参数绕过。 */
  get isHighRisk(): boolean {
    return this.exitCode === 10;
  }
}

export type Identity = "user" | "bot";

/** lark-cli 的薄封装：统一身份、JSON 信封解析和错误处理。只有守护进程（superagent）用它写飞书。 */
export class Lark {
  cfg: Config;
  constructor(cfg: Config) {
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
    if (r.timedOut) throw new LarkError("lark-cli auth status 超时", 1);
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

/** 将内容写入 `<dataDir>/attachments/<safeName>`，返回供 `file.send` / `lark-cli --file` 使用的相对路径。 */
export function writeAttachmentFile(dataDir: string, filename: string, content: string): string {
  const safe = path.basename(filename).replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "") || `file-${Date.now()}.txt`;
  const root = path.resolve(dataDir);
  fs.mkdirSync(root, { recursive: true });
  const dir = path.join(root, "attachments");
  if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) {
    throw new Error(`附件目录不允许符号链接：${dir}`);
  }
  fs.mkdirSync(dir, { recursive: true });
  const full = path.join(dir, safe);
  if (fs.existsSync(full) && fs.lstatSync(full).isSymbolicLink()) {
    fs.unlinkSync(full);
  }
  fs.writeFileSync(full, content, "utf8");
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
