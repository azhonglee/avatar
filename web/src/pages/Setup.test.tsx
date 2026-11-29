import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DoctorReport, Meta, SetupStatusView } from "../api/types.ts";
import { App } from "../App.tsx";
import { ToastProvider } from "../lib/toast.tsx";

const meta: Meta = {
  version: "0.2.0",
  owner: { open_id: "ou_test", timezone: "Asia/Shanghai" },
  harnesses: ["claude", "codex"],
  roles: { brain: "claude", reviewer: "codex", default_harness: "claude" },
  repos: [],
  providers: [],
  features: { cards: true, delivery: true, usage: true, settings: true, doctor: true, candidates: true, context: true },
  lark_web: "https://feishu.cn",
};

const doctorReport: DoctorReport = {
  ready: true,
  checks: [
    { id: "node", title: "Node.js 版本", status: "ok", detail: "Node 22.15.0", fix: "" },
    { id: "lark_auth", title: "飞书登录", status: "ok", detail: "张三（ou_test）", fix: "" },
  ],
};

const setupStatus = (overrides: Partial<SetupStatusView> = {}): SetupStatusView => ({
  events: [
    { key: "im.message.receive_v1", kind: "event", what: "私聊机器人发指令", enabled: true },
    { key: "card.action.trigger", kind: "callback", what: "卡片上的按钮 / 表单（回调）", enabled: true },
  ],
  handshake: {
    mode: "",
    last_sent_at: null,
    last_verified_at: null,
    last_nonce: "",
    verified: false,
  },
  context: {
    enabled: true,
    last_cycle: null,
    running: false,
  },
  repos_count: 0,
  cards_enabled: true,
  ...overrides,
});

function renderSetup(statusData: SetupStatusView) {
  const posts: { name: string; args: unknown }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const ok = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
    if (init?.method === "POST") {
      const name = url.split("/").pop()!;
      posts.push({ name, args: JSON.parse(String(init.body)).args });
      return ok({ ok: true, message: "已执行", target: "hs_1" });
    }
    if (url === "/api/meta") return ok(meta);
    if (url === "/api/setup/status") return ok(statusData);
    if (url === "/api/doctor") return ok(doctorReport);
    return ok({});
  });

  render(
    <MemoryRouter initialEntries={["/setup"]}>
      <ToastProvider>
        <App live={false} />
      </ToastProvider>
    </MemoryRouter>,
  );
  return posts;
}

afterEach(() => vi.restoreAllMocks());

describe("初始化向导与就绪清单页", () => {
  it("展示快速就绪清单、飞书事件与回调对照，并支持发送联通测试卡与触发首轮采集", async () => {
    const posts = renderSetup(setupStatus());
    const user = userEvent.setup();

    expect(await screen.findByRole("heading", { name: "初始化向导" })).toBeTruthy();
    expect(await screen.findByText("飞书双向通信验证")).toBeTruthy();
    expect(await screen.findByText("一切就绪")).toBeTruthy();
    expect(screen.getByText("工作上下文首轮采集")).toBeTruthy();
    expect(screen.getByText("card.action.trigger")).toBeTruthy();
    expect(screen.getByText("im.message.receive_v1")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "发送联通测试卡" }));
    await waitFor(() => expect(posts).toContainEqual({ name: "setup.send_test_card", args: {} }));

    await user.click(screen.getByRole("button", { name: "立即采集一轮" }));
    await waitFor(() => expect(posts).toContainEqual({ name: "context.refresh", args: {} }));
  });

  it("握手已验证且已有首轮采集时展示完成态标签与「去今天」入口", async () => {
    renderSetup(
      setupStatus({
        handshake: {
          mode: "card",
          last_sent_at: Date.now() - 60_000,
          last_verified_at: Date.now() - 30_000,
          last_nonce: "hs_ok",
          verified: true,
        },
        context: {
          enabled: true,
          last_cycle: Date.now() - 120_000,
          running: false,
        },
        repos_count: 2,
      }),
    );

    expect(await screen.findByText("已打通")).toBeTruthy();
    expect(screen.getByText("已采集")).toBeTruthy();
    expect(screen.getByText("已配 2 个仓库")).toBeTruthy();
    expect(screen.getByRole("link", { name: "去「今天」" })).toBeTruthy();
  });

  it("M5 回归：cards_enabled=false 时展示私信联通验证而非永久卡在待点击卡片按钮", async () => {
    renderSetup(
      setupStatus({
        cards_enabled: false,
        handshake: {
          mode: "notify",
          last_sent_at: Date.now() - 10_000,
          last_verified_at: null,
          last_nonce: "",
          verified: false,
        },
      }),
    );

    expect(await screen.findByText("飞书私信联通验证")).toBeTruthy();
    expect(screen.getByText("已发测试私信")).toBeTruthy();
    expect(screen.queryByText("待点击卡片按钮")).toBeNull();
  });
});
