import fs from "node:fs";
import { z } from "zod";
import { denyReason, prBody, prTitle, retentionText, type DeliveryAction, type DeliveryPayload } from "./body.ts";
import { resolveRepoSpec } from "./config.ts";
import { errMsg, log } from "./core/util.ts";
import { parseRepo, type DispatchPayload } from "./dispatch.ts";
import {
  branchExists,
  commitAll,
  currentBranch,
  diffStat,
  git,
  isAncestor,
  isClean,
  parseRemote,
  pushBranch,
  remoteDefaultBranch,
  remoteUrl,
  revParse,
  tryGit,
} from "./git.ts";
import { DeliveryError, HttpError, makeProvider, openOrReuse } from "./providers.ts";
import {
  wfNotify,
  WorkflowCommandError,
  type CommandRegistryPort,
  type DeliveryLifecycleEvent,
  type DeliveryStatus,
  type DispatchState,
  type NotifyKind,
  type ProviderCfg,
  type RepoSpec,
  type SourceRef,
  type WorkflowConfig,
  type WorkflowEffect,
  type WorkflowHandler,
  type WorkflowKvPort,
  type WorkflowLedgerPort,
  type WorkflowWorkItem,
} from "./types.ts";

const DAY = 86_400_000;
const MAX_ATTEMPTS = 3;

const ACTION_TEXT: Record<DeliveryPayload["action"], string> = {
  create_pr: "创建 PR",
  merge_local: "合并到本地分支",
  discard: "放弃",
  restore: "恢复",
  cleanup: "清理",
};

type Dispatch = WorkflowWorkItem<DispatchPayload>;
type Item = WorkflowWorkItem<DeliveryPayload>;

/** 最新一项非清理的交付工作（清理是放弃的附属动作，不改变交付状态）。 */
export function latestDelivery(ledger: Pick<WorkflowLedgerPort, "list">, dispatchId: string): Item | undefined {
  return ledger.list<DeliveryPayload>({ kinds: ["delivery"], ref: dispatchId, limit: 50 }).find((d) => d.payload.action !== "cleanup");
}

/** 派单的交付状态（由最新非清理的 delivery 工作推导）。 */
export function deliveryStatusOfLedger(ledger: Pick<WorkflowLedgerPort, "list">, dispatchId: string): { status: DeliveryStatus; url: string } {
  const d = latestDelivery(ledger, dispatchId);
  if (!d) return { status: "none", url: "" };
  if (!d.terminal) return { status: "pending", url: "" };
  if (d.state !== "done") return { status: "failed", url: "" };
  const url = d.payload.url ?? "";
  switch (d.payload.action) {
    case "create_pr":
      return { status: "pr_open", url };
    case "merge_local":
      return { status: "merged_local", url };
    case "discard":
      return { status: "discarded", url };
    default:
      return { status: "none", url };
  }
}

/** 构造供实时推送与重启对账共用的 DeliveryLifecycleEvent（单调 rev 取派单与最新交付修订号最大值）。 */
export function buildDeliveryLifecycleEvent(
  ledger: Pick<WorkflowLedgerPort, "get" | "list">,
  dispatchId: string,
): DeliveryLifecycleEvent | undefined {
  const w = ledger.get<DispatchPayload>(dispatchId);
  if (!w || w.kind !== "dispatch") return undefined;
  const d = latestDelivery(ledger, dispatchId);
  const del = deliveryStatusOfLedger(ledger, dispatchId);
  const rev = Math.max(w.payload.delivery_rev ?? 0, d?.payload.delivery_rev ?? 0) || w.seq;
  const sourceRef: SourceRef | undefined =
    w.payload.source_ref ?? (w.ref.startsWith("ctx:") ? { domain: "context", item_id: w.ref.slice(4) } : undefined);
  return {
    rev,
    dispatchId: w.id,
    ...(sourceRef ? { sourceRef } : {}),
    state: w.state as DispatchState,
    delivery: del.status,
    deliveryUrl: del.url,
    summary: (w.payload.summary ?? "").replace(/^\s*\[[\w-]+\]\s*/, "") || w.ref,
    updated: Math.max(w.updated, d?.updated ?? 0),
  };
}

