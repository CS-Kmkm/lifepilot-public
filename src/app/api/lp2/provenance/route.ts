import { fail } from "@/lp2/kernel";
import { readRecordProvenance } from "@/lp2/provenance";
import { getLp2Runtime } from "@/lp2/runtime";
import { failure, requireOwner, success } from "@/platform/http";

export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request), query = new URL(request.url).searchParams;
    if ([...query.keys()].length !== 1 || !query.has("id")) fail("invalid_input", "出所を確認する記録を指定してください。", 422);
    return success(await readRecordProvenance((await getLp2Runtime()).store, owner, query.get("id")));
  } catch (error) { return failure(error); }
}
