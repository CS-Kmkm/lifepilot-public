import type { Metadata } from "next";
import { SettingsView } from "@/features/lp2/settings/SettingsView";

export const metadata: Metadata = { title: "表示と許可" };
export default function Page() { return <SettingsView />; }
