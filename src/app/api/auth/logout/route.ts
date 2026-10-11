import { assertSameOrigin, SESSION_COOKIE } from "@/platform/auth/session";
import { failure, success, requireOwner } from "@/platform/http";
import { DomainError } from "@/contracts/domain";
import { invalidateSiwcConsent } from "@/platform/siwc-http";
import { getStore } from "@/platform/database/store";
import { SIWC_COOKIE, SIWC_PENDING_COOKIE } from "@/platform/siwc";
export async function POST(request:Request){
  try{assertSameOrigin(request);}catch(error){return failure(error);}
  let response=success({authenticated:false});
  try {const owner=await requireOwner(request);await invalidateSiwcConsent(getStore(),owner);}catch(error){if(!(error instanceof DomainError&&error.status===401))response=failure(error);}
  response.cookies.set(SESSION_COOKIE,"",{httpOnly:true,sameSite:"strict",path:"/",maxAge:0});
  for(const name of [SIWC_COOKIE,SIWC_PENDING_COOKIE])response.cookies.set(name,"",{httpOnly:true,secure:true,sameSite:"lax",path:"/",maxAge:0});
  return response;}
