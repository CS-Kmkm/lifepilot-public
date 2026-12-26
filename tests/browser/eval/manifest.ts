// Route / state / viewport manifest of the UI capture suite (#229 A04). Routes are the screens of
// docs/refactoring/screen-inventory-20261103.md (sections 2.1-2.3) plus record details opened from seeded records.

// text-200: approximation (root font-size 200%). text-200-setting (#240): the browser's text-size setting, Chromium's
// default font sizes doubled through CDP Page.setFontSizes. Both are kept and labelled apart.
export type State = "empty" | "normal" | "many" | "semi-synthetic" | "loading" | "error" | "text-200" | "text-200-setting";
export type DataKind = "synthetic" | "semi-synthetic";
// Captures of routes without a date range on the seeded server show every scenario at once: series "mixed".
export type Viewport = { width: number; height: number };

const size = (width: number): Viewport => ({ width, height: width >= 1024 ? 900 : width >= 768 ? 1024 : 800 });
/** Main flows at every width the revision names; the other screens at 360 and 1440. */
export const MAIN_VIEWPORTS = [320, 360, 390, 768, 1440].map(size);
export const OTHER_VIEWPORTS = [360, 1440].map(size);

export type Route = {
  id: string; path: string; title: string;
  /** Main flows get every viewport and the keyboard pass. */
  main?: boolean;
  /** The route reads from/to/tz (the shell carries them across screens). */
  dated?: boolean;
  /** The route reads one day as date/tz instead of from/to/tz (/day-close). */
  singleDay?: boolean;
  /** Extra states besides empty and normal. */
  states?: State[];
};

export const ROUTES: Route[] = [
  { id: "home", path: "/home", title: "今日", main: true, dated: true, states: ["many", "semi-synthetic", "loading", "error", "text-200", "text-200-setting"] },
  { id: "record-new", path: "/records/new", title: "活動を記録", main: true, states: ["text-200", "text-200-setting"] },
  { id: "plan-new", path: "/records/new?mode=plan", title: "予定を作る" },
  { id: "purchase-new", path: "/records/purchase/new", title: "購入を記録", main: true, states: ["text-200", "text-200-setting"] },
  { id: "records", path: "/records", title: "記録の履歴", main: true, dated: true, states: ["many", "error", "text-200", "text-200-setting"] },
  { id: "review-queue", path: "/records/review", title: "確認待ち" },
  { id: "capture", path: "/capture", title: "取り込み" },
  { id: "settings", path: "/settings", title: "設定" },
  { id: "connections", path: "/settings/connections", title: "取得元と許可" },
  { id: "search", path: "/search", title: "検索" },
  { id: "review", path: "/review", title: "振り返り", dated: true },
  { id: "calendar", path: "/manage/calendar", title: "予定と記録", main: true, dated: true, states: ["many", "semi-synthetic", "error", "text-200", "text-200-setting"] },
  { id: "time", path: "/manage/time", title: "時間", dated: true, states: ["many"] },
  { id: "money", path: "/manage/money", title: "お金", dated: true },
  { id: "inventory", path: "/manage/inventory", title: "在庫" },
  { id: "products", path: "/manage/products", title: "品目の整理" },
  { id: "tasks", path: "/manage/tasks", title: "タスク" },
  { id: "routines", path: "/manage/tasks?tab=routines", title: "習慣" },
  { id: "goals", path: "/manage/goals", title: "目標" },
  { id: "procedures", path: "/manage/procedures", title: "手続き" },
  { id: "contexts", path: "/manage/contexts", title: "文脈" },
  // #231 B10: the day close (one day as ?date=, today and the 7 days before it closable).
  { id: "day-close", path: "/day-close", title: "1日の締め", main: true, dated: true, singleDay: true, states: ["error", "text-200", "text-200-setting"] },
  { id: "food", path: "/domains/food", title: "食事", main: true, dated: true, states: ["error", "text-200", "text-200-setting"] },
  { id: "sleep", path: "/domains/sleep", title: "睡眠", dated: true },
  { id: "exercise", path: "/domains/exercise", title: "運動", dated: true },
  { id: "work", path: "/domains/work", title: "仕事", dated: true },
  { id: "learning", path: "/domains/learning", title: "学習", dated: true, states: ["many"] },
  { id: "household", path: "/domains/household", title: "日用品", dated: true },
  { id: "chores", path: "/domains/chores", title: "家事" },
  { id: "wardrobe", path: "/domains/wardrobe", title: "衣服" },
];

/** Record details opened from seeded records (normal state only; there is no empty state of a record). */
export const DETAILS = ["activity", "purchase", "task", "sleep"] as const;

/**
 * Which seeded scenario each state shows. The windows come from the scenario fixtures (scenarios/fixtures/SC-*.json of
 * the run), so a change of the catalog moves the captures with it.
 */
export const STATE_SCENARIO: Partial<Record<State, string>> = {
  normal: "SC-DAY-ALL-AREAS", "text-200": "SC-DAY-ALL-AREAS", "text-200-setting": "SC-DAY-ALL-AREAS", loading: "SC-DAY-ALL-AREAS", error: "SC-DAY-ALL-AREAS",
  "semi-synthetic": "SC-ATUS-DAYS",
};
/**
 * The many state of dated routes: the dense day for timelines, the 91-day learning range for ranges. Undated routes
 * (inventory, products) already show every seeded record in their normal (mixed) capture, so they have no many state.
 */
export const MANY_SCENARIO: Record<string, { scenario: string; days: number }> = {
  home: { scenario: "SC-DENSE-DAY", days: 1 }, records: { scenario: "SC-DENSE-DAY", days: 1 }, calendar: { scenario: "SC-DENSE-DAY", days: 1 },
  time: { scenario: "SC-MONTHS-LEARNING", days: 91 }, learning: { scenario: "SC-MONTHS-LEARNING", days: 91 },
};

/** The path of a dated route showing from..to in a time zone (a single-day route shows `from`). */
export const datedPath = (route: Route, from: string, to: string, zone: string) => {
  const join = route.path.includes("?") ? "&" : "?";
  return route.singleDay ? `${route.path}${join}date=${from}&tz=${encodeURIComponent(zone)}` : `${route.path}${join}from=${from}&to=${to}&tz=${encodeURIComponent(zone)}`;
};

export const viewportsOf = (route: Route, state: State): Viewport[] => {
  if (state === "text-200") return [size(360)];
  if (state === "text-200-setting") return [size(360), size(1440)];
  if (state === "loading" || state === "error") return [size(360), size(1440)];
  return route.main ? MAIN_VIEWPORTS : OTHER_VIEWPORTS;
};
