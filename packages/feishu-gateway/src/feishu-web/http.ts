import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";
import { isAllowedFeishuHost, RecordingCookieJar } from "./cookies.ts";
import { MAX_WIRE_BYTES } from "./proto.ts";

/**
 * Bounded HTTPS/HTTP transport with manual redirect boundary enforcement and recording cookie jar.
 * Every hop (including 3xx redirects) validates host allowlist, stages Set-Cookie headers
 * (discarding them on 401/403), strips sensitive auth headers across host changes,
 * and re-derives `x-csrf-token` on redirect targets.
 */

export const WEB_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";

export const DEFAULT_HTTP_TIMEOUT_MS = 20_000;
export const MAX_REDIRECTS = 30;

const CROSS_HOST_STRIP_HEADERS = new Set(["x-flow-key", "x-web-id", "x-proxy-unit", "x-csrf-token"]);

export interface HttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  url: string;
  /** 本次请求（含重定向跳）是否收到过 Set-Cookie 响应头并成功提交 */
  cookiesUpdated?: boolean;
}

export interface HttpRequestOptions {
  method: "GET" | "POST";
  url: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  /** Default false in production (HTTPS only); tests can set true for local http:// mock servers. */
  allowInsecureHttp?: boolean;
  extraAllowedHosts?: Iterable<string>;
}

export class WebHttpError extends Error {
  readonly code: "credential_denied" | "http_error" | "transport" | "redirect_rejected" | "aborted";
  readonly status?: number;

  constructor(code: WebHttpError["code"], message: string, status?: number, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "WebHttpError";
    this.code = code;
    this.status = status;
  }
}

export function getHeader(headers: Record<string, string | string[] | undefined>, name: string): string {
  const v = headers[name.toLowerCase()];
  if (Array.isArray(v)) return v[0] ?? "";
  return v ?? "";
}

function isDisallowedIpv4(a: number, b: number, c: number): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true; // 0/8, 10/8, 127/8, multicast/reserved
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud IMDS)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
  return false;
}

function expandIpv6Words(raw: string): number[] | undefined {
  let addr = raw.toLowerCase();
  const zoneIdx = addr.indexOf("%");
  if (zoneIdx >= 0) addr = addr.slice(0, zoneIdx);

  // Convert trailing embedded IPv4 dotted quad (e.g. ::ffff:127.0.0.1) into two 16-bit hex groups
  const lastColon = addr.lastIndexOf(":");
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes(".")) {
    const v4 = addr.slice(lastColon + 1);
    if (net.isIP(v4) !== 4) return undefined;
    const octets = v4.split(".").map((s) => Number.parseInt(s, 10));
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = addr.split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (halves.length === 1 && left.length !== 8) return undefined;
  if (halves.length === 2 && missing < 1) return undefined;

  const groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (groups.length !== 8) return undefined;
  const words: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return undefined;
    words.push(Number.parseInt(g, 16));
  }
  return words;
}

/**
 * 判定目标 IP 是否属于禁止出网访问的非公网地址（私有网段、回环、链路本地、CGNAT、组播、未指定及 IPv4 映射私有地址）。
 * 非法 IP 字符串按 fail-closed 返回 true。
 */
