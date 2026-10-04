import { cookies } from "next/headers";
import { authConfig, assertLocalOnly, SESSION_COOKIE, verifySession } from "@/platform/auth/session";
import { failure, success } from "@/platform/http";
export const dynamic="force-dynamic";
export async function GET(request:Request){try{const config=authConfig();assertLocalOnly(request,config);return success({authenticated:!!verifySession((await cookies()).get(SESSION_COOKIE)?.value,config),localDevelopment:config.localDevelopment});}catch(error){return failure(error);}}
