import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { id, query } = planningQuery(request, ["status", "state", "domain", "limit", "cursor"]);
    const { procedures } = await getLp2Runtime();
    return success(id ? await procedures.getProcedure(owner, id) : await procedures.listProcedures(owner, query));
  } catch (error) { return failure(error); }
}