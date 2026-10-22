import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { id, query } = planningQuery(request, ["status","q","item_kind","possession","season","purpose","location","purchase_line_id","as_of","limit","cursor"], ["as_of"]);
    const { ownedItems } = await getLp2Runtime();
    return success(id ? await ownedItems.getOwnedItem(owner, id, query.as_of === undefined ? {} : { as_of: query.as_of }) : await ownedItems.listOwnedItems(owner, query));
  } catch (error) { return failure(error); }
}
