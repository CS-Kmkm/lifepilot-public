import { z } from "zod";
import { expenseFields } from "../modules/application/lifestyle-schema";
import type { Expense, PaymentPlan } from "./lifestyle";

export const CSV_LIMIT = 512_000;
export const CSV_ROWS = 500;
export const csvColumns = ["source", "external_id", "date", "title", "amount", "category", "store", "kind", "status", "confirmation"] as const;
export const csvImportPayload = z.object({ text: z.string().max(CSV_LIMIT), selected_rows: z.array(z.number().int().min(2).max(CSV_ROWS + 1)).min(1).max(CSV_ROWS).refine(rows => new Set(rows).size === rows.length) }).strict();
const identifier = z.string().trim().min(1).max(100).refine(value => !/[\u0000-\u001f\u007f]/u.test(value), "Control characters are not allowed in identifiers");
const rowSchema = z.object({ source: identifier, external_id: identifier, ...expenseFields,
  amount: z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).refine(n => n <= 1_000_000_000), kind: z.enum(["expense", "income"]), status: z.literal("paid"), confirmation: z.enum(["confirmed", "unconfirmed"]) }).strict();
export type CsvRow = z.infer<typeof rowSchema>;
export interface CsvPreviewRow { row: number; cells: string[]; value?: CsvRow; errors: string[]; duplicate: boolean; }
export const csvKey = (row: CsvRow) => JSON.stringify([row.source, row.external_id]);
const fingerprint = (row: Pick<Expense, "date" | "title" | "amount" | "category" | "store" | "kind" | "status" | "confirmation">) => JSON.stringify([row.date, row.title, row.amount, row.category, row.store, row.kind ?? "expense", row.status, row.confirmation ?? "confirmed"]);

/** Strict RFC-style CSV; logical records are numbered (quoted newlines do not advance the record number). */
export function parseCsv(text: string): string[][] {
  if (new TextEncoder().encode(text).length > CSV_LIMIT) throw new Error("CSVはUTF-8で512,000バイト以内にしてください");
  const input = text.replace(/^\uFEFF/, ""), rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false, closed = false;
  const pushCell = () => { row.push(cell); cell = ""; closed = false; if (row.length > 40) throw new Error("列数が多すぎます"); };
  const pushRow = () => { pushCell(); rows.push(row); row = []; if (rows.length > CSV_ROWS + 1) throw new Error("データは500行以内にしてください"); };
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quoted) {
      if (c === '"') { if (input[i + 1] === '"') { cell += '"'; i++; } else { quoted = false; closed = true; } }
      else cell += c;
    } else if (c === ",") pushCell();
    else if (c === "\n" || c === "\r") { if (c === "\r" && input[i + 1] === "\n") i++; pushRow(); }
    else if (closed) throw new Error("閉じ引用符の後には区切りだけを指定してください");
    else if (c === '"') { if (cell) throw new Error("引用符はセルの先頭に指定してください"); quoted = true; }
    else cell += c;
    if (cell.length > 12_000) throw new Error("セルが長すぎます");
  }
  if (quoted) throw new Error("引用符が閉じられていません");
  if (cell || row.length || closed) pushRow();
  return rows;
}
export function previewCsv(text: string, existing: Expense[] = [], today?: string): CsvPreviewRow[] {
  const [header, ...records] = parseCsv(text);
  if (!header || JSON.stringify(header) !== JSON.stringify(csvColumns)) throw new Error(`ヘッダーをテンプレートに合わせてください: ${csvColumns.join(",")}`);
  const keys = new Set(existing.flatMap(e => e.csv_key ? [e.csv_key] : [])), facts = new Set(existing.map(fingerprint));
  return records.map((cells, index) => {
    const parsed = rowSchema.safeParse(Object.fromEntries(csvColumns.map((column, i) => [column, cells[i]])));
    const errors = cells.length === csvColumns.length ? [] : ["列数が一致しません"];
    if (!parsed.success) errors.push(...parsed.error.issues.map(issue => `${issue.path.join(".")}: 入力値を確認してください`));
    const value = parsed.success ? parsed.data : undefined;
    if (value && today && value.date > today) errors.push("実績の日付は今日以前にしてください");
    const duplicate = !!value && (keys.has(csvKey(value)) || facts.has(fingerprint(value)));
    if (value && errors.length === 0) { keys.add(csvKey(value)); facts.add(fingerprint(value)); }
    return { row: index + 2, cells, value, errors, duplicate };
  });
}
export function csvCell(value: unknown): string {
  const text = String(value ?? "");
  // Prefix before quoting: spreadsheets may ignore leading whitespace/control characters before formulas.
  const safe = /^[\s\u0000-\u001f]*[=+@-]/u.test(text) || /^[\t\r\n]/u.test(text) ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
}
export const csvTemplate = `${csvColumns.join(",")}\r\nexample-bank,synthetic-001,2026-10-01,合成取引,1200,groceries,合成店,expense,paid,unconfirmed\r\n`;
export interface CsvExportFilter { from?: string; to?: string; kind?: Expense["kind"]; status?: Expense["status"]; confirmation?: Expense["confirmation"]; }
export function displayCsv(expenses: Expense[], filter: CsvExportFilter = {}, plans: PaymentPlan[] = []): string {
  const columns = ["record_type", "id", "date", "title", "amount", "currency", "category", "store", "kind", "status", "confirmation", "source", "account_id", "destination_account_id", "refund_of", "allocations", "settlement"] as const;
  const ledger = expenses.map(e => ({ ...e, record_type: "transaction", settlement: "" }));
  const planned = plans.map(p => ({ ...p, record_type: "payment_plan", date: p.due_on, status: p.cancelled ? "cancelled" : "planned", confirmation: "unconfirmed", allocations: p.proposed_transaction?.allocations ?? [], account_id: p.proposed_transaction?.account_id ?? null, destination_account_id: p.proposed_transaction?.destination_account_id ?? null, refund_of: null, settlement: p.settlement ? JSON.stringify(p.settlement) : "" }));
  const rows = [...ledger, ...planned].filter(e => (!filter.from || e.date >= filter.from) && (!filter.to || e.date <= filter.to) && (!filter.kind || (e.kind ?? "expense") === filter.kind) && (!filter.status || e.status === filter.status) && (!filter.confirmation || (e.confirmation ?? "confirmed") === filter.confirmation));
  return "\uFEFF" + [columns.map(csvCell).join(","), ...rows.map(e => columns.map(c => csvCell(c === "allocations" ? JSON.stringify(e.allocations ?? [{category: e.category, amount: e.amount}]) : e[c] ?? ({ currency: "JPY", kind: "expense", confirmation: "confirmed", source: "manual" } as Record<string, string>)[c] ?? "")).join(","))].join("\r\n") + "\r\n";
}
