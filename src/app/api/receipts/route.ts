import { assertSameOrigin } from "@/platform/auth/session";
import { bodyJson, failure, requireOwner, success } from "@/platform/http";
import { getStore } from "@/platform/database/store";
import { ReceiptService } from "@/platform/receipts";
import { receiptProviders } from "@/platform/receipt-providers";
export const runtime = "nodejs";
export async function GET(request: Request) { try { await requireOwner(request); return success({ providers: receiptProviders() }); } catch (error) { return failure(error); } }
export async function POST(request: Request) { try { assertSameOrigin(request); const owner = await requireOwner(request); return success(await new ReceiptService(getStore()).upload(owner, await bodyJson(request, 4 * 1024 * 1024 + 4096), new Date())); } catch (error) { return failure(error); } }
