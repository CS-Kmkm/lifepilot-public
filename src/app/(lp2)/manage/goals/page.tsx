import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { GoalsView } from "@/features/lp2/advanced-planning/GoalsView";

export const metadata: Metadata = { title: "目標" };
export default function Page() {
  return <Suspense fallback={<Loading />}><GoalsView /></Suspense>;
}
