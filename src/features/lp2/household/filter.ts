import type { Status } from "../model";

// Shared by the workspace and safe internal return sanitizer. No runtime model dependency.
const statuses = ["active", "cancelled", "all"] as const;
export const schedulingFilters = ["none", "running", "paused", "retired"] as const;
export type SchedulingFilter = typeof schedulingFilters[number];
export interface ChoreFilter { status: Status; q: string; location: string; scheduling: SchedulingFilter | "" }
export const emptyChoreFilter: ChoreFilter = { status: "active", q: "", location: "", scheduling: "" };
const oneOf = <T extends string>(values: readonly T[], value: string | null): T | null => value !== null && (values as readonly string[]).includes(value) ? value as T : null;
const searchText = (value: string | null) => value !== null && value.trim().length > 0 && value.trim().length <= 100 && !value.includes("\0") ? value.trim() : null;
export const locationText = (value: string | null) => value !== null && value.trim().length > 0 && [...value.trim()].length <= 100 && !value.includes("\0") ? value.trim() : null;

export function readChoreFilter(get: (key: string) => string | null): { filter: ChoreFilter; notices: string[] } {
  const notices: string[] = [];
  const status = get("hstatus"), scheduling = get("hsched"), q = get("hq"), location = get("hloc");
  const filter: ChoreFilter = {
    status: status === null ? "active" : oneOf(statuses, status) ?? "active",
    q: searchText(q) ?? "", location: locationText(location) ?? "",
    scheduling: scheduling === null ? "" : oneOf(schedulingFilters, scheduling) ?? "",
  };
  if ((status !== null && !oneOf(statuses, status)) || (scheduling !== null && !oneOf(schedulingFilters, scheduling)) || (q !== null && !searchText(q)) || (location !== null && !locationText(location))) notices.push("分からない一覧の条件は外しました。");
  return { filter, notices };
}
export const choreFilterQuery = (f: ChoreFilter): Record<string, string | undefined> => ({
  hstatus: f.status === "active" ? undefined : f.status, hq: f.q || undefined, hloc: f.location || undefined, hsched: f.scheduling || undefined,
});
