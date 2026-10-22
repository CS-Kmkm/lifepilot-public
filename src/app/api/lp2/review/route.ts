import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { Lp2ReviewSearchService } from "@/lp2/review-search";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { query } = planningQuery(request, ["anchor", "period", "tz"]);
    return success(await new Lp2ReviewSearchService((await getLp2Runtime()).store).review(owner, query));
  } catch (error) { return failure(error); }
}
