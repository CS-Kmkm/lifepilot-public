"use client";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { defaultSettings, type SettingsView } from "@/contracts/lp2-settings";
import { getJson } from "../api";
const Context = createContext(defaultSettings());
export const useDisplaySettings = () => useContext(Context);
export function SettingsProvider({ enabled, version, children }: { enabled: boolean; version: number; children: ReactNode }) {
  const path = usePathname(), [config, setConfig] = useState(defaultSettings), [nonce, setNonce] = useState(0);
  useEffect(() => { const update = () => setNonce(n => n + 1); window.addEventListener('lp2-settings-changed', update); return () => window.removeEventListener('lp2-settings-changed', update); }, []);
  useEffect(() => { if (!enabled) return; let live = true; void getJson<SettingsView>('/api/lp2/settings').then(result => { if (live && result.kind === 'ok') setConfig(result.data.config); }); return () => { live = false; }; }, [enabled, version, path, nonce]);
  return <Context.Provider value={enabled ? config : defaultSettings()}>{children}</Context.Provider>;
}
