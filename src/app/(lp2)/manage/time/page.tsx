import { Suspense } from "react";
import type { Metadata } from "next";
import { TimeView } from "@/features/lp2/TimeView";
import { Loading } from "@/features/lp2/Loading";

export const metadata: Metadata = { title: "時間" };
export default function Page() {
  return <Suspense fallback={<Loading />}><TimeView /></Suspense>;
}
