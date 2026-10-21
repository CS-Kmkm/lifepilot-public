import { z } from "zod";
import { domains } from "../lp2/types";

const orderedDomains = z.array(z.enum(domains)).max(7).refine(v => new Set(v).size === v.length);
export const settingsConfigSchema = z.strictObject({
  domain_order: orderedDomains.refine(v => v.length === 7),
  visible_domains: orderedDomains,
  pinned_domains: orderedDomains.refine(v => v.length <= 2),
  home_health: z.boolean(), home_work: z.boolean(),
  search_health: z.boolean(), search_work: z.boolean(),
  external_ai_health: z.boolean(), external_ai_work: z.boolean(),
}).refine(v => v.pinned_domains.every(d => v.visible_domains.includes(d)), "Pinned domains must be visible");
export type SettingsConfig = z.infer<typeof settingsConfigSchema>;
export interface SettingsView { id: string | null; revision: number; config: SettingsConfig }
export const defaultSettings = (): SettingsConfig => ({ domain_order: [...domains], visible_domains: [...domains], pinned_domains: [], home_health: true, home_work: true, search_health: true, search_work: true, external_ai_health: false, external_ai_work: false });
