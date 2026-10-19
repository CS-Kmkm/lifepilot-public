import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { WearDetailView } from "@/features/lp2/wardrobe/WearDetailView";

export const metadata: Metadata = { title: "着用の記録" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Suspense fallback={<Loading />}><WearDetailView id={id} /></Suspense>;
}
