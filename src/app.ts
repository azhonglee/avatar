import fs from "node:fs";
import { Bus } from "./bus.ts";
import { Commands } from "./commands.ts";
import type { Config } from "./config.ts";
import { registerCoreCommands } from "./core-commands.ts";
import { effectHandler, EffectRegistry, notify, type EffectHooks } from "./effects.ts";
import { Engine, type Handler } from "./engine.ts";
import type { Extensions } from "./ext.ts";
import { extractOwnerOpenId, Lark } from "./lark.ts";
import { Ledger, type WorkItem } from "./ledger.ts";
import { CliRegistry, DaemonRegistry, DoctorRegistry, EventRegistry, RouteRegistry } from "./registries.ts";
import { Store } from "./store.ts";
import { DomainSync } from "./sync.ts";
import { log, truncate } from "./util.ts";
import { BotHandler, enqueueJob, jobHandler, resolveJobPrompt, type JobPayload } from "./workflows/agent.ts";
import { Dispatcher, type DispatchPayload } from "./workflows/dispatch.ts";

export const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version as string;

/**
 * 极简共享内核装配。命令行单次命令与常驻进程共用。
 * 注意：本文件绝对禁止导入 src/modules.ts 或任何业务域源码（src/context/*、src/delivery/*），
 * 以彻底消除 context → app → modules → delivery 的传递循环。
 * 完整应用请经 src/modules.ts 的 createApp(cfg) 构建。
 */
export interface App {
  cfg: Config;
  store: Store;
  ledger: Ledger;
  lark: Lark;
  dispatcher: Dispatcher;
  engine: Engine;
  bot: BotHandler;
  bus: Bus;
  commands: Commands;
  ext: Extensions;
  effectHooks: EffectHooks;
  sync: DomainSync;
  effects: EffectRegistry;
  events: EventRegistry;
  routes: RouteRegistry;
  doctor: DoctorRegistry;
  cli: CliRegistry;
  daemon: DaemonRegistry;
  /** 由 src/modules.ts 注入完整应用工厂，避免 setup/server 反向导入 modules.ts */
  createApp?: (c: Config) => App;
}

