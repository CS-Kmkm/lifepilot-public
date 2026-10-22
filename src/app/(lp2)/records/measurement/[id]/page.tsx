import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { MeasurementDetailView } from "@/features/lp2/health/MeasurementDetailView";

export const metadata: Metadata = { title: "計測の記録" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Suspense fallback={<Loading />}><MeasurementDetailView id={id} /></Suspense>;
}
