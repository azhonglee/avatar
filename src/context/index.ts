import path from "node:path";
import {
  bestEffortSyncKnowledgeToLlmWiki as pkgBestEffortSyncKnowledgeToLlmWiki,
  computeKbSummary,
  ContextCommandError,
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
  type ContextHost,
  type ContextStore,
  type KbSyncReport,
} from "../../packages/context/src/index.ts";
import type { App } from "../app.ts";
import { CommandError } from "../commands.ts";
import { ROOT } from "../config.ts";
import {
  deleteDoubaoSession,
  isDoubaoResumed,
  loadPrompt,
  renameDoubaoSession,
  runHarness,
} from "../harness.ts";
import { enqueueJob } from "../jobs.ts";
import type { Effect } from "../ledger.ts";
import type { CommandName } from "../platform-types.ts";
import { consoleBaseUrl, consoleLinkUrl, serverToken, signLoginTicket } from "../server/url.ts";
import { onScrubbedEnvKeysRegistered } from "../util.ts";

// 订阅宿主动态敏感环境变量登记（自动回放已登记项），确保 packages/context 内部子进程同步剥离
onScrubbedEnvKeysRegistered(registerContextScrubbedEnvKeys);

export { computeKbSummary, KnowledgeBase, shouldRunContextCycle, type ContextApi, type ContextHost };

const HOST_MAP = new WeakMap<App, ContextHost>();

function translateCommandError(err: unknown): never {
  if (err instanceof ContextCommandError) {
    throw new CommandError(err.code, err.message);
  }
  throw err;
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

/** 将 Avatar 宿主 App 适配为 `packages/context` 所需的 `ContextHost`（按 App 实例 WeakMap 缓存，保持 API/KB 映射一致）。 */
export function adaptContextHost(app: App): ContextHost {
  const existing = HOST_MAP.get(app);
  if (existing) return existing;

  const runner = createAvatarContextRunner(app);
  const host: ContextHost = {
    get cfg() {
      return app.cfg;
    },
    get store() {
      return app.store;
    },
    ledger: {
      get db() {
        return app.ledger.db;
      },
      tx: (fn) => app.ledger.tx(fn),
      get: (id) => app.ledger.get(id),
      list: (f) => app.ledger.list(f as never) as never,
      active: (kind) => app.ledger.active(kind as never) as never,
      enqueue: (w, effects) => app.ledger.enqueue(w as never, effects as Effect[] | undefined),
      transition: (item, patch, effects) =>
        app.ledger.transition(item as never, patch as never, effects as Effect[] | undefined) as never,
      emit: (ref, effects, dedupe) => app.ledger.emit(ref, effects as Effect[], dedupe),
      emitInTx: (ref, effects, dedupe) => app.ledger.emitInTx(ref, effects as Effect[], dedupe),
      effectsOf: (ref) => app.ledger.effectsOf(ref) as never,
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
      register: (h) => app.engine.register(h as never),
      drain: (kinds) => app.engine.drain(kinds as never),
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
      register: (op, handler) =>
        app.effects.register(op as Effect["op"], (item, ctx) => handler(item as never, ctx as never)),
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

  HOST_MAP.set(app, host);
  return host;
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
