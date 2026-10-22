"use client";
import type {ProductLifecycleDetail} from "@/contracts/lp2-product-lifecycle";
import {useLoad} from "../hooks";
import {usePathname,useSearchParams} from "next/navigation";
import {safeReturn,readProductLocation} from "../model";
import {useShell} from "../Shell";
import {GuardedLink as Link} from "../Shell";
export function ProductIdentity({id}:{id:string}){
 const pathname=usePathname(),params=useSearchParams(),{shownAt}=useShell(),raw=params.size?`${pathname}?${params}`:pathname;
 const now=shownAt(raw),here=safeReturn(raw,now),back=pathname==="/manage/products"?readProductLocation(params,now).back:here;
 const manage=(productId:string)=>`/manage/products?${new URLSearchParams({id:productId,...(back?{return:back}:{})})}`;
 const read=useLoad<ProductLifecycleDetail>(`/api/lp2/product-lifecycle?id=${id}`),d=read.current?.kind==="ok"?read.current.data:null;
 return <section className="lp2-card lp2-stack" aria-label="品目の同一性と履歴"><Link href={manage(id)}>品目の訂正・使用終了・統合を管理</Link>{d&&<>{d.product.canonical_id&&<p>この品目は統合元です。新しい購入は<Link href={manage(d.canonical.id)}>{d.canonical.name}</Link>を選びます。この台帳は引き続き操作できます。</p>}{d.product.retired&&!d.product.canonical_id&&<p>使用終了の品目です。過去の在庫・使用・残量確認の操作は残しています。</p>}{d.aliases.length>0&&<><p>統合元の在庫は別々の台帳です。現在量を足したり、同じ残量と推定したりしません。</p><ul>{[d.canonical,...d.aliases].filter(p=>p.product_kind!=="durable").map(p=><li key={p.id}><Link href={`/manage/inventory/${p.id}${here?`?return=${encodeURIComponent(here)}`:""}`}>{p.name}の在庫・使用・残量確認</Link></li>)}</ul></>}</>}{read.problem&&<p role="alert">品目の統合情報を更新できませんでした。<button onClick={read.reload}>もう一度確認</button></p>}</section>;
}
