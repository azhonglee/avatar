/**
 * 飞书交互卡片：模板（按钮随状态、危险操作二次确认、表单字段）、回调解析与执行（只认主人、表单合并、幂等、
 * 失败私信）、去抖合并、失败告警不循环；以及用桩跑通“一次派单只有一张卡片、随状态原地更新”。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { initApp, type App } from "../src/app.ts";
import { createApp } from "../src/modules.ts";
import { getContextDb } from "../src/context/index.ts";
import { getDeliveryBot, getWorkflowDb } from "../src/delivery/index.ts";
import {
  failureCard,
  input,
  INPUT_MAX_LENGTH,
  parseAction,
  type FailureCardView,
  type RenderCtx,
} from "../../../packages/feishu/src/cards/index.ts";
import { dispatchCard, doFormCard, stageLine, type DispatchCardView } from "../../../packages/workflow/src/adapters/feishu/index.ts";
import { CardService, failureWorthy, registerCards } from "../src/cards/index.ts";
import { CommandError } from "../src/commands.ts";
import { loadConfig } from "../src/config.ts";
import type { Ctx } from "../src/engine.ts";
import type { Effect, WorkItem } from "../src/ledger.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-cards-"));
const STUB_STATE = path.join(tmp, "stub-state.json");
process.env.STUB_STATE = STUB_STATE;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ctxStub = {} as Ctx;

type J = Record<string, unknown>;
/** 递归找出满足条件的节点 */
function findAll(node: unknown, pred: (n: J) => boolean, out: J[] = []): J[] {
  if (Array.isArray(node)) node.forEach((n) => findAll(n, pred, out));
  else if (node && typeof node === "object") {
    if (pred(node as J)) out.push(node as J);
    Object.values(node).forEach((v) => findAll(v, pred, out));
  }
  return out;
}
const callbackValue = (b: J) => (b.behaviors as { type: string; value?: J }[] | undefined)?.find((x) => x.type === "callback")?.value;
const cmdButtons = (c: unknown) => findAll(c, (n) => n.tag === "button" && !!callbackValue(n) && !n.form_action_type);
const cmds = (c: unknown) => cmdButtons(c).map((b) => callbackValue(b)!.cmd);
const buttonFor = (c: unknown, cmd: string) => findAll(c, (n) => n.tag === "button" && callbackValue(n)?.cmd === cmd)[0];
const forms = (c: unknown) => findAll(c, (n) => n.tag === "form");
const text = (c: unknown) => JSON.stringify(c);

const ctx: RenderCtx = { harnesses: ["claude", "codex"], consoleBase: "http://127.0.0.1:7878", timezone: "Asia/Shanghai" };

function dview(o: Partial<DispatchCardView> = {}): DispatchCardView {
  return {
    id: "dispatch:g1:1",
    guid: "g1",
    summary: "修登录页",
    state: "executing",
    terminal: false,
    reason: "",
    error: "",
    harness: "codex",
    reviewer: "claude",
    round: 1,
    maxRounds: 2,
    attempts: 1,
    cancelRequested: false,
    elapsedMs: 125_000,
    costUsd: 0.1234,
    dispatchNo: 1,
    checks: [],
    checksRound: 0,
    branch: "pa/g1",
    delivery: "none",
    deliveryUrl: "",
    deliveryError: "",
    actions: [],
    ...o,
  };
}

// ───────── 模板 ─────────

test("派单卡片：进行中只有取消（带确认），无 Web 派单链接；阶段条、轮次、费用", () => {
  const c = dispatchCard(dview({ actions: ["dispatch.cancel"] }), ctx);
  assert.equal(c.schema, "2.0");
  assert.equal((c.header as J).template, "blue");
  assert.deepEqual(cmds(c), ["dispatch.cancel"]);
  assert.ok(buttonFor(c, "dispatch.cancel").confirm, "取消要二次确认");
  assert.deepEqual(callbackValue(buttonFor(c, "dispatch.cancel")), { cmd: "dispatch.cancel", args: { id: "dispatch:g1:1" }, card: "dispatch:g1" });
  const link = findAll(c, (n) => n.tag === "button" && (n.behaviors as { type: string }[])[0].type === "open_url").map((b) => (b.behaviors as J[])[0].default_url);
  assert.deepEqual(link, [], "自包含派单卡片不携带 Web /dispatches 链接");
  assert.equal(forms(c).length, 0);
  assert.match(text(c), /✅ 准备  →  🔄 执行  →  ⚪ 验收/);
  assert.match(text(c), /1\/2/);
  assert.match(text(c), /\$0\.12/);
  assert.match(text(c), /2 分 5 秒/);
});

