import fs from "node:fs";
import path from "node:path";
import { Cron } from "croner";
import type { App } from "../app.ts";
import { listLarkEventChecklist } from "../doctor.ts";
import type { Effect, WorkItem } from "../ledger.ts";
import type { AuditView, Health, HealthItem, JobView, Meta, SetupStatusView } from "./types.ts";

/**
 * 控制台内核只读查询（纯平台运维视图：Meta / Jobs / Health / Audit / SetupStatus）。
 * 工作上下文查询由 src/context/ 通过 app.routes 挂载；任务交付全流程在飞书与 CLI 闭环，无 Web 派单查询接口。
 */

const DAY = 86_400_000;

export function meta(app: App, version: string): Meta {
  const { cfg } = app;
  return {
    version,
    owner: { open_id: cfg.owner.open_id, timezone: cfg.owner.timezone },
    harnesses: Object.keys(cfg.harnesses),
    roles: {
      brain: cfg.roles.brain,
      reviewer: cfg.roles.reviewer,
      default_harness: cfg.roles.worker || cfg.delivery.dispatch.default_harness || cfg.roles.brain,
    },
    repos: Object.entries(cfg.delivery.dispatch.repos).map(([alias, v]) =>
      typeof v === "string" ? { alias, path: v } : { alias, path: v.path, verify: v.verify, provider: v.provider },
    ),
    providers: Object.entries(cfg.delivery.providers).map(([name, p]) => ({ name, type: p.type })),
    features: {
      cards: !!app.ext.cards && cfg.cards.enabled,
      delivery: app.daemon.hasFeature("delivery"),
      usage: !!app.ext.usage,
      settings: !!app.ext.settings,
      doctor: !!app.ext.doctor,
      context: app.daemon.hasFeature("context"),
    },
    delivery_capabilities: app.sync.deliveryCapabilities(),
    lark_web: cfg.lark_web,
  };
}

function effectSummary(e: Effect): string {
  switch (e.op) {
    case "notify":
      return `私信：${e.args.markdown.split("\n")[0].slice(0, 80)}`;
    case "card.upsert":
      return `卡片：${e.args.key}`;
    case "file.send":
      return `发送文件：${e.args.filename ?? path.basename(e.args.rel_path)}`;
    case "im.reply":
      return `以你的身份回复：${e.args.text.split("\n")[0].slice(0, 60)}`;
    case "im.send":
      return `以你的身份发送：${e.args.text.split("\n")[0].slice(0, 60)}`;
    case "pw.reply":
      return `经个人 Web 回复：${e.args.text.split("\n")[0].slice(0, 60)}`;
    case "meego.comment":
      return `Meego 评论 #${e.args.work_item_id}：${e.args.content.split("\n")[0].slice(0, 60)}`;
    case "doc.create":
      return `新建文档：${e.args.title}`;
    case "task.create_own":
      return `给自己建任务：${e.args.summary}`;
    default:
      return (e as { op: string }).op;
  }
}

export function auditViews(app: App, target?: string, limit = 50): AuditView[] {
  const merged = [...app.ledger.auditLog(limit, target), ...app.stores.auditLog(limit, target)]
    .sort((a, b) => b.at - a.at || b.id - a.id)
    .slice(0, limit);
  return merged.map((a) => ({
    id: a.id,
    at: a.at,
    source: a.source,
    command: a.command,
    target: a.target,
    ok: !!a.ok,
    message: a.message,
  }));
}

function healthItem(w: WorkItem): HealthItem {
  const p = w.payload as Record<string, unknown>;
  const summary =
    w.kind === "effect"
      ? effectSummary(w.payload as unknown as Effect)
      : w.kind === "delivery"
        ? `${String(p.action ?? "交付")} · ${String(p.message || p.dispatch_id || w.ref)}`.slice(0, 120)
        : String(p.summary ?? p.name ?? p.prompt ?? p.conv_name ?? w.ref).slice(0, 120);
  return {
    id: w.id,
    kind: w.kind as HealthItem["kind"],
    ref: w.ref,
    state: w.state,
    terminal: w.terminal,
    attempts: w.attempts,
    next_at: w.next_at,
    error: w.error,
    summary,
    updated: w.updated,
    acknowledged: w.outcome === "acknowledged",
  };
}

