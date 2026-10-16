import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { RecordsView } from "@/features/lp2/resources/RecordsView";

export const metadata: Metadata = { title: "記録の履歴" };
export default function Page() {
  return <Suspense fallback={<Loading />}><RecordsView /></Suspense>;
}
