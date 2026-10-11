import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, EncryptJWT, jwtDecrypt } from "jose";
import { DomainError } from "../contracts/domain";

type Env = Record<string, string | undefined>;
export const SIWC_COOKIE = "__Host-lifepilot_chatgpt";
export const SIWC_PENDING_COOKIE = "__Host-lifepilot_chatgpt_pending";
const ISSUER = "https://auth.openai.com";
const RESOURCE = "https://api.openai.com/v1";
const SCOPES = "openid resource.invoke chatgpt.tokens.use.direct";
const jwks = createRemoteJWKSet(new URL(`${ISSUER}/.well-known/jwks.json`), { timeoutDuration: 10_000 });
export const siwcUnavailable = () => new DomainError("assistant_auth", "ChatGPTへの接続を確認してください。利用できない場合は手動画面から続けられます。", 503);
export interface SiwcConfig { client: string; origin: string; model: string; secret: string; clientSecret?: string; }
export interface SiwcSession { access_token: string; subject: string; connection_id: string; binding: string; expires_at: number; config_id: string; }
interface Pending { state: string; nonce: string; verifier: string; binding: string; expires_at: number; config_id: string; }

/** Only a separately approved hosted client may activate this provisional transport. */
export function siwcConfig(env: Env = process.env): SiwcConfig | null {
  if (env.LIFEPILOT_SIWC_ENABLED !== "1" || env.LIFEPILOT_SIWC_HOSTED_APPROVED !== "1" ||
      env.LIFEPILOT_SIWC_COOKIE_APPROVED !== "1" || env.LIFEPILOT_SIWC_USAGE_CONFIRMED !== "1" ||
      (env.VERCEL && env.VERCEL_ENV !== "production")) return null;
  const client = env.LIFEPILOT_SIWC_CLIENT_ID, model = env.LIFEPILOT_SIWC_MODEL, secret = env.LIFEPILOT_SESSION_SECRET;
  try {
    const origin = new URL(env.LIFEPILOT_APP_ORIGIN ?? "");
    if (origin.protocol !== "https:" || origin.origin !== env.LIFEPILOT_APP_ORIGIN ||
        !client?.startsWith("oaiapp_") || client.length > 200 || !model || model.length > 200 || !secret || secret.length < 32) return null;
    return { client, origin: origin.origin, model, secret, clientSecret: env.LIFEPILOT_SIWC_CLIENT_SECRET || undefined };
  } catch { return null; }
}
function configId(c: SiwcConfig) { return createHash("sha256").update(JSON.stringify([c.client, c.origin, c.model])).digest("hex"); }
export function siwcBinding(appSession: string) { return createHash("sha256").update(appSession).digest("hex"); }
function key(c: SiwcConfig) { return createHash("sha256").update(`lifepilot-siwc-cookie-v1\0${c.secret}`).digest(); }
async function seal(value: Pending | SiwcSession, purpose: string, c: SiwcConfig, now: number) {
  const token = await new EncryptJWT({ ...value }).setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setIssuer(c.origin).setAudience(purpose).setIssuedAt(Math.floor(now / 1000))
    .setExpirationTime(Math.floor(value.expires_at / 1000)).encrypt(key(c));
  // A cookie cannot carry arbitrary provider tokens. Fail instead of silently truncating.
  if (token.length > 3800) throw siwcUnavailable();
  return token;
}
async function unseal(token: string | undefined, purpose: string, c: SiwcConfig, now: number) {
  if (!token || token.length > 3800) throw siwcUnavailable();
  const { payload } = await jwtDecrypt(token, key(c), { issuer: c.origin, audience: purpose, currentDate: new Date(now), keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"] });
  if (payload.config_id !== configId(c) || typeof payload.expires_at !== "number" || payload.expires_at <= now) throw siwcUnavailable();
  return payload;
}
export async function startSiwc(c: SiwcConfig, binding: string, now = Date.now()) {
  const pending: Pending = { state: randomBytes(32).toString("base64url"), nonce: randomBytes(32).toString("base64url"),
    verifier: randomBytes(32).toString("base64url"), binding, expires_at: now + 600_000, config_id: configId(c) };
  const url = new URL(`${ISSUER}/api/accounts/authorize`);
  url.search = new URLSearchParams({ client_id: c.client, redirect_uri: `${c.origin}/api/assistant/chatgpt/callback`,
    response_type: "code", scope: SCOPES, resource: RESOURCE, state: pending.state, nonce: pending.nonce,
    code_challenge_method: "S256", code_challenge: createHash("sha256").update(pending.verifier).digest("base64url") }).toString();
  return { url: url.toString(), cookie: await seal(pending, "pending", c, now) };
}
export async function readSiwcSession(token: string | undefined, binding: string, c: SiwcConfig, now = Date.now()): Promise<SiwcSession | null> {
  try {
    const p = await unseal(token, "session", c, now);
    if (p.binding !== binding || typeof p.access_token !== "string" || typeof p.subject !== "string" || typeof p.connection_id !== "string") return null;
    return p as unknown as SiwcSession;
  } catch { return null; }
}

export async function boundedJson(response: Response, limit = 32 * 1024) {
  if (!response.ok) { await response.body?.cancel(); throw siwcUnavailable(); }
  const reader = response.body?.getReader(); if (!reader) throw siwcUnavailable();
  const chunks: Uint8Array[] = []; let size = 0;
  try { for (;;) { const p = await reader.read(); if (p.done) break; size += p.value.byteLength; if (size > limit) throw siwcUnavailable(); chunks.push(p.value); } }
  finally { await reader.cancel().catch(() => {}); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}
type Verify = (token: string, audience: string, now: number) => Promise<Record<string, unknown>>;
const verify: Verify = async (token, audience, now) => (await jwtVerify(token, jwks, {
  issuer: ISSUER, audience, currentDate: new Date(now), algorithms: ["RS256"], requiredClaims: ["exp", "iat", "sub"],
})).payload;
export async function finishSiwc(url: URL, pendingCookie: string | undefined, binding: string, c: SiwcConfig,
  fetcher: typeof fetch = fetch, verifier: Verify = verify, now = Date.now()) {
  const pending = await validateSiwcCallback(url,pendingCookie,binding,c,now);
  if (url.searchParams.has("error") || url.searchParams.getAll("code").length !== 1 || !url.searchParams.get("code") ||
      (url.searchParams.has("client_id") && url.searchParams.get("client_id") !== c.client)) throw siwcUnavailable();
  const params = new URLSearchParams({ grant_type: "authorization_code", client_id: c.client, code: url.searchParams.get("code")!,
    code_verifier: String(pending.verifier), redirect_uri: `${c.origin}/api/assistant/chatgpt/callback`, resource: RESOURCE });
  if (c.clientSecret) params.set("client_secret", c.clientSecret);
  const data = await boundedJson(await fetcher(`${ISSUER}/api/accounts/oauth/token`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000), headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: params.toString(),
  }));
  if (data.token_type !== "Bearer" || typeof data.access_token !== "string" || typeof data.id_token !== "string" ||
      typeof data.scope !== "string" || !["resource.invoke", "chatgpt.tokens.use.direct"].every(s => data.scope!.toString().split(" ").includes(s)) ||
      typeof data.expires_in !== "number" || !Number.isFinite(data.expires_in) || data.expires_in <= 30) throw siwcUnavailable();
  const identity = await verifier(data.id_token, c.client, now), access = await verifier(data.access_token, RESOURCE, now);
  if (identity.nonce !== pending.nonce || typeof identity.sub !== "string" || access.sub !== identity.sub || access.client_id !== c.client ||
      typeof access.scope !== "string" || !["resource.invoke", "chatgpt.tokens.use.direct"].every(s => access.scope!.toString().split(" ").includes(s)) ||
      typeof access.exp !== "number" || access.exp * 1000 <= now + 30_000) throw siwcUnavailable();
  const session: SiwcSession = { access_token: data.access_token, subject: identity.sub, binding,
    connection_id: randomUUID(), config_id: configId(c), expires_at: Math.min(now + 3600_000, now + data.expires_in * 1000, access.exp * 1000) };
  // Deliberately discard any refresh token. No server-side renewable credential session.
  return { session, cookie: await seal(session, "session", c, now) };
}
export async function validateSiwcCallback(url:URL,pendingCookie:string|undefined,binding:string,c:SiwcConfig,now=Date.now()) {
  const pending=await unseal(pendingCookie,"pending",c,now);
  if(pending.binding!==binding||url.searchParams.getAll("state").length!==1||url.searchParams.get("state")!==pending.state)throw siwcUnavailable();
  return pending;
}
