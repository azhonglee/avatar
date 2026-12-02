import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import type { GatewayConfig } from "./config.ts";
import {
  CHAT_KIND_P2P,
  ChatNotWritableError,
  FeishuWebClient,
  GatewayError,
  isGroupChat,
  isUsableWebMessage,
  LogoutError,
  logoutWebSession,
  MediaSizeUnknownError,
  MediaValidationError,
  MessageNotFoundError,
  MessageScopeMismatchError,
  SessionNeedsLoginError,
  UnusableOriginalMessageError,
  USER_SENDER_TYPE,
  WebHttpError,
  WebLoginStore,
  type FeishuWebClientOptions,
  type ListenerState,
  type VerifiedMediaResult,
  type VerifiedReplyResult,
  type WebEndpoints,
  type WebLogin,
  type WebMessage,
  type WebReactionChange,
} from "./feishu-web/index.ts";
import {
  CID_RE,
  GatewayHttpError,
  MAX_CLIENT_DENY_RULE_LEN,
  MAX_CLIENT_DENY_RULES,
  MAX_CONTEXT_LIMIT,
  MAX_MEDIA_BYTES,
  MAX_RECENT_MESSAGES_LIMIT,
  MAX_REPLY_TEXT_BYTES,
  REACTION_TYPE_RE,
  SAFE_GATEWAY_ID_RE,
  type GatewayAnchor,
  type GatewayChatDetails,
  type GatewayContextRequest,
  type GatewayContextResponse,
  type GatewayDeliveryStatus,
  type GatewayEvent,
  type GatewayEventsResponse,
  type GatewayHealth,
  type GatewayMediaDownloadResponse,
  type GatewayMediaSendRequest,
  type GatewayMediaSendResult,
  type GatewayMention,
  type GatewayMessagePayload,
  type GatewayMessagesListRequest,
  type GatewayMessagesListResponse,
  type GatewayReactionEventPayload,
  type GatewayReactionRequest,
  type GatewayReactionResult,
  type GatewayReplyRequest,
  type GatewayStatus,
} from "./protocol.ts";
import type { GatewayPersistedState, GatewayStore } from "./store.ts";

/**
 * 飞书个人 Web 独立网关核心服务。
 *
 * 职责边界：
 *   - 独占 AES-256-GCM 加密会话凭据（WebLoginStore）与 Frontier WSS 长连接；
 *   - 强制执行网关侧 deny_chats 黑名单（客户端不可覆盖），先落独立 SQLite 缓存再向飞书 ACK；
 *   - 实时向已订阅的 SSE 消费者广播增量事件与状态变化；
 *   - 仅当 allow_reply=true 且调用方持有独立 reply_token 时，才执行带网关侧 cid 幂等账本与独立回读确认的回复。
 */

export const GATEWAY_BOUND_OWNER_KEY = "bound_owner_id";
const CRED_WATCH_INTERVAL_MS = 3_000;
const PRUNE_INTERVAL_MS = 3_600_000;
const LAST_MSG_PERSIST_INTERVAL_MS = 15_000;
const MAX_INT32 = 0x7fffffff;

function trimMessageWithMentions(
  rawText: string,
  mentions: readonly GatewayMention[],
): { text: string; mentions: GatewayMention[] } {
  const trimmedStart = rawText.trimStart();
  const lead = rawText.length - trimmedStart.length;
  const text = trimmedStart.trimEnd();
  if (!mentions.length || (lead === 0 && text.length === rawText.length)) {
    return { text, mentions: [...mentions] };
  }
  const shifted = mentions.map((m) => {
    const start = m.start - lead;
    const end = m.end - lead;
    if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end > start && end <= text.length) {
      return { ...m, start, end };
    }
    return { ...m };
  });
  return { text, mentions: shifted };
}

export interface GatewayServiceOptions {
  clientOptions?: FeishuWebClientOptions;
  watchIntervalMs?: number;
  pruneIntervalMs?: number;
  onLog?: (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function normalizeChatName(name: string): string {
  return name.trim().replace(/^私聊[：:]\s*/, "").trim();
}

function isValidGatewayId(id: string): boolean {
  return !!id && id !== "." && id !== ".." && SAFE_GATEWAY_ID_RE.test(id);
}

interface SignedMessageCursor {
  owner: string;
  chat: string;
  before: string;
}

function signMessageCursor(payload: SignedMessageCursor, secret: Buffer): string {
  const raw = Buffer.from(JSON.stringify(payload), "utf8");
  const sig = crypto.createHmac("sha256", secret).update(raw).digest("hex");
  return `${raw.toString("base64url")}.${sig}`;
}

function verifyMessageCursor(rawCursor: string, expectedOwner: string, expectedChat: string, secret: Buffer): string | undefined {
  if (!rawCursor || rawCursor.length > 512) return undefined;
  const parts = rawCursor.split(".");
  if (parts.length !== 2) return undefined;
  const [encoded, sigHex] = parts;
  if (!encoded || !sigHex || !/^[0-9a-f]{64}$/i.test(sigHex)) return undefined;
  let data: Buffer;
  try {
    data = Buffer.from(encoded, "base64url");
  } catch {
    return undefined;
  }
  const actualSig = Buffer.from(sigHex, "hex");
  const expectedSig = crypto.createHmac("sha256", secret).update(data).digest();
  if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(data.toString("utf8")) as Partial<SignedMessageCursor>;
    if (
      parsed.owner !== expectedOwner ||
      parsed.chat !== expectedChat ||
      typeof parsed.before !== "string" ||
      !isValidGatewayId(parsed.before)
    ) {
      return undefined;
    }
    return parsed.before;
  } catch {
    return undefined;
  }
}

function hashReplyText(text: string): string {
  return crypto.createHash("sha256").update(text.replace(/\r\n/g, "\n").trim(), "utf8").digest("hex");
}

function hashMediaRequest(mediaKind: "image" | "file", name: string, dataSha256: string, replyTo: string): string {
  return crypto
    .createHash("sha256")
    .update(`media-v1\0${mediaKind}\0${name}\0${dataSha256}\0${replyTo}`, "utf8")
    .digest("hex");
}

function decodeStrictBase64(raw: string): Buffer {
  const cleaned = raw.trim();
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new GatewayHttpError(400, "invalid_media", "data_base64 不是合法的 Base64 编码", true);
  }
  const maxEncodedLen = Math.ceil(MAX_MEDIA_BYTES / 3) * 4;
  if (cleaned.length > maxEncodedLen) {
    throw new GatewayHttpError(400, "media_too_large", `媒体体积超过上限（${MAX_MEDIA_BYTES} 字节）`, true);
  }
  const buf = Buffer.from(cleaned, "base64");
  if (buf.length < 1 || buf.length > MAX_MEDIA_BYTES) {
    throw new GatewayHttpError(400, "media_too_large", `媒体体积必须在 1..${MAX_MEDIA_BYTES} 字节之间`, true);
  }
  if (buf.toString("base64") !== cleaned) {
    throw new GatewayHttpError(400, "invalid_media", "data_base64 含有非规范填充字符", true);
  }
  return buf;
}

function isCredentialDeniedError(err: unknown): boolean {
  return err instanceof SessionNeedsLoginError || (err instanceof WebHttpError && err.code === "credential_denied");
}

