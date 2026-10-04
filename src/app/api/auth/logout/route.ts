import { assertSameOrigin, SESSION_COOKIE } from "@/platform/auth/session";
import { failure, success } from "@/platform/http";
export async function POST(request:Request){try{assertSameOrigin(request);const response=success({authenticated:false});response.cookies.set(SESSION_COOKIE,"",{httpOnly:true,sameSite:"strict",path:"/",maxAge:0});return response;}catch(error){return failure(error);}}
