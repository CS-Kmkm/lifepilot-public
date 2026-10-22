import { describe, expect, it } from "vitest";
import { safeReturn, readPageState } from "../../src/features/lp2/model";
import { choreHref, householdReturn, workspaceHref } from "../../src/features/lp2/household/model";
import { readChoreFilter } from "../../src/features/lp2/household/filter";
import { planningReturn } from "../../src/features/lp2/planning/planning";

const now = new Date("2026-10-19T00:00:00Z"), id = "11111111-1111-4111-8111-111111111111";
const period: Record<string, string> = { from: "2026-10-01", to: "2026-10-19", tz: "Asia/Tokyo" };
const state = readPageState("/domains/chores", key => period[key] ?? null, now).state;
const list = workspaceHref(state, { status: "all", q: "玄関掃除", location: "東玄関", scheduling: "paused" });

describe("Household internal return boundaries", () => {
  it("retains the validated list through canonical Task and Routine return parsing", () => {
    const detail = choreHref(id, state, list);
    for (const parsed of [safeReturn(detail, now), planningReturn(detail, now)]) {
      const url = new URL(parsed!, "http://lp2.invalid");
      expect(url.pathname).toBe(`/records/household-chore/${id}`);
      expect(householdReturn(url.searchParams.get("return"), now)).toBe(list);
    }
  });
  it("drops foreign and deeper nested return chains", () => {
    for (const back of ["https://evil.invalid", "//evil.invalid", "/records/activity/" + id, "/domains/chores/../work?hq=bad"]) {
      expect(new URL(safeReturn(choreHref(id, state, back), now)!, "http://lp2.invalid").searchParams.has("return")).toBe(false);
    }
    const deep = `${list}&return=${encodeURIComponent("/domains/work")}`;
    const parsed = new URL(safeReturn(choreHref(id, state, deep), now)!, "http://lp2.invalid");
    expect(parsed.searchParams.get("return")).toBe(list);
  });
  it("keeps only validated workspace filters and preserves Unicode location code points", () => {
    const valid = new URL(list, "http://lp2.invalid");
    valid.searchParams.set("junk", "discard");
    expect(safeReturn(valid.pathname + valid.search, now)).toBe(list);
    const bad: Record<string, string> = { hstatus: "bad", hq: "x".repeat(101), hloc: "\0", hsched: "bad" };
    const invalid = readChoreFilter(key => bad[key] ?? null);
    expect(invalid.filter).toEqual({ status: "active", q: "", location: "", scheduling: "" });
    expect(invalid.notices).toHaveLength(1);
    expect(readChoreFilter(key => key === "hloc" ? "😀".repeat(100) : null).filter.location).toHaveLength(200);
  });
  it("rejects overlong, malformed and external top-level return targets", () => {
    for (const raw of ["//evil.invalid", "https://evil.invalid", "/records/household-chore/bad", "/domains/chores?hq=" + "x".repeat(8193), "/\\evil.invalid"]) expect(safeReturn(raw, now)).toBeNull();
  });
  it("preserves maximum valid multibyte filters across both encoded return hops", () => {
    const longList = workspaceHref(state, { status: "all", q: "掃".repeat(100), location: "😀".repeat(100), scheduling: "paused" });
    const longDetail = choreHref(id, state, longList);
    expect(longDetail.length).toBeGreaterThan(1000);
    const returned = new URL(planningReturn(longDetail, now)!, "http://lp2.invalid");
    expect(householdReturn(returned.searchParams.get("return"), now)).toBe(longList);
  });
});
