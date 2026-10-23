import { describe, expect, it } from "vitest";
import { provenanceRecordId, readIngestionLocation, readProductLocation, safeReturn, viewIdentity } from "../../src/features/lp2/model";
const a = "10000000-0000-4000-8000-000000000001", b = "10000000-0000-4000-8000-000000000002";
const now = new Date("2026-10-21T00:00:00Z"), identity = (path: string) => viewIdentity(new URL(path, "http://lp2.invalid"), now);
const view = "from=2026-10-20&to=2026-10-20&tz=Asia%2FTokyo&status=active";
describe("navigation identity and strict workspace returns", () => {
  it("separates selected records/sources and deadline pages while normalizing equivalent URLs", () => {
    for (const [one, two] of [[`/manage/products?id=${a}`, `/manage/products?id=${b}`], [`/records/review?source=${a}`, `/records/review?source=${b}`], ["/manage/products", "/manage/products?status=active"], [`/manage/calendar?${view}`, `/manage/calendar?${view}&deadlines_cursor=YWJj`]]) expect(identity(one)).not.toBe(identity(two));
    expect(identity(`/manage/products?status=all&id=${a.toUpperCase()}`)).toBe(identity(`/manage/products?id=${a}`));
    expect(identity(`/records/review?source=${a}&return=%2Freview%3Fanchor%3D2026-10-20%26period%3Dweek`)).toBe(identity(`/records/review?return=%2Freview%3Fperiod%3Dweek%26anchor%3D2026-10-20&source=${a}`));
  });
  it("rejects ambiguous, external, malformed and unknown workspace navigation", () => {
    for (const raw of [`/records/review?source=${a}&source=${b}`, "/records/review?source=bad", "/records/review?owner_id=foreign", "/records/review?return=https%3A%2F%2Fevil.example", "/capture?return=https%3A%2F%2Fevil.example", `/capture?source=${a}`, `/manage/products?id=${a}&status=deleted`, "/manage/products?unknown=1", "/settings?source=x", "/records/review#outside", "/capture#outside", `/manage/calendar?${view}&deadlines_cursor=%25`, `/manage/calendar?${view}&deadlines_cursor=a&deadlines_cursor=b`]) expect(safeReturn(raw, now), raw).toBeNull();
    expect(readIngestionLocation("/records/review", new URLSearchParams("source=bad"), now)).toMatchObject({ source: null, invalid: true });
    expect(readProductLocation(new URLSearchParams(`id=${a}&status=active`), now)).toMatchObject({ selected: a, status: "active", invalid: false });
  });
  it("keeps selected Product/source, flat stock context and deadline continuation across detail detours", () => {
    const products = `/manage/products?id=${a}&status=active&return=${encodeURIComponent("/search?q=rice")}`, stock = `/manage/inventory/${a}?${view}&return=${encodeURIComponent(products)}`;
    const stockBack = safeReturn(stock, now)!;
    expect(new URL(stockBack, "http://lp2.invalid").searchParams.get("return")).toBe(products);
    const calendar = `/manage/calendar?${view}&deadlines_cursor=YWJj`, fact = `/records/activity/${b}?${view}&return=${encodeURIComponent(calendar)}`;
    const capture = safeReturn(`/records/review?source=${a}&return=${encodeURIComponent(fact)}`, now)!;
    const factBack = new URL(capture, "http://lp2.invalid").searchParams.get("return")!;
    const calendarBack = new URL(factBack, "http://lp2.invalid").searchParams.get("return")!;
    expect(new URL(calendarBack, "http://lp2.invalid").searchParams.get("deadlines_cursor")).toBe("YWJj");
    expect(safeReturn("/settings", now)).toBe("/settings");
    // The connections page selects one source and keeps a validated return URL; capture selects none.
    expect(readIngestionLocation("/settings/connections", new URLSearchParams(`source=${a}&return=${encodeURIComponent(products)}`), now)).toMatchObject({ source: a, back: products, invalid: false });
    expect(readIngestionLocation("/settings/connections", new URLSearchParams("source=bad"), now)).toMatchObject({ source: null, invalid: true });
    // Capture keeps only its return URL: it selects no source item since review moved to /records/review.
    expect(readIngestionLocation("/capture", new URLSearchParams(`return=${encodeURIComponent(products)}`), now)).toMatchObject({ source: null, back: products, invalid: false });
    expect(readIngestionLocation("/capture", new URLSearchParams(`source=${a}`), now)).toMatchObject({ source: null, invalid: true });
    expect(readIngestionLocation("/records/review", new URLSearchParams(`source=${a}&return=${encodeURIComponent(products)}`), now)).toMatchObject({ source: a, back: products, invalid: false });
  });
  it("recognizes only implemented fact selectors for shared provenance", () => {
    expect(provenanceRecordId(`/records/activity/${a}`, new URLSearchParams())).toBe(a);
    expect(provenanceRecordId("/domains/food", new URLSearchParams(`entry=${a}`))).toBe(a);
    expect(provenanceRecordId("/manage/money", new URLSearchParams(`f-kind=transactions&f-id=${a}`))).toBe(a);
    for (const [path, query] of [["/records/new", ""], [`/records/unknown/${a}`, ""], ["/manage/money", `f-kind=accounts&f-id=${a}`], ["/domains/food", `entry=${a}&entry=${b}`], ["/domains/food", "entry=bad"]]) expect(provenanceRecordId(path, new URLSearchParams(query))).toBeNull();
  });
});
