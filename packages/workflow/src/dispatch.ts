import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { buildDispatchPatchAttachment, buildOverflowCheckEffects, readDispatchDiffStat } from "./attachments.ts";
import { resolveRepoSpec } from "./config.ts";
import { errMsg, loadWorkflowPrompt, log, render, runProcess, truncate } from "./core/util.ts";
import {
  wfCheckpoint,
  wfNotify,
  wfSendFile,
  type AcpxSessionRef,
  type AgentRunner,
  type NotifyKind,
  type SourceRef,
  type WorkflowConfig,
  type WorkflowCtx,
  type WorkflowEffect,
  type WorkflowHandler,
  type WorkflowKvPort,
  type WorkflowLedgerPort,
  type WorkflowPatch,
  type WorkflowWorkItem,
} from "./types.ts";

export interface DispatchTask {
  guid: string;
  summary: string;
  description: string;
}

/** 从派单 ref（如 local:abcd1234 / ctx:itm_xxx / 旧 guid）提取安全的短目录/分支名片段 */
export function dispatchShortId(ref: string): string {
  const stripped = ref.replace(/^(?:local|ctx):/, "");
  const clean = stripped.replace(/[^A-Za-z0-9_-]+/g, "").slice(0, 12);
  return clean || "task";
}

// ───────────────────────── 纯函数：解析与决策（单元测试覆盖） ─────────────────────────

/** 剥离描述中的不可信外部背景 / 引用 / 模型输出区块，防止其中的 repo:/harness: 行劫持工作区或执行者。 */
function stripUntrustedBlocks(desc: string): string {
  return desc.replace(
    /<(recent_messages|quoted_message|untrusted_context)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi,
    "",
  );
}

/** 从任务标题前缀 `[codex]` 或描述（排除不可信背景块）里的 `harness: codex` 行解析执行者。 */
export function parseHarness(t: Pick<DispatchTask, "summary" | "description">, known: string[]): string | undefined {
  const safeDesc = stripUntrustedBlocks(t.description);
  const m = t.summary.match(/^\s*\[([\w-]+)\]/) ?? safeDesc.match(/^\s*harness\s*[:：]\s*([\w-]+)\s*$/im);
  return m && known.includes(m[1]) ? m[1] : undefined;
}

/** 描述（排除不可信背景块）里的 `repo: 别名或路径` 行。 */
export function parseRepo(t: Pick<DispatchTask, "description">): string | undefined {
  return stripUntrustedBlocks(t.description).match(/^\s*repo\s*[:：]\s*(\S+)\s*$/im)?.[1];
}

/** 交叉审查必须换一个 harness：执行者正好是 reviewer 时改由 brain 审；都相同则没有审查者。 */
export function pickReviewer(roles: { brain: string; reviewer: string }, worker: string): string {
  if (!roles.reviewer) return "";
  if (roles.reviewer !== worker) return roles.reviewer;
  return roles.brain !== worker ? roles.brain : "";
}

const Review = z.object({
  verdict: z.preprocess((v) => (typeof v === "string" ? v.trim().toLowerCase() : v), z.enum(["approve", "changes"])),
  summary: z.string().default(""),
  issues: z
    .array(
      z.object({
        severity: z.string().default(""),
        location: z.string().default(""),
        problem: z.string().default(""),
        suggestion: z.string().default(""),
      }),
    )
    .default([]),
});
export type Review = z.infer<typeof Review>;

/**
 * 解析审查结论。优先取回复里最后一个合法的 JSON 对象（prompts/review.md 要求的格式）；
 * 兼容旧格式时只认最后一个非空行的 `VERDICT: APPROVE|CHANGES`——正文里提到这个字样不算数。
 * 解析不出来返回 undefined：这是审查器故障，不是打回。
 */
export function parseReview(text: string): Review | undefined {
  const candidates = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]).reverse();
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));
  for (const c of candidates) {
    try {
      const r = Review.safeParse(JSON.parse(c));
      if (r.success) return r.data;
    } catch {
      // 不是 JSON，继续试下一个
    }
  }
  const lastLine = text.trim().split("\n").map((s) => s.trim()).filter(Boolean).at(-1) ?? "";
  const m = lastLine.match(/^VERDICT\s*[:：]\s*(APPROVE|CHANGES)$/i);
  return m ? { verdict: m[1].toLowerCase() as Review["verdict"], summary: text.trim(), issues: [] } : undefined;
}

export interface CheckResult {
  kind: "command" | "review";
  name: string;
  status: "pass" | "fail" | "error";
  detail: string;
}

export type Next = "accept" | "rework" | "needs_human" | "unverified";
export type Reason = "passed" | "checks_failed" | "rejected" | "verifier_error" | "unverified";

/**
 * 验收关卡：本轮校验结果 → 下一步。
 *   校验器故障        → 需人工介入（故障 ≠ 打回，不消耗返工轮次）
 *   有校验不通过      → 还有返工轮次就返工，否则需人工介入
 *   没有任何校验      → 按 on_unverified 策略：需人工介入，或标为“未验证”进待验收
 *   全部通过          → 通过
 */
export function decideRound(
  round: number,
  maxRounds: number,
  checks: CheckResult[],
  onUnverified: "needs_human" | "review",
): { next: Next; reason: Reason } {
  if (checks.some((c) => c.status === "error")) return { next: "needs_human", reason: "verifier_error" };
  if (checks.some((c) => c.status === "fail"))
    return round < maxRounds ? { next: "rework", reason: "checks_failed" } : { next: "needs_human", reason: "rejected" };
  if (!checks.length) return onUnverified === "review" ? { next: "unverified", reason: "unverified" } : { next: "needs_human", reason: "unverified" };
  return { next: "accept", reason: "passed" };
}

// ───────────────────────── 状态机 ─────────────────────────

export interface DispatchPayload {
  guid: string;
  summary: string;
  description: string;
  harness: string;
  reviewer: string;
  verify: string;
  cwd: string;
  branch: string;
  base: string;
  round: number;
  maxRounds: number;
  /** 每轮开始时的 git 提交：崩溃后重跑这一轮前先回到这里，保证起点确定 */
  checkpoints: Record<string, string>;
  report: string;
  feedback: string;
  history: { round: number; checks: CheckResult[] }[];
  /** 终态采集的 git diff --stat 摘要（供飞书自包含验收卡片同步渲染） */
  diff_stat?: string;
  /** 终态自动随卡片发往私聊的附件文件名清单（如 .patch / -review.md / -verify.txt） */
  attachments?: string[];
  /** 显式指定的仓库别名或路径（优先于 description 正则解析，防不可信文本劫持） */
  repo_override?: string;
  /** 重新派单时指定的执行者（覆盖标题前缀 / 默认执行者） */
  harness_override?: string;
  /** 重新派单（带意见返工）时，第一轮就带上的意见 */
  initial_feedback?: string;
  /** 由哪一项派单重新派出（返工 / 换执行者 / 重试） */
  redispatch_of?: string;
  /** 跨领域来源引用（例如来自工作上下文事项委托） */
  source_ref?: SourceRef;
  /** 任务类型：general（/do 通用任务）| dev（/dev 开发交付任务） */
  task_kind?: "general" | "dev";
  /** 来源对话会话元数据（便于在派单卡片上标注来源群/私聊） */
  source_chat?: { entry: "bot" | "pw" | "cli"; chat_id: string; conv_name?: string; message_id?: string };
  /** 事务内单调递增修订号（源自 kv['delivery.rev']，防反向同步乱序覆盖） */
  delivery_rev?: number;
  /**
   * 实验（delivery.dispatch.worker_session）：执行者的 acpx 具名持久会话。返工轮次续接同一会话（执行者保留上一轮上下文）；
   * `inflight` 在发出提示词前先落库，重入时仍为 true 说明上次被中断或失败且未确认关闭，此时先退役旧会话（取消 + 关闭）
   * 再换新会话，因为工作区会被 reset 回本轮检查点，旧会话的记忆与工作区已不一致。终态仍带着 inflight 会话（无法确认已停止）
   * 时，重新派单 / 同 ref 新派单会继承它，在碰同一个工作区之前先退役。
   */
  worker_session?: WorkerSession;
}

