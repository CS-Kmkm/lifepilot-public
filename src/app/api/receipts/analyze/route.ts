import { assertSameOrigin } from "@/platform/auth/session";
import { bodyJson, failure, requireOwner, success } from "@/platform/http";
import { getStore } from "@/platform/database/store";
import { ReceiptService } from "@/platform/receipts";
export const runtime = "nodejs";
export const maxDuration = 180;
export async function POST(request: Request) { try { assertSameOrigin(request); const owner = await requireOwner(request); return success(await new ReceiptService(getStore()).analyze(owner, await bodyJson(request, 4096), new Date())); } catch (error) { return failure(error); } }
