import { z } from "zod";
import { DomainError } from "@/contracts/domain";
import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";

export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request);
    const params = new URL(request.url).searchParams, keys = [...params.keys()];
    const id = z.uuid().safeParse(params.get('id'));
    if (keys.length !== 1 || keys[0] !== 'id' || !id.success) throw new DomainError("INVALID_ID", "活動IDを確認してください。", 422);
    return success(await (await getLp2Runtime()).activities.getActivity(owner, id.data));
  } catch (error) { return failure(error); }
}
