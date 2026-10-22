import { DomainError } from "@/contracts/domain";
import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";

const allowed = new Set(['from', 'to', 'tz', 'domains']);
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request);
    const params = new URL(request.url).searchParams;
    const keys = [...params.keys()];
    if (keys.some(key => !allowed.has(key)) || new Set(keys).size !== keys.length) throw new DomainError("INVALID_QUERY", "集計の条件を確認してください。", 422);
    const domains = params.get('domains');
    const query = { from: params.get('from'), to: params.get('to'), tz: params.get('tz'), ...(domains === null ? {} : { domains: domains.split(',') }) };
    return success(await (await getLp2Runtime()).activities.timeSummary(owner, query));
  } catch (error) { return failure(error); }
}
