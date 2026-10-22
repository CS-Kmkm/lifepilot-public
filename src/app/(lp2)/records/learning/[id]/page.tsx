import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { SessionDetailView } from "@/features/lp2/work-learning/SessionDetailView";

export const metadata: Metadata = { title: "学習の記録" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Suspense fallback={<Loading />}><SessionDetailView family="learning" id={id} /></Suspense>;
}
