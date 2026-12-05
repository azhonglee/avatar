import type { KvStore } from "../kv.ts";
import { kvOnce } from "../kv.ts";
import { isDefiniteReplyFallbackError, type Lark } from "../official/lark.ts";
import { deepFind, errMsg, log, truncate } from "../official/util.ts";
import { parseAction } from "./actions.ts";
import type { Card, RenderCtx } from "./primitives.ts";

export type CardNotifyKind = "progress" | "result" | "failure" | "brief" | "nudge";

export interface CardActionResult {
  ok: boolean;
  message: string;
  target: string;
}

export type CardRenderer = (
  id: string,
  notice: string,
  cmd: string,
  args: Record<string, unknown>,
  res: CardActionResult,
) => void;

export type CardKeyResolver = (cmd: string, args: Record<string, unknown>) => string | undefined;

export interface CardServiceOptions {
  /** 进行中变化的去抖时间（毫秒，默认 800） */
  debounceMs?: number;
}

export interface CardServiceHost {
  kv: KvStore;
  getOwnerOpenId: () => string;
  getRenderCtx: (notice?: string) => RenderCtx;
  emitCard: (key: string, json: Card, kind?: CardNotifyKind, dedupeKey?: string) => void;
  emitNotify: (ref: string, markdown: string, kind?: CardNotifyKind, dedupeKey?: string) => void;
  execCommand: (cmd: string, args: Record<string, unknown>, meta: { source: "card"; actor: string }) => Promise<{ ok: boolean; message: string; target?: string }>;
  describeCommandTitle?: (cmd: string) => string | undefined;
  /** 可选：判断回调是否指向已下线/失效的旧版卡片（命中时提示已失效而非报错） */
  isExpiredLegacyCard?: (ev: { cmd: string; key?: string }) => boolean;
  /** 可选：操作结束后通知宿主调度器（如 engine.kick） */
  afterEmit?: () => void;
}

/**
 * 纯 Feishu Schema 2.0 卡片调度与回调分发底座（零 Ledger / 零 Agent 依赖）：
 *   - 按卡片 key 去抖/立即刷新；
 *   - 解析 `card.action.trigger`、主人鉴权、经 `KvStore` 幂等去重（`card.action.<eventKey>`）；
 *   - 通过 `KvStore.findKeyByValue("card.msg.", messageId)` 反查卡片 key；
 *   - 按卡片 key 前缀分发给注册的渲染器原地刷新，失败时通过 `emitNotify` 告知原因。
 */
export class CardServiceBase {
  readonly host: CardServiceHost;
  readonly debounceMs: number;
  readonly renderers = new Map<string, CardRenderer>();
  readonly targetResolvers = new Map<string, (id: string) => Record<string, unknown>>();
  readonly keyResolvers: CardKeyResolver[] = [];
  readonly cmdLabels = new Map<string, string>();
  readonly eventLabels = new Map<string, string>();
  private readonly timers = new Map<string, { t: NodeJS.Timeout; fn: () => unknown }>();

  constructor(host: CardServiceHost, opts: CardServiceOptions = {}) {
    this.host = host;
    this.debounceMs = opts.debounceMs ?? 800;
  }

  register(type: string, render: CardRenderer, target?: (id: string) => Record<string, unknown>): void {
    this.renderers.set(type, render);
    if (target) this.targetResolvers.set(type, target);
  }

  registerKeyResolver(fn: CardKeyResolver): void {
    this.keyResolvers.push(fn);
  }

  registerCommandLabels(labels: Record<string, string>): void {
    for (const [k, v] of Object.entries(labels)) this.cmdLabels.set(k, v);
  }

  registerEventLabels(labels: Record<string, string>): void {
    for (const [k, v] of Object.entries(labels)) this.eventLabels.set(k, v);
  }

  ctx(notice?: string): RenderCtx {
    return this.host.getRenderCtx(notice);
  }

