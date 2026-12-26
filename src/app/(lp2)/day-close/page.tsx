import type { Metadata } from "next";
import { Suspense } from "react";
import { Loading } from "@/features/lp2/Loading";
import { DayCloseView } from "@/features/lp2/day-close/DayCloseView";

export const metadata: Metadata = { title: "1日の締め" };
export default function Page() {
  return <Suspense fallback={<Loading />}><DayCloseView /></Suspense>;
}
