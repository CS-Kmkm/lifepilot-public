import { z } from "zod";
export const uuid = z.uuid();
export const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value && value >= "0001-01-01";
}, "Invalid calendar date");
export const instant = z.iso.datetime({ offset: true }).refine((value) => {
  const date = value.slice(0, 10);
  return dateOnly.safeParse(date).success && Number.isFinite(Date.parse(value)) && dateOnly.safeParse(new Date(value).toISOString().slice(0, 10)).success;
}, "Invalid instant").transform((value) => new Date(value).toISOString());
export const timezone = z.string().max(100).refine((value) => {
  try { if (/^[+-]/.test(value)) return false; new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; }
}, "Invalid IANA timezone");
export const clockTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const nonBlank = (limit: number) => z.string().refine((value) => value.trim().length > 0, "Text is required")
  .refine((value) => [...value].length <= limit, `Text must be at most ${limit} code points`);
export const rawText = nonBlank(10000);
export const title = nonBlank(200);
export const version = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const minutes = z.number().int().min(0).max(1440).nullable();
export const deadline = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(), z.object({ kind: z.literal("unknown") }).strict(),
  z.object({ kind: z.literal("date"), value: dateOnly }).strict(),
  z.object({ kind: z.literal("instant"), value: instant }).strict(),
]);
export const timeWindow = z.object({ start: clockTime, end: clockTime, reserve_minutes: z.number().int().min(0).max(1440) }).strict()
  .refine((value) => value.start < value.end, "Window must end after start");
const windows = z.array(timeWindow).max(24).refine((items) => {
  const sorted = [...items].sort((a, b) => a.start.localeCompare(b.start));
  return sorted.every((item, index) => index === 0 || sorted[index - 1].end <= item.start);
}, "Windows must not overlap");
export const weeklyTemplate = z.object({ weekdays: z.record(z.string().regex(/^[0-6]$/), windows) }).strict();
export const dayOverride = z.object({ date: dateOnly, windows }).strict();
export const calendarBlock = z.object({ id: uuid, start: instant, end: instant, kind: z.enum(["fixed", "protected"]), title }).strict()
  .refine((value) => value.start < value.end, "Block must end after start");
export const notificationSettings = z.object({ enabled: z.boolean(), send_time: clockTime, timezone,
  channel: z.enum(["local_preview", "webhook"]), webhook_url: z.url().max(2048).nullable(),
}).strict().refine((value) => value.channel !== "webhook" || (value.webhook_url !== null && value.webhook_url.startsWith("https://")), "Webhook requires HTTPS URL");

export const workdayContext = z.object({ mode: z.enum(["unknown", "office", "home", "off"]), lunch: z.enum(["unknown", "packed", "home", "out", "skip"]), source: z.enum(["unknown", "home", "restaurant", "convenience", "other"]) }).strict()
  .refine(value => value.lunch !== "skip" || value.source === "unknown", "Skipped lunch has no procurement source");
export const workSchedule = z.object({ weekdays: z.record(z.string().regex(/^[0-6]$/), workdayContext), overrides: z.array(z.object({ date: dateOnly, context: workdayContext }).strict()).max(3660) }).strict()
  .refine(value => new Set(value.overrides.map(item => item.date)).size === value.overrides.length, "Duplicate workday override");
export const workdayCondition = z.object({ mode: z.enum(["unknown", "office", "home", "off"]).nullable(), lunch: z.enum(["unknown", "packed", "home", "out", "skip"]).nullable(), source: z.enum(["unknown", "home", "restaurant", "convenience", "other"]).nullable() }).strict();
