import { randomUUID as key } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyDepthPreset, areaImpact, areas, coreSections, defaultSettings, depthOf, depthPresets, isAreaVisible, isManagementVisible, managementSections,
  normalizeSettings, recordingDepths, settingsConfigSchema, standardDepths, withAreaDepth,
  type Area, type AreaImpact, type RecordingDepth, type SettingsConfig, type SettingsConfigInput,
} from "../../src/contracts/lp2-settings";
import { DepthDetails, DisplaySettingsContext, displaySettings } from "../../src/features/lp2/settings/SettingsContext";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { Lp2OwnedItemService } from "../../src/lp2/owned-items";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
import { Lp2ReviewSearchService } from "../../src/lp2/review-search";
import { Lp2SettingsService } from "../../src/lp2/settings";
import { EmbeddedLp2Store } from "../../src/lp2/store";

// #218 (#231 B08): 記録の深さ per area and hidden whole-life menu entries. A depth changes menus, Home, 「＋」 and how a
// form opens; it never changes records. A configuration of physical version 36 or earlier has neither key and keeps
// behaving as before; the effort-saving preset is used only when chosen.

/** The configuration as physical version 36 stored and exported it: the same keys without recording_depth and hidden_management. */
const legacyOf = (config: SettingsConfig): SettingsConfigInput => ({
  domain_order: config.domain_order, visible_domains: config.visible_domains, pinned_domains: config.pinned_domains,
  home_health: config.home_health, home_work: config.home_work, search_health: config.search_health, search_work: config.search_work,
  external_ai_health: config.external_ai_health, external_ai_work: config.external_ai_work,
});
const legacy = legacyOf({ ...defaultSettings(), domain_order: [...areas].reverse(), visible_domains: ["work", "food", "household", "sleep"], pinned_domains: ["work"], home_work: false });
const valid = (config: unknown) => settingsConfigSchema.safeParse(config).success;

/** What each depth does to each place, independent of the area. */
const expected: Record<RecordingDepth, AreaImpact & { diffOnly: boolean }> = {
  off: { menu: false, home: false, quickAdd: false, form: null, diffOnly: false },
  auto_only: { menu: true, home: true, quickAdd: false, form: "full", diffOnly: false },
  diff_only: { menu: true, home: true, quickAdd: true, form: "collapsed", diffOnly: true },
  detailed: { menu: true, home: true, quickAdd: true, form: "full", diffOnly: false },
};

