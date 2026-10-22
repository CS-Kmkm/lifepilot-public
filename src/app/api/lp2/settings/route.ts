import { failure, requireOwner, success } from "@/platform/http";
import { fail } from "@/lp2/kernel";
import { getLp2Runtime } from "@/lp2/runtime";
export async function GET(request: Request) {
  try { const owner = await requireOwner(request); if (new URL(request.url).search) fail("invalid_input", "設定の取得に条件は指定できません。", 422); return success(await (await getLp2Runtime()).settings.get(owner)); }
  catch (error) { return failure(error); }
}
