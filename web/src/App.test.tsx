import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { CtxToday, Health, Meta } from "./api/types.ts";
import { App } from "./App.tsx";
import { ToastProvider } from "./lib/toast.tsx";

function makeMeta(features?: Partial<Meta["features"]>): Meta {
  return {
    version: "0.1.0",
    owner: { open_id: "ou_test", timezone: "Asia/Shanghai" },
    harnesses: ["claude", "codex"],
    roles: { brain: "claude", reviewer: "codex", default_harness: "codex" },
    repos: [],
    providers: [],
    features: { cards: false, delivery: false, usage: true, settings: true, doctor: true, context: false, ...features },
    lark_web: "https://feishu.cn",
  };
}

const HEALTH: Health = {
  daemon: { owner: "host:1:abc", last_heartbeat: Date.now() },
  retrying: [],
  failed: [],
  guard: [],
};

function renderApp(initialPath = "/") {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <ToastProvider>
        <App live={false} />
      </ToastProvider>
    </MemoryRouter>,
  );
}

describe("App", () => {
  it("shows NeedLogin screen on 401 and recovers on retry", async () => {
    const user = userEvent.setup();
    let authed = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (!authed) {
        return new Response(JSON.stringify({ error: { code: "unauthorized", message: "未登录" } }), { status: 401 });
      }
      if (url === "/api/meta") return new Response(JSON.stringify(makeMeta({ doctor: false })), { status: 200 });
      if (url === "/api/health") return new Response(JSON.stringify(HEALTH), { status: 200 });
      return new Response("{}", { status: 200 });
    });

    renderApp("/");
    expect(await screen.findByRole("heading", { name: "需要登录" })).toBeTruthy();
    expect(screen.getByText(/pa console/)).toBeTruthy();

    authed = true;
    await user.click(screen.getByRole("button", { name: "我已登录，重试" }));
    expect(await screen.findByRole("heading", { name: "健康" })).toBeTruthy();
  });

  it("shows friendly 未启用 state when a feature endpoint returns 501", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/meta") return new Response(JSON.stringify(makeMeta({ usage: true })), { status: 200 });
      if (url.startsWith("/api/usage")) {
        return new Response(JSON.stringify({ error: { code: "unavailable", message: "该功能未启用" } }), { status: 501 });
      }
      return new Response("{}", { status: 200 });
    });

    renderApp("/usage");
    const note = await screen.findByRole("note");
    expect(note.textContent).toContain("用量统计未启用");
    expect(note.textContent).toContain("这个模块在当前版本或配置中没有启用");
  });

  it("gates navigation links and pages by Meta.features", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/meta") {
        return new Response(JSON.stringify(makeMeta({ usage: false, settings: false, doctor: false })), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });

    renderApp("/usage");
    const note = await screen.findByRole("note");
    expect(note.textContent).toContain("用量统计未启用");

    // Disabled features should not appear in navigation or trigger API fetch
    await waitFor(() => {
      expect(screen.queryByRole("link", { name: /花费/ })).toBeNull();
      expect(screen.queryByRole("link", { name: /设置/ })).toBeNull();
      expect(screen.queryByRole("link", { name: /初始化向导/ })).toBeNull();
      expect(screen.queryByRole("link", { name: /派单/ })).toBeNull();
    });
    expect(fetchSpy.mock.calls.some(([u]) => String(u).startsWith("/api/usage"))).toBe(false);
  });

  it("switches to NeedLogin when a later page request returns 401", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/meta") return new Response(JSON.stringify(makeMeta({ doctor: false })), { status: 200 });
      if (url === "/api/health") {
        return new Response(JSON.stringify({ error: { code: "unauthorized", message: "会话已失效" } }), { status: 401 });
      }
      return new Response("{}", { status: 200 });
    });

    renderApp("/");
    expect(await screen.findByRole("heading", { name: "需要登录" })).toBeTruthy();
  });

  it("mounts packages/context/web TodayPage via ContextWebBridge and groups ops nav when context enabled", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/meta") return new Response(JSON.stringify(makeMeta({ context: true })), { status: 200 });
      if (url === "/api/context/today") {
        const body: CtxToday = {
          date: "2026-11-25",
          focus: [],
          asks: [],
          commitments: [],
          waiting: [],
          risks: [],
          due_soon: [],
          needs_review: [],
          conflicts: [],
          drafts: [],
          meetings: [],
          changes: [],
          projects: [],
          status: {
            last_cycle: Date.now(),
            last_error: "",
            running: false,
            sources: [],
            pending_obs: 0,
            totals: { projects: 0, open_items: 0, knowledge: 0, people: 0 },
            understand_enabled: true,
            sessions: [],
          },
        };
        return new Response(JSON.stringify(body), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });

    renderApp("/");
    expect(await screen.findByRole("heading", { name: /今天 · 11 月 25 日/ })).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "主导航" });
    for (const n of ["今天", "项目", "事项", "知识", "动态", "人", "会话", "草稿", "作业", "健康", "花费", "设置"]) {
      expect(within(nav).getByRole("link", { name: new RegExp(`^.?\\s*${n}$`) })).toBeTruthy();
    }
    expect(within(nav).getByText("平台运维")).toBeTruthy();
    expect(within(nav).queryByRole("link", { name: /派单/ })).toBeNull();
  });

  it("refreshes mounted packages/context/web queries when SSE reconnects after error", async () => {
    const instances: Array<{ onopen?: () => void; onerror?: () => void; close: () => void; readyState: number }> = [];
    const OrigES = globalThis.EventSource;
    class FakeEventSource {
      readyState = 0;
      onopen?: () => void;
      onmessage?: (e: MessageEvent) => void;
      onerror?: () => void;
      close() {
        this.readyState = 2;
      }
      constructor() {
        instances.push(this);
      }
    }
    vi.stubGlobal("EventSource", FakeEventSource);
    let todayCalls = 0;
    try {
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url === "/api/meta") return new Response(JSON.stringify(makeMeta({ context: true })), { status: 200 });
        if (url === "/api/context/today") {
          todayCalls++;
          const body: CtxToday = {
            date: "2026-11-25",
            focus: [],
            asks: [],
            commitments: [],
            waiting: [],
            risks: [],
            due_soon: [],
            needs_review: [],
            conflicts: [],
            drafts: [],
            meetings: [],
            changes: [],
            projects: [],
            status: {
              last_cycle: Date.now(),
              last_error: "",
              running: false,
              sources: [],
              pending_obs: 0,
              totals: { projects: 0, open_items: 0, knowledge: 0, people: 0 },
              understand_enabled: true,
              sessions: [],
            },
          };
          return new Response(JSON.stringify(body), { status: 200 });
        }
        return new Response("{}", { status: 200 });
      });

      render(
        <MemoryRouter initialEntries={["/"]}>
          <ToastProvider>
            <App live={true} />
          </ToastProvider>
        </MemoryRouter>,
      );
      expect(await screen.findByRole("heading", { name: /今天 · 11 月 25 日/ })).toBeTruthy();
      await waitFor(() => expect(instances.length).toBe(1));
      const es = instances[0]!;
      const before = todayCalls;
      es.onopen?.();
      es.onerror?.();
      es.onopen?.();
      await waitFor(() => expect(todayCalls).toBeGreaterThan(before));
    } finally {
      vi.stubGlobal("EventSource", OrigES);
    }
  });
});