test("派单卡片：通过验收后给出交付操作；合并/放弃带确认；返工表单与换执行者下拉", () => {
  const c = dispatchCard(
    dview({
      state: "accepted",
      terminal: true,
      reason: "passed",
      checks: [{ kind: "review", name: "claude 审查", status: "pass", detail: "没有发现问题" }],
      checksRound: 1,
      actions: ["dispatch.retry", "dispatch.rework", "dispatch.switch_harness", "delivery.create_pr", "delivery.merge_local", "delivery.discard"],
    }),
    ctx,
  );
  assert.equal((c.header as J).template, "green");
  assert.deepEqual(cmds(c), ["delivery.create_pr", "delivery.merge_local", "dispatch.retry", "delivery.discard"]);
  assert.equal(buttonFor(c, "delivery.create_pr").type, "primary_filled", "一主多次");
  assert.ok(buttonFor(c, "delivery.merge_local").confirm, "合并要确认");
  assert.ok(buttonFor(c, "delivery.discard").confirm, "放弃要确认");
  assert.equal(buttonFor(c, "delivery.discard").type, "danger");
  assert.ok(!buttonFor(c, "dispatch.retry").confirm);
  const [rework, sw] = forms(c);
  const input = findAll(rework, (n) => n.tag === "input")[0];
  assert.equal(input.name, "feedback");
  assert.equal(input.required, true);
  const submit = findAll(rework, (n) => n.form_action_type === "submit")[0];
  assert.equal(submit.name, "btn_rework");
  assert.deepEqual(callbackValue(submit), { cmd: "dispatch.rework", args: { id: "dispatch:g1:1" }, card: "dispatch:g1" });
  const sel = findAll(sw, (n) => n.tag === "select_static")[0];
  assert.equal(sel.name, "harness");
  assert.deepEqual((sel.options as { value: string }[]).map((o) => o.value), ["claude"], "不列当前执行者");
  assert.match(text(c), /校验全部通过/);
  assert.match(text(c), /✅ 准备  →  ✅ 执行  →  ✅ 验收/);
});

test("派单卡片：执行者会话无法确认已停止（session_unretired）时展示结论与带会话名的错误，并给出带二次确认的人工解除按钮", () => {
  const c = dispatchCard(
    dview({
      state: "errored",
      terminal: true,
      reason: "session_unretired",
      error: "无法确认执行者会话 pa-g1-abc123 已停止（acpx sessions close 未成功）",
      actions: ["dispatch.release_session", "dispatch.retry", "dispatch.rework", "dispatch.switch_harness"],
    }),
    ctx,
  );
  assert.match(text(c), /无法确认上次的执行者会话已停止/);
  assert.match(text(c), /pa-g1-abc123/);
  const btn = buttonFor(c, "dispatch.release_session");
  assert.ok(btn.confirm, "人工解除必须二次确认");
  assert.equal(btn.type, "danger");
  assert.ok(cmds(c).indexOf("dispatch.release_session") < cmds(c).indexOf("dispatch.retry"), "解除排在重试之前");
});

test("派单卡片：需介入 / 出错 / 取消的颜色与阶段；交付状态与 PR 链接；没有可执行命令时没有操作按钮", () => {
  const nh = dispatchCard(dview({ state: "needs_human", terminal: true, reason: "rejected", checks: [{ kind: "command", name: "校验命令", status: "fail", detail: "退出码 1" }], checksRound: 2 }), ctx);
  assert.equal((nh.header as J).template, "orange");
  assert.match(text(nh), /返工轮次用完/);
  assert.match(text(nh), /审查与校验详情/);
  assert.deepEqual(cmds(nh), []);
  const er = dispatchCard(dview({ state: "errored", terminal: true, reason: "errored", error: "codex 执行失败（exit 1）", checks: [] }), ctx);
  assert.equal((er.header as J).template, "red");
  assert.match(text(er), /最后的错误/);
  assert.equal(stageLine({ state: "errored", terminal: true, harness: "codex", checks: [] }), "✅ 准备  →  ❌ 执行  →  ⚪ 验收");
  assert.equal(stageLine({ state: "cancelled", terminal: true, harness: "", checks: [] }), "⏹️ 准备  →  ⚪ 执行  →  ⚪ 验收");
  const pr = dispatchCard(dview({ state: "accepted", terminal: true, reason: "passed", delivery: "pr_open", deliveryUrl: "https://github.com/x/y/pull/1", actions: ["delivery.discard"] }), ctx);
  assert.match(text(pr), /\[🔗 PR 已创建\]\(https:\/\/github.com\/x\/y\/pull\/1\)/);
  assert.ok(!text(pr).includes("在控制台查看"), "自包含派单卡片不含 Web 控制台链接");
});

function fview(o: Partial<FailureCardView> = {}): FailureCardView {
  return {
    id: "event:drive.notice.comment_add_v1:ev9",
    kind: "event",
    state: "dead",
    terminal: true,
    acknowledged: false,
    title: "飞书事件处理失败",
    detail: "文档评论",
    impact: "这条事件还没有被处理",
    error: "lark-cli 超时",
    attempts: 8,
    updated: Date.now(),
    canRetry: true,
    canAcknowledge: true,
    ...o,
  };
}

test("失败告警卡片：重试 / 忽略；忽略后、重新排队后、恢复后不再给按钮", () => {
  const c = failureCard(fview(), ctx);
  assert.equal((c.header as J).template, "red");
  assert.deepEqual(cmds(c), ["work.retry", "work.acknowledge"]);
  assert.match(text(c), /lark-cli 超时/);
  assert.equal(callbackValue(buttonFor(c, "work.retry"))!.card, "failure:event:drive.notice.comment_add_v1:ev9");
  assert.deepEqual(cmds(failureCard(fview({ acknowledged: true }), ctx)), []);
  const queued = failureCard(fview({ state: "pending", terminal: false }), ctx);
  assert.deepEqual(cmds(queued), []);
  assert.match(text(queued), /已重新排队/);
  assert.equal((failureCard(fview({ state: "done" }), ctx).header as J).template, "green");
});