/** 执行者会话：acpx 会话身份（定位选择器 + 续接指纹）+ 进度标记。 */
export interface WorkerSession extends AcpxSessionRef {
  /** 已成功完成的轮数（>0 时本轮按续接提示词发送） */
  turns: number;
  inflight: boolean;
}

/**
 * 上一轮留下的（空闲）执行者会话能否在本轮续接：开关仍开着，工作目录、agent 选择器与续接指纹（--model、extraArgs）
 * 与建会话时完全一致。否则续接轮会按当前配置悄悄另建会话，而退役仍按记录的旧身份执行、找错对象。
 */
export function idleWorkerSessionReusable(
  ws: WorkerSession,
  cur: { useSession: boolean; cwd: string; ref?: Pick<AcpxSessionRef, "selector" | "fingerprint"> },
): boolean {
  if (!cur.useSession || !cur.ref || ws.cwd !== cur.cwd) return false;
  return JSON.stringify(ws.selector) === JSON.stringify(cur.ref.selector) && JSON.stringify(ws.fingerprint) === JSON.stringify(cur.ref.fingerprint);
}

const releasedKey = (name: string) => `dispatch.worker_session_released.${name}`;

/** 主人已人工确认该执行者会话已结束（经 dispatch.release_session 命令登记），不再继承、不再要求退役成功。 */
export function workerSessionReleased(store: Pick<WorkflowKvPort, "get">, name: string): boolean {
  return !!store.get(releasedKey(name));
}

/** 上一项派单终态时仍带着无法确认已停止的执行者会话：新派单（同 ref、同工作区）继承它，动工作区前先退役。 */
function inheritUnretiredSession(last: WorkflowWorkItem<DispatchPayload> | undefined, store: Pick<WorkflowKvPort, "get">): Pick<DispatchPayload, "worker_session"> {
  const ws = last?.payload?.worker_session;
  return ws?.inflight && !workerSessionReleased(store, ws.name) ? { worker_session: ws } : {};
}

function unretiredSessionText(name: string, id: string, cliPrefix: "pa" | "workflow" = "pa"): string {
  const hint =
    cliPrefix === "workflow"
      ? `执行 workflow release-session ${id}`
      : `在卡片点「已确认会话已结束」或执行 pa command dispatch.release_session '{"id":"${id}"}'`;
  return (
    `无法确认执行者会话 ${name} 已停止（acpx sessions close 未成功），为避免旧执行者与新一轮同时改动工作区，未继续执行。` +
    `重试前会先再次尝试关闭它；若一直无法关闭，请人工确认该会话的 acpx 进程已结束后，${hint}，再重试`
  );
}

/** 生成执行者会话名：派单短 ID + 随机后缀（同一 worktree 重派或换会话时不与已关闭的旧会话记录重名）。 */
export function newWorkerSessionName(guid: string): string {
  return `pa-${dispatchShortId(guid)}-${randomUUID().replace(/-/g, "").slice(0, 6)}`;
}

/** 在当前 SQLite 事务内原子递增并返回 `delivery.rev` 单调修订号。 */
export function nextWorkflowDeliveryRevInTx(kv: Pick<WorkflowKvPort, "nextDeliveryRevInTx">): number {
  return kv.nextDeliveryRevInTx();
}

type Item = WorkflowWorkItem<DispatchPayload>;

/**
 * 派单状态机（通道无关 Headless 核心）：
 *   queued → executing(第 n 轮) → verifying(第 n 轮) → [executing(n+1) | 终态]
 *   终态：accepted（通过）/ unverified（未验证）/ needs_human（需人工介入）/ errored（执行出错）/ cancelled（已取消）
 *
 * 每一步结束都经 ledger.transition 持久化；崩溃后从当前状态与检查点继续。
 */
export class Dispatcher {
  private readonly readCfg: () => WorkflowConfig;
  ledger: WorkflowLedgerPort;
  store: WorkflowKvPort;
  runner: AgentRunner;
  promptLoader: (name: string) => string;
  /**
   * 每次运行 harness 之前调用：返回非空字符串表示不能继续（如超出预算），派单收尾为“需人工介入”。
   */
  guard?: (it: WorkflowWorkItem<DispatchPayload>) => string | undefined;
  /** 可选：判断交互卡片服务是否已启动且启用，避免热切换时漏通知或重复通知。 */
  cardsEnabled?: () => boolean;

  constructor(
    cfg: WorkflowConfig | (() => WorkflowConfig),
    ledger: WorkflowLedgerPort,
    store: WorkflowKvPort,
    runner: AgentRunner,
    opts: { promptLoader?: (name: string) => string } = {},
  ) {
    this.readCfg = typeof cfg === "function" ? cfg : () => cfg;
    this.ledger = ledger;
    this.store = store;
    this.runner = runner;
    this.promptLoader = opts.promptLoader ?? loadWorkflowPrompt;
  }

  get cfg(): WorkflowConfig {
    return this.readCfg();
  }