/** 内核健康页呈现平台队列（event / effect / job / chat / delivery）的失败重试、常驻心跳与守卫日志，绝不暴露业务派单列表。 */
export function health(app: App): Health {
  const { ledger, store, cfg, stores } = app;
  const kinds = ["event", "effect", "job", "chat", "delivery"] as const;
  const since = Date.now() - 14 * DAY;
  const retryingMap = new Map<string, WorkItem>();
  for (const w of [...kinds.flatMap((k) => ledger.active(k)), ...stores.healthActive()]) {
    if (w.attempts > 1 || !!w.error) retryingMap.set(w.id, w);
  }
  const retrying = [...retryingMap.values()].sort((a, b) => b.updated - a.updated).map(healthItem);
  const failedMap = new Map<string, WorkItem>();
  for (const w of [
    ...ledger.list({ kinds: [...kinds], states: ["dead", "errored"], limit: 200 }).filter((x) => x.updated > since),
    ...stores.healthFailed(since, 200),
  ]) {
    failedMap.set(w.id, w);
  }
  const failed = [...failedMap.values()]
    .sort((a, b) => b.updated - a.updated)
    .slice(0, 200)
    .map(healthItem);
  const hb = store.get("daemon.heartbeat");
  const [owner, at] = hb ? hb.split("|") : [null, null];
  let guard: Health["guard"] = [];
  const gl = path.join(cfg.dataDir, "logs", "guard.log");
  if (fs.existsSync(gl)) {
    const text = fs.readFileSync(gl, "utf8");
    guard = text
      .trim()
      .split("\n")
      .slice(-50)
      .reverse()
      .flatMap((l) => {
        try {
          const j = JSON.parse(l);
          return [{ at: j.t, profile: j.profile, allow: !!j.allow, reason: j.reason, argv: j.argv ?? [] }];
        } catch {
          return [];
        }
      });
  }
  return { daemon: { owner: owner ?? null, last_heartbeat: at ? Number(at) : null }, retrying, failed, guard };
}

export function jobs(app: App): JobView[] {
  return Object.entries(app.cfg.jobs).map(([name, j]) => {
    let next: number | null = null;
    try {
      next = new Cron(j.cron, { timezone: app.cfg.owner.timezone, paused: true }).nextRun()?.getTime() ?? null;
    } catch {
      next = null;
    }
    const last = app.ledger.list<{ result?: string }>({ kinds: ["job"], ref: name, limit: 1 })[0];
    return {
      name,
      cron: j.cron,
      prompt: j.prompt,
      harness: j.harness ?? app.cfg.roles.brain,
      notify: j.notify,
      next_run: next,
      last: last ? { id: last.id, state: last.state, updated: last.updated, result: last.payload.result ?? "", error: last.error } : null,
    };
  });
}

function parseTimestamp(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** 就绪清单轻量实时视图（纯内存与 SQLite 查询，<1ms，不触发重型 doctor 外部探测）。 */
export function setupStatus(app: App): SetupStatusView {
  const sentAt = parseTimestamp(app.store.get("setup.handshake.sent_at"));
  const verifiedAt = parseTimestamp(app.store.get("setup.handshake.verified_at"));
  const lastNonce = app.store.get("setup.handshake.nonce") ?? "";
  const verifiedNonce = app.store.get("setup.handshake.verified_nonce") ?? "";
  const rawMode = app.store.get("setup.handshake.mode");
  const mode: SetupStatusView["handshake"]["mode"] = rawMode === "card" || rawMode === "notify" ? rawMode : "";
  const verified = Boolean(
    verifiedAt && (!lastNonce || verifiedNonce === lastNonce || (sentAt !== null && verifiedAt >= sentAt)),
  );

  const ctxStatus = app.sync.contextStatus();
  return {
    events: listLarkEventChecklist(app.cfg),
    handshake: {
      mode,
      last_sent_at: sentAt,
      last_verified_at: verifiedAt,
      last_nonce: lastNonce,
      verified,
    },
    context: {
      enabled: Boolean(app.cfg.context.enabled && ctxStatus.enabled),
      last_cycle: ctxStatus.last_cycle,
      running: ctxStatus.running,
    },
    repos_count: Object.keys(app.cfg.delivery.dispatch.repos).length,
    cards_enabled: Boolean(app.cfg.cards.enabled && app.ext.cards),
  };
}
