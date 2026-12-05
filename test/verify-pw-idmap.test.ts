import { test } from "node:test";
import assert from "node:assert/strict";
import { GatewayHttpError, type GatewayMessagePayload } from "../src/gateway/protocol.ts";
import {
  SafeError,
  buildDenyRules,
  collectChats,
  decideChat,
  describeMatch,
  gatewayThreadSets,
  isExact,
  isSampleDenied,
  listIncomplete,
  matchByTime,
  pageInfo,
  parseLarkOutput,
  parseOpenTime,
  pickSamples,
  safeErr,
  unwrapApi,
  userIdentity,
  type MatchResult,
  type OpenMsg,
} from "../scripts/verify-pw-idmap.ts";

const om = (id: string, time: number, sender = "ou_owner", extra: Partial<OpenMsg> = {}): OpenMsg => ({
  id,
  time,
  sender,
  threadId: "",
  deleted: false,
  msgType: "text",
  ...extra,
});
const SEC = 1764720000000;

test("parseOpenTime：毫秒 / 秒字符串与 ISO 文本，非法值为 NaN", () => {
  assert.equal(parseOpenTime("1764720000123"), 1764720000123);
  assert.equal(parseOpenTime("1764720000"), 1764720000000);
  assert.equal(parseOpenTime("2025-12-03T00:00:00.000Z"), Date.parse("2025-12-03T00:00:00.000Z"));
  assert.ok(Number.isNaN(parseOpenTime("abc")));
});

test("matchByTime：网关整秒时间按同一秒匹配，毫秒时间按毫秒精确匹配", () => {
  assert.equal(matchByTime([om("a", SEC + 437), om("b", SEC + 2100)], SEC, "ou_owner").kind, "exact_sec");
  assert.equal(matchByTime([om("a", SEC + 437)], SEC + 437, "ou_owner").kind, "exact_ms");
  // 毫秒时间戳不允许退化为同秒匹配
  assert.equal(matchByTime([om("a", SEC + 437)], SEC + 438, "ou_owner").kind, "near");
});

test("matchByTime：同秒多条、发送人不符、已撤回与偏差都如实报告", () => {
  const multi = matchByTime([om("a", SEC + 10), om("b", SEC + 900)], SEC, "ou_owner");
  assert.deepEqual(multi, { kind: "multi", count: 2, pool: 2 });
  assert.equal(isExact(multi), false);
  assert.deepEqual(matchByTime([om("x", SEC + 5, "ou_other")], SEC, "ou_owner"), { kind: "sender_mismatch", unfiltered: 1 });
  assert.equal(matchByTime([om("x", SEC + 5, "ou_other")], SEC).kind, "exact_sec");
  assert.equal(matchByTime([om("a", SEC + 10, "ou_owner", { deleted: true }), om("b", SEC + 900)], SEC, "ou_owner").kind, "exact_sec");
  const near = matchByTime([om("a", SEC + 1500)], SEC, "ou_owner");
  assert.deepEqual(near, { kind: "near", deltaMs: 1500, pool: 1 });
  assert.equal(matchByTime([], SEC, "ou_owner").kind, "none");
  assert.match(describeMatch(near), /Δ\+1500ms/);
  assert.equal(describeMatch(undefined), "未测");
});

test("decideChat：单一候选直接采用；多候选只在唯一精确且无其它同秒候选时确认", () => {
  const exact = matchByTime([om("om_1", SEC + 1, "ou_owner", { threadId: "omt_1" })], SEC, "ou_owner");
  const exactNoThread = matchByTime([om("om_9", SEC + 1)], SEC, "ou_owner");
  const multi: MatchResult = { kind: "multi", count: 2, pool: 2 };
  const none: MatchResult = { kind: "none", pool: 0 };

  assert.equal(decideChat([{ oc: "oc_a", match: exact }], false, false).decision, "unique");
  assert.equal(decideChat([{ oc: "oc_a", match: exact }], false, false).chosen?.oc, "oc_a");
  assert.equal(decideChat([{ oc: "oc_a", match: none }], false, false).chosen, undefined);
  assert.equal(decideChat([{ oc: "oc_a", match: exact }], true, false).decision, "incomplete");
  assert.equal(decideChat([{ oc: "oc_a", error: true }], false, false).decision, "error");

  const resolved = decideChat([{ oc: "oc_a", match: exact }, { oc: "oc_b", match: none }], false, true);
  assert.equal(resolved.decision, "ambiguous_resolved");
  assert.equal(resolved.chosen?.oc, "oc_a");
  // 另一个同名群在同一秒有多条消息：真群可能是它，不能确认
  assert.equal(decideChat([{ oc: "oc_a", match: exact }, { oc: "oc_b", match: multi }], false, false).decision, "ambiguous");
  // 任一候选出错或搜索不完整：无法排除其它同名群
  assert.equal(decideChat([{ oc: "oc_a", match: exact }, { oc: "oc_b", error: true }], false, false).decision, "ambiguous");
  assert.equal(decideChat([{ oc: "oc_a", match: exact }, { oc: "oc_b", match: none }], true, false).decision, "incomplete");
  // 话题样本：匹配到的根消息必须带 thread_id 才能在重名群之间确认
  assert.equal(decideChat([{ oc: "oc_a", match: exactNoThread }, { oc: "oc_b", match: none }], false, true).decision, "ambiguous");
  assert.equal(decideChat([{ oc: "oc_a", match: exactNoThread }, { oc: "oc_b", match: none }], false, false).decision, "ambiguous_resolved");
});

