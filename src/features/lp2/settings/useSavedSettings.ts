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
 * a failed answer is read again as before. It is kept only for the login it was read under: after another login the
 * page shows loading until that login's answer, as before. Outside a shell the page reads them itself.
 */
export function useSavedSettings(): { outcome: Outcome<SettingsView> | null; reload(): void } {
  const shared = useSettingsAnswer(), own = useLoad<SettingsView>(shared ? null : "/api/lp2/settings"), { expire, authVersion } = useShell();
  const fresh = shared ? shared.outcome : own.outcome;
  const [kept, setKept] = useState<{ session: number; outcome: Outcome<SettingsView> } | null>(fresh && { session: authVersion, outcome: fresh });
  if (fresh !== null && (fresh !== kept?.outcome || kept.session !== authVersion)) setKept({ session: authVersion, outcome: fresh });
  useEffect(() => { if (shared?.outcome?.kind === "unauthenticated") expire(); }, [shared?.outcome, expire]);
  const last = kept && kept.session === authVersion && kept.outcome.kind === "ok" ? kept.outcome : null;
  return { outcome: fresh ?? last, reload: shared ? shared.reload : own.reload };
}
