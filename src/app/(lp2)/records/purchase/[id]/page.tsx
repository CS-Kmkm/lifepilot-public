import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { PurchaseDetailView } from "@/features/lp2/resources/PurchaseDetailView";

export const metadata: Metadata = { title: "購入" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Suspense fallback={<Loading />}><PurchaseDetailView id={id} /></Suspense>;
}
