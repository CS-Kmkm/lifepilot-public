import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { ProceduresView } from "@/features/lp2/advanced-planning/ProceduresView";

export const metadata: Metadata = { title: "手続き" };
export default function Page() {
  return <Suspense fallback={<Loading />}><ProceduresView /></Suspense>;
}
