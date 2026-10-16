import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { SleepWorkspace } from "@/features/lp2/health/SleepWorkspace";

export const metadata: Metadata = { title: "睡眠・体調" };
export default function Page() {
  return <Suspense fallback={<Loading />}><SleepWorkspace /></Suspense>;
}
