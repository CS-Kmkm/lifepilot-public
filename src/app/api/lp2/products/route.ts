import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { id, query } = planningQuery(request, ["status", "q", "kind", "limit", "cursor", "purpose"]);
    const { products } = await getLp2Runtime();
    return success(id ? await products.getProduct(owner, id) : await products.listProducts(owner, query));
  } catch (error) { return failure(error); }
}
