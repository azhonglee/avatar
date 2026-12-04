import type { Config } from "./config.ts";
import type { Handler } from "./engine.ts";
import { isDefiniteReplyFallbackError, resolveSafeDataRelPath, type Lark } from "./lark.ts";
import type { Effect, Ledger, NotifyKind, WorkItem } from "./ledger.ts";
import type { Store } from "./store.ts";
import { deepFind, errMsg } from "./util.ts";

/** 确定不可重试的副作用失败：立刻落 dead 终态，不进入 10 次退避重试循环 */
export class PermanentEffectError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "PermanentEffectError";
  }
}

/**
 * 发布器：投递 outbox 里的外部写操作。
 * 内核直接内置 notify 与 card.upsert；各业务域通过 EffectRegistry 注册自己的副作用 op（如 im.reply、meego.comment、doc.create、pw.reply）。
 */
export interface EffectHooks {
  /**
   * 通知类副作用（私信、卡片）投递前调用：返回时间戳表示延后到那时再发（免打扰），返回 false 表示按偏好不发。
   * 由通知偏好模块设置。
   */
  gate?: (kind: NotifyKind | undefined, e: Effect) => number | false | undefined;
  /**
   * 个人 Web 协议回复执行器（带发送前核验与独立回读确认）。
   */
  pwReply?: (args: { chat_id: string; message_id: string; root_id?: string; text: string; cid: string }) => Promise<void>;
  /**
   * 个人 Web 回复投递完成或永久失败后，异步撤回触发消息上的 Typing（敲键盘）确认表情（best-effort，不阻塞投递）。
   */
  pwClearReaction?: (args: { chat_id: string; message_id: string }) => Promise<void>;
  /**
   * 自定义文档写入器（当 kb.provider === "llm_wiki" 时由工作上下文注册）。
   */
  createDoc?: (args: { title: string; markdown: string; category?: string }) => Promise<string>;
}

export interface EffectExecContext {
  cfg: Config;
  ledger: Ledger;
  lark: Lark;
  store: Store;
  hooks: EffectHooks;
}

export type EffectOpHandler<E extends Effect = Effect> = (
  item: WorkItem<E>,
  ctx: EffectExecContext,
) => Promise<void>;

export type EffectExhaustedHandler<E extends Effect = Effect> = (
  item: WorkItem<E>,
  err: string,
  ctx: EffectExecContext,
) => void;

export class EffectRegistry {
  private ops = new Map<string, EffectOpHandler>();
  private exhausted = new Map<string, EffectExhaustedHandler>();

  register<O extends Effect["op"]>(
    op: O,
    handler: EffectOpHandler<Extract<Effect, { op: O }>>,
    onExhausted?: EffectExhaustedHandler<Extract<Effect, { op: O }>>,
  ): void {
    this.ops.set(op, handler as EffectOpHandler);
    if (onExhausted) this.exhausted.set(op, onExhausted as EffectExhaustedHandler);
  }

  get(op: string): EffectOpHandler | undefined {
    return this.ops.get(op);
  }

  getOnExhausted(op: string): EffectExhaustedHandler | undefined {
    return this.exhausted.get(op);
  }
}

