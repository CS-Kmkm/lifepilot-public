import { failure, requireOwner, success } from "@/platform/http";
import { getService } from "@/platform/service";
export const dynamic="force-dynamic";
export async function GET(request:Request){try{const owner=await requireOwner(request);const response=success(await getService().exportData(owner,new Date()));response.headers.set("Content-Disposition",'attachment; filename="lifepilot-export.json"');return response;}catch(error){return failure(error);}}
