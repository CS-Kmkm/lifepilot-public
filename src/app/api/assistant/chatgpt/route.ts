import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { assertSameOrigin, SESSION_COOKIE } from "@/platform/auth/session";
import { failure, requireOwner, success } from "@/platform/http";
import { getStore } from "@/platform/database/store";
import { invalidateSiwcConsent } from "@/platform/siwc-http";
import { SIWC_COOKIE, SIWC_PENDING_COOKIE, siwcBinding, siwcConfig, siwcUnavailable, startSiwc } from "@/platform/siwc";

export async function POST(request: Request) {
  try {
    assertSameOrigin(request); const owner=await requireOwner(request),config=siwcConfig(); if(!config)throw siwcUnavailable();
    const jar=await cookies(),token=jar.get(SESSION_COOKIE)?.value; if(!token)throw siwcUnavailable();
    const flow=await startSiwc(config,siwcBinding(token));
    await invalidateSiwcConsent(getStore(),owner);
    const response=success({authorization_url:flow.url});
    response.cookies.set(SIWC_PENDING_COOKIE,flow.cookie,{httpOnly:true,secure:true,sameSite:"lax",path:"/",maxAge:600});
    response.cookies.set(SIWC_COOKIE,"",{httpOnly:true,secure:true,sameSite:"lax",path:"/",maxAge:0});
    return response;
  }catch(error){return failure(error);}
}
export async function DELETE(request: Request) {
  try {
    assertSameOrigin(request);const owner=await requireOwner(request);
    await invalidateSiwcConsent(getStore(),owner);
    const response:NextResponse=success({message:"この端末のChatGPT接続を解除しました。ChatGPT設定でもアプリへの許可を解除できます。"});
    for(const name of [SIWC_COOKIE,SIWC_PENDING_COOKIE])response.cookies.set(name,"",{httpOnly:true,secure:true,sameSite:"lax",path:"/",maxAge:0});
    return response;
  }catch(error){return failure(error);}
}
