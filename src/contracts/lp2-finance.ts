import { z } from "zod";
import { expectedRevisions, operationKey, text, uuid } from "../lp2/kernel";
import { domains, type RecordRef } from "../lp2/types";

export const yen = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const date = z.iso.date().nullable();
const command = { operation_key: operationKey, expected_revisions: expectedRevisions };
/** A payment log's own words for one movement (#180): who it was with, what the log called it and how it was paid. */
const postingDetail = text(500).nullable().optional();
// Optional with no default, so a posting sent without them parses (and hashes) exactly as before.
export const financePostingInput = z.strictObject({ account_id: uuid, direction: z.enum(["in", "out"]), amount: yen.refine(v => v > 0), paid_on: date, counterparty: postingDetail, description: postingDetail, method: postingDetail });
export const financeAllocationInput = z.strictObject({ domain: z.enum(domains).nullable(), category: text(100).nullable(), amount: yen.refine(v => v > 0), refund_of_allocation_id: uuid.nullable().default(null) });
export const financeAccountInput = z.strictObject({ ...command, id: uuid.optional(), name: text(500), initial_amount: z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER).nullable(), initial_on: date }).refine(v => (v.initial_amount === null) === (v.initial_on === null));
export const financeTransactionInput = z.strictObject({ ...command, kind: z.enum(["income", "expense", "transfer", "refund"]), title: text(500), occurred_on: date, amount: yen.refine(v => v > 0), refund_of: uuid.optional(), postings: z.array(financePostingInput).max(200), allocations: z.array(financeAllocationInput).max(200) }).refine(v => (v.kind === "refund") === (v.refund_of !== undefined));
export const financePostInput = z.strictObject({ ...command, transaction_id: uuid, postings: z.array(financePostingInput).min(1).max(200) });
export const financeCancelInput = z.strictObject({ ...command, transaction_id: uuid });
export const financeCorrectInput = z.strictObject({ ...command, transaction_id: uuid, title: text(500), occurred_on: date, amount: yen.refine(v=>v>0), postings: z.array(financePostingInput).max(200), allocations: z.array(financeAllocationInput).max(200) });
export const financeBudgetInput = z.strictObject({ ...command, id: uuid.optional(), title: text(500), from: z.iso.date(), to: z.iso.date(), amount: yen, category: text(100).nullable(), domain: z.enum(domains).nullable() }).refine(v => v.from <= v.to);
export const financeContractInput = z.strictObject({ ...command, id: uuid.optional(), title: text(500), state: z.enum(["active", "paused", "ended"]) });
export const financeBillInput = z.strictObject({ ...command, id: uuid.optional(), title: text(500), contract_id: uuid.nullable(), amount: yen, due_on: date, state: z.enum(["open", "cancelled"]) });
export const financeMatchInput = z.strictObject({ ...command, bill_id: uuid, transaction_id: uuid, amount: yen.refine(v => v > 0) });
export const financeUnmatchInput = z.strictObject({ ...command, match_id: uuid });
export const financeKinds = ["accounts", "transactions", "budgets", "contracts", "bills"] as const;
export const financeQuery = z.strictObject({ kind: z.enum(financeKinds), id: uuid.optional(), status: z.enum(["active", "cancelled", "all"]).default("active"), limit: z.coerce.number().int().min(1).max(100).default(50), cursor: z.string().min(1).max(512).regex(/^[A-Za-z0-9_-]+$/).optional() });
export type FinanceResult = { id: string; refs: RecordRef[] };
export interface FinanceDeadline { record_ref: RecordRef; title: string; due: { kind: "date"; date: string } | { kind: "unknown" }; outstanding_amount: string; detail_url: string }
/** Aggregate values are decimal strings, including values outside JavaScript's safe integer range. */
export type FinanceRow = Record<string, unknown> & { id: string; revision: number; status: string };
export interface FinanceView { items: FinanceRow[]; next_cursor: string | null; refs: RecordRef[]; totals: { income: string; spending: string; unposted: string }; deadlines: FinanceDeadline[] }
