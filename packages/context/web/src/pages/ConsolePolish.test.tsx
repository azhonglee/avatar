import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CtxConvFocusView, CtxKnowledgeView, CtxPersonView, CtxProjectSummary, CtxToday, Meta } from "../api/types.ts";
import { MetaProvider } from "../lib/meta.ts";
import { initTheme, ThemeToggle } from "../lib/theme.tsx";
import { ToastProvider } from "../lib/toast.tsx";
import { ConvsPage, KnowledgePage, PeoplePage } from "./ContextMisc.tsx";
import { ProjectsPage } from "./Projects.tsx";
import { TodayPage } from "./Today.tsx";

const META: Meta = {
  version: "0.2.0",
  owner: { open_id: "ou_test", timezone: "Asia/Shanghai" },
  harnesses: ["claude"],
  roles: { brain: "claude", reviewer: "claude", default_harness: "claude" },
  repos: [],
  providers: [],
  features: { cards: true, delivery: false, usage: true, settings: true, doctor: false, context: true },
  lark_web: "https://feishu.cn",
};

function makeToday(): CtxToday {
  const now = Date.now();
  return {
    date: "2026-12-05",
    focus: [],
    asks: [
      {
        id: "itm_ask",
        title: "回复灰度阈值",
        kind: "ask_me",
        status: "open",
        priority: "high",
        project_id: "prj_1",
        project_name: "核心网关",
        due: null,
        counterpart: "张三",
        next_step: "",
        confidence: 0.9,
        source: "im",
        strong_key: "",
        first_seen: now - 3600_000,
        last_seen: now - 60_000,
        closed_at: null,
        close_reason: "",
        snooze_until: null,
        score: 80,
        why: ["别人在等你"],
        needs_review: false,
        feedback: "",
        url: "",
        draft_kind: "",
      },
    ],
    commitments: [
      {
        id: "itm_comm",
        title: "补齐连接池压测报告",
        kind: "my_commitment",
        status: "open",
        priority: "medium",
        project_id: "prj_1",
        project_name: "核心网关",
        due: null,
        counterpart: "李四",
        next_step: "",
        confidence: 0.88,
        source: "im",
        strong_key: "",
        first_seen: now - 3600_000,
        last_seen: now - 60_000,
        closed_at: null,
        close_reason: "",
        snooze_until: null,
        score: 70,
        why: ["你答应过"],
        needs_review: false,
        feedback: "",
        url: "",
        draft_kind: "",
      },
    ],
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
      last_cycle: now - 120_000,
      last_error: "",
      running: false,
      sources: [],
      pending_obs: 0,
      totals: { projects: 1, open_items: 2, knowledge: 1, people: 1 },
      understand_enabled: true,
    },
  };
}

