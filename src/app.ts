import fs from "node:fs";
import path from "node:path";
import { Cron } from "croner";
import { Board, KnowledgeBase } from "./board.ts";
import { Bus } from "./bus.ts";
import { Commands } from "./commands.ts";
import { registerCoreCommands } from "./core-commands.ts";
import type { EffectHooks } from "./effects.ts";
import type { Extensions } from "./ext.ts";
import { registerModules } from "./modules.ts";
import { ROOT, type Config } from "./config.ts";
import { card, effectHandler, notify } from "./effects.ts";
import { Engine, type Handler } from "./engine.ts";
import { EventSupervisor, type Subscription } from "./events.ts";
import { loadPrompt } from "./harness.ts";
import { extractOwnerOpenId, Lark } from "./lark.ts";
import { Ledger, type WorkItem } from "./ledger.ts";
import { startServer, type ConsoleServer } from "./server/index.ts";
import { notifyPaDaemonReady, watchPaParentDeath } from "./daemon.ts";
import { Store } from "./store.ts";
import { errMsg, log, render, truncate } from "./util.ts";
import { BotHandler, enqueueJob, jobHandler, resolveJobPrompt, type JobPayload } from "./workflows/agent.ts";
import { buildBrief } from "./workflows/brief.ts";
import { Capture } from "./workflows/capture.ts";
import { Dispatcher, type DispatchPayload } from "./workflows/dispatch.ts";

export const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version as string;

/**
 * 组装所有组件。命令行单次命令和常驻进程共用。
 *
 *   输入（事件 / 轮询 / 看板拖动 / cron） → 账本（work 表） → 引擎领取执行 → outbox → 飞书
 *
 * 详见 docs/可靠性设计.md。
 */
export function createApp(cfg: Config) {
  const store = new Store(cfg.dataDir);
  cfg.owner.open_id ||= store.get("owner.open_id") ?? "";
  const bus = new Bus();
  const ledger = new Ledger(store.db);
  ledger.bus = bus;
  const lark = new Lark(cfg);
  const board = new Board(cfg, lark, store);
  const kb = new KnowledgeBase(cfg, lark, store);
  const capture = new Capture(cfg, lark, store, board);
  const dispatcher = new Dispatcher(cfg, ledger, store, board);
  const engine = new Engine(ledger, {
    leaseMs: cfg.engine.lease_sec * 1000,
    tickMs: cfg.engine.tick_ms,
    retryBaseMs: cfg.engine.retry_base_ms,
    retryMaxMs: cfg.engine.retry_max_ms,
    globalLimit: { dispatch: cfg.dispatch.max_parallel },
  });
  const bot = new BotHandler(cfg, lark, store, ledger, board, capture, dispatcher, () => engine.kick());
  const hooks = { onTaskUpdate: () => undefined as void, onSignals: () => undefined as void };
  capture.onCandidate = (e) => bus.emit("candidate.created", e);
  const commands = new Commands(ledger, bus);
  commands.kick = () => engine.kick();
  // 账本每次变更（含 transition/enqueue 附带的 outbox 副作用）都立刻唤醒引擎，不必等下一个 tick_ms
  bus.on("work.changed", () => engine.kick());
  const ext: Extensions = {};
  bot.ext = ext;
  bot.kb = kb;
  const effectHooks: EffectHooks = {
    pwClearReaction: async (args) => {
      await bot.clearPersonalWebAck(
        { chatId: args.chat_id, messageId: args.message_id },
        ext.context?.personalWebClearReact,
      );
    },
  };
  if (kb.isLlmWiki()) {
    effectHooks.createDoc = (a) => kb.createDoc(a.category ?? "weekly", a.title, a.markdown);
  }
  const app = { cfg, store, ledger, lark, board, kb, capture, dispatcher, engine, bot, hooks, bus, commands, ext, effectHooks };
  engine.register(effectHandler(cfg, ledger, board, lark, store, effectHooks));
  engine.register(dispatcher.handler());
  engine.register(jobHandler(cfg, store, ledger, ext));
  engine.register(chatHandler(app));
  engine.register(eventHandler(app));
  registerCoreCommands(commands, { cfg, ledger, store, board, kb, dispatcher, ext });
  registerModules(app);
  return app;
}
export type App = ReturnType<typeof createApp>;

/**
 * 对话处理器：承载机器人私聊与个人 Web `@自己` 触发的 Agent 对话（独立于 `event` 队列，避免长对话阻塞卡片操作）。
 * 自由对话是“至多一次”语义（refundOnStop=false）：崩溃重启后通过 `ctx.attempt > 1` 识别上次中断，绝不悄悄重跑。
 */
