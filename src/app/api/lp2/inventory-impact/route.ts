import { DomainError } from "@/contracts/domain";
import { failure, requireOwner, success } from "@/platform/http";
import { impactProposalFromQuery } from "@/lp2/inventory";
import { getLp2Runtime } from "@/lp2/runtime";
import { planningQuery } from "../planning-query";
// Read-only: the preview recomputes the decision a Command will check; it never stores or journals anything.
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), { id, query } = planningQuery(request, ["action", "product_id", "observation_id", "movement_id", "value_kind", "quantity", "level", "movement_kind", "position", "anchor_id", "proof_id"]);
    if (id) throw new DomainError("INVALID_QUERY", "影響を確認する条件を確認してください。", 422);
    const { inventory } = await getLp2Runtime();
    return success(await inventory.previewImpact(owner, impactProposalFromQuery(query)));
  } catch (error) { return failure(error); }
}
