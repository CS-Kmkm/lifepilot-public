import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { ChoreDetailView } from "@/features/lp2/household/ChoreDetailView";

export const metadata: Metadata = { title: "家事の詳細" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Suspense fallback={<Loading />}><ChoreDetailView id={id} /></Suspense>;
}
