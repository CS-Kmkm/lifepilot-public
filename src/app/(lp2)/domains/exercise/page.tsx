import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { ExerciseWorkspaceView } from "@/features/lp2/exercise/ExerciseWorkspaceView";

export const metadata: Metadata = { title: "運動の予定と実績" };
export default function Page() {
  return <Suspense fallback={<Loading />}><ExerciseWorkspaceView /></Suspense>;
}
