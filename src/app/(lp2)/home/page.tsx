import { Suspense } from "react";
import type { Metadata } from "next";
import { HomeView } from "@/features/lp2/HomeView";
import { Loading } from "@/features/lp2/Loading";

export const metadata: Metadata = { title: "ホーム" };
export default function Page() {
  return <Suspense fallback={<Loading />}><HomeView /></Suspense>;
}
