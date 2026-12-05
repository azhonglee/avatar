import readline from "node:readline";
import { styleText } from "node:util";

/**
 * 零依赖现代终端 TUI 原语（纯 Node 22 原生实现）：
 *   - 真实 TTY + 非禁用色彩时启用垂直时间轴轨道、方向键交互、实时折叠历史步骤与动态 Spinner；
 *   - 非 TTY / 管道 / NO_COLOR / 单测桩 IO 时自动无损退化为纯文本行模式；
 *   - 支持 Esc 返回上一步（SetupBackSignal）、Ctrl+C 随时干净退出并恢复终端光标与 raw mode；
 *   - 启动交互式子进程前经 suspend() 彻底释放 TTY 控制权，防止 raw mode 或监听器冲突。
 */

export class SetupCancelledError extends Error {
  /** 是否已由引导向导输出友好的取消收尾文案（供 CLI 避免重复打印） */
  reported = false;

  constructor(message = "已取消引导配置") {
    super(message);
    this.name = "SetupCancelledError";
  }
}

export class SetupBackSignal extends Error {
  constructor() {
    super("返回上一步");
    this.name = "SetupBackSignal";
  }
}

export interface ChoiceOption<T extends string = string> {
  value: T;
  label: string;
  hint?: string;
}

export interface AskOptions {
  defaultValue?: string;
  placeholder?: string;
  allowBack?: boolean;
  validate?: (value: string) => string | undefined;
}

export interface ConfirmOptions {
  allowBack?: boolean;
  yesLabel?: string;
  noLabel?: string;
}

export interface ChooseOptions<T extends string = string> {
  defaultValue?: T;
  allowBack?: boolean;
  /** 确认后折叠显示的简短标题（缺省使用 prompt） */
  summaryLabel?: string;
}

export interface SpinnerHandle {
  update(message: string): void;
  succeed(message: string, detail?: string): void;
  warn(message: string, detail?: string): void;
  fail(message: string, detail?: string): void;
  stop(): void;
}

export type NoteTone = "info" | "warn" | "danger" | "success";

export interface PromptIO {
  readonly isTTY: boolean;
  /** 若用户在任意时刻（含异步探测间隙）按 Ctrl+C 取消，变为 true */
  readonly cancelled?: boolean;
  print(line?: string): void;
  ask(prompt: string, opts?: AskOptions): Promise<string>;
  confirm(prompt: string, defaultYes?: boolean, opts?: ConfirmOptions): Promise<boolean>;
  choose<T extends string>(prompt: string, options: ChoiceOption<T>[], defaultValue?: T, opts?: Omit<ChooseOptions<T>, "defaultValue">): Promise<T>;
  /** 可选富终端语义输出（旧桩 IO 不实现时由辅助函数自动降级到 print） */
  intro?(title: string, subtitle?: string): void;
  outro?(text: string): void;
  note?(title: string, lines: string[], tone?: NoteTone): void;
  step?(status: "ok" | "warn" | "fail" | "info" | "skip", title: string, detail?: string): void;
  spinner?(initialMessage: string): SpinnerHandle;
  /**
   * 在 spinner / 异步等待期间监听跳过键（Enter/Space/Esc）与取消键（Ctrl+C）。
   * 必须在 spinner 启动之后调用，避免被 spinner 初始化的 closeRlOnly() 冲掉 raw mode。
   */
  waitForSkipKey?(signal: AbortSignal, onSkip: () => void, onCancel?: () => void): Promise<void>;
  /** 在启动 inheritStdio 交互子进程（如 lark-cli login / feishu-gateway login）前调用，彻底释放 TTY 控制权 */
  suspend(): void;
  close(): void;
}

// ───────── 显示宽度与排版工具 ─────────

const ANSI_RE = new RegExp("\\x1B\\[[0-?]*[ -/]*[@-~]", "g");

export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, "");
}

function isWideCodePoint(cp: number): boolean {
  if (cp < 0x1100) return false;
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x23e9 && cp <= 0x23f3) ||
    cp === 0x26a0 ||
    cp === 0x2705 ||
    cp === 0x274c ||
    cp === 0x274e ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4cf) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/** 估算字符串在等宽终端中的显示列宽（兼容 CJK 全角与常见 Emoji，零依赖）。 */
