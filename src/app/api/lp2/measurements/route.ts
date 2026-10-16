import { z } from "zod";
import { DomainError } from "@/contracts/domain";
import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";

const allowed = new Set(["from", "to", "tz", "status", "metric", "limit", "cursor"]);
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request);
    const params = new URL(request.url).searchParams, keys = [...params.keys()];
    if (new Set(keys).size !== keys.length) throw new DomainError("INVALID_QUERY", "一覧の条件を確認してください。", 422);
    if (params.has("id")) {
      const id = z.uuid().safeParse(params.get("id"));
      if (keys.length !== 1 || !id.success) throw new DomainError("INVALID_ID", "計測の記録IDを確認してください。", 422);
      return success(await (await getLp2Runtime()).health.getMeasurement(owner, id.data));
    }
    if (keys.some(key => !allowed.has(key))) throw new DomainError("INVALID_QUERY", "一覧の条件を確認してください。", 422);
    const query = Object.fromEntries(params);
    const limit = params.get("limit");
    return success(await (await getLp2Runtime()).health.listMeasurements(owner, { ...query, ...(limit === null ? {} : { limit: /^[0-9]{1,3}$/.test(limit) ? Number(limit) : limit }) }));
  } catch (error) { return failure(error); }
}
