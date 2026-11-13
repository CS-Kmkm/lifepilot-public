import type { Metadata } from "next";
import { Suspense } from "react";
import { ReviewView } from "@/features/lp2/review-search/ReviewView";
import { Loading } from "@/features/lp2/Loading";

export const metadata: Metadata = { title: "振り返り" };
export default function Page() { return <Suspense fallback={<Loading />}><ReviewView /></Suspense>; }
