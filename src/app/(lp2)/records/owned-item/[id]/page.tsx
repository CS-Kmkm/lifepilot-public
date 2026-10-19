import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { OwnedItemDetailView } from "@/features/lp2/wardrobe/OwnedItemDetailView";

export const metadata: Metadata = { title: "所有物" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Suspense fallback={<Loading />}><OwnedItemDetailView id={id} /></Suspense>;
}
