import type { ExportBundle } from "@/contracts/domain";
import { RECEIPT_RESTORE_BYTES } from "@/contracts/receipts";
import { assertSameOrigin } from "@/platform/auth/session";
import { bodyJson, failure, requireOwner, success } from "@/platform/http";
import { getService } from "@/platform/service";
export async function POST(request:Request){try{assertSameOrigin(request);const owner=await requireOwner(request);const body=await bodyJson(request,RECEIPT_RESTORE_BYTES) as {bundle:ExportBundle;operation_key:string;expected_revision:number};return success(await getService().restore(owner,body.bundle,body.operation_key,body.expected_revision,new Date()));}catch(error){return failure(error);}}
