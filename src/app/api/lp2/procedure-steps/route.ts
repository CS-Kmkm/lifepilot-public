import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { id, query } = planningQuery(request, ["procedure_id", "status", "state", "limit", "cursor"]);
    const { procedures } = await getLp2Runtime();
    return success(id ? await procedures.getProcedureStep(owner, id) : await procedures.listProcedureSteps(owner, query));
  } catch (error) { return failure(error); }
}