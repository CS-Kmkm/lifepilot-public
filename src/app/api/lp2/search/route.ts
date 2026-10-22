import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { Lp2ReviewSearchService } from "@/lp2/review-search";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request);
    const { id, query } = planningQuery(request, ["q", "type", "status", "certainty", "domain", "context", "from", "to", "tz", "undated", "limit", "cursor"]);
    if (id) query.type = "invalid";
    for (const key of Object.keys(query)) if (query[key] === "") delete query[key];
    return success(await new Lp2ReviewSearchService((await getLp2Runtime()).store).search(owner, query));
  } catch (error) { return failure(error); }
}
