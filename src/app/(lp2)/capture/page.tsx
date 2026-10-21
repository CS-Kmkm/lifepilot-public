import { Suspense } from "react";
import { Loading } from "@/features/lp2/Loading";
import { IngestionView } from "@/features/lp2/ingestion/IngestionView";
export default function Page(){return <Suspense fallback={<Loading/>}><IngestionView/></Suspense>;}