function isDefinitiveNonCreationError(err: unknown): boolean {
  if (err instanceof WebHttpError && err.status !== undefined) return [400, 401, 403, 404].includes(err.status);
  if (err instanceof GatewayError) return !err.emptyPayload && typeof err.status === "number" && err.status !== 0;
  return false;
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    t.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function validateAnchor(raw: unknown): GatewayAnchor {
  if (!raw || typeof raw !== "object") {
    throw new GatewayHttpError(400, "invalid_request", "缺少有效的 anchor 对象", true);
  }
  const a = raw as Record<string, unknown>;
  if (typeof a.id !== "string" || !a.id.trim()) {
    throw new GatewayHttpError(400, "invalid_request", "缺少有效的 anchor.id", true);
  }
  if (typeof a.conversationId !== "string" || !a.conversationId.trim()) {
    throw new GatewayHttpError(400, "invalid_request", "缺少有效的 anchor.conversationId", true);
  }
  const pos = a.position ?? 0;
  if (typeof pos !== "number" || !Number.isSafeInteger(pos) || pos < 0 || pos > MAX_INT32) {
    throw new GatewayHttpError(400, "invalid_request", "anchor.position 必须是 0..2147483647 范围内的整数", true);
  }
  for (const field of ["rootId", "parentId", "threadId"] as const) {
    if (a[field] !== undefined && typeof a[field] !== "string") {
      throw new GatewayHttpError(400, "invalid_request", `anchor.${field} 必须是字符串`, true);
    }
  }
  const createdAtMs = a.createdAtMs ?? 0;
  if (typeof createdAtMs !== "number" || !Number.isFinite(createdAtMs) || createdAtMs < 0) {
    throw new GatewayHttpError(400, "invalid_request", "anchor.createdAtMs 必须是非负有限数字", true);
  }
  return {
    id: a.id.trim(),
    conversationId: a.conversationId.trim(),
    rootId: (a.rootId as string | undefined) ?? "",
    parentId: (a.parentId as string | undefined) ?? "",
    threadId: (a.threadId as string | undefined) ?? "",
    position: pos,
    createdAtMs,
  };
}

/** 核验登录账号与当前网关数据目录的绑定关系，避免误扫他人账号污染网关缓存。 */
export function verifyLoginForGateway(store: GatewayStore, login: WebLogin, opts: { forceSwitch?: boolean } = {}): void {
  const bound = (store.getKv(GATEWAY_BOUND_OWNER_KEY) ?? "").trim();
  if (bound && bound !== login.owner_id && !opts.forceSwitch) {
    throw new Error(
      `当前网关已绑定个人 Web 账号 ${bound}，与本次登录账号 ${login.owner_id} 不一致；如确需切换请追加 --force-switch-account`,
    );
  }
}

/**
 * 核验并提交一次新的网关登录凭据：
 *   - 若未切换账号，保存加密凭据并记录 bound_owner_id；
 *   - 若通过 --force-switch-account 切换到新账号，先落盘新凭据，再原子清空旧账号事件/消息/会话/投递库并轮换 db_epoch。
 */
export function commitGatewayLogin(
  store: GatewayStore,
  loginStore: WebLoginStore,
  login: WebLogin,
  opts: { forceSwitch?: boolean } = {},
): { saved: WebLogin; switched: boolean; previousOwnerId: string; dbEpoch?: string } {
  verifyLoginForGateway(store, login, opts);
  const previousOwnerId = (store.getKv(GATEWAY_BOUND_OWNER_KEY) ?? "").trim();
  const switched = !!previousOwnerId && previousOwnerId !== login.owner_id;
  const saved = loginStore.save(login);
  if (switched) {
    const { db_epoch } = store.resetForAccountSwitch(saved.owner_id);
    return { saved, switched: true, previousOwnerId, dbEpoch: db_epoch };
  }
  store.setKv(GATEWAY_BOUND_OWNER_KEY, saved.owner_id);
  store.clearLogoutFence();
  return { saved, switched: false, previousOwnerId };
}

export interface GatewayLogoutReport {
  ok: boolean;
  mode: "official" | "local_only" | "noop";
  state: "confirmed" | "unknown" | "failed" | "not_logged_in";
  serverAccepted: boolean;
  sessionRevoked: boolean;
  alreadyRevoked?: boolean;
  message: string;
}

/**
 * 网关个人 Web 注销：
 *   - 默认执行官方服务端注销（scope="current" + 独立旧凭据 401/403 核验），请求前先落持久化 logout_fence；
 *   - 结果不明时保留 logout_fence (unknown) 阻止常驻网关恢复旧会话，且绝不自动重试；
 *   - 指定 localOnly 时仅清除本地加密凭据与 fence（供离线/紧急降级使用）。
 */
export async function performGatewayLogout(
  store: GatewayStore,
  loginStore: WebLoginStore,
  opts: {
    localOnly?: boolean;
    endpoints?: Partial<WebEndpoints>;
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {},
): Promise<GatewayLogoutReport> {
  if (opts.localOnly) {
    loginStore.clear();
    store.deleteKv("state");
    store.clearLogoutFence();
    return {
      ok: true,
      mode: "local_only",
      state: "confirmed",
      serverAccepted: false,
      sessionRevoked: false,
      message: `已清除本地加密凭据（${loginStore.file}）与注销护栏（未调用飞书服务端注销接口）。`,
    };
  }

  const existingFence = store.getLogoutFence();
  if (existingFence && (existingFence.state === "pending" || existingFence.state === "unknown")) {
    return {
      ok: false,
      mode: "official",
      state: "unknown",
      serverAccepted: false,
      sessionRevoked: false,
      message:
        "上次官方注销结果不明确，已阻止自动恢复旧会话且拒绝盲目重试；确认飞书端状态后可重新执行 `feishu-gateway login`，或用 `feishu-gateway logout --local-only` 仅清理本地记录。",
    };
  }

  const inspected = loginStore.inspect();
  if (inspected.status === "missing") {
    store.deleteKv("state");
    store.clearLogoutFence();
    return {
      ok: true,
      mode: "noop",
      state: "not_logged_in",
      serverAccepted: false,
      sessionRevoked: false,
      message: "当前网关未保存个人 Web 登录凭据，无需注销。",
    };
  }
  if (inspected.status !== "ok") {
    throw new Error(
      `本地加密凭据状态异常（${inspected.status}${inspected.keyError ? `：${inspected.keyError}` : ""}），无法执行服务端注销；请核对密钥，或使用 \`feishu-gateway logout --local-only\` 仅清除本地文件。`,
    );
  }

  const login = inspected.login;
  let logoutSent = false;

  try {
    const res = await logoutWebSession(login, {
      endpoints: opts.endpoints,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
      onBeforeLogout: () => {
        logoutSent = true;
        store.setLogoutFence({
          state: "pending",
          owner_id: login.owner_id,
          session_id: login.session_id ?? "",
          updated_at: Date.now(),
        });
      },
    });
    if (!res.sessionRevoked) {
      if (logoutSent) {
        store.setLogoutFence({
          state: "unknown",
          owner_id: login.owner_id,
          session_id: login.session_id ?? "",
          updated_at: Date.now(),
          reason: "服务端未确认旧会话已吊销",
        });
      }
      return {
        ok: false,
        mode: "official",
        state: logoutSent ? "unknown" : "failed",
        serverAccepted: res.serverAccepted,
        sessionRevoked: false,
        message: "官方注销结果不明确（未确认旧会话吊销），已写入注销护栏阻止旧会话恢复，请勿盲目重试。",
      };
    }
    store.setLogoutFence({
      state: "confirmed",
      owner_id: login.owner_id,
      session_id: login.session_id ?? "",
      updated_at: Date.now(),
    });
    loginStore.clear();
    store.deleteKv("state");
    return {
      ok: true,
      mode: "official",
      state: "confirmed",
      serverAccepted: res.serverAccepted,
      sessionRevoked: true,
      ...(res.alreadyRevoked ? { alreadyRevoked: true } : {}),
      message: res.alreadyRevoked
        ? `服务端会话此前已失效（401/403），已清除本地加密凭据（${loginStore.file}）。`
        : `官方注销成功（scope=current，旧凭据独立探活已确认吊销），已清除本地加密凭据（${loginStore.file}）。`,
    };
  } catch (err) {
    const serverAccepted = err instanceof LogoutError ? err.result.serverAccepted : false;
    const reason = errMsg(err);
    if (!logoutSent) {
      return {
        ok: false,
        mode: "official",
        state: "failed",
        serverAccepted: false,
        sessionRevoked: false,
        message: `${reason}（尚未发出服务端注销请求，当前会话未被锁定，排查网络后可重试官方注销）`,
      };
    }
    store.setLogoutFence({
      state: "unknown",
      owner_id: login.owner_id,
      session_id: login.session_id ?? "",
      updated_at: Date.now(),
      reason,
    });
    return {
      ok: false,
      mode: "official",
      state: "unknown",
      serverAccepted,
      sessionRevoked: false,
      message: `${reason}（已写入注销护栏阻止网关恢复旧会话；如需仅清除本地文件请用 --local-only）`,
    };
  }
}

export class FeishuGatewayService {
  readonly cfg: GatewayConfig;
  readonly store: GatewayStore;
  readonly loginStore: WebLoginStore;
  private readonly opts: GatewayServiceOptions;
  private readonly emitter = new EventEmitter();
  private readonly inFlightCids = new Set<string>();
  private client: FeishuWebClient | undefined;
  private stopCtrl: AbortController | undefined;
  private supervisorPromise: Promise<void> | undefined;
  private pruneTimer: NodeJS.Timeout | undefined;
  private lastMsgPersistedAt = 0;
  private state: GatewayPersistedState;

  constructor(cfg: GatewayConfig, store: GatewayStore, opts: GatewayServiceOptions = {}) {
    this.cfg = cfg;
    this.store = store;
    this.opts = opts;
    this.loginStore = new WebLoginStore(cfg.dataDir);
    this.emitter.setMaxListeners(128);
    if (this.hasDenyRules()) {
      const scrubbed = this.store.scrubDeniedMessages((chatId, chatName) => this.isDeniedChat(chatId, chatName));
      if (scrubbed > 0) {
        this.log("info", "已按最新 deny_chats 规则擦除历史缓存消息", { scrubbed });
      }
    }
    const saved = this.store.loadState();
    const login = this.loginStore.load();
    this.state = saved ?? {
      state: "idle",
      owner_id: login?.owner_id ?? "",
      owner_name: login?.owner_name ?? "",
      since: 0,
      last_message_at: null,
      last_error: "",
    };
  }

  private log(level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>): void {
    if (this.opts.onLog) {
      this.opts.onLog(level, msg, data);
      return;
    }
    const line = JSON.stringify({ t: new Date().toISOString(), level, service: "feishu-gateway", msg, ...(data ?? {}) });
    process.stderr.write(line + "\n");
  }

  onEvent(listener: (ev: GatewayEvent) => void): () => void {
    this.emitter.on("event", listener);
    return () => this.emitter.off("event", listener);
  }

  onStatus(listener: (st: GatewayStatus) => void): () => void {
    this.emitter.on("status", listener);
    return () => this.emitter.off("status", listener);
  }

  private persistState(patch: Partial<GatewayPersistedState>, broadcast = true): void {
    this.state = { ...this.state, ...patch };
    try {
      this.store.saveState(this.state);
    } catch {
      // ignore storage failure while reporting state (e.g., during shutdown)
    }
    if (broadcast) {
      try {
        this.emitter.emit("status", this.status());
      } catch {
        // ignore if store was closed during shutdown
      }
    }
  }

  private sessionKeyOf(login: WebLogin | undefined): string {
    if (!login) return "";
    return `${login.owner_id}:${login.session_id ?? ""}`;
  }

  /** 检查持久化 logout_fence：一旦存在 pending/unknown（或仍存在活跃客户端/残留凭据的 confirmed）护栏，一律阻断加载、续期或使用旧会话。 */
  private activeLogoutFenceError(hasActiveSession?: unknown): string | undefined {
    let fence: ReturnType<GatewayStore["getLogoutFence"]>;
    try {
      fence = this.store.getLogoutFence();
    } catch {
      return undefined;
    }
    if (!fence) return undefined;
    if (fence.state === "pending" || fence.state === "unknown") {
      const detail = fence.reason ? `（${fence.reason}）` : "";
      return `上次官方注销结果不明确${detail}，已阻止自动恢复旧会话；请确认飞书端状态后重新执行 feishu-gateway login（或使用 feishu-gateway logout --local-only 清理）`;
    }
    if (fence.state === "confirmed" && hasActiveSession) {
      return "检测到已确认注销的残留本地凭据或旧会话，已阻止继续使用；请重新执行 feishu-gateway login";
    }
    return undefined;
  }

  private logoutFenceStamp(): string {
    try {
      const fence = this.store.getLogoutFence();
      return fence ? `${fence.state}:${fence.updated_at}` : "";
    } catch {
      return "";
    }
  }

  private confirmSessionIfActive(updated: WebLogin): WebLogin | false {
    if (this.activeLogoutFenceError(updated)) return false;
    return this.loginStore.saveIfSessionMatches(updated) ?? false;
  }

  /** 返回当前仍与 bound_owner_id 一致且未命中 logout_fence 的活跃长连接客户端（切号/注销后 watchTimer 尚未触发前视为失效）。 */
  private getActiveClient(): FeishuWebClient | undefined {
    const client = this.client;
    if (!client) return undefined;
    if (this.activeLogoutFenceError(true)) return undefined;
    const bound = (this.store.getKv(GATEWAY_BOUND_OWNER_KEY) ?? "").trim();
    if (bound && client.owner().id !== bound) return undefined;
    return client;
  }

  hasDenyRules(): boolean {
    return this.cfg.deny_chats.some((r) => r.trim().length > 0);
  }

  /** 网关侧不可被客户端绕过的黑名单判定（支持原生 ID、pw_chat:<id> 与群名/私聊名关键字）。 */
  isDeniedChat(chatId: string, chatName: string): boolean {
    return this.matchesRules(this.cfg.deny_chats, chatId, chatName);
  }

  /** 规则列表是否命中该会话（原生 ID、pw_chat:<id>、名称包含关键字或规范化私聊名一致） */
  private matchesRules(rules: readonly string[], chatId: string, chatName: string): boolean {
    const ids = new Set([chatId, `pw_chat:${chatId}`]);
    const normChat = normalizeChatName(chatName);
    for (const raw of rules) {
      const rule = raw.trim();
      if (!rule) continue;
      if (ids.has(rule)) return true;
      if (!chatName) continue;
      if (chatName.includes(rule)) return true;
      const normRule = normalizeChatName(rule);
      if (normRule && normChat === normRule) return true;
    }
    return false;
  }

  /** 精确会话名规则是否命中（不做子串匹配，用于静音会话名与 oc_ 反查群名，避免短名称误拦无关群聊） */
  private matchesExactNameRules(rules: readonly string[], chatName: string): boolean {
    if (!chatName || !rules.length) return false;
    const normChat = normalizeChatName(chatName);
    for (const raw of rules) {
      const rule = raw.trim();
      if (!rule) continue;
      if (chatName === rule) return true;
      const normRule = normalizeChatName(rule);
      if (normRule && normChat === normRule) return true;
    }
    return false;
  }

  /** 按游标拉取事件，并对输出层再次执行网关 deny_chats 兜底过滤。 */
  listEvents(after = 0, limit = 200): GatewayEventsResponse {
    const page = this.store.listEvents(after, limit);
    if (!this.hasDenyRules()) return page;
    return {
      ...page,
      events: page.events.filter((ev) => {
        if (ev.kind === "delete") return true;
        if (ev.kind === "reaction") {
          return !this.isDeniedChat(ev.chat_id, ev.reaction.chatName || this.store.getChatName(ev.chat_id));
        }
        return !this.isDeniedChat(ev.chat_id, ev.message.chatName || this.store.getChatName(ev.chat_id));
      }),
    };
  }

  status(): GatewayStatus {
    const inspected = this.loginStore.inspect();
    const rawLogin = inspected.status === "ok" ? inspected.login : undefined;
    const fenceErr = this.activeLogoutFenceError(rawLogin);
    const login = fenceErr ? undefined : rawLogin;
    let stats = { min_seq: 0, latest_seq: 0, cached_events: 0 };
    let epoch = "";
    try {
      stats = this.store.seqStats();
      epoch = this.store.dbEpoch();
    } catch {
      // ignore if DB already closed
    }
    let state = this.state.state;
    let lastError = this.state.last_error;

    if (fenceErr) {
      state = "needs_login";
      lastError = fenceErr;
    } else if (!login) {
      if (inspected.status === "missing_key") {
        state = "needs_login";
        lastError = inspected.keyError
          ? `解密密钥不可用：${inspected.keyError}`
          : "缺少解密密钥（运行 feishu-gateway init 生成 gw.key，或配置 FEISHU_GW_KEY / PA_FEISHU_WEB_KEY / CREDENTIALS_DIRECTORY/feishu-gw-key）";
      } else if (inspected.status === "plaintext_rejected") {
        state = "needs_login";
        lastError = "检测到未加密旧凭据文件，请设置密钥后在网关侧重新执行 feishu-gateway login";
      } else if (inspected.status === "invalid") {
        state = "needs_login";
        lastError = "加密凭据解密失败或已损坏，请核对加密密钥或在网关侧重新执行 feishu-gateway login";
      } else if (state === "idle") {
        state = "needs_login";
      }
    }

    return {
      state,
      logged_in: !!login,
      credential_status: inspected.status,
      owner_id: login?.owner_id || this.state.owner_id,
      owner_name: login?.owner_name || this.state.owner_name,
      since: this.state.since,
      last_message_at: this.state.last_message_at,
      last_error: lastError,
      allow_reply: this.cfg.allow_reply,
      min_seq: stats.min_seq,
      latest_seq: stats.latest_seq,
      cached_events: stats.cached_events,
      ...(epoch ? { db_epoch: epoch } : {}),
    };
  }

  health(): GatewayHealth {
    const st = this.status();
    return {
      ok: true,
      state: st.state,
      logged_in: st.logged_in,
      latest_seq: st.latest_seq,
      allow_reply: st.allow_reply,
    };
  }

  async verifyStatus(signal?: AbortSignal): Promise<GatewayStatus> {
    const inspected = this.loginStore.inspect();
    const fenceErr = this.activeLogoutFenceError(inspected.status === "ok" ? inspected.login : undefined);
    if (fenceErr) {
      throw new GatewayHttpError(409, "logout_fence_active", fenceErr, true, this.status());
    }
    if (inspected.status !== "ok") {
      const st = this.status();
      throw new GatewayHttpError(409, `credential_${inspected.status}`, st.last_error || "尚未完成个人 Web 扫码登录", true, st);
    }
    try {
      verifyLoginForGateway(this.store, inspected.login);
    } catch (e) {
      throw new GatewayHttpError(409, "account_mismatch", errMsg(e), true, this.status());
    }
    try {
      const client = await FeishuWebClient.connect(
        inspected.login,
        {
          ...this.opts.clientOptions,
          onSessionConfirmed: (updated) => this.confirmSessionIfActive(updated),
        },
        signal,
      );
      const owner = client.owner();
      this.persistState({ owner_id: owner.id, owner_name: owner.name });
      return { ...this.status(), owner_id: owner.id, owner_name: owner.name, verified: true };
    } catch (e) {
      const permanent = isCredentialDeniedError(e);
      throw new GatewayHttpError(503, permanent ? "needs_login" : "verify_failed", errMsg(e), permanent, this.status());
    }
  }

  start(): { stop(): Promise<void> } {
    this.stopCtrl?.abort();
    const ctrl = new AbortController();
    this.stopCtrl = ctrl;
    this.supervisorPromise = this.runSupervisor(ctrl.signal).catch((e) => {
      if (!ctrl.signal.aborted) {
        this.log("error", "网关监管循环异常退出", { err: errMsg(e) });
      }
    });
    const pruneMs = this.opts.pruneIntervalMs ?? PRUNE_INTERVAL_MS;
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    this.pruneTimer = setInterval(() => {
      try {
        const res = this.store.prune(this.cfg.retention_days, this.cfg.delivery_retention_days);
        if (res.events > 0 || res.deliveries > 0) {
          this.log("info", "已清理过期网关缓存", res);
        }
      } catch (e) {
        this.log("warn", "清理网关缓存失败", { err: errMsg(e) });
      }
    }, pruneMs);
    this.pruneTimer.unref?.();
    return { stop: () => this.stop() };
  }

  async stop(): Promise<void> {
    this.stopCtrl?.abort();
    this.stopCtrl = undefined;
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = undefined;
    }
    const p = this.supervisorPromise;
    this.supervisorPromise = undefined;
    if (p) await p;
    this.client = undefined;
  }

  private async runSupervisor(signal: AbortSignal): Promise<void> {
    const watchMs = this.opts.watchIntervalMs ?? CRED_WATCH_INTERVAL_MS;
    let connectDelayMs = 2_000;
    let connectDenials = 0;
    let failedSessionKey = "";

    const handleState = (next: ListenerState, detail = "") => {
      this.persistState({
        state: next,
        owner_id: this.client?.owner().id ?? this.state.owner_id,
        owner_name: this.client?.owner().name ?? this.state.owner_name,
        since: Date.now(),
        last_error: next === "listening" || next === "stopped" ? "" : detail,
      });
    };

    while (!signal.aborted) {
      const inspected = this.loginStore.inspect();
      const rawLogin = inspected.status === "ok" ? inspected.login : undefined;
      const fenceErr = this.activeLogoutFenceError(rawLogin);
      const login = fenceErr ? undefined : rawLogin;
      const boundOwner = (this.store.getKv(GATEWAY_BOUND_OWNER_KEY) ?? "").trim();
      const curEpoch = this.store.dbEpoch();
      const curFence = this.logoutFenceStamp();
      const curKey = `${this.sessionKeyOf(login)}:${boundOwner}:${curEpoch}:${curFence}`;

      if (fenceErr) {
        if (this.state.state !== "needs_login" || this.state.last_error !== fenceErr) {
          handleState("needs_login", fenceErr);
        }
        await waitAbortable(watchMs, signal);
        continue;
      }

      if (!login) {
        const msg =
          inspected.status === "missing_key"
            ? inspected.keyError
              ? `加密密钥不可用：${inspected.keyError}`
              : "缺少加密密钥（运行 feishu-gateway init 生成 gw.key，或配置 FEISHU_GW_KEY / PA_FEISHU_WEB_KEY / CREDENTIALS_DIRECTORY/feishu-gw-key）"
            : inspected.status === "plaintext_rejected"
              ? "检测到明文凭据文件，请配置密钥并运行 `feishu-gateway login`"
              : inspected.status === "invalid"
                ? "加密凭据解密失败或已损坏，请核对加密密钥或重新运行 `feishu-gateway login`"
                : "尚未完成个人 Web 扫码登录，请运行 `feishu-gateway login`";
        if (this.state.state !== "needs_login" || this.state.last_error !== msg) {
          handleState("needs_login", msg);
        }
        await waitAbortable(watchMs, signal);
        continue;
      }

      if (failedSessionKey && curKey === failedSessionKey) {
        await waitAbortable(watchMs, signal);
        continue;
      }
      failedSessionKey = "";

      try {
        verifyLoginForGateway(this.store, login);
      } catch (err) {
        failedSessionKey = curKey;
        handleState("needs_login", errMsg(err));
        await waitAbortable(watchMs, signal);
        continue;
      }

      if (this.state.owner_id && this.state.owner_id !== login.owner_id) {
        this.state = {
          state: "idle",
          owner_id: login.owner_id,
          owner_name: login.owner_name,
          since: 0,
          last_message_at: null,
          last_error: "",
        };
      }

      const sessionCtrl = new AbortController();
      const onOuterAbort = () => sessionCtrl.abort();
      signal.addEventListener("abort", onOuterAbort, { once: true });

      const watchTimer = setInterval(() => {
        if (sessionCtrl.signal.aborted) return;
        try {
          const latest = this.loginStore.load();
          const latestBound = (this.store.getKv(GATEWAY_BOUND_OWNER_KEY) ?? "").trim();
          const latestEpoch = this.store.dbEpoch();
          const latestFence = this.logoutFenceStamp();
          if (`${this.sessionKeyOf(latest)}:${latestBound}:${latestEpoch}:${latestFence}` !== curKey) {
            sessionCtrl.abort();
          }
        } catch (err) {
          this.log("warn", "轮询网关凭据或绑定状态失败", { err: errMsg(err) });
        }
      }, watchMs);
      watchTimer.unref?.();

      try {
        handleState("connecting");
        const client = await FeishuWebClient.connect(
          login,
          {
            ...this.opts.clientOptions,
            onSessionConfirmed: (updated) => this.confirmSessionIfActive(updated),
          },
          sessionCtrl.signal,
        );
        this.client = client;
        if (!this.store.getKv(GATEWAY_BOUND_OWNER_KEY)) {
          this.store.setKv(GATEWAY_BOUND_OWNER_KEY, client.owner().id);
        }
        connectDelayMs = 2_000;
        connectDenials = 0;
        this.log("info", "飞书个人 Web 网关已连接", { owner_id: client.owner().id, owner_name: client.owner().name });

        await client.listen({
          signal: sessionCtrl.signal,
          onMessage: async (msg) => {
            await this.handleMessage(msg, client, sessionCtrl.signal);
          },
          onReaction: async (change, cbSignal) => {
            await this.handleReactionPush(change, client, cbSignal);
          },
          shouldDeliverInvalid: (msg) => !!msg.id && this.store.hasKnownMessage(msg.id),
          onState: (next, detail) => {
            if (!sessionCtrl.signal.aborted) handleState(next, detail);
          },
          onWarn: (m) => this.log("warn", m),
        });
      } catch (err) {
        if (signal.aborted) break;
        this.client = undefined;
        if (sessionCtrl.signal.aborted) continue;

        const msg = errMsg(err);
        if (err instanceof SessionNeedsLoginError) {
          failedSessionKey = curKey;
          handleState("needs_login", msg);
          await waitAbortable(watchMs, signal);
        } else if (err instanceof WebHttpError && err.code === "credential_denied") {
          connectDenials++;
          if (connectDenials >= 3) {
            failedSessionKey = curKey;
            handleState("needs_login", msg);
            await waitAbortable(watchMs, signal);
          } else {
            handleState("reverifying", msg);
            await waitAbortable(30_000, signal);
          }
        } else {
          handleState("reconnecting", msg);
          await waitAbortable(connectDelayMs, signal);
          connectDelayMs = Math.min(connectDelayMs * 2, 30_000);
        }
      } finally {
        clearInterval(watchTimer);
        signal.removeEventListener("abort", onOuterAbort);
        this.client = undefined;
      }
    }
    handleState("stopped");
  }

  /**
   * 处理飞书长连接推送：
   *   - 严格先按网关 deny_chats 过滤（命中则直接丢弃并 ACK，绝不入库）；
   *   - 落库 gw_events 事务提交后再返回（保留飞书背压 ACK）；
   *   - 撤回/清空消息时擦除历史正文并广播 delete 墓碑事件。
   */
  async handleMessage(msg: WebMessage, client?: FeishuWebClient, signal?: AbortSignal): Promise<GatewayEvent | null> {
    if (!msg.id) return null;

    const currentOwner = client?.owner().id || this.state.owner_id || msg.ownerId;
    const boundOwner = (this.store.getKv(GATEWAY_BOUND_OWNER_KEY) ?? "").trim();
    if (boundOwner && currentOwner && boundOwner !== currentOwner) {
      this.log("warn", "检测到网关已切换绑定账号，丢弃旧账号残留推送", { msg_owner: currentOwner, bound_owner: boundOwner });
      return null;
    }

    const isOwnerDmTakeover =
      !!currentOwner &&
      msg.actorId === currentOwner &&
      msg.senderType === USER_SENDER_TYPE &&
      msg.conversationKind === "dm";
    const isEmptyOrUnsupported = msg.unsupported || (!msg.text.trim() && msg.resources.length === 0);
    if (isEmptyOrUnsupported) {
      if (this.store.hasKnownMessage(msg.id)) {
        const ev = currentOwner
          ? this.store.appendDelete(msg.id, msg.conversationId, Date.now(), currentOwner)
          : this.store.appendDelete(msg.id, msg.conversationId);
        if (!ev) {
          this.log("warn", "检测到网关已切换绑定账号，事务内放弃写入旧账号撤回事件", { msg_owner: currentOwner });
          return null;
        }
        this.emitter.emit("event", ev);
        return ev;
      }
      if (!isOwnerDmTakeover) return null;
    }

    if (this.isDeniedChat(msg.conversationId, "")) return null;

    let chatName = "";
    let chatNameResolved = false;
    if (client && msg.conversationKind) {
      try {
        chatName = (await client.readChat(msg.conversationId, { signal })).name.trim();
        chatNameResolved = true;
      } catch (err) {
        const cached = this.store.getChatName(msg.conversationId);
        // 网关有排除规则（可能存在群改名）或既查名失败又无缓存名时拒绝 ACK，等飞书重投后再查
        if (this.hasDenyRules() || !cached) {
          throw new Error(`查询会话名称失败，无法核对排除规则，暂不确认该消息：${errMsg(err)}`);
        }
        chatName = cached;
        chatNameResolved = true;
      }
    }
    if (!chatName) {
      const cached = this.store.getChatName(msg.conversationId);
      if (cached) {
        chatName = cached;
        chatNameResolved = true;
      }
    }
    if (this.isDeniedChat(msg.conversationId, chatName)) return null;

    const ownerId = client?.owner().id || this.state.owner_id || msg.ownerId;
    const ownerName = client?.owner().name || this.state.owner_name;
    const normalized = trimMessageWithMentions(msg.text, msg.mentions);
    const payload: GatewayMessagePayload = {
      id: msg.id,
      conversationId: msg.conversationId,
      conversationKind: msg.conversationKind,
      chatName,
      chatNameResolved,
      actorId: msg.actorId,
      senderType: msg.senderType,
      text: normalized.text,
      rootId: msg.rootId,
      parentId: msg.parentId,
      threadId: msg.threadId,
      position: msg.position,
      createdAtMs: msg.createdAtMs || Date.now(),
      mentions: normalized.mentions,
      resources: msg.resources,
      ownerId,
      ownerName,
      ...(isEmptyOrUnsupported ? { unsupported: true } : {}),
    };

    const ev = ownerId
      ? this.store.appendMessage(payload, Date.now(), ownerId)
      : this.store.appendMessage(payload);
    if (!ev) {
      this.log("warn", "检测到网关已切换绑定账号，事务内放弃写入旧账号消息", { msg_owner: ownerId });
      return null;
    }
    const now = Date.now();
    this.state = { ...this.state, last_message_at: now };
    if (now - this.lastMsgPersistedAt >= LAST_MSG_PERSIST_INTERVAL_MS) {
      this.lastMsgPersistedAt = now;
      this.persistState({ last_message_at: now }, false);
    }
    this.emitter.emit("event", ev);
    return ev;
  }

  /**
   * 处理飞书 CMD 27 本人表情回应推送（仅限本人操作）：
   *   - 受网关 deny_chats 强制保护；若网关存在排除规则且无法查清会话名，fail-closed 丢弃；
   *   - 落库 gw_events (kind='reaction') 并向 SSE 消费者广播。
   */
  async handleReactionPush(
    change: WebReactionChange,
    client?: FeishuWebClient,
    signal?: AbortSignal,
  ): Promise<GatewayEvent | null> {
    if (!change.messageId || !change.conversationId || !change.emoji) return null;
    if (signal?.aborted) return null;
    if (this.activeLogoutFenceError(Boolean(client))) return null;

    const currentOwner = client?.owner().id || this.state.owner_id || change.operatorId;
    const boundOwner = (this.store.getKv(GATEWAY_BOUND_OWNER_KEY) ?? "").trim();
    if (boundOwner && currentOwner && boundOwner !== currentOwner) {
      this.log("warn", "检测到网关已切换绑定账号，丢弃旧账号残留表情推送", {
        msg_owner: currentOwner,
        bound_owner: boundOwner,
      });
      return null;
    }
    if (!currentOwner || change.operatorId !== currentOwner) return null;
    if (this.isDeniedChat(change.conversationId, "")) return null;

    let chatName = "";
    if (client) {
      try {
        chatName = (await client.readChat(change.conversationId, { signal })).name.trim();
      } catch (err) {
        if (signal?.aborted || (err instanceof WebHttpError && err.code === "aborted")) {
          return null;
        }
        if (this.hasDenyRules()) {
          this.log("warn", "查询会话名称失败，无法核对表情推送排除规则（fail-closed 丢弃）", {
            chat_id: change.conversationId,
            err: errMsg(err),
          });
          return null;
        }
        chatName = this.store.getChatName(change.conversationId);
      }
      if (signal?.aborted || this.activeLogoutFenceError(true)) return null;
      if (!chatName) chatName = this.store.getChatName(change.conversationId);
    } else {
      chatName = this.store.getChatName(change.conversationId);
    }
    if (this.isDeniedChat(change.conversationId, chatName)) return null;

    const payload: GatewayReactionEventPayload = {
      messageId: change.messageId,
      conversationId: change.conversationId,
      chatName,
      emoji: change.emoji,
      removed: change.removed,
      operatorId: change.operatorId,
    };
    const ev = this.store.appendReaction(payload, Date.now(), currentOwner);
    if (!ev) {
      this.log("warn", "检测到网关已切换绑定账号，事务内放弃写入旧账号表情事件", { msg_owner: currentOwner });
      return null;
    }
    this.emitter.emit("event", ev);
    return ev;
  }

  /** 只读上下文补读：受网关 deny_chats 强制约束，严格校验 anchor 参数，仅返回有界历史消息。 */
  async readContext(req: GatewayContextRequest, signal?: AbortSignal): Promise<GatewayContextResponse> {
    if (!req || typeof req !== "object") {
      throw new GatewayHttpError(400, "invalid_request", "请求体必须是 JSON 对象", true);
    }
    const anchor = validateAnchor(req.anchor);
    let limit = 15;
    if (req.limit !== undefined) {
      if (typeof req.limit !== "number" || !Number.isFinite(req.limit)) {
        throw new GatewayHttpError(400, "invalid_request", "limit 必须是有限数字", true);
      }
      limit = Math.max(1, Math.min(MAX_CONTEXT_LIMIT, Math.floor(req.limit)));
    }
    if (this.isDeniedChat(anchor.conversationId, "")) {
      throw new GatewayHttpError(403, "chat_denied", `会话 ${anchor.conversationId} 已被网关排除`, true);
    }
    const client = this.getActiveClient();
    if (!client) {
      throw new GatewayHttpError(503, "offline", "网关当前未连接飞书个人 Web 长连接", false);
    }
    const owner = client.owner();
    let chatName = this.store.getChatName(anchor.conversationId);
    let chatNameResolved = false;
    try {
      const meta = await client.readChat(anchor.conversationId, { signal });
      chatNameResolved = true;
      if (meta.name.trim()) {
        chatName = meta.name.trim();
        this.store.upsertChat(anchor.conversationId, chatName, "", owner.id);
      }
    } catch (err) {
      if (this.hasDenyRules()) {
        throw new GatewayHttpError(503, "chat_lookup_failed", `查询会话名称失败，无法核对网关排除规则：${errMsg(err)}`, false);
      }
      // 查名失败时不可把过期缓存当作本次核验结果；向客户端透传 chatNameResolved=false 以便客户端按自身排除规则 fail-closed
      chatName = "";
      chatNameResolved = false;
    }
    const boundBeforeRead = (this.store.getKv(GATEWAY_BOUND_OWNER_KEY) ?? "").trim();
    if (boundBeforeRead && boundBeforeRead !== owner.id) {
      throw new GatewayHttpError(409, "account_mismatch", "网关已切换绑定账号，拒绝返回旧账号上下文", true);
    }
    if (this.isDeniedChat(anchor.conversationId, chatName)) {
      throw new GatewayHttpError(403, "chat_denied", `会话「${chatName || anchor.conversationId}」已被网关排除`, true);
    }

    const history = await client.readContext(anchor, { limit, signal });
    const boundAfterRead = (this.store.getKv(GATEWAY_BOUND_OWNER_KEY) ?? "").trim();
    if (boundAfterRead && boundAfterRead !== owner.id) {
      throw new GatewayHttpError(409, "account_mismatch", "网关已切换绑定账号，拒绝返回旧账号上下文", true);
    }
    const messages: GatewayMessagePayload[] = [];
    for (const m of history) {
      if (!(isUsableWebMessage(m) || (m.id && m.text.trim()))) continue;
      if (this.isDeniedChat(m.conversationId, chatName)) continue;
      const normalized = trimMessageWithMentions(m.text, m.mentions);
      messages.push({
        id: m.id,
        conversationId: m.conversationId,
        conversationKind: m.conversationKind,
        chatName,
        chatNameResolved,
        actorId: m.actorId,
        senderType: m.senderType,
        text: normalized.text,
        rootId: m.rootId,
        parentId: m.parentId,
        threadId: m.threadId,
        position: m.position,
        createdAtMs: m.createdAtMs || Date.now(),
        mentions: normalized.mentions,
        resources: m.resources,
        ownerId: owner.id,
        ownerName: owner.name,
      });
    }
    return {
      owner_id: owner.id,
      owner_name: owner.name,
      chat_name: chatName,
      messages,
    };
  }

  /** 只读查询单个会话详情（CMD 64）：严格受 deny_chats 保护，返回可写判定、成员数、角色与自聊判定。 */
  async getChatDetails(chatIdRaw: string, signal?: AbortSignal): Promise<GatewayChatDetails> {
    const chatId = chatIdRaw.trim();
    if (!isValidGatewayId(chatId)) {
      throw new GatewayHttpError(400, "invalid_request", "无效的 chat_id", true);
    }
    if (this.isDeniedChat(chatId, "")) {
      throw new GatewayHttpError(403, "chat_denied", `会话 ${chatId} 已被网关排除`, true);
    }
    const client = this.getActiveClient();
    if (!client) {
      throw new GatewayHttpError(503, "offline", "网关当前未连接飞书个人 Web 长连接", false);
    }
    const owner = client.owner();
    let meta: Awaited<ReturnType<FeishuWebClient["readChat"]>>;
    try {
      meta = await client.readChat(chatId, { signal, force: true });
    } catch (err) {
      if (isCredentialDeniedError(err)) {
        throw new GatewayHttpError(503, "needs_login", errMsg(err), true);
      }
      throw new GatewayHttpError(502, "chat_lookup_failed", `查询会话详情失败：${errMsg(err)}`, false);
    }
    const boundNow = (this.store.getKv(GATEWAY_BOUND_OWNER_KEY) ?? "").trim();
    if (boundNow && boundNow !== owner.id) {
      throw new GatewayHttpError(409, "account_mismatch", "网关已切换绑定账号，拒绝返回旧账号会话信息", true);
    }
    const chatName = meta.name.trim();
    if (this.isDeniedChat(chatId, chatName)) {
      throw new GatewayHttpError(403, "chat_denied", `会话「${chatName || chatId}」已被网关排除`, true);
    }
    if (chatName) {
      this.store.upsertChat(chatId, chatName, meta.kind === CHAT_KIND_P2P ? "dm" : isGroupChat(meta.kind) ? "group" : "", owner.id);
    }
    return {
      id: meta.id || chatId,
      name: chatName,
      kind: meta.kind,
      conversation_kind: meta.kind === CHAT_KIND_P2P ? "dm" : isGroupChat(meta.kind) ? "group" : "",
      mode: meta.mode,
      role: meta.role,
      owner_id: meta.ownerId,
      member_count: meta.memberCount,
      last_message_id: meta.lastMessageId,
      last_visible_message_id: meta.lastVisibleMessageId,
      writable: meta.writable,
      self_chat: meta.isSelfChat,
    };
  }

  /**
   * 无锚点拉取已知会话最新消息分页（每页 1..20 条，不透明游标经 HMAC 绑定 owner + chat_id + before）。
   * 受网关 deny_chats 强制约束；不修改跨端已读状态。
   */
  async listChatMessages(
    req: GatewayMessagesListRequest,
    cursorSecret: Buffer,
    signal?: AbortSignal,
  ): Promise<GatewayMessagesListResponse> {
    if (!req || typeof req !== "object") {
      throw new GatewayHttpError(400, "invalid_request", "请求体必须是 JSON 对象", true);
    }
    const chatId = typeof req.chat_id === "string" ? req.chat_id.trim() : "";
    if (!isValidGatewayId(chatId)) {
      throw new GatewayHttpError(400, "invalid_request", "缺少有效的 chat_id", true);
    }
    let limit = MAX_RECENT_MESSAGES_LIMIT;
    if (req.limit !== undefined) {
      if (typeof req.limit !== "number" || !Number.isInteger(req.limit) || req.limit < 1 || req.limit > MAX_RECENT_MESSAGES_LIMIT) {
        throw new GatewayHttpError(400, "invalid_request", `limit 必须是 1..${MAX_RECENT_MESSAGES_LIMIT} 之间的整数`, true);
      }
      limit = req.limit;
    }
    if (req.cursor !== undefined && typeof req.cursor !== "string") {
      throw new GatewayHttpError(400, "invalid_request", "cursor 必须是字符串", true);
    }
    if (this.isDeniedChat(chatId, "")) {
      throw new GatewayHttpError(403, "chat_denied", `会话 ${chatId} 已被网关排除`, true);
    }
    const client = this.getActiveClient();
    if (!client) {
      throw new GatewayHttpError(503, "offline", "网关当前未连接飞书个人 Web 长连接", false);
    }
    const owner = client.owner();
    let beforeId = "";
    if (req.cursor && req.cursor.trim()) {
      const verified = verifyMessageCursor(req.cursor.trim(), owner.id, chatId, cursorSecret);
      if (!verified) {
        throw new GatewayHttpError(400, "invalid_cursor", "分页游标无效或与当前账号/会话不匹配", true);
      }
      beforeId = verified;
    }

    let meta: Awaited<ReturnType<FeishuWebClient["readChat"]>>;
    try {
      meta = await client.readChat(chatId, { signal, force: true });
    } catch (err) {
      if (isCredentialDeniedError(err)) {
        throw new GatewayHttpError(503, "needs_login", errMsg(err), true);
      }
      throw new GatewayHttpError(502, "chat_lookup_failed", `查询会话名称失败，无法核对排除规则：${errMsg(err)}`, false);
    }
    const boundBefore = (this.store.getKv(GATEWAY_BOUND_OWNER_KEY) ?? "").trim();
    if (boundBefore && boundBefore !== owner.id) {
      throw new GatewayHttpError(409, "account_mismatch", "网关已切换绑定账号，拒绝返回旧账号消息", true);
    }
    const chatName = meta.name.trim();
    if (this.isDeniedChat(chatId, chatName)) {
      throw new GatewayHttpError(403, "chat_denied", `会话「${chatName || chatId}」已被网关排除`, true);
    }
    if (chatName) {
      this.store.upsertChat(chatId, chatName, meta.kind === CHAT_KIND_P2P ? "dm" : isGroupChat(meta.kind) ? "group" : "", owner.id);
    }

    let page: Awaited<ReturnType<FeishuWebClient["readRecentMessages"]>>;
    try {
      page = await client.readRecentMessages(chatId, { beforeId: beforeId || undefined, limit, chat: meta, signal });
    } catch (err) {
      if (isCredentialDeniedError(err)) {
        throw new GatewayHttpError(503, "needs_login", errMsg(err), true);
      }
      throw new GatewayHttpError(502, "history_unavailable", `拉取会话消息列表失败：${errMsg(err)}`, false);
    }

    const boundAfter = (this.store.getKv(GATEWAY_BOUND_OWNER_KEY) ?? "").trim();
    if (boundAfter && boundAfter !== owner.id) {
      throw new GatewayHttpError(409, "account_mismatch", "网关已切换绑定账号，拒绝返回旧账号消息", true);
    }

    const messages: GatewayMessagePayload[] = [];
    for (const m of page.messages) {
      if (this.isDeniedChat(m.conversationId, chatName)) continue;
      const normalized = trimMessageWithMentions(m.text, m.mentions);
      messages.push({
        id: m.id,
        conversationId: m.conversationId,
        conversationKind: m.conversationKind,
        chatName,
        chatNameResolved: true,
        actorId: m.actorId,
        senderType: m.senderType,
        text: normalized.text,
        rootId: m.rootId,
        parentId: m.parentId,
        threadId: m.threadId,
        position: m.position,
        createdAtMs: m.createdAtMs || Date.now(),
        mentions: normalized.mentions,
        resources: m.resources,
        ownerId: owner.id,
        ownerName: owner.name,
      });
    }

    const nextCursor = page.beforeId
      ? signMessageCursor({ owner: owner.id, chat: chatId, before: page.beforeId }, cursorSecret)
      : "";

    return {
      chat_id: chatId,
      chat_name: chatName,
      owner_id: owner.id,
      owner_name: owner.name,
      messages,
      coverage: page.coverage,
      truncated: page.truncated,
      next_cursor: nextCursor,
      snapshot: false,
    };
  }

  private validateClientDenyRules(req: { client_deny?: unknown; client_deny_exact?: unknown }): {
    clientDeny: string[];
    clientDenyExact: string[];
  } {
    if (
      req.client_deny !== undefined &&
      (!Array.isArray(req.client_deny) ||
        req.client_deny.length > MAX_CLIENT_DENY_RULES ||
        req.client_deny.some((r) => typeof r !== "string" || r.length > MAX_CLIENT_DENY_RULE_LEN))
    ) {
      throw new GatewayHttpError(
        400,
        "invalid_request",
        `client_deny 必须是不超过 ${MAX_CLIENT_DENY_RULES} 条、每条不超过 ${MAX_CLIENT_DENY_RULE_LEN} 字符的字符串数组`,
        true,
      );
    }
    if (
      req.client_deny_exact !== undefined &&
      (!Array.isArray(req.client_deny_exact) ||
        req.client_deny_exact.length > MAX_CLIENT_DENY_RULES ||
        req.client_deny_exact.some((r) => typeof r !== "string" || r.length > MAX_CLIENT_DENY_RULE_LEN))
    ) {
      throw new GatewayHttpError(
        400,
        "invalid_request",
        `client_deny_exact 必须是不超过 ${MAX_CLIENT_DENY_RULES} 条、每条不超过 ${MAX_CLIENT_DENY_RULE_LEN} 字符的字符串数组`,
        true,
      );
    }
    return {
      clientDeny: (req.client_deny as string[] | undefined) ?? [],
      clientDenyExact: (req.client_deny_exact as string[] | undefined) ?? [],
    };
  }

  private assertExpectedOwnerEarly(expectedOwner: string, actionLabel: string): void {
    if (!expectedOwner) return;
    const currentOwner =
      (this.store.getKv(GATEWAY_BOUND_OWNER_KEY) ?? "").trim() ||
      this.getActiveClient()?.owner().id ||
      this.loginStore.load()?.owner_id ||
      "";
    if (currentOwner && currentOwner !== expectedOwner) {
      throw new GatewayHttpError(
        409,
        "account_mismatch",
        `网关当前账号 ${currentOwner} 与客户端期望绑定账号 ${expectedOwner} 不一致，拒绝${actionLabel}`,
        true,
      );
    }
  }

  private async ensureWriteClient(expectedOwner: string, actionLabel: string, signal?: AbortSignal): Promise<FeishuWebClient> {
    const preFenceErr = this.activeLogoutFenceError();
    if (preFenceErr) {
      throw new GatewayHttpError(503, "needs_login", preFenceErr, true);
    }
    let client = this.getActiveClient();
    if (!client) {
      const inspected = this.loginStore.inspect();
      const fenceErr = this.activeLogoutFenceError(inspected.status === "ok" ? inspected.login : undefined);
      if (fenceErr) {
        throw new GatewayHttpError(503, "needs_login", fenceErr, true);
      }
      if (inspected.status !== "ok") {
        const msg =
          inspected.status === "missing_key"
            ? inspected.keyError
              ? `网关凭据解密密钥不可用：${inspected.keyError}`
              : "网关缺少凭据解密密钥（请运行 feishu-gateway init，或配置 FEISHU_GW_KEY / PA_FEISHU_WEB_KEY / LoadCredential）"
            : inspected.status === "invalid"
              ? "网关凭据解密失败或已损坏，请核对密钥或重新执行 feishu-gateway login"
              : "网关尚未登录个人 Web，请先在网关侧执行 feishu-gateway login";
        throw new GatewayHttpError(503, "needs_login", msg, true);
      }
      try {
        verifyLoginForGateway(this.store, inspected.login);
      } catch (e) {
        throw new GatewayHttpError(409, "account_mismatch", errMsg(e), true);
      }
      if (expectedOwner && inspected.login.owner_id !== expectedOwner) {
        throw new GatewayHttpError(
          409,
          "account_mismatch",
          `网关登录账号 ${inspected.login.owner_id} 与客户端期望绑定账号 ${expectedOwner} 不一致，拒绝${actionLabel}`,
          true,
        );
      }
      try {
        client = await FeishuWebClient.connect(
          inspected.login,
          {
            ...this.opts.clientOptions,
            onSessionConfirmed: (updated) => this.confirmSessionIfActive(updated),
          },
          signal,
        );
      } catch (e) {
        if (isCredentialDeniedError(e)) {
          throw new GatewayHttpError(503, "needs_login", errMsg(e), true);
        }
        throw new GatewayHttpError(502, "gateway_connect_failed", errMsg(e), false);
      }
    }

    if (expectedOwner && client.owner().id !== expectedOwner) {
      throw new GatewayHttpError(
        409,
        "account_mismatch",
        `网关在线账号 ${client.owner().id} 与客户端期望绑定账号 ${expectedOwner} 不一致，拒绝${actionLabel}`,
        true,
      );
    }
    return client;
  }

  /**
   * 受控个人 Web 回复（仅允许经独立 reply_token 调用）：
   *   - 先检查 inFlightCids 并发锁，避免同一 cid 并发重试被误杀为永久 ambiguous_delivery；
   *   - 网关侧独立持久化 sending / created / verified 状态机（按固定 cid 防跨进程重发）；
   *   - 强制校验 allow_reply 开关、expected_owner_id 绑定与网关 deny_chats；
   *   - 发送前核验原消息可用，发送后独立回读核验。
   */
  async sendReply(req: GatewayReplyRequest, signal?: AbortSignal): Promise<VerifiedReplyResult> {
    if (!req || typeof req !== "object") {
      throw new GatewayHttpError(400, "invalid_request", "请求体必须是 JSON 对象", true);
    }
    if (typeof req.chat_id !== "string" || !req.chat_id.trim()) {
      throw new GatewayHttpError(400, "invalid_request", "缺少有效的 chat_id", true);
    }
    if (typeof req.message_id !== "string" || !req.message_id.trim()) {
      throw new GatewayHttpError(400, "invalid_request", "缺少有效的 message_id", true);
    }
    if (req.root_id !== undefined && typeof req.root_id !== "string") {
      throw new GatewayHttpError(400, "invalid_request", "root_id 必须是字符串", true);
    }
    if (req.expected_owner_id !== undefined && typeof req.expected_owner_id !== "string") {
      throw new GatewayHttpError(400, "invalid_request", "expected_owner_id 必须是字符串", true);
    }
    if (typeof req.text !== "string" || !req.text.trim()) {
      throw new GatewayHttpError(400, "invalid_request", "回复正文不能为空", true);
    }
    if (Buffer.byteLength(req.text, "utf8") > MAX_REPLY_TEXT_BYTES) {
      throw new GatewayHttpError(400, "text_too_large", `回复正文超过上限（${MAX_REPLY_TEXT_BYTES} 字节）`, true);
    }
    if (typeof req.cid !== "string" || !CID_RE.test(req.cid)) {
      throw new GatewayHttpError(400, "invalid_cid", "cid 格式无效（需 8-128 位字母/数字/._:-）", true);
    }
    if (req.readback_only !== undefined && typeof req.readback_only !== "boolean") {
      throw new GatewayHttpError(400, "invalid_request", "readback_only 必须是布尔值", true);
    }
    const { clientDeny, clientDenyExact } = this.validateClientDenyRules(req);

    const expectedOwner = req.expected_owner_id?.trim() ?? "";
    const textHash = hashReplyText(req.text);

    // 必须先拿 inFlightCids 锁再读 gw_deliveries，避免并发重试看到正在进行中的 sending 误判为永久失败
    if (this.inFlightCids.has(req.cid)) {
      throw new GatewayHttpError(409, "delivery_in_flight", `幂等键 ${req.cid} 正在处理中，请稍后重试`, false);
    }
    this.inFlightCids.add(req.cid);

    try {
      this.assertExpectedOwnerEarly(expectedOwner, "发送回复");

      const prev = this.store.getDelivery(req.cid);
      if (prev) {
        if (prev.chat_id !== req.chat_id || prev.text_hash !== textHash || (prev.parent_id && prev.parent_id !== req.message_id)) {
          throw new GatewayHttpError(409, "cid_mismatch", `幂等键 ${req.cid} 已被其他会话、目标消息或正文占用，拒绝复发`, true);
        }
        if (prev.status === "verified") {
          return {
            replyId: prev.reply_id,
            rootId: prev.root_id,
            parentId: prev.parent_id,
            threadId: prev.thread_id,
            verified: true,
          };
        }
        if (prev.status === "sending") {
          throw new GatewayHttpError(
            409,
            "ambiguous_delivery",
            "上次个人 Web 发送结果不明确（对方可能已经收到），为避免重复发送已停止自动重试；请先在飞书核实",
            true,
          );
        }
      }

      const readbackOnly = prev?.status === "created" && !!prev.reply_id;
      if (!readbackOnly && req.readback_only) {
        throw new GatewayHttpError(403, "reply_disabled", "客户端已关闭发送，只允许对已发出的回复做回读核验，拒绝新发送", true);
      }
      if (!readbackOnly && !this.cfg.allow_reply) {
        throw new GatewayHttpError(403, "reply_disabled", "网关未开启回复权限（需在 gateway.yaml 中设置 allow_reply: true）", true);
      }
      if (!readbackOnly && (this.isDeniedChat(req.chat_id, "") || this.matchesRules(clientDeny, req.chat_id, ""))) {
        throw new GatewayHttpError(403, "chat_denied", `目标会话 ${req.chat_id} 已被网关排除，拒绝发送个人 Web 回复`, true);
      }

      const client = await this.ensureWriteClient(expectedOwner, "发送回复", signal);

      if (readbackOnly && prev) {
        try {
          const res = await client.verifyReplyReadback({
            replyId: prev.reply_id,
            chatId: prev.chat_id,
            rootId: prev.root_id,
            parentId: prev.parent_id,
            cid: req.cid,
            text: req.text,
            threaded: prev.threaded,
            allowRawTextFallback: true,
          });
          this.store.saveDelivery({
            ...prev,
            status: "verified",
            thread_id: res.threadId,
            updated_at: Date.now(),
          });
          return res;
        } catch (err) {
          if (isCredentialDeniedError(err)) {
            throw new GatewayHttpError(503, "needs_login", errMsg(err), true);
          }
          throw new GatewayHttpError(502, "readback_failed", errMsg(err), false);
        }
      }

      let entered = false;
      let created = false;
      let res: VerifiedReplyResult;
      try {
        res = await client.sendVerifiedReply(
          {
            chatId: req.chat_id,
            messageId: req.message_id,
            rootId: req.root_id,
            text: req.text,
            cid: req.cid,
          },
          {
            onPolicyCheck: ({ chat }) => {
              const fenceNow = this.activeLogoutFenceError(true);
              if (fenceNow) {
                throw new GatewayHttpError(503, "needs_login", fenceNow, true);
              }
              const boundNow = (this.store.getKv(GATEWAY_BOUND_OWNER_KEY) ?? "").trim();
              if (boundNow && boundNow !== client.owner().id) {
                throw new GatewayHttpError(409, "account_mismatch", `网关绑定账号已切换为 ${boundNow}，拒绝使用旧账号 ${client.owner().id} 发送回复`, true);
              }
              if (
                this.isDeniedChat(req.chat_id, chat.name) ||
                this.matchesRules(clientDeny, req.chat_id, chat.name) ||
                this.matchesExactNameRules(clientDenyExact, chat.name)
              ) {
                throw new GatewayHttpError(403, "chat_denied", `目标会话「${chat.name || req.chat_id}」已被网关排除，拒绝发送个人 Web 回复`, true);
              }
              if (chat.name.trim()) {
                this.store.upsertChat(
                  req.chat_id,
                  chat.name.trim(),
                  chat.kind === CHAT_KIND_P2P ? "dm" : isGroupChat(chat.kind) ? "group" : "",
                  client.owner().id,
                );
              }
            },
            onBeforeSend: ({ rootId, parentId, threaded }) => {
              this.store.saveDelivery({
                cid: req.cid,
                status: "sending",
                reply_id: "",
                chat_id: req.chat_id,
                root_id: rootId,
                parent_id: parentId,
                threaded,
                thread_id: "",
                text_hash: textHash,
                updated_at: Date.now(),
              });
              entered = true;
            },
            onCreated: ({ replyId, rootId, parentId, threaded }) => {
              created = true;
              this.store.saveDelivery({
                cid: req.cid,
                status: "created",
                reply_id: replyId,
                chat_id: req.chat_id,
                root_id: rootId,
                parent_id: parentId,
                threaded,
                thread_id: "",
                text_hash: textHash,
                updated_at: Date.now(),
              });
            },
          },
        );
      } catch (err) {
        if (err instanceof GatewayHttpError) throw err;
        if (entered && !created) {
          if (isDefinitiveNonCreationError(err)) {
            this.store.deleteDelivery(req.cid);
            if (isCredentialDeniedError(err)) {
              throw new GatewayHttpError(503, "needs_login", errMsg(err), true);
            }
            throw new GatewayHttpError(502, "upstream_rejected", errMsg(err), false);
          }
          throw new GatewayHttpError(
            409,
            "ambiguous_delivery",
            `个人 Web 发送结果不明确（对方可能已经收到），为避免重复发送已停止自动重试；请先在飞书核实（原错误：${errMsg(err)}）`,
            true,
          );
        }
        if (!entered && err instanceof ChatNotWritableError) {
          throw new GatewayHttpError(403, "chat_not_writable", errMsg(err), true);
        }
        if (!entered && (err instanceof UnusableOriginalMessageError || err instanceof MessageNotFoundError)) {
          throw new GatewayHttpError(422, "unusable_original", errMsg(err), true);
        }
        if (isCredentialDeniedError(err)) {
          throw new GatewayHttpError(503, "needs_login", errMsg(err), true);
        }
        throw new GatewayHttpError(502, "reply_failed", errMsg(err), false);
      }

      this.store.saveDelivery({
        cid: req.cid,
        status: "verified",
        reply_id: res.replyId,
        chat_id: req.chat_id,
        root_id: res.rootId,
        parent_id: res.parentId,
        threaded: res.threadId !== "",
        thread_id: res.threadId,
        text_hash: textHash,
        updated_at: Date.now(),
      });
      return res;
    } finally {
      this.inFlightCids.delete(req.cid);
    }
  }

  /**
   * 受控个人 Web 添加表情回应（仅允许经独立 reply_token 调用，受与 sendReply 相同的写门禁与黑名单保护）：
   *   - 强制校验 allow_reply 开关、expected_owner_id 绑定与网关/客户端 deny_chats；
   *   - 发送前实时回读原消息（确认存在、属于 chat_id 且可用）并强制刷新会话名核验黑名单；
   *   - 通过原生协议命令 25（reactions.PutReactionRequest）添加表情回应。
   */
  async sendReaction(req: GatewayReactionRequest, signal?: AbortSignal): Promise<GatewayReactionResult> {
    return this.executeReaction(req, "put", signal);
  }

  /**
   * 受控个人 Web 撤回表情回应（同 sendReaction 的写门禁与实时会话校验，发送原生协议命令 26 reactions.DeleteReactionRequest）。
   */
  async deleteReaction(req: GatewayReactionRequest, signal?: AbortSignal): Promise<GatewayReactionResult> {
    return this.executeReaction(req, "delete", signal);
  }

  private async executeReaction(
    req: GatewayReactionRequest,
    mode: "put" | "delete",
    signal?: AbortSignal,
  ): Promise<GatewayReactionResult> {
    const actionLabel = mode === "put" ? "添加表情回应" : "撤回表情回应";
    if (!req || typeof req !== "object") {
      throw new GatewayHttpError(400, "invalid_request", "请求体必须是 JSON 对象", true);
    }
    const chatId = typeof req.chat_id === "string" ? req.chat_id.trim() : "";
    if (!chatId) {
      throw new GatewayHttpError(400, "invalid_request", "缺少有效的 chat_id", true);
    }
    const messageId = typeof req.message_id === "string" ? req.message_id.trim() : "";
    if (!messageId) {
      throw new GatewayHttpError(400, "invalid_request", "缺少有效的 message_id", true);
    }
    const reactionType = typeof req.reaction_type === "string" ? req.reaction_type.trim() : "";
    if (!reactionType || !REACTION_TYPE_RE.test(reactionType)) {
      throw new GatewayHttpError(400, "invalid_reaction_type", "reaction_type 格式无效（需 1-64 位字母/数字/下划线）", true);
    }
    if (req.expected_owner_id !== undefined && typeof req.expected_owner_id !== "string") {
      throw new GatewayHttpError(400, "invalid_request", "expected_owner_id 必须是字符串", true);
    }
    const { clientDeny, clientDenyExact } = this.validateClientDenyRules(req);
    const expectedOwner = req.expected_owner_id?.trim() ?? "";

    this.assertExpectedOwnerEarly(expectedOwner, actionLabel);
    if (!this.cfg.allow_reply) {
      throw new GatewayHttpError(403, "reply_disabled", "网关未开启回复权限（需在 gateway.yaml 中设置 allow_reply: true）", true);
    }
    if (this.isDeniedChat(chatId, "") || this.matchesRules(clientDeny, chatId, "")) {
      throw new GatewayHttpError(403, "chat_denied", `目标会话 ${chatId} 已被网关排除，拒绝${actionLabel}`, true);
    }

    const client = await this.ensureWriteClient(expectedOwner, actionLabel, signal);
    const hooks = {
      onBeforeSend: ({ chat }: { chat: { name: string } }) => {
        const fenceNow = this.activeLogoutFenceError(true);
        if (fenceNow) {
          throw new GatewayHttpError(503, "needs_login", fenceNow, true);
        }
        const boundNow = (this.store.getKv(GATEWAY_BOUND_OWNER_KEY) ?? "").trim();
        if (boundNow && boundNow !== client.owner().id) {
          throw new GatewayHttpError(
            409,
            "account_mismatch",
            `网关绑定账号已切换为 ${boundNow}，拒绝使用旧账号 ${client.owner().id} ${actionLabel}`,
            true,
          );
        }
        if (
          this.isDeniedChat(chatId, chat.name) ||
          this.matchesRules(clientDeny, chatId, chat.name) ||
          this.matchesExactNameRules(clientDenyExact, chat.name)
        ) {
          throw new GatewayHttpError(
            403,
            "chat_denied",
            `目标会话「${chat.name || chatId}」已被网关排除，拒绝${actionLabel}`,
            true,
          );
        }
      },
    };
    try {
      return mode === "put"
        ? await client.sendVerifiedReaction({ chatId, messageId, reactionType, signal }, hooks)
        : await client.deleteVerifiedReaction({ chatId, messageId, reactionType, signal }, hooks);
    } catch (err) {
      if (err instanceof GatewayHttpError) throw err;
      if (err instanceof ChatNotWritableError) {
        throw new GatewayHttpError(403, "chat_not_writable", errMsg(err), true);
      }
      if (err instanceof UnusableOriginalMessageError || err instanceof MessageNotFoundError) {
        throw new GatewayHttpError(422, "unusable_original", errMsg(err), true);
      }
      if (isCredentialDeniedError(err)) {
        throw new GatewayHttpError(503, "needs_login", errMsg(err), true);
      }
      throw new GatewayHttpError(502, "reaction_failed", errMsg(err), false);
    }
  }

  /**
   * 受控个人 Web 发送图片/文件（仅允许经独立 reply_token 调用）：
   *   - 强制校验 allow_reply、expected_owner_id、deny_chats 与 cid 幂等状态机；
   *   - 先上传到原生资源服务并立即回读核验字节一致，再发送 CMD 5 消息并独立回读确认。
   */
  async sendMedia(req: GatewayMediaSendRequest, signal?: AbortSignal): Promise<GatewayMediaSendResult> {
    if (!req || typeof req !== "object") {
      throw new GatewayHttpError(400, "invalid_request", "请求体必须是 JSON 对象", true);
    }
    const chatId = typeof req.chat_id === "string" ? req.chat_id.trim() : "";
    if (!isValidGatewayId(chatId)) {
      throw new GatewayHttpError(400, "invalid_request", "缺少有效的 chat_id", true);
    }
    const mediaKind = req.media_kind;
    if (mediaKind !== "image" && mediaKind !== "file") {
      throw new GatewayHttpError(400, "invalid_media", "media_kind 仅支持 image 或 file", true);
    }
    const name = typeof req.name === "string" ? req.name : "";
    if (!name) {
      throw new GatewayHttpError(400, "invalid_media", "缺少有效的媒体文件名 name", true);
    }
    if (typeof req.data_base64 !== "string") {
      throw new GatewayHttpError(400, "invalid_media", "缺少有效的 data_base64", true);
    }
    const data = decodeStrictBase64(req.data_base64);
    const replyTo = req.reply_to !== undefined ? (typeof req.reply_to === "string" ? req.reply_to.trim() : null) : "";
    if (replyTo === null || (replyTo !== "" && !isValidGatewayId(replyTo))) {
      throw new GatewayHttpError(400, "invalid_request", "reply_to 格式无效", true);
    }
    if (req.root_id !== undefined && typeof req.root_id !== "string") {
      throw new GatewayHttpError(400, "invalid_request", "root_id 必须是字符串", true);
    }
    const rootId = req.root_id?.trim() ?? "";
    if (rootId && !replyTo) {
      throw new GatewayHttpError(400, "invalid_request", "未指定 reply_to 时不能单独指定 root_id", true);
    }
    if (typeof req.cid !== "string" || !CID_RE.test(req.cid)) {
      throw new GatewayHttpError(400, "invalid_cid", "cid 格式无效（需 8-128 位字母/数字/._:-）", true);
    }
    if (req.expected_owner_id !== undefined && typeof req.expected_owner_id !== "string") {
      throw new GatewayHttpError(400, "invalid_request", "expected_owner_id 必须是字符串", true);
    }
    const { clientDeny, clientDenyExact } = this.validateClientDenyRules(req);

    const expectedOwner = req.expected_owner_id?.trim() ?? "";
    const dataSha256 = crypto.createHash("sha256").update(data).digest("hex");
    const mediaHash = hashMediaRequest(mediaKind, name, dataSha256, replyTo);

    if (this.inFlightCids.has(req.cid)) {
      throw new GatewayHttpError(409, "delivery_in_flight", `幂等键 ${req.cid} 正在处理中，请稍后重试`, false);
    }
    this.inFlightCids.add(req.cid);

    try {
      this.assertExpectedOwnerEarly(expectedOwner, "发送媒体");

      const prev = this.store.getDelivery(req.cid);
      if (prev) {
        if (prev.chat_id !== chatId || prev.text_hash !== mediaHash || prev.parent_id !== replyTo) {
          throw new GatewayHttpError(409, "cid_mismatch", `幂等键 ${req.cid} 已被其他会话、目标消息或内容占用，拒绝复发`, true);
        }
        if (prev.status === "verified") {
          return {
            messageId: prev.reply_id,
            rootId: prev.root_id,
            parentId: prev.parent_id,
            threadId: prev.thread_id,
            resourceKey: prev.resource_key ?? "",
            mediaKind,
            size: data.length,
            sha256: dataSha256,
            verified: true,
          };
        }
        if (prev.status === "sending") {
          throw new GatewayHttpError(
            409,
            "ambiguous_delivery",
            "上次个人 Web 媒体发送结果不明确（对方可能已经收到），为避免重复发送已停止自动重试；请先在飞书核实",
            true,
          );
        }
      }

      const readbackOnly = prev?.status === "created" && !!prev.reply_id;
      if (!readbackOnly && !this.cfg.allow_reply) {
        throw new GatewayHttpError(403, "reply_disabled", "网关未开启回复权限（需在 gateway.yaml 中设置 allow_reply: true）", true);
      }
      if (!readbackOnly && (this.isDeniedChat(chatId, "") || this.matchesRules(clientDeny, chatId, ""))) {
        throw new GatewayHttpError(403, "chat_denied", `目标会话 ${chatId} 已被网关排除，拒绝发送个人 Web 媒体`, true);
      }

      const client = await this.ensureWriteClient(expectedOwner, "发送媒体", signal);

      if (readbackOnly && prev) {
        if (!prev.resource_key) {
          throw new GatewayHttpError(409, "ambiguous_delivery", "缺少已上传媒体资源键，无法完成回读核验，请先在飞书核实", true);
        }
        try {
          const res = await client.verifyMediaReadback({
            messageId: prev.reply_id,
            chatId: prev.chat_id,
            rootId: prev.root_id,
            parentId: prev.parent_id,
            cid: req.cid,
            expectedKind: mediaKind,
            expectedKey: prev.resource_key,
            threaded: prev.threaded,
            size: data.length,
            sha256: dataSha256,
            signal,
          });
          this.store.saveDelivery({
            ...prev,
            status: "verified",
            thread_id: res.threadId,
            updated_at: Date.now(),
          });
          return res;
        } catch (err) {
          if (isCredentialDeniedError(err)) {
            throw new GatewayHttpError(503, "needs_login", errMsg(err), true);
          }
          throw new GatewayHttpError(502, "readback_failed", errMsg(err), false);
        }
      }

      let entered = false;
      let created = false;
      let res: VerifiedMediaResult;
      try {
        res = await client.sendVerifiedMedia(
          {
            chatId,
            mediaKind,
            name,
            data,
            ...(replyTo ? { replyTo } : {}),
            ...(rootId ? { rootId } : {}),
            cid: req.cid,
            signal,
          },
          {
            onPolicyCheck: ({ chat }) => {
              const fenceNow = this.activeLogoutFenceError(true);
              if (fenceNow) {
                throw new GatewayHttpError(503, "needs_login", fenceNow, true);
              }
              const boundNow = (this.store.getKv(GATEWAY_BOUND_OWNER_KEY) ?? "").trim();
              if (boundNow && boundNow !== client.owner().id) {
                throw new GatewayHttpError(
                  409,
                  "account_mismatch",
                  `网关绑定账号已切换为 ${boundNow}，拒绝使用旧账号 ${client.owner().id} 发送媒体`,
                  true,
                );
              }
              if (
                this.isDeniedChat(chatId, chat.name) ||
                this.matchesRules(clientDeny, chatId, chat.name) ||
                this.matchesExactNameRules(clientDenyExact, chat.name)
              ) {
                throw new GatewayHttpError(403, "chat_denied", `目标会话「${chat.name || chatId}」已被网关排除，拒绝发送个人 Web 媒体`, true);
              }
              if (chat.name.trim()) {
                this.store.upsertChat(
                  chatId,
                  chat.name.trim(),
                  chat.kind === CHAT_KIND_P2P ? "dm" : isGroupChat(chat.kind) ? "group" : "",
                  client.owner().id,
                );
              }
            },
            onBeforeSend: ({ rootId: actualRoot, parentId: actualParent, threaded, resourceKey }) => {
              // 上传与回读下载耗时较长，正式发出 CMD 5 前二次核验注销护栏与账号绑定（防 TOCTOU）
              const fenceNow = this.activeLogoutFenceError(true);
              if (fenceNow) {
                throw new GatewayHttpError(503, "needs_login", fenceNow, true);
              }
              const boundNow = (this.store.getKv(GATEWAY_BOUND_OWNER_KEY) ?? "").trim();
              if (boundNow && boundNow !== client.owner().id) {
                throw new GatewayHttpError(
                  409,
                  "account_mismatch",
                  `网关绑定账号已切换为 ${boundNow}，拒绝使用旧账号 ${client.owner().id} 发送媒体`,
                  true,
                );
              }
              this.store.saveDelivery({
                cid: req.cid,
                status: "sending",
                reply_id: "",
                chat_id: chatId,
                root_id: actualRoot,
                parent_id: actualParent,
                threaded,
                thread_id: "",
                text_hash: mediaHash,
                resource_key: resourceKey,
                updated_at: Date.now(),
              });
              entered = true;
            },
            onCreated: ({ messageId, rootId: actualRoot, parentId: actualParent, threaded, resourceKey }) => {
              created = true;
              this.store.saveDelivery({
                cid: req.cid,
                status: "created",
                reply_id: messageId,
                chat_id: chatId,
                root_id: actualRoot,
                parent_id: actualParent,
                threaded,
                thread_id: "",
                text_hash: mediaHash,
                resource_key: resourceKey,
                updated_at: Date.now(),
              });
            },
          },
        );
      } catch (err) {
        if (err instanceof GatewayHttpError) throw err;
        if (entered && !created) {
          if (isDefinitiveNonCreationError(err)) {
            this.store.deleteDelivery(req.cid);
            if (isCredentialDeniedError(err)) {
              throw new GatewayHttpError(503, "needs_login", errMsg(err), true);
            }
            throw new GatewayHttpError(502, "upstream_rejected", errMsg(err), false);
          }
          throw new GatewayHttpError(
            409,
            "ambiguous_delivery",
            `个人 Web 媒体发送结果不明确（对方可能已经收到），为避免重复发送已停止自动重试；请先在飞书核实（原错误：${errMsg(err)}）`,
            true,
          );
        }
        if (!entered && err instanceof MediaValidationError) {
          throw new GatewayHttpError(400, "invalid_media", errMsg(err), true);
        }
        if (!entered && err instanceof ChatNotWritableError) {
          throw new GatewayHttpError(403, "chat_not_writable", errMsg(err), true);
        }
        if (!entered && (err instanceof UnusableOriginalMessageError || err instanceof MessageNotFoundError)) {
          throw new GatewayHttpError(422, "unusable_original", errMsg(err), true);
        }
        if (isCredentialDeniedError(err)) {
          throw new GatewayHttpError(503, "needs_login", errMsg(err), true);
        }
        throw new GatewayHttpError(502, "media_send_failed", errMsg(err), false);
      }

      this.store.saveDelivery({
        cid: req.cid,
        status: "verified",
        reply_id: res.messageId,
        chat_id: chatId,
        root_id: res.rootId,
        parent_id: res.parentId,
        threaded: res.threadId !== "",
        thread_id: res.threadId,
        text_hash: mediaHash,
        resource_key: res.resourceKey,
        updated_at: Date.now(),
      });
      return res;
    } finally {
      this.inFlightCids.delete(req.cid);
    }
  }

  /**
   * 受控个人 Web 媒体原图/原文件下载（仅 read_token）：
   *   - 严格受网关 deny_chats 保护（含实时 readChat 会话名校验）；
   *   - 核验消息归属当前账号与目标 chat_id，强制要求资源声明大小在 (0, 8 MiB] 内，返回原字节 Base64 与 SHA-256。
   */
  async downloadMedia(chatIdRaw: string, messageIdRaw: string, signal?: AbortSignal): Promise<GatewayMediaDownloadResponse> {
    const chatId = chatIdRaw.trim();
    const messageId = messageIdRaw.trim();
    if (!isValidGatewayId(chatId) || !isValidGatewayId(messageId)) {
      throw new GatewayHttpError(400, "invalid_request", "无效的 chat_id 或 message_id", true);
    }
    if (this.isDeniedChat(chatId, "")) {
      throw new GatewayHttpError(403, "chat_denied", `会话 ${chatId} 已被网关排除`, true);
    }
    const client = this.getActiveClient();
    if (!client) {
      throw new GatewayHttpError(503, "offline", "网关当前未连接飞书个人 Web 长连接", false);
    }
    const owner = client.owner();
    let meta: Awaited<ReturnType<FeishuWebClient["readChat"]>>;
    try {
      meta = await client.readChat(chatId, { signal, force: true });
    } catch (err) {
      if (isCredentialDeniedError(err)) {
        throw new GatewayHttpError(503, "needs_login", errMsg(err), true);
      }
      throw new GatewayHttpError(502, "chat_lookup_failed", `查询会话名称失败，无法核对排除规则：${errMsg(err)}`, false);
    }
    const boundBefore = (this.store.getKv(GATEWAY_BOUND_OWNER_KEY) ?? "").trim();
    if (boundBefore && boundBefore !== owner.id) {
      throw new GatewayHttpError(409, "account_mismatch", "网关已切换绑定账号，拒绝下载旧账号媒体", true);
    }
    const chatName = meta.name.trim();
    if (this.isDeniedChat(chatId, chatName)) {
      throw new GatewayHttpError(403, "chat_denied", `会话「${chatName || chatId}」已被网关排除`, true);
    }

    try {
      const downloaded = await client.downloadVerifiedMedia(chatId, messageId, signal);
      const boundAfter = (this.store.getKv(GATEWAY_BOUND_OWNER_KEY) ?? "").trim();
      if (boundAfter && boundAfter !== owner.id) {
        throw new GatewayHttpError(409, "account_mismatch", "网关已切换绑定账号，拒绝返回旧账号媒体", true);
      }
      return {
        chat_id: chatId,
        message_id: messageId,
        kind: downloaded.kind,
        name: downloaded.name,
        mime: downloaded.mime,
        size: downloaded.size,
        sha256: downloaded.sha256,
        quality: "original",
        data_base64: downloaded.data.toString("base64"),
      };
    } catch (err) {
      if (err instanceof GatewayHttpError) throw err;
      if (err instanceof MessageNotFoundError) {
        throw new GatewayHttpError(404, "message_not_found", errMsg(err), true);
      }
      if (err instanceof MessageScopeMismatchError) {
        throw new GatewayHttpError(403, "message_scope_mismatch", errMsg(err), true);
      }
      if (err instanceof MediaSizeUnknownError) {
        throw new GatewayHttpError(409, "media_size_unknown", errMsg(err), true);
      }
      if (isCredentialDeniedError(err)) {
        throw new GatewayHttpError(503, "needs_login", errMsg(err), true);
      }
      throw new GatewayHttpError(502, "media_download_failed", errMsg(err), false);
    }
  }

  /** 只读查询单个发送幂等记录（脱敏返回，不含原文，受 deny_chats 保护且元数据缺失时 fail-closed）。 */
  async getDeliveryStatus(cidRaw: string, signal?: AbortSignal): Promise<GatewayDeliveryStatus> {
    const cid = cidRaw.trim();
    if (!CID_RE.test(cid)) {
      throw new GatewayHttpError(400, "invalid_cid", "cid 格式无效（需 8-128 位字母/数字/._:-）", true);
    }
    const rec = this.store.getDelivery(cid);
    if (!rec) {
      throw new GatewayHttpError(404, "delivery_not_found", `未找到幂等键 ${cid} 对应的投递记录`, true);
    }
    if (this.isDeniedChat(rec.chat_id, "")) {
      throw new GatewayHttpError(403, "chat_denied", "投递记录所属会话已被网关排除", true);
    }
    if (this.hasDenyRules()) {
      let chatName = this.store.getChatName(rec.chat_id);
      if (chatName && this.isDeniedChat(rec.chat_id, chatName)) {
        throw new GatewayHttpError(403, "chat_denied", "投递记录所属会话已被网关排除", true);
      }
      if (!chatName) {
        const client = this.getActiveClient();
        if (!client) {
          throw new GatewayHttpError(503, "chat_lookup_failed", "网关当前离线且缺少会话名缓存，无法核对排除规则，拒绝返回投递记录", false);
        }
        try {
          const meta = await client.readChat(rec.chat_id, { signal });
          chatName = meta.name.trim();
          if (chatName) {
            this.store.upsertChat(
              rec.chat_id,
              chatName,
              meta.kind === CHAT_KIND_P2P ? "dm" : isGroupChat(meta.kind) ? "group" : "",
              client.owner().id,
            );
          }
        } catch (err) {
          throw new GatewayHttpError(503, "chat_lookup_failed", `查询会话名称失败，无法核对排除规则：${errMsg(err)}`, false);
        }
        if (this.isDeniedChat(rec.chat_id, chatName)) {
          throw new GatewayHttpError(403, "chat_denied", "投递记录所属会话已被网关排除", true);
        }
      }
    }
    return {
      cid: rec.cid,
      status: rec.status,
      reply_id: rec.reply_id,
      chat_id: rec.chat_id,
      root_id: rec.root_id,
      parent_id: rec.parent_id,
      threaded: rec.threaded,
      thread_id: rec.thread_id,
      text_hash: rec.text_hash,
      ...(rec.resource_key ? { resource_key: rec.resource_key } : {}),
      updated_at: rec.updated_at,
    };
  }
}
