import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { id, query } = planningQuery(request, ["product_id", "status", "undated", "classified", "limit", "cursor"]);
    const { inventory } = await getLp2Runtime();
    return success(id ? await inventory.getObservation(owner, id) : await inventory.listObservations(owner, query));
  } catch (error) { return failure(error); }
}
