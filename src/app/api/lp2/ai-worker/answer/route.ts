import { bodyJson, failure, success } from "@/platform/http";
import { requireWorker } from "@/platform/ai-worker-auth";
import { getLp2Runtime } from "@/lp2/runtime";

/** The design's limit for one answer body; each line and the proposals are bounded again by the service's input schema. */
const maximumAnswerBytes = 256 * 1024;
/** #182: the worker's answer for one claim token (gate 3). A repeated report returns the outcome stored for the token. */
export async function POST(request: Request) {
  try {
    const { owner, recheck } = await requireWorker(request);
    return success(await (await getLp2Runtime()).aiContext.answer(owner, await bodyJson(request, maximumAnswerBytes), recheck));
  } catch (error) { return failure(error); }
}
