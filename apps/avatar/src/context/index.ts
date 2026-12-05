import path from "node:path";
import {
  bestEffortSyncKnowledgeToLlmWiki as pkgBestEffortSyncKnowledgeToLlmWiki,
  computeKbSummary,
  ContextCommandError,
  ContextDatabase,
  ContextService as PkgContextService,
  Drafter as PkgDrafter,
  getContextApi as pkgGetContextApi,
  getContextKb as pkgGetContextKb,
  KnowledgeBase,
  registerContext as pkgRegisterContext,
  registerScrubbedEnvKeys as registerContextScrubbedEnvKeys,
  shouldRunContextCycle,
  syncContextKnowledgeToLlmWiki as pkgSyncContextKnowledgeToLlmWiki,
  type ContextAgentRunner,
  type ContextApi,
  type ContextEffect,
  type ContextHost,
  type ContextStore,
  type ContextWorkItem,
  type KbSyncReport,
} from "../../../../packages/context/src/index.ts";
import type { App } from "../app.ts";
import { CommandError } from "../commands.ts";
import { ROOT } from "../config.ts";
import { card as cardEffect, notify, PermanentEffectError } from "../effects.ts";
import type { DomainEngineHandle } from "../engine.ts";
import {
  deleteDoubaoSession,
  isDoubaoResumed,
  loadPrompt,
  renameDoubaoSession,
  runHarness,
} from "../harness.ts";
import { enqueueJob } from "../jobs.ts";
import type { AuditEntry, WorkItem, WorkKind } from "../ledger.ts";
import type { CommandName } from "../platform-types.ts";
import { consoleBaseUrl, consoleLinkUrl, serverToken, signLoginTicket } from "../server/url.ts";
import { errMsg, onScrubbedEnvKeysRegistered } from "../util.ts";

// 订阅宿主动态敏感环境变量登记（自动回放已登记项），确保 packages/context 内部子进程同步剥离
onScrubbedEnvKeysRegistered(registerContextScrubbedEnvKeys);

export { computeKbSummary, KnowledgeBase, shouldRunContextCycle, type ContextApi, type ContextHost };

const DOMAIN_EFFECT_OPS = new Set<ContextEffect["op"]>(["im.reply", "im.send", "meego.comment", "doc.create", "task.create_own"]);

interface ContextSlot {
  db: ContextDatabase;
  host: ContextHost;
  effectHandlers: Map<string, (item: ContextWorkItem<ContextEffect>) => Promise<void>>;
  workHandlers: Map<
    string,
    {
      maxAttempts: number;
      run: (item: ContextWorkItem, ctx: { signal: AbortSignal; attempt: number }) => Promise<void>;
      onExhausted: (item: ContextWorkItem, err: string) => { patch: Partial<ContextWorkItem>; effects?: ContextEffect[] } | void;
    }
  >;
  registeredInfra: boolean;
  closed: boolean;
}

const SLOT_MAP = new WeakMap<App, ContextSlot>();

function translateCommandError(err: unknown): never {
  if (err instanceof ContextCommandError) {
    throw new CommandError(err.code, err.message);
  }
  throw err;
}

function asWorkItem(w: ContextWorkItem): WorkItem {
  return {
    seq: 0,
    ...w,
    kind: w.kind as WorkKind,
  };
}

function createAvatarContextRunner(app: App): ContextAgentRunner {
  return {
    run: (req) =>
      runHarness(app.cfg, {
        harness: req.harness,
        prompt: req.prompt,
        cwd: req.cwd,
        tools: req.tools ?? "write",
        lark: req.guardMode === "strict" ? "readonly" : (req.guardMode ?? "agent"),
        timeoutSec: req.timeoutSec,
        logFile: req.logFile,
        signal: req.signal,
        onSpawn: req.onSpawn,
        stepId: req.stepId,
        resumeSessionId: req.resumeSessionId,
        keepSession: req.keepSession,
        workId: req.workId,
        workKind: req.workKind ?? "context",
        workRef: req.workRef,
        workSummary: req.workSummary,
        stepName: req.stepName,
      }),
    supportsCloudSession: (harness) => {
      const h = app.cfg.harnesses[harness];
      return Boolean(h && h.type === "doubao-cli" && !isDoubaoResumed(h.extraArgs ?? []));
    },
    renameSession: async (harness, sessionId, title) => {
      await renameDoubaoSession(app.cfg, harness, sessionId, title);
    },
    deleteSession: (harness, sessionId, opts) => deleteDoubaoSession(app.cfg, harness, sessionId, opts),
  };
}

