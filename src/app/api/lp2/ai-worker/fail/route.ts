import { bodyJson, failure, success } from "@/platform/http";
import { requireWorker } from "@/platform/ai-worker-auth";
import { getLp2Runtime } from "@/lp2/runtime";

/** #182: the worker's failure report for one claim token: its kind only, never Codex output. */
export async function POST(request: Request) {
  try {
    const { owner, recheck } = await requireWorker(request);
    return success(await (await getLp2Runtime()).aiContext.failClaim(owner, await bodyJson(request, 4096), recheck));
  } catch (error) { return failure(error); }
}
