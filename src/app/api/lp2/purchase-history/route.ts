import { Lp2ReferenceService } from "@/lp2/references";
import { getLp2Runtime } from "@/lp2/runtime";
import { failure, requireOwner, success } from "@/platform/http";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request);
    const { query } = planningQuery(request, ["status", "q", "from", "to", "undated", "limit", "cursor"]);
    return success(await new Lp2ReferenceService((await getLp2Runtime()).store).purchases(owner, query));
  } catch (error) { return failure(error); }
}