function dispatchTaskUrl(cfg: WorkflowConfig, ref: string): string {
  if (!cfg.applinkHost || !ref || ref.startsWith("local:") || ref.startsWith("ctx:")) return "";
  return `https://${cfg.applinkHost}/client/todo/detail?guid=${encodeURIComponent(ref)}`;
}

function repoOf(cfg: WorkflowConfig, d: DispatchPayload): RepoSpec | undefined {
  const ref = d.repo_override?.trim() || parseRepo({ description: d.description ?? "" });
  return ref ? resolveRepoSpec(cfg, ref) : undefined;
}

/** 交付平台：仓库的 provider → delivery.default_provider → 只配置了一个时用它。 */
export function resolveProvider(cfg: Pick<WorkflowConfig, "delivery">, spec: RepoSpec): { name: string; cfg: ProviderCfg } | { error: string } {
  const all = cfg.delivery.providers;
  const names = Object.keys(all);
  const name = spec.provider || cfg.delivery.default_provider || (names.length === 1 ? names[0] : "");
  if (!name) return { error: names.length ? "没有指定交付平台：请设置 delivery.default_provider 或仓库的 provider" : "没有配置交付平台（delivery.providers）" };
  if (!all[name]) return { error: `未定义的交付平台：${name}` };
  return { name, cfg: all[name] };
}

/** 去掉文本里 URL 的账号密码（remote 地址可能内嵌令牌，git 的报错会原样带出）。 */
export function maskUrl(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^@\s/]+@/gi, "$1***@");
}

function isPermanent(e: unknown): boolean {
  return e instanceof DeliveryError || (e instanceof HttpError && e.permanent);
}

function prLabel(type: ProviderCfg["type"]): string {
  return type === "github" ? "PR" : "MR";
}

/** 扫描尚未终结且使用旧版飞书看板任务 guid 作为 ref 的遗留派单（升级后提醒手动排空/取消）。 */
export function findLegacyBoardDispatches(ledger: Pick<WorkflowLedgerPort, "active">): WorkflowWorkItem<DispatchPayload>[] {
  return ledger
    .active<DispatchPayload>("dispatch")
    .filter((w) => !!w.ref && !w.ref.startsWith("local:") && !w.ref.startsWith("ctx:"));
}

export interface DeliveryDeps {
  getConfig: () => WorkflowConfig;
  ledger: WorkflowLedgerPort;
  kv: WorkflowKvPort;
  cardsEnabled?: () => boolean;
}

