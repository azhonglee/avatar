import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import {
  SetupBackSignal,
  SetupCancelledError,
  createAutoPromptIO,
  createTerminalPromptIO,
  displayWidth,
  renderNoteBox,
  stripAnsi,
  truncateDisplay,
  tuiWithSpinner,
  wrapDisplayLine,
} from "../src/tui.ts";

function makeFakeTtyStreams(columns = 80) {
  const input = new PassThrough() as PassThrough & {
    isTTY: boolean;
    isRaw: boolean;
    setRawMode: (mode: boolean) => void;
    rawModes: boolean[];
  };
  input.isTTY = true;
  input.isRaw = false;
  input.rawModes = [];
  input.setRawMode = (mode: boolean) => {
    input.isRaw = mode;
    input.rawModes.push(mode);
  };

  const chunks: string[] = [];
  const output = new PassThrough() as PassThrough & { isTTY: boolean; columns: number };
  output.isTTY = true;
  output.columns = columns;
  output.on("data", (d) => chunks.push(String(d)));

  return { input, output, getText: () => chunks.join("") };
}

describe("TUI 宽度与卡片渲染", () => {
  it("displayWidth 正确估算 ASCII / CJK / ANSI / 宽 Emoji 宽度，超长标题卡片不溢出且左右对齐", () => {
    assert.equal(displayWidth("hello"), 5);
    assert.equal(displayWidth("中文测试"), 8);
    assert.equal(displayWidth("\x1b[32m中文\x1b[39mAB"), 6);
    assert.equal(displayWidth("✅❌"), 4);
    assert.ok(displayWidth(truncateDisplay("这是一段非常非常长的等待文案用于窄屏截断测试", 16)) <= 16);

    const lines = renderNoteBox(
      "当前状态总览（/very/long/path/that/exceeds/standard/eighty/columns/config.yaml）",
      ["主力 AI    claude（经 acpx）", "飞书域名   https://feishu.cn"],
      {
        color: false,
        maxWidth: 50,
      },
    );
    assert.equal(lines.length, 4);
    const widths = lines.map((l) => displayWidth(l));
    assert.equal(new Set(widths).size, 1, `卡片所有行宽度应完全一致，实际：${widths.join(", ")}`);
    assert.ok(widths[0] <= 60, `超长标题卡片不应超出窄屏限制，实际宽度：${widths[0]}`);
  });

  it("wrapDisplayLine 对超长文本按宽度折行，但保留无空格 URL 完整不断行", () => {
    const wrapped = wrapDisplayLine("一二三四五六七八九十甲乙丙丁", 12);
    assert.ok(wrapped.length >= 2);
    assert.ok(wrapped.every((l) => displayWidth(l) <= 12));

    const url = "http://192.168.1.20:7878/login?ticket=1234567890.abcdef0123456789abcdef0123456789";
    assert.deepEqual(wrapDisplayLine(url, 30), [url]);
  });
});

