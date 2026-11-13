import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { ContextsWorkspace } from "@/features/lp2/work-learning/ContextsWorkspace";

export const metadata: Metadata = { title: "プロジェクト・文脈" };
export default function Page() {
  return <Suspense fallback={<Loading />}><ContextsWorkspace /></Suspense>;
}
