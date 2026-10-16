import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { DomainResourceView } from "@/features/lp2/resources/DomainResourceView";

export const metadata: Metadata = { title: "食材と食費" };
export default function Page() {
  return <Suspense fallback={<Loading />}><DomainResourceView domain="food" /></Suspense>;
}