test("isSampleDenied：合并 deny_chats 与 groups_deny 后 fail-closed 评估", () => {
  const none = new Map<string, string[]>();
  const rules = buildDenyRules([" pw_chat:111 ", ""], ["  机密", "222"]);
  assert.deepEqual(rules, ["pw_chat:111", "机密", "222"]);
  const skip = new Set<string>();
  // pw_chat: 前缀与裸数字 ID 规则都按原生会话 ID 命中
  assert.equal(isSampleDenied(rules, skip, "111", "", true, none), true);
  assert.equal(isSampleDenied(rules, skip, "222", "", true, none), true);
  // 名称关键字：查名前的预筛不命中，查到名字后命中
  assert.equal(isSampleDenied(rules, skip, "333", "", true, none), false);
  assert.equal(isSampleDenied(rules, skip, "333", "机密项目群", true, none), true);
  // 会话名未解析且存在名称规则：fail-closed
  assert.equal(isSampleDenied(rules, skip, "333", "", false, none), true);
  // --skip-chat 支持 pw_chat: 前缀
  assert.equal(isSampleDenied([], new Set(["444"]), "pw_chat:444", "", true, none), true);
  // oc_ 规则：查不出群名时对所有个人 Web 会话 fail-closed；查出群名后按名字精确匹配
  assert.equal(isSampleDenied(["oc_x"], skip, "555", "随便", true, none), true);
  const resolved = new Map([["oc_x", ["周会群"]]]);
  assert.equal(isSampleDenied(["oc_x"], skip, "555", "", true, resolved), false);
  assert.equal(isSampleDenied(["oc_x"], skip, "555", "周会群", true, resolved), true);
  assert.equal(isSampleDenied(["oc_x"], skip, "555", "别的群", true, resolved), false);
});

test("unwrapApi / parseLarkOutput：剥信封；错误只保留类型与码；stderr 里的错误信封也能读到", () => {
  const items = [{ message_id: "om_1" }];
  assert.deepEqual(unwrapApi({ ok: true, data: { code: 0, msg: "ok", data: { items, has_more: false } } }).items, items);
  assert.throws(
    () => unwrapApi({ ok: false, error: { type: "permission", code: 99991672, message: "群「机密项目」无权限" } }),
    (e: unknown) => e instanceof SafeError && /type=permission/.test(e.message) && !/机密项目/.test(e.message),
  );
  assert.throws(
    () => unwrapApi({ code: 230002, msg: "chat 机密项目 not found" }),
    (e: unknown) => e instanceof SafeError && /code=230002/.test(e.message) && !/机密项目/.test(e.message),
  );
  const env = parseLarkOutput("", 'warn: something\n{"ok":false,"error":{"type":"missing_scope","code":99991679}}\n');
  assert.deepEqual(env, { ok: false, error: { type: "missing_scope", code: 99991679 } });
  assert.equal(parseLarkOutput("", "plain text"), undefined);
});

test("userIdentity：ready 与 needs_refresh 可用，missing / available=false 不可用", () => {
  const st = (user: Record<string, unknown>) => ({ ok: true, data: { identities: { bot: { status: "ready" }, user } } });
  assert.deepEqual(userIdentity(st({ status: "ready", openId: "ou_me" })), { usable: true, status: "ready", openId: "ou_me" });
  assert.equal(userIdentity(st({ status: "needs_refresh" })).usable, true);
  assert.equal(userIdentity(st({ status: "missing", tokenStatus: "expired" })).usable, false);
  assert.equal(userIdentity(st({ status: "ready", available: false })).usable, false);
  assert.equal(userIdentity({ identities: { user: { status: "ready", open_id: "ou_x" } } }).openId, "ou_x");
});

