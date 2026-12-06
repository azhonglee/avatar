/** 为人名生成稳定、克制的首字缩写与低饱和色板索引。 */

export function avatarInitial(name: string): string {
  const ch = Array.from(name.trim())[0] ?? "";
  if (!ch) return "?";
  return /[a-z]/i.test(ch) ? ch.toUpperCase() : ch;
}

export function avatarTone(name: string): number {
  let h = 2166136261;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h) % 6;
}
