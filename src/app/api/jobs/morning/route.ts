import { failure, success } from "@/platform/http";
import { requireJobSecret, runMorningJob } from "@/platform/notifications";
export async function POST(request:Request){try{requireJobSecret(request);return success(await runMorningJob(new Date()));}catch(error){return failure(error);}}
