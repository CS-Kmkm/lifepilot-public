import { assertSameOrigin } from "@/platform/auth/session";
import { bodyJson, failure, requireOwner, success } from "@/platform/http";
import { Lp2DayCloseService } from "@/lp2/day-close";
import { getLp2Runtime } from "@/lp2/runtime";
import { planningQuery } from "../planning-query";

/** The day close (#217): the day's estimated rows, review count and unclosed days. date (default today) and tz only. */
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { query } = planningQuery(request, ["date", "tz"]);
    return success(await new Lp2DayCloseService((await getLp2Runtime()).store).view(owner, query));
  } catch (error) { return failure(error); }
}

/** Confirms the chosen rows of one day in one transaction; the same operation_key replays the stored result. */
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const owner = await requireOwner(request);
    return success(await new Lp2DayCloseService((await getLp2Runtime()).store).close(owner, await bodyJson(request)));
  } catch (error) { return failure(error); }
}
