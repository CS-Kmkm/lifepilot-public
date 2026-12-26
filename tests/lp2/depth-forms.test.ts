import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { defaultSettings, withAreaDepth, type Area, type RecordingDepth } from "../../src/contracts/lp2-settings";
import { DisplaySettingsContext, displaySettings } from "../../src/features/lp2/settings/SettingsContext";

// The real entry forms of every area, rendered at each depth (#218, #231 B08 「差分入力欄減少を確認」). At 差分だけ the
// fields other than name, time and quantity go behind 「詳しく入力」: fewer fields are open, none is removed, and every
// other depth renders the form exactly as 詳しく does.
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams("from=2093-06-01&to=2093-06-01&tz=Asia%2FTokyo"),
  usePathname: () => "/domains/food",
  useRouter: () => ({ push() {}, replace() {}, back() {}, refresh() {}, prefetch() {} }),
}));

const { FoodEditor } = await import("../../src/features/lp2/food/FoodView");
const { emptyFood, blankStock } = await import("../../src/features/lp2/food/model");
const { SleepForm, MeasurementForm } = await import("../../src/features/lp2/health/HealthForms");
const { emptySleepDraft, emptyMeasurementDraft } = await import("../../src/features/lp2/health/healthModel");
const { EntryForm } = await import("../../src/features/lp2/exercise/EntryForm");
const { emptyItem } = await import("../../src/features/lp2/exercise/exerciseApi");
const { emptyTimeDraft, emptyEntryDraft } = await import("../../src/features/lp2/drafts");
const { ChoreFields } = await import("../../src/features/lp2/household/parts");
const { emptyChoreDraft } = await import("../../src/features/lp2/household/model");
const { ItemFields, WearFields, CareFields } = await import("../../src/features/lp2/wardrobe/forms");
const { emptyItemDraft, emptyWearDraft, emptyCareDraft } = await import("../../src/features/lp2/wardrobe/model");
const { ActivityRecordFields } = await import("../../src/features/lp2/work-learning/forms");
const { RecordForm } = await import("../../src/features/lp2/RecordForm");

const day = "2093-06-01", tz = "Asia/Tokyo", now = new Date("2093-06-01T03:00:00Z"), noop = () => {};
const voidElements = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

/**
 * The form fields a person sees without opening anything: inputs (a radio group counts once), selects and textareas
 * outside a closed <details> and outside a hidden element. total counts them all, wherever they are.
 */
export function fieldCounts(html: string) {
  const stack: boolean[] = [];
  const open = new Set<string>(), all = new Set<string>();
  let serial = 0;
  for (const match of html.matchAll(/<(\/?)([a-zA-Z0-9]+)([^>]*?)(\/?)>/g)) {
    const [, closing, rawTag, attrs, selfClosing] = match, tag = rawTag.toLowerCase();
    if (closing) { if (!voidElements.has(tag)) stack.pop(); continue; }
    const control = tag === "select" || tag === "textarea" || (tag === "input" && !/\btype="hidden"/.test(attrs));
    if (control) {
      const radio = /\btype="radio"/.test(attrs) && /\bname="([^"]*)"/.exec(attrs);
      const key = radio ? `radio:${radio[1]}` : `field:${serial++}`;
      all.add(key);
      if (!stack.includes(true)) open.add(key);
    }
    if (voidElements.has(tag) || selfClosing) continue;
    stack.push((tag === "details" && !/\bopen=""/.test(attrs)) || /\bhidden=""/.test(attrs));
  }
  return { open: open.size, total: all.size };
}

const at = (area: Area, depth: RecordingDepth, form: ReactElement) =>
  renderToStaticMarkup(createElement(DisplaySettingsContext.Provider, { value: displaySettings(withAreaDepth(defaultSettings(), area, depth)) }, form));

