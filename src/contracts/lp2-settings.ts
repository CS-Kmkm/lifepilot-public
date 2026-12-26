import { z } from "zod";
import type { Domain } from "../lp2/types";

/**
 * A navigation area: a menu entry of the 生活領域 group. Chores (家事) is its own area beside household
 * (日用品), although its records belong to the household Domain. Only display settings use areas.
 */
export const areas = ["food", "sleep", "exercise", "household", "chores", "wardrobe", "work", "learning"] as const satisfies readonly (Domain | "chores")[];
export type Area = typeof areas[number];

/**
 * 記録の深さ (#218) of an area: 使わない, 自動取得だけ, 差分だけ, 詳しく. Money, inventory and tasks are not areas and
 * have no depth. A depth only changes menus, 「＋」 and how much of a form is open; records, search, export, direct
 * URLs and cross-domain totals stay the same at every depth.
 */
export const recordingDepths = ["off", "auto_only", "diff_only", "detailed"] as const;
export type RecordingDepth = typeof recordingDepths[number];
/**
 * The depths stored in recording_depth: how an area is recorded while it is used. 使わない is not stored there but is
 * the area's absence from visible_domains, so the two can never disagree, and an area used again gets its last depth back.
 */
export const usedDepths = ["auto_only", "diff_only", "detailed"] as const satisfies readonly RecordingDepth[];
export type UsedDepth = typeof usedDepths[number];

/** Whole-life menu entries the person may hide. Hiding removes the menu link only; the page stays reachable by URL. */
export const managementSections = ["time", "reviews", "goals", "procedures", "projects", "products"] as const;
export type ManagementSection = typeof managementSections[number];
/** ホーム, 記録, 確認待ち and 表示と許可 are never hidden: without them nothing hidden could be shown again. */
export const coreSections = ["home", "records", "review_queue", "settings"] as const;
export type CoreSection = typeof coreSections[number];

const usedDepth = z.enum(usedDepths);
const depthMap = z.strictObject({ food: usedDepth, sleep: usedDepth, exercise: usedDepth, household: usedDepth, chores: usedDepth, wardrobe: usedDepth, work: usedDepth, learning: usedDepth });
/** Every area 詳しく: how a configuration saved before physical version 37 behaves. */
export const standardDepths = (): Record<Area, UsedDepth> => ({ food: "detailed", sleep: "detailed", exercise: "detailed", household: "detailed", chores: "detailed", wardrobe: "detailed", work: "detailed", learning: "detailed" });

const orderedAreas = z.array(z.enum(areas)).max(areas.length).refine(v => new Set(v).size === v.length);
const hiddenSections = z.array(z.enum(managementSections)).max(managementSections.length).refine(v => new Set(v).size === v.length);
const settingsFields = {
  domain_order: orderedAreas.refine(v => v.length === areas.length),
  visible_domains: orderedAreas,
  pinned_domains: orderedAreas.refine(v => v.length <= 2),
  home_health: z.boolean(), home_work: z.boolean(),
  search_health: z.boolean(), search_work: z.boolean(),
  external_ai_health: z.boolean(), external_ai_work: z.boolean(),
};
const pinsVisible = (v: { pinned_domains: readonly Area[]; visible_domains: readonly Area[] }) => v.pinned_domains.every(d => v.visible_domains.includes(d));
/**
 * recording_depth and hidden_management came with physical version 37. A configuration stored or exported before has
 * neither and reads as every shown area 詳しく and nothing hidden, which is exactly how it behaved; it is never rewritten.
 */
export const settingsConfigSchema = z.strictObject({
  ...settingsFields,
  recording_depth: depthMap.default(standardDepths),
  hidden_management: hiddenSections.default(() => []),
}).refine(pinsVisible, "Pinned domains must be visible");
/**
 * The configuration settings.save accepts. A sender that omits recording_depth or hidden_management (a client of physical
 * version 36, an old cached page, an API client) leaves the stored values as they are: the service fills the omitted keys
 * from the stored configuration, never from the defaults, so a save never silently resets the person's depths (#231 B08).
 */
