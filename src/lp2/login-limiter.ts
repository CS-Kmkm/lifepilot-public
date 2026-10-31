import type { SqlConnection } from "./types";

// Entries far ahead of this clock (skew, faked test time) are dropped so they cannot pin the limit.
const recentAttempts = (attempts: number[], now: number, windowMs: number) => attempts.filter(at => at >= now - windowMs && at <= now + windowMs);

/**
 * Sliding-window attempt limit in lp2.rate_limits. The row lock serializes instances; a rejected
 * attempt is not recorded, so retries cannot extend the window. Only timestamps are stored.
 */
export async function consumeAttempt(tx: SqlConnection, key: string, now: number, limit: number, windowMs: number): Promise<boolean> {
  await tx.query("INSERT INTO lp2.rate_limits(limiter_key) VALUES($1) ON CONFLICT (limiter_key) DO NOTHING", [key]);
  const result = await tx.query<{ attempts: number[] }>("SELECT attempts FROM lp2.rate_limits WHERE limiter_key=$1 FOR UPDATE", [key]);
  const recent = recentAttempts(result.rows[0].attempts, now, windowMs);
  if (recent.length >= limit) return false;
  recent.push(now);
  await tx.query("UPDATE lp2.rate_limits SET attempts=$2::jsonb, updated_at=now() WHERE limiter_key=$1", [key, JSON.stringify(recent)]);
  return true;
}

/** Whether the window is full, read without recording or locking anything (no row yet: not full). */
export async function attemptsExhausted(tx: SqlConnection, key: string, now: number, limit: number, windowMs: number): Promise<boolean> {
  const result = await tx.query<{ attempts: number[] }>("SELECT attempts FROM lp2.rate_limits WHERE limiter_key=$1", [key]);
  return result.rows.length > 0 && recentAttempts(result.rows[0].attempts, now, windowMs).length >= limit;
}