/** 注册 `delivery.{create_pr, merge_local, discard, restore}` 四个交付命令。 */
export function registerDeliveryCommands(commands: CommandRegistryPort, deps: DeliveryDeps): void {
  const { ledger, kv } = deps;

  function checkTarget(cfg: WorkflowConfig, id: string, action: DeliveryAction): { w: Dispatch; status: DeliveryStatus } {
    const w = ledger.get<DispatchPayload>(id);
    if (!w || w.kind !== "dispatch") throw new WorkflowCommandError("not_found", `没有这项派单：${id}`);
    if (!w.terminal) throw new WorkflowCommandError("conflict", "派单还在进行中，结束后才能交付");
    const latest = ledger.latest("dispatch", w.ref);
    if (latest && latest.id !== w.id) throw new WorkflowCommandError("conflict", "这张卡片已经有更新的派单，请操作最新的一次");
    if (!w.payload.branch) throw new WorkflowCommandError("conflict", "这次派单没有在 git worktree 中执行（任务描述里没有 repo:），没有可交付的分支");
    const { status } = deliveryStatusOfLedger(ledger, id);
    const why = denyReason(action, w.state, status);
    if (why) throw new WorkflowCommandError("conflict", why);
    if (action !== "discard" && !fs.existsSync(w.payload.cwd)) throw new WorkflowCommandError("conflict", `worktree 已不存在：${w.payload.cwd}`);
    if (!repoOf(cfg, w.payload)) throw new WorkflowCommandError("conflict", "找不到派单所在的仓库（任务描述里的 repo:）");
    return { w, status };
  }

  function enqueue(w: Dispatch, action: DeliveryAction, extra: Partial<DeliveryPayload> = {}): string {
    const id = `delivery:${w.id}:${action}:${Date.now()}`;
    const added = ledger.tx(() => {
      const rev = kv.nextDeliveryRevInTx();
      const payload: DeliveryPayload = { action, dispatch_id: w.id, guid: w.ref || w.payload.guid || "", ...extra, delivery_rev: rev };
      return ledger.enqueueInTx({ id, kind: "delivery", ref: w.id, state: "pending", payload });
    });
    if (!added) throw new WorkflowCommandError("conflict", "操作太频繁，请稍后再试");
    ledger.notifyChanged(id);
    return id;
  }

  function pendingCleanup(dispatchId: string): Item | undefined {
    const discard = latestDelivery(ledger, dispatchId);
    if (discard?.payload.action !== "discard" || discard.state !== "done") return undefined;
    const c = discard.payload.cleanup_id ? ledger.get<DeliveryPayload>(discard.payload.cleanup_id) : undefined;
    return c && !c.terminal ? c : undefined;
  }

  const Id = z.string().min(1);

  commands.register({
    name: "delivery.create_pr",
    title: "推送分支并创建 PR / MR",
    schema: z.object({ id: Id, title: z.string().trim().max(250).optional(), draft: z.boolean().optional() }),
    target: (a) => a.id,
    run: async (a) => {
      const cfg = deps.getConfig();
      const { w } = checkTarget(cfg, a.id, "create_pr");
      const p = resolveProvider(cfg, repoOf(cfg, w.payload)!);
      if ("error" in p) throw new WorkflowCommandError("conflict", p.error);
      const draft = a.draft ?? cfg.delivery.draft_pr;
      enqueue(w, "create_pr", { title: a.title || undefined, draft, provider: p.name });
      const cardsOn = deps.cardsEnabled ? deps.cardsEnabled() : Boolean(cfg.cardsEnabled);
      return {
        ok: true,
        message: `正在推送分支并创建${draft ? "草稿 " : " "}${prLabel(p.cfg.type)}，完成后会${cardsOn ? "更新派单卡片" : cfg.cliPrefix === "workflow" ? "记录到输出通道" : "通过飞书私信通知"}`,
        target: w.id,
      };
    },
  });

  commands.register({
    name: "delivery.merge_local",
    title: "快进合并到本地分支",
    schema: z.object({ id: Id, target_branch: z.string().trim().min(1).max(200).optional() }),
    target: (a) => a.id,
    run: async (a) => {
      const cfg = deps.getConfig();
      const { w } = checkTarget(cfg, a.id, "merge_local");
      if (a.target_branch && (await tryGit(w.payload.cwd, ["check-ref-format", "--branch", a.target_branch])).code !== 0) {
        throw new WorkflowCommandError("invalid", `分支名不合法：${a.target_branch}`);
      }
      enqueue(w, "merge_local", { target_branch: a.target_branch });
      return { ok: true, message: `正在快进合并到本地分支${a.target_branch ? ` ${a.target_branch}` : ""}`, target: w.id };
    },
  });

  commands.register({
    name: "delivery.discard",
    title: "放弃（保留一段时间后清理）",
    schema: z.object({ id: Id }),
    target: (a) => a.id,
    run: async (a) => {
      const cfg = deps.getConfig();
      const { w } = checkTarget(cfg, a.id, "discard");
      enqueue(w, "discard");
      const days = cfg.delivery.discard_retention_days;
      return {
        ok: true,
        message: days ? `已放弃，worktree 与分支保留 ${days} 天，期间可以恢复` : "已放弃，worktree 与分支将立即清理",
        target: w.id,
      };
    },
  });

  commands.register({
    name: "delivery.restore",
    title: "恢复已放弃的派单",
    schema: z.object({ id: Id }),
    target: (a) => a.id,
    run: async (a) => {
      const cfg = deps.getConfig();
      const { w } = checkTarget(cfg, a.id, "restore");
      const cleanup = pendingCleanup(w.id);
      if (!cleanup) throw new WorkflowCommandError("conflict", "已超过保留期，worktree 和分支已经清理，无法恢复");
      ledger.requestCancel(cleanup.id);
      enqueue(w, "restore", { cleanup_id: cleanup.id });
      return { ok: true, message: "已恢复，可以重新创建 PR 或合并", target: w.id };
    },
  });
}

