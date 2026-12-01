import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import type { GatewayConfig } from "./config.ts";
import {
  FeishuWebClient,
  GatewayError,
  isUsableWebMessage,
  MessageNotFoundError,
  SessionNeedsLoginError,
  UnusableOriginalMessageError,
  WebHttpError,
  WebLoginStore,
  type FeishuWebClientOptions,
  type ListenerState,
  type VerifiedReplyResult,
  type WebLogin,
  type WebMessage,
} from "./feishu-web/index.ts";
import {
  CID_RE,
  GatewayHttpError,
  MAX_CLIENT_DENY_RULE_LEN,
  MAX_CLIENT_DENY_RULES,
  MAX_CONTEXT_LIMIT,
  MAX_REPLY_TEXT_BYTES,
  REACTION_TYPE_RE,
  type GatewayAnchor,
  type GatewayContextRequest,
  type GatewayContextResponse,
  type GatewayEvent,
  type GatewayEventsResponse,
  type GatewayHealth,
  type GatewayMention,
  type GatewayMessagePayload,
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

function hashReplyText(text: string): string {
  return crypto.createHash("sha256").update(text.replace(/\r\n/g, "\n").trim(), "utf8").digest("hex");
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
  return { saved, switched: false, previousOwnerId };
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

  /** 返回当前仍与 bound_owner_id 一致的活跃长连接客户端（切号后 watchTimer 尚未触发前视为失效）。 */
  private getActiveClient(): FeishuWebClient | undefined {
    const client = this.client;
    if (!client) return undefined;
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
        return !this.isDeniedChat(ev.chat_id, ev.message.chatName || this.store.getChatName(ev.chat_id));
      }),
    };
  }

  status(): GatewayStatus {
    const inspected = this.loginStore.inspect();
    const login = inspected.status === "ok" ? inspected.login : undefined;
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

    if (!login) {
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
          onSessionConfirmed: (updated) => this.loginStore.saveIfSessionMatches(updated) ?? false,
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
      const login = inspected.status === "ok" ? inspected.login : undefined;
      const boundOwner = (this.store.getKv(GATEWAY_BOUND_OWNER_KEY) ?? "").trim();
      const curEpoch = this.store.dbEpoch();
      const curKey = `${this.sessionKeyOf(login)}:${boundOwner}:${curEpoch}`;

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
          if (`${this.sessionKeyOf(latest)}:${latestBound}:${latestEpoch}` !== curKey) {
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
            onSessionConfirmed: (updated) => this.loginStore.saveIfSessionMatches(updated) ?? false,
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

    if (msg.unsupported || (!msg.text.trim() && msg.resources.length === 0)) {
      if (!this.store.hasKnownMessage(msg.id)) return null;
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
    let client = this.getActiveClient();
    if (!client) {
      const inspected = this.loginStore.inspect();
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
            onSessionConfirmed: (updated) => this.loginStore.saveIfSessionMatches(updated) ?? false,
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
            onBeforeSend: ({ chat, rootId, parentId, threaded }) => {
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
      if (err instanceof UnusableOriginalMessageError || err instanceof MessageNotFoundError) {
        throw new GatewayHttpError(422, "unusable_original", errMsg(err), true);
      }
      if (isCredentialDeniedError(err)) {
        throw new GatewayHttpError(503, "needs_login", errMsg(err), true);
      }
      throw new GatewayHttpError(502, "reaction_failed", errMsg(err), false);
    }
  }
}
