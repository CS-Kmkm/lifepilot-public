import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { FinanceView } from "@/features/lp2/finance/FinanceView";

export const metadata: Metadata = { title: "お金" };
export default function Page() {
  return <Suspense fallback={<Loading />}><FinanceView /></Suspense>;
}
