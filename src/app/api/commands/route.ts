import type { Command } from "@/contracts/domain";
import { assertSameOrigin } from "@/platform/auth/session";
import { bodyJson, failure, requireOwner, success } from "@/platform/http";
import { getService } from "@/platform/service";
export async function POST(request:Request){try{assertSameOrigin(request);const owner=await requireOwner(request);return success(await getService().execute(owner,await bodyJson(request) as Command,new Date()));}catch(error){return failure(error);}}