test("/do 表单卡片：描述、执行者、仓库字段；提交后显示结果", () => {
  const c = doFormCard({ key: "do:om_9", harnesses: ["claude", "codex"], defaultHarness: "claude", repos: ["web", "api"] }, ctx);
  const [f] = forms(c);
  assert.deepEqual(findAll(f, (n) => n.tag === "input" || n.tag === "select_static").map((n) => n.name), ["summary", "description", "harness", "repo"]);
  assert.equal(findAll(f, (n) => n.name === "summary")[0].required, true);
  assert.deepEqual(callbackValue(findAll(f, (n) => n.form_action_type === "submit")[0]), { cmd: "dispatch.create", args: {}, card: "do:om_9" });
  const prefilled = doFormCard({ key: "do:om_9", harnesses: ["claude", "codex"], defaultHarness: "claude", repos: [], values: { summary: "修 bug", harness: "codex" } }, ctx);
  assert.equal(findAll(prefilled, (n) => n.name === "summary")[0].default_value, "修 bug");
  assert.equal(findAll(prefilled, (n) => n.name === "harness")[0].initial_option, "codex");
  const done = doFormCard({ key: "do:om_9", harnesses: [], defaultHarness: "", repos: [], submitted: { summary: "修 bug", message: "已创建派单", dispatchId: "dispatch:g:1" } }, ctx);
  assert.equal(forms(done).length, 0);
  assert.match(text(done), /dispatch:g:1/);
  assert.ok(!text(done).includes("/dispatches/"), "/do 结果卡不含 Web 派单链接");
});

test("卡片控制台链接携带签名票据：内核失败告警卡经 /login?ticket=...&next=/health 跳转，派单卡零控制台链接", () => {
  const tctx: RenderCtx = { ...ctx, consoleTicket: "1893456000000.sig_abc" };
  const openUrls = (c: unknown) =>
    findAll(c, (n) => n.tag === "button" && (n.behaviors as { type: string }[])[0]?.type === "open_url").map((b) => (b.behaviors as J[])[0].default_url as string);

  assert.deepEqual(openUrls(dispatchCard(dview(), tctx)), []);
  const f = openUrls(failureCard(fview(), tctx));
  assert.ok(f.includes("http://127.0.0.1:7878/login?ticket=1893456000000.sig_abc&next=%2Fhealth"), JSON.stringify(f));
  assert.deepEqual(openUrls(doFormCard({ key: "do:om_9", harnesses: [], defaultHarness: "", repos: [], submitted: { summary: "修 bug", message: "已创建派单", dispatchId: "dispatch:g:1" } }, tctx)), []);
});

test("input 原语：max_length 始终钳制在飞书 JSON 2.0 合法范围 1..1000", () => {
  assert.equal(INPUT_MAX_LENGTH, 1000);
  assert.equal(input("a", { placeholder: "p" }).max_length, 1000);
  assert.equal(input("a", { placeholder: "p", maxLength: 200 }).max_length, 200);
  assert.equal(input("a", { placeholder: "p", maxLength: 1000 }).max_length, 1000);
  assert.equal(input("a", { placeholder: "p", maxLength: 123.9 }).max_length, 123);
  assert.equal(input("a", { placeholder: "p", maxLength: 4000 }).max_length, 1000);
  assert.equal(input("a", { placeholder: "p", maxLength: Infinity }).max_length, 1000);
  assert.equal(input("a", { placeholder: "p", maxLength: 0 }).max_length, 1);
  assert.equal(input("a", { placeholder: "p", maxLength: -5 }).max_length, 1);
  assert.equal(input("a", { placeholder: "p", maxLength: -Infinity }).max_length, 1);
  assert.equal(input("a", { placeholder: "p", maxLength: Number.NaN }).max_length, 1000);
});

// ───────── 回调解析 ─────────

test("parseAction：只认主人；回调值与表单合并（操作对象不能被表单覆盖）；独立下拉；兜底识别表单提交；坏输入", () => {
  const value = JSON.stringify({ cmd: "dispatch.rework", args: { id: "dispatch:g1:1" }, card: "dispatch:g1" });
  const base = { event_id: "e1", operator_id: "ou_owner", action_tag: "button", action_value: value, message_id: "om_c" };
  assert.deepEqual(parseAction({ ...base, operator_id: "ou_x" }, "ou_owner"), { ok: false, reason: "操作者不是主人", actor: "ou_x" });
  assert.equal(parseAction(base, "").ok, false, "没有主人 open_id 时一律不认");
  const r = parseAction({ ...base, form_value: JSON.stringify({ feedback: "补测试", id: "dispatch:other", empty: "  ", "bad key": "x" }) }, "ou_owner");
  assert.ok(r.ok);
  assert.equal(r.cmd, "dispatch.rework");
  assert.deepEqual(r.args, { feedback: "补测试", id: "dispatch:g1:1" });
  assert.equal(r.card, "dispatch:g1");
  assert.equal(r.eventKey, "e1");
  const opt = parseAction({ ...base, action_tag: "select_static", option: "claude", action_value: { cmd: "dispatch.switch_harness", args: { id: "d" }, option_arg: "harness" } }, "ou_owner");
  assert.ok(opt.ok);
  assert.deepEqual(opt.args, { harness: "claude", id: "d" });
  const inferred = parseAction({ event_id: "e2", operator_id: "ou_owner", action_name: "btn_rework", form_value: { feedback: "x" }, message_id: "om_c" }, "ou_owner");
  assert.ok(inferred.ok && inferred.inferred && inferred.cmd === "dispatch.rework");
  assert.equal(parseAction({ ...base, action_value: "{not json" }, "ou_owner").ok, false);
  assert.equal(parseAction({ ...base, action_value: JSON.stringify({ cmd: "rm -rf /" }) }, "ou_owner").ok, false);
  const raw = parseAction({ header: { event_id: "e3" }, event: { operator: { open_id: "ou_owner" }, action: { value: { cmd: "work.retry", args: { id: "w" } }, tag: "button" }, context: { open_message_id: "om_r" } } }, "ou_owner");
  assert.ok(raw.ok && raw.cmd === "work.retry" && raw.eventKey === "e3" && raw.messageId === "om_r", "兼容原始回调结构");
  const noId = parseAction({ ...base, event_id: "", token: "" }, "ou_owner");
  assert.ok(noId.ok && noId.eventKey.length === 32, "没有 event_id/token 用内容哈希去重");
});

