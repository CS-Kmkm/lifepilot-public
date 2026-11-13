import type { Metadata } from "next";
import { Suspense } from "react";
import { SearchView } from "@/features/lp2/review-search/SearchView";
import { Loading } from "@/features/lp2/Loading";

export const metadata: Metadata = { title: "検索" };
export default function Page() { return <Suspense fallback={<Loading />}><SearchView /></Suspense>; }
