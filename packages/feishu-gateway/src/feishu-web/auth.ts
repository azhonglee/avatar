import crypto from "node:crypto";
import { hasSessionCookie, RecordingCookieJar, type CookieRecord, type WebLogin } from "./cookies.ts";
import { fetchWithJar, getHeader, WEB_USER_AGENT, WebHttpError } from "./http.ts";

/**
 * Feishu personal Web QR login flow:
 *   1. Bootstrap web device ID (`window.passport_web_did`) from Messenger page
 *   2. Initialize QR challenge (`/accounts/qrlogin/init`)
 *   3. Poll scan/approval (`/accounts/qrlogin/polling`) every 2s up to 5m
 *   4. Verify live profile (`/accounts/web/user?app_id=12`) and Messenger metadata (`appKey`)
 */

export interface WebEndpoints {
  messengerUrl: string;
  qrInitUrl: string;
  qrPollUrl: string;
  qrRedirectUri: string;
  profileUrl: string;
  gatewayUrl: string;
  ticketUrl: string;
  websocketUrl: string;
  accountsOrigin: string;
  accountsReferer: string;
  messengerOrigin: string;
  /** 可选：Passport CSRF 刷新地址（用于官方注销） */
  csrfUrl?: string;
  /** 可选：Passport 官方 Web 注销地址（固定使用 scope="current"） */
  logoutUrl?: string;
  /** 可选：原生文件/图片上传与下载基地址 */
  resourceBaseUrl?: string;
  allowInsecureHttp?: boolean;
  extraAllowedHosts?: string[];
}

export const DEFAULT_ENDPOINTS: WebEndpoints = {
  messengerUrl: "https://open-dev.feishu.cn/messenger/",
  qrInitUrl: "https://accounts.feishu.cn/accounts/qrlogin/init",
  qrPollUrl: "https://accounts.feishu.cn/accounts/qrlogin/polling",
  qrRedirectUri: "https://open-dev.feishu.cn/next/messenger",
  profileUrl: "https://internal-api-lark-api.feishu.cn/accounts/web/user?app_id=12",
  gatewayUrl: "https://internal-api-lark-api.feishu.cn/im/gateway/",
  ticketUrl: "https://login.feishu.cn/suite/passport/frontier_ticket/",
  websocketUrl: "wss://msg-frontier.feishu.cn/ws/v2",
  accountsOrigin: "https://accounts.feishu.cn",
  accountsReferer: "https://accounts.feishu.cn/accounts/page/login?app_id=1",
  messengerOrigin: "https://open-dev.feishu.cn",
  csrfUrl: "https://internal-api-lark-api.feishu.cn/accounts/csrf",
  logoutUrl: "https://internal-api-lark-api.feishu.cn/accounts/logout/web",
  resourceBaseUrl: "https://internal-api-lark-file.feishu.cn/uni_api",
};

export const QR_LOGIN_TIMEOUT_MS = 5 * 60_000;
export const QR_POLL_INTERVAL_MS = 2_000;

const AUTH_WEB_ID_RE = /window\.passport_web_did\s*=\s*["']([^"']+)["']/;
export const APP_KEY_RE = /appKey["']?\s*:\s*["']([^"']+)/;

export interface LoginChallenge {
  webId: string;
  proxyUnit: string;
  qrCode: string;
  flowKey: string;
  cookies: CookieRecord[];
  createdAtMs: number;
  expiresAtMs: number;
  approvedOwnerId?: string;
}

export type LoginPollStatus = "waiting" | "scanned" | "approved";

export interface NativeProfile {
  id: string;
  name: string;
  openId?: string;
}

const LOSSLESS_ID_KEYS = new Set(["id", "front_user_id"]);

/**
 * 解析 JSON 时无损保留 64 位原生账号 ID（如 7123456789012345678），避免 IEEE-754 double 舍入导致 owner 错配。
 * 优先使用 Node 22+ 原生 JSON.parse reviver 的 context.source；若运行环境不支持则拒绝非安全整数。
 */
