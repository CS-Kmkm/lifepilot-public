import { z } from "zod";
import { DomainError } from "@/contracts/domain";
import { assertSameOrigin } from "@/platform/auth/session";
import { bodyJson, failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { restoreLp2 } from "@/lp2/recovery";

const input = z.object({ bundle: z.unknown(), confirmed_source_owner: z.string().min(1).max(200) }).strict();
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const owner = await requireOwner(request);
    const parsed = input.safeParse(await bodyJson(request, 8 * 1024 * 1024));
    if (!parsed.success) throw new DomainError("INVALID_RESTORE", "復元元の所有者と新形式の出力を確認してください。", 422);
    return success(await restoreLp2((await getLp2Runtime()).store, owner, parsed.data.bundle, parsed.data.confirmed_source_owner));
  } catch (error) { return failure(error); }
}
