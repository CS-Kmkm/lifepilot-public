import { z } from "zod";
import { domains, maximumActivityTitleLength, type Domain, type SqlConnection } from "./types";
import { fail } from "./kernel";
import { canonicalTimezone, maximumIntervalMinutes, parseZonedMinute } from "./time";

// Field rules shared by Activity and Schedule. Changing a schema here changes
// the normalized input, and therefore the stored request hash, of both families.
export const domainList = z.array(z.enum(domains)).max(7).transform(v => [...new Set(v)].sort());
// Counted in code points so the rule matches PostgreSQL length() and restore.
export const title = z.string().trim().min(1).refine(v => [...v].length <= maximumActivityTitleLength && !v.includes("\u0000"));
export const intervalInput = z.object({ kind: z.literal("interval"), start: z.string().max(40), end: z.string().max(40), timezone: z.string().max(64) }).strict();
export type IntervalInput = z.infer<typeof intervalInput>;
export interface NormalizedInterval { kind: "interval"; start: number; end: number; timezone: string }
export const maximumRevision = 2147483647;

const invalid = (code: string, message: string) => fail(code, message, 422);
export function normalizeInterval(time: IntervalInput): NormalizedInterval {
  const timezone = canonicalTimezone(time.timezone);
  const start = parseZonedMinute(time.start, timezone), end = parseZonedMinute(time.end, timezone);
  if (end <= start) invalid("invalid_time_range", "終了は開始より後の時刻にしてください。");
  if (end - start > maximumIntervalMinutes) invalid("invalid_time_range", "区間は31日以内で指定してください。");
  return { kind: "interval", start, end, timezone };
}
/** A correction or cancellation cannot raise a revision past the column limit; retrying would never succeed. */
export function assertRevisable(revision: number) {
  if (revision >= maximumRevision) fail("revision_exhausted", "この記録はこれ以上更新できません。");
}
/**
 * domains is the complete confirmed set: named Domains become the person's own confirmed rows
 * (promoting a candidate of the same Domain), other confirmed rows of any basis are removed, and
 * unconfirmed candidates for Domains not named stay candidates.
 */
export async function replaceConfirmedDomains(tx: SqlConnection, owner: string, id: string, values: readonly Domain[]) {
  await tx.query("DELETE FROM lp2.domain_assignments WHERE owner_id=$1 AND record_id=$2 AND confirmed AND NOT (domain=ANY($3::text[]))", [owner, id, values]);
  for (const domain of values) await tx.query("INSERT INTO lp2.domain_assignments(owner_id,record_id,domain,basis,confirmed) VALUES($1,$2,$3,'user',true) ON CONFLICT(owner_id,record_id,domain) DO UPDATE SET basis='user',confirmed=true", [owner, id, domain]);
}
/** Confirmed Domains of a record, the only ones queries and GET responses use. */
export const confirmedDomains = (alias: string) => `ARRAY(SELECT d.domain FROM lp2.domain_assignments d WHERE d.owner_id=${alias}.owner_id AND d.record_id=${alias}.id AND d.confirmed ORDER BY d.domain)`;
