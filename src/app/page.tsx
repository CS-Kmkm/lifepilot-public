import { redirect } from "next/navigation";

// The LP2 shell supersedes the legacy single-page app at the root (legacy files are kept).
export default function Page() { redirect("/home"); }