describe("recording depth settings", () => {
  it("reads a physical version 36 configuration as every shown area 詳しく and nothing hidden, without changing it", () => {
    const before = structuredClone(legacy);
    const parsed = settingsConfigSchema.parse(legacy);
    expect(parsed).toEqual({ ...legacy, recording_depth: standardDepths(), hidden_management: [] });
    expect(normalizeSettings(legacy)).toEqual(parsed);
    expect(legacy).toEqual(before);
    expect(legacy).not.toHaveProperty("recording_depth");
    for (const area of areas) expect(depthOf(parsed, area)).toBe(legacy.visible_domains.includes(area) ? "detailed" : "off");
    // A version 37 configuration survives the JSON of an export unchanged, and normalizing it changes nothing.
    const current = applyDepthPreset({ ...defaultSettings(), hidden_management: ["goals", "products"] }, "recommended");
    expect(settingsConfigSchema.parse(JSON.parse(JSON.stringify(current)))).toEqual(current);
    expect(normalizeSettings(current)).toEqual(current);
  });

  it("keeps visible_domains and the pins in step with each area's depth", () => {
    const start: SettingsConfig = { ...defaultSettings(), pinned_domains: ["food", "wardrobe"] };
    const before = structuredClone(start);
    for (const area of areas) for (const depth of recordingDepths) {
      const next = withAreaDepth(start, area, depth);
      expect(depthOf(next, area)).toBe(depth);
      expect(next.visible_domains.includes(area)).toBe(depth !== "off");
      expect(isAreaVisible(next, area)).toBe(depth !== "off");
      expect(next.pinned_domains.every(pinned => next.visible_domains.includes(pinned))).toBe(true);
      expect(next.pinned_domains.includes(area)).toBe(depth !== "off" && start.pinned_domains.includes(area));
      expect(valid(next)).toBe(true);
      for (const other of areas.filter(a => a !== area)) expect(depthOf(next, other)).toBe("detailed");
    }
    expect(start).toEqual(before);
    // 使わない keeps the last depth: shown again, the area returns to it, at the end of the menu as the toggle did.
    const off = withAreaDepth(withAreaDepth(start, "food", "diff_only"), "food", "off");
    expect(off.recording_depth.food).toBe("diff_only");
    const back = withAreaDepth(off, "food", off.recording_depth.food);
    expect(depthOf(back, "food")).toBe("diff_only");
    expect(back.visible_domains.at(-1)).toBe("food");
    // 使わない is never stored as a depth, every area has exactly one, and a pin must stay visible.
    expect(valid({ ...start, recording_depth: { ...standardDepths(), food: "off" } })).toBe(false);
    const { food: _food, ...missing } = standardDepths();
    expect(valid({ ...start, recording_depth: missing })).toBe(false);
    expect(valid({ ...start, recording_depth: { ...standardDepths(), money: "detailed" } })).toBe(false);
    expect(valid({ ...start, visible_domains: start.visible_domains.filter(a => a !== "wardrobe") })).toBe(false);
  });

  it("applies a preset only when chosen and never changes the defaults", () => {
    const defaults = defaultSettings();
    expect(defaults.recording_depth).toEqual(standardDepths());
    expect(defaults.hidden_management).toEqual([]);
    for (const area of areas) expect(depthOf(defaults, area)).toBe("detailed");
    expect(depthPresets.standard).toEqual(standardDepths());
    expect(depthPresets.recommended).toEqual({ food: "diff_only", chores: "diff_only", exercise: "diff_only", work: "diff_only", learning: "diff_only", household: "diff_only", sleep: "auto_only", wardrobe: "off" });

    const base: SettingsConfig = { ...defaultSettings(), domain_order: [...areas].reverse(), pinned_domains: ["wardrobe", "food"], hidden_management: ["time"], home_work: false };
    const before = structuredClone(base);
    const recommended = applyDepthPreset(base, "recommended");
    for (const area of areas) expect(depthOf(recommended, area)).toBe(depthPresets.recommended[area]);
    expect(recommended).toMatchObject({ domain_order: base.domain_order, pinned_domains: ["food"], hidden_management: ["time"], home_work: false });
    expect(valid(recommended)).toBe(true);
    expect(base).toEqual(before);

    const standard = applyDepthPreset(recommended, "standard");
    for (const area of areas) expect(depthOf(standard, area)).toBe("detailed");
    expect(valid(standard)).toBe(true);
    applyDepthPreset(defaultSettings(), "recommended");
    expect(defaultSettings()).toEqual(defaults);
  });

  it("never hides ホーム, 記録, 確認待ち or 表示と許可", () => {
    const allHidden: SettingsConfig = { ...defaultSettings(), hidden_management: [...managementSections] };
    expect(valid(allHidden)).toBe(true);
    for (const core of coreSections) {
      expect(valid({ ...defaultSettings(), hidden_management: [core] })).toBe(false);
      expect(isManagementVisible(allHidden, core)).toBe(true);
      expect(displaySettings(allHidden).isManagementVisible(core)).toBe(true);
    }
    for (const section of managementSections) {
      expect(isManagementVisible(allHidden, section)).toBe(false);
      expect(isManagementVisible(defaultSettings(), section)).toBe(true);
    }
    expect(valid({ ...defaultSettings(), hidden_management: ["goals", "goals"] })).toBe(false);
    // Money, inventory and tasks have no depth and no switch.
    for (const fixed of ["money", "inventory", "tasks", "finance"]) expect(valid({ ...defaultSettings(), hidden_management: [fixed] })).toBe(false);
  });

  it("decides the menu, Home, 「＋」 and the form for all four depths", () => {
    for (const area of areas) for (const depth of recordingDepths) {
      const config = withAreaDepth(defaultSettings(), area, depth), bound = displaySettings(config);
      const { diffOnly, ...impact } = expected[depth];
      expect(areaImpact(config, area)).toEqual(impact);
      expect(bound.depthOf(area)).toBe(depth);
      expect(bound.isAreaVisible(area)).toBe(impact.menu);
      expect(bound.showInQuickAdd(area)).toBe(impact.quickAdd);
      expect(bound.isDiffOnly(area)).toBe(diffOnly);
      expect(bound.visible_domains).toEqual(config.visible_domains);
    }
    // The common 「＋」 keeps the entries without an area and those at 差分だけ or 詳しく.
    const bound = displaySettings(applyDepthPreset(defaultSettings(), "recommended"));
    const entries: { label: string; area?: Area }[] = [{ label: "活動" }, { label: "購入" }, { label: "食事", area: "food" }, { label: "睡眠・体調", area: "sleep" }, { label: "衣服・所有物", area: "wardrobe" }, { label: "メモ・日記" }];
    expect(entries.filter(entry => !entry.area || bound.showInQuickAdd(entry.area)).map(entry => entry.label)).toEqual(["活動", "購入", "食事", "メモ・日記"]);
  });

  it("puts a form's other fields behind 「詳しく入力」 only at 差分だけ, still rendering them", () => {
    const render = (depth: RecordingDepth | null) => {
      const form = createElement(DepthDetails, { area: "food" } as Parameters<typeof DepthDetails>[0], createElement("input", { name: "memo" }));
      return renderToStaticMarkup(depth ? createElement(DisplaySettingsContext.Provider, { value: displaySettings(withAreaDepth(defaultSettings(), "food", depth)) }, form) : form);
    };
    expect(render("diff_only")).toBe('<details class="lp2-stack" data-depth="food"><summary>詳しく入力</summary><input name="memo"/></details>');
    // A correction whose folded fields hold values starts open.
    const filled = createElement(DepthDetails, { area: "food", filled: true } as Parameters<typeof DepthDetails>[0], createElement("input", { name: "memo" }));
    expect(renderToStaticMarkup(createElement(DisplaySettingsContext.Provider, { value: displaySettings(withAreaDepth(defaultSettings(), "food", "diff_only")) }, filled)))
      .toBe('<details class="lp2-stack" data-depth="food" open=""><summary>詳しく入力</summary><input name="memo"/></details>');
    for (const depth of [null, "detailed", "auto_only"] as const) expect(render(depth)).toBe('<input name="memo"/>');
  });
});

