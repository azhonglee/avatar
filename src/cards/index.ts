import type { App } from "../app.ts";
import type { BusEvents } from "../bus.ts";
import { card as cardEffect, notify } from "../effects.ts";
import type { FailureCardDescriptor } from "../ext.ts";
import { isDraftManagedEffect, type Effect, type NotifyKind, type WorkItem } from "../ledger.ts";
import type { CommandName } from "../platform-types.ts";
import { consoleBaseUrl, serverToken, signLoginTicket } from "../server/url.ts";
import { errMsg, log, truncate } from "../util.ts";
import { parseAction } from "./actions.ts";
import { failureCard, setupHandshakeCard, type Card, type FailureCardView, type RenderCtx } from "./templates.ts";

/**
 * 卡片服务（内核薄外壳）：
 *   - 维护开放平台卡片按钮回调（card.action.trigger，经 inbox）到命令层的统一分发、主人鉴权与幂等去重；
 *   - 提供按卡片 key 去抖/立即刷新与 outbox（card.upsert）发送原语；
 *   - 内置内核卡片（failure:<work id>、setup:<nonce>），各业务域通过 app.ext.cards.register() 自主注册自身卡片类型
 *     （如工作上下文的 ctx-item/ctx-morning/ctx-draft，任务交付的 dispatch/do），内核零业务域依赖。
 */

export interface CardOptions {
  /** 进行中变化的去抖时间 */
  debounceMs?: number;
}

const FAILED = ["dead", "errored"];

const BASE_CMD_TEXT: Partial<Record<CommandName, string>> = {
  "work.retry": "重试",
  "work.acknowledge": "忽略",
  "setup.send_test_card": "发送联通测试卡",
  "setup.verify_card": "验证卡片回调",
};

const BASE_EVENT_TEXT: Record<string, string> = {
  "card.action.trigger": "卡片按钮操作",
};

interface ActionResult {
  ok: boolean;
  message: string;
  target: string;
}

export type CardRenderer = (
  id: string,
  notice: string,
  cmd: string,
  args: Record<string, unknown>,
  res: { ok: boolean; message: string; target: string },
) => void;

export type CardKeyResolver = (cmd: string, args: Record<string, unknown>) => string | undefined;

export class CardService {
  app: App;
  debounceMs: number;
  /** 业务域注册的卡片：key 前缀 → 操作后的重新渲染 */
  renderers = new Map<string, CardRenderer>();
  /** 业务域注册的卡片：key 前缀 → 表单兜底时补上的操作对象参数 */
  targetResolvers = new Map<string, (id: string) => Record<string, unknown>>();
  /** 业务域注册的回调反推卡片 key 解析器 */
  keyResolvers: CardKeyResolver[] = [];
  /** 业务域注册的失败告警文案构造器（按 work.kind） */
  failureFormatters = new Map<string, (w: WorkItem) => FailureCardDescriptor | undefined>();
  /** 各模块动态注册的命令与事件中文展示名 */
  cmdLabels = new Map<string, string>(Object.entries(BASE_CMD_TEXT) as [string, string][]);
  eventLabels = new Map<string, string>(Object.entries(BASE_EVENT_TEXT));
  workWatchers: ((e: BusEvents["work.changed"]) => void)[] = [];
  private timers = new Map<string, { t: NodeJS.Timeout; fn: () => unknown }>();
  private offs: (() => void)[] = [];

  constructor(app: App, o: CardOptions = {}) {
    this.app = app;
    this.debounceMs = o.debounceMs ?? 800;
  }

