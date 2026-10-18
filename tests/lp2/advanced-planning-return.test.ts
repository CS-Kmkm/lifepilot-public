import { describe, expect, it } from "vitest";
import { detailReturn, goalsPath, proceduresPath } from "@/features/lp2/advanced-planning/planningApi";

const id = "4a5c3d18-b562-4ed9-9359-e818e661a581";
const now = new Date("2026-10-19T00:00:00Z");

describe("Goal and Procedure detail return boundaries", () => {
  it("retains each own workspace's existing filters and drops foreign query fields", () => {
    expect(detailReturn("/manage/goals?show=all&state=paused&kind=protection&domain=learning&tz=UTC&extra=1", goalsPath, now))
      .toBe("/manage/goals?show=all&state=paused&kind=protection&domain=learning");
    expect(detailReturn("/manage/procedures?show=cancelled&state=waiting&domain=work&extra=1", proceduresPath, now))
      .toBe("/manage/procedures?show=cancelled&state=waiting&domain=work");
  });

  it.each([goalsPath, proceduresPath] as const)("allows only actual related detail producers from %s, preserving their zone", path => {
    for (const type of path === goalsPath ? ["learning", "context"] : ["context"]) {
      expect(detailReturn(`/records/${type}/${id}?tz=America%2FNew_York&return=https%3A%2F%2Fexample.invalid&extra=1`, path, now))
        .toBe(`/records/${type}/${id}?tz=America%2FNew_York`);
    }
  });

  it.each([goalsPath, proceduresPath] as const)("refuses external, malformed and unrelated internal targets from %s", path => {
    for (const raw of [null, "", "https://example.invalid/leave", "//example.invalid/leave", "/\\example.invalid", `/records/learning/${id} bad`,
      "/records/learning/not-an-id", `/records/context/${id}/extra`, `/records/task/${id}`, `/records/work/${id}`, `/records/goal/${id}`, "/home",
      "/domains/work", "/domains/learning", "/manage/contexts", `/records/learning-material/${id}`])
      expect(detailReturn(raw, path, now), String(raw)).toBe(path);
    expect(detailReturn(path === goalsPath ? proceduresPath : goalsPath, path, now)).toBe(path);
    if (path === proceduresPath) expect(detailReturn(`/records/learning/${id}?tz=America%2FNew_York`, path, now)).toBe(proceduresPath);
  });

  it("uses the shared validated-zone fallback without carrying arbitrary return parameters", () => {
    expect(detailReturn(`/records/learning/${id}?tz=invalid&return=%2Fhome`, goalsPath, now))
      .toBe(`/records/learning/${id}?tz=Asia%2FTokyo`);
  });
});
