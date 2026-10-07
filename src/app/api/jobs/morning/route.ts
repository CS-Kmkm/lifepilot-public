import { failure, success } from "@/platform/http";
import { requireJobSecret, runMorningJob } from "@/platform/notifications";
export async function POST(request:Request){try{requireJobSecret(request);return success(await runMorningJob(new Date()));}catch(error){return failure(error);}}
// Vercel Cron sends GET with "Authorization: Bearer $CRON_SECRET"; repeated runs in one slot keep a single delivery.
export async function GET(request:Request){try{requireJobSecret(request,["CRON_SECRET","LIFEPILOT_JOB_SECRET"]);return success(await runMorningJob(new Date()));}catch(error){return failure(error);}}
