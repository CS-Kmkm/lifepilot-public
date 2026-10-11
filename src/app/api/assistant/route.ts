import type { Command } from "@/contracts/domain";
import { assertSameOrigin } from "@/platform/auth/session";
import { bodyJson, failure, requireOwner, success } from "@/platform/http";
import { getService } from "@/platform/service";
import { getStore } from "@/platform/database/store";
import { requestAssistant } from "@/platform/assistant";
import { assistantProviders, assistantInfer } from "@/platform/assistant-providers";
import { validateCommand } from "@/modules/application/commands";
export const maxDuration=180;
export async function GET(request:Request){try{await requireOwner(request);return success({providers:assistantProviders()});}catch(error){return failure(error);}}
export async function POST(request:Request){try{
  assertSameOrigin(request);const owner=await requireOwner(request);const command=validateCommand(await bodyJson(request,64*1024));
  const infer:typeof assistantInfer=assistantInfer;
  return success(await requestAssistant(owner,command as Command,new Date(),getStore(),getService(),infer));
}catch(error){return failure(error);}}
