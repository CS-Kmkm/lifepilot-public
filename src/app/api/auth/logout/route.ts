import { assertSameOrigin, SESSION_COOKIE } from "@/platform/auth/session";
import { failure, success } from "@/platform/http";
import { SIWC_COOKIE, SIWC_PENDING_COOKIE } from "@/platform/siwc";
// Logout only deletes cookies, so it never depends on the database.
export async function POST(request:Request){
  try{assertSameOrigin(request);}catch(error){return failure(error);}
  const response=success({authenticated:false});
  response.cookies.set(SESSION_COOKIE,"",{httpOnly:true,sameSite:"strict",path:"/",maxAge:0});
  for(const name of [SIWC_COOKIE,SIWC_PENDING_COOKIE])response.cookies.set(name,"",{httpOnly:true,secure:true,sameSite:"lax",path:"/",maxAge:0});
  return response;}