export function createKernelApp(cfg: Config): App {
  const store = new Store(cfg.dataDir);
  cfg.owner.open_id ||= store.get("owner.open_id") ?? "";
  const bus = new Bus();
  const ledger = new Ledger(store.db);
  ledger.bus = bus;
  const lark = new Lark(cfg);
  const dispatcher = new Dispatcher(cfg, ledger, store);
  const engine = new Engine(ledger, {
    leaseMs: cfg.engine.lease_sec * 1000,
    tickMs: cfg.engine.tick_ms,
    retryBaseMs: cfg.engine.retry_base_ms,
    retryMaxMs: cfg.engine.retry_max_ms,
    globalLimit: { dispatch: cfg.dispatch.max_parallel },
  });
  const sync = new DomainSync();
  const effects = new EffectRegistry();
  const events = new EventRegistry();
  const routes = new RouteRegistry();
  const doctor = new DoctorRegistry();
  const cli = new CliRegistry();
  const daemon = new DaemonRegistry();
  const bot = new BotHandler(cfg, lark, store, ledger, dispatcher, () => engine.kick());
  bot.sync = sync;
  const commands = new Commands(ledger, bus);
  commands.kick = () => engine.kick();
  // 账本每次变更（含 transition/enqueue 附带的 outbox 副作用）都立刻唤醒引擎，不必等下一个 tick_ms
  bus.on("work.changed", () => engine.kick());
  const ext: Extensions = {};
  const effectHooks: EffectHooks = {
    pwClearReaction: async (args) => {
      await bot.clearPersonalWebAck(
        { chatId: args.chat_id, messageId: args.message_id },
        ext.personalWeb?.clearReact,
      );
    },
  };

  // 内核默认启动前检查：必须已有主人 open_id
  daemon.addPreflight(() => {
    if (!cfg.owner.open_id) throw new Error("尚未初始化，请先运行 pa init");
  });

  // 开放平台卡片按钮回调由内核薄外壳统一转发给 CardService（两域均可注册自己的卡片类型）
  events.onEvent("card.action.trigger", async (ev, ctx) => {
    if (ext.cards) await ext.cards.onAction(ev, ctx);
    else log("warn", "收到卡片操作，但卡片模块未启用", {});
  });

  // Phase 2 过渡期：在 BotHandler 尚未迁入 src/delivery/bot.ts 前，先经 EventRegistry 声明式注册两类对话
  const enqueueBotChat = async (ev: Record<string, unknown>, ctx: { attempt: number }, item: WorkItem<Record<string, unknown>>) => {
    const chatPayload = ctx.attempt > 1 ? { ...ev, interrupted: true } : ev;
    const msgId = String(ev.message_id ?? "").trim() || item.id;
    if (ledger.enqueue({ id: `chat:bot:${msgId}`, kind: "chat", ref: "im.message.receive_v1", payload: chatPayload })) engine.kick();
  };
  if (cfg.events.bot_messages) {
    events.subscribe({ key: "im.message.receive_v1", as: "bot" }, enqueueBotChat);
  } else {
    events.onEvent("im.message.receive_v1", enqueueBotChat);
  }
  events.onEvent("personal_web.agent_trigger", async (ev, ctx, item) => {
    const chatPayload = ctx.attempt > 1 ? { ...ev, interrupted: true } : ev;
    const msgId = String(ev.message_id ?? "").trim() || item.id;
    if (ledger.enqueue({ id: `chat:pw:${msgId}`, kind: "chat", ref: "personal_web.agent_trigger", payload: chatPayload })) engine.kick();
  });
  events.registerChat("im.message.receive_v1", {
    run: async (item, ctx) => {
      await bot.onMessage(item.payload, ctx, item.id);
    },
    onExhausted: (item) => {
      void bot.clearBotAck(String(item.payload.message_id ?? ""));
    },
  });
  events.registerChat("personal_web.agent_trigger", {
    run: async (item, ctx) =>
      bot.onPersonalWebTrigger(item.payload, ctx, {
        workId: item.id,
        isChatDenied: (cid, name) => sync.isConvDenied([`pw_chat:${cid}`], name ?? "", true),
        loadRecentContext: ext.personalWeb?.recentContext,
        react: ext.personalWeb?.react,
        clearReact: ext.personalWeb?.clearReact,
      }),
    onExhausted: (item) => {
      void bot.clearPersonalWebAck(
        {
          chatId: String(item.payload.chat_id ?? ""),
          messageId: String(item.payload.message_id ?? ""),
          convName: String(item.payload.conv_name ?? ""),
        },
        ext.personalWeb?.clearReact,
      );
    },
  });

  const app: App = {
    cfg,
    store,
    ledger,
    lark,
    dispatcher,
    engine,
    bot,
    bus,
    commands,
    ext,
    effectHooks,
    sync,
    effects,
    events,
    routes,
    doctor,
    cli,
    daemon,
    createApp: undefined,
  };
  engine.register(effectHandler(cfg, ledger, lark, store, effectHooks, effects));
  engine.register(dispatcher.handler());
  engine.register(jobHandler(cfg, store, ledger, sync));
  engine.register(chatHandler(app));
  engine.register(eventHandler(app));
  registerCoreCommands(commands, { cfg, ledger, store, dispatcher, ext });
  return app;
}

/**
 * 对话处理器：将 `chat` 队列按 ref 分发给 EventRegistry 注册的对话处理器。
 * 自由对话是“至多一次”语义（refundOnStop=false）：崩溃重启后通过 `ctx.attempt > 1` 识别上次中断，绝不悄悄重跑。
 */
