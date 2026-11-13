import { z } from "zod";
import type { Domain } from "../lp2/types";

/**
 * A navigation area: a menu entry of the 生活領域 group. Chores (家事) is its own area beside household
 * (日用品), although its records belong to the household Domain. Only display settings use areas.
 */
export const areas = ["food", "sleep", "exercise", "household", "chores", "wardrobe", "work", "learning"] as const satisfies readonly (Domain | "chores")[];
export type Area = typeof areas[number];

const orderedAreas = z.array(z.enum(areas)).max(areas.length).refine(v => new Set(v).size === v.length);
export const settingsConfigSchema = z.strictObject({
  domain_order: orderedAreas.refine(v => v.length === areas.length),
  visible_domains: orderedAreas,
  pinned_domains: orderedAreas.refine(v => v.length <= 2),
  home_health: z.boolean(), home_work: z.boolean(),
  search_health: z.boolean(), search_work: z.boolean(),
  external_ai_health: z.boolean(), external_ai_work: z.boolean(),
}).refine(v => v.pinned_domains.every(d => v.visible_domains.includes(d)), "Pinned domains must be visible");
export type SettingsConfig = z.infer<typeof settingsConfigSchema>;
export interface SettingsView { id: string | null; revision: number; config: SettingsConfig }
export const defaultSettings = (): SettingsConfig => ({ domain_order: [...areas], visible_domains: [...areas], pinned_domains: [], home_health: true, home_work: true, search_health: true, search_work: true, external_ai_health: false, external_ai_work: false });
