import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { id, query } = planningQuery(request, ["status", "from", "to", "tz", "context", "task", "limit", "cursor"]);
    const { work } = await getLp2Runtime();
    return success(id ? await work.getWork(owner, id) : await work.listWork(owner, query));
  } catch (error) { return failure(error); }
}