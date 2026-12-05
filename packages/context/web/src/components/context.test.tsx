import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import type { CtxDraftView, CtxItemView } from "../api/types.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { DraftEditor, ItemRow } from "./context.tsx";

function makeDraft(overrides: Partial<CtxDraftView> = {}): CtxDraftView {
  return {
    id: "drf_1",
    item_id: "",
    project_id: "",
    kind: "weekly_report",
    status: "proposed",
    target_label: "LLM Wiki · 周报 2026-11-30",
    content: "## 本周进展\n- 完成 LLM Wiki 接入",
    url: "",
    error: "",
    created: Date.now() - 60_000,
    updated: Date.now(),
    ...overrides,
  };
}

function renderDraft(d: CtxDraftView) {
  return render(
    <MemoryRouter>
      <ToastProvider>
        <DraftEditor d={d} />
      </ToastProvider>
    </MemoryRouter>,
  );
}

describe("DraftEditor", () => {
  it("renders non-HTTP LLM Wiki path as inline code instead of broken external link", () => {
    renderDraft(
      makeDraft({
        status: "sent",
        url: "raw/sources/avatar/weekly/2026-11-30.md",
      }),
    );

    const code = screen.getByText("raw/sources/avatar/weekly/2026-11-30.md");
    expect(code.tagName).toBe("CODE");
    expect(screen.queryByRole("link", { name: /打开文档/ })).toBeNull();
  });

  it("renders HTTP doc URL as external link and uses provider-neutral confirm dialog text", async () => {
    const user = userEvent.setup();
    renderDraft(
      makeDraft({
        status: "proposed",
        url: "https://feishu.cn/docx/abc123",
      }),
    );

    const link = screen.getByRole("link", { name: /打开会话/ });
    expect(link.getAttribute("href")).toBe("https://feishu.cn/docx/abc123");

    await user.click(screen.getByRole("button", { name: "新建文档" }));
    const dialog = screen.getByRole("dialog", { name: "新建周报文档？" });
    expect(dialog.textContent).toContain("将新建文档：");
    expect(dialog.textContent).not.toContain("我的文档库");
  });

  it("renders kb_entry draft with knowledge-base confirmation labels", async () => {
    const user = userEvent.setup();
    renderDraft(
      makeDraft({
        id: "drf_kb_1",
        kind: "kb_entry",
        status: "proposed",
        target_label: "稳定性治理 · 连接池超时规范（来源：派单 dispatch:local:1）",
        content: "连接池超时统一 5s",
      }),
    );

    expect(screen.getByText("知识沉淀")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "确认写入知识库" }));
    const dialog = screen.getByRole("dialog", { name: "确认写入知识库？" });
    expect(dialog.textContent).toContain("将写入知识库：");
  });
});

describe("ItemRow delegation badge", () => {
  it("shows latest delegation delivery badge and external PR link", () => {
    const it: CtxItemView = {
      id: "itm_d1",
      title: "修复并发死锁",
      kind: "ask_me",
      status: "open",
      priority: "high",
      project_id: "prj_1",
      project_name: "核心引擎",
      due: null,
      counterpart: "张三",
      next_step: "",
      confidence: 0.9,
      source: "im",
      strong_key: "",
      first_seen: Date.now() - 60_000,
      last_seen: Date.now(),
      closed_at: null,
      close_reason: "",
      snooze_until: null,
      score: 80,
      why: [],
      needs_review: false,
      feedback: "",
      url: "",
      draft_kind: "",
      delegations: [
        {
          dispatch_id: "dispatch:ctx:itm_d1:2",
          rev: 12,
          state: "accepted",
          delivery: "pr_open",
          delivery_url: "https://github.com/org/repo/pull/42",
          summary: "修复并发死锁",
          updated: Date.now(),
        },
      ],
    };

    render(
      <MemoryRouter>
        <ToastProvider>
          <ul>
            <ItemRow it={it} />
          </ul>
        </ToastProvider>
      </MemoryRouter>,
    );

    expect(screen.getByText("Agent · 已提 PR")).toBeTruthy();
    const pr = screen.getByRole("link", { name: /查看 PR/ });
    expect(pr.getAttribute("href")).toBe("https://github.com/org/repo/pull/42");
  });
});
