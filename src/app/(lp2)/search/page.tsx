import { Suspense } from "react";
import { SearchView } from "@/features/lp2/review-search/SearchView";
import { Loading } from "@/features/lp2/Loading";
export default function Page() { return <Suspense fallback={<Loading />}><SearchView /></Suspense>; }
