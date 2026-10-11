import { DomainError } from "@/contracts/domain";
import { validateCommand } from "@/modules/application/commands";
import { assertSameOrigin } from "@/platform/auth/session";
import { bodyJson, failure, requireOwner, success } from "@/platform/http";
import { getService } from "@/platform/service";
export async function POST(request:Request){try{assertSameOrigin(request);const owner=await requireOwner(request);const command=validateCommand(await bodyJson(request));if(command.kind==="assistant.request")throw new DomainError("assistant_endpoint","相談は専用の会話画面から送信してください。");
  return success(await getService().execute(owner,command,new Date()));}catch(error){return failure(error);}}
