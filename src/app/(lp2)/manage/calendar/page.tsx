import { Suspense } from "react";
import type { Metadata } from "next";
import { CalendarView } from "@/features/lp2/CalendarView";
import { Loading } from "@/features/lp2/Loading";

export const metadata: Metadata = { title: "予定" };
export default function Page() {
  return <Suspense fallback={<Loading />}><CalendarView /></Suspense>;
}
