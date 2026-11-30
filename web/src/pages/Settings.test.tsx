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
  features: { cards: true, delivery: true, usage: true, settings: true, doctor: true, candidates: true, context: false },
  lark_web: "https://feishu.cn",
};

function makeSettingsView(overrides: Partial<SettingsView> = {}): SettingsView {
  return {
    file: "/tmp/config.yaml",
    restart_required: false,
    hot_reload: {
      roles: true,
      dispatch: true,
      acceptance: true,
      budget: true,
      notify: true,
      schedules: false,
      delivery: true,
    },
    config: {
      harnesses: {
        claude: { agent: "claude", model: "sonnet" },
        codex: { agent: "codex" },
      },
      roles: { brain: "claude", reviewer: "codex" },
      dispatch: { default_harness: "codex", max_parallel: 2, timeout_sec: 3600, fix_rounds: 1, max_attempts: 2, repos: {} },
      acceptance: { on_unverified: "needs_human", review_retries: 1, review_timeout_sec: 1200, verify_timeout_sec: 1800 },
      budget: { daily_usd: 10, per_task_usd: 2, pricing: {} },
      notify: { quiet_start: "", quiet_end: "", types: { candidate: true, progress: true, result: true, failure: true, brief: true } },
      schedules: { capture: "*/15 * * * *", dispatch: "*/5 * * * *", brief_morning: "30 8 * * 1-5", brief_evening: "30 18 * * 1-5" },
      delivery: { default_provider: "", providers: {}, discard_retention_days: 7 },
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
    // Verify only the changed leaf was sent in PUT body
    const putInit = fetchSpy.mock.calls[1][1] as RequestInit;
    expect(putInit.method).toBe("PUT");
    expect(JSON.parse(String(putInit.body))).toEqual({ budget: { daily_usd: -5 } });

    // Top banner + field-level inline error both show the message
    const alerts = await screen.findAllByRole("alert");
    expect(alerts.some((el) => el.textContent?.includes("没有保存：有 1 处需要修改"))).toBe(true);
    expect(dailyInput.getAttribute("aria-invalid")).toBe("true");
    const field = dailyInput.closest('[data-path="budget.daily_usd"]');
    expect(field?.textContent).toContain("每日预算不能为负数");
  });

  it("displays restart_required banner after saving cold-reload settings", async () => {
    const user = userEvent.setup();
    const view = makeSettingsView();
    const updatedView = makeSettingsView({
      restart_required: true,
      config: {
        ...view.config,
        schedules: { capture: "*/10 * * * *", dispatch: "*/5 * * * *", brief_morning: "30 8 * * 1-5", brief_evening: "30 18 * * 1-5" },
      },
    });
    const okRes: SettingsUpdateResult = { ok: true, errors: [], restart_required: true };

    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify(view), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(okRes), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(updatedView), { status: 200 }));

    renderSettings();

    const cronInput = await screen.findByLabelText("收集候选任务");
    await user.clear(cronInput);
    await user.type(cronInput, "*/10 * * * *");
    await user.click(screen.getByRole("button", { name: "保存" }));

    const banners = await screen.findAllByRole("status");
    expect(banners.some((b) => b.textContent?.includes("需要重启常驻进程"))).toBe(true);
  });

  it("sends null in patch when deleting a configured provider so YAML removes the key", async () => {
    const user = userEvent.setup();
    const view = makeSettingsView();
    view.config.delivery = {
      default_provider: "",
      discard_retention_days: 7,
      providers: {
        gh: { type: "github", token_env: "GITHUB_TOKEN", remote: "origin" },
      },
    };
    const okRes: SettingsUpdateResult = { ok: true, errors: [], restart_required: false };
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify(view), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(okRes), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(makeSettingsView()), { status: 200 }));

    renderSettings();
    const delBtn = await screen.findByRole("button", { name: "删除代码平台 gh" });
    await user.click(delBtn);
    await user.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(3));
    const putInit = fetchSpy.mock.calls[1][1] as RequestInit;
    expect(JSON.parse(String(putInit.body))).toEqual({ delivery: { providers: { gh: null } } });
  });

  it("edits context.schedule active/idle fields with incremental patch and hot reload", async () => {
    const user = userEvent.setup();
    const baseContext = {
      understand: true,
      nudge: true,
      sources: { meego: true, im: true, minutes: true, calendar: true, tasks: true, docs: true },
      harness: "",
      groups: "spoken",
      max_groups: 40,
      min_confidence: 0.5,
      legacy_days: 180,
      schedule: { active_start: "10:00", active_end: "23:30", active_interval_min: 10, idle_interval_min: 60 },
      morning: "30 8 * * 1-5",
      evening: "30 18 * * 1-5",
      weekly: "0 17 * * 5",
      autonomy: { auto_close: true, mute_legacy: true, create_own_todo: false },
      personal_web: { enabled: false, fast_lane: true, pre_draft: false, send_replies: false, agent_trigger: false, debounce_ms: 2500 },
    };
    const view = makeSettingsView({
      hot_reload: { ...makeSettingsView().hot_reload, context: true },
      config: { ...makeSettingsView().config, context: baseContext },
    });
    const updatedView = makeSettingsView({
      hot_reload: view.hot_reload,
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
    const baseContext = {
      understand: true,
      nudge: true,
      sources: { meego: true, im: true, minutes: true, calendar: true, tasks: true, docs: true },
      harness: "",
      groups: "spoken",
      max_groups: 40,
      min_confidence: 0.5,
      legacy_days: 180,
      schedule: { active_start: "10:00", active_end: "23:30", active_interval_min: 10, idle_interval_min: 0 },
      morning: "30 8 * * 1-5",
      evening: "30 18 * * 1-5",
      weekly: "0 17 * * 5",
      autonomy: { auto_close: true, mute_legacy: true, create_own_todo: false },
      personal_web: { enabled: false, fast_lane: true, pre_draft: false, send_replies: false, agent_trigger: false, debounce_ms: 2500 },
    };
    const view = makeSettingsView({
      hot_reload: { ...makeSettingsView().hot_reload, context: true },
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

  it("hot-saves context.personal_web.agent_trigger without restart banner", async () => {
    const user = userEvent.setup();
    const baseContext = {
      understand: true,
      nudge: true,
      sources: { meego: true, im: true, minutes: true, calendar: true, tasks: true, docs: true },
      harness: "",
      groups: "spoken",
      max_groups: 40,
      min_confidence: 0.5,
      legacy_days: 180,
      schedule: { active_start: "10:00", active_end: "23:30", active_interval_min: 10, idle_interval_min: 60 },
      morning: "30 8 * * 1-5",
      evening: "30 18 * * 1-5",
      weekly: "0 17 * * 5",
      autonomy: { auto_close: true, mute_legacy: true, create_own_todo: false },
      personal_web: { enabled: true, fast_lane: true, pre_draft: false, send_replies: true, agent_trigger: false, debounce_ms: 2500 },
    };
    const view = makeSettingsView({
      hot_reload: { ...makeSettingsView().hot_reload, context: true },
      config: { ...makeSettingsView().config, context: baseContext },
    });
    const updatedView = makeSettingsView({
      hot_reload: view.hot_reload,
      config: {
        ...view.config,
        context: {
          ...baseContext,
          personal_web: { ...baseContext.personal_web, agent_trigger: true },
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
    const toggle = await screen.findByLabelText(/个人会话 @自己 \/ 他人 @我 \+ \/pa 触发 Agent/);
    await user.click(toggle);
    await user.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(3));
    const putInit = fetchSpy.mock.calls[1][1] as RequestInit;
    expect(JSON.parse(String(putInit.body))).toEqual({
      context: { personal_web: { agent_trigger: true } },
    });
    expect(screen.queryByText(/需要重启常驻进程/)).toBeNull();
  });

  it("hot-saves context.session.* without restart banner", async () => {
    const user = userEvent.setup();
    const baseContext = {
      understand: true,
      nudge: true,
      sources: { meego: true, im: true, minutes: true, calendar: true, tasks: true, docs: true },
      harness: "",
      groups: "smart",
      focus: { spoken_watch_hours: 24, digest_interval_min: 180 },
      session: { mode: "project", max_turns: 20, max_age_hours: 24, delete_rotated: true },
      max_groups: 40,
      min_confidence: 0.5,
      legacy_days: 180,
      schedule: { active_start: "10:00", active_end: "23:30", active_interval_min: 10, idle_interval_min: 60 },
      morning: "30 8 * * 1-5",
      evening: "30 18 * * 1-5",
      weekly: "0 17 * * 5",
      autonomy: { auto_close: true, mute_legacy: true, create_own_todo: false },
      personal_web: { enabled: false, fast_lane: true, pre_draft: false, send_replies: false, agent_trigger: false, debounce_ms: 2500 },
    };
    const view = makeSettingsView({
      hot_reload: { ...makeSettingsView().hot_reload, context: true },
      config: { ...makeSettingsView().config, context: baseContext },
    });
    const updatedView = makeSettingsView({
      hot_reload: view.hot_reload,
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

  it("hot-saves kb.llm_wiki.sync_context without restart banner", async () => {
    const user = userEvent.setup();
    const baseKb = {
      enabled: true,
      provider: "llm_wiki",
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
    };
    const view = makeSettingsView({
      hot_reload: { ...makeSettingsView().hot_reload, kb: true },
      config: { ...makeSettingsView().config, kb: baseKb },
    });
    const updatedView = makeSettingsView({
      hot_reload: view.hot_reload,
      config: {
        ...view.config,
        kb: { ...baseKb, llm_wiki: { ...baseKb.llm_wiki, sync_context: false, rescan_cooldown_min: 60 } },
      },
    });
    const okRes: SettingsUpdateResult = { ok: true, errors: [], restart_required: false };
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify(view), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(okRes), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(updatedView), { status: 200 }));

    renderSettings();
    const toggle = await screen.findByLabelText(/工作图谱知识自动同步到 LLM Wiki/);
    await user.click(toggle);
    const cooldownInput = screen.getByLabelText("自动编织冷却间隔（分钟）");
    await user.clear(cooldownInput);
    await user.type(cooldownInput, "60");
    await user.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(3));
    const putInit = fetchSpy.mock.calls[1][1] as RequestInit;
    expect(JSON.parse(String(putInit.body))).toEqual({
      kb: { llm_wiki: { sync_context: false, rescan_cooldown_min: 60 } },
    });
    expect(screen.queryByText(/需要重启常驻进程/)).toBeNull();
  });
});
