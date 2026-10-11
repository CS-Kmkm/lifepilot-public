import { failure, requireOwner, success } from "@/platform/http";
import { getStore } from "@/platform/database/store";
import { ReceiptService } from "@/platform/receipts";
export const runtime = "nodejs";
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const owner = await requireOwner(request), { id } = await context.params;
    return success(await new ReceiptService(getStore()).progress(owner, id));
  } catch (error) { return failure(error); }
}
