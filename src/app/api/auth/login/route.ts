import { authConfig, assertSameOrigin, assertLocalOnly, checkPassword, createSession, SESSION_COOKIE, sessionMaxAge } from "@/platform/auth/session";
import { bodyJson, failure, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { DomainError } from "@/contracts/domain";
// One global window for the single owner, kept in lp2.rate_limits so every serverless instance shares it. Only timestamps are stored.
const LIMIT_KEY="login:lifepilot-owner",LIMIT=10,WINDOW_MS=60000;
export async function POST(request:Request){try{
  assertSameOrigin(request);const config=authConfig();assertLocalOnly(request,config);
  if(!await (await getLp2Runtime()).store.consumeAttempt(LIMIT_KEY,Date.now(),LIMIT,WINDOW_MS))throw new DomainError("RATE_LIMITED","少し待ってからログインしてください。",429);
  const body=await bodyJson(request,4096) as {password?:unknown};if(!checkPassword(body.password,config))throw new DomainError("INVALID_CREDENTIALS","パスワードを確認してください。",401);
  const response=success({authenticated:true});response.cookies.set(SESSION_COOKIE,createSession(config),{httpOnly:true,secure:!config.localDevelopment,sameSite:"strict",path:"/",maxAge:sessionMaxAge});return response;
}catch(error){return failure(error);}}
