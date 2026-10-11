import { assertSameOrigin } from "@/platform/auth/session";
import { bodyJson, failure, requireOwner, success } from "@/platform/http";
import { getStore } from "@/platform/database/store";
import { ReceiptService } from "@/platform/receipts";
export const runtime = "nodejs";
// Only hosting platforms read this; `next start` on the PC has no limit, and the analyzer enforces its own deadline
// (at most 1800 s). Analysis is disabled on Vercel, where a value above the Hobby plan's 300 s would fail the deployment.
export const maxDuration = 300;
export async function POST(request: Request) { try { assertSameOrigin(request); const owner = await requireOwner(request); return success(await new ReceiptService(getStore()).analyze(owner, await bodyJson(request, 4096), new Date())); } catch (error) { return failure(error); } }
