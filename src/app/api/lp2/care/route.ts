import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { id, query } = planningQuery(request, ["status","from","to","undated","kind","owned_item_id","limit","cursor"], []);
    const { wardrobe } = await getLp2Runtime();
    return success(id ? await wardrobe.getCare(owner, id) : await wardrobe.listCare(owner, query));
  } catch (error) { return failure(error); }
}
