import { z } from "zod";
import { DomainError } from "@/contracts/domain";
import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";

export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request);
    const id = z.string().uuid().safeParse(new URL(request.url).searchParams.get('id'));
    if (!id.success) throw new DomainError("INVALID_ID", "購入IDを確認してください。", 422);
    const { service } = await getLp2Runtime();
    return success(await service.getPurchase(owner, id.data));
  } catch (error) { return failure(error); }
}
