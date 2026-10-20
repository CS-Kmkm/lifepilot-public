import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { InventoryDetailView } from "@/features/lp2/inventory/InventoryDetailView";

export const metadata: Metadata = { title: "在庫の品目" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Suspense fallback={<Loading />}><InventoryDetailView id={id} /></Suspense>;
}
