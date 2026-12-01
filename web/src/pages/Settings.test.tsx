import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { Meta, SettingsUpdateResult, SettingsView } from "../api/types.ts";
import { MetaProvider } from "../lib/meta.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { SettingsPage } from "./Settings.tsx";

const META: Meta = {
  version: "0.1.0",
  owner: { open_id: "ou_test", timezone: "Asia/Shanghai" },
  harnesses: ["claude", "codex"],
  roles: { brain: "claude", reviewer: "codex", default_harness: "codex" },
  repos: [],
  providers: [],
  features: { cards: true, delivery: true, usage: true, settings: true, doctor: true, context: false },
  lark_web: "https://feishu.cn",
};

function makeBaseContext() {
  return {
    enabled: true,
    understand: true,
    sources: { meego: true, im: true, minutes: true, calendar: true, tasks: true, docs: true },
    harness: "",
    groups: "smart",
    focus: { spoken_watch_hours: 24, digest_interval_min: 180 },
    session: { mode: "project", max_turns: 20, max_age_hours: 24, delete_rotated: true },
    max_groups: 40,
    min_confidence: 0.5,
    legacy_days: 180,
    schedule: { active_start: "10:00", active_end: "23:30", active_interval_min: 10, idle_interval_min: 60 },
    proactive: {
      morning: "30 8 * * 1-5",
      evening: "30 18 * * 1-5",
      weekly: "0 17 * * 5",
      nudge: true,
      autonomy: { auto_close: true, mute_legacy: true, create_own_todo: false },
    },
    kb: {
      enabled: true,
      provider: "llm_wiki",
      external_scope: "shared_projects_and_manual",
      space_id: "",
      space_name: "个人知识库",
      nodes: ["00 Inbox"],
      minutes_notes: true,
      llm_wiki: {
        url: "http://127.0.0.1:19828",
        project: "current",
        token_env: "LLM_WIKI_API_TOKEN",
        token_file: "~/.config/llm-wiki/api-token",
        source_subdir: "avatar",
        sync_context: true,
        sync_min_confidence: 0.7,
        rescan_cooldown_min: 120,
      },
    },
  };
}

function makeSettingsView(overrides: Partial<SettingsView> = {}): SettingsView {
  return {
    file: "/tmp/config.yaml",
    restart_required: false,
    hot_reload: {
      roles: false,
      context: true,
      budget: true,
      notify: true,
      delivery: true,
    },
    config: {
      config_version: 2,
      harnesses: {
        claude: { agent: "claude", model: "sonnet" },
        codex: { agent: "codex" },
      },
      roles: { brain: "claude", reviewer: "codex" },
      budget: { daily_usd: 10, per_task_usd: 2, pricing: {} },
      notify: { quiet_start: "", quiet_end: "", types: { progress: true, result: true, failure: true, brief: true, nudge: true } },
      delivery: {
        enabled: true,
        default_provider: "",
        providers: {
          gh: { type: "github", token_env: "GITHUB_TOKEN", remote: "origin" },
        },
        draft_pr: false,
        discard_retention_days: 7,
        dispatch: {
          default_harness: "codex",
          max_parallel: 2,
          timeout_sec: 3600,
          fix_rounds: 1,
          max_attempts: 2,
          repos: { avatar: { path: "/tmp/avatar", verify: "npm test", provider: "gh", target_branch: "main" } },
        },
        acceptance: { on_unverified: "needs_human", review_retries: 1, review_timeout_sec: 1200, verify_timeout_sec: 1800 },
        gateway: { enabled: false, send_replies: false, agent_trigger: false, deny_chats: [] },
      },
    },
    ...overrides,
  };
}

function renderSettings() {
  return render(
    <MemoryRouter initialEntries={["/settings"]}>
      <ToastProvider>
        <MetaProvider value={META}>
          <SettingsPage />
        </MetaProvider>
      </ToastProvider>
    </MemoryRouter>,
  );
}

