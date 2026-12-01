import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Cookie, CookieJar, defaultPath } from "tough-cookie";

/**
 * RFC 6265 recording cookie jar backed by `tough-cookie` with strict Feishu host allowlist
 * and an atomic 0600 AES-256-GCM encrypted credential store.
 * Cookies are private session material and must never be logged or passed to LLM prompts.
 */

const MAX_COOKIE_DATE_MS = 8_640_000_000_000_000;

export interface CookieRecord {
  name: string;
  value: string;
  domain: string;
  path: string;
  host_only?: boolean;
  secure?: boolean;
  http_only?: boolean;
  expires_at?: string;
}

export interface WebLogin {
  cookies: CookieRecord[];
  owner_id: string;
  owner_name: string;
  /** 可选：若飞书资料接口返回 open_id，用于与 config.yaml 的 owner.open_id 做核验 */
  owner_open_id?: string;
  /** 每次扫码登录生成的唯一会话标识，防止运行中的常驻进程在 web-logout 或重新登录后回写旧凭据 */
  session_id?: string;
  updated_at?: string;
}

export type WebLoginInspectResult =
  | { status: "ok"; login: WebLogin }
  | { status: "missing" | "missing_key" | "plaintext_rejected" | "invalid"; login?: undefined; keyError?: string };

export function isAllowedFeishuHost(host: string, extraAllowed?: Iterable<string>): boolean {
  const h = host.trim().toLowerCase();
  if (!h) return false;
  if (h === "feishu.cn" || h.endsWith(".feishu.cn") || h === "larkoffice.com" || h.endsWith(".larkoffice.com")) {
    return true;
  }
  if (extraAllowed) {
    for (const allowed of extraAllowed) {
      const a = allowed.trim().toLowerCase();
      if (a && (h === a || h.endsWith(`.${a}`))) return true;
    }
  }
  return false;
}

/** RFC 6265 §5.1.4 default-path algorithm (delegated to `tough-cookie`). */
export function defaultCookiePath(urlPath: string): string {
  return defaultPath(urlPath);
}

function cookieExpiryMs(c: Cookie): number {
  const ms = c.expiryTime();
  return ms === undefined ? Infinity : ms;
}

function toCookieRecord(c: Cookie): CookieRecord {
  const exp = cookieExpiryMs(c);
  return {
    name: c.key,
    value: c.value,
    domain: (c.domain ?? "").replace(/^\.+/, "").toLowerCase(),
    path: c.path && c.path.startsWith("/") ? c.path : "/",
    ...(c.hostOnly ? { host_only: true } : {}),
    ...(c.secure ? { secure: true } : {}),
    ...(c.httpOnly ? { http_only: true } : {}),
    ...(Number.isFinite(exp) && exp > 0 ? { expires_at: new Date(exp).toISOString() } : {}),
  };
}

function createJar(): CookieJar {
  return new CookieJar(undefined, { allowSpecialUseDomain: true, rejectPublicSuffixes: true });
}

export class RecordingCookieJar {
  private readonly jar: CookieJar;
  private readonly extraAllowed?: Set<string>;
  private dirty = false;

  constructor(extraAllowedHosts?: Iterable<string>, jar?: CookieJar) {
    this.jar = jar ?? createJar();
    if (extraAllowedHosts) {
      this.extraAllowed = new Set([...extraAllowedHosts].map((h) => h.trim().toLowerCase()).filter(Boolean));
    }
  }

  static fromRecords(cookies: CookieRecord[], extraAllowedHosts?: Iterable<string>, nowMs = Date.now()): RecordingCookieJar {
    const out = new RecordingCookieJar(extraAllowedHosts);
    for (const c of cookies) {
      const domain = c.domain.replace(/^\.+/, "").toLowerCase();
      if (!c.name || !isAllowedFeishuHost(domain, out.extraAllowed)) {
        throw new Error(`个人 Web 凭据包含非法 Cookie 域名：${c.domain || "(空)"}`);
      }
      let expires: Date | "Infinity" = "Infinity";
      if (c.expires_at) {
        const ts = Date.parse(c.expires_at);
        if (Number.isFinite(ts)) {
          if (ts <= nowMs) continue;
          expires = new Date(Math.min(ts, MAX_COOKIE_DATE_MS));
        }
      }
      const cookiePath = c.path && c.path.startsWith("/") ? c.path : "/";
      const cookie = new Cookie({
        key: c.name,
        value: c.value,
        domain,
        path: cookiePath,
        hostOnly: !!c.host_only,
        secure: !!c.secure,
        httpOnly: !!c.http_only,
        expires,
        creation: new Date(nowMs),
      });
      // Restore directly via tough-cookie's store so hostOnly and path semantics remain exact.
      out.jar.store.putCookie(cookie, () => undefined);
    }
    return out;
  }

