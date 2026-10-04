import { DomainError } from "../../contracts/domain";

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timezone: string): Intl.DateTimeFormat {
  let value = formatters.get(timezone);
  if (!value) {
    try {
      value = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
    } catch { throw new DomainError("invalid_timezone", "有効な IANA タイムゾーンを指定してください。"); }
    formatters.set(timezone, value);
  }
  return value;
}
function parts(now: Date, timezone: string): Record<string, string> {
  if (!Number.isFinite(now.getTime())) throw new DomainError("invalid_instant", "有効な日時を指定してください。");
  return Object.fromEntries(formatter(timezone).formatToParts(now).filter(p => p.type !== "literal").map(p => [p.type, p.value]));
}
export function localDate(now: Date, timezone: string): string {
  const p = parts(now, timezone);
  return `${p.year}-${p.month}-${p.day}`;
}
export function localTime(now: Date, timezone: string): string {
  const p = parts(now, timezone);
  return `${p.hour}:${p.minute}`;
}
export function dateEpoch(date: string): number {
  const epoch = Date.parse(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(epoch) || new Date(epoch).toISOString().slice(0, 10) !== date) throw new DomainError("invalid_date", "有効な日付を指定してください。");
  return epoch;
}
export function addDays(date: string, days: number): string { return new Date(dateEpoch(date) + days * 86400000).toISOString().slice(0, 10); }
export function weekday(date: string): number { return new Date(dateEpoch(date)).getUTCDay(); }

/** Map a local wall time to one instant; never silently choose an offset at DST transitions. */
export function localInstant(date: string, time: string, timezone: string): Date {
  const base = dateEpoch(date);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new DomainError("invalid_time", "時刻を HH:mm 形式で指定してください。");
  const [hour, minute] = time.split(":").map(Number);
  const wall = base + hour * 3600000 + minute * 60000;
  const offsets = new Set<number>();
  for (let h = -36; h <= 36; h += 6) {
    const sampled = new Date(wall + h * 3600000);
    const p = parts(sampled, timezone);
    offsets.add(Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`) - sampled.getTime());
  }
  const candidates = [...offsets].map(offset => new Date(wall - offset)).filter(candidate => localDate(candidate, timezone) === date && localTime(candidate, timezone) === time);
  if (candidates.length !== 1) throw new DomainError("ambiguous_local_time", "この現地時刻は存在しないか複数の日時に対応します。時差を確認してください。");
  return candidates[0];
}