  register(): void {
    const { app } = this;
    this.offs.push(app.bus.on("work.changed", (e) => this.onWork(e)));
    // effect 终结由 ledger.transitionWith 经 effect.settled 派发（不发 work.changed），需一并订阅才能为 pw.reply/file.send 等永久失败发告警卡并在重试成功后刷新
    this.offs.push(
      app.bus.on("effect.settled", (e) =>
        this.onMaybeFailure({ id: e.id, kind: "effect", ref: e.ref, state: e.state, terminal: true }),
      ),
    );
    if (app.cfg.events.card_actions) {
      app.events.addSubscription({ key: "card.action.trigger", as: "bot" });
    }
    app.ext.cards = {
      onAction: (ev) => this.onAction(ev),
      setupHandshakeCard: (nonce, verifiedAt) => setupHandshakeCard({ nonce, verifiedAt }, this.ctx()),
      ctx: (notice) => this.ctx(notice),
      emit: (key, json, kind, dedupeKey) => this.emit(key, json, kind, dedupeKey),
      schedule: (key, fn) => this.schedule(key, fn),
      now: (key, fn) => this.now(key, fn),
      cancel: (key) => this.cancel(key),
      register: (type, render, target) => {
        this.renderers.set(type, render);
        if (target) this.targetResolvers.set(type, target);
      },
      registerKeyResolver: (fn) => {
        this.keyResolvers.push(fn);
      },
      registerCommandLabels: (labels) => {
        for (const [k, v] of Object.entries(labels)) this.cmdLabels.set(k, v);
      },
      registerEventLabels: (labels) => {
        for (const [k, v] of Object.entries(labels)) this.eventLabels.set(k, v);
      },
      registerFailureFormatter: (kind, fn) => {
        this.failureFormatters.set(kind, fn);
      },
      registerWorkWatcher: (fn) => {
        this.workWatchers.push(fn);
      },
    };
    app.bus.emit("cards.registered", {});
  }

