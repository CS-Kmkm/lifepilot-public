import { assertSameOrigin } from "@/platform/auth/session";
import { bodyJson, failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";

/**
 * #182: the owner's PC worker token from the settings screen. GET reads whether one is active; POST issues a new one from the
 * status the screen read ({expected}), shown only in this response; DELETE revokes it. Not Commands: the token never enters the operation journal.
 */
export async function GET(request: Request) {
  try { return success(await (await getLp2Runtime()).aiWorker.status(await requireOwner(request))); }
  catch (error) { return failure(error); }
}
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const owner = await requireOwner(request);
    return success(await (await getLp2Runtime()).aiWorker.issue(owner, await bodyJson(request, 4096)));
  } catch (error) { return failure(error); }
}
export async function DELETE(request: Request) {
  try {
    assertSameOrigin(request);
    return success(await (await getLp2Runtime()).aiWorker.revoke(await requireOwner(request)));
  } catch (error) { return failure(error); }
}
