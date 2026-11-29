import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { CtxConvFocusView } from "../api/types.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { ConvsPage } from "./ContextMisc.tsx";

const CONVS: CtxConvFocusView[] = [
  {
    conv: "oc_focus",
    name: "Hotfix 1110 群",
    chat_type: "group",
    tier: "focus",
    override: "auto",
    auto_tier: "focus",
    why: ["关联 5 个未关事项 · MA 1110 热修复"],
    open_items: 5,
    open_conflicts: 0,
    active_projects: ["MA 1110 热修复"],
    obs_14d: 80,
    my_msgs_14d: 12,
    at_me_14d: 8,
    pending_obs: 0,
    last_msg: Date.now() - 60_000,
    last_me: Date.now() - 120_000,
    next_digest_at: null,
  },
  {
    conv: "oc_big",
    name: "和 ark agent 一起进步",
    chat_type: "group",
    tier: "digest",
    override: "auto",
    auto_tier: "digest",
    why: ["大群（近 14 天 312 条，个人参与 4%），关联 2 个未关事项，转为低频汇总"],
    open_items: 2,
    open_conflicts: 1,
    active_projects: ["方舟 Managed Agents"],
    obs_14d: 312,
    my_msgs_14d: 7,
    at_me_14d: 5,
    pending_obs: 4,
    last_msg: Date.now() - 300_000,
    last_me: Date.now() - 86_400_000,
    next_digest_at: Date.now() + 90 * 60_000,
  },
  {
    conv: "oc_cold",
    name: "私聊：MLOps 变更中心",
    chat_type: "bot",
    tier: "cold",
    override: "auto",
    auto_tier: "cold",
    why: ["近 14 天机器人推送 78 条未产出有效事项，已自动降级"],
    open_items: 0,
    open_conflicts: 0,
    active_projects: [],
    obs_14d: 78,
    my_msgs_14d: 0,
    at_me_14d: 0,
    pending_obs: 0,
    last_msg: Date.now() - 600_000,
    last_me: 0,
    next_digest_at: null,
  },
  {
    conv: "oc_muted_manual",
    name: "手动静音群",
    chat_type: "group",
    tier: "muted",
    override: "muted",
    auto_tier: "focus",
    why: ["已手动静音", "关联 1 个未关事项"],
    open_items: 1,
    open_conflicts: 0,
    active_projects: [],
    obs_14d: 10,
    my_msgs_14d: 3,
    at_me_14d: 1,
    pending_obs: 0,
    last_msg: Date.now() - 700_000,
    last_me: Date.now() - 700_000,
    next_digest_at: null,
  },
  {
    conv: "oc_config_denied",
    name: "配置排除群",
    chat_type: "group",
    tier: "muted",
    override: "auto",
    auto_tier: "muted",
    why: ["命中排除规则 groups_deny"],
    open_items: 0,
    open_conflicts: 0,
    active_projects: [],
    obs_14d: 0,
    my_msgs_14d: 0,
    at_me_14d: 0,
    pending_obs: 0,
    last_msg: 0,
    last_me: 0,
    next_digest_at: null,
  },
];

function renderConvs() {
  return render(
    <MemoryRouter initialEntries={["/convs"]}>
      <ToastProvider>
        <ConvsPage />
      </ToastProvider>
    </MemoryRouter>,
  );
}

describe("ConvsPage", () => {
  it("renders conversation focus tiers, filters by tab, and dispatches context.conv_focus", async () => {
    const user = userEvent.setup();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify(CONVS), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, message: "已固定为重点关注", target: "oc_cold" }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify(CONVS.map((c) => (c.conv === "oc_cold" ? { ...c, tier: "focus", override: "focus" } : c))),
          { status: 200 },
        ),
      );

    renderConvs();

    expect(await screen.findByText("Hotfix 1110 群")).toBeTruthy();
    expect(screen.getByText("和 ark agent 一起进步")).toBeTruthy();
    expect(screen.getByText("私聊：MLOps 变更中心")).toBeTruthy();
    expect(screen.getByText(/关联 5 个未关事项/)).toBeTruthy();
    // 配置排除项不渲染可改下拉框；手动静音项保留真实 auto_tier（重点关注）
    expect(screen.getByText("配置排除（不可改）")).toBeTruthy();
    expect(screen.queryByLabelText("调整 配置排除群 的关注等级")).toBeNull();
    const mutedSel = screen.getByLabelText("调整 手动静音群 的关注等级");
    expect(mutedSel.textContent).toContain("自动（重点关注）");

    // Filter to digest tab
    await user.click(screen.getByRole("tab", { name: /低频汇总/ }));
    expect(screen.getByText("和 ark agent 一起进步")).toBeTruthy();
    expect(screen.queryByText("Hotfix 1110 群")).toBeNull();

    // Switch back to all and override oc_cold to focus
    await user.click(screen.getByRole("tab", { name: /全部/ }));
    const sel = screen.getByLabelText("调整 私聊：MLOps 变更中心 的关注等级");
    await user.selectOptions(sel, "focus");

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(3));
    const cmdCall = fetchSpy.mock.calls[1];
    expect(String(cmdCall[0])).toBe("/api/commands/context.conv_focus");
    expect(JSON.parse(String((cmdCall[1] as RequestInit).body))).toEqual({
      args: { conv: "oc_cold", mode: "focus", name: "私聊：MLOps 变更中心" },
    });
  });
});
