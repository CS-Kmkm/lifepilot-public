import { DomainError } from "@/contracts/domain";
import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";

const allowed = new Set(['from', 'to', 'tz', 'domains', 'status', 'limit', 'cursor', 'surface', 'types', 'occupancy']);
export async function GET(request: Request) {
  try {
    const owner = await requireOwner(request);
    const params = new URL(request.url).searchParams;
    const keys = [...params.keys()];
    if (keys.some(key => !allowed.has(key)) || new Set(keys).size !== keys.length) throw new DomainError("INVALID_QUERY", "一覧の条件を確認してください。", 422);
    const optional = (key: string) => { const value = params.get(key); return value === null ? {} : { [key]: value }; };
    const domains = params.get('domains'), types = params.get('types'), limit = params.get('limit');
    const query = {
      from: params.get('from'), to: params.get('to'), tz: params.get('tz'), ...optional('status'), ...optional('cursor'), ...optional('occupancy'),
      ...(domains === null ? {} : { domains: domains.split(',') }),
      ...(types === null ? {} : { types: types.split(',') }),
      // Only plain decimal digits become a number; anything else stays a string and fails validation.
      ...(limit === null ? {} : { limit: /^[0-9]{1,3}$/.test(limit) ? Number(limit) : limit }),
    };
    const surface = params.get("surface");
    if (surface !== null && surface !== "home") throw new DomainError("INVALID_QUERY", "表示先を確認してください。", 422);
    return success(await (await getLp2Runtime()).timeline.timeline(owner, query, surface ?? undefined));
  } catch (error) { return failure(error); }
}
