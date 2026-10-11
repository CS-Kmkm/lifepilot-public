import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { SESSION_COOKIE, assertSameOrigin } from "@/platform/auth/session";
import { bodyJson, requireOwner, success } from "@/platform/http";
import { finishSiwc, validateSiwcCallback, siwcBinding, siwcConfig, siwcUnavailable, SIWC_COOKIE, SIWC_PENDING_COOKIE } from "@/platform/siwc";
import { invalidateSiwcConsent } from "@/platform/siwc-http";
import { getStore } from "@/platform/database/store";

export async function GET(request: Request) {
  void request;
  if(!siwcConfig())return new NextResponse("ChatGPT接続は現在無効です。",{status:503,headers:{"Cache-Control":"no-store","Referrer-Policy":"no-referrer"}});
  // Main owner cookie remains SameSite=Strict. A same-origin fetch after this landing
  // navigation, rather than the cross-site GET, performs authenticated code exchange.
  const script=`const callback=window.location.href;history.replaceState(null,'',window.location.pathname);fetch(window.location.pathname,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({callback})}).then(r=>r.json()).then(d=>window.location.replace('/?chatgpt='+(d.connected?'connected':'failed'))).catch(()=>window.location.replace('/?chatgpt=failed'));`;
  const hash=createHash("sha256").update(script).digest("base64");
  return new NextResponse(`<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ChatGPTに接続</title><p>接続を確認しています…</p><script>${script}</script><noscript>JavaScriptを有効にして接続し直してください。</noscript></html>`,{headers:{
    "Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff",
    "Content-Security-Policy":`default-src 'none'; script-src 'sha256-${hash}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
  }});
}
export async function POST(request: Request) {
  const config=siwcConfig();
  if(!config)return new NextResponse("ChatGPT接続は現在無効です。",{status:503,headers:{"Cache-Control":"no-store","Referrer-Policy":"no-referrer"}});
  const response=success({connected:false});
  response.headers.set("Cache-Control","no-store");response.headers.set("Referrer-Policy","no-referrer");
  try {
    assertSameOrigin(request);
    const owner=await requireOwner(request),jar=await cookies(),appSession=jar.get(SESSION_COOKIE)?.value;if(!appSession)throw siwcUnavailable();
    const body=await bodyJson(request,8192) as {callback?:unknown};if(typeof body.callback!=="string")throw siwcUnavailable();
    const url=new URL(body.callback);if(url.origin!==config.origin||url.pathname!=="/api/assistant/chatgpt/callback")throw siwcUnavailable();
    await validateSiwcCallback(url,jar.get(SIWC_PENDING_COOKIE)?.value,siwcBinding(appSession),config);
    response.cookies.set(SIWC_PENDING_COOKIE,"",{httpOnly:true,secure:true,sameSite:"lax",path:"/",maxAge:0});
    const result=await finishSiwc(url,jar.get(SIWC_PENDING_COOKIE)?.value,siwcBinding(appSession),config);
    await invalidateSiwcConsent(getStore(),owner);
    // Session cookie (no Max-Age): encrypted and HttpOnly, bounded by the embedded token expiry.
    response.cookies.set(SIWC_COOKIE,result.cookie,{httpOnly:true,secure:true,sameSite:"lax",path:"/"});
    const connected=success({connected:true});
    for(const cookie of response.cookies.getAll())connected.cookies.set(cookie);
    connected.headers.set("Referrer-Policy","no-referrer");return connected;
  }catch { /* Never return provider diagnostics or credentials to the browser. */ }
  return response;
}
