import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { id, query } = planningQuery(request, ["status", "from", "to", "tz", "context", "task", "material", "goal", "limit", "cursor"]);
    const { learning } = await getLp2Runtime();
    return success(id ? await learning.getLearning(owner, id) : await learning.listLearning(owner, query));
  } catch (error) { return failure(error); }
}