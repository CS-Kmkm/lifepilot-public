import { z } from "zod";
import { DomainError } from "@/contracts/domain";

/** Strict HTTP scalar decoding; all domain values still pass their service schema. */
export function planningQuery(request: Request, allowed: readonly string[], detailExtras: readonly string[] = []) {
  const params = new URL(request.url).searchParams, keys = [...params.keys()];
  if (new Set(keys).size !== keys.length) throw new DomainError("INVALID_QUERY", "一覧の条件を確認してください。", 422);
  if (params.has("id")) {
    const id = z.uuid().safeParse(params.get("id"));
    if (!id.success || keys.some(key => key !== "id" && !detailExtras.includes(key))) throw new DomainError("INVALID_ID", "記録IDと表示条件を確認してください。", 422);
    return { id: id.data, query: Object.fromEntries(params) };
  }
  if (keys.some(key => !allowed.includes(key))) throw new DomainError("INVALID_QUERY", "一覧の条件を確認してください。", 422);
  const query: Record<string, unknown> = Object.fromEntries(params);
  if (params.has("limit") && /^[0-9]{1,3}$/.test(params.get("limit")!)) query.limit = Number(params.get("limit"));
  if (params.has("undated") && ["true", "false"].includes(params.get("undated")!)) query.undated = params.get("undated") === "true";
  return { id: null, query };
}
