import { z } from "zod";
import type { PlanningPage, TaskRelatedSession } from "../contracts/lp2-planning";
import { planningCursorInput } from "../contracts/lp2-planning";
import { decodePlanningCursor, encodePlanningCursor, planningQueryFingerprint, planningRecord } from "./contexts";
import { uuid } from "./kernel";
import type { SqlConnection } from "./types";

export const taskSessionsInput = z.strictObject({ task_id: uuid, status: z.enum(["active", "cancelled", "all"]).default("all"), limit: z.number().int().min(1).max(100).default(30), cursor: planningCursorInput.optional() });

/** Read canonical session membership separately from editable generic Task/Activity links. */
export async function taskSessionPage(tx: SqlConnection, owner: string, input: z.infer<typeof taskSessionsInput>): Promise<PlanningPage<TaskRelatedSession>> {
  await planningRecord(tx, owner, input.task_id, "task");
  const fingerprint = planningQueryFingerprint({ owner, family: "task_sessions", task_id: input.task_id, status: input.status });
  const after = decodePlanningCursor(input.cursor, fingerprint);
  const related = `WITH related AS (
    SELECT id,activity_id,content FROM lp2.work_sessions WHERE owner_id=$1 AND task_id=$2
    UNION ALL
    SELECT id,activity_id,content FROM lp2.learning_sessions WHERE owner_id=$1 AND task_id=$2
  )`;
  const from = `FROM related s JOIN lp2.records r ON r.owner_id=$1 AND r.id=s.id
    JOIN lp2.activities a ON a.owner_id=$1 AND a.id=s.activity_id
    JOIN lp2.records ar ON ar.owner_id=$1 AND ar.id=a.id
    WHERE ($3='all' OR r.status=$3)`;
  const values = [owner, input.task_id, input.status];
  const total = Number((await tx.query<{ count: string }>(`${related} SELECT count(*) AS count ${from}`, values)).rows[0].count);
  const rows = (await tx.query<TaskRelatedSession>(`${related} SELECT
    json_build_object('id',r.id,'type',r.record_type,'revision',r.revision,'status',r.status,'certainty',r.certainty,'source_item_id',r.source_item_id,'content',s.content) AS session,
    json_build_object('id',ar.id,'type',ar.record_type,'revision',ar.revision,'status',ar.status,'certainty',ar.certainty,'source_item_id',ar.source_item_id,'title',a.title) AS activity
    ${from} AND ($4::uuid IS NULL OR s.id>$4::uuid) ORDER BY s.id LIMIT $5`, [...values, after, input.limit + 1])).rows;
  const items = rows.slice(0, input.limit), hasMore = rows.length > input.limit;
  return { items, total_count: total, has_more: hasMore, next_cursor: hasMore ? encodePlanningCursor(fingerprint, items[items.length - 1].session.id) : null };
}
