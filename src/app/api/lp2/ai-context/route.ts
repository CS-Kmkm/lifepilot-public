import { z } from "zod";
import { DomainError } from "@/contracts/domain";
import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";

/**
 * #103 reads: ?kind=permissions lists the AI permissions, and ?kind=consultations (#182) the external consultations still
 * waiting or with an answer not shown yet; ?permission=, ?context= and ?material= read one permission, one
 * manifest, or the material of a Context read again from the canonical Queries; ?answer= (#182) reads a stored answer, which
 * the screen acknowledges with ai.context.answer.ack once shown. Read only. Commands go through /api/lp2/commands.
 */
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), params = new URL(request.url).searchParams, keys = [...params.keys()];
    if (keys.length !== 1) throw new DomainError("INVALID_QUERY", "読み取る対象を一つ指定してください。", 422);
    const service = (await getLp2Runtime()).aiContext, [name] = keys, value = params.get(name)!;
    if (name === "kind" && value === "permissions") return success(await service.listPermissions(owner));
    if (name === "kind" && value === "consultations") return success(await service.listConsultations(owner));
    const id = z.uuid().safeParse(value);
    if (!id.success) throw new DomainError("INVALID_ID", "IDを確認してください。", 422);
    if (name === "permission") return success(await service.getPermission(owner, id.data));
    if (name === "context") return success(await service.getContext(owner, id.data));
    if (name === "material") return success(await service.material(owner, id.data));
    if (name === "answer") return success(await service.getAnswer(owner, id.data));
    throw new DomainError("INVALID_QUERY", "読み取る対象を確認してください。", 422);
  } catch (error) { return failure(error); }
}
