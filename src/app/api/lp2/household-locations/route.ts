import { DomainError } from "@/contracts/domain";
import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { id, query } = planningQuery(request, ["q", "limit", "cursor"]);
    if (id) throw new DomainError("INVALID_QUERY", "一覧の条件を確認してください。", 422);
    const { household } = await getLp2Runtime();
    return success(await household.listLocations(owner, query));
  } catch (error) { return failure(error); }
}
