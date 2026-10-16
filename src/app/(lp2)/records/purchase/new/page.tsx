import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { NewPurchaseView } from "@/features/lp2/resources/NewPurchaseView";

export const metadata: Metadata = { title: "購入を記録" };
export default function Page() {
  return <Suspense fallback={<Loading />}><NewPurchaseView /></Suspense>;
}
