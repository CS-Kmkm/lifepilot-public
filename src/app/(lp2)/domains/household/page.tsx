import { Suspense } from "react";
import type { Metadata } from "next";
import { Loading } from "@/features/lp2/Loading";
import { DomainResourceView } from "@/features/lp2/resources/DomainResourceView";

export const metadata: Metadata = { title: "日用品と買い物" };
export default function Page() {
  return <Suspense fallback={<Loading />}><DomainResourceView domain="household" /></Suspense>;
}
