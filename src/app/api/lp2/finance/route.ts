import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { fail } from "@/lp2/kernel";
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), url = new URL(request.url), query: Record<string, string> = {};
    for (const [key, value] of url.searchParams) {
      if (key in query) fail("invalid_input", "同じ条件は一度だけ指定してください。", 422);
      query[key] = value;
    }
    return success(await (await getLp2Runtime()).finance.query(owner, query));
  } catch (error) { return failure(error); }
}
