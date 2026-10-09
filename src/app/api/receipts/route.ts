import { assertSameOrigin } from "@/platform/auth/session";
import { bodyBytes, failure, requireOwner, success } from "@/platform/http";
import { getStore } from "@/platform/database/store";
import { ReceiptService } from "@/platform/receipts";
import { receiptProviders } from "@/platform/receipt-providers";
import { MAX_RECEIPT_BYTES } from "@/contracts/receipts";
export const runtime = "nodejs";
export async function GET(request: Request) { try { await requireOwner(request); return success({ providers: receiptProviders() }); } catch (error) { return failure(error); } }
/** The image is the raw request body (no base64/JSON inflation); the operation fields travel in the query string. */
export async function POST(request: Request) {
  try {
    assertSameOrigin(request); const owner = await requireOwner(request);
    const query = new URL(request.url).searchParams, bytes = await bodyBytes(request, MAX_RECEIPT_BYTES);
    return success(await new ReceiptService(getStore()).upload(owner, { operation_key: query.get("operation_key"), expected_revision: Number(query.get("expected_revision")), name: query.get("name"), mime: request.headers.get("content-type")?.split(";")[0].trim(), bytes }, new Date()));
  } catch (error) { return failure(error); }
}
