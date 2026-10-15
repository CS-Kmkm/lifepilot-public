import { Suspense } from "react";
import type { Metadata } from "next";
import { ScheduleDetailView } from "@/features/lp2/ScheduleDetailView";
import { Loading } from "@/features/lp2/Loading";

export const metadata: Metadata = { title: "予定の詳細" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Suspense fallback={<Loading />}><ScheduleDetailView id={id} /></Suspense>;
}