export function parseJsonPreserveNativeIds<T>(text: string): T {
  const parseWithCtx = JSON.parse as (
    src: string,
    reviver: (key: string, value: unknown, context?: { source?: string }) => unknown,
  ) => unknown;
  return parseWithCtx(text, (key, value, ctx) => {
    if (LOSSLESS_ID_KEYS.has(key) && typeof value === "number" && ctx?.source && /^-?\d+$/.test(ctx.source)) {
      return ctx.source;
    }
    return value;
  }) as T;
}

export function normalizeNativeId(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw)) {
      throw new WebHttpError("http_error", "飞书原生账号 ID 超出安全整数范围且未能无损解析");
    }
    return String(raw);
  }
  return "";
}

export function resolveEndpoints(overrides?: Partial<WebEndpoints>): WebEndpoints {
  return { ...DEFAULT_ENDPOINTS, ...(overrides ?? {}) };
}

export function authHeaders(
  endpoints: WebEndpoints,
  challenge: Pick<LoginChallenge, "flowKey" | "webId" | "proxyUnit">,
): Record<string, string> {
  const h: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": WEB_USER_AGENT,
    "X-App-Id": "1",
    "X-Api-Version": "1.0.8",
    "X-Device-Info": "platform=websdk",
    "X-Terminal-Type": "2",
    Origin: endpoints.accountsOrigin,
    Referer: endpoints.accountsReferer,
  };
  if (challenge.flowKey) h["X-Flow-Key"] = challenge.flowKey;
  if (challenge.webId) h["X-Web-Id"] = challenge.webId;
  if (challenge.proxyUnit) h["X-Proxy-Unit"] = challenge.proxyUnit;
  return h;
}

export function authenticatedHeaders(
  jar: RecordingCookieJar,
  endpoints: WebEndpoints,
  targetUrl: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent": WEB_USER_AGENT,
    "X-App-Id": "1",
    "X-Api-Version": "1.0.8",
    "X-Device-Info": "platform=websdk",
    "X-Terminal-Type": "2",
    Origin: endpoints.accountsOrigin,
    Referer: endpoints.accountsReferer,
    ...extra,
  };
  const hasExplicitCsrf = Object.keys(headers).some((k) => k.toLowerCase() === "x-csrf-token");
  if (!hasExplicitCsrf) {
    const csrf = jar.cookieValue(new URL(targetUrl), "swp_csrf_token");
    if (csrf) headers["x-csrf-token"] = csrf;
  }
  return headers;
}

