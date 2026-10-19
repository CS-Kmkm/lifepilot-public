import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { OutfitDetailView } from "@/features/lp2/wardrobe/OutfitDetailView";

export const metadata: Metadata = { title: "組合せ" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Suspense fallback={<Loading />}><OutfitDetailView id={id} /></Suspense>;
}
