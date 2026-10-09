import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { DomainError } from "@/contracts/domain";
import { authConfig, assertLocalOnly, SESSION_COOKIE, verifySession } from "./auth/session";
export async function requireOwner(request: Request): Promise<string> {
  const config = authConfig();assertLocalOnly(request,config);
  const owner = verifySession((await cookies()).get(SESSION_COOKIE)?.value,config);
  if (!owner) throw new DomainError("UNAUTHENTICATED", "ログインしてください。", 401);
  return owner;
}
export async function bodyJson(request: Request, maxBytes=1048576): Promise<unknown> {
  if (!request.headers.get("content-type")?.startsWith("application/json")) throw new DomainError("CONTENT_TYPE", "JSON形式で送信してください。", 415);
  const declaredLength=Number(request.headers.get("content-length")??0);
  if (!Number.isFinite(declaredLength) || declaredLength>maxBytes) throw new DomainError("TOO_LARGE", "入力が大きすぎます。",413);
  const reader=request.body?.getReader(); if (!reader) throw new DomainError("INVALID_JSON","入力を確認してください。",422);
  const chunks: Uint8Array[]=[];let total=0;
  while(true){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>maxBytes){await reader.cancel();throw new DomainError("TOO_LARGE","入力が大きすぎます。",413);}chunks.push(value);}
  try {return JSON.parse(Buffer.concat(chunks).toString("utf8"));}catch{throw new DomainError("INVALID_JSON","入力を確認してください。",422);}
}
/** Bounded raw request body for binary uploads; the declared length is checked before reading. */
export async function bodyBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  const declaredLength=Number(request.headers.get("content-length")??0);
  if (!Number.isFinite(declaredLength) || declaredLength>maxBytes) throw new DomainError("TOO_LARGE", "入力が大きすぎます。",413);
  const reader=request.body?.getReader(); if (!reader) throw new DomainError("INVALID_BODY","入力を確認してください。",422);
  const chunks: Uint8Array[]=[];let total=0;
  while(true){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>maxBytes){await reader.cancel();throw new DomainError("TOO_LARGE","入力が大きすぎます。",413);}chunks.push(value);}
  return Buffer.concat(chunks);
}
export function success(data: unknown, status=200): NextResponse {
  return NextResponse.json(data,{status,headers:{"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
}
export function failure(error: unknown): NextResponse {
  const domain=error instanceof DomainError;
  // Never log request bodies, tokens, or SQL errors that may contain raw values.
  return success({code:domain?error.code:"SERVICE_UNAVAILABLE",message:domain?error.message:"保存を確認できません。入力を残して、同じ操作で再試行してください。",request_id:randomUUID()},domain?error.status:503);
}