describe("控制台视觉与交互改进", () => {
  afterEach(() => {
    window.localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
  });

  it("ThemeToggle 正确切换亮/暗/跟随系统并持久化到 localStorage", async () => {
    const user = userEvent.setup();
    initTheme();
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);

    render(<ThemeToggle />);

    await user.click(screen.getByRole("radio", { name: "深色模式" }));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(window.localStorage.getItem("ctx-theme")).toBe("dark");

    await user.click(screen.getByRole("radio", { name: "浅色模式" }));
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(window.localStorage.getItem("ctx-theme")).toBe("light");

    await user.click(screen.getByRole("radio", { name: "跟随系统" }));
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    expect(window.localStorage.getItem("ctx-theme")).toBe("system");

    // 方向键切换焦点与激活状态
    const sysRadio = screen.getByRole("radio", { name: "跟随系统" });
    sysRadio.focus();
    await user.keyboard("{ArrowRight}");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.activeElement).toBe(screen.getByRole("radio", { name: "浅色模式" }));
    await user.keyboard("{End}");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.activeElement).toBe(screen.getByRole("radio", { name: "深色模式" }));

    // localStorage 读取抛错时安全降级为 system
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    expect(initTheme()).toBe("system");
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
  });

  it("TodayPage 存在逾期事项且 risks 为空时，逾期与风险脉冲条与落点一致", async () => {
    const user = userEvent.setup();
    const t = makeToday();
    const overdueAsk = {
      ...t.asks[0],
      id: "itm_overdue",
      title: "逾期未回灰度名单",
      due: Date.now() - 30 * 60_000,
    };
    t.asks = [overdueAsk];
    t.due_soon = [overdueAsk];
    t.risks = [];
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(t), { status: 200 }));

    render(
      <MemoryRouter>
        <MetaProvider value={META}>
          <ToastProvider>
            <TodayPage />
          </ToastProvider>
        </MetaProvider>
      </MemoryRouter>,
    );

    const pulseBtn = await screen.findByRole("button", { name: /逾期与风险.*1.*需要优先止损/ });
    await user.click(pulseBtn);

    const riskTab = screen.getByRole("tab", { name: /逾期与风险/ });
    expect(riskTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("link", { name: "逾期未回灰度名单" })).toBeTruthy();
  });

  it("TodayPage 点击脉搏条指标会切换到对应 Lanes Tab", async () => {
    const user = userEvent.setup();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(makeToday()), { status: 200 }));

    render(
      <MemoryRouter>
        <MetaProvider value={META}>
          <ToastProvider>
            <TodayPage />
          </ToastProvider>
        </MetaProvider>
      </MemoryRouter>,
    );

    const commitTab = await screen.findByRole("tab", { name: /你答应过/ });
    expect(commitTab.getAttribute("aria-selected")).toBe("false");

    const pulseBtn = screen.getByRole("button", { name: /你答应过.*承诺推进与交付/ });
    await user.click(pulseBtn);

    expect(commitTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("link", { name: "补齐连接池压测报告" })).toBeTruthy();
  });

  it("KnowledgePage 按类型筛选并支持清除搜索重置", async () => {
    const user = userEvent.setup();
    const ks: CtxKnowledgeView[] = [
      {
        id: "kn_1",
        project_id: "prj_1",
        project_name: "核心网关",
        kind: "decision",
        title: "连接池超时统一 5s",
        content: "所有下游 HTTP 客户端超时保持 5s。",
        confidence: 0.95,
        updated: Date.now(),
        evidence: [],
      },
      {
        id: "kn_2",
        project_id: "prj_1",
        project_name: "核心网关",
        kind: "howto",
        title: "本地回放流量指引",
        content: "使用 replay 脚本回放测试环境请求。",
        confidence: 0.9,
        updated: Date.now(),
        evidence: [],
      },
    ];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("q=")) return new Response(JSON.stringify([ks[0]]), { status: 200 });
      return new Response(JSON.stringify(ks), { status: 200 });
    });

    render(
      <MemoryRouter>
        <ToastProvider>
          <KnowledgePage />
        </ToastProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("连接池超时统一 5s")).toBeTruthy();
    expect(screen.getByText("本地回放流量指引")).toBeTruthy();

    await user.click(screen.getByRole("tab", { name: /做法/ }));
    expect(screen.queryByText("连接池超时统一 5s")).toBeNull();
    expect(screen.getByText("本地回放流量指引")).toBeTruthy();

    await user.click(screen.getByRole("tab", { name: /全部/ }));
    const search = screen.getByRole("searchbox", { name: "搜索知识" });
    await user.type(search, "超时{Enter}");
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith("/api/context/knowledge?q=%E8%B6%85%E6%97%B6", expect.anything()));

    await user.click(screen.getByRole("button", { name: "清除搜索" }));
    await waitFor(() => expect(fetchSpy).toHaveBeenLastCalledWith("/api/context/knowledge", expect.anything()));
  });

  it("PeoplePage 与 ConvsPage 本地即时过滤且不额外触发 fetch", async () => {
    const user = userEvent.setup();
    const people: CtxPersonView[] = [
      { id: "p_1", name: "王五", relation: "后端负责人", projects: ["核心网关"], open_items: 2, last_seen: Date.now() },
      { id: "p_2", name: "赵六", relation: "QA", projects: ["发布平台"], open_items: 0, last_seen: Date.now() },
    ];
    const convs: CtxConvFocusView[] = [
      {
        conv: "oc_1",
        name: "核心网关值班群",
        chat_type: "group",
        tier: "focus",
        override: "auto",
        auto_tier: "focus",
        why: ["关联 2 个未关事项"],
        open_items: 2,
        open_conflicts: 0,
        active_projects: ["核心网关"],
        obs_14d: 40,
        my_msgs_14d: 5,
        at_me_14d: 2,
        pending_obs: 0,
        last_msg: Date.now(),
        last_me: Date.now(),
        next_digest_at: null,
      },
      {
        conv: "oc_2",
        name: "全员闲聊大群",
        chat_type: "group",
        tier: "digest",
        override: "auto",
        auto_tier: "digest",
        why: ["低频汇总"],
        open_items: 0,
        open_conflicts: 0,
        active_projects: [],
        obs_14d: 200,
        my_msgs_14d: 0,
        at_me_14d: 0,
        pending_obs: 0,
        last_msg: Date.now(),
        last_me: 0,
        next_digest_at: null,
      },
    ];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/context/people") return new Response(JSON.stringify(people), { status: 200 });
      if (url === "/api/context/convs") return new Response(JSON.stringify(convs), { status: 200 });
      return new Response("[]", { status: 200 });
    });

    const { unmount } = render(
      <MemoryRouter>
        <ToastProvider>
          <PeoplePage />
        </ToastProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("王五")).toBeTruthy();
    expect(screen.getByText("赵六")).toBeTruthy();
    await user.type(screen.getByRole("searchbox", { name: "搜索人" }), "后端");
    expect(screen.getByText("王五")).toBeTruthy();
    expect(screen.queryByText("赵六")).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    unmount();

    render(
      <MemoryRouter>
        <ToastProvider>
          <ConvsPage />
        </ToastProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByText("核心网关值班群")).toBeTruthy();
    expect(screen.getByText("全员闲聊大群")).toBeTruthy();
    await user.type(screen.getByRole("searchbox", { name: "搜索会话" }), "值班");
    expect(screen.getByText("核心网关值班群")).toBeTruthy();
    expect(screen.queryByText("全员闲聊大群")).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("ProjectsPage 严格保留后端最近活跃排序，交错渲染独立项目与分组项目", async () => {
    const now = Date.now();
    const projects: CtxProjectSummary[] = [
      {
        id: "prj_top_standalone",
        name: "最新独立热修",
        description: "",
        my_role: "Owner",
        stage: "进行中",
        status: "active",
        muted: false,
        health: "ok",
        open_items: 2,
        high_items: 0,
        last_activity: now - 60_000,
        refs: [],
        parent_id: "",
        parent_name: "",
        children: 0,
      },
      {
        id: "prj_mid_parent",
        name: "较早父项目",
        description: "",
        my_role: "Owner",
        stage: "灰度中",
        status: "active",
        muted: false,
        health: "risk",
        open_items: 3,
        high_items: 1,
        last_activity: now - 3600_000,
        refs: [],
        parent_id: "",
        parent_name: "",
        children: 1,
      },
      {
        id: "prj_mid_child",
        name: "子项目 A",
        description: "",
        my_role: "",
        stage: "",
        status: "active",
        muted: false,
        health: "ok",
        open_items: 1,
        high_items: 0,
        last_activity: now - 3600_000,
        refs: [],
        parent_id: "prj_mid_parent",
        parent_name: "较早父项目",
        children: 0,
      },
      {
        id: "prj_old_standalone",
        name: "最早独立归档前项目",
        description: "",
        my_role: "",
        stage: "",
        status: "active",
        muted: false,
        health: "ok",
        open_items: 0,
        high_items: 0,
        last_activity: now - 86_400_000,
        refs: [],
        parent_id: "",
        parent_name: "",
        children: 0,
      },
    ];
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(projects), { status: 200 }));

    render(
      <MemoryRouter>
        <ToastProvider>
          <ProjectsPage />
        </ToastProvider>
      </MemoryRouter>,
    );

    await screen.findByRole("link", { name: "最新独立热修" });
    const links = screen.getAllByRole("link").map((el) => el.textContent);
    expect(links).toEqual(["最新独立热修", "较早父项目", "子项目 A", "最早独立归档前项目"]);
  });

  it("ThemeToggle 监听 storage 事件同步跨标签主题，TodayPage 脉搏条带 group 语义", async () => {
    const { unmount } = render(<ThemeToggle />);

    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "ctx-theme", newValue: "dark" }));
    });
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(screen.getByRole("radio", { name: "深色模式" }).getAttribute("aria-checked")).toBe("true");

    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "ctx-theme", newValue: null }));
    });
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    expect(screen.getByRole("radio", { name: "跟随系统" }).getAttribute("aria-checked")).toBe("true");

    unmount();

    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(makeToday()), { status: 200 }));
    render(
      <MemoryRouter>
        <MetaProvider value={META}>
          <ToastProvider>
            <TodayPage />
          </ToastProvider>
        </MetaProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByRole("group", { name: "今日工作概览" })).toBeTruthy();
  });
});
