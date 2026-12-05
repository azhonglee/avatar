const formatters = new Map<string, Intl.DateTimeFormat>();

/** 解析 "HH:MM"（也接受 "H:MM"），返回当天第几分钟；格式不对返回 undefined。 */
export function parseHHMM(s: string): number | undefined {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) return undefined;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return undefined;
  return h * 60 + mi;
}

/** 某时刻在指定时区里是当天第几分钟。时区无效时抛 RangeError。 */
export function localMinutes(ts: number, timeZone: string): number {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone, hour12: false, hour: "2-digit", minute: "2-digit" });
    formatters.set(timeZone, f);
  }
  const parts = f.formatToParts(new Date(ts));
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0) % 24;
  const mi = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return h * 60 + mi;
}