  stop(): void {
    for (const { t } of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  async flush(): Promise<void> {
    const pending = [...this.timers.entries()];
    this.timers.clear();
    for (const [key, { t, fn }] of pending) {
      clearTimeout(t);
      await this.run(key, fn);
    }
  }

  private async run(key: string, fn: () => unknown): Promise<void> {
    try {
      await fn();
    } catch (e) {
      log("warn", "刷新卡片失败", { card: key, err: errMsg(e) });
    }
  }

  cancel(key: string): void {
    const p = this.timers.get(key);
    if (p) clearTimeout(p.t);
    this.timers.delete(key);
  }

  schedule(key: string, fn: () => unknown): void {
    this.cancel(key);
    const t = setTimeout(() => {
      this.timers.delete(key);
      void this.run(key, fn);
    }, this.debounceMs);
    t.unref?.();
    this.timers.set(key, { t, fn });
  }

  now(key: string, fn: () => void): void {
    this.cancel(key);
    try {
      fn();
    } catch (e) {
      log("warn", "刷新卡片失败，稍后重试", { card: key, err: errMsg(e) });
      this.schedule(key, fn);
    }
  }

  emit(key: string, json: Card, kind?: CardNotifyKind, dedupeKey?: string): void {
    this.host.emitCard(key, json, kind, dedupeKey);
    this.host.afterEmit?.();
  }

  /** 按 `message_id` 从 `KvStore` 反查 `card.msg.<key>`。 */
  keyOfMessage(messageId: string): string | undefined {
    const found = this.host.kv.findKeyByValue("card.msg.", messageId);
    return found ? found.slice("card.msg.".length) : undefined;
  }

  targetArgs(key: string): Record<string, unknown> {
    const i = key.indexOf(":");
    if (i < 0) return {};
    const type = key.slice(0, i);
    const id = key.slice(i + 1);
    return this.targetResolvers.get(type)?.(id) ?? {};
  }

  keyFor(cmd: string, args: Record<string, unknown>): string | undefined {
    for (const resolve of this.keyResolvers) {
      const k = resolve(cmd, args);
      if (k) return k;
    }
    return undefined;
  }

  /** 处理 `card.action.trigger` 回调事件：主人鉴权 → 幂等执行 → 原地刷新。 */
  async onAction(raw: Record<string, unknown>): Promise<void> {
    const p = parseAction(raw, this.host.getOwnerOpenId());
    if (!p.ok) {
      log("warn", "忽略卡片操作", { reason: p.reason, operator: p.actor });
      return;
    }
    const key = p.card ?? (p.messageId ? this.keyOfMessage(p.messageId) : undefined);
    if (this.host.isExpiredLegacyCard?.({ cmd: p.cmd, key })) {
      await kvOnce(this.host.kv, `card.action.${p.eventKey}`, async () => {
        this.host.emitNotify("card:expired", "ℹ️ 该旧版卡片已失效，请重新发起。", undefined, `card-exp-${p.eventKey}`);
        return "expired";
      });
      this.host.afterEmit?.();
      return;
    }
    const args = p.inferred ? { ...p.args, ...(key ? this.targetArgs(key) : {}) } : p.args;
    const label = this.cmdLabels.get(p.cmd) ?? this.host.describeCommandTitle?.(p.cmd) ?? p.cmd;
    const out = await kvOnce(this.host.kv, `card.action.${p.eventKey}`, async () => {
      try {
        const r = await this.host.execCommand(p.cmd, args, { source: "card", actor: p.actor });
        return JSON.stringify({ ok: r.ok, message: r.message, target: r.target ?? "" } satisfies CardActionResult);
      } catch (e) {
        const msg = errMsg(e);
        this.host.emitNotify(
          "card:action-errors",
          `⚠️ 卡片操作「${label}」没有成功：${truncate(msg, 500)}`,
          "failure",
          `card-err-${p.eventKey}`,
        );
        return JSON.stringify({ ok: false, message: msg, target: "" } satisfies CardActionResult);
      }
    });
    const res = JSON.parse(out) as CardActionResult;
    const resolvedKey = key ?? this.keyFor(p.cmd, args);
    if (resolvedKey) {
      const notice = `${res.ok ? "✅" : "⚠️"} ${label}：${truncate(res.message, 200)}`;
      const i = resolvedKey.indexOf(":");
      const type = i >= 0 ? resolvedKey.slice(0, i) : resolvedKey;
      const id = i >= 0 ? resolvedKey.slice(i + 1) : "";
      this.cancel(resolvedKey);
      this.renderers.get(type)?.(id, notice, p.cmd, args, res);
    }
    this.host.afterEmit?.();
  }
}

/**
 * 同一个 key 只有一张卡片：没发过就以机器人身份私信主人（或回复指定消息/话题，幂等键 = key），
 * 将 `message_id` 记入 `KvStore['card.msg.<key>']`；发过就原地 `im messages patch` 更新。
 * 原地更新失败（如消息已撤回/过期）时重新发一张。
 */
export async function upsertCardViaLark(
  lark: Lark,
  kv: Pick<KvStore, "get" | "set">,
  owner: string,
  key: string,
  c: Record<string, unknown>,
  opts: { replyTo?: string; replyInThread?: boolean } = {},
): Promise<string> {
  const k = `card.msg.${key}`;
  const content = JSON.stringify(c);
  const existing = kv.get(k);
  if (existing) {
    try {
      await lark.run(
        ["im", "messages", "patch", "--params", JSON.stringify({ message_id: existing }), "--data", JSON.stringify({ content })],
        { as: "bot" },
      );
      return existing;
    } catch {
      // 更新失败：重新发一张
    }
  }
  const suffix = existing ? `-${Date.now() % 100000}` : "";
  const idem = `card-${key}`.slice(0, 50 - suffix.length) + suffix;
  const replyTo = opts.replyTo?.trim();
  let sent: unknown;
  if (replyTo) {
    const replyArgs = [
      "im",
      "+messages-reply",
      "--message-id",
      replyTo,
      ...(opts.replyInThread ? ["--reply-in-thread"] : []),
      "--msg-type",
      "interactive",
      "--content",
      "-",
      "--idempotency-key",
      idem.slice(0, 50),
    ];
    try {
      sent = await lark.run(replyArgs, { as: "bot", input: content });
    } catch (err) {
      if (!isDefiniteReplyFallbackError(err)) throw err;
      sent = await lark.run(
        ["im", "+messages-send", "--user-id", owner, "--msg-type", "interactive", "--content", "-", "--idempotency-key", idem.slice(0, 50)],
        { as: "bot", input: content },
      );
    }
  } else {
    sent = await lark.run(
      ["im", "+messages-send", "--user-id", owner, "--msg-type", "interactive", "--content", "-", "--idempotency-key", idem.slice(0, 50)],
      { as: "bot", input: content },
    );
  }
  const id = String(deepFind(sent, "message_id") ?? "").trim();
  if (!id) throw new Error(`发送卡片失败：${(JSON.stringify(sent) ?? String(sent)).slice(0, 200)}`);
  kv.set(k, id);
  return id;
}