  /**
   * 强幂等创建本地派单：在同一事务内检查活跃派单并递增单调修订号（受 work_one_active_dispatch 部分唯一索引兜底）。
   * 同一 ref 已有未终结派单时直接返回 `{ id, reused: true }`，绝不重复建单。
   */
  createIdempotent(o: {
    summary: string;
    description?: string;
    harness?: string;
    repo?: string;
    ref?: string;
    source_ref?: SourceRef;
    task_kind?: "general" | "dev";
    source_chat?: DispatchPayload["source_chat"];
  }): { id: string; reused: boolean } {
    const ref = o.ref?.trim() || `local:${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const summary = `${o.harness ? `[${o.harness}] ` : ""}${o.summary.trim()}`;
    const repoClean = o.repo?.trim() || "";
    const description = [repoClean ? `repo: ${repoClean}` : "", o.description?.trim() ?? ""].filter(Boolean).join("\n");
    const res = this.ledger.tx(() => {
      const existing = this.ledger.latest<DispatchPayload>("dispatch", ref);
      if (existing && !existing.terminal) return { id: existing.id, reused: true };
      const rev = this.store.nextDeliveryRevInTx();
      let id = `dispatch:${ref}:${Date.now()}`;
      if (this.ledger.get(id)) id = `${id}-${randomUUID().slice(0, 4)}`;
      const added = this.ledger.enqueueInTx({
        id,
        kind: "dispatch",
        ref,
        state: "queued",
        payload: {
          guid: ref,
          summary,
          description,
          ...(repoClean ? { repo_override: repoClean } : {}),
          harness_override: o.harness || undefined,
          ...(o.source_ref ? { source_ref: o.source_ref } : {}),
          ...(o.task_kind ? { task_kind: o.task_kind } : {}),
          ...(o.source_chat ? { source_chat: o.source_chat } : {}),
          ...inheritUnretiredSession(existing, this.store),
          delivery_rev: rev,
        },
      });
      if (!added) {
        const active = this.ledger.latest<DispatchPayload>("dispatch", ref);
        if (active) return { id: active.id, reused: true };
        throw new Error("派单入队失败");
      }
      return { id, reused: false };
    });
    if (!res.reused) {
      this.ledger.notifyChanged(res.id);
      log("info", "新派单入队", { task: summary, ref, id: res.id });
    }
    return res;
  }

  /**
   * 创建本地派单并入队账本（无飞书任务看板依赖）。
   * 若传入固定 ref（如 ctx:<item_id>），同一 ref 已有未终结派单时直接返回该活跃派单 ID（幂等）。
   */
  create(o: {
    summary: string;
    description?: string;
    harness?: string;
    repo?: string;
    ref?: string;
    source_ref?: SourceRef;
    task_kind?: "general" | "dev";
    source_chat?: DispatchPayload["source_chat"];
  }): string {
    return this.createIdempotent(o).id;
  }

  /**
   * 重新派单（返工 / 换执行者 / 重试）：新建一项派单并在同一个 worktree 分支上继续。
   * 已有未终结派单时抛错（同一任务 ref 至多一项）。
   */
  redispatch(ref: string, o: { reason: string; feedback?: string; harness?: string; from?: string }): string {
    const id = this.ledger.tx(() => {
      const last = this.ledger.latest<DispatchPayload>("dispatch", ref);
      if (last && !last.terminal) throw new Error("该任务已有进行中的派单，请先取消或等它结束");
      const rev = this.store.nextDeliveryRevInTx();
      let nextId = `dispatch:${ref}:${Date.now()}`;
      if (this.ledger.get(nextId)) nextId = `${nextId}-${randomUUID().slice(0, 4)}`;
      const p = last?.payload;
      const payload: Partial<DispatchPayload> = {
        guid: ref,
        summary: p?.summary ?? "",
        description: p?.description ?? "",
        harness_override: o.harness,
        initial_feedback: o.feedback,
        redispatch_of: o.from ?? last?.id,
        ...(p?.repo_override ? { repo_override: p.repo_override } : {}),
        ...(p?.source_ref ? { source_ref: p.source_ref } : {}),
        ...(p?.task_kind ? { task_kind: p.task_kind } : {}),
        ...(p?.source_chat ? { source_chat: p.source_chat } : {}),
        ...inheritUnretiredSession(last, this.store),
        delivery_rev: rev,
      };
      const added = this.ledger.enqueueInTx({ id: nextId, kind: "dispatch", ref, state: "queued", payload });
      if (!added) throw new Error("该任务已有进行中的派单");
      return nextId;
    });
    this.ledger.notifyChanged(id);
    log("info", "重新派单", { task: ref, reason: o.reason, harness: o.harness, id });
    return id;
  }

  /**
   * 主人人工确认某项终态派单记录的执行者会话已结束（acpx 进程已不在、不会再改工作区）后登记：重试 / 同 ref 新派单不再继承它，
   * 已继承它的派单重入时也不再要求退役成功。只经 dispatch.release_session 命令调用（审计 + 卡片二次确认）。
   */
  releaseWorkerSession(w: WorkflowWorkItem<DispatchPayload>): string {
    const ws = w.payload.worker_session;
    if (!ws?.inflight) throw new Error("该派单没有未确认停止的执行者会话");
    this.store.set(releasedKey(ws.name), String(Date.now()));
    this.ledger.notifyChanged(w.id);
    log("warn", "主人确认执行者会话已结束", { task: w.payload.summary, session: ws.name, id: w.id });
    return ws.name;
  }

  handler(): WorkflowHandler<DispatchPayload> {
    return {
      kind: "dispatch",
      concurrency: this.cfg.dispatch.max_parallel,
      maxAttempts: this.cfg.dispatch.max_attempts,
      run: (item, ctx) => this.advance(item, ctx),
      beforeExhausted: async (item) => {
        if (!item.payload.worker_session) return;
        const r = await this.retireWorkerSession(item.payload);
        if (r?.closed) this.ledger.transition(item, { payload: { ...item.payload, worker_session: undefined } });
      },
      onExhausted: (item, err) => this.exhaustedPatch(item, err),
    };
  }

  private exhaustedPatch(item: Item, err: string): { patch: WorkflowPatch<DispatchPayload>; effects: WorkflowEffect[] } {
    const ws = item.payload.worker_session;
    // beforeExhausted 未能确认关闭仍在执行的会话：如实落 session_unretired，并把会话名写进错误与通知
    const cliPrefix = this.cfg.cliPrefix === "workflow" ? "workflow" : "pa";
    const unretired = ws?.inflight ? unretiredSessionText(ws.name, item.id, cliPrefix) : "";
    const error = unretired ? `${unretired}\n最后的错误：${err}` : undefined;
    return {
      patch: {
        state: "errored",
        outcome: "errored",
        reason: unretired ? "session_unretired" : "errored",
        ...(error ? { error } : {}),
        payload: { ...item.payload, delivery_rev: this.store.nextDeliveryRevInTx() },
      },
      effects: this.fallbackNotify(
        `❌ 派单执行出错：${item.payload.summary || item.id}\nID：\`${item.id}\`\n${unretired ? `${unretired}\n` : ""}错误：${truncate(err, 400)}`,
        "failure",
      ),
    };
  }

  /**
   * 退役派单记录的执行者会话（取消在跑提示词 + 关闭）。无会话返回 undefined；
   * 会话身份无法还原（数据损坏）时按未确认关闭返回，交由调用方 fail-closed。绝不抛错。
   */
  private async retireWorkerSession(
    p: Pick<DispatchPayload, "worker_session" | "summary">,
  ): Promise<{ cancelled: boolean; closed: boolean } | undefined> {
    const ws = p.worker_session;
    if (!ws) return undefined;
    const ref = this.runner.parseNamedSession ? this.runner.parseNamedSession(ws) : undefined;
    if (!ref || !this.runner.retireSession) {
      log("error", "执行者会话记录不完整或 runner 不支持退役，无法确认停止", { task: p.summary, session: ws.name });
      return { cancelled: false, closed: false };
    }
    try {
      const r = await this.runner.retireSession(ref);
      log(r.cancelled || r.closed ? "info" : "warn", "退役执行者会话", { task: p.summary, session: ref.name, ...r });
      return r;
    } catch (e) {
      log("warn", "退役执行者会话异常", { task: p.summary, session: ref.name, err: errMsg(e) });
      return { cancelled: false, closed: false };
    }
  }

  /**
   * 重入时（上次提示词被中断、失败或进程被强杀，或继承自上一项派单）先退役仍标记 inflight 的旧会话，再允许任何后续动作
   * （准备工作区、回检查点 reset、换新会话重跑，或因取消/预算直接落终态）。旧会话由脱离的 acpx owner 执行，结束我们的
   * 进程组并不能让它停手，而 acpx 的 cancel 只是协作式请求（会话不存在时也以 0 退出），能确认停止的只有 sessions close。
   * 因此这里 fail-closed：close 未确认（失败 / 超时）时抛错交给引擎退避重试，绝不在旧执行者可能仍在写的工作区上 reset
   * 或另起执行者。已取消或已是最后一次尝试时直接落 errored(session_unretired)（不再交给引擎重领 / 耗尽后重复退役），
   * 会话名写进错误与通知，由主人人工核实；之后的重新派单会继承该会话并再次先退役。
   */
  private async retireStaleWorkerSession(it: Item, ctx: WorkflowCtx): Promise<Item> {
    const ws = it.payload.worker_session;
    if (!ws?.inflight) return it;
    if (workerSessionReleased(this.store, ws.name)) {
      log("warn", "执行者会话已由主人人工确认结束，不再退役", { task: it.payload.summary, session: ws.name });
      return this.ledger.transition(it, { payload: { ...it.payload, worker_session: undefined } });
    }
    const r = await this.retireWorkerSession(it.payload);
    if (r && !r.closed) {
      const why = unretiredSessionText(ws.name, it.id, this.cfg.cliPrefix === "workflow" ? "workflow" : "pa");
      // 已取消的派单：引擎对“已取消 + 中止”的失败会退回尝试次数并立即重领，抛错会无限循环且永不落终态。
      // 最后一次尝试：与引擎判定耗尽用同一个上限（注册时的值），避免热改配置后两处不一致。
      const maxAttempts = ctx.maxAttempts ?? this.cfg.dispatch.max_attempts;
      if (this.ledger.isCancelled(it.id) || ctx.attempt >= maxAttempts) {
        this.finish(it, "errored", "session_unretired", [], { ...it.payload, feedback: why }, why);
        return this.ledger.get<DispatchPayload>(it.id)!;
      }
      throw new Error(why);
    }
    log("info", "已退役上次被中断的执行者会话", { task: it.payload.summary, session: ws.name, ...r });
    return this.ledger.transition(it, { payload: { ...it.payload, worker_session: undefined } });
  }

  /** cards.enabled=false（或卡片服务未注册）时以普通私信（notify）承接派单关键节点反馈；开启卡片时交由派单卡片原地刷新不重复刷屏。 */
  private fallbackNotify(markdown: string, kind: NotifyKind): WorkflowEffect[] {
    const cardsOn = this.cardsEnabled ? this.cardsEnabled() : Boolean(this.cfg.cardsEnabled);
    return cardsOn ? [] : [wfNotify(markdown, kind)];
  }

  private formatTerminalFallbackNotify(it: Item, state: string, reason: string, p: DispatchPayload): string {
    const labelMap: Record<string, string> = {
      accepted: "✅ 派单通过验收（待交付）",
      unverified: "⚠️ 派单已完成（未验证）",
      needs_human: "🚨 派单需人工介入",
      cancelled: "⏹️ 派单已取消",
      errored: "❌ 派单执行出错",
    };
    const header = labelMap[state] ?? `派单结束（${state}）`;
    const lines = [`${header}：${p.summary || it.id}`, `ID：\`${it.id}\`${p.harness ? ` · 执行者：\`${p.harness}\`` : ""}${p.branch ? ` · 分支：\`${p.branch}\`` : ""}`];
    if (reason && reason !== "passed") lines.push(`原因：${reason}`);
    if (p.feedback && (state === "needs_human" || reason === "session_unretired")) lines.push(`说明：${truncate(p.feedback.trim(), 400)}`);
    if (p.diff_stat) lines.push(`改动概览：\n\`\`\`\n${truncate(p.diff_stat.trim(), 800)}\n\`\`\``);
    if (p.branch && ["accepted", "unverified", "needs_human"].includes(state)) {
      const reviewCmd =
        this.cfg.cliPrefix === "workflow"
          ? `终端审阅：\`workflow diff ${it.id}\` · 合并/提 PR：\`workflow merge ${it.id}\``
          : `终端审阅：\`pa delivery diff ${it.id}\` · 合并/提 PR：\`pa command delivery.merge_local '{"id":"${it.id}"}'\``;
      lines.push(reviewCmd);
    }
    return lines.join("\n");
  }

  private logDir(ref: string): string {
    return path.join(this.cfg.dataDir, "runs", dispatchShortId(ref));
  }

  async advance(start: Item, ctx: WorkflowCtx): Promise<void> {
    await this.advanceSteps(start, ctx);
    // 落到终态（通过 / 需人工 / 已取消等）后关闭空闲的执行者会话；未到终态（中止、失去租约、待重试）时保留，由重入逻辑决定续接或换新。
    // session_unretired 刚刚退役失败，不立刻重复等待（会话记录保留给重新派单再退役）。
    const cur = this.ledger.get<DispatchPayload>(start.id);
    if (cur?.terminal && cur.reason !== "session_unretired" && cur.payload.worker_session) await this.retireWorkerSession(cur.payload);
  }

  private async advanceSteps(start: Item, ctx: WorkflowCtx): Promise<void> {
    let it = await this.retireStaleWorkerSession(start, ctx);
    if (it.terminal) return;
    for (;;) {
      if (this.ledger.isCancelled(it.id)) {
        this.finish(it, "cancelled", "cancelled", []);
        return;
      }
      wfCheckpoint(ctx);
      if ((it.state === "executing" || it.state === "verifying") && this.guard) {
        const why = this.guard(it);
        if (why) {
          this.finish(it, "needs_human", "budget", [], { ...it.payload, feedback: why });
          return;
        }
      }
      if (it.state === "queued") it = await this.prepare(it);
      else if (it.state === "executing") it = await this.execute(it, ctx);
      else if (it.state === "verifying") it = await this.verify(it, ctx);
      else return;
      if (it.terminal) return;
    }
  }

  private finish(it: Item, state: string, reason: string, effects: WorkflowEffect[], payload?: DispatchPayload, error?: string): void {
    const finalPayload = payload ?? it.payload;
    const notifyKind: NotifyKind = state === "errored" ? "failure" : "result";
    const allEffects = [...effects, ...this.fallbackNotify(this.formatTerminalFallbackNotify(it, state, reason, finalPayload), notifyKind)];
    this.ledger.transitionWith(it, () => ({
      patch: {
        state,
        terminal: true,
        outcome: state,
        reason,
        ...(error ? { error } : {}),
        payload: { ...finalPayload, delivery_rev: this.store.nextDeliveryRevInTx() },
      },
      effects: allEffects,
    }));
    log(state === "accepted" ? "info" : "warn", "派单结束", { task: it.payload.summary, state, reason });
  }

  /** queued：选执行者/审查者，准备工作目录。 */
  private async prepare(it: Item): Promise<Item> {
    const t: DispatchTask = {
      guid: it.payload.guid || it.ref,
      summary: it.payload.summary ?? "",
      description: it.payload.description ?? "",
    };
    const override = it.payload.harness_override && this.cfg.harnesses[it.payload.harness_override] ? it.payload.harness_override : undefined;
    const explicitHarness = override ?? parseHarness(t, Object.keys(this.cfg.harnesses));
    const harness = this.runner.resolveRoleHarness
      ? this.runner.resolveRoleHarness("worker", explicitHarness)
      : (explicitHarness || this.cfg.roles.worker || this.cfg.dispatch.default_harness || this.cfg.roles.brain);
    const reviewer = pickReviewer(this.cfg.roles, harness);
    const prev = it.payload.redispatch_of ? this.ledger.get<DispatchPayload>(it.payload.redispatch_of)?.payload : undefined;
    const ws = await this.prepareWorkspace(t, prev, it.payload.repo_override);
    fs.mkdirSync(this.logDir(t.guid), { recursive: true });
    const basePayload: DispatchPayload = {
      guid: t.guid,
      summary: t.summary,
      description: t.description,
      harness,
      reviewer,
      verify: ws.verify,
      cwd: ws.cwd,
      branch: ws.branch,
      base: ws.base,
      round: 1,
      maxRounds: 1 + this.cfg.dispatch.fix_rounds,
      checkpoints: {},
      report: "",
      feedback: it.payload.initial_feedback ?? "",
      history: [],
      ...(it.payload.repo_override ? { repo_override: it.payload.repo_override } : {}),
      harness_override: override,
      initial_feedback: it.payload.initial_feedback,
      redispatch_of: it.payload.redispatch_of,
      ...(it.payload.source_ref ? { source_ref: it.payload.source_ref } : {}),
      ...(it.payload.task_kind ? { task_kind: it.payload.task_kind } : {}),
      ...(it.payload.source_chat ? { source_chat: it.payload.source_chat } : {}),
    };
    const startEffects = this.fallbackNotify(
      `🚀 派单开始执行：${t.summary || it.id}\n执行者：\`${harness}\`${reviewer ? ` · 审查：\`${reviewer}\`` : ""}${ws.branch ? ` · 分支：\`${ws.branch}\`` : ""}\nID：\`${it.id}\``,
      "progress",
    );
    return this.ledger.transitionWith(it, () => ({
      patch: { state: "executing", payload: { ...basePayload, delivery_rev: this.store.nextDeliveryRevInTx() } },
      effects: startEffects,
    }));
  }

  /** executing：在本轮检查点上运行 worker；成功则提交本轮改动，进入 verifying。 */
  private async execute(it: Item, ctx: WorkflowCtx): Promise<Item> {
    let p = it.payload;
    const round = String(p.round);
    const wantSession = Boolean(this.cfg.dispatch.worker_session && this.runner.supportsNamedSession?.(p.harness));
    const curRef = wantSession ? this.runner.prepareNamedSession?.({ harness: p.harness, name: "probe", cwd: p.cwd }) : undefined;
    const useSession = !!curRef && Boolean(this.runner.parseNamedSession?.(curRef)) && Boolean(this.runner.retireSession);
    if (curRef && !useSession) log("warn", "执行者 harness 的 acpx 会话身份无法安全还原，本轮回退为无状态调用", { task: p.summary, harness: p.harness });
    let ws = p.worker_session;
    if (ws && !idleWorkerSessionReusable(ws, { useSession, cwd: p.cwd, ref: curRef })) {
      await this.retireWorkerSession(p);
      ws = undefined;
    }
    wfCheckpoint(ctx);
    if (p.base) {
      const cp = p.checkpoints[round];
      if (cp) {
        // 重入（崩溃 / 失败重试）：丢弃上次没跑完的半成品，回到本轮起点
        await git(p.cwd, ["reset", "--hard", cp]);
        await git(p.cwd, ["clean", "-fd"]);
        log("info", "回到本轮检查点后重跑", { task: p.summary, round: p.round, checkpoint: cp.slice(0, 8) });
      } else {
        await autoCommit(p.cwd, `pa: 第 ${round} 轮开始前的快照`);
        p = { ...p, checkpoints: { ...p.checkpoints, [round]: (await git(p.cwd, ["rev-parse", "HEAD"])).trim() } };
        it = this.ledger.transition(it, { payload: p }); // 先落检查点，再动手
      }
    }
    if (useSession) {
      if (ws) {
        ws = { ...ws, inflight: true };
      } else {
        const prepared = this.runner.prepareNamedSession?.({ harness: p.harness, name: newWorkerSessionName(p.guid), cwd: p.cwd });
        if (prepared) ws = { ...prepared, turns: 0, inflight: true };
      }
    }
    if (ws !== p.worker_session) {
      p = { ...p, worker_session: ws };
      it = this.ledger.transition(it, { payload: p }); // 先落会话名与 inflight 标记，再发提示词（崩溃后据此找到并退役它）
    }
    // 续接会话的返工轮只发审查意见：执行者仍记得任务、上一轮的思路与改动
    const prompt =
      ws && ws.turns > 0
        ? render(this.promptLoader("worker-followup.md"), {
            round,
            cwd: p.cwd,
            summary: p.summary.replace(/^\s*\[[\w-]+\]\s*/, ""),
            description: p.description,
            feedback: p.feedback || "（无）",
          })
        : render(this.promptLoader("worker.md"), {
            summary: p.summary.replace(/^\s*\[[\w-]+\]\s*/, ""),
            description:
              p.task_kind === "dev"
                ? `[开发任务 /dev：请在独立分支完成代码实现、自测校验并提交改动，等待审查与交付]\n\n${p.description}`
                : p.description,
            cwd: p.cwd,
            feedback: p.feedback || "（无）",
          });
    const logFile = path.join(this.logDir(p.guid), `worker-${round}-${ctx.attempt}.log`);
    const stepName = `worker#${round}`;
    const step = this.ledger.startStep({ work_id: it.id, name: stepName, harness: p.harness, log: logFile });
    const stepRef = ws ? this.runner.parseNamedSession?.(ws) : undefined;
    if (stepRef) this.ledger.setStepSession(step, JSON.stringify(stepRef));
    let r: Awaited<ReturnType<AgentRunner["run"]>>;
    try {
      r = await this.runner.run({
        harness: p.harness,
        role: "worker",
        prompt,
        ...(ws ? { session: { key: ws.name, mode: "named" as const } } : {}),
        cwd: p.cwd,
        tools: "write",
        requireWrite: true,
        guardMode: "agent",
        timeoutSec: this.cfg.dispatch.timeout_sec,
        logFile,
        signal: ctx.signal,
        onSpawn: (pid) => this.ledger.setStepPid(step, pid),
        stepId: step,
        workId: it.id,
        workKind: "dispatch",
        workRef: it.ref,
        workSummary: p.summary,
        stepName,
      });
    } catch (e) {
      this.ledger.endStep(step, "failed", truncate(errMsg(e), 500));
      throw e;
    }
    const report = r.text || "（无输出）";
    if (!r.ok) {
      this.ledger.endStep(step, "failed", r.aborted ? "中止" : truncate(report, 500));
      // runHarness 已在非成功结束时退役会话；确认关闭（owner 已结束）则清掉记录，重入时直接回检查点，不必再等一次退役
      if (ws && r.sessionClosed) it = this.ledger.transition(it, { payload: { ...p, worker_session: undefined } });
      wfCheckpoint(ctx);
      throw new Error(`${p.harness} 执行失败（exit ${r.exitCode}${r.timedOut ? "，超时" : ""}）：${truncate(report, 800)}`);
    }
    let checkpoints = p.checkpoints;
    if (p.base) {
      await autoCommit(p.cwd, `pa: 第 ${round} 轮（${p.harness}）`);
      // 记录本轮已提交的预期 HEAD，崩溃恢复重入 verifying 时据此识别并回滚审查者残留的提交或分支切换
      checkpoints = { ...p.checkpoints, [`verified:${round}`]: (await git(p.cwd, ["rev-parse", "HEAD"])).trim() };
    }
    this.ledger.endStep(step, "ok", truncate(report, 500));
    const worker_session = ws ? { ...ws, turns: ws.turns + 1, inflight: false } : undefined;
    return this.ledger.transitionWith(it, () => ({
      patch: { state: "verifying", payload: { ...p, checkpoints, report, worker_session, delivery_rev: this.store.nextDeliveryRevInTx() } },
    }));
  }

  /** verifying：先确保 worktree 回到本轮已提交的干净基线（防止崩溃前审查或校验残留）→ 确定性校验 → LLM 审查 → 验收关卡决定下一步。 */
  private async verify(it: Item, ctx: WorkflowCtx): Promise<Item> {
    const p = it.payload;
    const expectedHead = p.base ? p.checkpoints[`verified:${p.round}`] : undefined;
    if (p.base && expectedHead) {
      const cur = await gitWorktreeSnapshot(p.cwd);
      if (cur.head !== expectedHead || (p.branch && cur.branch !== p.branch) || cur.status !== "") {
        await rollbackReviewerMutation(p.cwd, {
          head: expectedHead,
          branch: p.branch,
          status: "",
          diff: "",
          untracked: new Set(),
        });
        log("warn", "检测到 verifying 阶段残留的工作树改动或提交，已回滚到本轮已校验提交", {
          task: p.summary,
          expectedHead: expectedHead.slice(0, 8),
          actualHead: cur.head.slice(0, 8),
          dirty: cur.status !== "",
        });
      }
    }
    const checks: CheckResult[] = [];
    if (p.verify) checks.push(await this.runVerifyCommand(it, ctx));
    // 确定性校验没过就不必再花钱审查，直接返工
    if (p.reviewer && !checks.some((c) => c.status === "fail")) checks.push(await this.runReview(it, ctx));
    wfCheckpoint(ctx);

    const d = decideRound(p.round, p.maxRounds, checks, this.cfg.acceptance.on_unverified);
    const history = [...p.history, { round: p.round, checks }];

    if (d.next === "rework") {
      const feedback = checks.filter((c) => c.status === "fail").map((c) => `### ${c.name}\n${c.detail}`).join("\n\n");
      return this.ledger.transitionWith(it, () => ({
        patch: { state: "executing", payload: { ...p, history, round: p.round + 1, feedback, delivery_rev: this.store.nextDeliveryRevInTx() } },
      }));
    }

    // 终态前采集 diff --stat 并原子生成 .patch 与超长报告文件发送副作用（同事务落库，绝不漏发）
    const diff_stat = p.base ? await readDispatchDiffStat(p.cwd, p.base) : "";
    const terminalEffects: WorkflowEffect[] = [];
    const attachments: string[] = [];
    const cliPrefix = this.cfg.cliPrefix === "workflow" ? "workflow" : "pa";
    if (p.base && p.cwd && fs.existsSync(p.cwd)) {
      const patch = await buildDispatchPatchAttachment(this.cfg.dataDir, it.id, p.cwd, p.base, "", cliPrefix);
      if (patch) {
        terminalEffects.push(wfSendFile(patch.relPath, patch.filename, "result"));
        attachments.push(patch.filename);
      }
    }
    const overflow = buildOverflowCheckEffects(this.cfg.dataDir, it.id, checks, "result", cliPrefix);
    terminalEffects.push(...overflow.effects);
    attachments.push(...overflow.filenames);

    const final: DispatchPayload = {
      ...p,
      history,
      ...(diff_stat ? { diff_stat } : {}),
      ...(attachments.length ? { attachments } : {}),
    };
    if (d.next === "accept") {
      this.finish(it, "accepted", d.reason, terminalEffects, final);
    } else if (d.next === "unverified") {
      this.finish(it, "unverified", d.reason, terminalEffects, final);
    } else {
      this.finish(it, "needs_human", d.reason, terminalEffects, final);
    }
    return this.ledger.get<DispatchPayload>(it.id)!;
  }

  private async runVerifyCommand(it: Item, ctx: WorkflowCtx): Promise<CheckResult> {
    const p = it.payload;
    const name = `校验命令 \`${p.verify}\``;
    fs.mkdirSync(this.logDir(p.guid), { recursive: true });
    const logFile = path.join(this.logDir(p.guid), `verify-${p.round}-${ctx.attempt}.log`);
    const step = this.ledger.startStep({ work_id: it.id, name: `verify#${p.round}`, log: logFile });
    try {
      const r = await runProcess("bash", ["-lc", p.verify], {
        cwd: p.cwd,
        timeoutMs: this.cfg.acceptance.verify_timeout_sec * 1000,
        group: true,
        signal: ctx.signal,
        onSpawn: (pid) => this.ledger.setStepPid(step, pid),
      });
      const out = `${r.stdout}\n${r.stderr}`.trim();
      fs.writeFileSync(logFile, `# exit=${r.code} timedOut=${r.timedOut}\n${out}`);
      wfCheckpoint(ctx);
      const ok = r.code === 0 && !r.timedOut;
      this.ledger.endStep(step, ok ? "ok" : "failed", `exit ${r.code}`);
      const detail = ok ? "通过" : `${r.timedOut ? "超时" : `退出码 ${r.code}`}，输出末尾：\n${out.slice(-8000)}`;
      return { kind: "command", name, status: ok ? "pass" : "fail", detail };
    } catch (e) {
      this.ledger.endStep(step, "failed", String(e));
      wfCheckpoint(ctx);
      return { kind: "command", name, status: "error", detail: `无法运行：${String(e)}` };
    }
  }

  /** LLM 交叉审查；审查器故障会重试，仍失败返回 error（不是 fail）。 */
  private async runReview(it: Item, ctx: WorkflowCtx): Promise<CheckResult> {
    const p = it.payload;
    const name = `${p.reviewer} 审查`;
    fs.mkdirSync(this.logDir(p.guid), { recursive: true });
    const diff = p.base ? await gitDiff(p.cwd, p.base) : "";
    let lastErr = "";
    for (let i = 0; i <= this.cfg.acceptance.review_retries; i++) {
      wfCheckpoint(ctx);
      const before = p.base ? await gitWorktreeSnapshot(p.cwd) : undefined;
      const logFile = path.join(this.logDir(p.guid), `review-${p.round}-${ctx.attempt}-${i + 1}.log`);
      const stepName = `review#${p.round}`;
      const step = this.ledger.startStep({ work_id: it.id, name: stepName, harness: p.reviewer, log: logFile });
      let rv: Awaited<ReturnType<AgentRunner["run"]>>;
      let dirtyErr = "";
      try {
        rv = await this.runner.run({
          harness: p.reviewer,
          role: "reviewer",
          prompt: render(this.promptLoader("review.md"), {
            summary: p.summary,
            description: p.description,
            report: truncate(p.report, 8000),
            diff: diff ? truncate(diff, 30000) : "（非代码任务，无 diff）",
          }),
          cwd: p.cwd,
          tools: "write",
          guardMode: "agent",
          timeoutSec: this.cfg.acceptance.review_timeout_sec,
          logFile,
          signal: ctx.signal,
          onSpawn: (pid) => this.ledger.setStepPid(step, pid),
          stepId: step,
          workId: it.id,
          workKind: "dispatch",
          workRef: it.ref,
          workSummary: p.summary,
          stepName,
        });
        if (before) {
          const after = await gitWorktreeSnapshot(p.cwd);
          if (after.branch !== before.branch || after.head !== before.head || after.status !== before.status || after.diff !== before.diff) {
            await rollbackReviewerMutation(p.cwd, before);
            dirtyErr =
              after.head !== before.head || after.branch !== before.branch
                ? `审查者修改了分支或提交历史（${before.branch || "HEAD"}@${before.head.slice(0, 8)} → ${after.branch || "HEAD"}@${(after.head || "unborn").slice(0, 8)}），已自动回滚`
                : "审查者在工作目录改动或新增了文件，已自动回滚";
          }
        }
      } catch (e) {
        if (before) {
          try {
            await rollbackReviewerMutation(p.cwd, before);
          } catch (rbErr) {
            log("error", "审查异常后回滚 worktree 失败", { task: p.summary, err: errMsg(rbErr) });
          }
        }
        this.ledger.endStep(step, "failed", truncate(errMsg(e), 500));
        throw e;
      }
      if (dirtyErr) {
        lastErr = dirtyErr;
        this.ledger.endStep(step, "failed", lastErr);
        log("warn", "审查者改动了工作树，已回滚并判为审查器故障", { task: p.summary, try: i + 1, err: lastErr });
        wfCheckpoint(ctx);
        continue;
      }
      wfCheckpoint(ctx);
      const parsed = rv.text ? parseReview(rv.text) : undefined;
      if (parsed) {
        this.ledger.endStep(step, "ok", parsed.verdict);
        return { kind: "review", name, status: parsed.verdict === "approve" ? "pass" : "fail", detail: formatReview(parsed) };
      }
      lastErr = rv.text ? `结论无法解析：${truncate(rv.text, 300)}` : `无输出（exit ${rv.exitCode}${rv.timedOut ? "，超时" : ""}）`;
      this.ledger.endStep(step, "failed", lastErr);
      log("warn", "审查器故障", { task: p.summary, try: i + 1, err: lastErr });
    }
    return { kind: "review", name, status: "error", detail: lastErr };
  }

  /** 指定了仓库就在该仓库的独立 git worktree 里干活；否则给一个独立的空工作目录。可重复调用。 */
  async prepareWorkspace(
    t: DispatchTask,
    prev?: Pick<DispatchPayload, "cwd" | "branch" | "base">,
    repoOverride?: string,
  ): Promise<{ cwd: string; branch: string; base: string; verify: string }> {
    const repoRef = repoOverride?.trim() || parseRepo(t);
    const short = dispatchShortId(t.guid);
    const isLegacyBoardRef = !t.guid.startsWith("local:") && !t.guid.startsWith("ctx:");
    const rawLegacyShort = isLegacyBoardRef ? t.guid.slice(0, 8) : "";
    const legacyShort = SAFE_SHORT_ID_RE.test(rawLegacyShort) ? rawLegacyShort : "";

    if (!repoRef) {
      const wsRoot = path.join(this.cfg.dataDir, "workspace");
      let cwd = path.join(wsRoot, short);
      const safePrevCwd = safeContainmentDir(wsRoot, prev?.cwd);
      if (safePrevCwd && fs.existsSync(safePrevCwd)) {
        cwd = safePrevCwd;
      } else if (legacyShort && legacyShort !== short) {
        const legacyDir = path.join(wsRoot, legacyShort);
        if (safeContainmentDir(wsRoot, legacyDir) && fs.existsSync(legacyDir)) cwd = legacyDir;
      }
      fs.mkdirSync(cwd, { recursive: true });
      return { cwd, branch: "", base: "", verify: "" };
    }

    const spec = resolveRepoSpec(this.cfg, repoRef);
    const wtRoot = path.join(this.cfg.dataDir, "worktrees");
    const repoCommonDir = fs.realpathSync((await git(spec.path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim());
    const branchExistsInRepo = async (b: string) =>
      SAFE_PA_BRANCH_RE.test(b) &&
      (await runProcess("git", ["-C", spec.path, "rev-parse", "--verify", "--quiet", `refs/heads/${b}`])).code === 0;
    const isWorktreeForBranch = async (dir: string, b: string) => {
      if (!dir || !fs.existsSync(dir)) return false;
      const headRef = await runProcess("git", ["-C", dir, "symbolic-ref", "--short", "-q", "HEAD"]);
      if (headRef.code !== 0 || headRef.stdout.trim() !== b) return false;
      const common = await runProcess("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
      if (common.code !== 0 || !common.stdout.trim()) return false;
      try {
        return fs.realpathSync(common.stdout.trim()) === repoCommonDir;
      } catch {
        return false;
      }
    };

    let cwd = path.join(wtRoot, short);
    let branch = `pa/${short}`;

    // 1) 重派优先沿用上次同仓库的既有分支与受控 worktree（避免旧看板派单因 shortId 长度变化切换到新分支）
    const safePrevCwd = safeContainmentDir(wtRoot, prev?.cwd);
    if (prev?.branch && SAFE_PA_BRANCH_RE.test(prev.branch) && (await branchExistsInRepo(prev.branch))) {
      branch = prev.branch;
      if (safePrevCwd && ((await isWorktreeForBranch(safePrevCwd, prev.branch)) || !fs.existsSync(safePrevCwd))) {
        cwd = safePrevCwd;
      }
    } else if (legacyShort && legacyShort !== short) {
      // 2) 兼容升级前按 guid.slice(0, 8) 建出的旧看板 worktree / 分支
      const legacyDir = safeContainmentDir(wtRoot, path.join(wtRoot, legacyShort));
      const legacyBranch = `pa/${legacyShort}`;
      if (legacyDir && (await branchExistsInRepo(legacyBranch))) {
        branch = legacyBranch;
        if ((await isWorktreeForBranch(legacyDir, legacyBranch)) || !fs.existsSync(legacyDir)) {
          cwd = legacyDir;
        }
      }
    }

    const baseKey = `worktree.${t.guid}.base`;
    if (!fs.existsSync(cwd)) {
      // 先清理已手动删除但仍登记在 .git/worktrees 的陈旧记录，避免复用既有分支时 git worktree add 失败
      await runProcess("git", ["-C", spec.path, "worktree", "prune"]);
      const head = (await git(spec.path, ["rev-parse", "HEAD"])).trim();
      const hasBranch = await branchExistsInRepo(branch);
      await git(spec.path, hasBranch ? ["worktree", "add", cwd, branch] : ["worktree", "add", "-b", branch, cwd]);
      if (!hasBranch) {
        // 全新分支自当前 HEAD 切出，必须刷新基线，防止沿用旧分支残留的陈旧 base 导致无关提交混入 diff 与审查
        this.store.set(baseKey, head);
      } else if (!this.store.get(baseKey)) {
        this.store.set(baseKey, prev?.base || head);
      }
    } else if (!this.store.get(baseKey)) {
      this.store.set(baseKey, prev?.base || (await git(cwd, ["rev-parse", "HEAD"])).trim());
    }
    const base = this.store.get(baseKey) ?? "";
    return { cwd, branch, base, verify: spec.verify ?? "" };
  }
}

const SAFE_SHORT_ID_RE = /^[A-Za-z0-9_-]+$/;
const SAFE_PA_BRANCH_RE = /^pa\/[A-Za-z0-9_-]+$/;

/** 仅接受严格落在 baseDir 内部且不经符号链接逃逸的子路径（供 prev.cwd / legacyDir 校验）。 */
function safeContainmentDir(baseDir: string, candidate?: string): string | undefined {
  if (!candidate || typeof candidate !== "string") return undefined;
  const root = path.resolve(baseDir);
  const resolved = path.resolve(candidate);
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
  try {
    if (fs.lstatSync(root).isSymbolicLink()) return undefined;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
  }
  const rootExists = fs.existsSync(root);
  const realRoot = rootExists ? fs.realpathSync(root) : root;
  let cur = root;
  for (const seg of rel.split(path.sep)) {
    cur = path.join(cur, seg);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
      if (rootExists && !fs.realpathSync(cur).startsWith(realRoot + path.sep)) return undefined;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") break;
      return undefined;
    }
  }
  return resolved;
}

export function formatReview(r: Review): string {
  const issues = r.issues.map((i, n) => `${n + 1}. [${i.severity || "-"}] ${i.location ? `${i.location}：` : ""}${i.problem}${i.suggestion ? `（建议：${i.suggestion}）` : ""}`);
  return [r.summary, ...issues].filter(Boolean).join("\n") || (r.verdict === "approve" ? "没有发现问题" : "需修改");
}

const GIT_ID = ["-c", "user.name=personal-agent", "-c", "user.email=personal-agent@localhost"];

async function git(cwd: string, args: string[]): Promise<string> {
  const r = await runProcess("git", ["-C", cwd, ...GIT_ID, ...args]);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} 失败：${r.stderr.trim()}`);
  return r.stdout;
}

/** 有改动就提交（含新文件）；没有改动什么都不做。 */
async function autoCommit(cwd: string, message: string): Promise<void> {
  await git(cwd, ["add", "-A"]);
  const dirty = (await runProcess("git", ["-C", cwd, "diff", "--cached", "--quiet"])).code !== 0;
  if (dirty) await git(cwd, ["commit", "-q", "--no-verify", "-m", message]);
}

/** 相对创建 worktree 时的基线（每轮结束都已自动提交，所以比较到 HEAD 即可）。 */
async function gitDiff(cwd: string, base: string): Promise<string> {
  return (await runProcess("git", ["-C", cwd, "diff", base, "HEAD"])).stdout;
}

export interface WorktreeSnapshot {
  head: string;
  branch: string;
  status: string;
  diff: string;
  untracked: Set<string>;
}

function parseUntrackedFromPorcelainZ(raw: string): Set<string> {
  const out = new Set<string>();
  const parts = raw.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    if (entry.startsWith("?? ")) {
      out.add(entry.slice(3));
    } else if (/^[RC]/.test(entry[0] ?? "") || /^[RC]/.test(entry[1] ?? "")) {
      i++;
    }
  }
  return out;
}

/** 采集 git worktree 完整快照（容忍 unborn/orphan HEAD，同时覆盖工作区、暂存区与二进制差异）。 */
export async function gitWorktreeSnapshot(cwd: string): Promise<WorktreeSnapshot> {
  const headRes = await runProcess("git", ["-C", cwd, "rev-parse", "--verify", "-q", "HEAD"]);
  const head = headRes.code === 0 ? headRes.stdout.trim() : "";
  const sym = await runProcess("git", ["-C", cwd, "symbolic-ref", "--short", "-q", "HEAD"]);
  const branch = sym.code === 0 ? sym.stdout.trim() : "";
  const status = await git(cwd, ["status", "--porcelain=v1", "-uall", "-z"]);
  let diff = "";
  if (head) {
    const workDiff = await git(cwd, ["diff", "--binary", head]);
    const cachedDiff = await git(cwd, ["diff", "--cached", "--binary", head]);
    diff = `${workDiff}\0${cachedDiff}`;
  }
  return { head, branch, status, diff, untracked: parseUntrackedFromPorcelainZ(status) };
}

/**
 * 将被审查者改动的 git worktree 原子回滚到 before 快照：
 *   - 原在具名分支上：`checkout -f -B <branch> <head>`（原分支被改名/删除也能重建，且绝不触碰审查者切走的其他分支）；
 *   - 原在 detached HEAD：`checkout -f --detach <head>`（绝不改写任何分支）；
 *   - 无前置未跟踪文件时用 `git clean -ffd`（一并清理嵌套 git 仓库）；
 *   - 存在前置未跟踪文件（如 verify 产物）时，在 checkout/reset 后重扫差集并自底向上删除新变空的父目录。
 */
export async function rollbackReviewerMutation(cwd: string, before: WorktreeSnapshot): Promise<void> {
  if (!before.head) throw new Error("无法回滚：审查前快照缺少有效 HEAD");
  if (before.branch) {
    await git(cwd, ["checkout", "-f", "-B", before.branch, before.head]);
  } else {
    await git(cwd, ["checkout", "-f", "--detach", before.head]);
  }
  if (before.untracked.size === 0) {
    await git(cwd, ["clean", "-ffd"]);
    return;
  }
  const postStatus = await git(cwd, ["status", "--porcelain=v1", "-uall", "-z"]);
  const postUntracked = parseUntrackedFromPorcelainZ(postStatus);
  const root = path.resolve(cwd);
  const candidateDirs = new Set<string>();
  for (const rel of postUntracked) {
    if (before.untracked.has(rel)) continue;
    const target = path.resolve(root, rel);
    if (!target.startsWith(`${root}${path.sep}`)) continue;
    fs.rmSync(target, { recursive: true, force: true });
    let dir = path.dirname(target);
    while (dir !== root && dir.startsWith(`${root}${path.sep}`)) {
      candidateDirs.add(dir);
      dir = path.dirname(dir);
    }
  }
  for (const dir of [...candidateDirs].sort((a, b) => b.length - a.length)) {
    try {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    } catch {
      // 目录非空或已删除，忽略
    }
  }
}