export async function readNativeProfile(
  jar: RecordingCookieJar,
  endpoints: WebEndpoints,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<NativeProfile> {
  const res = await fetchWithJar(jar, {
    method: "GET",
    url: endpoints.profileUrl,
    headers: authenticatedHeaders(jar, endpoints, endpoints.profileUrl, { "X-App-Id": "12" }),
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
    allowInsecureHttp: endpoints.allowInsecureHttp,
    extraAllowedHosts: endpoints.extraAllowedHosts,
  });
  if (res.status === 401 || res.status === 403) {
    throw new WebHttpError("credential_denied", `个人 Web 会话鉴权被拒绝 (HTTP ${res.status})`, res.status);
  }
  if (res.status !== 200) {
    throw new WebHttpError("http_error", `查询个人 Web 资料失败 (HTTP ${res.status})`, res.status);
  }
  let parsed: { code?: number; data?: { user?: { id?: unknown; name?: string; open_id?: string; openId?: string } } };
  try {
    parsed = parseJsonPreserveNativeIds<typeof parsed>(res.body.toString("utf8"));
  } catch {
    // 200 with non-JSON body (interstitial / throttle) is transient, never a definitive sign-out
    throw new WebHttpError("http_error", "个人 Web 资料响应暂不可解析", res.status);
  }
  const id = normalizeNativeId(parsed?.data?.user?.id);
  if (typeof parsed?.code !== "number" || parsed.code !== 0 || !id) {
    throw new WebHttpError("http_error", "个人 Web 资料服务暂时不可用", res.status);
  }
  const rawOpenId = parsed.data?.user?.open_id ?? parsed.data?.user?.openId;
  const openId = typeof rawOpenId === "string" && rawOpenId.trim() ? rawOpenId.trim() : undefined;
  return { id, name: String(parsed.data?.user?.name ?? ""), ...(openId ? { openId } : {}) };
}

export async function loadWebMetadata(
  jar: RecordingCookieJar,
  endpoints: WebEndpoints,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ deviceId: string; appKey: string }> {
  const messengerUrl = new URL(endpoints.messengerUrl);
  const accountsUrl = new URL(endpoints.accountsOrigin + "/");
  const deviceId = jar.cookieValue(messengerUrl, "passport_web_did") || jar.cookieValue(accountsUrl, "passport_web_did");
  const res = await fetchWithJar(jar, {
    method: "GET",
    url: endpoints.messengerUrl,
    headers: authenticatedHeaders(jar, endpoints, endpoints.messengerUrl),
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
    allowInsecureHttp: endpoints.allowInsecureHttp,
    extraAllowedHosts: endpoints.extraAllowedHosts,
  });
  if (res.status === 401 || res.status === 403) {
    throw new WebHttpError("credential_denied", `个人 Web 元数据鉴权被拒绝 (HTTP ${res.status})`, res.status);
  }
  if (res.status !== 200) {
    throw new WebHttpError("http_error", `获取个人 Web 元数据失败 (HTTP ${res.status})`, res.status);
  }
  const body = res.body.toString("utf8");
  const match = body.match(APP_KEY_RE);
  // 优先取响应后 Cookie Jar 中的最新 passport_web_did（防止响应轮换该 Cookie 后仍沿用旧值计算签名）
  const resolvedDeviceId =
    jar.cookieValue(messengerUrl, "passport_web_did") || jar.cookieValue(accountsUrl, "passport_web_did") || deviceId;
  if (!match?.[1] || !resolvedDeviceId) {
    throw new WebHttpError("http_error", "已登录的个人 Web 元数据暂不可用（缺少 appKey 或 passport_web_did）", res.status);
  }
  return { deviceId: resolvedDeviceId, appKey: match[1] };
}

/** Step 1 & 2: Bootstrap Web device ID and request a fresh QR login challenge. */
export async function beginLogin(opts: {
  endpoints?: Partial<WebEndpoints>;
  signal?: AbortSignal;
  timeoutMs?: number;
} = {}): Promise<LoginChallenge> {
  const ep = resolveEndpoints(opts.endpoints);
  const jar = new RecordingCookieJar(ep.extraAllowedHosts);

  // Step 1: Fetch messenger page for issuer-assigned passport_web_did
  const bootRes = await fetchWithJar(jar, {
    method: "GET",
    url: ep.messengerUrl,
    headers: { "User-Agent": WEB_USER_AGENT },
    signal: opts.signal,
    timeoutMs: opts.timeoutMs,
    allowInsecureHttp: ep.allowInsecureHttp,
    extraAllowedHosts: ep.extraAllowedHosts,
  });
  if (bootRes.status !== 200) {
    throw new WebHttpError("http_error", `初始化个人 Web 登录页失败 (HTTP ${bootRes.status})`, bootRes.status);
  }
  const webIdMatch = bootRes.body.toString("utf8").match(AUTH_WEB_ID_RE);
  const webId = webIdMatch?.[1] ?? "";
  if (!webId || webId.length > 256 || webId !== webId.trim() || /[\r\n\0]/.test(webId)) {
    throw new WebHttpError("http_error", "未能从飞书登录页获取到有效的 Web 设备标识");
  }
  const initialProxyUnit = getHeader(bootRes.headers, "x-proxy-unit");

  // Step 2: Init QR login challenge
  const initRes = await fetchWithJar(jar, {
    method: "POST",
    url: ep.qrInitUrl,
    headers: authHeaders(ep, { flowKey: "", webId, proxyUnit: initialProxyUnit }),
    body: JSON.stringify({ redirect_uri: ep.qrRedirectUri }),
    signal: opts.signal,
    timeoutMs: opts.timeoutMs,
    allowInsecureHttp: ep.allowInsecureHttp,
    extraAllowedHosts: ep.extraAllowedHosts,
  });
  if (initRes.status !== 200) {
    throw new WebHttpError("http_error", `申请扫码登录二维码失败 (HTTP ${initRes.status})`, initRes.status);
  }
  let parsed: { code?: number; data?: { step_info?: { token?: string } } };
  try {
    parsed = JSON.parse(initRes.body.toString("utf8")) as typeof parsed;
  } catch {
    throw new WebHttpError("http_error", "扫码登录初始化响应不可解析");
  }
  const token = parsed?.data?.step_info?.token ?? "";
  if (parsed?.code !== 0 || !token) {
    throw new WebHttpError("http_error", `未签发登录二维码 (code=${String(parsed?.code ?? "unknown")})`);
  }

  const now = Date.now();
  return {
    webId,
    proxyUnit: getHeader(initRes.headers, "x-proxy-unit") || initialProxyUnit,
    qrCode: JSON.stringify({ qrlogin: { token } }),
    flowKey: getHeader(initRes.headers, "x-flow-key").trim(),
    cookies: jar.records(now),
    createdAtMs: now,
    expiresAtMs: now + QR_LOGIN_TIMEOUT_MS,
  };
}

interface PollDecision {
  approved: boolean;
  scanned: boolean;
  ownerId: string;
  unreadable?: boolean;
}

export function decodeLoginPoll(body: Buffer): PollDecision {
  let parsed: {
    code?: number;
    data?: {
      step_info?: { status?: number; front_user_id?: unknown };
      next_step?: string;
    };
  };
  try {
    parsed = parseJsonPreserveNativeIds<typeof parsed>(body.toString("utf8"));
  } catch {
    return { approved: false, scanned: false, ownerId: "", unreadable: true };
  }
  if (typeof parsed?.code !== "number") {
    return { approved: false, scanned: false, ownerId: "", unreadable: true };
  }
  if (parsed.code !== 0) {
    throw new WebHttpError("http_error", `扫码状态轮询被拒绝 (code=${parsed.code})`);
  }
  const step = parsed.data?.step_info;
  const status = typeof step?.status === "number" ? step.status : undefined;
  const nextStep = parsed.data?.next_step ?? "";
  if (status !== undefined && (status < 0 || status >= 3)) {
    throw new WebHttpError("credential_denied", "二维码已过期或被取消");
  }
  if (nextStep === "enter_app" && (status === undefined || status === 0)) {
    const ownerId = normalizeNativeId(step?.front_user_id);
    if (ownerId) return { approved: true, scanned: true, ownerId };
  }
  if (nextStep && nextStep !== "qr_login_polling") {
    throw new WebHttpError("credential_denied", `需要额外的网页端人工验证步骤：${nextStep}`);
  }
  if (status === undefined) {
    throw new WebHttpError("http_error", "扫码轮询缺少状态字段");
  }
  return { approved: status === 0, scanned: status === 2, ownerId: normalizeNativeId(step?.front_user_id) };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new WebHttpError("aborted", "扫码登录已取消"));
      return;
    }
    const onAbort = () => {
      clearTimeout(t);
      reject(new WebHttpError("aborted", "扫码登录已取消"));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseRetryAfterMs(headerVal: string, nowMs = Date.now()): number | undefined {
  const trimmed = headerVal.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const sec = Number(trimmed);
    return Number.isFinite(sec) && sec >= 0 ? sec * 1000 : undefined;
  }
  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) {
    return Math.max(0, targetMs - nowMs);
  }
  return undefined;
}

