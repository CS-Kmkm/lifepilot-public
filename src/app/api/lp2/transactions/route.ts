import { Lp2ReferenceService } from "@/lp2/references";
import { getLp2Runtime } from "@/lp2/runtime";
import { failure, requireOwner, success } from "@/platform/http";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request);
    const { id, query } = planningQuery(request, ["status", "q", "from", "to", "undated", "limit", "cursor", "kind", "purchase_id"]);
    const service = new Lp2ReferenceService((await getLp2Runtime()).store);
    return success(id ? await service.transaction(owner, id) : await service.transactions(owner, query));
  } catch (error) { return failure(error); }
}
