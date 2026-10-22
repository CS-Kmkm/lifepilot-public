import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { PlanningView } from "@/features/lp2/planning/PlanningView";

export const metadata: Metadata = { title: "タスク・習慣" };
export default function Page() {
  return <Suspense fallback={<Loading />}><PlanningView /></Suspense>;
}
