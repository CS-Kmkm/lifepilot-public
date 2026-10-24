import { describe, expect, it } from "vitest";
import { summarizeBundle } from "../../src/features/lp2/settings/BackupPanel";

describe("new-format backup preview (DATA-07)", () => {
  it("reads the export time, the period of its records and their count before a restore", () => {
    const bundle = { schema_version: 23, source_owner: "owner-a", exported_at: "2026-10-23T03:04:05.000Z", tables: { records: [
      { id: "b", status: "active", created_at: "2026-10-20T01:00:00.000Z" },
      { id: "a", status: "cancelled", created_at: "2026-09-01T09:00:00.000Z" },
      { id: "c", status: "active", created_at: "2026-10-22T23:59:00.000Z" },
    ] } };
    expect(summarizeBundle(JSON.stringify(bundle))).toMatchObject({ sourceOwner: "owner-a", exportedAt: "2026-10-23T03:04:05.000Z", from: "2026-09-01T09:00:00.000Z", to: "2026-10-22T23:59:00.000Z", records: 3, cancelled: 1 });
    expect(summarizeBundle(JSON.stringify({ ...bundle, tables: { records: [] } }))).toMatchObject({ from: null, to: null, records: 0 });
    // Offsets are normalized to UTC: 2026-10-23 08:00 in Tokyo is 2026-10-22 23:00 UTC.
    expect(summarizeBundle(JSON.stringify({ ...bundle, exported_at: "2026-10-23T08:00:00+09:00", tables: { records: [{ id: "x", status: "active", created_at: "2026-10-01T07:00:00+09:00" }] } })))
      .toMatchObject({ exportedAt: "2026-10-22T23:00:00.000Z", from: "2026-09-30T22:00:00.000Z" });
  });
  it("refuses files that are not a new-format export", () => {
    for (const text of ["not json", "null", JSON.stringify({ source_owner: "x" }), JSON.stringify({ source_owner: "x", exported_at: "t", tables: {} })]) expect(summarizeBundle(text)).toBeNull();
  });
});