/** 构造 `kind = "delivery"` 引擎处理器（通道无关，副作用为抽象 WorkflowEffect）。 */
export function createDeliveryHandler(deps: DeliveryDeps): WorkflowHandler<DeliveryPayload> {
  const { ledger, kv } = deps;

  function loadDispatch(id: string): Dispatch {
    const w = ledger.get<DispatchPayload>(id);
    if (!w || w.kind !== "dispatch") throw new DeliveryError(`派单不存在：${id}`);
    return w;
  }

  function needWorktree(cfg: WorkflowConfig, d: DispatchPayload): RepoSpec {
    if (!d.branch || !d.cwd || !fs.existsSync(d.cwd)) throw new DeliveryError(`worktree 不存在：${d.cwd || "（无）"}`);
    const spec = repoOf(cfg, d);
    if (!spec) throw new DeliveryError("找不到派单所在的仓库（任务描述里的 repo:）");
    return spec;
  }

  const say = (cfg: WorkflowConfig, text: string, kind: NotifyKind = "result"): WorkflowEffect[] =>
    (deps.cardsEnabled ? deps.cardsEnabled() : Boolean(cfg.cardsEnabled)) ? [] : [wfNotify(text, kind)];

  function finish(item: Item, payload: DeliveryPayload, fx: WorkflowEffect[], state = "done"): void {
    ledger.transitionWith(item, () => ({
      patch: {
        state,
        terminal: true,
        outcome: state,
        payload: payload.action === "cleanup" ? payload : { ...payload, delivery_rev: kv.nextDeliveryRevInTx() },
      },
      effects: fx,
    }));
    log("info", "交付完成", { work: item.id, action: payload.action, state });
  }

  async function createPr(cfg: WorkflowConfig, item: Item): Promise<void> {
    const p = item.payload;
    const w = loadDispatch(p.dispatch_id);
    const d = w.payload;
    const spec = needWorktree(cfg, d);
    const prov = resolveProvider(cfg, spec);
    if ("error" in prov) throw new DeliveryError(prov.error);
    const raw = await remoteUrl(d.cwd, prov.cfg.remote).catch((e) => {
      throw new DeliveryError(errMsg(e));
    });
    const remote = parseRemote(raw);
    if (!remote) throw new DeliveryError(`无法从 remote ${prov.cfg.remote} 的地址识别仓库：${maskUrl(raw)}`);
    const provider = makeProvider(prov.cfg, remote, { bytedcli: cfg.bins.bytedcli });

    await commitAll(d.cwd, "pa: 交付前提交未提交的改动");
    const target = spec.target_branch || (await remoteDefaultBranch(d.cwd, prov.cfg.remote)) || (await currentBranch(spec.path)) || "main";
    if (target === d.branch) throw new DeliveryError(`目标分支与源分支相同（${target}）`);
    const pushed = await pushBranch(d.cwd, prov.cfg.remote, d.branch);
    if (!pushed.ok) {
      const msg = `推送 ${d.branch} 到 ${prov.cfg.remote} 失败：${maskUrl(pushed.message)}`;
      throw pushed.rejected ? new DeliveryError(`${msg}\n远端分支有本地没有的提交，请检查后重试。`) : new Error(msg);
    }
    const body = prBody(d, { taskUrl: dispatchTaskUrl(cfg, w.ref), dispatchId: w.id, diffStat: await diffStat(d.cwd, d.base) });
    const pr = await openOrReuse(provider, { source: d.branch, target, title: prTitle(d.summary, p.title), body, draft: !!p.draft });
    const label = prLabel(prov.cfg.type);
    const message = `已${pr.reused ? "复用已有的" : "创建"} ${label}${p.draft && !pr.reused ? "（草稿）" : ""}：${pr.url}`;
    finish(
      item,
      { ...p, provider: prov.name, url: pr.url, number: pr.number, reused: pr.reused, target_branch: target, message },
      say(cfg, `🔗 ${message}\n分支：${d.branch} → ${target}`),
    );
  }

  async function mergeLocal(cfg: WorkflowConfig, item: Item): Promise<void> {
    const p = item.payload;
    const d = loadDispatch(p.dispatch_id).payload;
    const spec = needWorktree(cfg, d);
    const repo = spec.path;
    const target = p.target_branch || spec.target_branch || (await currentBranch(repo));
    if (!target) throw new DeliveryError(`主仓库 ${repo} 处于游离 HEAD，请指定目标分支`);
    if (target === d.branch) throw new DeliveryError(`目标分支与源分支相同（${target}）`);
    if (!(await branchExists(repo, target))) throw new DeliveryError(`主仓库 ${repo} 没有本地分支 ${target}`);
    await commitAll(d.cwd, "pa: 交付前提交未提交的改动");
    const from = await revParse(repo, `refs/heads/${target}`);
    const to = await revParse(repo, `refs/heads/${d.branch}`);
    const range = `${from.slice(0, 7)}..${to.slice(0, 7)}`;
    if (from !== to) {
      if (!(await isAncestor(repo, from, to))) {
        throw new DeliveryError(
          `无法快进：${target} 上有 ${d.branch} 没有的新提交。可以改用“创建 PR”，或在 worktree（${d.cwd}）里 rebase 到 ${target} 后再合并。`,
        );
      }
      try {
        if ((await currentBranch(repo)) === target) {
          if (!(await isClean(repo))) {
            throw new DeliveryError(`主仓库 ${repo} 当前检出了 ${target} 且有未提交的改动，为避免覆盖没有合并。请先提交或暂存后重试。`);
          }
          await git(repo, ["merge", "--ff-only", "-q", `refs/heads/${d.branch}`]);
        } else {
          await git(repo, ["fetch", "-q", ".", `refs/heads/${d.branch}:refs/heads/${target}`]);
        }
      } catch (e) {
        if (e instanceof DeliveryError) throw e;
        throw new DeliveryError(`合并到 ${target} 失败：${errMsg(e)}`);
      }
    }
    const message = from === to ? `本地分支 ${target} 已包含这些改动` : `已快进合并到本地分支 ${target}（${range}）`;
    finish(item, { ...p, target_branch: target, from, to, message }, say(cfg, `✅ ${message}\n仓库：${repo}`));
  }

  async function discard(cfg: WorkflowConfig, item: Item): Promise<void> {
    const p = item.payload;
    const d = loadDispatch(p.dispatch_id).payload;
    const cleanupAt = item.created + cfg.delivery.discard_retention_days * DAY;
    const cleanupId = `delivery:${p.dispatch_id}:cleanup:${item.created}`;
    ledger.enqueue({
      id: cleanupId,
      kind: "delivery",
      ref: p.dispatch_id,
      state: "pending",
      next_at: cleanupAt,
      payload: { action: "cleanup", dispatch_id: p.dispatch_id, guid: p.guid, discard_id: item.id } satisfies DeliveryPayload,
    });
    const pr = ledger
      .list<DeliveryPayload>({ kinds: ["delivery"], ref: p.dispatch_id, limit: 50 })
      .find((x) => x.payload.action === "create_pr" && x.state === "done" && x.payload.url);
    const keep = cfg.delivery.discard_retention_days
      ? `worktree（${d.cwd}）和分支 ${d.branch} 保留到 ${retentionText(cleanupAt, cfg.timezone)}，期间可以“恢复”。`
      : `worktree 和分支 ${d.branch} 将立即清理。`;
    const prNote = pr ? `\n已创建的 PR/MR 不会自动关闭，请到平台上处理：${pr.payload.url}` : "";
    const message = `已放弃这次派单的结果。${keep}${prNote}`;
    finish(item, { ...p, cleanup_id: cleanupId, cleanup_at: cleanupAt, message }, say(cfg, `🗑️ ${message}`));
  }

  async function restore(cfg: WorkflowConfig, item: Item): Promise<void> {
    const p = item.payload;
    const d = loadDispatch(p.dispatch_id).payload;
    const c = p.cleanup_id ? ledger.get<DeliveryPayload>(p.cleanup_id) : undefined;
    if (c?.state === "done") throw new DeliveryError("已超过保留期，worktree 和分支已经清理，无法恢复");
    if (c && !c.terminal) ledger.requestCancel(c.id);
    const message = `已恢复：worktree（${d.cwd}）和分支 ${d.branch} 继续保留，可以重新创建 PR 或合并。`;
    finish(item, { ...p, message }, say(cfg, `↩️ ${message}`));
  }

  async function cleanup(cfg: WorkflowConfig, item: Item): Promise<void> {
    const p = item.payload;
    const skip = (why: string) => finish(item, { ...p, message: why }, [], "cancelled");
    if (ledger.isCancelled(item.id)) return skip("已恢复，取消清理");
    const latest = latestDelivery(ledger, p.dispatch_id);
    if (!latest || latest.id !== p.discard_id || latest.state !== "done") return skip("放弃已被撤销，不清理");
    const w = ledger.get<DispatchPayload>(p.dispatch_id);
    if (!w) return skip("派单记录已不存在");
    const newest = ledger.latest("dispatch", w.ref);
    if (newest && newest.id !== w.id) return skip("这张卡片已重新派单，worktree 继续使用，不清理");
    const d = w.payload;
    const spec = repoOf(cfg, d);
    const removed: string[] = [];
    if (spec && fs.existsSync(spec.path)) {
      if (d.cwd && fs.existsSync(d.cwd)) {
        await git(spec.path, ["worktree", "remove", "--force", d.cwd]);
        removed.push(`worktree ${d.cwd}`);
      }
      await tryGit(spec.path, ["worktree", "prune"]);
      if (d.branch.startsWith("pa/") && (await branchExists(spec.path, d.branch))) {
        await git(spec.path, ["branch", "-D", d.branch]);
        removed.push(`本地分支 ${d.branch}`);
      }
    }
    if (w.ref) kv.set(`worktree.${w.ref}.base`, "");
    const message = removed.length ? `已清理放弃的派单：删除${removed.join("、")}` : "放弃的派单没有需要清理的 worktree 或分支";
    finish(item, { ...p, message }, removed.length ? say(cfg, `🧹 ${message}`) : []);
  }

  return {
    kind: "delivery",
    concurrency: 1,
    maxAttempts: MAX_ATTEMPTS,
    async run(item) {
      const cfg = deps.getConfig();
      const p = item.payload;
      try {
        switch (p.action) {
          case "create_pr":
            return await createPr(cfg, item);
          case "merge_local":
            return await mergeLocal(cfg, item);
          case "discard":
            return await discard(cfg, item);
          case "restore":
            return await restore(cfg, item);
          case "cleanup":
            return await cleanup(cfg, item);
          default:
            throw new DeliveryError(`未知的交付动作：${String((p as { action?: unknown }).action)}`);
        }
      } catch (e) {
        if (!isPermanent(e)) throw e;
        const msg = maskUrl(errMsg(e));
        ledger.transitionWith(item, () => ({
          patch: {
            state: "errored",
            terminal: true,
            outcome: "errored",
            error: msg,
            payload: p.action === "cleanup" ? { ...p, message: msg } : { ...p, message: msg, delivery_rev: kv.nextDeliveryRevInTx() },
          },
          effects: say(cfg, `❌ ${ACTION_TEXT[p.action] ?? "交付"}失败：${msg}`, "failure"),
        }));
        log("warn", "交付失败", { work: item.id, action: p.action, err: msg });
      }
    },
    onExhausted: (item, err) => {
      const cfg = deps.getConfig();
      return {
        patch: {
          state: "errored",
          outcome: "errored",
          payload:
            item.payload.action === "cleanup"
              ? { ...item.payload, message: maskUrl(err) }
              : { ...item.payload, message: maskUrl(err), delivery_rev: kv.nextDeliveryRevInTx() },
        },
        effects: say(cfg, `❌ ${ACTION_TEXT[item.payload.action] ?? "交付"}失败（已尝试 ${MAX_ATTEMPTS} 次）：${maskUrl(err)}`, "failure"),
      };
    },
  };
}