function chatHandler(app: Pick<App, "cfg" | "ledger" | "bot" | "ext">): Handler<Record<string, unknown>> {
  const { cfg, ledger, bot } = app;
  return {
    kind: "chat",
    concurrency: 3,
    maxAttempts: cfg.engine.event_attempts,
    refundOnStop: false,
    async run(item, rawCtx) {
      const ev = item.payload;
      // 由旧版 event 队列中断后转发而来（升级前已执行过一部分）：按「已中断」处理，绝不重跑 Agent
      const ctx = ev.interrupted === true ? { ...rawCtx, attempt: Math.max(rawCtx.attempt, 2) } : rawCtx;
      switch (item.ref) {
        case "im.message.receive_v1":
          await bot.onMessage(ev, ctx, item.id);
          ledger.transition(item, { state: "done", terminal: true });
          return;
        case "personal_web.agent_trigger": {
          const effects = await bot.onPersonalWebTrigger(ev, ctx, {
            workId: item.id,
            isChatDenied: app.ext.context?.isPersonalWebChatDenied,
            loadRecentContext: app.ext.context?.personalWebRecentContext,
            react: app.ext.context?.personalWebReact,
            clearReact: app.ext.context?.personalWebClearReact,
          });
          ledger.transition(item, { state: "done", terminal: true }, effects);
          return;
        }
        default:
          log("warn", "未知对话任务类型，忽略", { key: item.ref });
          ledger.transition(item, { state: "done", terminal: true });
      }
    },
    onExhausted: (item, err) => {
      if (item.ref === "im.message.receive_v1") {
        void bot.clearBotAck(String(item.payload.message_id ?? ""));
      } else if (item.ref === "personal_web.agent_trigger") {
        void bot.clearPersonalWebAck(
          {
            chatId: String(item.payload.chat_id ?? ""),
            messageId: String(item.payload.message_id ?? ""),
            convName: String(item.payload.conv_name ?? ""),
          },
          app.ext.context?.personalWebClearReact,
        );
      }
      return {
        patch: { state: "dead" },
        effects: [notify(`⚠️ 对话处理失败（${item.ref}），已重试 ${cfg.engine.event_attempts} 次：${truncate(err, 500)}`, "failure")],
      };
    },
  };
}

/**
 * inbox 处理器：飞书事件落库后由这里快速分发。每个分支都是幂等的，失败抛错即可，引擎会退避重试；
 * 重试耗尽私信告诉你。耗时的对话/Agent 执行交由 `chat` 队列处理，避免阻塞卡片按钮等轻量事件。
 */
function eventHandler(app: Pick<App, "cfg" | "ledger" | "capture" | "engine" | "hooks" | "ext">): Handler<Record<string, unknown>> {
  const { cfg, ledger, capture, engine, hooks } = app;
  return {
    kind: "event",
    concurrency: 3,
    maxAttempts: cfg.engine.event_attempts,
    refundOnStop: true,
    async run(item, ctx) {
      const ev = item.payload;
      // 升级前旧版直接在 event 队列里跑对话：被中断的旧项（attempt > 1）转发时带上 interrupted，chat 侧据此不重跑（至多一次）
      const chatPayload = ctx.attempt > 1 ? { ...ev, interrupted: true } : ev;
      switch (item.ref) {
        case "im.message.receive_v1": {
          const msgId = String(ev.message_id ?? "").trim() || item.id;
          if (ledger.enqueue({ id: `chat:bot:${msgId}`, kind: "chat", ref: "im.message.receive_v1", payload: chatPayload })) engine.kick();
          break;
        }
        case "personal_web.agent_trigger": {
          const msgId = String(ev.message_id ?? "").trim() || item.id;
          if (ledger.enqueue({ id: `chat:pw:${msgId}`, kind: "chat", ref: "personal_web.agent_trigger", payload: chatPayload })) engine.kick();
          break;
        }
        case "task.task.update_user_access_v2":
          hooks.onTaskUpdate();
          break;
        case "drive.notice.comment_add_v1":
          if (await capture.onComment(ev)) hooks.onSignals();
          break;
        case "minutes.minute.generated_v1": {
          if (await capture.onMinutes(ev)) hooks.onSignals();
          const token = String(ev.minute_token ?? "");
          if (cfg.kb.enabled && cfg.kb.minutes_notes && token) {
            const promptFile = cfg.kb.provider === "llm_wiki" ? "kb-minutes-llm-wiki.md" : "kb-minutes.md";
            const task = render(loadPrompt(promptFile), {
              minute_token: token,
              title: String(ev.title ?? ""),
              pa_bin: path.join(ROOT, "bin", "pa"),
            });
            if (enqueueJob(ledger, `kb-minutes:${token}`, { name: "kb-minutes", task, notify: false })) engine.kick();
          }
          break;
        }
        case "card.action.trigger":
          if (app.ext.cards) await app.ext.cards.onAction(ev, ctx);
          else log("warn", "收到卡片操作，但卡片模块未启用", {});
          break;
        default:
          log("warn", "未知事件类型，忽略", { key: item.ref });
      }
      ledger.transition(item, { state: "done", terminal: true });
    },
    onExhausted: (item, err) => ({
      patch: { state: "dead" },
      effects: [notify(`⚠️ 飞书事件 ${item.ref} 处理失败，已重试 ${cfg.engine.event_attempts} 次：${truncate(err, 500)}`)],
    }),
  };
}

