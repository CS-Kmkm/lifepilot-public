import { randomUUID as key } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { defaultSettings } from "../../src/contracts/lp2-settings";
import { Lp2SettingsService } from "../../src/lp2/settings";
import { EmbeddedLp2Store } from "../../src/lp2/store";
import { Lp2ActivityService } from "../../src/lp2/activity";
import { Lp2ReviewSearchService } from "../../src/lp2/review-search";
import { Lp2TimelineService } from "../../src/lp2/timeline";
import { exportLp2, restoreLp2 } from "../../src/lp2/recovery";
const store = new EmbeddedLp2Store(), settings = new Lp2SettingsService(store);
beforeAll(() => store.initialize(), 120000);
afterAll(() => store.close());
it("keeps defaults read-only, separates owners, and serializes first-write/replay/stale updates", async () => {
  const owner = key(), input = { operation_key: key(), expected_revision: 0, config: { ...defaultSettings(), pinned_domains: ["work"], external_ai_work: true, home_work: false } };
  expect(await settings.get(owner)).toEqual({ id: null, revision: 0, config: defaultSettings() });
  expect((await store.query(owner, "SELECT owner_id FROM lp2.owner_scopes WHERE owner_id=$1", [owner])).rows).toHaveLength(0);
  const saved = await settings.save(owner, input);
  expect(await settings.save(owner, input)).toEqual(saved);
  expect((await settings.get(owner)).config).toMatchObject({ home_work: false, search_work: true, external_ai_work: true });
  await expect(settings.save(owner, { ...input, operation_key: key() })).rejects.toMatchObject({ code: "settings_conflict" });
  expect((await settings.get(key())).revision).toBe(0);
  const competing = await Promise.allSettled([1,2].map(() => settings.save(owner, { ...input, operation_key: key(), expected_revision: 1 })));
  expect(competing.filter(r => r.status === 'fulfilled')).toHaveLength(1);
});
it("rejects duplicates, >2 pins, invisible pins and invalid domain order without partial writes", async () => {
  const owner = key();
  for (const config of [{...defaultSettings(),pinned_domains:['work','food','sleep']},{...defaultSettings(),pinned_domains:['work','work']},{...defaultSettings(),visible_domains:[],pinned_domains:['work']},{...defaultSettings(),domain_order:['work']}]) {
    await expect(settings.save(owner, { operation_key: key(), expected_revision: 0, config })).rejects.toMatchObject({ code: 'invalid_input' });
  }
  expect((await settings.get(owner)).revision).toBe(0);
});
it("treats chores as its own area: after household by default, pinnable and visible while household is hidden", async () => {
  const owner = key();
  expect(defaultSettings().domain_order).toEqual(["food", "sleep", "exercise", "household", "chores", "wardrobe", "work", "learning"]);
  expect(defaultSettings().visible_domains).toEqual(defaultSettings().domain_order);
  const config = { ...defaultSettings(), visible_domains: defaultSettings().visible_domains.filter(area => area !== "household"), pinned_domains: ["chores" as const] };
  await settings.save(owner, { operation_key: key(), expected_revision: 0, config });
  expect((await settings.get(owner)).config).toEqual(config);
  for (const invalid of [{ ...defaultSettings(), domain_order: defaultSettings().domain_order.filter(area => area !== "chores") }, { ...config, pinned_domains: ["household"] }]) {
    await expect(settings.save(owner, { operation_key: key(), expected_revision: 1, config: invalid })).rejects.toMatchObject({ code: "invalid_input" });
  }
});
it("filters mixed sensitive records before search/Home pagination; AI/display flags and facts stay independent", async () => {
  const owner = key(), activity = new Lp2ActivityService(store), search = new Lp2ReviewSearchService(store), timeline = new Lp2TimelineService(store), date = '2026-10-20';
  for (const domains of [['work'],['sleep'],['work','learning'],['learning'],[]]) await activity.createActivity(owner,{operation_key:key(),title:'display settings',domains,time:{kind:'duration',local_date:date,duration_minutes:15}});
  await settings.save(owner, { operation_key:key(),expected_revision:0,config:{...defaultSettings(),home_work:false,home_health:false,search_work:false,search_health:false,external_ai_work:true,external_ai_health:true} });
  const result = await search.search(owner,{q:'display settings',limit:2});
  expect(result.items).toHaveLength(2); expect(result.has_more).toBe(false);
  expect(result.items.every(r=>!r.domains.some(d=>['work','sleep'].includes(d)))).toBe(true);
  const query={from:date,to:date,tz:'Asia/Tokyo',limit:2};
  expect((await timeline.timeline(owner,query,'home')).has_more).toBe(false);
  expect((await timeline.timeline(owner,query)).has_more).toBe(true);
  expect((await activity.timeSummary(owner,{from:date,to:date,tz:'Asia/Tokyo'})).totals.recorded_count).toBe(5);
});
it("exports to an independent fresh DB with display/order retained and external AI permission disabled", async () => {
  const owner = key(), other = new EmbeddedLp2Store(); await other.initialize();
  try {
    const config={...defaultSettings(),home_health:false,search_work:false,external_ai_health:true,external_ai_work:true,pinned_domains:['learning' as const]};
    await settings.save(owner,{operation_key:key(),expected_revision:0,config});
    const bundle=await exportLp2(store,owner); await restoreLp2(other,'restored-owner',bundle,owner);
    expect(await new Lp2SettingsService(other).get('restored-owner')).toMatchObject({revision:1,config:{...config,external_ai_health:false,external_ai_work:false}});
    await expect(restoreLp2(other,'restored-owner',bundle,owner)).rejects.toMatchObject({code:'restore_target_not_empty'});
    const invalid=structuredClone(bundle); invalid.tables.owner_settings[0].config.pinned_domains=['work','work'];
    await expect(restoreLp2(other,'invalid-owner',invalid,owner)).rejects.toMatchObject({code:'invalid_recovery_bundle'});
  } finally { await other.close(); }
});
