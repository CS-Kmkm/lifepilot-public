import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { fail } from "@/lp2/kernel";
import { planningQuery } from "../planning-query";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { id, query } = planningQuery(request, ["kind", "status", "from", "to", "limit", "cursor", "summary"], ["summary"]);
    const { food } = await getLp2Runtime();
    const { summary, ...rest } = query;
    if (id) {
      if (summary === undefined) return success(await food.get(owner, id));
      if (summary === "history") return success(await food.history(owner, id));
      fail("invalid_input", "記録の詳細には履歴だけを指定できます。", 422);
    }
    if (summary === "nutrition") return success(await food.nutritionSummary(owner, rest));
    if (summary === "shopping") return success(await food.shopping(owner, rest));
    if (summary !== undefined) fail("invalid_input", "集計の種類を確認してください。", 422);
    return success(await food.list(owner, query));
  } catch (error) { return failure(error); }
}
