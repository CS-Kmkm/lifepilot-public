import { z } from "zod";
import { DomainError } from "@/contracts/domain";
import { assertSameOrigin } from "@/platform/auth/session";
import { bodyJson, failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";

const envelope = z.object({ kind: z.enum(['purchase.create', 'purchase.correct', 'purchase.cancel', 'transaction.refund']), payload: z.unknown() }).strict();
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const owner = await requireOwner(request);
    const parsed = envelope.safeParse(await bodyJson(request));
    if (!parsed.success) throw new DomainError("INVALID_COMMAND", "操作の種類と入力を確認してください。", 422);
    const { service } = await getLp2Runtime();
    const { kind, payload } = parsed.data;
    const result = kind === 'purchase.create' ? await service.createPurchase(owner, payload)
      : kind === 'purchase.correct' ? await service.correctPurchase(owner, payload)
      : kind === 'purchase.cancel' ? await service.cancelPurchase(owner, payload)
      : await service.refund(owner, payload);
    return success(result);
  } catch (error) { return failure(error); }
}