/** Step 3 & 4: Poll until the human scans and approves the QR code, then verify owner & metadata. */
export async function pollLogin(
  initialChallenge: LoginChallenge,
  opts: {
    endpoints?: Partial<WebEndpoints>;
    pollIntervalMs?: number;
    verifyTimeoutMs?: number;
    signal?: AbortSignal;
    onProgress?: (status: LoginPollStatus, challenge: LoginChallenge) => void;
  } = {},
): Promise<WebLogin> {
  const ep = resolveEndpoints(opts.endpoints);
  const pollIntervalMs = opts.pollIntervalMs ?? QR_POLL_INTERVAL_MS;
  const verifyTimeoutMs = opts.verifyTimeoutMs ?? Math.max(30_000, pollIntervalMs * 10);
  let challenge: LoginChallenge = { ...initialChallenge, cookies: [...initialChallenge.cookies] };

  if (!challenge.createdAtMs || !challenge.flowKey) {
    throw new WebHttpError("credential_denied", "无效的二维码登录会话");
  }

  const jar = RecordingCookieJar.fromRecords(challenge.cookies, ep.extraAllowedHosts);

  const isTransientVerifyError = (err: unknown): boolean => {
    if (!(err instanceof WebHttpError)) return false;
    if (err.code === "transport") return true;
    if (err.code === "http_error") {
      return (
        err.status === undefined ||
        err.status === 200 ||
        err.status === 408 ||
        err.status === 429 ||
        (err.status >= 500 && err.status <= 599)
      );
    }
    return false;
  };

  const runVerifyStep = async <T>(step: () => Promise<T>, deadlineMs: number): Promise<T> => {
    let attempt = 0;
    while (true) {
      if (opts.signal?.aborted) {
        throw new WebHttpError("aborted", "扫码登录已取消");
      }
      try {
        return await step();
      } catch (err) {
        if (opts.signal?.aborted) {
          throw new WebHttpError("aborted", "扫码登录已取消");
        }
        if (!isTransientVerifyError(err)) {
          throw err;
        }
        attempt++;
        const remaining = deadlineMs - Date.now();
        if (remaining <= 0) throw err;
        const delayMs = Math.min(Math.min(pollIntervalMs * 2 ** Math.min(attempt - 1, 3), 5_000), remaining);
        await sleep(delayMs, opts.signal);
      }
    }
  };

  const finalize = async (): Promise<WebLogin> => {
    const deadlineMs = Date.now() + verifyTimeoutMs;
    const profile = await runVerifyStep(() => readNativeProfile(jar, ep, { signal: opts.signal }), deadlineMs);
    if (challenge.approvedOwnerId && profile.id !== challenge.approvedOwnerId) {
      throw new WebHttpError("credential_denied", "已登录账号与扫码确认的账号不一致");
    }
    await runVerifyStep(() => loadWebMetadata(jar, ep, { signal: opts.signal }), deadlineMs);
    return {
      cookies: jar.records(),
      owner_id: profile.id,
      owner_name: profile.name,
      ...(profile.openId ? { owner_open_id: profile.openId } : {}),
      session_id: crypto.randomUUID(),
      updated_at: new Date().toISOString(),
    };
  };

  if (hasSessionCookie(jar.records())) {
    return finalize();
  }

  let lastProgress: LoginPollStatus | "" = "";
  const emitProgress = (s: LoginPollStatus) => {
    if (s !== lastProgress) {
      lastProgress = s;
      opts.onProgress?.(s, challenge);
    }
  };

  let transientFailures = 0;
  const maxTransientBackoffMs = Math.max(pollIntervalMs, 15_000);
  const isTransientStatus = (status: number): boolean =>
    status === 408 || status === 429 || (status >= 500 && status <= 599);

  while (true) {
    if (opts.signal?.aborted) {
      throw new WebHttpError("aborted", "扫码登录已取消");
    }
    if (Date.now() >= challenge.expiresAtMs) {
      throw new WebHttpError("credential_denied", "登录二维码已过期，请重新执行扫码");
    }

    let res: Awaited<ReturnType<typeof fetchWithJar>>;
    try {
      res = await fetchWithJar(jar, {
        method: "POST",
        url: ep.qrPollUrl,
        headers: authHeaders(ep, challenge),
        body: "{}",
        signal: opts.signal,
        allowInsecureHttp: ep.allowInsecureHttp,
        extraAllowedHosts: ep.extraAllowedHosts,
      });
    } catch (err) {
      if (opts.signal?.aborted) {
        throw new WebHttpError("aborted", "扫码登录已取消");
      }
      if (err instanceof WebHttpError && err.code === "transport") {
        transientFailures++;
        const remaining = challenge.expiresAtMs - Date.now();
        if (remaining <= 0) {
          throw new WebHttpError("credential_denied", "登录二维码已过期，请重新执行扫码");
        }
        const delayMs = Math.min(pollIntervalMs * 2 ** Math.min(transientFailures - 1, 4), maxTransientBackoffMs);
        await sleep(Math.min(delayMs, remaining), opts.signal);
        continue;
      }
      throw err;
    }

    if (res.status === 401 || res.status === 403) {
      throw new WebHttpError("credential_denied", `扫码轮询被拒绝 (HTTP ${res.status})`, res.status);
    }
    if (isTransientStatus(res.status)) {
      transientFailures++;
      const nowMs = Date.now();
      const remaining = challenge.expiresAtMs - nowMs;
      if (remaining <= 0) {
        throw new WebHttpError("credential_denied", "登录二维码已过期，请重新执行扫码");
      }
      const clientBackoffMs = Math.min(pollIntervalMs * 2 ** Math.min(transientFailures - 1, 4), maxTransientBackoffMs);
      const serverDelayMs = parseRetryAfterMs(getHeader(res.headers, "retry-after"), nowMs);
      if (serverDelayMs !== undefined) {
        // 严格尊重服务端 Retry-After（含秒数与 HTTP-date），绝不截断提早重试；若超过二维码剩余寿命则直接过期退出
        if (serverDelayMs >= remaining) {
          throw new WebHttpError("credential_denied", "登录二维码在服务端限流等待期内已过期，请重新执行扫码");
        }
        await sleep(Math.max(Math.min(clientBackoffMs, remaining), serverDelayMs), opts.signal);
      } else {
        await sleep(Math.min(clientBackoffMs, remaining), opts.signal);
      }
      continue;
    }
    if (res.status !== 200) {
      throw new WebHttpError("http_error", `扫码轮询被拒绝 (HTTP ${res.status})`, res.status);
    }
    transientFailures = 0;
    const decision = decodeLoginPoll(res.body);
    if (!decision.unreadable) {
      const nextFlow = getHeader(res.headers, "x-flow-key").trim();
      const nextProxy = getHeader(res.headers, "x-proxy-unit");
      challenge = {
        ...challenge,
        cookies: jar.records(),
        flowKey: nextFlow || challenge.flowKey,
        proxyUnit: nextProxy || challenge.proxyUnit,
        approvedOwnerId: decision.ownerId || challenge.approvedOwnerId,
      };
      if (decision.approved) {
        emitProgress("approved");
        return finalize();
      }
      emitProgress(decision.scanned ? "scanned" : "waiting");
    }

    const remaining = challenge.expiresAtMs - Date.now();
    if (remaining <= 0) {
      throw new WebHttpError("credential_denied", "登录二维码已过期，请重新执行扫码");
    }
    await sleep(Math.min(pollIntervalMs, remaining), opts.signal);
  }
}

