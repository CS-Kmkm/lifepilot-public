import { Suspense } from "react";
import { Loading } from "@/features/lp2/Loading";
import { CaptureView } from "@/features/lp2/ingestion/IngestionView";
export default function Page(){return <Suspense fallback={<Loading/>}><CaptureView/></Suspense>;}
