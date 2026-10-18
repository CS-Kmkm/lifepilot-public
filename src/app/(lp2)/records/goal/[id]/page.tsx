import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { GoalDetailView } from "@/features/lp2/advanced-planning/GoalDetailView";

export const metadata: Metadata = { title: "目標" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Suspense fallback={<Loading />}><GoalDetailView id={id} /></Suspense>;
}