export function isDisallowedRemoteIp(rawAddress: string): boolean {
  const clean = rawAddress.trim().replace(/^\[|\]$/g, "");
  const withoutZone = clean.includes("%") ? clean.slice(0, clean.indexOf("%")) : clean;
  const family = net.isIP(withoutZone);
  if (family === 4) {
    const octets = withoutZone.split(".").map((s) => Number.parseInt(s, 10));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    return isDisallowedIpv4(octets[0]!, octets[1]!, octets[2]!);
  }
  if (family === 6) {
    const w = expandIpv6Words(withoutZone);
    if (!w) return true;
    const allZero0to4 = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0;
    // :: (unspecified), ::1 (loopback), ::/96 (deprecated IPv4-compatible)
    if (allZero0to4 && w[5] === 0) return true;
    // ::ffff:0:0/96 (IPv4-mapped)
    if (allZero0to4 && w[5] === 0xffff) {
      return isDisallowedIpv4(w[6]! >> 8, w[6]! & 0xff, w[7]! >> 8);
    }
    // ::ffff:0:0:0/96 (IPv4-translated)
    if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0xffff && w[5] === 0) {
      return isDisallowedIpv4(w[6]! >> 8, w[6]! & 0xff, w[7]! >> 8);
    }
    // 64:ff9b::/96 (NAT64 well-known prefix) & 64:ff9b:1::/48 (local-use NAT64)
    if (w[0] === 0x0064 && w[1] === 0xff9b) {
      if (w[2] === 0x0001) return true;
      if (w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) {
        return isDisallowedIpv4(w[6]! >> 8, w[6]! & 0xff, w[7]! >> 8);
      }
    }
    // 100::/64 (RFC 6666 discard-only)
    if (w[0] === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) return true;
    // 2002::/16 (6to4 embedding IPv4 in w[1..2])
    if (w[0] === 0x2002) {
      return isDisallowedIpv4(w[1]! >> 8, w[1]! & 0xff, w[2]! >> 8);
    }
    if ((w[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 (Unique Local)
    if ((w[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 (Link-Local)
    if ((w[0]! & 0xffc0) === 0xfec0) return true; // fec0::/10 (Site-Local)
    if ((w[0]! & 0xff00) === 0xff00) return true; // ff00::/8 (Multicast)
    if (w[0] === 0x2001 && w[1] === 0x0db8) return true; // 2001:db8::/32 (Documentation)
    return false;
  }
  return true;
}

export const publicOnlyLookup: NonNullable<http.RequestOptions["lookup"]> = (hostname, options, callback) => {
  const wantAll = typeof options === "object" && options !== null && !!options.all;
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) {
      if (wantAll) {
        (callback as (e: NodeJS.ErrnoException | null, addrs: dns.LookupAddress[]) => void)(err, []);
      } else {
        (callback as (e: NodeJS.ErrnoException | null, addr: string, family: number) => void)(err, "", 4);
      }
      return;
    }
    const list = Array.isArray(addresses) ? addresses : [];
    if (list.length === 0) {
      const noAddrErr = new WebHttpError("redirect_rejected", `目标主机 ${hostname} 未解析出有效公网 IP 地址`);
      if (wantAll) {
        (callback as (e: NodeJS.ErrnoException | null, addrs: dns.LookupAddress[]) => void)(noAddrErr, []);
      } else {
        (callback as (e: NodeJS.ErrnoException | null, addr: string, family: number) => void)(noAddrErr, "", 4);
      }
      return;
    }
    for (const entry of list) {
      if (isDisallowedRemoteIp(entry.address)) {
        const blockedErr = new WebHttpError(
          "redirect_rejected",
          `拒绝连接到非公网 IP 地址（${hostname} -> ${entry.address}）`,
        );
        if (wantAll) {
          (callback as (e: NodeJS.ErrnoException | null, addrs: dns.LookupAddress[]) => void)(blockedErr, []);
        } else {
          (callback as (e: NodeJS.ErrnoException | null, addr: string, family: number) => void)(blockedErr, "", 4);
        }
        return;
      }
    }
    if (wantAll) {
      (callback as (e: NodeJS.ErrnoException | null, addrs: dns.LookupAddress[]) => void)(null, list);
    } else {
      (callback as (e: NodeJS.ErrnoException | null, addr: string, family: number) => void)(
        null,
        list[0]!.address,
        list[0]!.family,
      );
    }
  });
};

function validateTarget(target: URL, allowInsecureHttp: boolean, extraAllowed?: Iterable<string>): void {
  const protocolOk = target.protocol === "https:" || (allowInsecureHttp && target.protocol === "http:");
  if (!protocolOk || !isAllowedFeishuHost(target.hostname, extraAllowed)) {
    throw new WebHttpError("redirect_rejected", `拒绝访问非允许的目标地址：${target.origin}`);
  }
  if (!allowInsecureHttp) {
    const bare = target.hostname.replace(/^\[|\]$/g, "");
    if (net.isIP(bare) !== 0 && isDisallowedRemoteIp(bare)) {
      throw new WebHttpError("redirect_rejected", `拒绝访问非公网 IP 目标地址：${target.origin}`);
    }
  }
}

function singleRequest(
  target: URL,
  method: "GET" | "POST",
  headers: Record<string, string>,
  body: Buffer | undefined,
  timeoutMs: number,
  maxBytes: number,
  allowInsecureHttp: boolean,
  signal?: AbortSignal,
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new WebHttpError("aborted", "请求已取消"));
      return;
    }
    const mod = target.protocol === "https:" ? https : http;
    let settled = false;
    let activeDecoder: zlib.Gunzip | zlib.Inflate | undefined;
    const destroyDecoder = (err?: Error) => {
      if (activeDecoder && !activeDecoder.destroyed) activeDecoder.destroy(err);
    };
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    };

    const req = mod.request(
      target,
      {
        method,
        ...(!allowInsecureHttp ? { lookup: publicOnlyLookup } : {}),
        headers: {
          ...headers,
          ...(body ? { "Content-Length": String(body.length) } : {}),
        },
      },
      (res) => {
        const encoding = String(res.headers["content-encoding"] ?? "").toLowerCase();
        const emptyBody = res.statusCode === 204 || res.statusCode === 304 || res.headers["content-length"] === "0";
        let stream: NodeJS.ReadableStream = res;
        if (!emptyBody && encoding === "gzip") {
          activeDecoder = zlib.createGunzip();
          res.pipe(activeDecoder);
          stream = activeDecoder;
        } else if (!emptyBody && encoding === "deflate") {
          activeDecoder = zlib.createInflate();
          res.pipe(activeDecoder);
          stream = activeDecoder;
        }

        const failStream = (msg: string, err?: Error) => {
          destroyDecoder(err);
          done(() => reject(new WebHttpError("transport", msg, undefined, err)));
        };
        if (activeDecoder) {
          res.on("error", (err) => failStream(`读取响应失败：${err.message}`, err));
        }
        res.on("aborted", () => failStream("读取响应失败：连接意外中断"));
        res.on("close", () => {
          if (!res.complete && !settled) failStream("读取响应失败：连接未完成即关闭");
        });

        const chunks: Buffer[] = [];
        let total = 0;
        stream.on("data", (chunk: Buffer | string) => {
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          total += buf.length;
          if (total > maxBytes) {
            req.destroy();
            destroyDecoder();
            done(() => reject(new WebHttpError("http_error", `响应体超过上限 (${maxBytes} bytes)`)));
            return;
          }
          chunks.push(buf);
        });
        stream.on("error", (err) => failStream(`读取响应失败：${err.message}`, err));
        stream.on("end", () => {
          done(() =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks, total),
              url: target.toString(),
            }),
          );
        });
      },
    );

    const onAbort = () => {
      req.destroy();
      destroyDecoder();
      done(() => reject(new WebHttpError("aborted", "请求已取消")));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      req.destroy();
      destroyDecoder();
      done(() => reject(new WebHttpError("transport", `请求超时 (${timeoutMs}ms)`)));
    }, timeoutMs);

    req.on("error", (err) => {
      destroyDecoder(err);
      if (err instanceof WebHttpError) {
        done(() => reject(err));
        return;
      }
      done(() => reject(new WebHttpError("transport", `网络请求失败：${err.message}`, undefined, err)));
    });

    if (body && body.length > 0) req.write(body);
    req.end();
  });
}

