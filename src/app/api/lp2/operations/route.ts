import { z } from "zod";
import { DomainError } from "@/contracts/domain";
import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";

export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request);
    const key = z.string().min(1).max(200).safeParse(new URL(request.url).searchParams.get('key'));
    if (!key.success) throw new DomainError("INVALID_KEY", "操作IDを確認してください。", 422);
    return success(await (await getLp2Runtime()).service.operationResult(owner, key.data));
  } catch (error) { return failure(error); }
}
