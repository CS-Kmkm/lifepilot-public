"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { defaultSettings, depthOf, isAreaVisible, isDiffOnly, isManagementVisible, normalizeSettings, showInQuickAdd, type Area, type CoreSection, type ManagementSection, type RecordingDepth, type SettingsConfig, type SettingsView } from "@/contracts/lp2-settings";
import { getJson, type Outcome } from "../api";

/** The saved display settings with the depth helpers bound to them. They only decide what is offered; records never change. */
export interface DisplaySettings extends SettingsConfig {
  depthOf(area: Area): RecordingDepth;
  isAreaVisible(area: Area): boolean;
  showInQuickAdd(area: Area): boolean;
  isManagementVisible(section: ManagementSection | CoreSection): boolean;
  isDiffOnly(area: Area): boolean;
}
export const displaySettings = (config: SettingsConfig): DisplaySettings => ({
  ...config,
  depthOf: area => depthOf(config, area),
  isAreaVisible: area => isAreaVisible(config, area),
  showInQuickAdd: area => showInQuickAdd(config, area),
  isManagementVisible: section => isManagementVisible(config, section),
  isDiffOnly: area => isDiffOnly(config, area),
});
/** Filled by SettingsProvider; a fixed value shows a part at given settings without reading them (tests). */
export const DisplaySettingsContext = createContext(displaySettings(defaultSettings()));
export const useDisplaySettings = () => useContext(DisplaySettingsContext);
/**
 * False while signed in and the first read of the saved settings (for this login) has not answered yet. The menu waits
 * for it, so it is laid out once with the saved order, pins and hidden entries instead of changing under the person
 * (layout shift, #231 B11). Any answer, a failed one too, makes it true: the menu then shows the defaults as before.
 */
const SettingsReadyContext = createContext(true);
export const useSettingsReady = () => useContext(SettingsReadyContext);
/**
 * The provider's own read of the saved settings for the current page: its answer once it has answered for this login,
 * path and save (null before), and a way to read again. A page that chooses what it shows from the saved settings (Home)
 * uses this answer instead of a second, later read of the same Query (#231 B11): the read is the same one, made at the
 * same navigation, so nothing is older than before. Null outside a provider; such a page then reads on its own.
 */
export interface SettingsAnswer { outcome: Outcome<SettingsView> | null; reload(): void }
const SettingsAnswerContext = createContext<SettingsAnswer | null>(null);
export const useSettingsAnswer = () => useContext(SettingsAnswerContext);
/**
 * enabled: signed in, so the saved settings apply. early: the login is still being checked; the read starts already,
 * beside the status check, and applies only once enabled (an answer without a session is ignored as before).
 */
export function SettingsProvider({ enabled, early = false, version, children }: { enabled: boolean; early?: boolean; version: number; children: ReactNode }) {
  const path = usePathname(), [config, setConfig] = useState(defaultSettings), [nonce, setNonce] = useState(0), [answered, setAnswered] = useState<number | null>(null);
  const [latest, setLatest] = useState<{ key: string; outcome: Outcome<SettingsView> } | null>(null);
  const reading = enabled || early, key = `${version}|${path}|${nonce}`;
  useEffect(() => { const update = () => setNonce(n => n + 1); window.addEventListener('lp2-settings-changed', update); return () => window.removeEventListener('lp2-settings-changed', update); }, []);
  useEffect(() => { if (!reading) return; let live = true; void getJson<SettingsView>('/api/lp2/settings').then(result => { if (!live) return; if (result.kind === 'ok') setConfig(normalizeSettings(result.data.config)); setAnswered(version); setLatest({ key, outcome: result }); }); return () => { live = false; }; }, [reading, version, key]);
  const value = useMemo(() => displaySettings(enabled ? config : defaultSettings()), [enabled, config]);
  const reload = useCallback(() => setNonce(n => n + 1), []);
  const answer = useMemo(() => ({ outcome: enabled && latest?.key === key ? latest.outcome : null, reload }), [enabled, latest, key, reload]);
  return <SettingsReadyContext.Provider value={!enabled || answered === version}><SettingsAnswerContext.Provider value={answer}><DisplaySettingsContext.Provider value={value}>{children}</DisplaySettingsContext.Provider></SettingsAnswerContext.Provider></SettingsReadyContext.Provider>;
}

/**
 * The fields of an area's form other than name, time and quantity (#218, #231 B08). Open as before at 詳しく (and
 * 自動取得だけ, whose own screen keeps full manual entry); behind 「詳しく入力」 at 差分だけ, still in the form and sent
 * with it. It starts open when `filled` (a correction whose folded fields hold values), and opens by itself when a
 * field inside is invalid, so an error is never hidden. A form whose folded fields are not adjacent renders the earlier
 * ones in place only while `useDepthFolded` is false and passes them here otherwise, so 詳しく keeps its order.
 */
export function DepthDetails({ area, filled = false, children }: { area: Area; filled?: boolean; children: ReactNode }) {
  const folded = useDepthFolded(area), ref = useRef<HTMLDetailsElement>(null);
  // Only the first value counts: emptying a field never closes the disclosure under the person's hands.
  const [startOpen] = useState(filled);
  useEffect(() => {
    const details = ref.current;
    if (!details) return;
    if (details.querySelector("[aria-invalid='true']")) details.open = true;
    // invalid does not bubble, but its capture phase passes this ancestor.
    const show = () => { details.open = true; };
    details.addEventListener("invalid", show, true);
    return () => details.removeEventListener("invalid", show, true);
  });
  if (!folded) return <>{children}</>;
  return <details ref={ref} className="lp2-stack" data-depth={area} open={startOpen || undefined}><summary>詳しく入力</summary>{children}</details>;
}
/** Whether the area's form folds its other fields behind 「詳しく入力」 (差分だけ). */
export const useDepthFolded = (area: Area) => useDisplaySettings().isDiffOnly(area);