export function displayWidth(input: string): number {
  const clean = stripAnsi(input);
  let width = 0;
  for (const ch of clean) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 0xfe0f || cp === 0x200d || (cp >= 0x0300 && cp <= 0x036f)) continue;
    width += isWideCodePoint(cp) ? 2 : 1;
  }
  return width;
}

/** 按终端显示列宽截断文本并补省略号（自动剥离 ANSI 避免切碎控制码）。 */
export function truncateDisplay(input: string, maxWidth: number): string {
  const clean = stripAnsi(input);
  if (maxWidth <= 1) return clean.slice(0, Math.max(0, maxWidth));
  if (displayWidth(clean) <= maxWidth) return clean;
  let out = "";
  let w = 0;
  const limit = maxWidth - 1;
  for (const ch of clean) {
    const cw = displayWidth(ch);
    if (w + cw > limit) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

/** 按终端显示列宽折行（超长无空格 URL 不被截断；含 ANSI 序列时按纯可见文本折行，防止切碎转义码）。 */
export function wrapDisplayLine(line: string, maxWidth: number): string[] {
  if (maxWidth <= 8 || displayWidth(line) <= maxWidth) return [line];
  const plain = stripAnsi(line);
  if (/https?:\/\/\S+/.test(plain) && !/\s/.test(plain.trim())) return [line];
  const source = line.includes("\x1b[") ? plain : line;
  const out: string[] = [];
  let cur = "";
  let curW = 0;
  for (const ch of source) {
    const w = displayWidth(ch);
    if (curW + w > maxWidth && cur.length > 0) {
      out.push(cur);
      cur = ch;
      curW = w;
    } else {
      cur += ch;
      curW += w;
    }
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

/** 计算输出文本在指定终端列宽下占据的物理行数（用于原地擦除重绘）。 */
function countPhysicalLines(rendered: string, columns: number): number {
  const cols = Math.max(20, columns);
  const lines = rendered.split("\n");
  let total = 0;
  for (const l of lines) {
    const w = displayWidth(l);
    total += Math.max(1, Math.ceil(w / cols));
  }
  return total;
}

// ───────── 色彩工具（尊重 NO_COLOR） ─────────

type ColorName = Parameters<typeof styleText>[0];

function makeStyler(enabled: boolean) {
  return (format: ColorName, text: string): string => {
    if (!enabled || !text) return text;
    try {
      return styleText(format, text);
    } catch {
      return text;
    }
  };
}

// ───────── 语义化安全调用器（兼容任何自定义 PromptIO 桩） ─────────

export function tuiIntro(io: PromptIO, title: string, subtitle?: string): void {
  if (io.intro) return io.intro(title, subtitle);
  io.print(title);
  if (subtitle) io.print(`  ${subtitle}`);
  io.print("");
}

export function tuiOutro(io: PromptIO, text: string): void {
  if (io.outro) return io.outro(text);
  io.print(`\n${text}`);
}

export function tuiNote(io: PromptIO, title: string, lines: string[], tone: NoteTone = "info"): void {
  if (io.note) return io.note(title, lines, tone);
  io.print(`\n[${title}]`);
  for (const l of lines) io.print(`  ${l}`);
}

export function tuiStep(io: PromptIO, status: "ok" | "warn" | "fail" | "info" | "skip", title: string, detail?: string): void {
  if (io.step) return io.step(status, title, detail);
  const icon = { ok: "✅", warn: "⚠️ ", fail: "❌", info: "ℹ️ ", skip: "⏭️ " }[status];
  io.print(`  ${icon} ${title}${detail ? ` — ${detail}` : ""}`);
}

export async function tuiWithSpinner<T>(
  io: PromptIO,
  initialMessage: string,
  fn: (handle: SpinnerHandle) => Promise<T>,
  fallbackSuccess?: string,
): Promise<T> {
  if (!io.spinner) {
    let settled = false;
    const noopHandle: SpinnerHandle = {
      update() {
        // no-op
      },
      succeed(msg, detail) {
        settled = true;
        if (!io.cancelled) tuiStep(io, "ok", msg, detail);
      },
      warn(msg, detail) {
        settled = true;
        if (!io.cancelled) tuiStep(io, "warn", msg, detail);
      },
      fail(msg, detail) {
        settled = true;
        if (!io.cancelled) tuiStep(io, "fail", msg, detail);
      },
      stop() {
        settled = true;
      },
    };
    const res = await fn(noopHandle);
    if (!settled && !io.cancelled && fallbackSuccess) tuiStep(io, "ok", fallbackSuccess);
    return res;
  }
  const sp = io.spinner(initialMessage);
  let settled = false;
  const wrapped: SpinnerHandle = {
    update: (m) => sp.update(m),
    succeed: (m, d) => {
      settled = true;
      sp.succeed(m, d);
    },
    warn: (m, d) => {
      settled = true;
      sp.warn(m, d);
    },
    fail: (m, d) => {
      settled = true;
      sp.fail(m, d);
    },
    stop: () => {
      settled = true;
      sp.stop();
    },
  };
  try {
    const res = await fn(wrapped);
    if (!settled) {
      if (!io.cancelled && fallbackSuccess) sp.succeed(fallbackSuccess);
      else sp.stop();
    }
    return res;
  } catch (e) {
    if (!settled) sp.stop();
    throw e;
  }
}

// ───────── 卡片框渲染器（供测试与终端共用） ─────────

export function renderNoteBox(
  title: string,
  lines: string[],
  opts: { color?: boolean; tone?: NoteTone; maxWidth?: number; rail?: string } = {},
): string[] {
  const s = makeStyler(Boolean(opts.color));
  const tone = opts.tone ?? "info";
  const borderColor: ColorName =
    tone === "danger" ? "red" : tone === "warn" ? "yellow" : tone === "success" ? "green" : "gray";
  const titleColor: ColorName =
    tone === "danger" ? "red" : tone === "warn" ? "yellow" : tone === "success" ? "green" : "cyan";
  const rail = opts.rail ?? s("gray", "│");
  const maxInner = Math.max(36, Math.min(opts.maxWidth ?? 72, 92));

  const safeTitle = truncateDisplay(title, Math.max(16, maxInner - 4));
  const wrapped: string[] = [];
  for (const raw of lines) {
    if (raw === "") {
      wrapped.push("");
    } else {
      wrapped.push(...wrapDisplayLine(raw, maxInner));
    }
  }

  const titleWidth = displayWidth(safeTitle);
  const contentWidth = wrapped.reduce((m, l) => Math.max(m, displayWidth(l)), 0);
  const innerWidth = Math.max(contentWidth, titleWidth + 4, 34);

  const topRuleLen = Math.max(1, innerWidth - titleWidth - 1);
  const topLine = `${rail}  ${s(borderColor, "╭─ ")}${s(titleColor, safeTitle)}${s(borderColor, ` ${"─".repeat(topRuleLen)}╮`)}`;
  const botLine = `${rail}  ${s(borderColor, `╰${"─".repeat(innerWidth + 2)}╯`)}`;
  const bodyLines = wrapped.map((l) => {
    const pad = Math.max(0, innerWidth - displayWidth(l));
    return `${rail}  ${s(borderColor, "│")} ${l}${" ".repeat(pad)} ${s(borderColor, "│")}`;
  });
  return [topLine, ...bodyLines, botLine];
}

// ───────── 真实终端 + 降级行模式 PromptIO ─────────

export interface TerminalPromptOptions {
  isTTY?: boolean;
  /** 显式覆盖是否启用富 TUI（方向键/raw mode/重绘）；默认仅在真实 TTY 且 stdin 支持 setRawMode 时启用 */
  rich?: boolean;
  /** 显式覆盖 ANSI 色彩；默认在 TTY 且未设置 NO_COLOR 时启用 */
  color?: boolean;
  env?: NodeJS.ProcessEnv;
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/**
 * 基于 Node 内置 node:readline 的零依赖终端交互实现：
 *   - 真实 TTY（支持 raw mode）启用现代交互控件（方向键选择、原地重绘、折叠历史、动态 Spinner、Esc 返回）；
 *   - 非 TTY / 管道 / 单测（PassThrough）自动走纯文本逐行模式，并区分 suspend() 与真实 EOF / Ctrl+C 绝不挂死；
 *   - 异步间隙按 Ctrl+C 会记录 cancelled=true 并立即退出。
 */
export function createTerminalPromptIO(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
  isTTYOrOpts?: boolean | TerminalPromptOptions,
): PromptIO {
  const opts: TerminalPromptOptions =
    typeof isTTYOrOpts === "boolean" ? { isTTY: isTTYOrOpts } : (isTTYOrOpts ?? {});
  const env = opts.env ?? process.env;
  const inStream = input as NodeJS.ReadStream;
  const outStream = output as NodeJS.WriteStream;
  const isRealTerminal = Boolean(inStream.isTTY && outStream.isTTY);
  const isTTY = opts.isTTY ?? isRealTerminal;
  const canRawMode = typeof inStream.setRawMode === "function";
  const rich = opts.rich ?? (isRealTerminal && canRawMode && env.TERM !== "dumb");
  const color = opts.color ?? (isTTY && !env.NO_COLOR && env.TERM !== "dumb");
  const s = makeStyler(color);
  const rail = () => (rich || color ? s("gray", "│") : "|");
  const cols = () => Math.max(40, outStream.columns || 80);

  let rl: readline.Interface | undefined;
  let eof = false;
  let cancelled = false;
  let suspending = false;
  let activeSpinnerStop: (() => void) | undefined;
  let activeRawCleanup: (() => void) | undefined;
  const pendingLines: string[] = [];
  let waiter: { resolve: (line: string) => void; reject: (err: Error) => void } | undefined;

  const isInputEnded = (): boolean => {
    const st = input as NodeJS.ReadableStream & { readableEnded?: boolean; destroyed?: boolean };
    return Boolean(st.readableEnded || st.destroyed);
  };

  const showCursor = (): void => {
    if (rich) outStream.write("\x1b[?25h");
  };

  const hideCursor = (): void => {
    if (rich) outStream.write("\x1b[?25l");
  };

  const rejectWaiter = (err: Error) => {
    const w = waiter;
    waiter = undefined;
    w?.reject(err);
  };

  const closeRlOnly = (): void => {
    if (activeSpinnerStop) {
      const stop = activeSpinnerStop;
      activeSpinnerStop = undefined;
      stop();
    }
    if (activeRawCleanup) {
      const cleanup = activeRawCleanup;
      activeRawCleanup = undefined;
      cleanup();
    }
    if (rl) {
      const prev = rl;
      rl = undefined;
      suspending = true;
      try {
        prev.close();
      } finally {
        suspending = false;
      }
    }
    if (canRawMode && inStream.isRaw) {
      try {
        inStream.setRawMode(false);
      } catch {
        // 忽略终端已关闭导致的异常
      }
    }
    showCursor();
    if (typeof inStream.pause === "function") {
      inStream.pause();
    }
  };

  const ensureRl = (): readline.Interface => {
    if (cancelled) throw new SetupCancelledError();
    if (!rl) {
      if (eof || isInputEnded()) {
        eof = true;
        throw new SetupCancelledError();
      }
      const iface = readline.createInterface({
        input,
        output,
        prompt: "",
        terminal: isRealTerminal,
      });
      iface.on("line", (line) => {
        if (waiter) {
          const w = waiter;
          waiter = undefined;
          w.resolve(line);
        } else {
          pendingLines.push(line);
        }
      });
      iface.on("SIGINT", () => {
        cancelled = true;
        pendingLines.length = 0;
        closeRlOnly();
        if (rich) outStream.write("\r\x1b[2K");
        rejectWaiter(new SetupCancelledError());
      });
      iface.on("close", () => {
        if (rl === iface) rl = undefined;
        if (!suspending) {
          eof = true;
          rejectWaiter(new SetupCancelledError());
        }
      });
      rl = iface;
    }
    return rl;
  };

  const suspend = (): void => {
    pendingLines.length = 0;
    closeRlOnly();
  };

  const print = (line = ""): void => {
    output.write(`${line}\n`);
  };

  const intro = (title: string, subtitle?: string): void => {
    if (rich || color) {
      print(`${s("cyan", "┌")}  ${s("bold", title)}`);
      if (subtitle) print(`${rail()}  ${s("gray", subtitle)}`);
      print(rail());
    } else {
      print(title);
      if (subtitle) print(`   ${subtitle}`);
      print("");
    }
  };

  const outro = (text: string): void => {
    if (rich || color) {
      print(`${s("cyan", "└")}  ${text}`);
    } else {
      print(`\n${text}`);
    }
  };

  const step = (status: "ok" | "warn" | "fail" | "info" | "skip", title: string, detail?: string): void => {
    if (rich || color) {
      const iconMap = {
        ok: s("green", "◇"),
        warn: s("yellow", "▲"),
        fail: s("red", "✕"),
        info: s("cyan", "◇"),
        skip: s("gray", "○"),
      };
      const titleStyled = status === "fail" ? s("red", title) : status === "warn" ? s("yellow", title) : title;
      print(`${iconMap[status]}  ${titleStyled}`);
      if (detail) {
        for (const l of detail.split("\n")) {
          print(`${rail()}  ${s("gray", l)}`);
        }
      }
      print(rail());
    } else {
      const icon = { ok: "✅", warn: "⚠️ ", fail: "❌", info: "ℹ️ ", skip: "⏭️ " }[status];
      print(`  ${icon} ${title}${detail ? ` — ${detail}` : ""}`);
    }
  };

  const note = (title: string, lines: string[], tone: NoteTone = "info"): void => {
    if (rich || color) {
      const boxLines = renderNoteBox(title, lines, {
        color,
        tone,
        maxWidth: Math.max(36, Math.min(cols() - 10, 74)),
        rail: rail(),
      });
      for (const l of boxLines) print(l);
      print(rail());
    } else {
      print(`\n── ${title} ──`);
      for (const l of lines) print(`  ${l}`);
    }
  };

  const spinner = (initialMessage: string): SpinnerHandle => {
    if (!rich) {
      let current = initialMessage;
      print(`  … ${current}`);
      return {
        update(msg) {
          current = msg;
        },
        succeed(msg, detail) {
          if (!cancelled) step("ok", msg, detail);
        },
        warn(msg, detail) {
          if (!cancelled) step("warn", msg, detail);
        },
        fail(msg, detail) {
          if (!cancelled) step("fail", msg, detail);
        },
        stop() {
          // no-op
        },
      };
    }

    // 启动 spinner 前关闭已有 readline / raw 监听防止抢输出
    closeRlOnly();
    let frame = 0;
    let message = initialMessage;
    let stopped = false;

    const renderFrame = () => {
      if (stopped) return;
      const ch = s("cyan", SPINNER_FRAMES[frame % SPINNER_FRAMES.length]);
      const safeMsg = truncateDisplay(message, Math.max(20, cols() - 4));
      outStream.write(`\r\x1b[2K${ch}  ${safeMsg}`);
      frame += 1;
    };

    let timer: NodeJS.Timeout | undefined;
    let clearSpinner: () => void = () => undefined;
    const onSpinSigInt = () => {
      cancelled = true;
      clearSpinner();
    };
    clearSpinner = () => {
      if (stopped) return;
      stopped = true;
      if (timer) clearInterval(timer);
      if (input === process.stdin) process.off("SIGINT", onSpinSigInt);
      if (activeSpinnerStop === clearSpinner) activeSpinnerStop = undefined;
      outStream.write("\r\x1b[2K");
      showCursor();
    };

    hideCursor();
    if (input === process.stdin) process.once("SIGINT", onSpinSigInt);
    renderFrame();
    timer = setInterval(renderFrame, 80);
    timer.unref();
    activeSpinnerStop = clearSpinner;

    return {
      update(msg) {
        message = msg;
        if (!stopped) renderFrame();
      },
      succeed(msg, detail) {
        clearSpinner();
        if (!cancelled) step("ok", msg, detail);
      },
      warn(msg, detail) {
        clearSpinner();
        if (!cancelled) step("warn", msg, detail);
      },
      fail(msg, detail) {
        clearSpinner();
        if (!cancelled) step("fail", msg, detail);
      },
      stop: clearSpinner,
    };
  };

  /** Raw mode 单次按键交互辅助：负责渲染、擦除重绘、Ctrl+C 取消与异常恢复。 */
  const runRawPrompt = async <R>(
    render: () => string,
    onKey: (str: string, key: readline.Key) => { done: true; value: R } | { back: true } | { redraw: true } | undefined,
    renderFinal: (val: R) => string,
  ): Promise<R> => {
    if (cancelled) throw new SetupCancelledError();
    if (eof || isInputEnded()) {
      eof = true;
      throw new SetupCancelledError();
    }
    closeRlOnly();
    readline.emitKeypressEvents(input);

    let lastPhysicalLines = 0;
    const clearBlock = () => {
      if (lastPhysicalLines <= 0) return;
      if (lastPhysicalLines > 1) outStream.write(`\x1b[${lastPhysicalLines - 1}A`);
      outStream.write("\r\x1b[J");
      lastPhysicalLines = 0;
    };
    const draw = (text: string) => {
      clearBlock();
      outStream.write(text);
      lastPhysicalLines = countPhysicalLines(text, cols());
    };

    const wasRaw = Boolean(inStream.isRaw);
    if (canRawMode) inStream.setRawMode(true);
    inStream.resume();
    hideCursor();
    draw(render());

    return new Promise<R>((resolve, reject) => {
      let finished = false;
      const cleanup = () => {
        if (finished) return;
        finished = true;
        input.off("keypress", onKeypress);
        input.off("end", onEnd);
        if (activeRawCleanup === cleanup) activeRawCleanup = undefined;
        if (canRawMode && inStream.isRaw !== wasRaw) {
          try {
            inStream.setRawMode(wasRaw);
          } catch {
            // ignore
          }
        }
        inStream.pause();
        showCursor();
      };
      activeRawCleanup = cleanup;

      const onEnd = () => {
        eof = true;
        clearBlock();
        cleanup();
        reject(new SetupCancelledError());
      };

      const onKeypress = (str: string, key: readline.Key = {}) => {
        if ((key.ctrl && key.name === "c") || str === "\x03") {
          cancelled = true;
          clearBlock();
          cleanup();
          reject(new SetupCancelledError());
          return;
        }
        const action = onKey(str ?? "", key);
        if (!action) return;
        if ("back" in action) {
          clearBlock();
          cleanup();
          reject(new SetupBackSignal());
          return;
        }
        if ("done" in action) {
          clearBlock();
          cleanup();
          const finalText = renderFinal(action.value);
          if (finalText) outStream.write(`${finalText}\n`);
          resolve(action.value);
          return;
        }
        if ("redraw" in action) {
          draw(render());
        }
      };

      input.on("keypress", onKeypress);
      input.once("end", onEnd);
    });
  };

  // ───────── 纯文本逐行回退逻辑 ─────────

  const rawQuestion = async (q: string): Promise<string> => {
    if (cancelled) throw new SetupCancelledError();
    if (pendingLines.length > 0) {
      output.write(`${q}\n`);
      return pendingLines.shift()!;
    }
    if (eof || isInputEnded()) {
      eof = true;
      throw new SetupCancelledError();
    }
    const iface = ensureRl();
    if (isRealTerminal) {
      iface.setPrompt(q);
      iface.prompt();
    } else {
      output.write(q);
    }
    return new Promise<string>((resolve, reject) => {
      waiter = { resolve, reject };
    });
  };

  // ───────── 公共交互控件 ─────────

  const ask: PromptIO["ask"] = async (prompt, askOpts = {}) => {
    const def = askOpts.defaultValue;
    if (!rich) {
      const suffix = def !== undefined && def !== "" ? ` [默认: ${def}]` : "";
      while (true) {
        const answer = (await rawQuestion(`${prompt}${suffix}: `)).trim();
        const val = answer === "" && def !== undefined ? def : answer;
        const err = askOpts.validate?.(val);
        if (!err) return val;
        print(`  ⚠️  ${err}`);
      }
    }

    // 富终端文本输入：支持默认值提示、Esc 回退（allowBack）、清理残留输入行并及时退出 raw mode
    const hintParts: string[] = [];
    if (def !== undefined && def !== "") hintParts.push(`回车使用 ${def}`);
    else if (askOpts.placeholder) hintParts.push(askOpts.placeholder);
    if (askOpts.allowBack) hintParts.push("Esc 返回");
    const hintLine = hintParts.length ? s("gray", `(${hintParts.join(" · ")})`) : "";

    print(`${s("cyanBright", "◆")}  ${s("bold", prompt)} ${hintLine}`);
    while (true) {
      let escaped = false;
      const iface = ensureRl();
      const onKey = (_str: string, key: readline.Key = {}) => {
        if (askOpts.allowBack && key.name === "escape") {
          escaped = true;
          closeRlOnly();
          outStream.write("\r\x1b[2K");
          rejectWaiter(new SetupBackSignal());
        }
      };
      if (askOpts.allowBack) {
        readline.emitKeypressEvents(input, iface);
        input.on("keypress", onKey);
      }
      let raw: string;
      try {
        raw = await new Promise<string>((resolve, reject) => {
          waiter = { resolve, reject };
          iface.setPrompt(`${rail()}  ${s("cyan", "›")} `);
          iface.prompt();
        });
      } finally {
        if (askOpts.allowBack) input.off("keypress", onKey);
      }
      if (escaped) throw new SetupBackSignal();
      const trimmed = raw.trim();
      const val = trimmed === "" && def !== undefined ? def : trimmed;
      const err = askOpts.validate?.(val);
      if (!err) {
        closeRlOnly();
        print(`${s("green", "◇")}  ${prompt} ${s("gray", "·")} ${val || s("gray", "（留空）")}`);
        print(rail());
        return val;
      }
      print(`${rail()}  ${s("yellow", `▲ ${err}`)}`);
    }
  };

  const confirm: PromptIO["confirm"] = async (prompt, defaultYes = true, confirmOpts = {}) => {
    if (!rich) {
      const tag = defaultYes ? "[Y/n]" : "[y/N]";
      while (true) {
        const answer = (await rawQuestion(`${prompt} ${tag}: `)).trim().toLowerCase();
        if (answer === "") return defaultYes;
        if (["y", "yes", "是"].includes(answer)) return true;
        if (["n", "no", "否"].includes(answer)) return false;
        print("  ⚠️  请输入 y 或 n（直接回车采用默认选项）");
      }
    }

    const yesLabel = confirmOpts.yesLabel ?? "是";
    const noLabel = confirmOpts.noLabel ?? "否";
    let value = defaultYes;
    const footer = confirmOpts.allowBack ? "←→ 切换 · y/n 快选 · Enter 确认 · Esc 返回" : "←→ 切换 · y/n 快选 · Enter 确认";

    return runRawPrompt<boolean>(
      () => {
        const yesText = value ? `${s("cyanBright", "●")} ${s("bold", yesLabel)}` : `${s("gray", "○")} ${s("gray", yesLabel)}`;
        const noText = !value ? `${s("cyanBright", "●")} ${s("bold", noLabel)}` : `${s("gray", "○")} ${s("gray", noLabel)}`;
        return [
          `${s("cyanBright", "◆")}  ${s("bold", prompt)}`,
          `${rail()}  ${yesText}   ${s("gray", "/")}   ${noText}`,
          `${rail()}  ${s("gray", footer)}`,
        ].join("\n");
      },
      (str, key) => {
        if (key.name === "return" || key.name === "enter") return { done: true, value };
        if (confirmOpts.allowBack && key.name === "escape") return { back: true };
        if (key.name === "left" || key.name === "right" || key.name === "tab" || key.name === "h" || key.name === "l" || str === " ") {
          value = !value;
          return { redraw: true };
        }
        const low = str.toLowerCase();
        if (low === "y") return { done: true, value: true };
        if (low === "n") return { done: true, value: false };
        return undefined;
      },
      (finalVal) => `${s("green", "◇")}  ${prompt} ${s("gray", "·")} ${finalVal ? yesLabel : noLabel}\n${rail()}`,
    );
  };

  const choose: PromptIO["choose"] = async <T extends string>(
    prompt: string,
    options: ChoiceOption<T>[],
    defaultValue?: T,
    chooseOpts: Omit<ChooseOptions<T>, "defaultValue"> = {},
  ): Promise<T> => {
    if (!options.length) throw new Error("choose 选项不能为空");
    const defIdx = Math.max(
      0,
      defaultValue !== undefined ? options.findIndex((o) => o.value === defaultValue) : 0,
    );

    if (!rich) {
      print(prompt);
      options.forEach((opt, i) => {
        const mark = i === defIdx ? " (默认)" : "";
        const hint = opt.hint ? ` — ${opt.hint}` : "";
        print(`  ${i + 1}) ${opt.label}${mark}${hint}`);
      });
      while (true) {
        const answer = (await rawQuestion(`请选择 [1-${options.length}，默认 ${defIdx + 1}]: `)).trim();
        if (answer === "") return options[defIdx].value;
        if (/^\d+$/.test(answer)) {
          const idx = Number(answer) - 1;
          if (idx >= 0 && idx < options.length) return options[idx].value;
        }
        const byVal = options.find((o) => o.value === answer);
        if (byVal) return byVal.value;
        print(`  ⚠️  请输入 1 到 ${options.length} 之间的数字`);
      }
    }

    let cursor = defIdx;
    const quickMax = Math.min(options.length, 9);
    const footer = chooseOpts.allowBack
      ? `↑↓ 切换 · 1-${quickMax} 快选 · Enter 确认 · Esc 返回`
      : `↑↓ 切换 · 1-${quickMax} 快选 · Enter 确认`;
    const summaryLabel = chooseOpts.summaryLabel ?? prompt;

    return runRawPrompt<T>(
      () => {
        const lines: string[] = [`${s("cyanBright", "◆")}  ${s("bold", prompt)}`];
        options.forEach((opt, i) => {
          const active = i === cursor;
          const bullet = active ? s("cyanBright", "●") : s("gray", "○");
          const label = active ? s("bold", opt.label) : s("gray", opt.label);
          const hint = opt.hint ? s("gray", ` — ${opt.hint}`) : "";
          lines.push(`${rail()}  ${bullet} ${label}${hint}`);
        });
        lines.push(`${rail()}  ${s("gray", footer)}`);
        return lines.join("\n");
      },
      (str, key) => {
        if (key.name === "return" || key.name === "enter") return { done: true, value: options[cursor].value };
        if (chooseOpts.allowBack && key.name === "escape") return { back: true };
        if (key.name === "up" || key.name === "k") {
          cursor = (cursor - 1 + options.length) % options.length;
          return { redraw: true };
        }
        if (key.name === "down" || key.name === "j") {
          cursor = (cursor + 1) % options.length;
          return { redraw: true };
        }
        if (/^[1-9]$/.test(str)) {
          const idx = Number(str) - 1;
          if (idx >= 0 && idx < options.length) {
            return { done: true, value: options[idx].value };
          }
        }
        return undefined;
      },
      (finalVal) => {
        const picked = options.find((o) => o.value === finalVal);
        return `${s("green", "◇")}  ${summaryLabel} ${s("gray", "·")} ${picked?.label ?? finalVal}\n${rail()}`;
      },
    );
  };

  const waitForSkipKey = async (signal: AbortSignal, onSkip: () => void, onCancel?: () => void): Promise<void> => {
    if (!rich || signal.aborted) return;
    if (activeRawCleanup) {
      const prev = activeRawCleanup;
      activeRawCleanup = undefined;
      prev();
    }
    readline.emitKeypressEvents(input);
    const wasRaw = Boolean(inStream.isRaw);
    if (canRawMode) inStream.setRawMode(true);
    inStream.resume();

    await new Promise<void>((resolve) => {
      let done = false;
      const cleanup = () => {
        if (done) return;
        done = true;
        input.off("keypress", onKey);
        signal.removeEventListener("abort", onAbort);
        if (activeRawCleanup === cleanup) activeRawCleanup = undefined;
        if (canRawMode && inStream.isRaw !== wasRaw) {
          try {
            inStream.setRawMode(wasRaw);
          } catch {
            // ignore
          }
        }
        inStream.pause();
        resolve();
      };
      activeRawCleanup = cleanup;

      const onAbort = () => cleanup();
      const onKey = (str: string, key: readline.Key = {}) => {
        if ((key.ctrl && key.name === "c") || str === "\x03") {
          cancelled = true;
          cleanup();
          if (onCancel) onCancel();
          else onSkip();
          return;
        }
        if (key.name === "return" || key.name === "enter" || key.name === "escape" || str === " ") {
          cleanup();
          onSkip();
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      input.on("keypress", onKey);
    });
  };

  return {
    isTTY,
    get cancelled() {
      return cancelled;
    },
    print,
    ask,
    confirm,
    choose,
    intro,
    outro,
    note,
    step,
    spinner,
    waitForSkipKey,
    suspend,
    close: suspend,
  };
}

/** 非交互自动采用默认值的 PromptIO（供 `pa setup --yes` 使用）。 */
export function createAutoPromptIO(printFn: (line: string) => void = (line) => console.log(line)): PromptIO {
  return {
    isTTY: false,
    cancelled: false,
    print(line = "") {
      printFn(line);
    },
    async ask(_prompt, opts = {}) {
      const val = opts.defaultValue ?? "";
      const err = opts.validate?.(val);
      if (err) throw new Error(err);
      return val;
    },
    async confirm(_prompt, defaultYes = true) {
      return defaultYes;
    },
    async choose<T extends string>(_prompt: string, options: ChoiceOption<T>[], defaultValue?: T): Promise<T> {
      if (!options.length) throw new Error("choose 选项不能为空");
      const found = defaultValue !== undefined ? options.find((o) => o.value === defaultValue) : undefined;
      return (found ?? options[0]).value;
    },
    suspend() {
      // no-op
    },
    close() {
      // no-op
    },
  };
}
