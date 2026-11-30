import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import type { CtxDraftView } from "../api/types.ts";
import { ToastProvider } from "../lib/toast.tsx";
import { DraftEditor } from "./context.tsx";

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
});
