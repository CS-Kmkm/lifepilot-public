import { z } from "zod";
import { dateOnly, instant, title, uuid, version } from "./validation";

export const subscriptionTermsSchema = z.object({
  name: title, contract_state: z.enum(["unknown", "trial", "active", "cancellation_requested", "ending", "ended"]), management_state: z.enum(["active", "paused", "retired"]),
  billing_on: dateOnly.nullable(), renewal_on: dateOnly.nullable(), notice_on: dateOnly.nullable(), ends_on: dateOnly.nullable(),
  amount: z.number().finite().min(0).max(1_000_000_000).nullable(), currency: z.string().regex(/^[A-Z]{3}$/), interval: z.enum(["unknown", "monthly", "bimonthly", "quarterly", "semiannual", "annual", "other"]),
  evidence: z.string().trim().max(1000), confirmed_on: dateOnly.nullable(),
  // Optional for data and backups saved before #58; normalization fills the defaults after hash verification.
  kind: z.enum(["subscription", "housing", "utilities", "water", "telecom", "insurance", "tax", "public", "other"]).optional(), variable: z.boolean().optional(),
}).strict().refine(t => t.currency !== "JPY" || t.amount === null || Number.isInteger(t.amount), "JPY requires integer yen").refine(t => t.contract_state === "unknown" || !!t.confirmed_on && !!t.evidence, "Confirmed contract state requires evidence and date")
  .refine(t => t.confirmed_on === null || !!t.evidence, "Confirmation requires evidence");
const cycleSchema = z.object({ id: uuid, plan_id: uuid.nullable(), confirmed: z.boolean(), cancelled: z.boolean(), evidence: z.string().trim().max(1000), confirmed_on: dateOnly.nullable() }).strict();
export const subscriptionSchema = z.object({ id: uuid, version, terms: subscriptionTermsSchema,
  detached_plans: z.array(z.object({ cycle_id: uuid, plan_id: uuid, terms: subscriptionTermsSchema }).strict()).max(100000),
  cycle: cycleSchema, previous_cycles: z.array(z.object({ cycle: cycleSchema, terms: subscriptionTermsSchema }).strict()).max(100000),
  preparation_task_id: uuid.nullable(), events: z.array(z.object({ id: uuid, at: instant, kind: z.enum(["save", "bill_confirm", "bill_cancel", "prepare", "task_unlink"]), reason: title, terms: subscriptionTermsSchema }).strict()).min(1).max(100000),
}).strict();
const cmd = <K extends string, P extends z.ZodType>(kind: K, payload: P) => z.object({ kind: z.literal(kind), operation_key: uuid, expected_version: version, payload }).strict();
export const subscriptionCommands = [
  cmd("subscription.save", z.object({ id: uuid.optional(), terms: subscriptionTermsSchema, reason: title }).strict()),
  cmd("subscription.bill.confirm", z.object({ id: uuid, cycle_id: uuid.optional(), evidence: title, confirmed_on: dateOnly, amount: z.number().finite().min(0).max(1_000_000_000).nullable().optional() }).strict()),
  cmd("subscription.bill.cancel", z.object({ id: uuid, cycle_id: uuid.optional(), reason: title }).strict()),
  cmd("subscription.prepare", z.object({ id: uuid }).strict()),
  cmd("subscription.bill.next", z.object({ id: uuid, terms: subscriptionTermsSchema, reason: title, confirmation: z.object({ evidence: title, confirmed_on: dateOnly }).strict().nullable().optional() }).strict()),
  cmd("subscription.delete", z.object({ id: uuid, confirmation: z.literal("DELETE") }).strict()),
] as const;
