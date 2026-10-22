import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { FoodView } from "@/features/lp2/food/FoodView";

export const metadata: Metadata = { title: "食事" };
export default function Page() {
  return <Suspense fallback={<Loading />}><FoodView /></Suspense>;
}
