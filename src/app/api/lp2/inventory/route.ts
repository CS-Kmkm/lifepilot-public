import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { id, query } = planningQuery(request, ["tracking", "q", "kind", "domains", "classified", "limit", "cursor"]);
    const { inventory } = await getLp2Runtime();
    if (id) return success(await inventory.getInventory(owner, id));
    return success(await inventory.listInventory(owner, typeof query.domains === "string" ? { ...query, domains: query.domains.split(",") } : query));
  } catch (error) { return failure(error); }
}
