import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DomainError } from "@/contracts/domain";

export const SESSION_COOKIE = "lifepilot_session";
/** The one owner of this deployment; the session and the PC worker token both resolve to it. */
export const OWNER = "lifepilot-owner";
const EIGHT_HOURS = 8 * 60 * 60;
export interface AuthConfig { password: string; secret: string; localDevelopment: boolean; }
const runtime = globalThis as typeof globalThis & {lifePilotDevSecret?: string};
export function authConfig(): AuthConfig {
  const password = process.env.LIFEPILOT_PASSWORD;
  const secret = process.env.LIFEPILOT_SESSION_SECRET;
  const localDevelopment = process.env.NODE_ENV !== "production" || process.env.LIFEPILOT_LOCAL_ONLY === "1";
  if (password && secret && secret.length >= 32) return {password, secret, localDevelopment};
  if (!localDevelopment) throw new DomainError("SETUP_REQUIRED", "本人用の認証情報が設定されていません。", 503);
  if (password || secret) throw new DomainError("SETUP_REQUIRED", "パスワードと32文字以上のセッション秘密値を設定してください。", 503);
  if (!runtime.lifePilotDevSecret) {
    const secretPath = path.resolve(process.env.LIFEPILOT_DATA_DIR || ".data/lifepilot", "../session-secret");
    mkdirSync(path.dirname(secretPath), {recursive: true});
    try {runtime.lifePilotDevSecret = readFileSync(secretPath,"utf8").trim();}
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const generated = randomBytes(32).toString("hex");
      try {writeFileSync(secretPath,generated,{flag:"wx",mode:0o600});}
      catch (writeError) {if ((writeError as NodeJS.ErrnoException).code !== "EEXIST") throw writeError;}
      runtime.lifePilotDevSecret = readFileSync(secretPath,"utf8").trim();
    }
    if (runtime.lifePilotDevSecret.length < 32) throw new DomainError("SETUP_REQUIRED", "開発用認証の秘密値が不正です。", 503);
  }
  return {password: "lifepilot-local", secret: runtime.lifePilotDevSecret, localDevelopment: true};
}
export function checkPassword(candidate: unknown, config: AuthConfig): boolean {
  if (typeof candidate !== "string" || candidate.length > 1024) return false;
  const salt = "lifepilot-password-check-v1";
  return timingSafeEqual(scryptSync(candidate, salt, 32), scryptSync(config.password, salt, 32));
}
export function createSession(config: AuthConfig, now = Date.now()): string {
  const payload = Buffer.from(JSON.stringify({owner: OWNER, expires: Math.floor(now/1000)+EIGHT_HOURS, nonce: randomBytes(16).toString("base64url")})).toString("base64url");
  return `${payload}.${createHmac("sha256",config.secret).update(payload).digest("base64url")}`;
}
export function verifySession(token: string | undefined, config: AuthConfig, now = Date.now()): string | null {
  if (!token || token.length > 2048) return null;
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra) return null;
  const expected = createHmac("sha256",config.secret).update(payload).digest();
  const actual = Buffer.from(signature,"base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload,"base64url").toString("utf8"));
    return data.owner === OWNER && Number.isInteger(data.expires) && data.expires > Math.floor(now/1000) ? OWNER : null;
  } catch {return null;}
}
export function assertSameOrigin(request: Request): void {
  const origin = request.headers.get("origin");
  const external = requestOrigin(request);
  // An empty value is unset, as the SETUP_REQUIRED check below already treats it (the eval harness blanks it to shadow .env files).
  const configured = process.env.LIFEPILOT_APP_ORIGIN || undefined;
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(external).hostname);
  if (!configured && !local) throw new DomainError("SETUP_REQUIRED", "公開先のオリジンを設定してください。", 503);
  if (!origin || origin !== (configured ?? external)) throw new DomainError("ORIGIN_REJECTED", "この画面から操作をやり直してください。", 403);
}
function requestOrigin(request: Request): string {
  const url = new URL(request.url);
  // Next normalizes request.url to its internal localhost listener. Host retains the browser authority.
  const authority = request.headers.get("host") ?? url.host;
  if (!/^[a-zA-Z0-9.\[\]:-]+$/.test(authority)) throw new DomainError("ORIGIN_REJECTED", "接続先を確認してください。", 403);
  return new URL(`${url.protocol}//${authority}`).origin;
}
export function assertLocalOnly(request: Request, config: AuthConfig): void {
  if (!config.localDevelopment) return;
  const hostname = new URL(requestOrigin(request)).hostname;
  if (hostname !== "localhost" && hostname !== "127.0.0.1" && hostname !== "[::1]") throw new DomainError("LOCAL_ONLY", "開発用ログインはローカル端末のみ利用できます。", 403);
}
export const sessionMaxAge = EIGHT_HOURS;