describe("SettingsPage", () => {
  it("displays field-level errors from SettingsUpdateResult.errors on 400", async () => {
    const user = userEvent.setup();
    const view = makeSettingsView();
    const errRes: SettingsUpdateResult = {
      ok: false,
      restart_required: false,
      errors: [{ path: "budget.daily_usd", message: "每日预算不能为负数" }],
    };

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify(view), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(errRes), { status: 400 }));

    renderSettings();

    const dailyInput = await screen.findByLabelText("每日预算");
    await user.clear(dailyInput);
    await user.type(dailyInput, "-5");

    const saveBtn = screen.getByRole("button", { name: "保存" });
    expect((saveBtn as HTMLButtonElement).disabled).toBe(false);
    await user.click(saveBtn);

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    const putInit = fetchSpy.mock.calls[1][1] as RequestInit;
    expect(putInit.method).toBe("PUT");
    expect(JSON.parse(String(putInit.body))).toEqual({ budget: { daily_usd: -5 } });

    const alerts = await screen.findAllByRole("alert");
    expect(alerts.some((el) => el.textContent?.includes("没有保存：有 1 处需要修改"))).toBe(true);
    expect(dailyInput.getAttribute("aria-invalid")).toBe("true");
    const field = dailyInput.closest('[data-path="budget.daily_usd"]');
    expect(field?.textContent).toContain("每日预算不能为负数");
  });

  it("displays restart_required banner after saving cold-reload settings", async () => {
    const user = userEvent.setup();
    const baseContext = makeBaseContext();
    const view = makeSettingsView({
      config: { ...makeSettingsView().config, context: baseContext },
    });
    const updatedView = makeSettingsView({
      restart_required: true,
      config: {
        ...view.config,
        context: { ...baseContext, proactive: { ...baseContext.proactive, morning: "0 9 * * 1-5" } },
      },
    });
    const okRes: SettingsUpdateResult = { ok: true, errors: [], restart_required: true };

    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify(view), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(okRes), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(updatedView), { status: 200 }));

    renderSettings();

    const cronInput = await screen.findByLabelText("晨间卡");
    await user.clear(cronInput);
    await user.type(cronInput, "0 9 * * 1-5");
    await user.click(screen.getByRole("button", { name: "保存" }));

    const banners = await screen.findAllByRole("status");
    expect(banners.some((b) => b.textContent?.includes("需要重启常驻进程"))).toBe(true);
  });

  it("renders high-risk fields (send_replies, agent_trigger, repos, providers) as read-only", async () => {
    const view = makeSettingsView();
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify(view), { status: 200 }));

    renderSettings();
    await screen.findByText("仓库（config.yaml 只读）");
    expect(screen.getByText("代码平台（config.yaml 只读）")).toBeTruthy();
    expect(screen.getByText("/tmp/avatar")).toBeTruthy();
    expect(screen.getByText("GITHUB_TOKEN")).toBeTruthy();
    // 高危代答与回复开关不是可交互 switch
    expect(screen.queryByRole("switch", { name: /允许经网关发送回复消息/ })).toBeNull();
    expect(screen.queryByRole("switch", { name: /个人会话开头 @自己 触发 Agent/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /添加仓库/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /添加代码平台/ })).toBeNull();
  });

  it("edits context.schedule active/idle fields with incremental patch and hot reload", async () => {
    const user = userEvent.setup();
    const baseContext = makeBaseContext();
    const view = makeSettingsView({
      config: { ...makeSettingsView().config, context: baseContext },
    });
    const updatedView = makeSettingsView({
      config: {
        ...view.config,
        context: {
          ...baseContext,
          schedule: { ...baseContext.schedule, active_start: "10:30", idle_interval_min: 30 },
        },
      },
    });
    const okRes: SettingsUpdateResult = { ok: true, errors: [], restart_required: false };
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify(view), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(okRes), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(updatedView), { status: 200 }));

    renderSettings();

    const startInput = await screen.findByLabelText("活跃时段开始");
    const idleInput = screen.getByLabelText("非活跃时段间隔");
    expect((startInput as HTMLInputElement).value).toBe("10:00");
    expect((idleInput as HTMLInputElement).value).toBe("60");

    await user.clear(startInput);
    await user.type(startInput, "10:30");
    await user.clear(idleInput);
    await user.type(idleInput, "30");
    await user.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(3));
    const putInit = fetchSpy.mock.calls[1][1] as RequestInit;
    expect(JSON.parse(String(putInit.body))).toEqual({
      context: { schedule: { active_start: "10:30", idle_interval_min: 30 } },
    });
    expect(screen.queryByText(/需要重启常驻进程/)).toBeNull();
  });

  it("sends empty string instead of null when clearing a numeric schedule field so backend validates it", async () => {
    const user = userEvent.setup();
    const baseContext = makeBaseContext();
    baseContext.schedule.idle_interval_min = 0;
    const view = makeSettingsView({
      config: { ...makeSettingsView().config, context: baseContext },
    });
    const errRes: SettingsUpdateResult = {
      ok: false,
      restart_required: false,
      errors: [{ path: "context.schedule.idle_interval_min", message: "无效输入：期望数字" }],
    };
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify(view), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(errRes), { status: 400 }));

    renderSettings();
    const idleInput = await screen.findByLabelText("非活跃时段间隔");
    await user.clear(idleInput);
    await user.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    const putInit = fetchSpy.mock.calls[1][1] as RequestInit;
    expect(JSON.parse(String(putInit.body))).toEqual({
      context: { schedule: { idle_interval_min: "" } },
    });
    const field = idleInput.closest('[data-path="context.schedule.idle_interval_min"]');
    expect(field?.textContent).toContain("无效输入：期望数字");
  });

  it("hot-saves delivery.gateway.deny_chats without restart banner", async () => {
    const user = userEvent.setup();
    const view = makeSettingsView();
    const baseDelivery = view.config.delivery as Record<string, Record<string, unknown>>;
    const updatedView = makeSettingsView({
      config: {
        ...view.config,
        delivery: {
          ...baseDelivery,
          gateway: { ...baseDelivery.gateway, deny_chats: ["oc_secret", "高管群"] },
        },
      },
    });
    const okRes: SettingsUpdateResult = { ok: true, errors: [], restart_required: false };
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify(view), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(okRes), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(updatedView), { status: 200 }));

    renderSettings();
    const denyBox = await screen.findByLabelText(/网关屏蔽会话/);
    await user.type(denyBox, "oc_secret\n高管群");
    await user.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(3));
    const putInit = fetchSpy.mock.calls[1][1] as RequestInit;
    expect(JSON.parse(String(putInit.body))).toEqual({
      delivery: { gateway: { deny_chats: ["oc_secret", "高管群"] } },
    });
    expect(screen.queryByText(/需要重启常驻进程/)).toBeNull();
  });

  it("hot-saves context.session.* without restart banner", async () => {
    const user = userEvent.setup();
    const baseContext = makeBaseContext();
    const view = makeSettingsView({
      config: { ...makeSettingsView().config, context: baseContext },
    });
    const updatedView = makeSettingsView({
      config: {
        ...view.config,
        context: { ...baseContext, session: { ...baseContext.session, mode: "ephemeral", max_turns: 30 } },
      },
    });
    const okRes: SettingsUpdateResult = { ok: true, errors: [], restart_required: false };
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify(view), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(okRes), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(updatedView), { status: 200 }));

    renderSettings();
    const modeSelect = await screen.findByLabelText("会话模式");
    await user.selectOptions(modeSelect, "ephemeral");
    const turnsInput = screen.getByLabelText("单会话轮转上限");
    await user.clear(turnsInput);
    await user.type(turnsInput, "30");
    await user.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(3));
    const putInit = fetchSpy.mock.calls[1][1] as RequestInit;
    expect(JSON.parse(String(putInit.body))).toEqual({
      context: { session: { mode: "ephemeral", max_turns: 30 } },
    });
    expect(screen.queryByText(/需要重启常驻进程/)).toBeNull();
  });

  it("hot-saves context.kb.* (including external_scope) without restart banner", async () => {
    const user = userEvent.setup();
    const baseContext = makeBaseContext();
    const view = makeSettingsView({
      config: { ...makeSettingsView().config, context: baseContext },
    });
    const updatedView = makeSettingsView({
      config: {
        ...view.config,
        context: {
          ...baseContext,
          kb: {
            ...baseContext.kb,
            external_scope: "manual_only",
            llm_wiki: { ...baseContext.kb.llm_wiki, sync_context: false, rescan_cooldown_min: 60 },
          },
        },
      },
    });
    const okRes: SettingsUpdateResult = { ok: true, errors: [], restart_required: false };
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify(view), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(okRes), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(updatedView), { status: 200 }));

    renderSettings();
    const scopeSelect = await screen.findByLabelText("外部群 / 代答检索范围");
    await user.selectOptions(scopeSelect, "manual_only");
    const toggle = screen.getByLabelText(/工作图谱知识自动同步到 LLM Wiki/);
    await user.click(toggle);
    const cooldownInput = screen.getByLabelText("自动编织冷却间隔（分钟）");
    await user.clear(cooldownInput);
    await user.type(cooldownInput, "60");
    await user.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(3));
    const putInit = fetchSpy.mock.calls[1][1] as RequestInit;
    expect(JSON.parse(String(putInit.body))).toEqual({
      context: {
        kb: {
          external_scope: "manual_only",
          llm_wiki: { sync_context: false, rescan_cooldown_min: 60 },
        },
      },
    });
    expect(screen.queryByText(/需要重启常驻进程/)).toBeNull();
  });
});
