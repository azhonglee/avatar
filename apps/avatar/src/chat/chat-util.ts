/** 对话卡片与消息裁剪用的轻量 UTF-8 工具（独立于 packages/workflow 内部实现）。 */

/** 飞书 Schema 2.0 卡片 JSON 上限约 30 KB，强制控制在 20 KB 安全预算以内。 */
export const MAX_CHAT_CARD_BYTES = 20_480;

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

export function truncateUtf8(text: string, maxBytes: number, suffix = "\n…（已截断）"): string {
  if (maxBytes <= 0 || !text) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (maxBytes <= suffixBytes) return sliceUtf8Bytes(text, maxBytes);
  return sliceUtf8Bytes(text, maxBytes - suffixBytes).trimEnd() + suffix;
}

export function safeAttachmentSlug(id: string): string {
  const clean = id.replace(/^dispatch:/, "").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+/, "");
  return (clean || "item").slice(0, 80);
}
