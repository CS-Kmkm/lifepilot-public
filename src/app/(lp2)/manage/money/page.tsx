import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { MoneyView } from "@/features/lp2/resources/MoneyView";

export const metadata: Metadata = { title: "支出" };
export default function Page() {
  return <Suspense fallback={<Loading />}><MoneyView /></Suspense>;
}
