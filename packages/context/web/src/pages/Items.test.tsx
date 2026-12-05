import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CtxItemDetail, Meta } from "../api/types.ts";
import { MetaProvider } from "../lib/meta.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { ItemDetailPage } from "./Items.tsx";

const baseMeta: Meta = {
  version: "0.2.0",
  owner: { open_id: "ou_test", timezone: "Asia/Shanghai" },
  harnesses: ["claude", "codex"],
  roles: { brain: "claude", reviewer: "codex", default_harness: "codex" },
  repos: [{ alias: "core", path: "/tmp/core", verify: "npm test", provider: "gh" }],
  providers: [{ name: "gh", type: "github" }],
  features: { cards: true, delivery: true, usage: true, settings: true, doctor: false, context: true },
  lark_web: "https://feishu.cn",
  delivery_capabilities: {
    enabled: true,
    harnesses: ["claude", "codex"],
    defaultHarness: "codex",
    repos: [{ alias: "core", hasVerify: true, provider: "gh" }],
  },
};

const detail: CtxItemDetail = {
  id: "itm_1",
  title: "修复并发死锁问题",
  kind: "ask_me",
  status: "open",
  priority: "high",
  project_id: "prj_1",
  project_name: "核心引擎",
  due: null,
  counterpart: "张三",
  next_step: "补回归测试并提 PR",
  confidence: 0.92,
  source: "im",
  strong_key: "",
  first_seen: Date.now() - 3600_000,
  last_seen: Date.now() - 60_000,
  closed_at: null,
  close_reason: "",
  snooze_until: null,
  score: 88,
  why: ["别人在等你"],
  needs_review: false,
  feedback: "",
  url: "",
  draft_kind: "",
  evidence: [],
  drafts: [],
  actions: ["context.item_done", "context.item_delegate"],
  delegations: [
    {
      dispatch_id: "dispatch:ctx:itm_1:2",
      rev: 9,
      state: "accepted",
      delivery: "pr_open",
      delivery_url: "https://github.com/org/repo/pull/88",
      summary: "第二次派单已提 PR",
      updated: Date.now() - 30_000,
    },
    {
      dispatch_id: "dispatch:ctx:itm_1:1",
      rev: 4,
      state: "errored",
      delivery: "none",
      delivery_url: "",
      summary: "首次派单超时",
      updated: Date.now() - 300_000,
    },
  ],
};

function renderItemDetail(meta: Meta) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.startsWith("/api/context/items/")) {
      return new Response(JSON.stringify(detail), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });
  return render(
    <MetaProvider value={meta}>
      <ToastProvider>
        <MemoryRouter initialEntries={["/items/itm_1"]}>
          <Routes>
            <Route path="/items/:id" element={<ItemDetailPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </MetaProvider>,
  );
}

describe("ItemDetailPage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders full delegation history and opens DelegateDialog with delivery_capabilities in Mode 3", async () => {
    const user = userEvent.setup();
    renderItemDetail(baseMeta);

    await waitFor(() => expect(screen.getByText("Agent 委托记录")).toBeTruthy());
    expect(screen.getByText("dispatch:ctx:itm_1:2")).toBeTruthy();
    expect(screen.getByText("dispatch:ctx:itm_1:1")).toBeTruthy();
    const pr = screen.getByRole("link", { name: /查看 PR/ });
    expect(pr.getAttribute("href")).toBe("https://github.com/org/repo/pull/88");

    await user.click(screen.getByRole("button", { name: "交给 Agent…" }));
    const dialog = screen.getByRole("dialog", { name: "交给 Agent 执行" });
    expect(dialog.textContent).toContain("飞书卡片闭环");
    expect(dialog.textContent).toContain("core（gh · 含验收）");
  });

  it("hides delegate button when delivery_capabilities.enabled is false (Mode 1)", async () => {
    renderItemDetail({
      ...baseMeta,
      features: { ...baseMeta.features, delivery: false },
      delivery_capabilities: { enabled: false, harnesses: [], defaultHarness: "", repos: [] },
    });

    await waitFor(() => expect(screen.getByText("Agent 委托记录")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "交给 Agent…" })).toBeNull();
  });
});
