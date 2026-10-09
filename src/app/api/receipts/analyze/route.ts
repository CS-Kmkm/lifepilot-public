import { assertSameOrigin } from "@/platform/auth/session";
import { bodyJson, failure, requireOwner, success } from "@/platform/http";
import { getStore } from "@/platform/database/store";
import { ReceiptService } from "@/platform/receipts";
export const runtime = "nodejs";
// Local inference on a laptop CPU can take minutes; the analyzer enforces its own configurable deadline (at most 540 s).
export const maxDuration = 600;
export async function POST(request: Request) { try { assertSameOrigin(request); const owner = await requireOwner(request); return success(await new ReceiptService(getStore()).analyze(owner, await bodyJson(request, 4096), new Date())); } catch (error) { return failure(error); } }
