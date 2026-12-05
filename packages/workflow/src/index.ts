import { registerDispatchCommands } from "./commands.ts";
import { createDefaultCliRunner } from "./core/runner.ts";
import { WorkflowEngine } from "./core/engine.ts";
import { WorkflowDatabase } from "./core/store.ts";
import { errMsg, registerScrubbedEnvKeys } from "./core/util.ts";
import {
  buildDeliveryLifecycleEvent,
  createDeliveryHandler,
  registerDeliveryCommands,
} from "./delivery.ts";
import { Dispatcher, type DispatchPayload } from "./dispatch.ts";
import {
  WorkflowCommandError,
  type AgentRunner,
  type CommandRegistryPort,
  type NotificationSink,
  type WorkflowCommandDef,
  type WorkflowCommandName,
  type WorkflowCommandResult,
  type WorkflowConfig,
} from "./types.ts";

export * from "./attachments.ts";
export * from "./body.ts";
export * from "./commands.ts";
export * from "./config.ts";
export * from "./core/engine.ts";
export * from "./core/runner.ts";
export * from "./core/store.ts";
export {
  loadWorkflowPrompt,
  pruneAttachmentFiles,
  registerScrubbedEnvKeys,
  runProcess,
  scrubPersonalWebEnv,
  STATIC_SCRUBBED_ENV_KEYS,
  WORKFLOW_PKG_ROOT,
  writeAttachmentFile,
} from "./core/util.ts";
export * from "./delivery.ts";
export * from "./dispatch.ts";
export * from "./git.ts";
export * from "./providers.ts";
export * from "./types.ts";

export interface WorkflowRuntime {
  cfg: WorkflowConfig;
  db: WorkflowDatabase;
  engine: WorkflowEngine;
  dispatcher: Dispatcher;
  runner: AgentRunner;
  sink?: NotificationSink;
  execCommand(
    name: WorkflowCommandName,
    rawArgs: unknown,
    meta?: { source?: string; actor?: string },
  ): Promise<WorkflowCommandResult>;
  listCommands(): Array<{ name: WorkflowCommandName; title: string }>;
  close(): void;
}

/**
 * 创建独立可运行的 Headless 工作流运行时（独占 `workflow.db`、`wf_outbox` 与 `WorkflowEngine`）。
 */
export function createWorkflowRuntime(opts: {
  cfg: WorkflowConfig;
  runner?: AgentRunner;
  sink?: NotificationSink;
  budgetGuard?: (item: { id: string; ref: string; payload: DispatchPayload }) => string | undefined;
  extraScrubEnvKeys?: Iterable<string>;
  promptLoader?: (name: string) => string;
}): WorkflowRuntime {
  const { cfg, sink } = opts;
  if (opts.extraScrubEnvKeys) registerScrubbedEnvKeys(opts.extraScrubEnvKeys);
  registerScrubbedEnvKeys(Object.values(cfg.delivery.providers).map((p) => p.token_env ?? ""));

  const db = new WorkflowDatabase(cfg.dataDir);
  const ledger = db.ledgerPort();
  const kv = db.kvPort();
  const runner = opts.runner ?? createDefaultCliRunner(cfg);
  const dispatcher = new Dispatcher(cfg, ledger, kv, runner, { promptLoader: opts.promptLoader });
  if (opts.budgetGuard) {
    const guard = opts.budgetGuard;
    dispatcher.guard = (it) => guard({ id: it.id, ref: it.ref, payload: it.payload });
  }
  dispatcher.cardsEnabled = () => Boolean(cfg.cardsEnabled);

  const engine = new WorkflowEngine(db, {
    leaseMs: cfg.engine.lease_sec * 1000,
    tickMs: cfg.engine.tick_ms,
    retryBaseMs: cfg.engine.retry_base_ms,
    retryMaxMs: cfg.engine.retry_max_ms,
    globalLimit: { dispatch: cfg.dispatch.max_parallel },
    sink,
  });
  engine.register(dispatcher.handler());
  engine.register(createDeliveryHandler({ getConfig: () => cfg, ledger, kv, cardsEnabled: () => Boolean(cfg.cardsEnabled) }));

  db.onChange((ev) => {
    if (sink?.onLifecycle) {
      if (ev.kind === "dispatch") {
        const lce = buildDeliveryLifecycleEvent(ledger, ev.id);
        if (lce) void Promise.resolve(sink.onLifecycle(lce)).catch(() => undefined);
      } else if (ev.kind === "delivery") {
        const d = ledger.get<{ action?: string }>(ev.id);
        if (d?.payload.action !== "cleanup") {
          const lce = buildDeliveryLifecycleEvent(ledger, ev.ref);
          if (lce) void Promise.resolve(sink.onLifecycle(lce)).catch(() => undefined);
        }
      }
    }
    engine.kick();
  });

  const defs = new Map<WorkflowCommandName, WorkflowCommandDef<unknown>>();
  const registry: CommandRegistryPort = {
    register(def) {
      defs.set(def.name, def as WorkflowCommandDef<unknown>);
    },
  };
  registerDispatchCommands(registry, { getConfig: () => cfg, ledger, dispatcher, cardsEnabled: () => Boolean(cfg.cardsEnabled) });
  registerDeliveryCommands(registry, { getConfig: () => cfg, ledger, kv, cardsEnabled: () => Boolean(cfg.cardsEnabled) });

  async function execCommand(
    name: WorkflowCommandName,
    rawArgs: unknown,
    meta: { source?: string; actor?: string } = {},
  ): Promise<WorkflowCommandResult> {
    const def = defs.get(name);
    if (!def) throw new WorkflowCommandError("not_found", `未知命令：${name}`);
    const parsed = def.schema.safeParse(rawArgs ?? {});
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => i.message).join("；") || "参数校验失败";
      db.recordAudit({ source: meta.source ?? "cli", actor: meta.actor, command: name, args: rawArgs, ok: false, message: msg });
      throw new WorkflowCommandError("invalid", msg);
    }
    const target = def.target(parsed.data);
    try {
      const res = await def.run(parsed.data);
      db.recordAudit({ source: meta.source ?? "cli", actor: meta.actor, command: name, target: res.target ?? target, args: parsed.data, ok: res.ok, message: res.message });
      return res;
    } catch (e) {
      const msg = errMsg(e);
      db.recordAudit({ source: meta.source ?? "cli", actor: meta.actor, command: name, target, args: parsed.data, ok: false, message: msg });
      throw e;
    }
  }

  return {
    cfg,
    db,
    engine,
    dispatcher,
    runner,
    sink,
    execCommand,
    listCommands: () => [...defs.values()].map((d) => ({ name: d.name, title: d.title })),
    close: () => db.close(),
  };
}
