// #182: the worker's side of the PC API (POST /api/lp2/ai-worker/{claim,answer,fail,heartbeat}). The token goes in
// Authorization: Bearer, and the Vercel bypass secret, when given, in x-vercel-protection-bypass. Neither is logged.

/** The request did not settle: no answer, a 5xx, a 429 or an unreadable body. The same report can be sent again. */
export class NetworkError extends Error { constructor(path, status = null) { super(`${path}: ${status ?? "network"}`); this.status = status; } }
/** The token or the bypass secret was refused: nothing will work until the owner issues a new one. */
export class Unauthorized extends Error { constructor(path, status) { super(`${path}: ${status}`); this.status = status; } }

export function checkOrigin(url) {
  const parsed = new URL(url);
  const local = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(local && parsed.protocol === "http:")) throw new Error("the LifePilot URL must be https (or http on this PC)");
  return parsed.origin;
}

export function lifepilotApi({ url, token, bypass = null, fetch = globalThis.fetch, timeoutMs = 30_000 }) {
  const origin = checkOrigin(url);
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", ...(bypass ? { "x-vercel-protection-bypass": bypass } : {}) };
  async function call(path, body) {
    let response;
    try {
      response = await fetch(`${origin}/api/lp2/ai-worker/${path}`, { method: "POST", headers, body: JSON.stringify(body ?? {}), redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    } catch { throw new NetworkError(path); }
    if (response.status === 401 || response.status === 403) throw new Unauthorized(path, response.status);
    if (response.status >= 500 || response.status === 429) throw new NetworkError(path, response.status);
    const text = await response.text().catch(() => { throw new NetworkError(path, response.status); });
    if (!text) return { status: response.status, body: null };
    // A refusal settles by its status even when its body is not JSON (a proxy's 413 page); only an unreadable success does not.
    try { return { status: response.status, body: JSON.parse(text) }; } catch { if (response.status >= 400) return { status: response.status, body: null }; throw new NetworkError(path, response.status); }
  }
  return {
    /** The next claim, or null when nothing waits. */
    async claim() {
      const { status, body } = await call("claim");
      if (status === 204) return null;
      if (status !== 200 || !body?.claim_token) throw new NetworkError("claim", status);
      // The deadline and the resends are bounded by these instants: a claim without them is not worked on (its lease ends
      // and the server hands it out again or fails it), rather than aborted at once or resent without end.
      const serverNow = Date.parse(body.server_now), lease = Date.parse(body.lease_expires_at), expires = Date.parse(body.expires_at);
      if (![serverNow, lease, expires].every(Number.isFinite) || lease <= serverNow || lease > expires) throw new NetworkError("claim", status);
      return body;
    },
    heartbeat: claimToken => call("heartbeat", { claim_token: claimToken }),
    answer: report => call("answer", report),
    fail: (claimToken, reason) => call("fail", { claim_token: claimToken, reason }),
  };
}
