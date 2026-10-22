import { z } from "zod";
import { assertSameOrigin } from "@/platform/auth/session";
import { bodyJson, failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { uuid } from "@/lp2/kernel";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try { const owner = await requireOwner(request), { id, query } = planningQuery(request, ["task_id", "chore_id", "status", "limit", "cursor"]); const { householdConsumption } = await getLp2Runtime(); return success(id ? await householdConsumption.get(owner, id) : await householdConsumption.list(owner, query)); }
  catch (error) { return failure(error); }
}
export async function POST(request: Request) {
  try {
    assertSameOrigin(request); const owner = await requireOwner(request), input = await bodyJson(request), { householdConsumption } = await getLp2Runtime();
    const cancel = z.strictObject({ action: z.literal("cancel"), consumption_id: uuid }).safeParse(input);
    return success(cancel.success ? await householdConsumption.previewCancel(owner, cancel.data.consumption_id) : await householdConsumption.preview(owner, input));
  } catch (error) { return failure(error); }
}
