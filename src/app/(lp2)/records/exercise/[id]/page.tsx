import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { ExerciseEntryView } from "@/features/lp2/exercise/ExerciseEntryView";

export const metadata: Metadata = { title: "運動の記録" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Suspense fallback={<Loading />}><ExerciseEntryView id={id} /></Suspense>;
}