  /** Deep-copy this cookie jar (used for per-request staged redirect hops without mutating live state). */
  clone(): RecordingCookieJar {
    const serialized = this.jar.serializeSync();
    const copy = serialized ? CookieJar.fromJSON(serialized) : createJar();
    return new RecordingCookieJar(this.extraAllowed, copy);
  }

  hasDirtyUpdates(): boolean {
    return this.dirty;
  }

  clearDirty(): void {
    this.dirty = false;
  }

  /** Record Set-Cookie headers from one response, enforcing Feishu host allowlist and RFC 6265 scope. */
  setFromHeaders(requestUrl: URL, setCookieHeaders: string[] | string | undefined, nowMs = Date.now()): boolean {
    if (!setCookieHeaders) return false;
    const host = requestUrl.hostname.toLowerCase();
    if (!isAllowedFeishuHost(host, this.extraAllowed)) return false;
    const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders];
    let applied = false;

    for (const raw of list) {
      const parsed = Cookie.parse(raw);
      if (!parsed || !parsed.key) continue;

      // Enforce Feishu domain allowlist before passing to tough-cookie
      if (parsed.domain) {
        const targetDomain = parsed.domain.replace(/^\.+/, "").toLowerCase();
        if (!isAllowedFeishuHost(targetDomain, this.extraAllowed)) continue;
      }

      // Normalize Max-Age into an explicit absolute expires timestamp relative to nowMs
      // so both live clocks and deterministic tests expire identically.
      if (typeof parsed.maxAge === "number") {
        if (parsed.maxAge <= 0) {
          parsed.expires = new Date(0);
        } else {
          const rawExp = nowMs + parsed.maxAge * 1000;
          parsed.expires = new Date(Number.isFinite(rawExp) ? Math.min(rawExp, MAX_COOKIE_DATE_MS) : MAX_COOKIE_DATE_MS);
        }
        parsed.maxAge = null;
      } else if (parsed.expires instanceof Date) {
        const ms = parsed.expires.getTime();
        if (!Number.isFinite(ms)) parsed.expires = "Infinity";
        else if (ms <= 0) parsed.expires = new Date(0);
        else if (ms > MAX_COOKIE_DATE_MS) parsed.expires = new Date(MAX_COOKIE_DATE_MS);
      }

      try {
        const stored = this.jar.setCookieSync(parsed, requestUrl.toString(), { now: new Date(nowMs), ignoreError: false });
        if (stored) {
          this.dirty = true;
          applied = true;
        }
      } catch {
        // Rejected by RFC 6265 / public suffix list / domain mismatch
      }
    }
    return applied;
  }

  /** Commit staged Set-Cookie hops onto this live jar (only called on non-401/403 responses). */
  applyStaged(entries: { url: URL; headers: string[] | string; nowMs: number }[]): boolean {
    let applied = false;
    for (const e of entries) {
      if (this.setFromHeaders(e.url, e.headers, e.nowMs)) applied = true;
    }
    return applied;
  }

  /** Return all non-expired matching cookies sorted by longest path first (RFC 6265 §5.4). */
  matching(requestUrl: URL, nowMs = Date.now()): CookieRecord[] {
    const host = requestUrl.hostname.toLowerCase();
    if (!isAllowedFeishuHost(host, this.extraAllowed)) return [];
    const cookies = this.jar.getCookiesSync(requestUrl.toString(), { expire: false, sort: true });
    const out: CookieRecord[] = [];
    for (const c of cookies) {
      if (cookieExpiryMs(c) <= nowMs) continue;
      out.push(toCookieRecord(c));
    }
    return out;
  }

  cookieHeader(requestUrl: URL, nowMs = Date.now()): string {
    return this.matching(requestUrl, nowMs)
      .map((c) => `${c.name}=${c.value}`)
      .join("; ");
  }

  cookieValue(requestUrl: URL, name: string, nowMs = Date.now()): string {
    return this.matching(requestUrl, nowMs).find((c) => c.name === name)?.value ?? "";
  }

  /** Snapshot of all live non-expired cookies for durable persistence. */
  records(nowMs = Date.now()): CookieRecord[] {
    const serialized = this.jar.serializeSync();
    if (!serialized) return [];
    const out: CookieRecord[] = [];
    for (const raw of serialized.cookies) {
      const c = Cookie.fromJSON(raw);
      if (!c || !c.key || !c.domain) continue;
      if (cookieExpiryMs(c) <= nowMs) continue;
      out.push(toCookieRecord(c));
    }
    return out;
  }
}

