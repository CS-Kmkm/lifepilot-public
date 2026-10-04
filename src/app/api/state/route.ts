import { getService } from "@/platform/service";
import { failure, requireOwner, success } from "@/platform/http";
export const dynamic="force-dynamic";
export async function GET(request:Request){try{const owner=await requireOwner(request);return success(await getService().snapshot(owner,new Date()));}catch(error){return failure(error);}}
