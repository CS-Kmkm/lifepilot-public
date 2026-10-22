import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { Lp2IngestionService } from "@/lp2/ingestion";
import { parse,uuid } from "@/lp2/kernel";
export async function GET(request:Request){try{const owner=await requireOwner(request),id=parse(uuid,new URL(request.url).searchParams.get('id'));return success(await new Lp2IngestionService((await getLp2Runtime()).store).cancelPreview(owner,id));}catch(error){return failure(error);}}
