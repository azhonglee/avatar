import {
  CardServiceBase,
  failureCard,
  setupHandshakeCard,
  type Card,
  type CardKeyResolver,
  type CardRenderer,
  type FailureCardView,
  type RenderCtx,
} from "../../../../packages/feishu/src/cards/index.ts";
import type { App } from "../app.ts";
import type { BusEvents } from "../bus.ts";
import { card as cardEffect, notify } from "../effects.ts";
import type { FailureCardDescriptor } from "../ext.ts";
import { isDraftManagedEffect, type Effect, type NotifyKind, type WorkItem } from "../ledger.ts";
import type { CommandName } from "../platform-types.ts";
import { consoleBaseUrl, consoleLinkUrl, serverToken, signLoginTicket } from "../server/url.ts";
import { truncate } from "../util.ts";

export type { CardKeyResolver, CardRenderer };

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

/**
 * Avatar 内核卡片服务薄外壳：委托纯飞书底座 `packages/feishu/src/cards/CardServiceBase` 处理
 * 去抖调度、`card.action.trigger` 回调鉴权/幂等与 `KvStore` 反查，并挂载 `failure:` / `setup:` 内核卡片。
 */
export class CardService {
  app: App;
  readonly base: CardServiceBase;
  failureFormatters = new Map<string, (w: WorkItem) => FailureCardDescriptor | undefined>();
  workWatchers: ((e: BusEvents["work.changed"]) => void)[] = [];
  private legacyCardCheckers: ((info: { cmd: string; key?: string }) => boolean)[] = [];
  private offs: (() => void)[] = [];

  constructor(app: App, o: CardOptions = {}) {
    this.app = app;
    this.base = new CardServiceBase(
      {
        kv: app.store,
        getOwnerOpenId: () => app.cfg.owner.open_id,
        getRenderCtx: (notice) => this.ctx(notice),
        emitCard: (key, json, kind, dedupeKey) => {
          app.ledger.emit(`card:${key}`, [cardEffect(key, json, kind)], dedupeKey);
        },
        emitNotify: (ref, markdown, kind, dedupeKey) => {
          app.ledger.emit(ref, [notify(markdown, kind)], dedupeKey);
        },
        execCommand: (cmd, args, meta) => app.commands.exec(cmd as CommandName, args, meta),
        describeCommandTitle: (cmd) => app.commands.describe(cmd)?.title,
        isExpiredLegacyCard: ({ cmd, key }) =>
          cmd.startsWith("candidate.") ||
          Boolean(key?.startsWith("candidate:")) ||
          Boolean(key?.startsWith("brief:")) ||
          this.legacyCardCheckers.some((fn) => fn({ cmd, key })),
        afterEmit: () => app.engine.kick(),
      },
      o,
    );
    this.base.registerCommandLabels(BASE_CMD_TEXT as Record<string, string>);
    this.base.registerEventLabels(BASE_EVENT_TEXT);
    this.base.register(
      "failure",
      (id, notice) => this.renderFailure(id, notice),
      (id) => ({ id }),
    );
    this.base.register("setup", (id, notice, _cmd, _args, res) => {
      const verifiedAt = res.ok ? Date.now() : undefined;
      this.emit(`setup:${id}`, setupHandshakeCard({ nonce: id, verifiedAt }, this.ctx(res.ok ? undefined : notice)));
    });
    this.base.registerKeyResolver((cmd, args) => {
      const id = typeof args.id === "string" ? args.id : "";
      if (cmd.startsWith("work.") && id && app.store.get(`cards.failure.${id}`)) return `failure:${id}`;
      if (cmd === "setup.verify_card" && typeof args.nonce === "string" && args.nonce) return `setup:${args.nonce}`;
      return undefined;
    });
  }

  get debounceMs(): number {
    return this.base.debounceMs;
  }
  get renderers(): Map<string, CardRenderer> {
    return this.base.renderers;
  }
  get targetResolvers(): Map<string, (id: string) => Record<string, unknown>> {
    return this.base.targetResolvers;
  }
  get keyResolvers(): CardKeyResolver[] {
    return this.base.keyResolvers;
  }
  get cmdLabels(): Map<string, string> {
    return this.base.cmdLabels;
  }
  get eventLabels(): Map<string, string> {
    return this.base.eventLabels;
  }

  register(): void {
    const { app } = this;
    this.offs.push(app.bus.on("work.changed", (e) => this.onWork(e)));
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
      register: (type, render, target) => this.base.register(type, render, target),
      registerKeyResolver: (fn) => this.base.registerKeyResolver(fn),
      registerCommandLabels: (labels) => this.base.registerCommandLabels(labels),
      registerEventLabels: (labels) => this.base.registerEventLabels(labels),
      registerFailureFormatter: (kind, fn) => {
        this.failureFormatters.set(kind, fn);
      },
      registerWorkWatcher: (fn) => {
        this.workWatchers.push(fn);
      },
      registerLegacyCardChecker: (fn) => {
        this.legacyCardCheckers.push(fn);
      },
    };
    app.bus.emit("cards.registered", {});
  }

  stop(): void {
    this.base.stop();
    this.offs.splice(0).forEach((off) => off());
  }

  async flush(): Promise<void> {
    await this.base.flush();
  }

  ctx(notice?: string): RenderCtx {
    const { cfg } = this.app;
    const consoleBase = cfg.server.enabled ? consoleBaseUrl(cfg.server.host, cfg.server.port) : "";
    const consoleTicket = cfg.server.enabled ? signLoginTicket(serverToken(this.app)) : undefined;
    return {
      harnesses: Object.keys(cfg.harnesses),
      consoleBase,
      consoleTicket,
      formatConsoleLink: (targetPath) => consoleLinkUrl(consoleBase, targetPath, consoleTicket),
      timezone: cfg.owner.timezone,
      notice,
    };
  }

  cancel(key: string): void {
    this.base.cancel(key);
  }
  schedule(key: string, fn: () => unknown): void {
    this.base.schedule(key, fn);
  }
  now(key: string, fn: () => void): void {
    this.base.now(key, fn);
  }
  emit(key: string, json: Card, kind?: NotifyKind, dedupeKey?: string): void {
    this.base.emit(key, json, kind, dedupeKey);
  }

  private onWork(e: BusEvents["work.changed"]): void {
    for (const w of this.workWatchers) w(e);
    if (e.kind === "event" || e.kind === "chat" || e.kind === "job" || e.kind === "delivery" || e.kind === "effect") {
      this.onMaybeFailure(e);
    }
  }

  private findWork(id: string): WorkItem | undefined {
    return this.app.ledger.get(id) ?? this.app.stores.get(id);
  }

  private onMaybeFailure(e: BusEvents["work.changed"]): void {
    const marker = `cards.failure.${e.id}`;
    const key = `failure:${e.id}`;
    if (this.app.store.get(marker)) return this.schedule(key, () => this.renderFailure(e.id));
    if (!e.terminal || !FAILED.includes(e.state)) return;
    const w = this.findWork(e.id);
    if (!w || !failureWorthy(w)) return;
    this.app.store.set(marker, "1");
    this.now(key, () => this.renderFailure(e.id));
  }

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
    const w = this.findWork(id);
    if (!w) return;
    this.emit(`failure:${id}`, failureCard(this.failureView(w), this.ctx(notice)), "failure");
  }

  async onAction(raw: Record<string, unknown>): Promise<void> {
    await this.base.onAction(raw);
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
