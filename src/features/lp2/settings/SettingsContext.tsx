"use client";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { defaultSettings, depthOf, isAreaVisible, isDiffOnly, isManagementVisible, normalizeSettings, showInQuickAdd, type Area, type CoreSection, type ManagementSection, type RecordingDepth, type SettingsConfig, type SettingsView } from "@/contracts/lp2-settings";
import { getJson } from "../api";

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
export function SettingsProvider({ enabled, version, children }: { enabled: boolean; version: number; children: ReactNode }) {
  const path = usePathname(), [config, setConfig] = useState(defaultSettings), [nonce, setNonce] = useState(0);
  useEffect(() => { const update = () => setNonce(n => n + 1); window.addEventListener('lp2-settings-changed', update); return () => window.removeEventListener('lp2-settings-changed', update); }, []);
  useEffect(() => { if (!enabled) return; let live = true; void getJson<SettingsView>('/api/lp2/settings').then(result => { if (live && result.kind === 'ok') setConfig(normalizeSettings(result.data.config)); }); return () => { live = false; }; }, [enabled, version, path, nonce]);
  const value = useMemo(() => displaySettings(enabled ? config : defaultSettings()), [enabled, config]);
  return <DisplaySettingsContext.Provider value={value}>{children}</DisplaySettingsContext.Provider>;
}

/**
 * The fields of an area's form other than name, time and quantity. Open as before at 詳しく (and 自動取得だけ, whose own
 * screen keeps full manual entry); behind 「詳しく入力」 at 差分だけ, still in the form and sent with it.
 */
export function DepthDetails({ area, children }: { area: Area; children: ReactNode }) {
  const settings = useDisplaySettings();
  if (!settings.isDiffOnly(area)) return <>{children}</>;
  return <details className="lp2-stack"><summary>詳しく入力</summary>{children}</details>;
}