export function hasSessionCookie(cookies: CookieRecord[]): boolean {
  return cookies.some((c) => c.name === "session" && c.value.length > 0);
}

interface EncryptedEnvelope {
  v: 1;
  alg: "aes-256-gcm";
  iv: string;
  tag: string;
  ciphertext: string;
}

export const GATEWAY_KEY_FILENAME = "gw.key";
const MAX_KEY_FILE_BYTES = 4096;

export type EncryptionKeySource = "env" | "credential" | "file" | "none";
export type KeyFileErrorKind = "file_type" | "owner" | "mode" | "empty" | "read_error";

export interface EncryptionKeyInspection {
  hasKey: boolean;
  source: EncryptionKeySource;
  file?: string;
  error?: string;
  errorKind?: KeyFileErrorKind;
}

export function gatewayKeyFilePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), GATEWAY_KEY_FILENAME);
}

interface StrictKeyFileReadResult {
  status: "ok" | "missing" | "unsafe" | "error";
  file: string;
  value?: string;
  kind?: KeyFileErrorKind;
  error?: string;
}

function keyFileErrMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function fsyncDirBestEffort(dir: string): void {
  if (process.platform === "win32") return;
  let dfd: number | undefined;
  try {
    dfd = fs.openSync(dir, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0));
    fs.fsyncSync(dfd);
  } catch {
    // 某些文件系统（如部分 tmpfs/容器挂载）不支持目录 fd fsync，尽最大努力落盘即可
  } finally {
    if (dfd !== undefined) {
      try {
        fs.closeSync(dfd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * 读取 `<data_dir>/gw.key` 受限本地加密密钥文件（单 fd 打开后 `fstatSync` 校验，消除 TOCTOU）：
 *   - 使用 `O_NOFOLLOW` 拒绝符号链接，并在同一 fd 上拒绝目录/FIFO/socket 等非普通文件；
 *   - 在 POSIX 上要求属主与当前进程一致，且仅属主可访问（mode & 0o077 === 0，如 0600 / 0400）。
 */
function readStrictKeyFile(file: string): StrictKeyFileReadResult {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(file, openFlags);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { status: "missing", file };
    if (code === "ELOOP" || code === "EISDIR") {
      return {
        status: "unsafe",
        file,
        kind: "file_type",
        error: `${file} 必须是普通文件（拒绝符号链接或目录）`,
      };
    }
    return { status: "error", file, kind: "read_error", error: `无法访问 ${file}：${keyFileErrMsg(e)}` };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return {
        status: "unsafe",
        file,
        kind: "file_type",
        error: `${file} 必须是普通文件（拒绝符号链接、目录或特殊文件）`,
      };
    }
    if (st.size > MAX_KEY_FILE_BYTES) {
      return {
        status: "error",
        file,
        kind: "read_error",
        error: `${file} 体积超过上限（${MAX_KEY_FILE_BYTES} 字节），已拒绝加载`,
      };
    }
    if (process.platform !== "win32") {
      if (st.nlink !== 1) {
        return {
          status: "unsafe",
          file,
          kind: "file_type",
          error: `${file} 存在硬链接（nlink=${st.nlink}），拒绝加载`,
        };
      }
      if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
        return {
          status: "unsafe",
          file,
          kind: "owner",
          error: `${file} 属主与当前运行用户不一致，拒绝加载`,
        };
      }
      const perm = st.mode & 0o777;
      if ((perm & 0o077) !== 0) {
        return {
          status: "unsafe",
          file,
          kind: "mode",
          error: `${file} 权限过于宽松（当前 ${perm.toString(8).padStart(4, "0")}，必须为 0600），已拒绝加载`,
        };
      }
    }
    const value = fs.readFileSync(fd, "utf8").trim();
    if (!value || /[\r\n\0]/.test(value)) {
      return {
        status: "error",
        file,
        kind: "empty",
        error: `${file} 内容为空或包含非法换行/控制字符，已拒绝加载`,
      };
    }
    return { status: "ok", file, value };
  } catch (e) {
    return { status: "error", file, kind: "read_error", error: `读取 ${file} 失败：${keyFileErrMsg(e)}` };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
  }
}

interface ResolvedEncryptionKey {
  key?: Buffer;
  source: EncryptionKeySource;
  file?: string;
  error?: string;
  errorKind?: KeyFileErrorKind;
}

function resolveEncryptionKeyInfo(dataDir?: string): ResolvedEncryptionKey {
  const envKey = process.env.FEISHU_GW_KEY?.trim() || process.env.PA_FEISHU_WEB_KEY?.trim();
  if (envKey) return { key: crypto.createHash("sha256").update(envKey, "utf8").digest(), source: "env" };
  const credDir = process.env.CREDENTIALS_DIRECTORY?.trim();
  if (credDir) {
    for (const name of ["feishu-gw-key", "feishu-web-key"]) {
      try {
        const raw = fs.readFileSync(path.join(credDir, name), "utf8").trim();
        if (raw) return { key: crypto.createHash("sha256").update(raw, "utf8").digest(), source: "credential" };
      } catch {
        // key file absent
      }
    }
  }
  if (dataDir) {
    const res = readStrictKeyFile(gatewayKeyFilePath(dataDir));
    if (res.status === "ok" && res.value) {
      return { key: crypto.createHash("sha256").update(res.value, "utf8").digest(), source: "file", file: res.file };
    }
    if (res.status === "unsafe" || res.status === "error") {
      return { source: "none", file: res.file, error: res.error, errorKind: res.kind };
    }
    return { source: "none", file: res.file };
  }
  return { source: "none" };
}

export function inspectEncryptionKey(dataDir?: string): EncryptionKeyInspection {
  const resolved = resolveEncryptionKeyInfo(dataDir);
  return {
    hasKey: resolved.key !== undefined,
    source: resolved.source,
    ...(resolved.file ? { file: resolved.file } : {}),
    ...(resolved.error ? { error: resolved.error } : {}),
    ...(resolved.errorKind ? { errorKind: resolved.errorKind } : {}),
  };
}

/**
 * 仅在目标文件不存在时原子写入 `0600` 普通文件（绝不覆盖已有文件）：
 *   - 先经 `O_CREAT | O_EXCL | O_NOFOLLOW` 临时文件写入、`fchmodSync(0600)` 与 `fsyncSync`，再通过 `linkSync` 原子落位，消除半写窗口与并发覆盖竞态；
 *   - 仅当底层文件系统不支持硬链接（EXDEV / EPERM / ENOTSUP / EOPNOTSUPP）时回退到直接 `O_EXCL` 创建，且若后续写盘失败会自动清理本次新建的半写文件（绝不触碰 `EEXIST` 的既有文件）。
 */
export function writeFile0600IfAbsent(target: string, content: string): "created" | "exists" {
  const dir = path.dirname(target);
  const rand = crypto.randomBytes(6).toString("hex");
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${Date.now()}.${rand}.tmp`);
  const createFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, createFlags, 0o600);
    if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    try {
      fs.linkSync(tmp, target);
      fs.rmSync(tmp, { force: true });
      fsyncDirBestEffort(dir);
      return "created";
    } catch (linkErr) {
      const code = (linkErr as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return "exists";
      if (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP") {
        let directFd: number | undefined;
        let createdDirect = false;
        try {
          directFd = fs.openSync(target, createFlags, 0o600);
          createdDirect = true;
          if (process.platform !== "win32") fs.fchmodSync(directFd, 0o600);
          fs.writeFileSync(directFd, content, "utf8");
          fs.fsyncSync(directFd);
          fs.closeSync(directFd);
          directFd = undefined;
          fsyncDirBestEffort(dir);
          return "created";
        } catch (directErr) {
          if (directFd !== undefined) {
            try {
              fs.closeSync(directFd);
            } catch {
              // ignore
            }
          }
          if (createdDirect) {
            try {
              fs.rmSync(target, { force: true });
            } catch {
              // ignore cleanup failure
            }
          }
          if ((directErr as NodeJS.ErrnoException).code === "EEXIST") return "exists";
          throw directErr;
        }
      }
      throw linkErr;
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * 幂等创建 `0600` 权限的 `<data_dir>/gw.key`（仅在不存在时生成，绝不覆盖已有密钥）：
 *   - 若已存在合法 `0600` 密钥文件，直接复用；
 *   - 若已存在符号链接、权限过宽、属主异常或空文件，fail-closed 拒绝覆盖；
 *   - 创建时经 `writeFile0600IfAbsent` 原子落位，消除半写窗口与并发覆盖竞态。
 */
export function createGatewayKeyFileIfAbsent(dataDir: string): { status: "created" | "reused"; file: string } {
  const dir = path.resolve(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // ignore on platforms without POSIX chmod
  }
  const keyFile = gatewayKeyFilePath(dir);
  const existing = readStrictKeyFile(keyFile);
  if (existing.status === "ok") {
    return { status: "reused", file: keyFile };
  }
  if (existing.status === "unsafe" || existing.status === "error") {
    throw new Error(existing.error || `本地密钥文件 ${keyFile} 状态异常，拒绝覆盖`);
  }

  const content = crypto.randomBytes(32).toString("hex") + "\n";
  const written = writeFile0600IfAbsent(keyFile, content);
  if (written === "created") {
    return { status: "created", file: keyFile };
  }
  const afterRace = readStrictKeyFile(keyFile);
  if (afterRace.status === "ok") return { status: "reused", file: keyFile };
  throw new Error(afterRace.error || `本地密钥文件 ${keyFile} 并发创建后状态异常`);
}

function isEncryptedEnvelope(v: unknown): v is EncryptedEnvelope {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return o.v === 1 && o.alg === "aes-256-gcm" && typeof o.iv === "string" && typeof o.tag === "string" && typeof o.ciphertext === "string";
}

function encryptPayload(plaintext: string, key: Buffer): EncryptedEnvelope {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    v: 1,
    alg: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

function decryptPayload(env: EncryptedEnvelope, key: Buffer): string {
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(env.iv, "base64"));
  decipher.setAuthTag(Buffer.from(env.tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(env.ciphertext, "base64")), decipher.final()]).toString("utf8");
}

/**
 * Atomic 0600 AES-256-GCM encrypted store for the owner's personal Feishu Web session.
 * Key resolution order: `FEISHU_GW_KEY` / `PA_FEISHU_WEB_KEY` > systemd `CREDENTIALS_DIRECTORY/feishu-gw-key`
 * (`feishu-web-key`) > strict 0600 local `<data_dir>/gw.key`, so session cookies are never written to disk in plaintext.
 */
export class WebLoginStore {
  readonly dataDir: string;
  readonly file: string;
  readonly keyFile: string;

  constructor(dataDir: string, filename = "feishu-web.json") {
    this.dataDir = path.resolve(dataDir);
    this.keyFile = gatewayKeyFilePath(this.dataDir);
    const external = process.env.FEISHU_GW_CRED_FILE?.trim() || process.env.PA_FEISHU_WEB_CRED_FILE?.trim();
    this.file = external ? path.resolve(external) : path.join(this.dataDir, filename);
  }

  static hasEncryptionKey(dataDir?: string): boolean {
    return resolveEncryptionKeyInfo(dataDir).key !== undefined;
  }

  hasEncryptionKey(): boolean {
    return resolveEncryptionKeyInfo(this.dataDir).key !== undefined;
  }

  inspectEncryptionKey(): EncryptionKeyInspection {
    return inspectEncryptionKey(this.dataDir);
  }

  exists(): boolean {
    return fs.existsSync(this.file);
  }

  inspect(): WebLoginInspectResult {
    if (!fs.existsSync(this.file)) return { status: "missing" };
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(fs.readFileSync(this.file, "utf8")) as unknown;
    } catch {
      return { status: "invalid" };
    }
    if (!isEncryptedEnvelope(rawJson)) {
      return { status: "plaintext_rejected" };
    }
    const resolved = resolveEncryptionKeyInfo(this.dataDir);
    if (!resolved.key) {
      return { status: "missing_key", ...(resolved.error ? { keyError: resolved.error } : {}) };
    }
    try {
      const parsed = JSON.parse(decryptPayload(rawJson, resolved.key)) as Partial<WebLogin>;
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.cookies) || typeof parsed.owner_id !== "string" || !parsed.owner_id) {
        return { status: "invalid" };
      }
      return {
        status: "ok",
        login: {
          cookies: parsed.cookies,
          owner_id: parsed.owner_id,
          owner_name: typeof parsed.owner_name === "string" ? parsed.owner_name : "",
          owner_open_id: typeof parsed.owner_open_id === "string" && parsed.owner_open_id ? parsed.owner_open_id : undefined,
          session_id: typeof parsed.session_id === "string" && parsed.session_id ? parsed.session_id : undefined,
          updated_at: typeof parsed.updated_at === "string" ? parsed.updated_at : undefined,
        },
      };
    } catch {
      return { status: "invalid" };
    }
  }

  load(): WebLogin | undefined {
    const res = this.inspect();
    return res.status === "ok" ? res.login : undefined;
  }

  save(login: WebLogin): WebLogin {
    return this.withLock(() => this.saveUnlocked(login));
  }

  private saveUnlocked(login: WebLogin): WebLogin {
    const resolved = resolveEncryptionKeyInfo(this.dataDir);
    if (!resolved.key) {
      const reason = resolved.error ? `（${resolved.error}）` : "";
      throw new Error(
        `保存个人 Web 凭据必须配置加密密钥${reason}（运行 feishu-gateway init 生成 0600 密钥文件 gw.key，或设置环境变量 FEISHU_GW_KEY / PA_FEISHU_WEB_KEY，或通过 systemd LoadCredential 提供 feishu-gw-key / feishu-web-key），拒绝明文写入磁盘`,
      );
    }
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.${path.basename(this.file)}.${process.pid}.${Date.now()}.tmp`);
    const payload: WebLogin = {
      owner_id: login.owner_id,
      owner_name: login.owner_name,
      ...(login.owner_open_id ? { owner_open_id: login.owner_open_id } : {}),
      session_id: login.session_id || crypto.randomUUID(),
      cookies: login.cookies,
      updated_at: new Date().toISOString(),
    };
    const serialized = JSON.stringify(encryptPayload(JSON.stringify(payload), resolved.key), null, 2) + "\n";
    let fd: number | undefined;
    try {
      fd = fs.openSync(tmp, "w", 0o600);
      fs.writeFileSync(fd, serialized, "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, this.file);
      fsyncDirBestEffort(dir);
    } catch (e) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close error
        }
      }
      fs.rmSync(tmp, { force: true });
      throw e;
    }
    return payload;
  }

  /**
   * 仅当磁盘凭据仍存在且属于同一会话（同 owner_id 与 session_id）时才持久化轮换后的 Cookie，
   * 防止 `pa context web-logout` 或重新登录后被运行中的常驻进程回写旧凭据。
   */
  saveIfSessionMatches(login: WebLogin): WebLogin | null {
    // 与 save() / clear() 共用文件锁：检查与写回之间不能插入 web-login 或 web-logout
    return this.withLock(() => {
      const current = this.load();
      if (!current) return null;
      if (current.owner_id !== login.owner_id) return null;
      if (current.session_id && current.session_id !== login.session_id) return null;
      return this.saveUnlocked({
        ...login,
        owner_open_id: login.owner_open_id || current.owner_open_id,
        session_id: current.session_id ?? login.session_id,
      });
    });
  }

  clear(): void {
    this.withLock(() => fs.rmSync(this.file, { force: true }));
  }

  /** 跨进程互斥（复用 Node 内置 SQLite `BEGIN IMMEDIATE` 内核文件锁：进程崩溃/SIGKILL 自动释放，无陈旧锁与误删竞态） */
  private withLock<T>(fn: () => T): T {
    const lock = `${this.file}.lock.db`;
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    if (!fs.existsSync(lock)) {
      const fd = fs.openSync(lock, "a", 0o600);
      fs.closeSync(fd);
    }
    const db = new DatabaseSync(lock);
    let locked = false;
    try {
      db.exec("PRAGMA busy_timeout = 10000");
      db.exec("BEGIN IMMEDIATE");
      locked = true;
      return fn();
    } finally {
      if (locked) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore
        }
      }
      db.close();
    }
  }
}
