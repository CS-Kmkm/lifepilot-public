import { z } from "zod";
import { DomainError } from "@/contracts/domain";
import { assertSameOrigin } from "@/platform/auth/session";
import { bodyJson, failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { commandKinds, dispatchCommand } from "@/lp2/commands";

const envelope = z.object({ kind: z.enum(commandKinds), payload: z.unknown() }).strict();
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const owner = await requireOwner(request);
    const parsed = envelope.safeParse(await bodyJson(request));
    if (!parsed.success) throw new DomainError("INVALID_COMMAND", "操作の種類と入力を確認してください。", 422);
    return success(await dispatchCommand(await getLp2Runtime(), owner, parsed.data.kind, parsed.data.payload));
  } catch (error) { return failure(error); }
}
