import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { InventoryView } from "@/features/lp2/resources/InventoryView";

export const metadata: Metadata = { title: "記録した在庫" };
export default function Page() {
  return <Suspense fallback={<Loading />}><InventoryView /></Suspense>;
}
