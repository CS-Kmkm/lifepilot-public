import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { id, query } = planningQuery(request, ["as_of", "status", "q", "location", "scheduling", "limit", "cursor"], ["as_of"]);
    const { household } = await getLp2Runtime();
    return success(id ? await household.getChore(owner, id, query.as_of as string) : await household.listChores(owner, query));
  } catch (error) { return failure(error); }
}
