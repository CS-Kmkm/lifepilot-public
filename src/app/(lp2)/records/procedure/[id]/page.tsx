import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { ProcedureDetailView } from "@/features/lp2/advanced-planning/ProcedureDetailView";

export const metadata: Metadata = { title: "手続き" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Suspense fallback={<Loading />}><ProcedureDetailView id={id} /></Suspense>;
}
