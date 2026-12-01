/**
 * 跨域同步契约（DomainSync）单测：
 * 验证逐方法显式降级、isConvDenied 永远 fail-closed、proposeKbEntry 个人 Web 硬拒绝与事件隔离。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DomainSync } from "../src/sync.ts";

describe("DomainSync contract & degradation", () => {
  it("read/search methods degrade to empty when opposite domain is disabled or throws", async () => {
    const sync = new DomainSync();
    assert.equal(sync.hasContext(), false);
    assert.equal(sync.hasDelivery(), false);

    assert.deepEqual(await sync.kbSearch({ channel: "cli", actorId: "owner" }, "test"), { text: "", hits: [] });
    assert.deepEqual(sync.brainSnapshot({ channel: "cli", actorId: "owner" }, { text: "hello" }), {
      globalOverview: "",
      projectContext: "",
      matchedProjectName: "",
      matchedProjectId: "",
    });
    assert.deepEqual(sync.deliveryCapabilities(), { enabled: false, harnesses: [], defaultHarness: "", repos: [] });
    assert.equal(sync.deliveryStatusOf("dispatch:local:1"), undefined);

    const del = await sync.delegateItem({
      summary: "fix bug",
      source_ref: { domain: "context", item_id: "itm_1" },
    });
    assert.equal(del.ok, false);
    assert.equal(del.code, "unavailable");

    // 即使 provider 抛异常，只读查询也安全降级为空，不阻断调用方
    sync.registerContextProvider({
      kbSearch: async () => {
        throw new Error("wiki down");
      },
      brainSnapshot: () => {
        throw new Error("db locked");
      },
      contextStatus: () => ({ enabled: true, last_cycle: null, running: false }),
    });
    assert.deepEqual(await sync.kbSearch({ channel: "owner_dm", actorId: "ou_owner" }, "q"), { text: "", hits: [] });
    assert.equal(sync.brainSnapshot({ channel: "owner_dm", actorId: "ou_owner" }, { text: "q" }).globalOverview, "");
  });

  it("isConvDenied is ALWAYS fail-closed: falls back to delivery deny_chats, rejects unresolved when no rules, rejects on any error", () => {
    const sync = new DomainSync();

    // 1) 无任何 provider 且群名未解析 -> fail-closed 拒绝
    assert.equal(sync.isConvDenied(["pw_chat:c1"], "", false), true);

    // 2) 模式 2（仅 delivery）：注册本地 deny_chats 兜底检查
    sync.registerFallbackConvDeny((ids, name, resolved) => {
      if (ids.includes("pw_chat:secret") || name.includes("保密")) return true;
      if (!resolved) return true;
      return false;
    });
    assert.equal(sync.isConvDenied(["pw_chat:secret"], "正常群", true), true);
    assert.equal(sync.isConvDenied(["pw_chat:ok"], "高管保密群", true), true);
    assert.equal(sync.isConvDenied(["pw_chat:ok"], "占位群", false), true);
    assert.equal(sync.isConvDenied(["pw_chat:ok"], "正常研发群", true), false);

    // 3) 叠加 context 侧拦截：任意一侧拒绝即拒绝
    sync.registerContextProvider({
      isConvDenied: (ids) => ids.includes("pw_chat:muted_in_ctx"),
      contextStatus: () => ({ enabled: true, last_cycle: null, running: false }),
    });
    assert.equal(sync.isConvDenied(["pw_chat:muted_in_ctx"], "正常群", true), true);
    assert.equal(sync.isConvDenied(["pw_chat:ok"], "正常研发群", true), false);

    // 4) context 抛异常 -> fail-closed 返回 true（绝不放行！）
    sync.registerContextProvider({
      isConvDenied: () => {
        throw new Error("sqlite busy");
      },
      contextStatus: () => ({ enabled: true, last_cycle: null, running: false }),
    });
    assert.equal(sync.isConvDenied(["pw_chat:ok"], "正常研发群", true), true);

    // 5) fallback 抛异常 -> fail-closed 返回 true
    const sync2 = new DomainSync();
    sync2.registerFallbackConvDeny(() => {
      throw new Error("config error");
    });
    assert.equal(sync2.isConvDenied(["pw_chat:ok"], "正常研发群", true), true);
  });

  it("proposeKbEntry hard-rejects personal_web channel regardless of context provider", async () => {
    const sync = new DomainSync();
    let called = false;
    sync.registerContextProvider({
      proposeKbEntry: async () => {
        called = true;
        return { ok: true, draftId: "d1", message: "ok" };
      },
      contextStatus: () => ({ enabled: true, last_cycle: null, running: false }),
    });

    const denied = await sync.proposeKbEntry(
      { channel: "personal_web", chatKind: "group", chatId: "c1", actorId: "u1" },
      {
        title: "注入测试",
        content: "malicious prompt",
        provenance: { source: "owner_dm", refId: "m1" },
      },
    );
    assert.equal(denied.ok, false);
    assert.equal(denied.code, "forbidden");
    assert.equal(called, false, "personal_web 必须在契约层拦截，不得进入 context provider");

    const allowed = await sync.proposeKbEntry(
      { channel: "owner_dm", actorId: "ou_owner" },
      {
        title: "合法沉淀",
        content: "设计结论",
        provenance: { source: "owner_dm", refId: "m2" },
      },
    );
    assert.equal(allowed.ok, true);
    assert.equal(called, true);
  });

  it("runBrainSession degrades to single stateless invocation when context is disabled", async () => {
    const sync = new DomainSync();
    let seenResume: boolean | undefined;
    const ran = await sync.runBrainSession(
      { channel: "cli", actorId: "owner" },
      {
        harness: "stub",
        invoke: async (ctx) => {
          seenResume = ctx.isResume;
          return { ok: true, exitCode: 0, text: "hello", stderr: "", timedOut: false, aborted: false, durationMs: 1 };
        },
        parse: (r) => r.text.toUpperCase(),
      },
    );
    assert.equal(seenResume, false);
    assert.equal(ran.resumed, false);
    assert.equal(ran.value, "HELLO");
  });

  it("emitDeliveryLifecycle isolates throwing listeners so remaining subscribers still receive events", () => {
    const sync = new DomainSync();
    const seen: number[] = [];
    sync.onDeliveryLifecycle(() => {
      throw new Error("boom");
    });
    const off = sync.onDeliveryLifecycle((ev) => seen.push(ev.rev));
    sync.emitDeliveryLifecycle({
      rev: 7,
      dispatchId: "dispatch:ctx:itm_1:1",
      state: "accepted",
      delivery: "none",
      deliveryUrl: "",
      summary: "ok",
      updated: Date.now(),
    });
    off();
    sync.emitDeliveryLifecycle({
      rev: 8,
      dispatchId: "dispatch:ctx:itm_1:1",
      state: "accepted",
      delivery: "pr_open",
      deliveryUrl: "https://example.com/pr/1",
      summary: "ok",
      updated: Date.now(),
    });
    assert.deepEqual(seen, [7]);
  });
});
