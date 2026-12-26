import { failure, requireOwner, success, bodyJson } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { Lp2IngestionService } from "@/lp2/ingestion";
import { parse, uuid } from "@/lp2/kernel";
import { planningQuery } from "../planning-query";
import { DomainError } from "@/contracts/domain";
export async function GET(request:Request) {
  try {const owner=await requireOwner(request),service=new Lp2IngestionService((await getLp2Runtime()).store),params=new URL(request.url).searchParams;if(params.has('match')){if([...params.keys()].length!==1)throw new DomainError("INVALID_QUERY","照合候補の条件を確認してください。",422);return success(await service.matches(owner,params.get('match')!));}const {id,query}=planningQuery(request,['kind','connection_id','state','order','limit','cursor']);if(id){return success(await service.get(owner,parse(uuid,id)));}return success(await service.list(owner,query));}catch(error){return failure(error);}
}
export async function POST(request:Request) {
  try {const owner=await requireOwner(request),service=new Lp2IngestionService((await getLp2Runtime()).store);return success(await service.preview(owner,await bodyJson(request)));}catch(error){return failure(error);}
}