/** Execute a bounded HTTP request following Feishu-only redirects while staging rotated cookies. */
export async function fetchWithJar(jar: RecordingCookieJar, opts: HttpRequestOptions): Promise<HttpResponse> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? MAX_WIRE_BYTES;
  const allowInsecureHttp = !!opts.allowInsecureHttp;

  let currentUrl = new URL(opts.url);
  let method: "GET" | "POST" = opts.method;
  let body = opts.body === undefined ? undefined : Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body, "utf8");
  let headers: Record<string, string> = { ...(opts.headers ?? {}) };
  const stagedCookies: { url: URL; headers: string[] | string; nowMs: number }[] = [];

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    validateTarget(currentUrl, allowInsecureHttp, opts.extraAllowedHosts);
    const reqHeaders: Record<string, string> = { ...headers };
    let viewJar = jar;
    if (stagedCookies.length > 0) {
      viewJar = jar.clone();
      viewJar.applyStaged(stagedCookies);
    }
    const cookie = viewJar.cookieHeader(currentUrl);
    if (cookie) reqHeaders["Cookie"] = cookie;
    else delete reqHeaders["Cookie"];

    if (hop > 0) {
      for (const k of Object.keys(reqHeaders)) {
        if (k.toLowerCase() === "x-csrf-token") delete reqHeaders[k];
      }
      const destCsrf = viewJar.cookieValue(currentUrl, "swp_csrf_token");
      if (destCsrf) reqHeaders["x-csrf-token"] = destCsrf;
    }

    const res = await singleRequest(currentUrl, method, reqHeaders, body, timeoutMs, maxBytes, allowInsecureHttp, opts.signal);
    const rawSetCookie = res.headers["set-cookie"];
    if (rawSetCookie) {
      stagedCookies.push({ url: new URL(currentUrl.toString()), headers: rawSetCookie, nowMs: Date.now() });
    }

    const isRedirect = res.status === 301 || res.status === 302 || res.status === 303 || res.status === 307 || res.status === 308;
    const loc = getHeader(res.headers, "location");
    if (!isRedirect || !loc) {
      if (res.status === 401 || res.status === 403) {
        return { ...res, cookiesUpdated: false };
      }
      const cookiesUpdated = stagedCookies.length > 0 ? jar.applyStaged(stagedCookies) : false;
      return { ...res, cookiesUpdated };
    }

    if (hop >= MAX_REDIRECTS) {
      throw new WebHttpError("redirect_rejected", "个人 Web 重定向次数超过上限");
    }
    const nextUrl = new URL(loc, currentUrl);
    validateTarget(nextUrl, allowInsecureHttp, opts.extraAllowedHosts);

    if (nextUrl.host !== currentUrl.host) {
      const cleaned: Record<string, string> = {};
      for (const [k, v] of Object.entries(headers)) {
        if (!CROSS_HOST_STRIP_HEADERS.has(k.toLowerCase())) cleaned[k] = v;
      }
      headers = cleaned;
    }

    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
      method = "GET";
      body = undefined;
      for (const k of Object.keys(headers)) {
        if (k.toLowerCase() === "content-type" || k.toLowerCase() === "content-length") delete headers[k];
      }
    }
    currentUrl = nextUrl;
  }

  throw new WebHttpError("redirect_rejected", "个人 Web 重定向次数超过上限");
}
