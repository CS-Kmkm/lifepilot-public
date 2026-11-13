import type { Metadata } from "next";
import { Suspense } from "react";
import { Loading } from "@/features/lp2/Loading";
import { ReviewQueueView } from "@/features/lp2/ingestion/IngestionView";

export const metadata: Metadata = { title: "確認待ち" };
export default function Page(){return <Suspense fallback={<Loading/>}><ReviewQueueView/></Suspense>;}
