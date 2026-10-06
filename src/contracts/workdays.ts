import type { Meal } from "./lifestyle";

export const workModes = { unknown: "不明", office: "出社", home: "在宅", off: "休日" } as const;
export const lunchPreferences = { unknown: "不明", packed: "弁当を用意", home: "家で昼食", out: "外で昼食", skip: "昼食なし" } as const;
export const lunchSources = { unknown: "不明", home: "自炊", restaurant: "外食", convenience: "購入した調理済み食品", other: "その他" } as const;
export type WorkMode = keyof typeof workModes;
export type LunchPreference = keyof typeof lunchPreferences;
export type LunchSource = Meal["source"] | "unknown";
export interface WorkdayContext { mode: WorkMode; lunch: LunchPreference; source: LunchSource; }
export interface WorkSchedule { weekdays: Record<string, WorkdayContext>; overrides: { date: string; context: WorkdayContext }[]; }
export interface WorkdayCondition { mode: WorkMode | null; lunch: LunchPreference | null; source: LunchSource | null; }
export const unknownWorkday = (): WorkdayContext => ({ mode: "unknown", lunch: "unknown", source: "unknown" });
export const emptyWorkSchedule = (): WorkSchedule => ({ weekdays: {}, overrides: [] });
