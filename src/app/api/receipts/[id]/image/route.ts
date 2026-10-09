import { failure, requireOwner } from "@/platform/http";
import { getStore } from "@/platform/database/store";
import { ReceiptService } from "@/platform/receipts";
export const runtime = "nodejs";
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try { const owner = await requireOwner(request); const { id } = await context.params; const original = await new ReceiptService(getStore()).original(owner, id);
    return new Response(new Uint8Array(original.bytes), { headers: { "Content-Type": original.mime, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox" } });
  } catch (error) { return failure(error); }
}
