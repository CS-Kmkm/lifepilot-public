import type { Command } from "@/contracts/domain";
import { DomainError } from "@/contracts/domain";
import { bodyJson, failure, success } from "@/platform/http";
import { getService } from "@/platform/service";
export async function POST(request:Request){try{
  const authorization=request.headers.get("authorization");if(!authorization?.startsWith("Bearer "))throw new DomainError("UNAUTHENTICATED","追加専用の資格情報が必要です。",401);
  const body=await bodyJson(request,50000) as {raw_text?:unknown;operation_key?:unknown};
  const command:Command={kind:"capture.add",operation_key:body.operation_key as string,payload:{raw_text:body.raw_text}};
  return success(await getService().capture(authorization.slice(7),command,new Date()));
}catch(error){return failure(error);}}
