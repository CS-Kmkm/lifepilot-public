import type { Metadata } from "next";
import { Suspense } from "react";
import { Loading } from "@/features/lp2/Loading";
import { ConnectionsView } from "@/features/lp2/ingestion/IngestionView";

export const metadata: Metadata = { title: "取得元と許可" };
export default function Page(){return <Suspense fallback={<Loading/>}><ConnectionsView/></Suspense>;}
