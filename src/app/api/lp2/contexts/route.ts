import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { id, query } = planningQuery(request, ["status", "domain", "kind", "q", "limit", "cursor"]);
    const { contexts } = await getLp2Runtime();
    return success(id ? await contexts.getContext(owner, id) : await contexts.listContexts(owner, query));
  } catch (error) { return failure(error); }
}
