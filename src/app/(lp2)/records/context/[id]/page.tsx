import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { ContextDetailView } from "@/features/lp2/work-learning/ContextDetailView";

export const metadata: Metadata = { title: "文脈" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Suspense fallback={<Loading />}><ContextDetailView id={id} /></Suspense>;
}
