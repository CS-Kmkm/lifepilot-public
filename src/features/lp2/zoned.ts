// Browser-safe IANA time-zone helpers built only on Intl. The server re-validates every
// instant; these exist so the form never guesses an offset the person did not choose.
const minuteMs = 60_000;
const zoneName = /^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/;
const formatters = new Map<string, Intl.DateTimeFormat>();

export function isValidTimezone(value: string): boolean {
  if (typeof value !== "string" || !zoneName.test(value)) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: value }); return true; } catch { return false; }
}
/** The runtime's spelling of a zone, as the server canonicalizes it before storing; the name itself if unresolvable. */
export function canonicalZone(value: string): string {
  try { return new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone; } catch { return value; }
}
function formatter(timezone: string) {
  let value = formatters.get(timezone);
  if (!value) {
    value = new Intl.DateTimeFormat("en-US", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
    formatters.set(timezone, value);
  }
  return value;
}
/** Wall clock of an instant as if it were UTC, in milliseconds. */
function wallMs(epochMs: number, timezone: string): number {
  const p = Object.fromEntries(formatter(timezone).formatToParts(new Date(epochMs)).filter(x => x.type !== "literal").map(x => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}
/** UTC offset in whole minutes at an instant, or null for historical second offsets. */
export function offsetAt(epochMinute: number, timezone: string): number | null {
  const offset = wallMs(epochMinute * minuteMs, timezone) - epochMinute * minuteMs;
  return offset % minuteMs === 0 ? offset / minuteMs : null;
}
const pad = (value: number, width = 2) => String(value).padStart(width, "0");
export function formatOffset(offset: number): string {
  const absolute = Math.abs(offset);
  return `${offset < 0 ? "-" : "+"}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
}
export function isLocalTime(value: string): boolean {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  return !!match && Number(match[1]) <= 23 && Number(match[2]) <= 59;
}
function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const epoch = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(epoch) && new Date(epoch).toISOString().slice(0, 10) === value;
}

export type LocalResolution =
  | { kind: "exact"; value: string }
  | { kind: "ambiguous"; earlier: string; later: string }
  | { kind: "nonexistent" }
  | { kind: "invalid" };
/**
 * Resolve a local date and HH:MM in an IANA zone to offset-qualified text
 * (2026-10-14T20:00:00+09:00). A wall time skipped by a transition is nonexistent;
 * a repeated one returns both candidates so the person chooses, never a guessed offset.
 */
export function resolveLocalTime(date: string, time: string, timezone: string): LocalResolution {
  if (!isCalendarDate(date) || !isLocalTime(time) || !isValidTimezone(timezone)) return { kind: "invalid" };
  const wall = Date.parse(`${date}T00:00:00Z`) / minuteMs + Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
  // Every offset in effect within a day either side; a zone changes offset at most once in that span in practice.
  const candidates = new Set<number>();
  for (const probe of [-1560, -720, 0, 720, 1560]) {
    const offset = offsetAt(wall + probe, timezone);
    if (offset === null) return { kind: "invalid" };
    candidates.add(offset);
  }
  const valid = [...candidates].filter(offset => offsetAt(wall - offset, timezone) === offset)
    .map(offset => ({ instant: wall - offset, text: `${date}T${time}:00${formatOffset(offset)}` }))
    .sort((a, b) => a.instant - b.instant);
  if (!valid.length) return { kind: "nonexistent" };
  if (valid.length === 1) return { kind: "exact", value: valid[0].text };
  return { kind: "ambiguous", earlier: valid[0].text, later: valid[valid.length - 1].text };
}

/** Calendar date of an instant in a zone. */
export function localDateOf(epochMs: number, timezone: string): string {
  return new Date(wallMs(epochMs, timezone)).toISOString().slice(0, 10);
}
/** Local date and HH:MM of an instant in a zone. */
export function localPartsIn(epochMs: number, timezone: string): { date: string; time: string } {
  const iso = new Date(wallMs(epochMs, timezone)).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
}
/** The written local date/time/offset of server text such as 2026-10-14T20:00:00+09:00. */
export function splitZoned(text: string): { date: string; time: string; offset: string } {
  return { date: text.slice(0, 10), time: text.slice(11, 16), offset: text.length > 19 ? text.slice(19) : "Z" };
}
/** Offset-qualified text of an instant in a zone, in the form resolveLocalTime writes (2026-10-14T20:00:00+09:00); null for a second offset. */
export function zonedAt(epochMs: number, timezone: string): string | null {
  const offset = offsetAt(Math.floor(epochMs / minuteMs), timezone);
  if (offset === null || epochMs % minuteMs !== 0) return null;
  const { date, time } = localPartsIn(epochMs, timezone);
  return `${date}T${time}:00${formatOffset(offset)}`;
}
