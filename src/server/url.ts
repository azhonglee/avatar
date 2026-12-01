import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import os from "node:os";
import type { Store } from "../store.ts";

/**
 * 控制台 URL 与免登短期票据工具（纯内核工具，零 server/queries/api 依赖）。
 * 供卡片链接渲染、setup、doctor、server 共同复用。
 */

const VIRTUAL_IFACE = /^(lo|docker|br-|veth|virbr|cni|flannel|kube|podman|cilium|dummy)/i;
const TUNNEL_IFACE = /^(utun|tun|tap|wg|tailscale|zt)/i;
const LOGIN_TICKET_TTL_MS = 7 * 86_400_000;

function isPrivateLanIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function isCgnatIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

/** 选一个最合适的局域网 IPv4（优先物理网卡上的私网地址，避开 docker/网桥/link-local）。 */
export function detectLanIp(ifaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>): string | undefined {
  let map = ifaces;
  if (!map) {
    try {
      map = os.networkInterfaces();
    } catch {
      return undefined;
    }
  }
  let best: { ip: string; score: number } | undefined;
  for (const [name, list] of Object.entries(map)) {
    for (const info of list ?? []) {
      const family = String(info.family);
      if (info.internal || family !== "IPv4" || !info.address || info.address === "0.0.0.0" || info.address.startsWith("169.254.")) continue;
      let score = VIRTUAL_IFACE.test(name) ? 10 : TUNNEL_IFACE.test(name) ? 50 : 100;
      score += isPrivateLanIpv4(info.address) ? 30 : isCgnatIpv4(info.address) ? 20 : 10;
      if (!best || score > best.score) best = { ip: info.address, score };
    }
  }
  return best?.ip;
}

export function isWildcardHost(host: string): boolean {
  const h = host.trim().replace(/^\[|\]$/g, "");
  return !h || h === "0.0.0.0" || h === "::";
}

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

export function formatHost(host: string): string {
  const h = host.trim().replace(/^\[|\]$/g, "");
  return h.includes(":") ? `[${h}]` : h;
}

/** 解析对外展示的控制台主机名：监听通配地址（0.0.0.0 / ::）时优先使用本机局域网 IP，无可用网卡时回退 127.0.0.1。 */
export function resolveConsoleHost(host: string, ifaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>): string {
  return isWildcardHost(host) ? (detectLanIp(ifaces) ?? "127.0.0.1") : host.trim().replace(/^\[|\]$/g, "");
}

/** 构造控制台基址（形如 http://<局域网IP>:7878）。 */
export function consoleBaseUrl(host: string, port: number, ifaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>): string {
  return `http://${formatHost(resolveConsoleHost(host, ifaces))}:${port}`;
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function serverToken(app: { store: Store }, rotate = false): string {
  let t = app.store.get("server.token");
  if (!t || rotate) {
    t = randomBytes(24).toString("base64url");
    app.store.set("server.token", t);
  }
  return t;
}

/** 用主令牌签发短期无状态登录票据（`<expMs>.<hmac-sha256-base64url>`），供发给本人的飞书卡片链接免登；轮换主令牌即刻失效。 */
export function signLoginTicket(token: string, ttlMs = LOGIN_TICKET_TTL_MS, now = Date.now()): string {
  const exp = String(Math.floor(now + ttlMs));
  const sig = createHmac("sha256", token).update(`login:${exp}`).digest("base64url");
  return `${exp}.${sig}`;
}

export function verifyLoginTicket(token: string, ticket: string, now = Date.now()): boolean {
  if (!token || !ticket) return false;
  const parts = ticket.split(".");
  if (parts.length !== 2) return false;
  const [expStr, sig] = parts;
  if (!/^\d+$/.test(expStr) || !sig) return false;
  const exp = Number(expStr);
  if (!Number.isSafeInteger(exp) || exp < now) return false;
  const expected = createHmac("sha256", token).update(`login:${expStr}`).digest("base64url");
  return safeEqual(sig, expected);
}

/** 校验并规范化登录后跳转的站内相对路径，拦截开放重定向（`//evil`、`/\evil`、外链、控制字符等）。 */
export function safeNextPath(raw: string | null | undefined): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || raw.startsWith("/\\") || /[\x00-\x1f\x7f]/.test(raw)) return "/";
  try {
    const u = new URL(raw, "http://local.invalid");
    if (u.origin !== "http://local.invalid") return "/";
    return `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return "/";
  }
}

/** 构造控制台链接；提供 ticket 时经 `/login?ticket=...&next=...` 写入 Cookie 后再跳目标页。 */
export function consoleLinkUrl(base: string, targetPath = "/", ticket?: string): string {
  if (!base) return "";
  const clean = base.replace(/\/+$/, "");
  const next = safeNextPath(targetPath);
  if (!ticket) return `${clean}${next}`;
  const qs = new URLSearchParams({ ticket });
  if (next !== "/") qs.set("next", next);
  return `${clean}/login?${qs.toString()}`;
}
