import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { ExerciseMenuView } from "@/features/lp2/exercise/ExerciseMenuView";

export const metadata: Metadata = { title: "運動メニュー" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Suspense fallback={<Loading />}><ExerciseMenuView id={id} /></Suspense>;
}