test("safeErr：只输出自撰信息、网关状态码或系统错误码，其余隐藏详情", () => {
  assert.equal(safeErr(new SafeError("网关未返回话题根消息")), "网关未返回话题根消息");
  assert.equal(safeErr(new GatewayHttpError(403, "chat_denied", "会话「机密项目」已被网关排除", true)), "网关错误 status=403 code=chat_denied");
  assert.doesNotMatch(safeErr(new Error("om_123 机密项目 正文")), /机密项目|om_123/);
  const errno = Object.assign(new Error("connect ECONNREFUSED /run/x.sock"), { code: "ECONNREFUSED" });
  assert.equal(safeErr(errno), "Error code=ECONNREFUSED（详情已隐藏）");
});

test("pageInfo / listIncomplete / collectChats：分页只读信封固定位置，不误读条目内部字段", () => {
  assert.equal(listIncomplete({ ok: true, data: { items: [], has_more: true } }), true);
  assert.equal(listIncomplete({ ok: true, meta: { pagination: { complete: false } } }), true);
  assert.equal(listIncomplete({ ok: true, data: { items: [], has_more: false } }), false);
  // 有明确 complete 时以它为准（--page-all 可能残留 has_more）
  assert.equal(listIncomplete({ ok: true, data: { has_more: true }, meta: { pagination: { complete: true } } }), false);
  // 条目内部的 has_more 不算分页信息
  assert.equal(listIncomplete({ ok: true, data: { items: [{ chat_id: "oc_1", name: "A", has_more: true }] } }), false);
  assert.equal(pageInfo({ data: { data: { page_token: "t2", has_more: true } } }).token, "t2");
  assert.deepEqual(collectChats({ data: { items: [{ chat_id: "oc_1", name: "A", members: [{ name: "x" }] }], extra: { chat_id: "oc_2", name: "B" } } }), [
    { id: "oc_1", name: "A" },
    { id: "oc_2", name: "B" },
  ]);
});

const msg = (o: Partial<GatewayMessagePayload> & { id: string; createdAtMs: number }): GatewayMessagePayload => ({
  conversationId: "c1",
  conversationKind: "group",
  chatName: "",
  actorId: "9001",
  senderType: 1,
  text: "",
  rootId: "",
  parentId: "",
  threadId: "",
  position: 1,
  mentions: [],
  resources: [],
  ownerId: "9001",
  ownerName: "",
  ...o,
});

test("pickSamples：按类别取最近样本，话题去重且只取群话题，样本按消息 ID 去重", () => {
  const msgs = [
    msg({ id: "g1", createdAtMs: 3000 }),
    msg({ id: "g2", createdAtMs: 2000 }),
    msg({ id: "o1", createdAtMs: 2500, actorId: "9002" }),
    msg({ id: "t1", createdAtMs: 1000, threadId: "th", rootId: "r" }),
    msg({ id: "t2", createdAtMs: 1100, threadId: "th", rootId: "r", actorId: "9002" }),
    msg({ id: "dt", createdAtMs: 1200, conversationKind: "dm", threadId: "dth", rootId: "dr" }),
    msg({ id: "d1", createdAtMs: 900, conversationKind: "dm", conversationId: "d" }),
  ];
  assert.deepEqual(
    pickSamples(msgs, "9001", 3).map((m) => m.id),
    ["g1", "t2", "dt"],
  );
  const all = pickSamples(msgs, "9001", 12);
  assert.equal(new Set(all.map((m) => m.id)).size, all.length);
  assert.ok(!all.some((m) => m.id === "o1"), "他人主窗口消息不作为样本");
});

test("gatewayThreadSets：只计时间窗内的话题消息，按 ID 去重且不含话题根", () => {
  const sets = gatewayThreadSets(
    [
      // 真实载荷里话题根自身的 rootId 为空
      msg({ id: "r", createdAtMs: 5000, threadId: "th", rootId: "" }),
      msg({ id: "a", createdAtMs: 6000, threadId: "th", rootId: "r" }),
      msg({ id: "a", createdAtMs: 6000, threadId: "th", rootId: "r" }),
      msg({ id: "old", createdAtMs: 1000, threadId: "th", rootId: "r" }),
      msg({ id: "late", createdAtMs: 99_000, threadId: "th", rootId: "r" }),
      msg({ id: "main", createdAtMs: 6000 }),
    ],
    4000,
    10_000,
  );
  assert.deepEqual([...(sets.get("th") ?? [])], ["a"]);
  assert.equal(sets.size, 1);
});