  stop(): void {
    for (const { t } of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.offs.splice(0).forEach((off) => off());
  }

  /** 立即执行所有待发的刷新（测试、退出前用）。 */
  async flush(): Promise<void> {
    const pending = [...this.timers.entries()];
    this.timers.clear();
    for (const [key, { t, fn }] of pending) {
      clearTimeout(t);
      await this.run(key, fn);
    }
  }

  ctx(notice?: string): RenderCtx {
    const { cfg } = this.app;
    return {
      harnesses: Object.keys(cfg.harnesses),
      consoleBase: cfg.server.enabled ? consoleBaseUrl(cfg.server.host, cfg.server.port) : "",
      consoleTicket: cfg.server.enabled ? signLoginTicket(serverToken(this.app)) : undefined,
      timezone: cfg.owner.timezone,
      notice,
    };
  }

  // ───────── 调度 ─────────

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

  /** 去抖：同一张卡片在窗口内的多次变化只渲染最后一次。 */
  schedule(key: string, fn: () => unknown): void {
    this.cancel(key);
    const t = setTimeout(() => {
      this.timers.delete(key);
      void this.run(key, fn);
    }, this.debounceMs);
    t.unref();
    this.timers.set(key, { t, fn });
  }

  /** 立即渲染（终态、按钮操作之后）；失败时退回去抖重试一次。 */
  now(key: string, fn: () => void): void {
    this.cancel(key);
    try {
      fn();
    } catch (e) {
      log("warn", "刷新卡片失败，稍后重试", { card: key, err: errMsg(e) });
      this.schedule(key, fn);
    }
  }

  emit(key: string, json: Card, kind?: NotifyKind, dedupeKey?: string): void {
    this.app.ledger.emit(`card:${key}`, [cardEffect(key, json, kind)], dedupeKey);
    this.app.engine.kick();
  }

  // ───────── 账本变化 ─────────

  private onWork(e: BusEvents["work.changed"]): void {
    for (const w of this.workWatchers) w(e);
    if (e.kind === "event" || e.kind === "chat" || e.kind === "job" || e.kind === "delivery" || e.kind === "effect") this.onMaybeFailure(e);
  }

  /** 失败落定的事件 / 作业 / 交付 / 飞书写入 → 告警卡片；之后它的状态变化（重试、忽略）更新同一张卡片。 */
  private onMaybeFailure(e: BusEvents["work.changed"]): void {
    const marker = `cards.failure.${e.id}`;
    const key = `failure:${e.id}`;
    if (this.app.store.get(marker)) return this.schedule(key, () => this.renderFailure(e.id));
    if (!e.terminal || !FAILED.includes(e.state)) return;
    const w = this.app.ledger.get(e.id);
    if (!w || !failureWorthy(w)) return;
    this.app.store.set(marker, "1");
    this.now(key, () => this.renderFailure(e.id));
  }

  // ───────── 失败告警卡片（内核） ─────────

  failureView(w: WorkItem): FailureCardView {
    const { app } = this;
    const p = w.payload as Record<string, unknown>;
    let title = "工作失败";
    let detail = w.ref;
    let impact = "";
    const custom = this.failureFormatters.get(w.kind)?.(w);
    if (custom) {
      title = custom.title;
      detail = custom.detail;
      impact = custom.impact;
    } else {
      switch (w.kind) {
        case "event":
          title = "飞书事件处理失败";
          detail = this.eventLabels.get(w.ref) ?? app.events.label(w.ref) ?? w.ref;
          impact = "这条事件还没有被处理（例如私聊指令或回调没有完成）";
          break;
        case "chat":
          title = "对话处理失败";
          detail = this.eventLabels.get(w.ref) ?? app.events.label(w.ref) ?? w.ref;
          impact = "这条私聊或个人会话触发的 Agent 请求未能完成";
          break;
        case "job":
          title = `作业「${String(p.name ?? w.ref)}」没有完成`;
          detail = String(p.name ?? w.ref);
          impact = "作业可能已经执行了一部分；重试会从头再执行一次";
          break;
        case "effect": {
          const e = w.payload as unknown as Effect;
          title = "飞书写入失败";
          detail =
            e.op === "pw.reply"
              ? `经个人 Web 回复：${truncate(e.args.text.split("\n")[0], 60)}`
              : e.op === "file.send"
                ? `发送文件：${e.args.filename ?? e.args.rel_path}`
                : e.op;
          impact = e.op === "pw.reply" ? "个人 Web 会话回复尚未发出，请检查 send_replies 与网关 allow_reply 配置" : "飞书侧写入暂时未成功，可稍后重试";
          break;
        }
      }
    }
    return {
      id: w.id,
      kind: w.kind,
      state: w.state,
      terminal: w.terminal,
      acknowledged: w.outcome === "acknowledged",
      title,
      detail,
      impact,
      error: w.error,
      attempts: w.attempts,
      updated: w.updated,
      canRetry: app.commands.has("work.retry"),
      canAcknowledge: app.commands.has("work.acknowledge"),
    };
  }

  renderFailure(id: string, notice?: string): void {
    const w = this.app.ledger.get(id);
    if (!w) return;
    this.emit(`failure:${id}`, failureCard(this.failureView(w), this.ctx(notice)), "failure");
  }

  // ───────── 按钮回调 ─────────

  /**
   * 处理一次卡片操作：只认主人；同一事件只执行一次命令（inbox 重试时直接用上次的结果）；
   * 执行后原地刷新这张卡片，失败时额外私信一句原因。
   */
  async onAction(raw: Record<string, unknown>): Promise<void> {
    const { app } = this;
    const p = parseAction(raw, app.cfg.owner.open_id);
    if (!p.ok) {
      log("warn", "忽略卡片操作", { reason: p.reason, operator: p.actor });
      return;
    }
    const key = p.card ?? (p.messageId ? this.keyOfMessage(p.messageId) : undefined);
    // 升级后仍被点击的旧版已下线卡片（如候选任务卡 / 旧简报卡 / 失联旧版看板派单卡）：温和提示已过期，不报内部错误
    const isExpiredLegacyCard =
      p.cmd.startsWith("candidate.") ||
      key?.startsWith("candidate:") ||
      key?.startsWith("brief:") ||
      (key?.startsWith("dispatch:") &&
        !key.startsWith("dispatch:local:") &&
        !key.startsWith("dispatch:ctx:") &&
        !app.ledger.latest("dispatch", key.slice("dispatch:".length)));
    if (isExpiredLegacyCard) {
      await app.store.once(`card.action.${p.eventKey}`, async () => {
        app.ledger.emit("card:expired", [notify("ℹ️ 该旧版卡片已失效，请重新发起。")], `card-exp-${p.eventKey}`);
        return "expired";
      });
      app.engine.kick();
      return;
    }
    // 兜底识别出的表单提交：操作对象按卡片补上（不能被表单字段覆盖）
    const args = p.inferred ? { ...p.args, ...(key ? this.targetArgs(key) : {}) } : p.args;
    const label = this.cmdLabels.get(p.cmd) ?? app.commands.describe(p.cmd)?.title ?? p.cmd;
    const out = await app.store.once(`card.action.${p.eventKey}`, async () => {
      try {
        const r = await app.commands.exec(p.cmd, args, { source: "card", actor: p.actor });
        return JSON.stringify({ ok: r.ok, message: r.message, target: r.target ?? "" } satisfies ActionResult);
      } catch (e) {
        const msg = errMsg(e);
        app.ledger.emit("card:action-errors", [notify(`⚠️ 卡片操作「${label}」没有成功：${truncate(msg, 500)}`, "failure")], `card-err-${p.eventKey}`);
        return JSON.stringify({ ok: false, message: msg, target: "" } satisfies ActionResult);
      }
    });
    const res = JSON.parse(out) as ActionResult;
    this.afterAction(p.cmd, args, key ?? this.keyFor(p.cmd, args), res, label);
    app.engine.kick();
  }

  /** 操作之后原地刷新卡片，底部显示操作结果。 */
  private afterAction(cmd: string, args: Record<string, unknown>, key: string | undefined, res: ActionResult, label: string): void {
    if (!key) return;
    const notice = `${res.ok ? "✅" : "⚠️"} ${label}：${truncate(res.message, 200)}`;
    const i = key.indexOf(":");
    const type = key.slice(0, i);
    const id = key.slice(i + 1);
    this.cancel(key);
    if (type === "failure") {
      this.renderFailure(id, notice);
      return;
    }
    if (type === "setup") {
      const verifiedAt = res.ok ? Date.now() : undefined;
      this.emit(key, setupHandshakeCard({ nonce: id, verifiedAt }, this.ctx(res.ok ? undefined : notice)));
      return;
    }
    const r = this.renderers.get(type);
    if (r) r(id, notice, cmd, args, res);
  }

  /** 卡片 message_id → key（发送时记在 kv：card.msg.<key> = message_id）。 */
  private keyOfMessage(messageId: string): string | undefined {
    const r = this.app.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'card.msg.%' AND v = ?").get(messageId) as { k: string } | undefined;
    return r?.k.slice("card.msg.".length);
  }

  /** 卡片 key → 命令的操作对象参数。 */
  private targetArgs(key: string): Record<string, unknown> {
    const i = key.indexOf(":");
    const type = key.slice(0, i);
    const id = key.slice(i + 1);
    const ext = this.targetResolvers.get(type);
    if (ext) return ext(id);
    if (type === "failure") return { id };
    return {};
  }

  /** 回调值里没带卡片 key 时，按命令和参数推断该刷新哪张卡片。 */
  private keyFor(cmd: string, args: Record<string, unknown>): string | undefined {
    for (const resolve of this.keyResolvers) {
      const k = resolve(cmd, args);
      if (k) return k;
    }
    const id = typeof args.id === "string" ? args.id : "";
    if (cmd.startsWith("work.") && id && this.app.store.get(`cards.failure.${id}`)) return `failure:${id}`;
    if (cmd === "setup.verify_card" && typeof args.nonce === "string" && args.nonce) return `setup:${args.nonce}`;
    return undefined;
  }
}

/** 哪些失败值得发告警卡片：卡片和私信本身的投递失败不发（防循环告警）；草稿托管 effect 由草稿卡片独立承接也不重复发。 */
export function failureWorthy(w: WorkItem): boolean {
  if (w.kind === "effect") {
    if (w.reason === "unregistered") return false;
    if (isDraftManagedEffect(w)) return false;
    const op = (w.payload as unknown as Effect).op;
    return op !== "card.upsert" && op !== "notify";
  }
  return w.kind === "event" || w.kind === "chat" || w.kind === "job" || w.kind === "delivery";
}

/** 模块注册：cards.enabled 时启用卡片服务。 */
export function registerCards(app: App, o: CardOptions = {}): CardService | undefined {
  if (!app.cfg.cards.enabled) return undefined;
  const s = new CardService(app, o);
  s.register();
  return s;
}