function getOrCreateSlot(app: App): ContextSlot {
  const existing = SLOT_MAP.get(app);
  if (existing) return existing;

  const db = new ContextDatabase(app.cfg.dataDir, "context.db", app.ledger.owner);
  const kv = db.kvPort();
  const ctxLedger = db.ledgerPort();
  const effectHandlers = new Map<string, (item: ContextWorkItem<ContextEffect>) => Promise<void>>();
  const workHandlers: ContextSlot["workHandlers"] = new Map();
  const runner = createAvatarContextRunner(app);

  // 将 context.db 提交后的事件转发到宿主总线（驱动草稿同步、非草稿 task.create_own 失败卡、SSE 推送）
  db.onWorkChanged((ev) => {
    app.bus.emit("work.changed", {
      id: ev.id,
      kind: ev.kind as WorkKind,
      ref: ev.ref,
      state: ev.state,
      terminal: ev.terminal,
    });
  });
  db.onEffectSettled((ev) => {
    app.bus.emit("effect.settled", {
      id: ev.id,
      ref: ev.ref,
      state: ev.state,
    });
  });

  const host: ContextHost = {
    get cfg() {
      return app.cfg;
    },
    store: kv,
    ledger: {
      db: db.db,
      tx: (fn) => ctxLedger.tx(fn),
      get: (id) => ctxLedger.get(id),
      list: (f) => ctxLedger.list(f),
      active: (kind) => ctxLedger.active(kind),
      enqueue: (w, effects) => ctxLedger.enqueue(w, effects),
      transition: (item, patch, effects) => ctxLedger.transition(item, patch, effects),
      emit: (ref, effects, dedupe) => ctxLedger.emit(ref, effects, dedupe),
      emitInTx: (ref, effects, dedupe) => ctxLedger.emitInTx(ref, effects, dedupe),
      effectsOf: (ref) => ctxLedger.effectsOf(ref),
      // 组合态 context 步骤记入 avatar.db.steps（供 pa stop 强杀清理 §4.3 #4 与用量步骤跟踪共用）
      startStep: (s) => app.ledger.startStep(s),
      setStepPid: (id, pid) => app.ledger.setStepPid(id, pid),
      endStep: (id, status, summary) => app.ledger.endStep(id, status, summary ?? ""),
    },
    get lark() {
      return app.lark;
    },
    runner,
    loadPrompt,
    consoleUrl: () => {
      const consoleBase = app.cfg.server.enabled ? consoleBaseUrl(app.cfg.server.host, app.cfg.server.port) : "";
      const consoleTicket = consoleBase ? signLoginTicket(serverToken(app)) : undefined;
      return {
        consoleBase,
        consoleTicket,
        formatConsoleLink: (targetPath) => (consoleBase ? consoleLinkUrl(consoleBase, targetPath, consoleTicket) : ""),
      };
    },
    cliBin: path.join(ROOT, "bin", "pa"),
    jobEnqueuer: (req) =>
      enqueueJob(app.ledger, req.id.replace(/^job:/, ""), {
        name: req.name,
        task: req.task,
        notify: req.notify ?? false,
      }),
    engine: {
      kick: () => app.engine.kick(),
      register: (h) => {
        workHandlers.set(h.kind, h as never);
      },
      drain: (kinds) => app.engine.drain((kinds ?? ["context", "effect"]) as WorkKind[]),
    },
    get bus() {
      return app.bus as unknown as ContextHost["bus"];
    },
    get sync() {
      return app.sync;
    },
    commands: {
      register: (def) =>
        app.commands.register({
          name: def.name as CommandName,
          title: def.title,
          schema: def.schema as never,
          target: def.target,
          run: async (args) => {
            try {
              return await def.run(args);
            } catch (e) {
              translateCommandError(e);
            }
          },
        }),
      exec: (name, rawArgs, meta) =>
        app.commands.exec(name as CommandName, rawArgs, {
          source: (meta?.source as "web" | "card" | "bot" | "cli") ?? "cli",
          actor: meta?.actor ?? "owner",
        }),
    },
    effects: {
      register: (op, handler) => {
        effectHandlers.set(op, (item) =>
          handler(item as never, { hooks: app.effectHooks, lark: app.lark, store: kv, cfg: app.cfg }),
        );
      },
    },
    get effectHooks() {
      return app.effectHooks;
    },
    events: {
      setLabel: (key, label) => app.events.setLabel(key, label),
      subscribe: (sub, fn) => app.events.subscribe(sub, fn as never),
      onEvent: (key, fn) => app.events.onEvent(key, fn as never),
      addSubscription: (sub) => app.events.addSubscription(sub),
    },
    routes: {
      register: (method, prefix, handler) =>
        app.routes.register(method, prefix, async (req) => {
          try {
            return await handler(req);
          } catch (e) {
            translateCommandError(e);
          }
        }),
    },
    doctor: {
      addProvider: (fn) => app.doctor.addProvider((ctx) => fn({ env: ctx.env, cmdTimeout: ctx.cmdTimeout })),
    },
    daemon: {
      setFeature: (name, fn) => app.daemon.setFeature(name, fn),
      addInit: (fn) => app.daemon.addInit(fn),
      addService: (fn) => app.daemon.addService(fn),
      addShutdown: (fn) => app.daemon.addShutdown(fn),
    },
    cli: {
      register: (name, fn) => app.cli.register(name, fn),
    },
    ext: {
      get cards() {
        return app.ext.cards as unknown as ContextHost["ext"]["cards"];
      },
    },
  };

  const slot: ContextSlot = { db, host, effectHandlers, workHandlers, registeredInfra: false, closed: false };
  SLOT_MAP.set(app, slot);
  ensureSlotInfraRegistered(app, slot);
  return slot;
}

