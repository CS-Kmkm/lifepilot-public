import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { SleepDetailView } from "@/features/lp2/health/SleepDetailView";

export const metadata: Metadata = { title: "睡眠の記録" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Suspense fallback={<Loading />}><SleepDetailView id={id} /></Suspense>;
}
