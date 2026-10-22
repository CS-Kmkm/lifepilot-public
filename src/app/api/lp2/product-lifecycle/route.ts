import { assertSameOrigin } from "@/platform/auth/session";
import { bodyJson,failure,requireOwner,success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { Lp2ProductLifecycleService } from "@/lp2/product-lifecycle";
export async function GET(request:Request){try{const owner=await requireOwner(request),url=new URL(request.url);if([...url.searchParams.keys()].length!==1||!url.searchParams.has("id"))return Response.json({error:"invalid_input",message:"品目を指定してください。"},{status:422,headers:{"cache-control":"no-store"}});return success(await new Lp2ProductLifecycleService((await getLp2Runtime()).store).detail(owner,url.searchParams.get("id")));}catch(e){return failure(e);}}
export async function POST(request:Request){try{assertSameOrigin(request);const owner=await requireOwner(request);return success(await new Lp2ProductLifecycleService((await getLp2Runtime()).store).preview(owner,await bodyJson(request)));}catch(e){return failure(e);}}
export async function PATCH(request:Request){try{assertSameOrigin(request);const owner=await requireOwner(request);return success(await new Lp2ProductLifecycleService((await getLp2Runtime()).store).apply(owner,await bodyJson(request)));}catch(e){return failure(e);}}