describe("stored and exported settings across physical versions 36 and 37", () => {
  const store = new EmbeddedLp2Store(), settings = new Lp2SettingsService(store);
  beforeAll(() => store.initialize(), 120000);
  afterAll(() => store.close());
  const current = applyDepthPreset({ ...defaultSettings(), pinned_domains: ["work"], hidden_management: ["goals"] }, "recommended");

  it("checks the stored shape in the database as the app does", async () => {
    const owner = key();
    const check = async (config: unknown) => (await store.query<{ valid: boolean }>(owner, "SELECT lp2.valid_settings_config($1::jsonb) AS valid", [JSON.stringify(config)])).rows[0].valid;
    expect(await check(legacy)).toBe(true);
    expect(await check(current)).toBe(true);
    expect(await check({ ...legacy, hidden_management: [] })).toBe(true);
    expect(await check({ ...current, recording_depth: { ...current.recording_depth, food: "off" } })).toBe(false);
    const { sleep: _sleep, ...missing } = current.recording_depth;
    expect(await check({ ...current, recording_depth: missing })).toBe(false);
    expect(await check({ ...current, recording_depth: [] })).toBe(false);
    expect(await check({ ...current, hidden_management: ["home"] })).toBe(false);
    expect(await check({ ...current, hidden_management: ["goals", "goals"] })).toBe(false);
    expect(await check({ ...current, extra: true })).toBe(false);
  });

  it("keeps the stored depths and hidden sections when a save omits them, as a version 36 sender does", async () => {
    const owner = key();
    // The first save of the version 36 shape: nothing stored yet, so the configuration behaves as before (all 詳しく).
    const v36 = legacyOf(defaultSettings());
    await settings.save(owner, { operation_key: key(), expected_revision: 0, config: v36 });
    expect((await settings.get(owner)).config).toEqual({ ...v36, recording_depth: standardDepths(), hidden_management: [] });
    await settings.save(owner, { operation_key: key(), expected_revision: 1, config: current });
    expect(await settings.get(owner)).toMatchObject({ revision: 2, config: current });
    // The SC-HIDDEN-AREA save: wardrobe hidden through visible_domains, without recording_depth or hidden_management.
    const hide = legacyOf({ ...current, visible_domains: current.visible_domains.filter(area => area !== "wardrobe") });
    await settings.save(owner, { operation_key: key(), expected_revision: 2, config: hide });
    const after = await settings.get(owner);
    expect(after).toMatchObject({ revision: 3, config: { ...hide, recording_depth: current.recording_depth, hidden_management: ["goals"] } });
    const stored = (await store.query<{ config: SettingsConfig }>(owner, "SELECT config FROM lp2.owner_settings WHERE owner_id=$1", [owner])).rows[0].config;
    expect(stored.recording_depth).toEqual(current.recording_depth);
    expect(stored.hidden_management).toEqual(["goals"]);
    // Only one omitted key: the other one sent wins, the omitted one is kept.
    await settings.save(owner, { operation_key: key(), expected_revision: 3, config: { ...hide, hidden_management: [] } });
    expect((await settings.get(owner)).config).toMatchObject({ recording_depth: current.recording_depth, hidden_management: [] });
    await settings.save(owner, { operation_key: key(), expected_revision: 4, config: { ...hide, recording_depth: standardDepths() } });
    expect((await settings.get(owner)).config).toMatchObject({ recording_depth: standardDepths(), hidden_management: [] });
    // The optimistic revision check is unchanged: an old revision is refused whatever keys it omits.
    await expect(settings.save(owner, { operation_key: key(), expected_revision: 2, config: hide })).rejects.toMatchObject({ code: "settings_conflict" });
    expect((await settings.get(owner)).revision).toBe(5);
    // A malformed depth is still refused on the write path.
    await expect(settings.save(owner, { operation_key: key(), expected_revision: 5, config: { ...hide, recording_depth: { ...standardDepths(), food: "off" } } })).rejects.toBeDefined();
  }, 120000);

  it("ACC-15: hiding wardrobe and changing depths leaves records, search, export and every total as they were", async () => {
    const owner = key(), activities = new Lp2ActivityService(store), items = new Lp2OwnedItemService(store), search = new Lp2ReviewSearchService(store);
    const tag = key().slice(0, 8);
    const item = await items.createOwnedItem(owner, { operation_key: key(), name: `衣服-${tag}` });
    await activities.createActivity(owner, { operation_key: key(), title: `着替え-${tag}`, domains: ["wardrobe"], time: { kind: "interval", start: "2093-06-01T08:00+09:00", end: "2093-06-01T08:40+09:00", timezone: "Asia/Tokyo" } });
    await activities.createActivity(owner, { operation_key: key(), title: `散歩-${tag}`, domains: ["exercise", "wardrobe"], time: { kind: "duration", local_date: "2093-06-01", duration_minutes: 25 } });
    const period = { from: "2093-06-01", to: "2093-06-01", tz: "Asia/Tokyo" };
    const facts = async () => {
      const bundle = await exportLp2(store, owner);
      return {
        all: await activities.timeSummary(owner, period),
        wardrobe: await activities.timeSummary(owner, { ...period, domains: ["wardrobe"] }),
        exercise: await activities.timeSummary(owner, { ...period, domains: ["exercise"] }),
        search: (await search.search(owner, { q: tag, status: "all", limit: 50 })).items.map(row => row.id).sort(),
        exported: { items: JSON.stringify(bundle.tables).includes(`衣服-${tag}`), records: bundle.tables.records.filter(row => row.record_type !== "owner_settings").map(row => row.id).sort() },
      };
    };
    const shown = await facts();
    expect(shown.search).toContain(item.owned_item_id);
    expect(shown.exported.items).toBe(true);
    expect(shown.all.totals).toMatchObject({ interval_union_minutes: 40, duration_only_minutes: 25 });

    // 使わない for wardrobe, then every area 差分だけ, then the recommended preset, then back to 詳しく.
    let revision = 0;
    const saveConfig = async (config: SettingsConfig) => { await settings.save(owner, { operation_key: key(), expected_revision: revision, config }); revision++; };
    const hidden = withAreaDepth(defaultSettings(), "wardrobe", "off");
    for (const config of [hidden, areas.reduce((next, area) => withAreaDepth(next, area, "diff_only"), hidden), applyDepthPreset(defaultSettings(), "recommended"), withAreaDepth(hidden, "wardrobe", "detailed")]) {
      await saveConfig(config);
      expect(await facts()).toEqual(shown);
    }
    expect(isAreaVisible((await settings.get(owner)).config, "wardrobe")).toBe(true);
  }, 120000);

  it("reads a configuration stored before version 37 without rewriting it, and restores exports of both versions", async () => {
    const owner = key(), other = new EmbeddedLp2Store();
    await other.initialize();
    try {
      await settings.save(owner, { operation_key: key(), expected_revision: 0, config: current });
      expect((await settings.get(owner)).config).toEqual(current);
      const v37 = await exportLp2(store, owner);
      // The row as physical version 36 stored it.
      await store.transact(owner, tx => tx.query("UPDATE lp2.owner_settings SET config=config-'recording_depth'-'hidden_management' WHERE owner_id=$1", [owner]));
      const asBefore = { ...legacyOf(current), recording_depth: standardDepths(), hidden_management: [] };
      expect(await settings.get(owner)).toMatchObject({ revision: 1, config: asBefore });
      const stored = (await store.query<{ config: object }>(owner, "SELECT config FROM lp2.owner_settings WHERE owner_id=$1", [owner])).rows[0].config;
      expect(stored).toEqual(legacyOf(current));
      const v36 = await exportLp2(store, owner);
      v36.tables.owner_settings[0].config = legacyOf(current) as SettingsConfig;

      await restoreLp2(other, "restored-36", JSON.parse(JSON.stringify(v36)), owner);
      expect(await new Lp2SettingsService(other).get("restored-36")).toMatchObject({ revision: 1, config: asBefore });
      await restoreLp2(other, "restored-37", JSON.parse(JSON.stringify(v37)), owner);
      expect(await new Lp2SettingsService(other).get("restored-37")).toMatchObject({ revision: 1, config: current });
    } finally { await other.close(); }
  }, 120000);
});
