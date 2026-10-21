import { failure, requireOwner, success, bodyJson } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { Lp2IngestionService } from "@/lp2/ingestion";
import { parse, uuid } from "@/lp2/kernel";
import { planningQuery } from "../planning-query";
export async function GET(request:Request) {
  try {const owner=await requireOwner(request),service=new Lp2IngestionService((await getLp2Runtime()).store),{id,query}=planningQuery(request,['kind','connection_id','state','limit','cursor']);if(id){return success(await service.get(owner,parse(uuid,id)));}return success(await service.list(owner,query));}catch(error){return failure(error);}
}
export async function POST(request:Request) {
  try {const owner=await requireOwner(request),service=new Lp2IngestionService((await getLp2Runtime()).store);return success(await service.preview(owner,await bodyJson(request)));}catch(error){return failure(error);}
}
