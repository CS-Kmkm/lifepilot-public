import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { id, query } = planningQuery(request, ["status","q","owned_item_id","limit","cursor"], []);
    const { wardrobe } = await getLp2Runtime();
    return success(id ? await wardrobe.getOutfit(owner, id) : await wardrobe.listOutfits(owner, query));
  } catch (error) { return failure(error); }
}
