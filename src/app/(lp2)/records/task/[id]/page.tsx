import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { TaskDetailView } from "@/features/lp2/planning/TaskDetailView";

export const metadata: Metadata = { title: "タスク" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Suspense fallback={<Loading />}><TaskDetailView id={id} /></Suspense>;
}
