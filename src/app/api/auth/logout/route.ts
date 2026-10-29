import { assertSameOrigin, SESSION_COOKIE } from "@/platform/auth/session";
import { failure, success } from "@/platform/http";
// Cookies the removed ChatGPT assistant set; logout keeps deleting them so leftovers expire.
const LEGACY_ASSISTANT_COOKIES = ["__Host-lifepilot_chatgpt", "__Host-lifepilot_chatgpt_pending"];
// Logout only deletes cookies, so it never depends on the database.
export async function POST(request:Request){
  try{assertSameOrigin(request);}catch(error){return failure(error);}
  const response=success({authenticated:false});
  response.cookies.set(SESSION_COOKIE,"",{httpOnly:true,sameSite:"strict",path:"/",maxAge:0});
  for(const name of LEGACY_ASSISTANT_COOKIES)response.cookies.set(name,"",{httpOnly:true,secure:true,sameSite:"lax",path:"/",maxAge:0});
  return response;}
