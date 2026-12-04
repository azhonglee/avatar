import type { CommandName } from "../platform-types.ts";
import { truncate } from "../util.ts";

/**
 * 飞书交互卡片纯函数 UI 原语（JSON 2.0，零 server / 零业务域依赖）。
 * 供内核卡片模板（src/cards/templates.ts）、工作上下文卡片（src/context/cards.ts）与任务交付卡片（src/delivery/cards.ts）共同使用。
 */

export type Card = Record<string, unknown>;
export type El = Record<string, unknown>;

/** 按钮回调值。card 是这张卡片的 key，操作后据此原地刷新。 */
export interface ActionValue {
  cmd: CommandName;
  args: Record<string, unknown>;
  card?: string;
}

export interface RenderCtx {
  harnesses: string[];
  /** 控制台地址（如 http://<局域网IP>:7878），没启用控制台时为空 */
  consoleBase: string;
  /** 短期签名登录票据（见 server/index.ts）；提供时控制台链接经 /login?ticket=...&next=... 免登 */
  consoleTicket?: string;
  timezone: string;
  /** 刚执行的操作结果，显示在卡片底部 */
  notice?: string;
}

export const pt = (content: string) => ({ tag: "plain_text", content });
export const md = (content: string, extra: El = {}): El => ({ tag: "markdown", content, ...extra });
export const grey = (s: string) => `<font color='grey'>${s}</font>`;
/** 卡片 markdown 里的用户文本：去掉会被当成标签/链接的字符，避免破坏版式 */
export const esc = (s: string) => s.replace(/[<>]/g, (c) => (c === "<" ? "＜" : "＞")).replace(/\[/g, "［").replace(/\]/g, "］");

export function header(title: string, template: string, subtitle?: string, tag?: { text: string; color: string }): El {
  return {
    title: pt(truncate(title, 80)),
    ...(subtitle ? { subtitle: pt(truncate(subtitle, 80)) } : {}),
    template,
    ...(tag ? { text_tag_list: [{ tag: "text_tag", text: pt(tag.text), color: tag.color }] } : {}),
  };
}

export function card(h: El, elements: El[], summary: string): Card {
  return {
    schema: "2.0",
    config: { update_multi: true, summary: { content: truncate(summary, 60) } },
    header: h,
    body: { direction: "vertical", padding: "12px 12px 16px 12px", vertical_spacing: "8px", elements },
  };
}

export interface Confirm {
  title: string;
  text: string;
}

export type BtnType = "primary_filled" | "default" | "danger" | "primary";

export function button(text: string, value: ActionValue, o: { type?: BtnType; confirm?: Confirm } = {}): El {
  return {
    tag: "button",
    text: pt(text),
    type: o.type ?? "default",
    behaviors: [{ type: "callback", value }],
    ...(o.confirm ? { confirm: { title: pt(o.confirm.title), text: pt(o.confirm.text) } } : {}),
  };
}

export function linkButton(text: string, url: string, type: BtnType = "default", fill = false): El {
  return { tag: "button", text: pt(text), type, ...(fill ? { width: "fill" } : {}), behaviors: [{ type: "open_url", default_url: url }] };
}

/** 一行按钮（自动换行）。第一个非危险按钮作为主按钮。 */
export function buttonRow(buttons: El[]): El {
  let primarySet = false;
  const styled = buttons.map((b) => {
    if (!primarySet && b.type === "default" && (b.behaviors as { type: string }[])[0]?.type === "callback") {
      primarySet = true;
      return { ...b, type: "primary_filled" };
    }
    return b;
  });
  return {
    tag: "column_set",
    flex_mode: "flow",
    horizontal_spacing: "8px",
    columns: styled.map((b) => ({ tag: "column", width: "auto", elements: [b] })),
  };
}

export function select(name: string, options: { label: string; value: string }[], o: { placeholder: string; initial?: string; required?: boolean }): El {
  return {
    tag: "select_static",
    name,
    placeholder: pt(o.placeholder),
    options: options.map((x) => ({ text: pt(x.label), value: x.value })),
    ...(o.initial && options.some((x) => x.value === o.initial) ? { initial_option: o.initial } : {}),
    ...(o.required ? { required: true } : {}),
    width: "fill",
  };
}

/** 飞书卡片 JSON 2.0 `input` 组件 `max_length` 平台上限（超过会报 ErrCode 11310）。 */
export const INPUT_MAX_LENGTH = 1000;

export function input(name: string, o: { placeholder: string; label?: string; required?: boolean; multiline?: boolean; maxLength?: number; value?: string }): El {
  const rawMax = o.maxLength ?? INPUT_MAX_LENGTH;
  const maxLength = Number.isNaN(rawMax) ? INPUT_MAX_LENGTH : Math.min(INPUT_MAX_LENGTH, Math.max(1, Math.trunc(rawMax)));
  return {
    tag: "input",
    name,
    placeholder: pt(o.placeholder),
    ...(o.label ? { label: pt(o.label), label_position: "top" } : {}),
    ...(o.required ? { required: true } : {}),
    ...(o.multiline ? { input_type: "multiline_text", rows: 2, auto_resize: true, max_rows: 6 } : {}),
    ...(o.value ? { default_value: o.value } : {}),
    max_length: maxLength,
    width: "fill",
  };
}

/**
 * 表单：字段在回调的 form_value 里按 name 回传；提交按钮同时带回调值（cmd / args / card），
 * 没带回来时按提交按钮的 name 兜底识别（见 actions.ts 的 FORM_SUBMIT）。
 */
export const FORM_SUBMIT: Record<string, CommandName> = {
  btn_rework: "dispatch.rework",
  btn_switch: "dispatch.switch_harness",
  btn_do: "dispatch.create",
  btn_draft_send: "context.draft_approve",
  btn_ctx_snooze: "context.item_snooze",
};

export function form(name: string, fields: El[], submit: { text: string; name: keyof typeof FORM_SUBMIT; value: ActionValue; type?: BtnType }): El {
  return {
    tag: "form",
    name,
    vertical_spacing: "8px",
    elements: [
      ...fields,
      {
        tag: "button",
        text: pt(submit.text),
        type: submit.type ?? "primary",
        name: submit.name,
        form_action_type: "submit",
        behaviors: [{ type: "callback", value: submit.value }],
      },
    ],
  };
}

export function noticeEl(notice?: string): El[] {
  return notice ? [{ tag: "hr" }, md(grey(esc(notice)), { text_size: "notation" })] : [];
}

export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  const h = Math.floor(m / 60);
  return `${h} 小时 ${m % 60} 分`;
}

export function fmtUsd(n: number): string {
  return n > 0 ? `$${n < 0.01 ? n.toFixed(4) : n.toFixed(2)}` : "—";
}

export function fmtTime(ms: number, tz: string): string {
  return new Date(ms).toLocaleString("zh-CN", { timeZone: tz, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
