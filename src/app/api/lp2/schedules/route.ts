import { z } from "zod";
import { DomainError } from "@/contracts/domain";
import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";

// Two reads: one plan by id, or the protected slots (#97) a proposed interval overlaps.
const overlapKeys = new Set(["protected_overlaps", "start", "end", "timezone", "exclude"]);

export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request);
    const params = new URL(request.url).searchParams, keys = [...params.keys()];
    if (params.has("protected_overlaps")) {
      // Each key once, no other key, and the flag exactly "1".
      if (new Set(keys).size !== keys.length || keys.some(key => !overlapKeys.has(key)) || params.get("protected_overlaps") !== "1") throw new DomainError("INVALID_INPUT", "重なりを調べる条件を確認してください。", 422);
      const value = (key: string) => params.has(key) ? { [key]: params.get(key) } : {};
      return success(await (await getLp2Runtime()).schedules.protectedOverlaps(owner, { ...value("start"), ...value("end"), ...value("timezone"), ...value("exclude") }));
    }
    const id = z.uuid().safeParse(params.get('id'));
    if (keys.length !== 1 || keys[0] !== 'id' || !id.success) throw new DomainError("INVALID_ID", "予定IDを確認してください。", 422);
    return success(await (await getLp2Runtime()).schedules.getSchedule(owner, id.data));
  } catch (error) { return failure(error); }
}
