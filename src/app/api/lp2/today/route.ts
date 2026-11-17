import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { Lp2TodayService } from "@/lp2/today";
import { planningQuery } from "../planning-query";
/** Home's 「今日やること」 (#213): date and tz only; other, repeated or malformed parameters are 422. */
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { query } = planningQuery(request, ["date", "tz"]);
    return success(await new Lp2TodayService((await getLp2Runtime()).store).today(owner, query));
  } catch (error) { return failure(error); }
}
