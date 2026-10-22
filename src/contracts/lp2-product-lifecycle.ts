import { z } from "zod";
import { expectedRevisions, operationKey, text, uuid } from "../lp2/kernel";
import { domainList } from "../lp2/fields";
import type { Domain, RecordRef } from "../lp2/types";
const ids=z.array(uuid).min(1).max(50).refine(v=>new Set(v).size===v.length,"Select each product once");
export const productLifecycleContent=z.discriminatedUnion("action",[
 z.object({action:z.literal("correct"),product_id:uuid,name:text(500),unit:text(100)}).strict(),
 z.object({action:z.enum(["retire","reactivate"]),product_ids:ids}).strict(),
 z.object({action:z.literal("classify"),product_ids:ids,domains:domainList}).strict(),
 z.object({action:z.literal("merge"),source_id:uuid,target_id:uuid}).strict(),
]);
export const productLifecycleInput=z.object({operation_key:operationKey,content:productLifecycleContent,expected_revisions:expectedRevisions,impact_acknowledgement:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
export type ProductLifecycleContent=z.infer<typeof productLifecycleContent>;
export interface ProductIdentity {id:string;name:string;unit:string;product_kind:string;revision:number;retired:boolean;canonical_id:string|null;domains:Domain[]}
export interface ProductLifecycleDetail {product:ProductIdentity;canonical:ProductIdentity;aliases:ProductIdentity[];refs:RecordRef[];history:{revision:number;action:string;name:string;unit:string;retired:boolean;canonical_id:string|null;domains:Domain[]}[]}
export interface ProductLifecyclePreview {refs:RecordRef[];acknowledgement:string;products:ProductIdentity[];references:{product_id:string;table:string;count:number}[];stocks:{product_id:string;name:string;unit:string;quantity:string|null;status:string}[];warning:string}
