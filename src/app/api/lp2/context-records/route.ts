import { DomainError } from "@/contracts/domain";
import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { id, query } = planningQuery(request, ["context_id", "limit", "cursor"]);
    if (id) throw new DomainError("INVALID_QUERY", "文脈IDを指定してください。", 422);
    return success(await (await getLp2Runtime()).contexts.listContextRecords(owner, query));
  } catch (error) { return failure(error); }
}
