import { structuredSearchQuery, reviewQuery } from "@/contracts/lp2-review-search";
import { isLocalDate } from "../model";
import { isValidTimezone } from "../zoned";

/** Preserve only validated scalar search/review conditions when returning from a source record. */
export function sanitizeReturn(pathname: string, params: URLSearchParams): Record<string, string | undefined> {
  const raw: Record<string, unknown> = {};
  const keys = pathname === "/review" ? ["anchor", "period", "tz"] : ["q", "type", "status", "certainty", "domain", "context", "from", "to", "tz", "undated", "limit", "cursor"];
  for (const key of keys) {
    if (params.getAll(key).length > 1) return {};
    const value = params.get(key); if (value) raw[key] = value;
  }
  if (raw.undated === "true" || raw.undated === "false") raw.undated = raw.undated === "true";
  if (typeof raw.limit === "string" && /^[0-9]{1,3}$/.test(raw.limit)) raw.limit = Number(raw.limit);
  if ([raw.anchor, raw.from, raw.to].some(d => d !== undefined && (typeof d !== "string" || !isLocalDate(d)))) return {};
  if (raw.tz !== undefined && (typeof raw.tz !== "string" || !isValidTimezone(raw.tz))) return {};
  const parsed = (pathname === "/review" ? reviewQuery : structuredSearchQuery).safeParse(raw);
  if (!parsed.success) return {};
  if ("from" in parsed.data && parsed.data.from && parsed.data.to && parsed.data.from > parsed.data.to) return {};
  return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, String(value)]));
}
