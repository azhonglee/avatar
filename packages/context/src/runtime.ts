import path from "node:path";
import type { z } from "zod";
import { CardServiceBase, upsertCardViaLark } from "../../feishu/src/cards/index.ts";
import { Lark, registerScrubbedEnvKeys as registerFeishuScrubbedEnvKeys } from "../../feishu/src/official/index.ts";
import { ContextDatabase } from "./core/db.ts";
import {
  ContextCommandError,
  type ConsoleUrlInfo,
  type ContextAgentRunner,
  type ContextCommandResult,
  type ContextEffect,
  type ContextHost,
  type ContextHostConfig,
  type ContextRouteDef,
  type ContextSyncProvider,
  type ContextWorkItem,
  type DeliveryBridge,
  type DeliveryCapabilities,
  type DeliveryLifecycleEvent,
} from "./core/ports.ts";
import { createDefaultContextRunner } from "./core/runner.ts";
import { CONTEXT_PKG_ROOT, errMsg, loadContextPrompt, registerScrubbedEnvKeys } from "./core/util.ts";
import { getContextApi, registerContext, type ContextApi, type ContextService } from "./service.ts";

const EMPTY_DELIVERY: DeliveryCapabilities = {
  enabled: false,
  harnesses: [],
  defaultHarness: "",
  repos: [],
};

export interface ContextNotificationSink {
  notify?: (ev: { id: string; ref: string; markdown: string; kind?: string }) => void | Promise<void>;
  upsertCard?: (ev: { id: string; ref: string; key: string; card: Record<string, unknown>; kind?: string }) => void | Promise<void>;
}

export interface ContextRuntime {
  cfg: ContextHostConfig;
  db: ContextDatabase;
  host: ContextHost;
  service: ContextService | undefined;
  api: ContextApi | undefined;
  provider: ContextSyncProvider | undefined;
  routes: ContextRouteDef[];
  execCommand(name: string, rawArgs: unknown, meta?: { source?: string; actor?: string }): Promise<ContextCommandResult>;
  listCommands(): string[];
  flushEffects(opts?: { maxAttempts?: number }): Promise<{ done: number; failed: number }>;
  drainWork(kinds?: string[]): Promise<void>;
  startServices(): { stop: () => Promise<void> };
  close(): void;
}

/**
 * 创建可独立运行的 `packages/context` 运行时（独占 `context.db`：15 张 `ctx_*` + `ctx_work` / `ctx_effect` / `ctx_kv` / `ctx_audit`）。
 * 仅依赖 `packages/feishu/src/{official,cards}/`，零 `gateway-client` / 零 `feishu-gateway` / 零 `workflow`。
 */