export const settingsSaveConfigSchema = z.strictObject({
  ...settingsFields,
  recording_depth: depthMap.optional(),
  hidden_management: hiddenSections.optional(),
}).refine(pinsVisible, "Pinned domains must be visible");
export type SettingsConfig = z.infer<typeof settingsConfigSchema>;
/** A configuration as accepted: one of physical version 36 or earlier lacks recording_depth and hidden_management. */
export type SettingsConfigInput = z.input<typeof settingsConfigSchema>;
export interface SettingsView { id: string | null; revision: number; config: SettingsConfig }
export const defaultSettings = (): SettingsConfig => ({ domain_order: [...areas], visible_domains: [...areas], pinned_domains: [], recording_depth: standardDepths(), hidden_management: [], home_health: true, home_work: true, search_health: true, search_work: true, external_ai_health: false, external_ai_work: false });
/** Fills the keys a configuration of physical version 36 or earlier lacks, with the values it behaved as. Nothing else changes. */
export const normalizeSettings = (config: SettingsConfigInput): SettingsConfig => ({ ...config, recording_depth: config.recording_depth ?? standardDepths(), hidden_management: config.hidden_management ?? [] });

/** The depth an area is used at: 使わない exactly when it is not among visible_domains. */
export const depthOf = (config: SettingsConfig, area: Area): RecordingDepth => config.visible_domains.includes(area) ? config.recording_depth[area] : "off";
/** Shown in the menu (and so pinnable): every depth but 使わない. */
export const isAreaVisible = (config: SettingsConfig, area: Area) => depthOf(config, area) !== "off";
/** Offered in the common 「＋」: 差分だけ and 詳しく. 自動取得だけ keeps manual entry on the area's own screen only. */
export const showInQuickAdd = (config: SettingsConfig, area: Area) => { const depth = depthOf(config, area); return depth === "diff_only" || depth === "detailed"; };
/** 差分だけ: quick, rerecord, estimated and shortcut entry first; fields other than name, time and quantity behind 「詳しく入力」. */
export const isDiffOnly = (config: SettingsConfig, area: Area) => depthOf(config, area) === "diff_only";
/** Core sections are always shown; another section is shown unless the person hid it. */
export const isManagementVisible = (config: SettingsConfig, section: ManagementSection | CoreSection) => !(config.hidden_management as readonly string[]).includes(section);

/**
 * Sets one area's depth and keeps visible_domains and the pins in step: 使わない removes the area from both and keeps
 * its last depth for when it is used again; another depth shows it (at the end of visible_domains, as the menu toggle did).
 */
export function withAreaDepth(config: SettingsConfig, area: Area, depth: RecordingDepth): SettingsConfig {
  if (depth === "off") return { ...config, visible_domains: config.visible_domains.filter(a => a !== area), pinned_domains: config.pinned_domains.filter(a => a !== area) };
  return { ...config, visible_domains: config.visible_domains.includes(area) ? config.visible_domains : [...config.visible_domains, area], recording_depth: { ...config.recording_depth, [area]: depth } };
}
/**
 * Depth presets the person picks explicitly; none is ever applied on its own. standard is how every configuration
 * behaves until then; recommended is the effort-saving proposal of #218.
 */
export const depthPresets = {
  standard: { food: "detailed", sleep: "detailed", exercise: "detailed", household: "detailed", chores: "detailed", wardrobe: "detailed", work: "detailed", learning: "detailed" },
  recommended: { food: "diff_only", sleep: "auto_only", exercise: "diff_only", household: "diff_only", chores: "diff_only", wardrobe: "off", work: "diff_only", learning: "diff_only" },
} as const satisfies Record<string, Record<Area, RecordingDepth>>;
export type DepthPreset = keyof typeof depthPresets;
/** A new configuration with every area at the preset's depth; order, other settings and the input are unchanged. */
export const applyDepthPreset = (config: SettingsConfig, preset: DepthPreset): SettingsConfig => areas.reduce((next, area) => withAreaDepth(next, area, depthPresets[preset][area]), config);

/** What one area's depth does to each place, for the preview before saving. form: how its entry form opens, or null when it has none in use. */
export interface AreaImpact { menu: boolean; home: boolean; quickAdd: boolean; form: "full" | "collapsed" | null }
export function areaImpact(config: SettingsConfig, area: Area): AreaImpact {
  const depth = depthOf(config, area);
  return { menu: depth !== "off", home: depth !== "off", quickAdd: showInQuickAdd(config, area), form: depth === "off" ? null : depth === "diff_only" ? "collapsed" : "full" };
}
