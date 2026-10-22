import type { Metadata } from "next";
import { Lp2Shell } from "@/features/lp2/Shell";
import "@/features/lp2/lp2.css";

// Shared LP2 shell for /home, /records/* and /manage/*. The root layout stays as is;
// every LP2 style is scoped under .lp2.
export const metadata: Metadata = { title: { default: "LifePilot", template: "%s — LifePilot" } };
export default function Lp2Layout({ children }: { children: React.ReactNode }) {
  return <Lp2Shell>{children}</Lp2Shell>;
}
