import type { Metadata, Viewport } from "next";
import "@/ui/lifepilot.css";
export const metadata: Metadata={title:"LifePilot — 今日を、ひとつずつ",description:"少ない記録から、今日の行動を軽くする本人専用の生活メモ。"};
export const viewport: Viewport={width:"device-width",initialScale:1,viewportFit:"cover"};
export default function RootLayout({children}:{children:React.ReactNode}){return <html lang="ja"><body>{children}</body></html>;}
