import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { id, query } = planningQuery(request, ["status", "state", "domain", "context", "from", "to", "undated", "limit", "cursor"]);
    const { tasks } = await getLp2Runtime();
    return success(id ? await tasks.getTask(owner, id) : await tasks.listTasks(owner, query));
  } catch (error) { return failure(error); }
}
