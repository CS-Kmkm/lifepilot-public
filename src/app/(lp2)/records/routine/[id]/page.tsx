import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { RoutineDetailView } from "@/features/lp2/planning/RoutineDetailView";

export const metadata: Metadata = { title: "繰返し" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Suspense fallback={<Loading />}><RoutineDetailView id={id} /></Suspense>;
}
