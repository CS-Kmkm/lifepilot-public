import type { Command } from "@/contracts/domain";
import { assertSameOrigin } from "@/platform/auth/session";
import { bodyJson, failure, requireOwner, success } from "@/platform/http";
import { getService } from "@/platform/service";
import { getStore } from "@/platform/database/store";
import { requestAssistant } from "@/platform/assistant";
import { assistantProviders, assistantInfer, ASSISTANT_INSTRUCTIONS, ASSISTANT_SCOPE } from "@/platform/assistant-providers";
import { currentSiwc, requireSiwc } from "@/platform/siwc-http";
import { siwcInfer } from "@/platform/siwc-inference";
import { validateCommand } from "@/modules/application/commands";
export const maxDuration=180;
export async function GET(request:Request){try{await requireOwner(request);const connection=await currentSiwc();return success({providers:assistantProviders(),chatgpt:connection?{connection_id:connection.connection_id,expires_at:connection.expires_at}:null});}catch(error){return failure(error);}}
export async function POST(request:Request){try{
  assertSameOrigin(request);const owner=await requireOwner(request);const command=validateCommand(await bodyJson(request,64*1024));
  let infer:typeof assistantInfer=assistantInfer;
  if(command.kind==="assistant.request"&&command.payload.provider==="chatgpt") {
    const session=await requireSiwc(command.payload.connection_id,command.payload.model);
    infer=async(provider,model,context)=>{
      if(provider!=="chatgpt")throw new Error("Provider mismatch");
      await requireSiwc(command.payload.connection_id,model);
      return siwcInfer(session,model,`${ASSISTANT_INSTRUCTIONS}\n${ASSISTANT_SCOPE}`,context);
    };
  }
  return success(await requestAssistant(owner,command as Command,new Date(),getStore(),getService(),infer));
}catch(error){return failure(error);}}
