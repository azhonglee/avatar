import { Cron } from "croner";
import type { App } from "./app.ts";
import { VERSION } from "./app.ts";
import { notifyPaDaemonReady, watchPaParentDeath } from "./daemon.ts";
import { EventSupervisor } from "../../../packages/feishu/src/official/index.ts";
import { startServer, type ConsoleServer } from "./server/index.ts";
import { errMsg, log } from "./util.ts";
import { enqueueJob, resolveJobPrompt } from "./jobs.ts";

/**
 * 常驻进程运行器：各域 preflight + 开放平台事件长连接 + 定时任务 + 工作引擎 + 域服务 + 控制台。
 * 与 src/app.ts 拆离，确保业务域仅导入 src/app.ts（纯内核）时不会传递依赖 server/ 与 daemon/gateway。
 */
export async function runDaemon(app: App, daemonOpts: { watchParentDeath?: boolean } = {}): Promise<void> {
  const { cfg, store, ledger, engine } = app;
  await app.daemon.runPreflights();

  const guard = (name: string, fn: () => Promise<unknown>) => async () => {
    try {
      await fn();
    } catch (e) {
      log("error", `${name} 失败`, { err: errMsg(e) });
    }
  };

  engine.start();
  const subs = app.events.subscriptions();
  const eventSupervisor = new EventSupervisor(cfg, (key, id, ev) => {
    if (ledger.enqueue({ id: `event:${key}:${id}`, kind: "event", ref: key, payload: ev })) engine.kick();
  });
  eventSupervisor.start(subs);

  const opts = { timezone: cfg.owner.timezone, protect: true };
  const slot = (c: Cron) => (c.currentRun() ?? new Date()).toISOString().slice(0, 16);
  const crons = [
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
  const domainServices = app.daemon.startServices();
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
      clearInterval(heartbeat);
      await Promise.allSettled([
        ...domainServices.map((s) => Promise.resolve(s.stop())),
        server?.close(),
        eventSupervisor.stop(),
        engine.stop(),
      ]);
      await app.daemon.runShutdowns();
      resolve();
    };

    process.once("SIGTERM", onSigTerm);
    process.once("SIGINT", onSigInt);

    if (daemonOpts.watchParentDeath) {
      stopWatchingParent = watchPaParentDeath(onParentExit);
    }
  });
}
