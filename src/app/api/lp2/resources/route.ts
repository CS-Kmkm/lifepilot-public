import { DomainError } from "@/contracts/domain";
import { Lp2ResourceService } from "@/lp2/resources";
import { getLp2Runtime } from "@/lp2/runtime";
import { failure, requireOwner, success } from "@/platform/http";

const allowed = new Set(["from", "to", "tz", "domains", "limit"]);
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request);
    const params = new URL(request.url).searchParams, keys = [...params.keys()];
    if (keys.some(key => !allowed.has(key)) || new Set(keys).size !== keys.length) throw new DomainError("INVALID_QUERY", "集計の条件を確認してください。", 422);
    const domains = params.get("domains"), limit = params.get("limit");
    const query = { from: params.get("from"), to: params.get("to"), tz: params.get("tz"),
      ...(domains === null ? {} : { domains: domains.split(",") }),
      ...(limit === null ? {} : { limit: /^[0-9]{1,3}$/.test(limit) ? Number(limit) : limit }),
    };
    return success(await new Lp2ResourceService((await getLp2Runtime()).store).overview(owner, query));
  } catch (error) { return failure(error); }
}