function ensureSlotInfraRegistered(app: App, slot: ContextSlot): void {
  if (slot.registeredInfra) return;
  slot.registeredInfra = true;
  const { db, effectHandlers, workHandlers } = slot;
  const ctxLedger = db.ledgerPort();
  const leaseMs = () => Math.max(5_000, app.cfg.engine.lease_sec * 1000);
  const hbMs = () => Math.max(200, Math.min(15_000, Math.floor(leaseMs() / 3)));
  const activeCtrls = new Set<AbortController>();
  let started = false;
  let kickInFlight = false;
  let kickAgain = false;
  let timer: NodeJS.Timeout | undefined;
  let drainQueue: Promise<boolean> | undefined;

  const isDbOpen = () => !slot.closed && db.db.isOpen;

  const settleEffectError = (item: ContextWorkItem<ContextEffect>, e: unknown): void => {
    if (!isDbOpen()) return;
    const maxAttempts = app.cfg.engine.effect_attempts;
    const retryBase = app.cfg.engine.retry_base_ms;
    const retryMax = app.cfg.engine.retry_max_ms;
    const permanent = e instanceof PermanentEffectError;
    const nextAttempts = item.attempts + 1;
    const dead = permanent || nextAttempts >= maxAttempts;
    const delay = Math.min(retryBase * 2 ** item.attempts, retryMax);
    db.settleEffect(
      item.id,
      {
        state: dead ? "dead" : "pending",
        terminal: dead,
        ...(permanent ? { reason: "permanent" } : {}),
        error: errMsg(e),
        next_at: dead ? 0 : Date.now() + delay,
        bumpAttempts: true,
      },
      db.owner,
      true,
    );
  };

  const forwardAvatarEffect = (item: ContextWorkItem<ContextEffect>): boolean => {
    const fx = item.payload;
    if (fx.op === "notify") {
      app.ledger.emit(item.ref, [notify(fx.args.markdown, fx.args.kind)], `ctx:${item.id}`);
      return true;
    }
    if (fx.op === "card.upsert") {
      app.ledger.emit(
        item.ref,
        [
          cardEffect(fx.args.key, fx.args.card, fx.args.kind, {
            reply_to: fx.args.reply_to,
            reply_in_thread: fx.args.reply_in_thread,
          }),
        ],
        `ctx:${item.id}`,
      );
      return true;
    }
    return false;
  };

  const flushContextEffects = async (): Promise<boolean> => {
    if (!isDbOpen()) return false;
    let forwardedToAvatar = false;
    let processed = 0;
    for (let i = 0; i < 100; i++) {
      if (!isDbOpen()) break;
      const item = db.claimNextEffect([], leaseMs());
      if (!item) break;
      processed++;
      const fx = item.payload;
      const hb = setInterval(() => {
        if (!isDbOpen()) return;
        try {
          db.renewLease("ctx_effect", item.id, leaseMs());
        } catch {
          // ignore during shutdown
        }
      }, hbMs());
      hb.unref?.();
      try {
        if (forwardAvatarEffect(item)) {
          forwardedToAvatar = true;
        } else {
          const h = effectHandlers.get(fx.op);
          if (!h) {
            if (isDbOpen()) {
              db.settleEffect(item.id, { state: "dead", terminal: true, reason: "unregistered", error: `未注册 effect op：${fx.op}` }, db.owner, true);
            }
            continue;
          }
          await h(item);
        }
        if (isDbOpen()) {
          db.settleEffect(item.id, { state: "done", terminal: true, outcome: "done" }, db.owner, true);
        }
      } catch (e) {
        settleEffectError(item, e);
      } finally {
        clearInterval(hb);
      }
    }
    if (forwardedToAvatar) app.engine.kick();
    // 若本批打满 100 条（或转发了 notify/card.upsert），返回 true 让上层 engine.drain 继续排空剩余队列
    return forwardedToAvatar || processed >= 100;
  };

  const drainKinds = (kinds: WorkKind[]): Promise<boolean> => {
    const run = async (): Promise<boolean> => {
      if (!isDbOpen()) return false;
      const wantContext = kinds.includes("context");
      const wantEffect = kinds.includes("effect");
      if (!wantContext && !wantEffect) return false;
      let progressed = false;
      const ctrl = new AbortController();
      activeCtrls.add(ctrl);
      try {
        if (wantContext && workHandlers.has("context")) {
          const h = workHandlers.get("context")!;
          while (isDbOpen() && !ctrl.signal.aborted) {
            const claimed = db.claimNextWork(["context"], leaseMs());
            if (!claimed) break;
            progressed = true;
            if (claimed.attempts > h.maxAttempts) {
              const msg = claimed.error || `重试次数已达上限（${h.maxAttempts}）`;
              const ex = h.onExhausted(claimed, msg);
              ctxLedger.transition(claimed, { state: "errored", terminal: true, error: msg, ...(ex?.patch ?? {}) }, ex?.effects);
              continue;
            }
            const hb = setInterval(() => {
              if (!isDbOpen()) return;
              try {
                if (!db.renewLease("ctx_work", claimed.id, leaseMs())) ctrl.abort();
              } catch {
                // ignore
              }
            }, hbMs());
            hb.unref?.();
            try {
              await h.run(claimed, { signal: ctrl.signal, attempt: claimed.attempts });
              if (!isDbOpen()) break;
              const after = ctxLedger.get(claimed.id);
              if (after && !after.terminal && after.lease_owner === db.owner) {
                const now = Date.now();
                if (after.next_at > now) {
                  db.releaseWork(claimed.id);
                } else {
                  const msg = "工作上下文处理器返回后未迁移终态且未设置退避时间";
                  if (claimed.attempts >= h.maxAttempts) {
                    const ex = h.onExhausted(after, msg);
                    ctxLedger.transition(after, { state: "errored", terminal: true, error: msg, ...(ex?.patch ?? {}) }, ex?.effects);
                  } else {
                    const delay = Math.min(app.cfg.engine.retry_base_ms * 2 ** (claimed.attempts - 1), app.cfg.engine.retry_max_ms);
                    db.releaseWork(claimed.id, { error: msg, next_at: now + delay });
                  }
                }
              }
            } catch (e) {
              if (!isDbOpen()) break;
              const msg = errMsg(e);
              const cur = ctxLedger.get(claimed.id);
              if (!cur || cur.terminal || cur.lease_owner !== db.owner) continue;
              if (ctrl.signal.aborted) {
                db.releaseWork(claimed.id, { error: msg, next_at: 0 });
                break;
              }
              if (claimed.attempts >= h.maxAttempts) {
                const ex = h.onExhausted(cur, msg);
                ctxLedger.transition(cur, { state: "errored", terminal: true, error: msg, ...(ex?.patch ?? {}) }, ex?.effects);
              } else {
                const delay = Math.min(app.cfg.engine.retry_base_ms * 2 ** (claimed.attempts - 1), app.cfg.engine.retry_max_ms);
                db.releaseWork(claimed.id, { error: msg, next_at: Date.now() + delay });
              }
            } finally {
              clearInterval(hb);
            }
          }
        }
        if ((wantEffect || wantContext) && isDbOpen() && !ctrl.signal.aborted) {
          if (wantEffect) {
            if (await flushContextEffects()) progressed = true;
          } else {
            // 仅 drain(["context"]) 时也把新产生的 notify/card.upsert 转发到 avatar.db（保持 5 类领域 op 待 effect drain）
            for (let i = 0; i < 100; i++) {
              if (!isDbOpen()) break;
              const item = db.claimNextEffect([...DOMAIN_EFFECT_OPS], leaseMs());
              if (!item) break;
              try {
                if (!forwardAvatarEffect(item)) {
                  db.settleEffect(
                    item.id,
                    { state: "dead", terminal: true, reason: "unregistered", error: `未注册 effect op：${item.payload.op}` },
                    db.owner,
                    true,
                  );
                  progressed = true;
                  continue;
                }
                db.settleEffect(item.id, { state: "done", terminal: true, outcome: "done" }, db.owner, true);
                progressed = true;
              } catch (e) {
                settleEffectError(item, e);
              }
            }
          }
        }
        return progressed;
      } finally {
        activeCtrls.delete(ctrl);
      }
    };
    const next = drainQueue ? drainQueue.then(run, run) : run();
    drainQueue = next;
    const clear = () => {
      if (drainQueue === next) drainQueue = undefined;
    };
    next.then(clear, clear);
    return next;
  };

  const kickSub = () => {
    if (!started || !isDbOpen()) return;
    if (kickInFlight) {
      kickAgain = true;
      return;
    }
    kickInFlight = true;
    const done = () => {
      kickInFlight = false;
      if (kickAgain && started && isDbOpen()) {
        kickAgain = false;
        kickSub();
      }
    };
    drainKinds(["context", "effect"]).then(done, done);
  };

  const subEngine: DomainEngineHandle = {
    start() {
      if (started) return;
      started = true;
      timer = setInterval(() => kickSub(), Math.max(200, app.cfg.engine.tick_ms));
      timer.unref?.();
      kickSub();
    },
    kick: kickSub,
    drain: drainKinds,
    async stop() {
      started = false;
      kickAgain = false;
      if (timer) clearInterval(timer);
      timer = undefined;
      for (const c of [...activeCtrls]) {
        try {
          c.abort();
        } catch {
          // ignore
        }
      }
      await Promise.allSettled([drainQueue].filter(Boolean));
    },
  };
  app.engine.addSubEngine(subEngine);

  app.stores.register({
    name: "context",
    get: (id) => {
      if (!isDbOpen()) return undefined;
      const w = db.getWork(id);
      return w ? asWorkItem(w) : undefined;
    },
    revive: (id) => (isDbOpen() ? db.revive(id) : false),
    acknowledge: (id) => (isDbOpen() ? db.acknowledge(id) : false),
    healthActive: () =>
      isDbOpen()
        ? ctxLedger
            .active("effect")
            .filter((w) => DOMAIN_EFFECT_OPS.has((w.payload as unknown as ContextEffect).op))
            .map(asWorkItem)
        : [],
    healthFailed: (sinceMs, limit) =>
      isDbOpen()
        ? ctxLedger
            .list({ kinds: ["effect"], states: ["dead", "errored"], limit })
            .filter((w) => w.updated > sinceMs && DOMAIN_EFFECT_OPS.has((w.payload as unknown as ContextEffect).op))
            .map(asWorkItem)
        : [],
    recent: (kinds, sinceMs) => (isDbOpen() && kinds.includes("effect") ? db.recentEffects(sinceMs).map(asWorkItem) : []),
    auditLog: (limit, target) => (isDbOpen() ? (db.auditLog(limit, target) as AuditEntry[]) : []),
    recordAudit: (row) => {
      if (!isDbOpen()) return false;
      if (!row.command.startsWith("context.") && !row.command.startsWith("kb.")) return false;
      db.recordAudit(row);
      return true;
    },
    maxUpdated: () => (isDbOpen() ? db.maxUpdated() : 0),
    close: () => {
      slot.closed = true;
      started = false;
      if (timer) clearInterval(timer);
      timer = undefined;
      try {
        if (db.db.isOpen) db.close();
      } catch {
        // ignore
      }
    },
  });
}