export interface LogoutResult {
  serverAccepted: boolean;
  sessionRevoked: boolean;
  alreadyRevoked?: boolean;
}

export type LogoutErrorCode =
  | "owner_mismatch"
  | "csrf_failed"
  | "csrf_missing"
  | "preflight_failed"
  | "outcome_unknown"
  | "revocation_unconfirmed";

export class LogoutError extends Error {
  readonly code: LogoutErrorCode;
  readonly result: LogoutResult;

  constructor(code: LogoutErrorCode, message: string, result: LogoutResult, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "LogoutError";
    this.code = code;
    this.result = result;
  }
}

function hasZeroCodeJson(body: Buffer): boolean {
  try {
    const parsed = JSON.parse(body.toString("utf8")) as { code?: unknown };
    return typeof parsed?.code === "number" && parsed.code === 0;
  } catch {
    return false;
  }
}

/**
 * 官方服务端个人 Web 会话注销（固定 scope="current"，绝不注销手机/桌面/浏览器等其他会话）：
 *   1. 核验当前会话仍属于 login.owner_id（若已 401/403 视为服务端早已失效）；
 *   2. POST /accounts/csrf 获取最新 swp_csrf_token；
 *   3. 克隆独立的 pre-logout cookie jar 并先探活 preflight（确保旧凭据在注销前有效）；
 *   4. POST /accounts/logout/web 传 {"scope":"current"} 与 X-Csrf-Token；
 *   5. 用克隆的旧凭据独立探活 profileUrl，仅当明确返回 401/403 才确认 sessionRevoked=true。
 */
