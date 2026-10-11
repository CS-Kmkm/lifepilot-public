import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { csvColumns, csvCell, displayCsv, parseCsv, previewCsv } from "@/contracts/csv";
import { ApplicationService } from "@/modules/application";
import { EmbeddedPostgresStore } from "@/platform/database/store";
import { spending } from "@/contracts/lifestyle";
import type { PaymentPlan } from "@/contracts/lifestyle";

const store = new EmbeddedPostgresStore(), service = new ApplicationService(store, { credentialSecret: "synthetic-csv-test-secret-".repeat(3) });
const now = new Date("2026-10-11T03:00:00Z");
afterAll(() => store.close());
const row = (id: string, title = "合成取引", kind = "expense", confirmation = "unconfirmed") => `bank,${id},2026-10-01,${title},1200,groceries,合成店,${kind},paid,${confirmation}`;
const file = (...rows: string[]) => `${csvColumns.join(",")}\r\n${rows.join("\r\n")}\r\n`;
describe("bounded CSV preview", () => {
  it("handles BOM, escaped quotes, embedded CRLF and rejects malformed syntax and bounds", () => {
    expect(parseCsv('\uFEFFa,b\r\n"店,品","二""つ\r\n行"\r\n')).toEqual([["a", "b"], ["店,品", '二"つ\r\n行']]);
    for (const value of ['a,"unclosed', 'a,"closed"bad', 'a,un"quoted', "あ".repeat(200000), file(...Array(501).fill(row("x")))]) expect(() => parseCsv(value)).toThrow();
  });
  it("shows invalid fields, duplicates, future actuals, zero/blank amount and unsupported plans without coercion", () => {
    const rows = previewCsv(file(row("1"), row("1", "改変"), row("2"), row("3").replace("1200", "0"), row("4").replace("1200", ""), row("5").replace("paid", "planned"), row("6").replace("2026-10-01", "2026-12-01")), [], "2026-10-11");
    expect(rows.map(r => r.duplicate)).toEqual([false, true, true, false, false, false, false]);
    expect(rows.slice(3).every(r => r.errors.length > 0)).toBe(true);
    const corrected = previewCsv(file(`${row("corrected")},extra`, row("corrected")));
    expect(corrected[0].errors.length).toBeGreaterThan(0); expect(corrected[1].duplicate).toBe(false);
    expect(() => previewCsv("wrong\nheader")).toThrow(/ヘッダー/);
  });
  it("protects formulas including whitespace/control prefixes and preserves CSV quoting", () => {
    for (const value of ["=1+1", "+x", "-x", "@SUM(A1)", " \t=1", "\r=1"]) expect(csvCell(value)).toMatch(/^"'/);
    expect(csvCell('店,"品"')).toBe('"店,""品"""');
  });
});
describe("atomic selected CSV imports on SQL", () => {
  it("imports only selected valid rows, retains unconfirmed semantics, protects replay/reimport/edit/delete/restore", async () => {
    const owner = randomUUID(), text = file(row("1"), row("2", "合成収入", "income", "confirmed"), row("3").replace("1200", "bad"));
    const command = {kind: "csv.import", operation_key: randomUUID(), expected_version: 0, payload: {text, selected_rows: [2, 3]}};
    const result = await service.execute(owner, command, now);
    expect(await service.execute(owner, command, now)).toEqual(result);
    let snapshot = await service.snapshot(owner, now);
    expect(snapshot.state.lifestyle.expenses).toHaveLength(2);
    expect(spending(snapshot.state.lifestyle, "2026-10")).toMatchObject({income: 1200, gross: 0});
    await expect(service.execute(owner, {...command, operation_key: randomUUID(), expected_version: snapshot.state.revision}, now)).rejects.toMatchObject({code: "csv_invalid_selection"});
    await expect(service.execute(owner, {...command, payload: {...command.payload, selected_rows: [4]}}, now)).rejects.toMatchObject({code: "idempotency_conflict"});
    const entry = snapshot.state.lifestyle.expenses[0];
    const { id, csv_key: _key, version: _version, shopping_id: _shopping, meal_id: _meal, ...fields } = entry;
    await service.execute(owner, {kind: "transaction.save", operation_key: randomUUID(), expected_version: snapshot.state.revision, payload: {...fields, id, title: "訂正"}}, now);
    snapshot = await service.snapshot(owner, now);
    expect(snapshot.state.lifestyle.expenses[0].csv_key).toBe(entry.csv_key);
    const bundle = await service.exportData(owner, now), restoredOwner = randomUUID();
    await service.restore(restoredOwner, bundle, randomUUID(), 0, now);
    const restored = await service.snapshot(restoredOwner, now);
    await expect(service.execute(restoredOwner, {...command, operation_key: randomUUID(), expected_version: restored.state.revision, payload: {text, selected_rows: [2]}}, now)).rejects.toMatchObject({code: "csv_invalid_selection"});
    await service.execute(owner, {kind: "transaction.delete", operation_key: randomUUID(), expected_version: snapshot.state.revision, payload: {id}}, now);
    snapshot = await service.snapshot(owner, now);
    await expect(service.execute(owner, {...command, operation_key: randomUUID(), expected_version: snapshot.state.revision, payload: {text, selected_rows: [2]}}, now)).rejects.toMatchObject({code: "csv_invalid_selection"});
  }, 30000);
  it("rejects tampered selections, stale previews, future actuals and concurrent duplicates without partial writes", async () => {
    const owner = randomUUID(), text = file(row("1"), row("2", "invalid").replace("1200", "bad"));
    const send = (selected_rows: number[], version = 0) => service.execute(owner, {kind: "csv.import", operation_key: randomUUID(), expected_version: version, payload: {text, selected_rows}}, now);
    for (const selection of [[2, 3], [99], [2, 2], []]) await expect(send(selection)).rejects.toBeDefined();
    expect((await service.snapshot(owner, now)).state.lifestyle.expenses).toHaveLength(0);
    const results = await Promise.allSettled([send([2]), send([2])]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect((await service.snapshot(owner, now)).state.lifestyle.expenses).toHaveLength(1);
  }, 30000);
  it("exports filters, plan/actual/confirmation distinctions and formula-safe titles without changing state", async () => {
    const owner = randomUUID(), text = file(row("1", "=SUM(A1)", "income", "confirmed"));
    await service.execute(owner, {kind: "csv.import", operation_key: randomUUID(), expected_version: 0, payload: {text, selected_rows: [2]}}, now);
    const snapshot = await service.snapshot(owner, now);
    const csv = displayCsv(snapshot.state.lifestyle.expenses, {kind: "income"});
    expect(csv).toContain("'=SUM(A1)"); expect(csv).toContain('"transaction"'); expect(csv).toContain('"confirmed"');
    expect(parseCsv(displayCsv(snapshot.state.lifestyle.expenses, {kind: "expense"}))).toHaveLength(1);
    const plan: PaymentPlan = {id: randomUUID(), version: 1, title: "合成予定", due_on: "2026-10-20", amount: 500, kind: "expense", currency: "JPY", category: "other", store: "", source: "synthetic", cancelled: false};
    const records = parseCsv(displayCsv(snapshot.state.lifestyle.expenses, {status: "planned"}, [plan]));
    expect(records).toHaveLength(2); expect(records[1][0]).toBe("payment_plan"); expect(records[1][9]).toBe("planned"); expect(records[1][10]).toBe("unconfirmed");
    expect(await service.snapshot(owner, now)).toEqual(snapshot);
  }, 30000);
});