/** 初始化：确定主人 open_id，建看板清单与分组、知识空间与节点。可重复执行。 */
export async function initApp(app: App): Promise<void> {
  if (!app.cfg.owner.open_id) {
    const status = await app.lark.authStatus();
    const id = extractOwnerOpenId(status);
    if (!id.startsWith("ou_")) {
      throw new Error(`无法从 lark-cli auth status 得到你的 open_id，请在 config.yaml 的 owner.open_id 手动填写。输出：${JSON.stringify(status)}`);
    }
    app.cfg.owner.open_id = id;
  }
  app.store.set("owner.open_id", app.cfg.owner.open_id);
  await app.board.init();
  await app.kb.init();
}

/** 生成概览并经 outbox 私信（同一天同一种只发一次）。启用卡片时以卡片发送。 */
export async function sendBrief(app: App, mode: "morning" | "evening"): Promise<void> {
  const text = await buildBrief(app.cfg, app.lark, app.store, app.ledger, app.board, mode);
  const date = new Date().toISOString().slice(0, 10);
  const c = app.cfg.cards.enabled ? app.ext.cards?.brief?.(mode, text) : undefined;
  if (c) app.ledger.emit(`card:brief:${date}-${mode}`, [card(`brief:${date}-${mode}`, c, "brief")], `brief-${mode}-${date}`);
  else app.ledger.emit("brief", [notify(text)], `brief-${mode}-${date}`);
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

/** 命令行单次派单：对账后把能做的派单做完，返回本次涉及的派单。 */
export async function runDispatchOnce(app: App): Promise<{ enqueued: number; items: (WorkItem<DispatchPayload> | undefined)[] }> {
  const r = await app.dispatcher.reconcile();
  const before = new Set(app.ledger.active("dispatch").map((w) => w.id));
  await app.engine.drain(["dispatch", "effect"]);
  return { enqueued: r.enqueued, items: [...before].map((id) => app.ledger.get<DispatchPayload>(id)) };
}

/** 常驻运行：事件长连接 + 定时任务 + 工作引擎。 */
export async function runDaemon(app: App, daemonOpts: { watchParentDeath?: boolean } = {}): Promise<void> {
  const { cfg, store, ledger, board, capture, dispatcher, engine, hooks } = app;
  if (!cfg.owner.open_id || !store.get("board.tasklist")) throw new Error("尚未初始化，请先运行 pa init");
  if (!board.isInitialized()) {
    await board.init(); // 升级后新增的看板分组（如“需人工介入”）
    log("info", "已补建新增的看板分组");
  }

  const guard = (name: string, fn: () => Promise<unknown>) => async () => {
    try {
      await fn();
    } catch (e) {
      log("error", `${name} 失败`, { err: errMsg(e) });
    }
  };
  const debounce = (ms: number, fn: () => Promise<unknown>) => {
    let t: NodeJS.Timeout | undefined;
    const call = () => {
      clearTimeout(t);
      t = setTimeout(fn, ms);
    };
    call.cancel = () => clearTimeout(t);
    return call;
  };
  // 看板对账：拖动卡片没有事件，所以定时 + 任务变更事件提示时都跑；正确性不依赖事件
  const reconcileSoon = debounce(
    3000,
    guard("看板对账", async () => {
      await dispatcher.reconcile();
      engine.kick();
    }),
  );
  const triageSoon = debounce(2000, guard("任务识别", () => capture.process()));
  hooks.onTaskUpdate = reconcileSoon;
  // 启用工作上下文时，新信号（文档评论 @我、妙记）交给它理解，不再走候选任务分诊
  const ctxRefresh = app.ext.context?.refresh;
  const ctxSoon = ctxRefresh ? debounce(5000, async () => ctxRefresh()) : undefined;
  hooks.onSignals = ctxSoon ?? triageSoon;

  engine.start();
  const subs: Subscription[] = [];
  if (cfg.events.bot_messages) subs.push({ key: "im.message.receive_v1", as: "bot" });
  if (cfg.events.task_updates) subs.push({ key: "task.task.update_user_access_v2", as: "user" });
  if (cfg.events.doc_comments) subs.push({ key: "drive.notice.comment_add_v1", as: "user" });
  if (cfg.events.minutes) subs.push({ key: "minutes.minute.generated_v1", as: "user" });
  if (cfg.events.card_actions && app.ext.cards) subs.push({ key: "card.action.trigger", as: "bot" });
  const events = new EventSupervisor(cfg, (key, id, ev) => {
    if (ledger.enqueue({ id: `event:${key}:${id}`, kind: "event", ref: key, payload: ev })) engine.kick();
  });
  events.start(subs);

  const opts = { timezone: cfg.owner.timezone, protect: true };
  const slot = (c: Cron) => (c.currentRun() ?? new Date()).toISOString().slice(0, 16);
  const crons = [
    // 启用工作上下文时，消息由它采集与理解，不再跑候选任务识别
    ...(app.ext.context ? [] : [new Cron(cfg.schedules.capture, opts, guard("任务识别", () => capture.run()))]),
    new Cron(cfg.schedules.dispatch, opts, async () => reconcileSoon()),
    // 启用工作上下文时，晨报 / 晚报由它的晨间卡、收尾卡代替
    ...(app.ext.context
      ? []
      : [
          new Cron(cfg.schedules.brief_morning, opts, guard("晨报", async () => (await sendBrief(app, "morning"), engine.kick()))),
          new Cron(cfg.schedules.brief_evening, opts, guard("晚报", async () => (await sendBrief(app, "evening"), engine.kick()))),
        ]),
    new Cron(
      "17 3 * * *",
      opts,
      guard("清理", async () => {
        store.prune();
        ledger.prune();
      }),
    ),
    ...Object.entries(cfg.jobs).map(
      ([name, j]) =>
        new Cron(j.cron, opts, (c: Cron) => {
          // 按“名称 + 计划时间”去重：同一时间槽只跑一次
          if (enqueueJob(ledger, `${name}:${slot(c)}`, { name, task: resolveJobPrompt(cfg, j.prompt), harness: j.harness, notify: j.notify })) engine.kick();
        }),
    ),
  ];
  const contextSchedule = app.ext.context?.start();
  // 心跳：控制台据此判断常驻进程是否在线
  const beat = () => store.set("daemon.heartbeat", `${ledger.owner}|${Date.now()}`);
  beat();
  const heartbeat = setInterval(beat, 15_000);
  let server: ConsoleServer | undefined;
  if (cfg.server.enabled) {
    try {
      server = await startServer(app, { version: VERSION });
    } catch (e) {
      log("error", "控制台启动失败（常驻进程继续运行）", { err: errMsg(e) });
    }
  }
  reconcileSoon(); // 启动时先对一次账：停机期间拖进派单列的卡片、被拖走的卡片
  log("info", "personal-agent 已启动", { owner: ledger.owner, events: subs.map((s) => s.key), jobs: Object.keys(cfg.jobs) });
  notifyPaDaemonReady();

  await new Promise<void>((resolve) => {
    let shuttingDown = false;
    let stopWatchingParent: (() => void) | undefined;
    const onSigTerm = () => void shutdown("SIGTERM");
    const onSigInt = () => void shutdown("SIGINT");
    const onParentExit = () => void shutdown("parent-exit");

    const cleanupWatchers = () => {
      process.off("SIGTERM", onSigTerm);
      process.off("SIGINT", onSigInt);
      stopWatchingParent?.();
      stopWatchingParent = undefined;
    };

    const shutdown = async (sig: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      cleanupWatchers();
      log("info", "收到退出信号，正在停止", { sig });
      crons.forEach((c) => c.stop());
      contextSchedule?.stop();
      reconcileSoon.cancel();
      triageSoon.cancel();
      ctxSoon?.cancel();
      clearInterval(heartbeat);
      // 并行停止控制台、事件订阅与工作引擎，收到退出信号即刻中止进行中的 harness（不再串行等待事件订阅超时）
      await Promise.allSettled([server?.close(), events.stop(), engine.stop()]);
      // 排空在途的确认表情贴/撤回（有界超时），避免提前关闭 store.db 或停网关导致漏删 OnIt
      await app.bot.drainPendingAcks(3_000);
      resolve();
    };

    process.once("SIGTERM", onSigTerm);
    process.once("SIGINT", onSigInt);

    if (daemonOpts.watchParentDeath) {
      stopWatchingParent = watchPaParentDeath(onParentExit);
    }
  });
}