describe("TUI 富终端交互（raw mode）", () => {
  it("choose 支持方向键、数字快选与确认后折叠为单行摘要", async () => {
    const { input, output, getText } = makeFakeTtyStreams();
    const io = createTerminalPromptIO(input, output, { isTTY: true, rich: true, color: false });

    const p1 = io.choose(
      "选择工作模式",
      [
        { value: "full", label: "完整模式" },
        { value: "det", label: "仅确定性采集" },
        { value: "disp", label: "仅派单" },
      ],
      "full",
      { summaryLabel: "工作模式" },
    );
    // 按下方向键 ↓ 再回车 → 选中第二项 det
    input.write("\x1b[B");
    input.write("\r");
    assert.equal(await p1, "det");
    assert.equal(input.isRaw, false, "交互结束后应退出 raw mode");
    assert.match(stripAnsi(getText()), /◇\s+工作模式 · 仅确定性采集/);

    // 数字键 3 直选第三项
    const p2 = io.choose("再次选择", [
      { value: "a", label: "A" },
      { value: "b", label: "B" },
      { value: "c", label: "C" },
    ]);
    input.write("3");
    assert.equal(await p2, "c");
    io.close();
  });

  it("choose 与 confirm 在 allowBack=true 时按 Esc 抛出 SetupBackSignal", async () => {
    const { input, output } = makeFakeTtyStreams();
    const io = createTerminalPromptIO(input, output, { isTTY: true, rich: true, color: false });

    const p1 = io.choose(
      "选模型",
      [
        { value: "claude", label: "Claude" },
        { value: "codex", label: "Codex" },
      ],
      "claude",
      { allowBack: true },
    );
    input.write("\x1b");
    await assert.rejects(() => p1, (e) => e instanceof SetupBackSignal);

    const p2 = io.confirm("继续吗", true, { allowBack: true });
    input.write("\x1b");
    await assert.rejects(() => p2, (e) => e instanceof SetupBackSignal);
    io.close();
  });

  it("confirm 支持方向键切换与 y/n 快选；Ctrl+C 抛出 SetupCancelledError 并恢复光标", async () => {
    const { input, output, getText } = makeFakeTtyStreams();
    const io = createTerminalPromptIO(input, output, { isTTY: true, rich: true, color: false });

    const p1 = io.confirm("启用网关", false);
    input.write("\x1b[C"); // 右键切换到 true
    input.write("\r");
    assert.equal(await p1, true);

    const p2 = io.confirm("确认取消", true);
    input.write("\x03");
    await assert.rejects(() => p2, (e) => e instanceof SetupCancelledError);
    assert.equal(io.cancelled, true);
    assert.equal(input.isRaw, false);
    assert.ok(getText().includes("\x1b[?25h"), "取消后必须恢复光标显示");
    io.close();
  });

  it("tuiWithSpinner 在成功与失败时均清理定时器并恢复光标", async () => {
    const { input, output, getText } = makeFakeTtyStreams();
    const io = createTerminalPromptIO(input, output, { isTTY: true, rich: true, color: false });

    const val = await tuiWithSpinner(io, "正在探测…", async (sp) => {
      sp.update("正在检查 CLI…");
      sp.succeed("本地环境就绪", "Node 22");
      return 42;
    });
    assert.equal(val, 42);
    assert.match(stripAnsi(getText()), /◇\s+本地环境就绪/);

    await assert.rejects(
      () =>
        tuiWithSpinner(io, "将失败", async () => {
          throw new Error("boom");
        }),
      /boom/,
    );
    assert.ok(getText().endsWith("\x1b[?25h") || getText().includes("\x1b[?25h"));
    io.close();
  });

  it("H1 回归：tuiWithSpinner 内启动 waitForSkipKey 保持 raw mode，支持 Enter 跳过与 Ctrl+C 立即取消", async () => {
    // 1) 按 Enter 立即触发 onSkip 并恢复 raw mode
    {
      const { input, output } = makeFakeTtyStreams(60);
      const io = createTerminalPromptIO(input, output, { isTTY: true, rich: true, color: false });
      const ac = new AbortController();
      let skipped = false;
      let cancelled = false;
      let skipPromise: Promise<void> = Promise.resolve();

      await tuiWithSpinner(io, "这是一段超过六十列宽度的超长等待文案用于验证窄终端不会折行刷屏…（30s 超时）", async (sp) => {
        skipPromise = io.waitForSkipKey!(
          ac.signal,
          () => {
            skipped = true;
            ac.abort();
          },
          () => {
            cancelled = true;
            ac.abort();
          },
        );
        assert.equal(input.isRaw, true, "spinner 启动后再注册 waitForSkipKey 必须保持 raw mode");
        input.write("\r");
        await skipPromise;
        sp.warn("已跳过");
      });

      assert.equal(skipped, true);
      assert.equal(cancelled, false);
      assert.equal(input.isRaw, false);
      io.close();
    }

    // 2) 按 Ctrl+C 触发 onCancel 且置 io.cancelled=true，不触发 onSkip 也不打印成功步骤
    {
      const { input, output, getText } = makeFakeTtyStreams(80);
      const io = createTerminalPromptIO(input, output, { isTTY: true, rich: true, color: false });
      const ac = new AbortController();
      let skipped = false;
      let cancelled = false;

      await tuiWithSpinner(io, "等待中…", async (sp) => {
        const skipPromise = io.waitForSkipKey!(
          ac.signal,
          () => {
            skipped = true;
            ac.abort();
          },
          () => {
            cancelled = true;
            ac.abort();
          },
        );
        input.write("\x03");
        await skipPromise;
        sp.succeed("不应打印的成功文案");
      });

      assert.equal(cancelled, true);
      assert.equal(skipped, false);
      assert.equal(io.cancelled, true);
      assert.equal(input.isRaw, false);
      assert.ok(!stripAnsi(getText()).includes("不应打印的成功文案"), "取消后 spinner 不得再输出成功行");
      io.close();
    }
  });

  it("M4 回归：富终端 ask() 按 Esc 清除当前输入行并抛 SetupBackSignal，正常提交后退出 raw mode", async () => {
    const { input, output, getText } = makeFakeTtyStreams(80);
    const io = createTerminalPromptIO(input, output, { isTTY: true, rich: true, color: false });

    const pBack = io.ask("飞书域名", { defaultValue: "https://feishu.cn", allowBack: true });
    input.write("https://partial");
    input.write("\x1b");
    await assert.rejects(() => pBack, (e) => e instanceof SetupBackSignal);
    assert.ok(getText().includes("\r\x1b[2K"), "Esc 退回时应清除残留输入行避免下屏拼在同行");
    assert.equal(input.isRaw, false);

    const pOk = io.ask("飞书域名", { defaultValue: "https://feishu.cn", allowBack: true });
    input.write("https://corp.feishu.cn\n");
    assert.equal(await pOk, "https://corp.feishu.cn");
    assert.equal(input.isRaw, false, "ask 正常返回后应及时退出 raw mode");
    io.close();
  });
});

describe("TUI 降级纯文本模式与自动模式", () => {
  it("非 TTY 流自动降级到纯文本行输入模式且正确校验重试", async () => {
    const input = new PassThrough();
    const out: string[] = [];
    const output = new PassThrough();
    output.on("data", (d) => out.push(String(d)));

    const io = createTerminalPromptIO(input, output, false);
    const p = io.ask("域名", {
      defaultValue: "https://feishu.cn",
      validate: (v) => (v.startsWith("https://") ? undefined : "需要 https"),
    });
    input.write("bad-url\nhttps://corp.feishu.cn\n");
    assert.equal(await p, "https://corp.feishu.cn");
    assert.ok(out.join("").includes("需要 https"));
    io.close();
  });

  it("createAutoPromptIO 始终返回默认值且不依赖 TTY", async () => {
    const lines: string[] = [];
    const io = createAutoPromptIO((l) => lines.push(l));
    assert.equal(io.isTTY, false);
    assert.equal(await io.confirm("继续", false), false);
    assert.equal(
      await io.choose(
        "选",
        [
          { value: "a", label: "A" },
          { value: "b", label: "B" },
        ],
        "b",
      ),
      "b",
    );
    assert.equal(await io.ask("域名", { defaultValue: "https://feishu.cn" }), "https://feishu.cn");
  });
});
