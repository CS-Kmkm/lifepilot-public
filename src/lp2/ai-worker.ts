import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { fail, parse } from "./kernel";
import type { Lp2Store, SqlConnection } from "./types";

/**
 * #182 step 2: the credential of the owner's PC worker (ai-async-consultation-design-20261029.md, PC用のAPI). One token per
 * owner, shown once at issue; only its SHA-256 hash is stored. A new issue replaces the previous token, and a revoke stops it.
 * Not a Command: the token must never reach lp2.operations, and the hash is outside the export.
 */
export interface AiWorkerTokenStatus { active: boolean; issued_at: string | null; revoked_at: string | null }
export interface AiWorkerTokenIssue extends AiWorkerTokenStatus { token: string }
const prefix = "lpw_";
/** The longest presented token compared: anything longer is not a worker token. */
export const maximumWorkerTokenLength = 200;
const instant = z.iso.datetime({ offset: true }).nullable();
/** The status the screen showed: the issue applies only while the stored one is still the same. */
const issueInput = z.strictObject({ expected: z.strictObject({ issued_at: instant, revoked_at: instant }) });
const iso = (value: string | null) => value === null ? null : new Date(value).toISOString();
const digest = (token: string) => createHash("sha256").update(token, "utf8").digest();
type Row = { token_hash: string; issued_at: Date; revoked_at: Date | null };
const view = (row: Row | undefined): AiWorkerTokenStatus => row
  ? { active: row.revoked_at === null, issued_at: new Date(row.issued_at).toISOString(), revoked_at: row.revoked_at === null ? null : new Date(row.revoked_at).toISOString() }
  : { active: false, issued_at: null, revoked_at: null };

export class Lp2AiWorkerCredentials {
  private readonly now: () => Date;
  constructor(private readonly store: Lp2Store, options: { now?: () => Date } = {}) { this.now = options.now ?? (() => new Date()); }
  status(owner: string): Promise<AiWorkerTokenStatus> {
    return this.store.read(owner, async tx => view((await tx.query<Row>("SELECT token_hash,issued_at,revoked_at FROM lp2.ai_worker_credentials WHERE owner_id=$1", [owner])).rows[0]));
  }
  /**
   * A new random token replaces any previous one, which stops working at once. Only from the status the screen read: a
   * delayed issue whose answer was lost must not replace a later issue or undo a revoke, so a changed status is refused.
   */
  async issue(owner: string, raw: unknown): Promise<AiWorkerTokenIssue> {
    const { expected } = parse(issueInput, raw);
    const token = `${prefix}${randomBytes(32).toString("base64url")}`, now = this.now().toISOString();
    return this.store.transact(owner, async tx => {
      const current = view((await tx.query<Row>("SELECT token_hash,issued_at,revoked_at FROM lp2.ai_worker_credentials WHERE owner_id=$1", [owner])).rows[0]);
      if (current.issued_at !== iso(expected.issued_at) || current.revoked_at !== iso(expected.revoked_at)) fail("ai_worker_token_changed", "トークンの状態が変わっています。読み直してから発行してください。");
      const row = (await tx.query<Row>(`INSERT INTO lp2.ai_worker_credentials(owner_id,token_hash,issued_at,revoked_at) VALUES($1,$2,$3,NULL)
        ON CONFLICT(owner_id) DO UPDATE SET token_hash=EXCLUDED.token_hash,issued_at=GREATEST(EXCLUDED.issued_at,lp2.ai_worker_credentials.issued_at+interval '1 millisecond'),revoked_at=NULL
        RETURNING token_hash,issued_at,revoked_at`, [owner, digest(token).toString("hex"), now])).rows[0];
      return { ...view(row), token };
    });
  }
  /** Stops the current token, whatever was read before: a late revoke can only stop a token. Revoking none changes nothing. */
  async revoke(owner: string): Promise<AiWorkerTokenStatus> {
    const now = this.now().toISOString();
    return this.store.transact(owner, async tx => {
      await tx.query("UPDATE lp2.ai_worker_credentials SET revoked_at=GREATEST($2::timestamptz,issued_at) WHERE owner_id=$1 AND revoked_at IS NULL", [owner, now]);
      return view((await tx.query<Row>("SELECT token_hash,issued_at,revoked_at FROM lp2.ai_worker_credentials WHERE owner_id=$1", [owner])).rows[0]);
    });
  }
  /** Whether the presented token is the owner's active one. Read only; the hashes are compared in constant time. */
  verify(owner: string, presented: string): Promise<boolean> {
    return this.store.read(owner, tx => this.activeIn(tx, owner, presented));
  }
  /**
   * The same check inside a worker transaction. Issue and revoke write-lock the owner scope like every worker write, so
   * a request that passed verify before a revoke or a new issue committed is refused here instead of claiming or reporting.
   */
  async activeIn(tx: SqlConnection, owner: string, presented: string): Promise<boolean> {
    if (!presented.startsWith(prefix) || presented.length > maximumWorkerTokenLength) return false;
    const row = (await tx.query<Row>("SELECT token_hash,issued_at,revoked_at FROM lp2.ai_worker_credentials WHERE owner_id=$1", [owner])).rows[0];
    if (!row || row.revoked_at !== null) return false;
    return timingSafeEqual(digest(presented), Buffer.from(row.token_hash, "hex"));
  }
}
