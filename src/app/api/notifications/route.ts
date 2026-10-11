import { failure, requireOwner, success } from "@/platform/http";
import { webhookSender } from "@/platform/notification-webhook";
export async function GET(request:Request){try{await requireOwner(request);let configured=false;try{webhookSender();configured=true;}catch{}return success({webhook_configured:configured});}catch(error){return failure(error);}}
