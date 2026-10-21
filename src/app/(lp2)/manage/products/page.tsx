import {Suspense} from "react";
import type {Metadata} from "next";
import {ProductManager} from "@/features/lp2/products/ProductManager";
export const metadata:Metadata={title:"品目の整理"};
export default function Page(){return <Suspense fallback={<p>品目を読み込んでいます…</p>}><ProductManager/></Suspense>;}