export function effectHandler(
  cfg: Config,
  ledger: Ledger,
  lark: Lark,
  store: Store,
  hooks: EffectHooks = {},
  registry: EffectRegistry = new EffectRegistry(),
): Handler<Effect> {
  const execCtx: EffectExecContext = { cfg, ledger, lark, store, hooks };
  return {
    kind: "effect",
    concurrency: 1,
    maxAttempts: cfg.engine.effect_attempts,
    async run(item) {
      const e = item.payload;
      if (e.op === "notify" || e.op === "card.upsert" || e.op === "file.send") {
        const g = hooks.gate?.(e.args.kind, e);
        if (g === false) return void ledger.transition(item, { state: "skipped", terminal: true });
        if (typeof g === "number" && g > Date.now()) {
          // 延后投递：退回本次尝试，不计入重试次数
          return void ledger.release(item.id, { nextAt: g, refund: true });
        }
      }
      if (e.op === "notify") {
        await lark.notifyOwner(e.args.markdown, item.id);
        ledger.transition(item, { state: "done", terminal: true });
        return;
      }
      if (e.op === "card.upsert") {
        await upsertCard(lark, store, cfg.owner.open_id, e.args.key, e.args.card, {
          replyTo: e.args.reply_to,
          replyInThread: e.args.reply_in_thread,
        });
        ledger.transition(item, { state: "done", terminal: true });
        return;
      }
      if (e.op === "file.send") {
        try {
          resolveSafeDataRelPath(cfg.dataDir, e.args.rel_path);
        } catch (err) {
          ledger.transition(item, { state: "dead", terminal: true, error: errMsg(err) });
          return;
        }
        await lark.sendOwnerFile(e.args.rel_path, item.id);
        ledger.transition(item, { state: "done", terminal: true });
        return;
      }
      const custom = registry.get(e.op);
      if (!custom) {
        // 升级残留或对侧域未启用导致的未注册 effect：立落 dead（reason=unregistered），避免 10 次无意义重试并刷失败告警
        ledger.transition(item, { state: "dead", terminal: true, reason: "unregistered", error: `未注册的 effect：${e.op}` });
        return;
      }
      try {
        await custom(item, execCtx);
      } catch (err) {
        if (err instanceof PermanentEffectError) {
          ledger.transition(item, { state: "dead", terminal: true, error: errMsg(err) });
          return;
        }
        throw err;
      }
      ledger.transition(item, { state: "done", terminal: true });
    },
    onExhausted: (item, err) => {
      try {
        registry.getOnExhausted(item.payload.op)?.(item, err, execCtx);
      } catch {
        // best-effort 清理回调，绝不影响 dead 落定
      }
      return { patch: { state: "dead" } };
    },
  };
}

export const notify = (markdown: string, kind?: NotifyKind): Effect => ({ op: "notify", args: { markdown, kind } });
export const card = (
  key: string,
  c: Record<string, unknown>,
  kind?: NotifyKind,
  opts?: { reply_to?: string; reply_in_thread?: boolean },
): Effect => ({
  op: "card.upsert",
  args: {
    key,
    card: c,
    kind,
    ...(opts?.reply_to ? { reply_to: opts.reply_to } : {}),
    ...(opts?.reply_in_thread ? { reply_in_thread: true } : {}),
  },
});
export const sendFile = (rel_path: string, filename?: string, kind?: NotifyKind): Effect => ({ op: "file.send", args: { rel_path, filename, kind } });

/**
 * 同一个 key 只有一张卡片：没发过就以机器人身份私信主人（或回复指定消息/话题，幂等键 = key），记下 message_id；发过就原地更新。
 * 原地更新失败（如消息已被撤回/过期）时重新发一张。
 */
export async function upsertCard(
  lark: Lark,
  store: Store,
  owner: string,
  key: string,
  c: Record<string, unknown>,
  opts: { replyTo?: string; replyInThread?: boolean } = {},
): Promise<string> {
  const k = `card.msg.${key}`;
  const content = JSON.stringify(c);
  const existing = store.get(k);
  if (existing) {
    try {
      await lark.run(["im", "messages", "patch", "--params", JSON.stringify({ message_id: existing }), "--data", JSON.stringify({ content })], { as: "bot" });
      return existing;
    } catch {
      // 更新失败：重新发一张
    }
  }
  const idem = `card-${key}`.slice(0, 50) + (existing ? `-${Date.now() % 100000}` : "");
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
  const id = String(deepFind(sent, "message_id") ?? "");
  if (!id) throw new Error(`发送卡片失败：${JSON.stringify(sent).slice(0, 200)}`);
  store.set(k, id);
  return id;
}
