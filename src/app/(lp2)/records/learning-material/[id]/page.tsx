import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { MaterialDetailView } from "@/features/lp2/work-learning/MaterialDetailView";

export const metadata: Metadata = { title: "教材" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Suspense fallback={<Loading />}><MaterialDetailView id={id} /></Suspense>;
}
