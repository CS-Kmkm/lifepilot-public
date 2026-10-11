import { z } from "zod";
import { dateOnly, deadline, instant, minutes, rawText, title, uuid, version } from "../modules/application/validation";

export const assistantProvider = z.enum(["local", "codex", "chatgpt"]);
export const assistantTerms = z.enum(["a0-v1", "a0-siwc-v1"]);
const id = z.object({ id: uuid }).strict();
const action = <K extends string, P extends z.ZodType>(kind: K, payload: P, existing = false) => z.object({
  kind: z.literal(kind), payload, expected_version: existing ? version : z.null(),
}).strict();
export const assistantActionSchema = z.discriminatedUnion("kind", [
  action("task.add", z.object({ title, intended_on: dateOnly.nullable(), deadline, duration_minutes: minutes, preparation_minutes: minutes, priority: z.number().int().min(0).max(5) }).strict()),
  action("task.edit", z.object({ id: uuid, title: title.optional(), intended_on: dateOnly.nullable().optional(), deadline: deadline.optional(), duration_minutes: minutes.optional(), preparation_minutes: minutes.optional() }).strict().refine(p => Object.keys(p).length > 1), true),
  action("task.complete", id, true), action("task.reopen", id, true), action("task.skip", id, true),
  action("task.postpone", z.object({id:uuid,intended_on:dateOnly}).strict(), true),
  action("task.place", z.object({id:uuid,start:instant,end:instant,preparation_minutes:minutes,deadline_acknowledged:z.boolean()}).strict(),true),
  action("action.undo",id,true),
  action("inbox.organize", z.object({id:uuid,title,intended_on:dateOnly.nullable(),deadline}).strict(), true),
  action("inbox.link",z.object({id:uuid,task_id:uuid,task_version:version}).strict(),true),
]);
export const assistantOutputSchema = z.object({ reply: z.string().trim().min(1).max(4000),
  next_step: z.string().max(1000), reason: z.string().max(1000), actions: z.array(assistantActionSchema).max(3) }).strict();
export type AssistantAction = z.infer<typeof assistantActionSchema>;
export const assistantChangeSchema=z.object({label:z.string().max(10000),fields:z.array(z.object({name:z.string().max(100),before:z.string().max(20000),after:z.string().max(20000)}).strict()).max(50)}).strict();
export const assistantChangesSchema=z.array(assistantChangeSchema).max(20);
export const assistantConsentSchema = z.object({ version, provider: assistantProvider, model: z.string().min(1).max(200),
  terms_version: assistantTerms, connection_id: uuid.optional(), granted: z.boolean(), confirmed_at: instant }).strict();
export const assistantMessageSchema = z.object({ id: uuid, version, raw_text: rawText, captured_at: instant, provider: assistantProvider,
  model: z.string().min(1).max(200), connection_id: uuid.optional(), consent_version: version, input_revision: version, expires_at: instant,
  status: z.enum(["queued", "processing", "ready", "failed", "applied", "rejected"]),
  failure_code: z.enum(["auth","quota","provider"]).optional(),
  output: assistantOutputSchema.nullable(), changes:assistantChangesSchema.optional(), result_ids: z.array(uuid).max(3), context_ids: z.array(uuid).max(1000).default([]), replaces_id: uuid.nullable() }).strict()
  .refine(m => ["ready","applied"].includes(m.status) ? m.output !== null : true, "Ready candidates require output");
export const assistantStateSchema = z.object({ consent: assistantConsentSchema.nullable(), messages: z.array(assistantMessageSchema).max(1000),
  daily_calls:z.array(z.object({date:dateOnly,count:z.number().int().min(0).max(20)}).strict()).max(30).optional() }).strict();
export type AssistantState = z.infer<typeof assistantStateSchema>;
export type AssistantMessage = z.infer<typeof assistantMessageSchema>;
export function emptyAssistant(): AssistantState { return {consent:null,messages:[]}; }
const cmd = <K extends string, P extends z.ZodType>(kind: K, payload: P) => z.object({kind:z.literal(kind),operation_key:uuid,expected_version:version,payload}).strict();
export const assistantCommands = [
  cmd("assistant.consent", z.object({provider:assistantProvider,model:z.string().min(1).max(200),terms_version:assistantTerms,connection_id:uuid.optional(),granted:z.boolean()}).strict()
    .refine(p=>p.provider==="chatgpt"?p.terms_version==="a0-siwc-v1"&&!!p.connection_id:p.terms_version==="a0-v1"&&!p.connection_id)),
  cmd("assistant.request", z.object({raw_text:rawText,provider:assistantProvider,model:z.string().min(1).max(200),connection_id:uuid.optional(),consent_version:version,replaces_id:uuid.nullable().default(null)}).strict()
    .refine(p=>p.provider==="chatgpt"?!!p.connection_id:!p.connection_id)),
  cmd("assistant.apply", z.object({id:uuid,candidate_version:version,input_revision:version,consent_version:version,confirmed:z.literal(true)}).strict()),
  cmd("assistant.reject", id), cmd("assistant.delete", id),
] as const;
