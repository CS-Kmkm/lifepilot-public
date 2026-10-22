import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { CareDetailView } from "@/features/lp2/wardrobe/CareDetailView";

export const metadata: Metadata = { title: "手入れの記録" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Suspense fallback={<Loading />}><CareDetailView id={id} /></Suspense>;
}
