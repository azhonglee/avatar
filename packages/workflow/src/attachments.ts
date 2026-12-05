import fs from "node:fs";
import { runProcess, writeAttachmentFile } from "./core/util.ts";
import type { CheckResult } from "./dispatch.ts";
import { wfSendFile, type NotifyKind, type WorkflowEffect } from "./types.ts";

/** 飞书 Schema 2.0 卡片 JSON 上限约 30 KB，强制将派单卡片控制在 20 KB 安全预算以内。 */
export const MAX_DISPATCH_CARD_BYTES = 20_480;
/** 卡片内联 diff --stat 上限（2 KB） */
export const MAX_CARD_DIFF_STAT_BYTES = 2_048;
/** 卡片内联审查结论摘要上限（4 KB） */
export const MAX_CARD_REVIEW_BYTES = 4_096;
/** 卡片内联校验失败尾部输出上限（2 KB） */
export const MAX_CARD_VERIFY_BYTES = 2_048;
/** 自动发送给主人私聊的补丁与溢出报告文件单文件上限（2 MiB） */
export const MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024;

/** 按 UTF-8 字节数安全截断（不切开多字节字符或代理对）。 */
export function sliceUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let out = "";
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

/** 按 UTF-8 字节上限截断并追加省略后缀，总字节数严格不超过 maxBytes。 */
export function truncateUtf8(text: string, maxBytes: number, suffix = "\n…（已截断）"): string {
  if (maxBytes <= 0 || !text) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (maxBytes <= suffixBytes) return sliceUtf8Bytes(text, maxBytes);
  return sliceUtf8Bytes(text, maxBytes - suffixBytes).trimEnd() + suffix;
}

/** 保留尾部（适合校验命令报错日志），按 UTF-8 字节上限安全裁剪。 */
export function tailUtf8(text: string, maxBytes: number, prefix = "…（仅展示尾部）\n"): string {
  if (maxBytes <= 0 || !text) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const prefixBytes = Buffer.byteLength(prefix, "utf8");
  if (maxBytes <= prefixBytes) return sliceUtf8Bytes(text, maxBytes);
  const budget = maxBytes - prefixBytes;
  const chars = [...text];
  let bytes = 0;
  let start = chars.length;
  for (let i = chars.length - 1; i >= 0; i--) {
    const b = Buffer.byteLength(chars[i], "utf8");
    if (bytes + b > budget) break;
    bytes += b;
    start = i;
  }
  return prefix + chars.slice(start).join("").trimStart();
}

export function safeAttachmentSlug(dispatchId: string): string {
  const clean = dispatchId.replace(/^dispatch:/, "").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+/, "");
  return (clean || "dispatch").slice(0, 80);
}

/** 采集派单相对基线的 diff --stat（只读，失败返回空串）。 */
export async function readDispatchDiffStat(cwd: string, base: string): Promise<string> {
  if (!base || !cwd || !fs.existsSync(cwd)) return "";
  try {
    const r = await runProcess("git", ["-C", cwd, "diff", "--stat", base], { timeoutMs: 15_000 });
    return r.code === 0 ? r.stdout.trim() : "";
  } catch {
    return "";
  }
}

/** 采集派单相对基线的完整无色 patch（只读，失败返回空串）。 */
export async function readDispatchPatch(cwd: string, base: string): Promise<string> {
  if (!base || !cwd || !fs.existsSync(cwd)) return "";
  try {
    const r = await runProcess("git", ["-C", cwd, "diff", "--no-color", base], { timeoutMs: 30_000 });
    return r.code === 0 ? r.stdout : "";
  } catch {
    return "";
  }
}

export interface PatchAttachmentResult {
  relPath: string;
  filename: string;
  bytes: number;
  truncated: boolean;
}

/**
 * 为派单生成 `<slug>.patch` 附件写入 `<dataDir>/attachments/`（超出 2 MiB 安全截断并注明显式提示）。
 * 无任何改动时返回 undefined。
 */
export async function buildDispatchPatchAttachment(
  dataDir: string,
  dispatchId: string,
  cwd: string,
  base: string,
  suffix = "",
  cliPrefix: "pa" | "workflow" = "pa",
): Promise<PatchAttachmentResult | undefined> {
  const patch = await readDispatchPatch(cwd, base);
  if (!patch.trim()) return undefined;
  const origBytes = Buffer.byteLength(patch, "utf8");
  const truncated = origBytes > MAX_ATTACHMENT_BYTES;
  const diffCmd = cliPrefix === "workflow" ? `workflow diff ${dispatchId}` : `pa delivery diff ${dispatchId}`;
  const content = truncated
    ? truncateUtf8(
        patch,
        MAX_ATTACHMENT_BYTES,
        `\n# ... 补丁超过 2 MiB 上限已截断（原大小 ${Math.round(origBytes / 1024)} KiB），请运行 \`${diffCmd}\` 查看完整 diff。\n`,
      )
    : patch;
  const filename = `${safeAttachmentSlug(dispatchId)}${suffix}.patch`;
  const relPath = writeAttachmentFile(dataDir, filename, content);
  return { relPath, filename, bytes: Buffer.byteLength(content, "utf8"), truncated };
}

/**
 * 检查最新一轮验收中的审查报告与校验输出是否超过卡片预算，超出则写入附件文件并返回待发送的 file.send 副作用。
 */
export function buildOverflowCheckEffects(
  dataDir: string,
  dispatchId: string,
  checks: CheckResult[],
  kind: NotifyKind = "result",
  cliPrefix: "pa" | "workflow" = "pa",
): { effects: WorkflowEffect[]; filenames: string[] } {
  const effects: WorkflowEffect[] = [];
  const filenames: string[] = [];
  const slug = safeAttachmentSlug(dispatchId);
  const logCmd = cliPrefix === "workflow" ? `workflow log ${dispatchId}` : `pa delivery log ${dispatchId}`;

  const reviewParts = checks
    .filter((c) => c.kind === "review" && Buffer.byteLength(c.detail, "utf8") > MAX_CARD_REVIEW_BYTES)
    .map((c) => `# ${c.name} (${c.status})\n\n${c.detail}`);
  if (reviewParts.length) {
    const filename = `${slug}-review.md`;
    const body = truncateUtf8(
      reviewParts.join("\n\n---\n\n"),
      MAX_ATTACHMENT_BYTES,
      `\n\n... 审查报告超过 2 MiB 已截断，请运行 \`${logCmd}\` 查看完整日志。\n`,
    );
    const relPath = writeAttachmentFile(dataDir, filename, body);
    effects.push(wfSendFile(relPath, filename, kind));
    filenames.push(filename);
  }

  const verifyParts = checks
    .filter((c) => c.kind === "command" && Buffer.byteLength(c.detail, "utf8") > MAX_CARD_VERIFY_BYTES)
    .map((c) => `=== ${c.name} (${c.status}) ===\n${c.detail}`);
  if (verifyParts.length) {
    const filename = `${slug}-verify.txt`;
    const body = truncateUtf8(
      verifyParts.join("\n\n"),
      MAX_ATTACHMENT_BYTES,
      `\n... 校验输出超过 2 MiB 已截断，请运行 \`${logCmd}\` 查看完整日志。\n`,
    );
    const relPath = writeAttachmentFile(dataDir, filename, body);
    effects.push(wfSendFile(relPath, filename, kind));
    filenames.push(filename);
  }

  return { effects, filenames };
}