function chatHandler(app: Pick<App, "cfg" | "ledger" | "events">): Handler<Record<string, unknown>> {
  const { cfg, ledger, events } = app;
  return {
    kind: "chat",
    concurrency: 3,
    maxAttempts: cfg.engine.event_attempts,
    refundOnStop: false,
    async run(item, rawCtx) {
      const ev = item.payload;
      // 由旧版 event 队列中断后转发而来（升级前已执行过一部分）：按「已中断」处理，绝不重跑 Agent
      const ctx = ev.interrupted === true ? { ...rawCtx, attempt: Math.max(rawCtx.attempt, 2) } : rawCtx;
      const h = events.getChat(item.ref);
      if (!h) {
        log("warn", "未知对话任务类型，忽略", { key: item.ref });
        ledger.transition(item, { state: "done", terminal: true });
        return;
      }
      const fx = await h.run(item, ctx);
      ledger.transition(item, { state: "done", terminal: true }, fx ?? []);
    },
    onExhausted: (item, err) => {
      try {
        events.getChat(item.ref)?.onExhausted?.(item, err);
      } catch {
        // best-effort 清理
      }
      return {
        patch: { state: "dead" },
        effects: [notify(`⚠️ 对话处理失败（${item.ref}），已重试 ${cfg.engine.event_attempts} 次：${truncate(err, 500)}`, "failure")],
      };
    },
  };
}

/**
 * inbox 处理器：开放平台事件落库后按 EventRegistry 声明式分发。
 * 每个分支均幂等，失败抛错即可，引擎会退避重试；重试耗尽私信告警。
 */
function eventHandler(app: Pick<App, "cfg" | "ledger" | "events">): Handler<Record<string, unknown>> {
  const { cfg, ledger, events } = app;
  return {
    kind: "event",
    concurrency: 3,
    maxAttempts: cfg.engine.event_attempts,
    refundOnStop: true,
    async run(item, ctx) {
      const handled = await events.dispatch(item, ctx);
      if (!handled) log("warn", "未知事件类型，忽略", { key: item.ref });
      ledger.transition(item, { state: "done", terminal: true });
    },
    onExhausted: (item, err) => ({
      patch: { state: "dead" },
      effects: [notify(`⚠️ 飞书事件 ${item.ref} 处理失败，已重试 ${cfg.engine.event_attempts} 次：${truncate(err, 500)}`)],
    }),
  };
}

/** 初始化：确定主人 open_id，并依次执行各域注册的初始化钩子（返回可供 CLI 展示的补充摘要行）。可重复执行。 */
export async function initApp(app: App): Promise<string[]> {
  if (!app.cfg.owner.open_id) {
    const status = await app.lark.authStatus();
    const id = extractOwnerOpenId(status);
    if (!id.startsWith("ou_")) {
      throw new Error(`无法从 lark-cli auth status 得到你的 open_id，请在 config.yaml 的 owner.open_id 手动填写。输出：${JSON.stringify(status)}`);
    }
    app.cfg.owner.open_id = id;
  }
  app.store.set("owner.open_id", app.cfg.owner.open_id);
  return await app.daemon.runInits();
}

/** 立即执行一个配置的作业并等待结果（命令行用）。 */
export async function runConfiguredJob(app: App, name: string): Promise<string> {
  const job = app.cfg.jobs[name];
  if (!job) throw new Error(`未定义的作业：${name}`);
  const id = `${name}:manual-${Date.now()}`;
  enqueueJob(app.ledger, id, { name, task: resolveJobPrompt(app.cfg, job.prompt), harness: job.harness, notify: job.notify });
  await app.engine.drain(["job", "effect"]);
  const w = app.ledger.get<JobPayload>(`job:${id}`);
  return w?.payload.result ?? `作业状态：${w?.state ?? "未知"}${w?.error ? `（${w.error}）` : ""}`;
}

/** 命令行单次派单：把当前排队中的派单跑完并返回结果。 */
export async function runDispatchOnce(app: App): Promise<{ enqueued: number; items: (WorkItem<DispatchPayload> | undefined)[] }> {
  const before = new Set(app.ledger.active("dispatch").map((w) => w.id));
  await app.engine.drain(["dispatch", "effect"]);
  return { enqueued: before.size, items: [...before].map((id) => app.ledger.get<DispatchPayload>(id)) };
}
