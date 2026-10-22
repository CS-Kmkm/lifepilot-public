import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { WardrobeView } from "@/features/lp2/wardrobe/WardrobeView";

export const metadata: Metadata = { title: "衣服と持ち物" };
export default function Page() {
  return <Suspense fallback={<Loading />}><WardrobeView /></Suspense>;
}
