import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { planningQuery } from "../planning-query";
import { DomainError } from "@/contracts/domain";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { id, query } = planningQuery(request, ["task_id", "status", "limit", "cursor"]);
    if (id) throw new DomainError("INVALID_QUERY", "タスクの関連記録の条件を確認してください。", 422);
    const { tasks } = await getLp2Runtime();
    return success(await tasks.listTaskSessions(owner, query));
  } catch (error) { return failure(error); }
}