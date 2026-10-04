import { authConfig, assertSameOrigin, assertLocalOnly, checkPassword, createSession, SESSION_COOKIE, sessionMaxAge } from "@/platform/auth/session";
import { bodyJson, failure, success } from "@/platform/http";
import { DomainError } from "@/contracts/domain";
const attempts: number[]=[];
export async function POST(request:Request){try{
  assertSameOrigin(request);const config=authConfig();assertLocalOnly(request,config);
  const now=Date.now();while(attempts.length&&attempts[0]<now-60000)attempts.shift();if(attempts.length>=10)throw new DomainError("RATE_LIMITED","少し待ってからログインしてください。",429);attempts.push(now);
  const body=await bodyJson(request,4096) as {password?:unknown};if(!checkPassword(body.password,config))throw new DomainError("INVALID_CREDENTIALS","パスワードを確認してください。",401);
  const response=success({authenticated:true});response.cookies.set(SESSION_COOKIE,createSession(config),{httpOnly:true,secure:!config.localDevelopment,sameSite:"strict",path:"/",maxAge:sessionMaxAge});return response;
}catch(error){return failure(error);}}