export function createContextRuntime(opts: {
  cfg: ContextHostConfig;
  runner?: ContextAgentRunner;
  lark?: Lark;
  delivery?: DeliveryBridge;
  sink?: ContextNotificationSink;
  consoleUrl?: () => ConsoleUrlInfo;
  cliBin?: string;
  extraScrubEnvKeys?: Iterable<string>;
  promptLoader?: (name: string) => string;
}): ContextRuntime {
  const { cfg } = opts;
  const scrubKeys = [
    ...(opts.extraScrubEnvKeys ? [...opts.extraScrubEnvKeys] : []),
    ...(cfg.context.kb.llm_wiki.token_env ? [cfg.context.kb.llm_wiki.token_env] : []),
  ];
  if (scrubKeys.length) {
    registerScrubbedEnvKeys(scrubKeys);
    registerFeishuScrubbedEnvKeys(scrubKeys);
  }

  const db = new ContextDatabase(cfg.dataDir);
  const kv = db.kvPort();
  const ledger = db.ledgerPort();
  const lark = opts.lark ?? new Lark(cfg);
  const runner = opts.runner ?? createDefaultContextRunner(() => cfg);

  const cmdDefs = new Map<
    string,
    {
      name: string;
      title: string;
      schema: z.ZodType;
      target: (args: unknown) => string;
      run: (args: unknown) => Promise<ContextCommandResult>;
    }
  >();
  const effectHandlers = new Map<string, (item: ContextWorkItem<ContextEffect>) => Promise<void>>();
  const workHandlers = new Map<
    string,
    {
      maxAttempts: number;
      run: (item: ContextWorkItem, ctx: { signal: AbortSignal; attempt: number }) => Promise<void>;
      onExhausted: (item: ContextWorkItem, err: string) => { patch: Partial<ContextWorkItem>; effects?: ContextEffect[] } | void;
    }
  >();
  const routes: ContextRouteDef[] = [];
  const serviceFactories: Array<() => { stop: () => void | Promise<void> }> = [];
  const shutdownHooks: Array<() => Promise<void> | void> = [];
  const cardRegListeners = new Set<() => void>();
  const configReloadListeners = new Set<(e: { changed: string[] }) => void>();
  const settledListeners = new Set<(e: { id: string; ref: string; op?: string; state: string; error?: string }) => void>();
  const effectHooks: ContextHost["effectHooks"] = {};
  let provider: ContextSyncProvider | undefined;
  let closed = false;
  let loopStarted = false;
  let kickAgain = false;
  const activeControllers = new Set<AbortController>();
  const LEASE_MS = 60_000;
  const HEARTBEAT_MS = 15_000;

  db.onEffectSettled((ev) => {
    for (const cb of [...settledListeners]) {
      try {
        cb(ev);
      } catch {
        // ignore
      }
    }
  });

  const execCommand = async (
    name: string,
    rawArgs: unknown,
    meta: { source?: string; actor?: string } = {},
  ): Promise<ContextCommandResult> => {
    const def = cmdDefs.get(name);
    if (!def) throw new ContextCommandError("not_found", `未知命令：${name}`);
    const parsed = def.schema.safeParse(rawArgs ?? {});
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => i.message).join("；") || "参数校验失败";
      db.recordAudit({ source: meta.source ?? "cli", actor: meta.actor, command: name, args: rawArgs, ok: false, message: msg });
      throw new ContextCommandError("invalid", msg);
    }
    const target = def.target(parsed.data);
    try {
      const res = await def.run(parsed.data);
      db.recordAudit({
        source: meta.source ?? "cli",
        actor: meta.actor,
        command: name,
        target: res.target ?? target,
        args: parsed.data,
        ok: res.ok,
        message: res.message,
      });
      if (res.ok) kick();
      return res;
    } catch (e) {
      db.recordAudit({ source: meta.source ?? "cli", actor: meta.actor, command: name, target, args: parsed.data, ok: false, message: errMsg(e) });
      throw e;
    }
  };

  let flushing: Promise<{ done: number; failed: number }> | undefined;
  const flushEffects = (fopts: { maxAttempts?: number; limit?: number } = {}): Promise<{ done: number; failed: number }> => {
    const run = async (): Promise<{ done: number; failed: number }> => {
      if (closed) return { done: 0, failed: 0 };
      const maxAttempts = fopts.maxAttempts ?? 10;
      const limit = fopts.limit ?? 100;
      let done = 0;
      let failed = 0;
      for (let processed = 0; processed < limit; processed++) {
        if (closed) break;
        const excludedOps: string[] = [];
        if (!opts.sink?.notify && !cfg.owner.open_id) excludedOps.push("notify");
        if (!opts.sink?.upsertCard && !(cfg.cards.enabled && cfg.owner.open_id)) excludedOps.push("card.upsert");
        const item = db.claimNextEffect(excludedOps, LEASE_MS);
        if (!item) break;
        const fx = item.payload;
        const hb = setInterval(() => {
          if (closed) return;
          try {
            db.renewLease("ctx_effect", item.id, LEASE_MS);
          } catch {
            // ignore lease renewal failure during shutdown
          }
        }, HEARTBEAT_MS);
        hb.unref?.();
        try {
          if (fx.op === "notify") {
            if (opts.sink?.notify) {
              await opts.sink.notify({ id: item.id, ref: item.ref, markdown: fx.args.markdown, kind: fx.args.kind });
            } else {
              await lark.notifyOwner(fx.args.markdown, item.id);
            }
          } else if (fx.op === "card.upsert") {
            if (opts.sink?.upsertCard) {
              await opts.sink.upsertCard({ id: item.id, ref: item.ref, key: fx.args.key, card: fx.args.card, kind: fx.args.kind });
            } else {
              await upsertCardViaLark(lark, db, cfg.owner.open_id, fx.args.key, fx.args.card, {
                replyTo: fx.args.reply_to,
                replyInThread: fx.args.reply_in_thread,
              });
            }
          } else {
            const h = effectHandlers.get(fx.op);
            if (!h) {
              if (!closed) {
                db.settleEffect(item.id, { state: "dead", terminal: true, reason: "unregistered", error: `未注册 effect op：${fx.op}` }, db.owner, true);
              }
              failed++;
              continue;
            }
            await h(item);
          }
          if (!closed) {
            db.settleEffect(item.id, { state: "done", terminal: true, outcome: "done" }, db.owner, true);
          }
          done++;
        } catch (e) {
          if (!closed) {
            const nextAttempts = item.attempts + 1;
            const dead = nextAttempts >= maxAttempts;
            const delay = Math.min(5_000 * Math.pow(2, item.attempts), 300_000);
            db.settleEffect(
              item.id,
              {
                state: dead ? "dead" : "pending",
                terminal: dead,
                error: errMsg(e),
                next_at: dead ? 0 : Date.now() + delay,
                bumpAttempts: true,
              },
              db.owner,
              true,
            );
          }
          failed++;
        } finally {
          clearInterval(hb);
        }
      }
      return { done, failed };
    };
    const next = flushing ? flushing.then(run, run) : run();
    flushing = next;
    const clear = () => {
      if (flushing === next) flushing = undefined;
    };
    next.then(clear, clear);
    return next;
  };

  let activeDrain: Promise<void> | undefined;
  const drainWork = (kinds?: string[]): Promise<void> => {
    const run = async (): Promise<void> => {
      if (closed) return;
      const eligibleKinds = (kinds ? kinds : [...workHandlers.keys()]).filter((k) => workHandlers.has(k));
      const ctrl = new AbortController();
      activeControllers.add(ctrl);
      try {
        while (!closed && !ctrl.signal.aborted && eligibleKinds.length > 0) {
          const claimed = db.claimNextWork(eligibleKinds, LEASE_MS);
          if (!claimed) break;
          const h = workHandlers.get(claimed.kind)!;
          // 入口超限守卫：历史 attempts 已达上限时直接落终态，避免死循环重跑
          if (claimed.attempts > h.maxAttempts) {
            const msg = claimed.error || `重试次数已达上限（${h.maxAttempts}）`;
            const ex = h.onExhausted(claimed, msg);
            ledger.transition(claimed, { state: "errored", terminal: true, error: msg, ...(ex?.patch ?? {}) }, ex?.effects);
            continue;
          }
          const hb = setInterval(() => {
            if (closed) return;
            try {
              db.renewLease("ctx_work", claimed.id, LEASE_MS);
            } catch {
              // ignore lease renewal failure during shutdown
            }
          }, HEARTBEAT_MS);
          hb.unref?.();
          try {
            await h.run(claimed, { signal: ctrl.signal, attempt: claimed.attempts });
            if (closed) break;
            // 防死循环：handler 正常返回但未终结也未推后 next_at 时，按退避/超限安全收口并释放租约
            const after = ledger.get(claimed.id);
            if (after && !after.terminal && after.lease_owner === db.owner) {
              const now = Date.now();
              if (after.next_at > now) {
                db.releaseWork(claimed.id);
              } else {
                const msg = "任务处理器返回后未迁移到终态且未设置退避时间";
                if (claimed.attempts >= h.maxAttempts) {
                  const ex = h.onExhausted(after, msg);
                  ledger.transition(after, { state: "errored", terminal: true, error: msg, ...(ex?.patch ?? {}) }, ex?.effects);
                } else {
                  const delay = Math.min(5_000 * Math.pow(2, claimed.attempts - 1), 300_000);
                  db.releaseWork(claimed.id, { error: msg, next_at: now + delay });
                }
              }
            }
          } catch (e) {
            if (closed) break;
            const msg = errMsg(e);
            const cur = ledger.get(claimed.id);
            if (!cur || cur.terminal || cur.lease_owner !== db.owner) continue;
            if (ctrl.signal.aborted) {
              // 停机中止：立即释放租约以便下次启动按退避或人工策略接管
              db.releaseWork(claimed.id, { error: msg, next_at: Date.now() + 5_000 });
              break;
            }
            if (claimed.attempts >= h.maxAttempts) {
              const ex = h.onExhausted(cur, msg);
              ledger.transition(cur, { state: "errored", terminal: true, error: msg, ...(ex?.patch ?? {}) }, ex?.effects);
            } else {
              const delay = Math.min(5_000 * Math.pow(2, claimed.attempts - 1), 300_000);
              db.releaseWork(claimed.id, { error: msg, next_at: Date.now() + delay });
            }
          } finally {
            clearInterval(hb);
          }
        }
        if (!closed && !ctrl.signal.aborted) {
          await flushEffects();
        }
      } finally {
        activeControllers.delete(ctrl);
      }
    };
    const next = activeDrain ? activeDrain.then(run, run) : run();
    activeDrain = next;
    const clear = () => {
      if (activeDrain === next) activeDrain = undefined;
    };
    next.then(clear, clear);
    return next;
  };

  let kickInFlight = false;
  const kick = () => {
    if (!loopStarted || closed) return;
    if (kickInFlight) {
      kickAgain = true;
      return;
    }
    kickInFlight = true;
    const done = () => {
      kickInFlight = false;
      if (kickAgain && loopStarted && !closed) {
        kickAgain = false;
        kick();
      }
    };
    drainWork().then(done, done);
  };

  const formatConsoleHost = (h: string): string => {
    const bare = h.trim().replace(/^\[|\]$/g, "");
    const normalized = bare === "0.0.0.0" || bare === "::" || !bare ? "127.0.0.1" : bare;
    return normalized.includes(":") ? `[${normalized}]` : normalized;
  };
  const consoleUrl =
    opts.consoleUrl ??
    (() => ({
      consoleBase: cfg.server.enabled ? `http://${formatConsoleHost(cfg.server.host)}:${cfg.server.port}` : "",
    }));

  const cardBase = cfg.cards.enabled
    ? new CardServiceBase({
        kv: db,
        getOwnerOpenId: () => cfg.owner.open_id,
        getRenderCtx: (notice) => ({
          harnesses: Object.keys(cfg.harnesses),
          ...consoleUrl(),
          timezone: cfg.owner.timezone,
          notice,
        }),
        emitCard: (key, json, kind, dedupeKey) => {
          ledger.emit(`card:${key}`, [{ op: "card.upsert", args: { key, card: json, kind } }], dedupeKey);
        },
        emitNotify: (ref, markdown, kind, dedupeKey) => {
          ledger.emit(ref, [{ op: "notify", args: { markdown, kind } }], dedupeKey);
        },
        execCommand: (cmd, args, meta) => execCommand(cmd, args, meta),
        afterEmit: kick,
      })
    : undefined;

  const host: ContextHost = {
    cfg,
    store: kv,
    ledger,
    lark,
    runner,
    loadPrompt: opts.promptLoader ?? loadContextPrompt,
    consoleUrl,
    cliBin: opts.cliBin ?? path.join(CONTEXT_PKG_ROOT, "bin", "context"),
    engine: {
      kick,
      register(h) {
        workHandlers.set(h.kind, h as never);
      },
      drain: drainWork,
    },
    bus: {
      on(ev: string, cb: (...args: never[]) => void) {
        if (ev === "effect.settled") {
          const fn = cb as (e: { id: string; ref: string; op?: string; state: string; error?: string }) => void;
          settledListeners.add(fn);
          return () => settledListeners.delete(fn);
        }
        if (ev === "cards.registered") {
          const fn = cb as () => void;
          cardRegListeners.add(fn);
          return () => cardRegListeners.delete(fn);
        }
        const fn = cb as (e: { changed: string[] }) => void;
        configReloadListeners.add(fn);
        return () => configReloadListeners.delete(fn);
      },
      emit(ev: string, payload: unknown) {
        if (ev === "config.reloaded") {
          for (const cb of [...configReloadListeners]) cb(payload as { changed: string[] });
        }
      },
    } as ContextHost["bus"],
    sync: {
      registerContextProvider(p) {
        provider = p;
      },
      kbSummary: () => provider?.kbSummary?.() ?? { initialized: false, enabled: false, provider: cfg.context.kb.provider },
      hasDelivery: () => Boolean(opts.delivery?.deliveryCapabilities().enabled),
      deliveryCapabilities: () => opts.delivery?.deliveryCapabilities() ?? EMPTY_DELIVERY,
      delegateItem: async (req) =>
        opts.delivery ? opts.delivery.delegateItem(req) : { ok: false, code: "unavailable", message: "独立模式未挂载任务交付域" },
      onDeliveryLifecycle: (cb: (ev: DeliveryLifecycleEvent) => void) => opts.delivery?.onDeliveryLifecycle(cb) ?? (() => undefined),
      deliveryStatusOf: (id) => opts.delivery?.deliveryStatusOf(id),
    },
    commands: {
      register(def) {
        cmdDefs.set(def.name, def as never);
      },
      exec: execCommand,
    },
    effects: {
      register(op, handler) {
        effectHandlers.set(op, (item) => handler(item as never, { hooks: effectHooks, lark, store: kv, cfg }));
      },
    },
    effectHooks,
    events: {
      setLabel: () => undefined,
      subscribe: () => undefined,
      onEvent: () => undefined,
    },
    routes: {
      register(method, prefix, handler) {
        routes.push({ method: method.toUpperCase(), prefix, handler });
      },
    },
    doctor: {
      addProvider: () => undefined,
    },
    daemon: {
      setFeature: () => undefined,
      addInit: () => undefined,
      addService(fn) {
        serviceFactories.push(fn);
      },
      addShutdown(fn) {
        shutdownHooks.push(fn);
      },
    },
    cli: {
      register: () => undefined,
    },
    ext: {
      ...(cardBase
        ? {
            cards: {
              ctx: (notice) => cardBase.ctx(notice),
              emit: (key, json, kind, dedupeKey) => cardBase.emit(key, json, kind, dedupeKey),
              schedule: (key, fn) => cardBase.schedule(key, fn),
              now: (key, fn) => cardBase.now(key, fn),
              cancel: (key) => cardBase.cancel(key),
              register: (type, render, target) => cardBase.register(type, render, target),
              registerKeyResolver: (fn) => cardBase.registerKeyResolver(fn),
              registerCommandLabels: (labels) => cardBase.registerCommandLabels(labels),
              registerEventLabels: (labels) => cardBase.registerEventLabels(labels),
              registerFailureFormatter: () => undefined,
              registerWorkWatcher: () => undefined,
            },
          }
        : {}),
    },
  };

  // 独立模式下也支持 minutes 触发的轻量 job 处理（非幂等写作业保持至多一次：maxAttempts = 1）
  host.engine.register<{ name?: string; task?: string }>({
    kind: "job",
    concurrency: 1,
    maxAttempts: 1,
    run: async (item, ctx) => {
      const harness = cfg.context.harness || cfg.roles.brain;
      const safeName = String(item.payload.name ?? "task").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "task";
      const logFile = path.join(cfg.dataDir, "runs", `job-${safeName}-${Date.now()}.log`);
      const r = await runner.run({
        harness,
        role: "brain",
        prompt: String(item.payload.task ?? ""),
        cwd: path.join(cfg.dataDir, "workspace", "context"),
        tools: "write",
        guardMode: "agent",
        timeoutSec: 900,
        logFile,
        signal: ctx.signal,
        workId: item.id,
        workKind: "job",
        workRef: item.ref,
        stepName: `job:${item.payload.name ?? item.ref}`,
      });
      if (!r.ok) throw new Error(`作业失败（exit ${r.exitCode}）`);
      ledger.transition(item, { state: "done", terminal: true, outcome: "done" });
    },
    onExhausted: () => ({ patch: { state: "errored", terminal: true } }),
  });

  const service = registerContext(host);
  const api = getContextApi(host);

  return {
    cfg,
    db,
    host,
    service,
    api,
    provider,
    routes,
    execCommand,
    listCommands: () => [...cmdDefs.keys()].sort(),
    flushEffects,
    drainWork,
    startServices() {
      loopStarted = true;
      const handles = serviceFactories.map((f) => f());
      const timer = setInterval(() => kick(), 2_000);
      timer.unref?.();
      kick();
      return {
        stop: async () => {
          loopStarted = false;
          kickAgain = false;
          clearInterval(timer);
          cardBase?.stop();
          for (const ctrl of [...activeControllers]) {
            try {
              ctrl.abort();
            } catch {
              // ignore
            }
          }
          await Promise.allSettled([activeDrain, flushing].filter(Boolean));
          await Promise.allSettled(handles.map((h) => Promise.resolve(h.stop())));
          await Promise.allSettled(shutdownHooks.map((fn) => Promise.resolve(fn())));
        },
      };
    },
    close() {
      closed = true;
      loopStarted = false;
      kickAgain = false;
      for (const ctrl of [...activeControllers]) {
        try {
          ctrl.abort();
        } catch {
          // ignore
        }
      }
      cardBase?.stop();
      db.close();
    },
  };
}