export async function logoutWebSession(
  login: WebLogin,
  opts: {
    endpoints?: Partial<WebEndpoints>;
    signal?: AbortSignal;
    timeoutMs?: number;
    /** 在真正发出第 4 步 POST /accounts/logout/web 之前触发（用于落盘 logout_fence = pending，避免前置网络抖动锁死会话） */
    onBeforeLogout?: () => void;
  } = {},
): Promise<LogoutResult> {
  const ep = resolveEndpoints(opts.endpoints);
  const csrfUrl = ep.csrfUrl ?? DEFAULT_ENDPOINTS.csrfUrl!;
  const logoutUrl = ep.logoutUrl ?? DEFAULT_ENDPOINTS.logoutUrl!;
  const jar = RecordingCookieJar.fromRecords(login.cookies, ep.extraAllowedHosts);

  // 1) 确认当前凭据身份；若服务端已返回 401/403 说明旧会话本已吊销
  try {
    const profile = await readNativeProfile(jar, ep, { signal: opts.signal, timeoutMs: opts.timeoutMs });
    if (profile.id !== login.owner_id) {
      throw new LogoutError(
        "owner_mismatch",
        `当前会话账号（${profile.id}）与本地绑定账号（${login.owner_id}）不一致，拒绝执行注销`,
        { serverAccepted: false, sessionRevoked: false },
      );
    }
  } catch (err) {
    if (err instanceof LogoutError) throw err;
    if (err instanceof WebHttpError && err.code === "credential_denied") {
      return { serverAccepted: false, sessionRevoked: true, alreadyRevoked: true };
    }
    throw new LogoutError(
      "preflight_failed",
      `注销前核验会话状态失败：${err instanceof Error ? err.message : String(err)}`,
      { serverAccepted: false, sessionRevoked: false },
      err,
    );
  }

  // 2) 刷新 CSRF Token
  let csrfRes: Awaited<ReturnType<typeof fetchWithJar>>;
  try {
    csrfRes = await fetchWithJar(jar, {
      method: "POST",
      url: csrfUrl,
      headers: authenticatedHeaders(jar, ep, csrfUrl, { "Content-Type": "application/json" }),
      body: "{}",
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
      allowInsecureHttp: ep.allowInsecureHttp,
      extraAllowedHosts: ep.extraAllowedHosts,
    });
  } catch (err) {
    throw new LogoutError(
      "csrf_failed",
      `请求官方注销 CSRF 失败：${err instanceof Error ? err.message : String(err)}`,
      { serverAccepted: false, sessionRevoked: false },
      err,
    );
  }
  if (csrfRes.status !== 200 || !hasZeroCodeJson(csrfRes.body)) {
    throw new LogoutError("csrf_failed", `获取官方注销 CSRF 被拒绝 (HTTP ${csrfRes.status})`, {
      serverAccepted: false,
      sessionRevoked: false,
    });
  }
  const csrfToken =
    jar.cookieValue(new URL(logoutUrl), "swp_csrf_token") ||
    jar.cookieValue(new URL(csrfUrl), "swp_csrf_token");
  if (!csrfToken) {
    throw new LogoutError("csrf_missing", "响应中未返回有效的 swp_csrf_token，无法执行官方注销", {
      serverAccepted: false,
      sessionRevoked: false,
    });
  }

  // 3) 独立克隆 pre-logout 凭据并做 preflight（避免事后把 live jar 清空 Cookie 误当成服务端吊销）
  const probeJar = jar.clone();
  try {
    const probeProfile = await readNativeProfile(probeJar, ep, { signal: opts.signal, timeoutMs: opts.timeoutMs });
    if (probeProfile.id !== login.owner_id) {
      throw new LogoutError("owner_mismatch", "独立预检凭据账号不匹配，拒绝执行注销", {
        serverAccepted: false,
        sessionRevoked: false,
      });
    }
  } catch (err) {
    if (err instanceof LogoutError) throw err;
    throw new LogoutError(
      "preflight_failed",
      `注销前独立凭据预检失败：${err instanceof Error ? err.message : String(err)}`,
      { serverAccepted: false, sessionRevoked: false },
      err,
    );
  }

  // 4) 官方注销：强制 scope="current"，严禁使用默认 all；真正发送前才落盘 pending 护栏
  opts.onBeforeLogout?.();
  let logoutRes: Awaited<ReturnType<typeof fetchWithJar>>;
  try {
    logoutRes = await fetchWithJar(jar, {
      method: "POST",
      url: logoutUrl,
      headers: authenticatedHeaders(jar, ep, logoutUrl, {
        "Content-Type": "application/json",
        "X-Csrf-Token": csrfToken,
      }),
      body: JSON.stringify({ scope: "current" }),
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
      allowInsecureHttp: ep.allowInsecureHttp,
      extraAllowedHosts: ep.extraAllowedHosts,
    });
  } catch (err) {
    throw new LogoutError(
      "outcome_unknown",
      `官方注销请求传输中断，结果不明确，请勿盲目重试：${err instanceof Error ? err.message : String(err)}`,
      { serverAccepted: false, sessionRevoked: false },
      err,
    );
  }
  if (logoutRes.status !== 200 || !hasZeroCodeJson(logoutRes.body)) {
    throw new LogoutError(
      "outcome_unknown",
      `官方注销响应异常 (HTTP ${logoutRes.status})，结果不明确，请勿盲目重试`,
      { serverAccepted: false, sessionRevoked: false },
    );
  }

  // 5) 用独立的 pre-logout 凭据探活，必须收到 401/403 才算确认服务端吊销
  try {
    const checkRes = await fetchWithJar(probeJar, {
      method: "GET",
      url: ep.profileUrl,
      headers: authenticatedHeaders(probeJar, ep, ep.profileUrl, { "X-App-Id": "12" }),
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
      allowInsecureHttp: ep.allowInsecureHttp,
      extraAllowedHosts: ep.extraAllowedHosts,
    });
    if (checkRes.status === 401 || checkRes.status === 403) {
      return { serverAccepted: true, sessionRevoked: true };
    }
    throw new LogoutError(
      "revocation_unconfirmed",
      `服务端接受了注销请求，但旧凭据独立探活返回 HTTP ${checkRes.status}（未确认吊销），请勿盲目重试`,
      { serverAccepted: true, sessionRevoked: false },
    );
  } catch (err) {
    if (err instanceof LogoutError) throw err;
    throw new LogoutError(
      "revocation_unconfirmed",
      `服务端接受了注销请求，但独立探活失败，无法确认吊销状态：${err instanceof Error ? err.message : String(err)}`,
      { serverAccepted: true, sessionRevoked: false },
      err,
    );
  }
}
