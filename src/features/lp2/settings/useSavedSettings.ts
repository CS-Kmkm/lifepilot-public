"use client";
import { useEffect, useState } from "react";
import type { SettingsView } from "@/contracts/lp2-settings";
import type { Outcome } from "../api";
import { useLoad } from "../hooks";
import { useShell } from "../Shell";
import { useSettingsAnswer } from "./SettingsContext";

/**
 * The saved settings for a page that chooses what it shows from them (Home). Inside the shell
 * this is the shell's own read for this page (#231 B11): the same Query at the same navigation, so nothing is older than
 * a read of the page's own, but it starts beside the login check instead of one round trip later. A successful answer
 * stays shown while the shell reads again (after a save), so the page never drops back to loading under the person;
 * a failed answer is read again as before. Outside a shell the page reads them itself.
 */
export function useSavedSettings(): { outcome: Outcome<SettingsView> | null; reload(): void } {
  const shared = useSettingsAnswer(), own = useLoad<SettingsView>(shared ? null : "/api/lp2/settings"), { expire } = useShell();
  const fresh = shared ? shared.outcome : own.outcome;
  const [kept, setKept] = useState(fresh);
  if (fresh !== null && fresh !== kept) setKept(fresh);
  useEffect(() => { if (shared?.outcome?.kind === "unauthenticated") expire(); }, [shared?.outcome, expire]);
  return { outcome: fresh ?? (kept?.kind === "ok" ? kept : null), reload: shared ? shared.reload : own.reload };
}