/** 获取 Avatar 实例独占的 `context.db`（`<dataDir>/context.db`）。 */
export function getContextDb(app: App): ContextDatabase {
  return getOrCreateSlot(app).db;
}

/** 将 Avatar 宿主 App 适配为 `packages/context` 所需的 `ContextHost`（独占 `context.db`，按 App 实例 WeakMap 缓存）。 */
export function adaptContextHost(app: App): ContextHost {
  return getOrCreateSlot(app).host;
}

/** 面向 Avatar 宿主 App 的薄子类（兼容直接 `new ContextService(app, kb)`）。 */
export class ContextService extends PkgContextService {
  constructor(app: App, kb?: KnowledgeBase) {
    super(adaptContextHost(app), kb);
  }
}

/** 面向 Avatar 宿主 App 的薄子类（兼容直接 `new Drafter(app, store, kb)`）。 */
export class Drafter extends PkgDrafter {
  constructor(app: App, store: ContextStore, kb?: KnowledgeBase) {
    super(adaptContextHost(app), store, kb);
  }
}

export function syncContextKnowledgeToLlmWiki(
  app: App,
  store: ContextStore,
  opts?: Parameters<typeof pkgSyncContextKnowledgeToLlmWiki>[2],
): Promise<KbSyncReport> {
  return pkgSyncContextKnowledgeToLlmWiki(adaptContextHost(app), store, opts);
}

export function bestEffortSyncKnowledgeToLlmWiki(app: App, store: ContextStore): Promise<void> {
  return pkgBestEffortSyncKnowledgeToLlmWiki(adaptContextHost(app), store);
}

export function registerContext(app: App): PkgContextService | undefined {
  return pkgRegisterContext(adaptContextHost(app));
}

export function getContextApi(app: App): ContextApi | undefined {
  return pkgGetContextApi(adaptContextHost(app));
}

export function getContextKb(app: App): KnowledgeBase | undefined {
  return pkgGetContextKb(adaptContextHost(app));
}