/** One real entry form per area (two where an area has two), as the area's screen opens it. */
/** marker: where the folded fields go, by default the 「詳しく入力」 of DepthDetails; folded: labels that stay before it. */
const forms: { name: string; area: Area; form: () => ReactElement; folded: string[]; marker?: string }[] = [
  { name: "食事（調理・摂取）", area: "food", folded: ["食事・料理の名前", "日付"], form: () => createElement(FoodEditor, {
    initial: { ...emptyFood(day, "cooking"), ingredients: [blankStock()], items: [{ ...blankStock(), kind: "stock" as const }] }, basis: [], link: (id: string) => id, close: noop, onDone: noop }) },
  { name: "睡眠", area: "sleep", folded: ["睡眠の日付"], form: () => createElement(SleepForm, { id: "sleep-new", initial: emptySleepDraft(day, tz), submitLabel: "睡眠を保存", locked: false, onSubmit: noop }) },
  { name: "体調・計測", area: "sleep", folded: ["測った日"], form: () => createElement(MeasurementForm, { id: "measure-new", initial: emptyMeasurementDraft(day, tz), submitLabel: "計測を保存", locked: false, onSubmit: noop }) },
  { name: "運動", area: "exercise", folded: ["内容"], form: () => createElement(EntryForm, { id: "session-create", kind: "session", mode: "create", locked: false, busy: false, submitLabel: "実績を保存", onSubmit: noop, cancelLabel: "やめる", onCancel: noop,
    initial: { title: "", note: "", source: "items", menu: null, items: [emptyItem()], time: emptyTimeDraft("duration", day, tz), domains: ["exercise"] } }) },
  { name: "家事", area: "chores", folded: ["家事の名前"], form: () => createElement(ChoreFields, { id: "chore-create", draft: emptyChoreDraft(day, tz), onChange: noop, errors: {}, locked: false, retained: new Set<string>(),
    options: [{ mode: "keep", label: "繰返しなし", hint: "" }, { mode: "replace", label: "繰返しを作る", hint: "" }] }) },
  // The item form already keeps its optional fields behind its own 「詳しく入力する（任意）」; 差分だけ adds the kind to it.
  { name: "衣服・所有物（登録）", area: "wardrobe", folded: ["名前"], marker: 'data-testid="item-create-details"', form: () => createElement(ItemFields, { id: "item-create", draft: emptyItemDraft(), set: noop, errors: {}, locked: false, stored: null, tz, now, initiallyOpen: false }) },
  { name: "衣服（着用）", area: "wardrobe", folded: ["着用日"], form: () => createElement(WearFields, { id: "wear-create", draft: emptyWearDraft(day, tz), set: noop, errors: {}, locked: false, tz, correcting: false }) },
  { name: "衣服（手入れ）", area: "wardrobe", folded: ["実施日"], form: () => createElement(CareFields, { id: "care-create", draft: emptyCareDraft(day, tz), set: noop, errors: {}, locked: false, tz, now, priorItem: null }) },
  { name: "仕事（活動）", area: "work", folded: ["活動のタイトル"], form: () => createElement(ActivityRecordFields, { id: "work-activity", family: "work", record: { title: "", time: emptyTimeDraft("duration", day, tz), domains: ["work"] }, onChange: noop, errors: {} }) },
  { name: "学習（活動）", area: "learning", folded: ["活動のタイトル"], form: () => createElement(ActivityRecordFields, { id: "learning-activity", family: "learning", record: { title: "", time: emptyTimeDraft("duration", day, tz), domains: ["learning"] }, onChange: noop, errors: {} }) },
  { name: "活動（領域を選んで開いた汎用の入力）", area: "household", folded: ["内容"], form: () => createElement(RecordForm, { id: "activity", initial: { title: "", time: emptyEntryDraft(day, tz), domains: ["household"] }, variant: "activity",
    titleLabel: "内容", submitLabel: "記録を保存", locked: false, onSubmit: noop, depthArea: "household" }) },
];

describe("差分だけ folds the real entry forms", () => {
  const counts: Record<string, { detailed: number; diff_only: number; total: number }> = {};

  for (const entry of forms) it(`${entry.name}: fewer open fields at 差分だけ, the same fields in the form, 詳しく unchanged elsewhere`, () => {
    const detailedHtml = at(entry.area, "detailed", entry.form()), diffHtml = at(entry.area, "diff_only", entry.form());
    const detailed = fieldCounts(detailedHtml), diff = fieldCounts(diffHtml);
    counts[entry.name] = { detailed: detailed.open, diff_only: diff.open, total: detailed.total };
    expect(diff.open).toBeLessThan(detailed.open);
    // Folded, not removed: every field is still rendered and sent with the form.
    expect(diff.total).toBe(detailed.total);
    const marker = entry.marker ?? `data-depth="${entry.area}"`;
    expect(diffHtml).toContain(marker);
    if (!entry.marker) expect(diffHtml).toContain("<summary>詳しく入力</summary>");
    // Name, time and quantity stay open, before the folded fields.
    for (const label of entry.folded) expect(diffHtml.slice(0, diffHtml.indexOf(marker))).toContain(label);
    // 自動取得だけ keeps the area's own screen fully manual, and the depth of another area changes nothing.
    expect(at(entry.area, "auto_only", entry.form())).toBe(detailedHtml);
    const other: Area = entry.area === "food" ? "sleep" : "food";
    expect(at(other, "diff_only", entry.form())).toBe(detailedHtml);
    expect(renderToStaticMarkup(entry.form())).toBe(detailedHtml);
  });

  it("records the open field counts per area", () => {
    // Printed for the #231 record; the per-form tests above assert the reduction itself.
    console.info("depth field counts (open at 詳しく → open at 差分だけ / all fields)", JSON.stringify(counts));
    expect(Object.keys(counts)).toHaveLength(forms.length);
  });

  it("does not fold the generic activity form opened without one area", () => {
    const form = () => createElement(RecordForm, { id: "activity", initial: { title: "", time: emptyEntryDraft(day, tz), domains: [] }, variant: "activity", titleLabel: "内容", submitLabel: "記録を保存", locked: false, onSubmit: noop });
    for (const area of ["food", "household", "work"] as const) expect(at(area, "diff_only", form())).toBe(renderToStaticMarkup(form()));
  });

  it("counts fields the way a person sees them", () => {
    expect(fieldCounts('<form><input name="a"/><input type="hidden" name="b"/><input type="radio" name="r"/><input type="radio" name="r"/><select></select></form>')).toEqual({ open: 3, total: 3 });
    expect(fieldCounts('<details><summary>x</summary><textarea></textarea><details open=""><input/></details></details><input/>')).toEqual({ open: 1, total: 3 });
    expect(fieldCounts('<details open=""><input/></details><div hidden=""><input/></div>')).toEqual({ open: 1, total: 2 });
  });
});
