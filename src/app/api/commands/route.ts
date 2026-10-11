import { DomainError } from "@/contracts/domain";
import { validateCommand } from "@/modules/application/commands";
import { assertSameOrigin } from "@/platform/auth/session";
import { bodyJson, failure, requireOwner, success } from "@/platform/http";
import { getService } from "@/platform/service";
import { getStore } from "@/platform/database/store";
import { requireSiwc } from "@/platform/siwc-http";
export async function POST(request:Request){try{assertSameOrigin(request);const owner=await requireOwner(request);const command=validateCommand(await bodyJson(request));if(command.kind==="assistant.request")throw new DomainError("assistant_endpoint","相談は専用の会話画面から送信してください。");
  if(command.kind==="assistant.consent"&&command.payload.provider==="chatgpt"&&command.payload.granted)await requireSiwc(command.payload.connection_id,command.payload.model);
  if(command.kind==="assistant.apply") {
    const m=(await getStore().read(owner)).assistant?.messages.find(m=>m.id===command.payload.id);
    if(m?.provider==="chatgpt")await requireSiwc(m.connection_id,m.model);
  }
  return success(await getService().execute(owner,command,new Date()));}catch(error){return failure(error);}}
