import { DomainError } from "@/contracts/domain";
import { maximumWorkerTokenLength } from "@/lp2/ai-worker";
import { getLp2Runtime } from "@/lp2/runtime";
import type { SqlConnection } from "@/lp2/types";
import { assertLocalOnly, authConfig, OWNER } from "./auth/session";

// Failed worker credentials share one window in lp2.rate_limits, apart from the login's; correct requests are not counted.
// While the window is full no token is checked, so the limit slows guessing instead of only changing the status.
const LIMIT_KEY = "ai-worker-auth", LIMIT = 10, WINDOW_MS = 60_000;
// The scheme name is case-insensitive (RFC 9110, 11.1); the token is compared exactly.
const bearer = new RegExp(`^Bearer ([A-Za-z0-9_-]{1,${maximumWorkerTokenLength}})$`, "i");

/** Checks the token again inside a worker transaction; throws the same 401 when it was revoked or replaced meanwhile. */
export type WorkerRecheck = (tx: SqlConnection) => Promise<void>;
const unauthenticated = () => new DomainError("WORKER_UNAUTHENTICATED", "PC用のトークンを確認してください。", 401);

/**
 * #182: the PC worker's routes take the worker token only (Authorization: Bearer), never the owner's cookie, so they need no
 * origin check: a browser never sends this header by itself. The token opens these routes only; every other route keeps
 * requireOwner. Returns the owner the token belongs to, and the check to repeat inside the route's transaction.
 */
export async function requireWorker(request: Request): Promise<{ owner: string; recheck: WorkerRecheck }> {
  assertLocalOnly(request, authConfig());
  const runtime = await getLp2Runtime();
  const limited = () => new DomainError("RATE_LIMITED", "PC用のトークンの確認に続けて失敗しました。少し待ってから再試行してください。", 429);
  if (await runtime.store.attemptsExhausted(LIMIT_KEY, Date.now(), LIMIT, WINDOW_MS)) throw limited();
  const token = bearer.exec(request.headers.get("authorization") ?? "")?.[1];
  if (token && await runtime.aiWorker.verify(OWNER, token)) return { owner: OWNER, recheck: async tx => { if (!await runtime.aiWorker.activeIn(tx, OWNER, token)) throw unauthenticated(); } };
  if (!await runtime.store.consumeAttempt(LIMIT_KEY, Date.now(), LIMIT, WINDOW_MS)) throw limited();
  throw unauthenticated();
}
