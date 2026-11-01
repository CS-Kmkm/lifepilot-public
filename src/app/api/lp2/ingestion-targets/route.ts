import { failure, requireOwner, success } from "@/platform/http";
import { getLp2Runtime } from "@/lp2/runtime";
import { z } from "zod";
import { parse,uuid } from "@/lp2/kernel";
export async function GET(request:Request) {
  try {const owner=await requireOwner(request),{store}=await getLp2Runtime(),q=parse(z.strictObject({kind:z.enum(['accounts','transactions']).default('transactions'),limit:z.coerce.number().int().min(1).max(100).default(30),cursor:uuid.optional(),id:uuid.optional()}),Object.fromEntries(new URL(request.url).searchParams));return success(await store.read(owner,async tx=>{
    const accounts=q.kind==='accounts',table=accounts?'accounts':'transactions';
    const from=accounts?'lp2.accounts t JOIN lp2.records r USING(owner_id,id)':"lp2.transactions t JOIN lp2.purchases p ON p.owner_id=t.owner_id AND p.id=t.purchase_id JOIN lp2.records r ON r.owner_id=t.owner_id AND r.id=t.id";
    // id: the one target a candidate already names (#180), shown even when it is not on a page read so far.
    const where=(id:number)=>`t.owner_id=$1 AND r.status='active'${accounts?'':" AND t.kind='expense'"} AND ($${id}::uuid IS NULL OR t.id=$${id})`;
    const total=Number((await tx.query<{count:string}>(`SELECT count(*) FROM ${from} WHERE ${where(2)}`,[owner,q.id??null])).rows[0].count);
    const rows=(await tx.query<{id:string;name?:string;title?:string;amount?:number;purchase_id?:string;kind?:string}>(`SELECT ${accounts?'t.id,t.name':'t.id,t.kind,t.amount,t.purchase_id,p.title'} FROM ${from} WHERE ${where(4)} AND ($2::uuid IS NULL OR t.id>$2) ORDER BY t.id LIMIT $3`,[owner,q.cursor??null,q.limit+1,q.id??null])).rows;
    void table;const items=rows.slice(0,q.limit),has_more=rows.length>q.limit;return {items,total_count:total,has_more,next_cursor:has_more?items.at(-1)!.id:null};
  }));}catch(error){return failure(error);}
}
