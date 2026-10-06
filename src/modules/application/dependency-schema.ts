import { z } from "zod";
import { dateOnly, deadline, instant, rawText, title, timezone, uuid, version } from "./validation";

export const taskIds = z.array(uuid).max(1000).refine(ids => new Set(ids).size === ids.length, "Duplicate task ID");
const note = rawText.nullable();
export const procedureState = z.enum(["preparing", "submitted", "waiting", "returned", "confirmed"]);
export const counterpartStatus = z.enum(["unknown", "received", "confirmed"]);
export const procedureFields = {
  title, state: procedureState, task_ids: taskIds, deadline, deadline_timezone: timezone,
  deadline_evidence: note, evidence_confirmed_on: dateOnly.nullable(), guidance_source: note,
  required_documents: note, next_action: note, counterpart_status: counterpartStatus,
};
export const procedureInput = z.object(procedureFields).strict().superRefine((value, context) => {
  if ((value.deadline.kind === "date" || value.deadline.kind === "instant") && (!value.deadline_evidence?.trim() || !value.evidence_confirmed_on))
    context.addIssue({ code: "custom", path: ["deadline_evidence"], message: "A known deadline requires user supplied evidence and confirmation date" });
  if (value.state === "returned" && !value.next_action?.trim()) context.addIssue({ code: "custom", path: ["next_action"], message: "Returned procedures require a next action" });
});
export const procedureSchema = z.object({ ...procedureFields, id: uuid, version, deleted_at: instant.nullable(),
  events: z.array(z.object({ at: instant, state: procedureState, note, next_action: note, counterpart_status: counterpartStatus, deadline, deadline_timezone: timezone, deadline_evidence: note, evidence_confirmed_on: dateOnly.nullable() }).strict()).min(1).max(10000),
}).strict().superRefine((value, context) => {
  const result = procedureInput.safeParse(Object.fromEntries(Object.keys(procedureFields).map(key => [key, value[key as keyof typeof value]])));
  if (!result.success) for (const issue of result.error.issues) context.addIssue({ code: "custom", path: issue.path, message: issue.message });
  for (const [index, event] of value.events.entries()) {
    if ((event.deadline.kind === "date" || event.deadline.kind === "instant") && (!event.deadline_evidence?.trim() || !event.evidence_confirmed_on))
      context.addIssue({ code: "custom", path: ["events", index], message: "Known historical deadline requires evidence" });
    if (event.state === "returned" && !event.next_action?.trim()) context.addIssue({ code: "custom", path: ["events", index], message: "Returned event requires a next action" });
  }
  const last = value.events.at(-1);
  if (last && (last.state !== value.state || last.counterpart_status !== value.counterpart_status || last.next_action !== value.next_action ||
    last.deadline.kind !== value.deadline.kind || ("value" in last.deadline && (! ("value" in value.deadline) || last.deadline.value !== value.deadline.value)) ||
    last.deadline_timezone !== value.deadline_timezone || last.deadline_evidence !== value.deadline_evidence || last.evidence_confirmed_on !== value.evidence_confirmed_on))
    context.addIssue({ code: "custom", path: ["events"], message: "Latest event must match the manually confirmed state" });
});
