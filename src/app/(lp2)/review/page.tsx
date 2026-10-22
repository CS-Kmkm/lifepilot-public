import { Suspense } from "react";
import { ReviewView } from "@/features/lp2/review-search/ReviewView";
import { Loading } from "@/features/lp2/Loading";
export default function Page() { return <Suspense fallback={<Loading />}><ReviewView /></Suspense>; }
