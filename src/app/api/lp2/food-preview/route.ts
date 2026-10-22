import { assertSameOrigin } from "@/platform/auth/session";
import { bodyJson, failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
export async function POST(request: Request) {
  try { assertSameOrigin(request); const owner = await requireOwner(request); const { food } = await getLp2Runtime(); return success(await food.preview(owner, await bodyJson(request))); }
  catch (error) { return failure(error); }
}
