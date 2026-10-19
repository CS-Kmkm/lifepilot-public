import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { HouseholdView } from "@/features/lp2/household/HouseholdView";

export const metadata: Metadata = { title: "家事" };
export default function Page() {
  return <Suspense fallback={<Loading />}><HouseholdView /></Suspense>;
}
