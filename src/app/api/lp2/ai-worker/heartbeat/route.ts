import { bodyJson, failure, success } from "@/platform/http";
import { requireWorker } from "@/platform/ai-worker-auth";
import { getLp2Runtime } from "@/lp2/runtime";

/** #182: liveness while the worker answers; 409 once the claim is no longer current, so the worker stops. */
export async function POST(request: Request) {
  try {
    const { owner } = await requireWorker(request);
    return success(await (await getLp2Runtime()).aiContext.heartbeat(owner, await bodyJson(request, 4096)));
  } catch (error) { return failure(error); }
}
