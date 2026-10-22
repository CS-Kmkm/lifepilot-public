import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { SessionWorkspace } from "@/features/lp2/work-learning/SessionWorkspace";

export const metadata: Metadata = { title: "仕事" };
export default function Page() {
  return <Suspense fallback={<Loading />}><SessionWorkspace family="work" /></Suspense>;
}
