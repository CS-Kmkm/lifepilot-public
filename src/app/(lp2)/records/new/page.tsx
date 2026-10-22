import { Suspense } from "react";
import type { Metadata } from "next";
import { NewRecordView } from "@/features/lp2/NewRecordView";
import { Loading } from "@/features/lp2/Loading";

export const metadata: Metadata = { title: "記録" };
export default function Page() {
  return <Suspense fallback={<Loading />}><NewRecordView /></Suspense>;
}
