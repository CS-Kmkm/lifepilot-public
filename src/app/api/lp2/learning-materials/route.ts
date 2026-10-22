import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { id, query } = planningQuery(request, ["status", "q", "unit_kind", "limit", "cursor"]);
    const { learning } = await getLp2Runtime();
    return success(id ? await learning.getMaterial(owner, id) : await learning.listMaterials(owner, query));
  } catch (error) { return failure(error); }
}