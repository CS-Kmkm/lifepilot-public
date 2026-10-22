import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { id, query } = planningQuery(request, ["goal_id", "status", "state", "limit", "cursor"]);
    const { goals } = await getLp2Runtime();
    return success(id ? await goals.getGoalMilestone(owner, id) : await goals.listGoalMilestones(owner, query));
  } catch (error) { return failure(error); }
}