// ───────── 卡片服务（真实账本，不发飞书） ─────────

let app: App;
let svc: CardService;

function writeConfig(dir: string, extra: J = {}): string {
  const file = path.join(dir, "config.yaml");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      config_version: 2,
      data_dir: path.join(dir, "data"),
      bins: { lark: path.join(ROOT, "test/stubs/lark-cli"), acpx: path.join(ROOT, "test/stubs/acpx") },
      harnesses: { claude: { agent: "claude" }, codex: { agent: "codex" } },
      roles: { brain: "claude", reviewer: "codex" },
      owner: { open_id: "ou_owner" },
      delivery: { dispatch: { repos: { demo: dir } } },
      engine: { retry_base_ms: 50, retry_max_ms: 200 },
      cards: { enabled: false },
      ...extra,
    }),
  );
  return file;
}

const calls: { name: string; args: unknown; source: string; actor: string }[] = [];

before(() => {
  app = createApp(loadConfig(writeConfig(path.join(tmp, "svc"))));
  assert.equal(app.ext.cards, undefined, "cards.enabled=false 时不注册");
  app.cfg.cards.enabled = true;
  svc = registerCards(app, { debounceMs: 40 })!;
  // 假命令：测试通用 onAction 执行与失败处理
  app.commands.register({
    name: "context.item_done",
    title: "完成",
    schema: z.object({ id: z.string(), note: z.string().optional() }),
    target: (a) => a.id,
    run: async (a, c) => (calls.push({ name: "context.item_done", args: a, source: c.source, actor: c.actor }), { ok: true, message: "已完成" }),
  });
  app.commands.register({
    name: "context.item_reopen",
    title: "重新打开",
    schema: z.object({ id: z.string() }),
    target: (a) => a.id,
    run: async () => {
      throw new CommandError("conflict", "这项已经处理过了");
    },
  });
  app.ext.cards!.register!("ctx-item", (itemId, notice) => {
    app.ledger.emit(`card:ctx-item:${itemId}`, [{ op: "card.upsert", args: { key: `ctx-item:${itemId}`, card: { itemId, notice } } }]);
  });
});
after(() => {
  svc?.stop();
  app?.store.db.close();
  e2e?.svc.stop();
  e2e?.app.store.db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const cardFx = (a: App, key: string) => a.ledger.list<Effect>({ kinds: ["effect"], ref: `card:${key}`, limit: 100 }).reverse();
const lastCard = (a: App, key: string) => {
  const e = cardFx(a, key).at(-1)?.payload;
  return e?.op === "card.upsert" ? e.args : undefined;
};

const ev = (o: J): J => ({ operator_id: "ou_owner", action_tag: "button", message_id: "om_x", ...o });

test("onAction：非主人忽略；主人执行命令（来源 card、操作者 open_id），并原地刷新卡片显示结果", async () => {
  const value = { cmd: "context.item_done", args: { id: "itm_a" }, card: "ctx-item:itm_a" };

  await app.ext.cards!.onAction(ev({ event_id: "x1", operator_id: "ou_stranger", action_value: JSON.stringify(value) }), ctxStub);
  assert.equal(calls.length, 0, "陌生人点按钮不执行");

  const before = cardFx(app, "ctx-item:itm_a").length;
  await app.ext.cards!.onAction(ev({ event_id: "a1", action_value: JSON.stringify(value) }), ctxStub);
  assert.deepEqual(calls.at(-1), { name: "context.item_done", args: { id: "itm_a" }, source: "card", actor: "ou_owner" });
  assert.equal(cardFx(app, "ctx-item:itm_a").length, before + 1, "操作后立即刷新");
  assert.match(text(lastCard(app, "ctx-item:itm_a")!.card), /✅ 完成：已完成/);
  assert.equal(getContextDb(app).auditLog(1)[0].source, "card");
});

test("onAction：同一事件重复投递只执行一次命令；表单字段合并进参数；旧版过期卡片给温和提示", async () => {
  const value = { cmd: "context.item_done", args: { id: "itm_b" }, card: "ctx-item:itm_b" };
  const e = ev({ event_id: "b1", action_value: JSON.stringify(value), form_value: JSON.stringify({ note: "已搞定" }) });
  const n = calls.length;
  await app.ext.cards!.onAction(e, ctxStub);
  await app.ext.cards!.onAction(e, ctxStub);
  assert.equal(calls.length, n + 1, "幂等");
  assert.deepEqual(calls.at(-1)!.args, { id: "itm_b", note: "已搞定" });

  // 旧版已下线候选卡片按钮被点击：不报错、发一条温和提示
  await app.ext.cards!.onAction(ev({ event_id: "legacy_1", action_value: JSON.stringify({ cmd: "candidate.confirm", args: { signal_id: "s1" }, card: "candidate:s1" }) }), ctxStub);
  const expiredFx = app.ledger.list<Effect>({ kinds: ["effect"], ref: "card:expired", limit: 10 });
  assert.ok(expiredFx.some((f) => f.payload.op === "notify" && f.payload.args.markdown.includes("旧版卡片已失效")));
});

test("onAction：命令失败 → 私信原因（failure 类型）且卡片底部提示；未知命令同样处理", async () => {
  await app.ext.cards!.onAction(ev({ event_id: "c1", action_value: JSON.stringify({ cmd: "context.item_reopen", args: { id: "itm_c" }, card: "ctx-item:itm_c" }) }), ctxStub);
  const fx = app.ledger.list<Effect>({ kinds: ["effect"], ref: "card:action-errors", limit: 10 });
  const n = fx.find((f) => f.payload.op === "notify" && f.payload.args.markdown.includes("这项已经处理过了"));
  assert.ok(n, JSON.stringify(fx.map((f) => f.payload)));
  assert.equal(n.payload.op === "notify" && n.payload.args.kind, "failure");
  assert.match(text(lastCard(app, "ctx-item:itm_c")!.card), /⚠️ 重新打开：这项已经处理过了/);
  // 重复投递不重复私信
  await app.ext.cards!.onAction(ev({ event_id: "c1", action_value: JSON.stringify({ cmd: "context.item_reopen", args: { id: "itm_c" }, card: "ctx-item:itm_c" }) }), ctxStub);
  assert.equal(app.ledger.list({ kinds: ["effect"], ref: "card:action-errors", limit: 10 }).length, fx.length);
  // 命令未注册（对应模块未启用）同样私信提示
  const defs = (app.commands as unknown as { defs: Map<string, unknown> }).defs;
  const saved = defs.get("delivery.create_pr");
  defs.delete("delivery.create_pr");
  try {
    await app.ext.cards!.onAction(ev({ event_id: "c2", action_value: JSON.stringify({ cmd: "delivery.create_pr", args: { id: "nope" } }) }), ctxStub);
    assert.ok(app.ledger.list<Effect>({ kinds: ["effect"], ref: "card:action-errors", limit: 10 }).some((f) => f.payload.op === "notify" && /未知的命令/.test(f.payload.args.markdown)));
  } finally {
    if (saved) defs.set("delivery.create_pr", saved);
  }
});

/** 放一项派单到 workflow.db 账本里（不经飞书）。 */
function seedDispatch(a: App, guid: string, state: string, payload: J = {}): string {
  const id = `dispatch:${guid}:${Math.random().toString(36).slice(2)}`;
  getWorkflowDb(a)!.enqueue({ id, kind: "dispatch", ref: guid, state, payload: { guid, summary: `[codex] 任务 ${guid}`, description: "", harness: "codex", round: 1, maxRounds: 2, history: [], ...payload } });
  return id;
}

/** 以引擎的方式推进派单/事件状态（领取 → 迁移）。 */
function advance<P>(a: App, id: string, patch: { state: string; terminal?: boolean; outcome?: string; reason?: string; payload?: P }): WorkItem<P> {
  if (id.startsWith("dispatch:") || id.startsWith("delivery:")) {
    const wf = getWorkflowDb(a)!;
    wf.db.prepare("UPDATE wf_work SET lease_owner = ?, lease_until = ? WHERE id = ?").run(wf.owner, Date.now() + 60_000, id);
    return wf.transition(wf.getWork<P>(id)!, patch) as unknown as WorkItem<P>;
  }
  a.ledger.db.prepare("UPDATE work SET lease_owner = ?, lease_until = ? WHERE id = ?").run(a.ledger.owner, Date.now() + 60_000, id);
  return a.ledger.transition(a.ledger.get<P>(id)!, patch);
}

test("去抖：进行中的多次变化合并成一次更新；终态立即渲染（result）", async () => {
  const id = seedDispatch(app, "g_deb", "queued");
  advance(app, id, { state: "executing" });
  advance(app, id, { state: "verifying" });
  assert.equal(cardFx(app, "dispatch:g_deb").length, 0, "窗口内还没渲染");
  await sleep(120);
  const fx = cardFx(app, "dispatch:g_deb");
  assert.equal(fx.length, 1, "三次变化合并成一次");
  assert.equal(lastCard(app, "dispatch:g_deb")!.kind, "progress");
  assert.match(text(lastCard(app, "dispatch:g_deb")!.card), /验收中/);
  advance(app, id, { state: "accepted", terminal: true, outcome: "accepted", reason: "passed" });
  assert.equal(cardFx(app, "dispatch:g_deb").length, 2, "终态不等去抖");
  assert.equal(lastCard(app, "dispatch:g_deb")!.kind, "result");
  await sleep(100);
  assert.equal(cardFx(app, "dispatch:g_deb").length, 2, "没有多余的更新");
});

test("交付变化刷新对应的派单卡片", async () => {
  const id = seedDispatch(app, "g_del", "accepted", { branch: "pa/g_del" });
  const wf = getWorkflowDb(app)!;
  wf.db.prepare("UPDATE wf_work SET terminal = 1, outcome = state WHERE id = ?").run(id);
  const n = cardFx(app, "dispatch:g_del").length;
  wf.enqueue({ id: `delivery:${id}:1`, kind: "delivery", ref: id, payload: { action: "create_pr", dispatch_id: id } });
  await sleep(100);
  assert.equal(cardFx(app, "dispatch:g_del").length, n + 1);
  assert.match(text(lastCard(app, "dispatch:g_del")!.card), /正在交付/);
});

test("失败告警：事件重试耗尽 → 告警卡片；卡片和私信自身的投递失败不告警（防循环）；重试后更新同一张卡片", async () => {
  // 事件落定为 dead
  const eid = "event:drive.notice.comment_add_v1:ev_dead";
  app.ledger.enqueue({ id: eid, kind: "event", ref: "drive.notice.comment_add_v1", payload: {} });
  app.ledger.db.prepare("UPDATE work SET error = 'lark-cli 超时', attempts = 8 WHERE id = ?").run(eid);
  advance(app, eid, { state: "dead", terminal: true });
  const c = lastCard(app, `failure:${eid}`);
  assert.ok(c, "发出告警卡片");
  assert.equal(c.kind, "failure");
  assert.match(text(c.card), /文档评论/);
  assert.deepEqual(cmds(c.card), ["work.retry", "work.acknowledge"]);

  // 点“重试” → 命令层 revive → 卡片显示已重新排队
  await app.ext.cards!.onAction(ev({ event_id: "f1", action_value: JSON.stringify(callbackValue(buttonFor(c.card, "work.retry"))) }), ctxStub);
  assert.equal(app.ledger.get(eid)!.state, "pending");
  assert.match(text(lastCard(app, `failure:${eid}`)!.card), /已重新排队/);

  // 卡片 / 私信 effect 自身失败：不告警
  for (const op of ["card.upsert", "notify", "im.send"] as const) {
    const fid = `fx:test-${op}`;
    const payload: Effect = op === "card.upsert" ? { op, args: { key: "k", card: {} } } : op === "notify" ? { op, args: { markdown: "m" } } : { op, args: { chat_id: "oc_1", text: "hi" } };
    app.ledger.db
      .prepare("INSERT INTO work (id, kind, ref, state, terminal, payload, created, updated) VALUES (?, 'effect', 'p', 'dead', 1, ?, ?, ?)")
      .run(fid, JSON.stringify(payload), Date.now(), Date.now());
    app.bus.emit("work.changed", { id: fid, kind: "effect", ref: "p", state: "dead", terminal: true });
    assert.equal(!!lastCard(app, `failure:${fid}`), op === "im.send", op);
    assert.equal(failureWorthy(app.ledger.get(fid)!), op === "im.send");
  }
  // 真实 ledger.transition 终结 effect（派发 effect.settled 而非 work.changed）：pw.reply 落 dead 必须发告警卡并在重试成功后更新同一张卡片
  const pwDeadId = "fx:pw-reply-settled-dead";
  app.ledger.enqueue({
    id: pwDeadId,
    kind: "effect",
    ref: "chat:pw:m_settled_1",
    payload: { op: "pw.reply", args: { chat_id: "7701", message_id: "m_settled_1", text: "测试个人回复" } },
  });
  app.ledger.db.prepare("UPDATE work SET lease_owner = ?, lease_until = ? WHERE id = ?").run(app.ledger.owner, Date.now() + 60_000, pwDeadId);
  app.ledger.transition(app.ledger.get(pwDeadId)!, { state: "dead", terminal: true, error: "gateway rejected 403" });
  const pwAlert = lastCard(app, `failure:${pwDeadId}`);
  assert.ok(pwAlert, "pw.reply 经 effect.settled 落 dead 时必须发出失败告警卡片");
  assert.equal(pwAlert.kind, "failure");
  assert.match(text(pwAlert.card), /经个人 Web 回复/);
  assert.match(text(pwAlert.card), /gateway rejected 403/);

  // 重试该 pw.reply：先冲刷 revive 触发的刷新并验证「已重新排队」，再推进 done 并验证由 effect.settled 触发刷新为「已恢复」
  assert.equal(app.ledger.revive(pwDeadId), true);
  await svc.flush();
  const countAfterRevive = cardFx(app, `failure:${pwDeadId}`).length;
  assert.match(text(lastCard(app, `failure:${pwDeadId}`)!.card), /已重新排队/);
  advance(app, pwDeadId, { state: "done", terminal: true });
  await svc.flush();
  const pwUpdated = lastCard(app, `failure:${pwDeadId}`);
  assert.ok(pwUpdated);
  assert.equal(cardFx(app, `failure:${pwDeadId}`).length, countAfterRevive + 1, "effect.settled 落定 done 后必须单独触发一次卡片刷新");
  assert.match(text(pwUpdated.card), /已恢复/);

  // 草稿托管 effect 落 dead：不发重复 failure 卡片（归草稿卡片独立承接），且 work.retry 拒绝绕过草稿状态机重试
  const draftFxId = "fx:ctx-draft-drf_1-1000";
  app.ledger.enqueue({
    id: draftFxId,
    kind: "effect",
    ref: "ctx-draft:drf_1",
    payload: { op: "im.send", args: { chat_id: "oc_1", text: "草稿正文", draft_id: "drf_1" } },
  });
  advance(app, draftFxId, { state: "dead", terminal: true });
  assert.equal(failureWorthy(app.ledger.get(draftFxId)!), false, "草稿托管 effect 不得重复发通用失败告警卡片");
  assert.equal(lastCard(app, `failure:${draftFxId}`), undefined);
  await assert.rejects(
    () => app.commands.exec("work.retry", { id: draftFxId }, { source: "card", actor: "owner" }),
    /草稿发送失败/,
  );

  // 经真实 effect.settled 落 dead 的 card.upsert / notify 仍绝不循环告警
  for (const op of ["card.upsert", "notify"] as const) {
    const loopId = `fx:settled-no-loop-${op}`;
    const payload: Effect = op === "card.upsert" ? { op, args: { key: "k", card: {} } } : { op, args: { markdown: "m" } };
    app.ledger.enqueue({ id: loopId, kind: "effect", ref: "p", payload });
    advance(app, loopId, { state: "dead", terminal: true });
    assert.equal(lastCard(app, `failure:${loopId}`), undefined, `${op} 经 effect.settled 落 dead 绝不能循环告警`);
  }

  // 派单出错不发失败卡（派单卡片本身会显示）
  const did = seedDispatch(app, "g_err", "executing");
  advance(app, did, { state: "errored", terminal: true, outcome: "errored", reason: "errored" });
  assert.equal(lastCard(app, `failure:${did}`), undefined);
});

test("/do 不带参数：发派单表单卡片；校验失败保留表单，合法提交直接创建本地派单并替换为结果", async () => {
  const reply = await getDeliveryBot(app)!.handle("/do", { messageId: "om_do1", attempt: 1 } as Ctx & { messageId: string });
  assert.match(reply, /已发送派单表单/);
  const form = lastCard(app, "do:om_do1");
  assert.ok(form);
  assert.equal(forms(form.card).length, 1);
  // 传入不存在的 repo → 校验失败，私信原因、表单保留已填内容
  await app.ext.cards!.onAction(
    ev({ event_id: "d1", action_name: "btn_do", action_value: JSON.stringify({ cmd: "dispatch.create", args: {}, card: "do:om_do1" }), form_value: JSON.stringify({ summary: "修 bug", harness: "codex", repo: "nonexistent_repo_xyz" }) }),
    ctxStub,
  );
  const again = lastCard(app, "do:om_do1")!;
  assert.equal(forms(again.card).length, 1, "失败时保留表单");
  assert.equal(findAll(again.card, (n) => n.name === "summary")[0].default_value, "修 bug");
  assert.match(text(again.card), /⚠️ 新建派单/);

  // 合法提交 → 无需看板直接创建本地派单，并把表单换成结果
  await app.ext.cards!.onAction(
    ev({ event_id: "d2", action_name: "btn_do", action_value: JSON.stringify({ cmd: "dispatch.create", args: {}, card: "do:om_do1" }), form_value: JSON.stringify({ summary: "修 bug", harness: "codex" }) }),
    ctxStub,
  );
  const done = lastCard(app, "do:om_do1")!;
  assert.equal(forms(done.card).length, 0, "成功后收起表单");
  assert.match(text(done.card), /已创建派单/);
});

// ───────── 端到端：桩 + 引擎投递 ─────────

let e2e: { app: App; svc: CardService } | undefined;

test("端到端：一次派单只有一张卡片，随状态原地更新；卡片上点“重试”后同一张卡片继续跟随新派单", async () => {
  const dir = path.join(tmp, "e2e");
  const a = createApp(loadConfig(writeConfig(dir)));
  a.cfg.cards.enabled = true;
  const s = registerCards(a, { debounceMs: 30 })!;
  e2e = { app: a, svc: s };
  await initApp(a);
  const st = JSON.parse(fs.readFileSync(STUB_STATE, "utf8"));
  st.tasks.g_e2e = { guid: "g_e2e", summary: "[codex] 修登录页", description: "", section: "sec_派给Agent", comments: [] };
  fs.writeFileSync(STUB_STATE, JSON.stringify(st));
  const cards = () => (JSON.parse(fs.readFileSync(STUB_STATE, "utf8")).messages as J[]).filter((m) => m.msg_type === "interactive");
  const step = async () => {
    await sleep(80);
    await a.engine.drain(["effect"]);
  };

  const id = `dispatch:g_e2e:1`;
  getWorkflowDb(a)!.enqueue({ id, kind: "dispatch", ref: "g_e2e", state: "queued", payload: { guid: "g_e2e", summary: "[codex] 修登录页", description: "" } });
  await step();
  assert.equal(cards().length, 1);
  assert.equal(cards()[0].to, "ou_owner");
  assert.equal(cards()[0].as, "bot");
  assert.match(text(cards()[0].card), /排队中/);

  const p = { guid: "g_e2e", summary: "[codex] 修登录页", description: "", harness: "codex", reviewer: "claude", round: 1, maxRounds: 2, history: [] as J[], branch: "pa/g_e2e" };
  advance(a, id, { state: "executing", payload: p });
  await step();
  advance(a, id, { state: "verifying", payload: p });
  await step();
  assert.equal(cards().length, 1, "没有刷屏");
  assert.match(text(cards()[0].card), /验收中/);
  const history = [{ round: 1, checks: [{ kind: "review", name: "claude 审查", status: "pass", detail: "没有发现问题" }] }];
  advance(a, id, { state: "accepted", terminal: true, outcome: "accepted", reason: "passed", payload: { ...p, history } });
  await a.engine.drain(["effect"]);
  const done = cards();
  assert.equal(done.length, 1);
  assert.ok((done[0].patches as number) >= 3, `原地更新了 ${done[0].patches} 次`);
  assert.match(text(done[0].card), /已通过验收/);
  assert.deepEqual(
    cmds(done[0].card),
    ["delivery.merge_local", "dispatch.send_patch", "dispatch.retry", "delivery.discard"],
    "未配置 PR 平台时不显示创建 PR，显示本地合并/发送完整 Diff/重试/放弃",
  );

  // 点卡片上的“重试”
  const retry = callbackValue(buttonFor(done[0].card, "dispatch.retry"))!;
  await a.ext.cards!.onAction(ev({ event_id: "r1", action_value: JSON.stringify(retry), message_id: done[0].message_id }), ctxStub);
  await step();
  const latest = getWorkflowDb(a)!.latest("dispatch", "g_e2e")!;
  assert.notEqual(latest.id, id, "新开了一次派单");
  assert.equal(cards().length, 1, "仍然是同一张卡片");
  assert.match(text(cards()[0].card), /排队中/);
  assert.match(text(cards()[0].card), /第 2 次派单/);
  assert.deepEqual(cmds(cards()[0].card), ["dispatch.cancel"]);

  // 表单提交没带回调值时：按提交按钮 name + message_id 反查卡片兜底
  advance(a, latest.id, { state: "needs_human", terminal: true, outcome: "needs_human", reason: "rejected" });
  await a.engine.drain(["effect"]);
  await a.ext.cards!.onAction(ev({ event_id: "r2", action_name: "btn_rework", form_value: JSON.stringify({ feedback: "补上单元测试" }), message_id: cards()[0].message_id }), ctxStub);
  const third = getWorkflowDb(a)!.latest<{ initial_feedback: string }>("dispatch", "g_e2e")!;
  assert.notEqual(third.id, latest.id);
  assert.equal(third.payload.initial_feedback, "补上单元测试");
  await step();
  assert.equal(cards().length, 1);
});

test("默认配置下模块自动注册（cards.enabled 默认开启）", () => {
  const dir = path.join(tmp, "default");
  const file = writeConfig(dir);
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  delete cfg.cards;
  fs.writeFileSync(file, JSON.stringify(cfg));
  const a = createApp(loadConfig(file));
  assert.ok(a.ext.cards?.onAction);
  assert.ok(a.ext.cards?.setupHandshakeCard);
  assert.ok(getDeliveryBot(a)?.doForm);
  a.store.db.close();
});

test("引导握手测试卡：免打扰放行发送、点击回调记录 verified_nonce 并原地刷新为绿色已验证卡片", async () => {
  const dir = path.join(tmp, "setup-handshake");
  const file = writeConfig(dir, { cards: { enabled: true } });
  const a = createApp(loadConfig(file));
  // 模拟当前正处于 00:00-23:59 全天免打扰时段，验证 setup: 握手测试卡不会被延后拦截
  a.cfg.notify.quiet_start = "00:00";
  a.cfg.notify.quiet_end = "23:59";
  try {
    const sent = await a.commands.exec("setup.send_test_card", { nonce: "hs_card_01" }, { source: "cli", actor: "owner" });
    assert.equal(sent.ok, true);
    assert.equal(sent.target, "hs_card_01");
    assert.equal(a.store.get("setup.handshake.nonce"), "hs_card_01");

    const beforeCard = lastCard(a, "setup:hs_card_01");
    assert.ok(beforeCard, "应入队 setup:hs_card_01 卡片");
    assert.equal((beforeCard.card.header as J).template, "blue");
    assert.deepEqual(cmds(beforeCard.card), ["setup.verify_card"]);

    // 验证免打扰门控放行
    const gate = a.effectHooks.gate?.(undefined, { op: "card.upsert", args: { key: "setup:hs_card_01", card: beforeCard.card } });
    assert.equal(gate, undefined, "引导握手测试卡不应受免打扰延后拦截");

    // 模拟用户在飞书点击「点我验证长连接回调」按钮
    const cbVal = callbackValue(buttonFor(beforeCard.card, "setup.verify_card"))!;
    await a.ext.cards!.onAction(ev({ event_id: "hs_ev_1", action_value: JSON.stringify(cbVal) }), ctxStub);

    assert.equal(a.store.get("setup.handshake.verified_nonce"), "hs_card_01");
    assert.ok(Number(a.store.get("setup.handshake.verified_at")) > 0);
    const afterCard = lastCard(a, "setup:hs_card_01");
    assert.ok(afterCard);
    assert.equal((afterCard.card.header as J).template, "green");
    assert.match(text(afterCard.card), /飞书长连接与卡片回调已全部打通/);

    // M5 回归：发了第 2 张卡并验证后，误点旧卡 #1 不得把最新已验证 nonce 倒退回旧值
    await a.commands.exec("setup.send_test_card", { nonce: "hs_card_02" }, { source: "cli", actor: "owner" });
    await a.commands.exec("setup.verify_card", { nonce: "hs_card_02" }, { source: "card", actor: "ou_owner" });
    assert.equal(a.store.get("setup.handshake.verified_nonce"), "hs_card_02");
    await a.commands.exec("setup.verify_card", { nonce: "hs_card_01" }, { source: "card", actor: "ou_owner" });
    assert.equal(a.store.get("setup.handshake.verified_nonce"), "hs_card_02", "旧卡回调不得覆写最新已验证 nonce");
  } finally {
    a.store.db.close();
  }
});

test("M5 回归：cards.enabled=false 时发送测试私信不写入待点击 nonce，mode 记为 notify", async () => {
  const dir = path.join(tmp, "setup-handshake-nocard");
  const file = writeConfig(dir, { cards: { enabled: false } });
  const a = createApp(loadConfig(file));
  try {
    const sent = await a.commands.exec("setup.send_test_card", { nonce: "hs_notify_1" }, { source: "cli", actor: "owner" });
    assert.equal(sent.ok, true);
    assert.equal(a.store.get("setup.handshake.mode"), "notify");
    assert.equal(a.store.get("setup.handshake.nonce"), "");
    assert.ok(Number(a.store.get("setup.handshake.sent_at")) > 0);
  } finally {
    a.store.db.close();
  }
});
