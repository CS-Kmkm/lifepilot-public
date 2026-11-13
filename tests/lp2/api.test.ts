import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EmbeddedLp2Store } from "@/lp2/store";
import { Lp2Service } from "@/lp2/service";
import { Lp2ActivityService } from "@/lp2/activity";
import { Lp2ScheduleService } from "@/lp2/schedule";
import { createSession } from "@/platform/auth/session";

const context = vi.hoisted(() => ({ cookie: undefined as string | undefined, runtime: undefined as unknown }));
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => context.cookie ? { value: context.cookie } : undefined }) }));
vi.mock('@/lp2/runtime', () => ({ getLp2Runtime: async () => context.runtime }));
import { POST } from "@/app/api/lp2/commands/route";
import { GET as summary } from "@/app/api/lp2/summary/route";
import { GET as exportRoute } from "@/app/api/lp2/export/route";
import { POST as restoreRoute } from "@/app/api/lp2/restore/route";
import { GET as purchaseRoute } from "@/app/api/lp2/purchases/route";
import { GET as operationRoute } from "@/app/api/lp2/operations/route";
import { GET as activityRoute } from "@/app/api/lp2/activities/route";
import { GET as timeSummaryRoute } from "@/app/api/lp2/time-summary/route";
import { GET as scheduleRoute } from "@/app/api/lp2/schedules/route";

const store = new EmbeddedLp2Store();
const owner = 'lifepilot-owner';
const config = { password: 'synthetic-local', secret: 'synthetic-lp2-session-'.repeat(3), localDevelopment: true };
function request(path: string, body: unknown, origin = 'http://localhost:3000') {
  return new Request(`http://localhost:3000/api/lp2/${path}`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
}
beforeEach(async () => {
  vi.stubEnv('LIFEPILOT_PASSWORD', config.password);
  vi.stubEnv('LIFEPILOT_SESSION_SECRET', config.secret);
  context.cookie = createSession(config);
  await store.initialize();
  context.runtime = { store, service: new Lp2Service(store), activities: new Lp2ActivityService(store), schedules: new Lp2ScheduleService(store) };
});
afterAll(async () => { vi.unstubAllEnvs(); await store.close(); });
describe('LP2 authenticated route to normalized database', () => {
  it('refuses missing auth, foreign origin and forged owner before persistence', async () => {
    context.cookie = undefined;
    expect((await POST(request('commands', {kind:'purchase.create',payload:{}}))).status).toBe(401);
    context.cookie = createSession(config);
    expect((await POST(request('commands', {}, 'https://foreign.example'))).status).toBe(403);
    expect((await POST(request('commands', {kind:'purchase.create',payload:{},owner:'other'}))).status).toBe(422);
    expect((await POST(request('commands',{kind:'purchase.create',payload:{operation_key:randomUUID(),title:'invalid\u0000title',purchased_on:null,lines:[{name:'合成',unit:'個',product_kind:'material',quantity:null,amount:0,domains:[]}]}}))).status).toBe(422);
    expect((await store.query(owner, 'SELECT id FROM lp2.purchases WHERE owner_id=$1',[owner])).rows).toHaveLength(0);
    // Reads of an owner without data answer empty through the snapshot path and never create its scope.
    expect((await (await summary(new Request('http://localhost:3000/api/lp2/summary'))).json()).total).toBe(0);
    expect((await (await exportRoute(new Request('http://localhost:3000/api/lp2/export'))).json()).tables.records).toEqual([]);
    expect((await timeSummaryRoute(new Request('http://localhost:3000/api/lp2/time-summary?from=2026-10-14&to=2026-10-14&tz=UTC'))).status).toBe(200);
    expect((await operationRoute(new Request(`http://localhost:3000/api/lp2/operations?key=${randomUUID()}`))).status).toBe(404);
    expect((await store.query(owner, 'SELECT owner_id FROM lp2.owner_scopes WHERE owner_id=$1',[owner])).rows).toHaveLength(0);
  });
  it('creates and replays mixed purchase through HTTP then exports; rejects nonempty restore', async () => {
    const payload = { operation_key: randomUUID(), title:'合成購入', purchased_on:'2026-10-14', lines:[
      { name:'合成食材',unit:'個',product_kind:'material',quantity:1,amount:800,domains:['food'] },
      { name:'合成洗剤',unit:'本',product_kind:'material',quantity:1,amount:200,domains:['household'] },
    ] };
    const first = await POST(request('commands',{kind:'purchase.create',payload}));
    expect(first.status).toBe(200);
    const result = await first.json();
    const details=await (await purchaseRoute(new Request(`http://localhost:3000/api/lp2/purchases?id=${result.purchase_id}`))).json();
    expect(details.purchase.purchased_on).toBe('2026-10-14');
    expect(JSON.stringify(details)).not.toContain('"owner_id"');
    expect(await (await operationRoute(new Request(`http://localhost:3000/api/lp2/operations?key=${payload.operation_key}`))).json()).toEqual(result);
    expect(await (await POST(request('commands',{kind:'purchase.create',payload}))).json()).toEqual(result);
    const aggregate = await summary(new Request('http://localhost:3000/api/lp2/summary'));
    expect(aggregate.status).toBe(200);
    const bundle = await (await exportRoute(new Request('http://localhost:3000/api/lp2/export'))).json();
    expect(bundle.schema_version).toBe(30);
    expect((await restoreRoute(request('restore',{bundle,confirmed_source_owner:owner}))).status).toBe(409);
    expect((await store.query(owner,'SELECT id FROM lp2.transactions WHERE owner_id=$1',[owner])).rows).toHaveLength(1);
    const target = new EmbeddedLp2Store();
    try {
      await target.initialize(); context.runtime={store:target,service:new Lp2Service(target),activities:new Lp2ActivityService(target),schedules:new Lp2ScheduleService(target)};
      const restored=await restoreRoute(request('restore',{bundle,confirmed_source_owner:owner}));
      expect(restored.status).toBe(200);
      const restoredDetails=await (await purchaseRoute(new Request(`http://localhost:3000/api/lp2/purchases?id=${result.purchase_id}`))).json();
      expect(restoredDetails.purchase.id).toBe(result.purchase_id);
      expect(restoredDetails.purchase.purchased_on).toBe('2026-10-14');
      expect((await (await summary(new Request('http://localhost:3000/api/lp2/summary'))).json()).total).toBe(1000);
    } finally { await target.close(); context.runtime={store,service:new Lp2Service(store),activities:new Lp2ActivityService(store),schedules:new Lp2ScheduleService(store)}; }
    const householdLine=details.lines.find((l:{domains:string[]})=>l.domains.includes('household'));
    const allocation=details.allocations.find((a:{purchase_line_id:string})=>a.purchase_line_id===householdLine.id);
    const refunded=await POST(request('commands',{kind:'transaction.refund',payload:{operation_key:randomUUID(),transaction_id:result.transaction_id,amount:200,expected_revisions:details.refs,allocations:[{allocation_id:allocation.id,amount:200}]}}));
    expect(refunded.status).toBe(200);
    const afterRefund=await (await summary(new Request('http://localhost:3000/api/lp2/summary'))).json();
    expect(afterRefund.total).toBe(800); expect(afterRefund.by_domain.food).toBe(800); expect(afterRefund.by_domain.household).toBe(0);
    expect((await POST(request('commands',{kind:'purchase.cancel',payload:{operation_key:randomUUID(),purchase_id:result.purchase_id,expected_revisions:details.refs}}))).status).toBe(409);
  }, 20000); // Includes initializing a second full-family embedded store for HTTP restore.
  it('records, summarizes, corrects and cancels an Activity through authenticated HTTP', async () => {
    const summaryUrl = (query: string) => new Request(`http://localhost:3000/api/lp2/time-summary?${query}`);
    const payload = { operation_key: randomUUID(), title: '散歩しながら学習', time: { kind: 'interval', start: '2026-10-14T20:00:00+09:00', end: '2026-10-14T20:30:00+09:00', timezone: 'Asia/Tokyo' }, domains: ['exercise', 'learning'] };
    const created = await POST(request('commands', { kind: 'activity.create', payload }));
    expect(created.status).toBe(200);
    const result = await created.json();
    expect(await (await POST(request('commands', { kind: 'activity.create', payload }))).json()).toEqual(result);
    expect(await (await operationRoute(new Request(`http://localhost:3000/api/lp2/operations?key=${payload.operation_key}`))).json()).toEqual(result);
    const minutes = { operation_key: randomUUID(), title: '時刻不明の運動', time: { kind: 'duration', local_date: '2026-10-14', duration_minutes: 20 }, domains: ['exercise'] };
    expect((await POST(request('commands', { kind: 'activity.create', payload: minutes }))).status).toBe(200);
    const detail = await activityRoute(new Request(`http://localhost:3000/api/lp2/activities?id=${result.activity_id}`));
    expect(detail.status).toBe(200);
    const body = await detail.json();
    expect(body.activity.time).toEqual({ kind: 'interval', start: '2026-10-14T20:00:00+09:00', end: '2026-10-14T20:30:00+09:00', timezone: 'Asia/Tokyo', minutes: 30 });
    expect(JSON.stringify(body)).not.toContain('owner_id');
    const summary = await timeSummaryRoute(summaryUrl('from=2026-10-14&to=2026-10-14&tz=Asia%2FTokyo'));
    expect(summary.status).toBe(200);
    expect((await summary.json()).totals).toMatchObject({ interval_union_minutes: 30, interval_domain_minutes: { exercise: 30, learning: 30 }, duration_only_minutes: 20 });
    const filtered = await (await timeSummaryRoute(summaryUrl('from=2026-10-14&to=2026-10-14&tz=Asia%2FTokyo&domains=learning'))).json();
    expect(filtered.totals).toMatchObject({ recorded_count: 1, interval_domain_minutes: { learning: 30 }, duration_only_minutes: 0 });
    for (const query of ['from=2026-10-14&to=2026-10-14', 'from=2026-10-14&to=2026-10-14&tz=Asia%2FTokyo&domains=', 'from=2026-10-14&to=2026-10-14&tz=Asia%2FTokyo&owner=other', 'from=2026-10-14&from=2026-10-13&to=2026-10-14&tz=UTC']) {
      expect((await timeSummaryRoute(summaryUrl(query))).status).toBe(422);
    }
    for (const query of ['id=not-a-uuid', `id=${result.activity_id}&id=${result.activity_id}`, `id=${result.activity_id}&owner=other`, '']) {
      expect((await activityRoute(new Request(`http://localhost:3000/api/lp2/activities?${query}`))).status).toBe(422);
    }
    expect((await POST(request('commands', { kind: 'activity.create', payload: { ...payload, operation_key: randomUUID(), owner_id: 'other' } }))).status).toBe(422);
    expect((await POST(request('commands', { kind: 'activity.delete', payload }))).status).toBe(422);
    const correction = { ...payload, operation_key: randomUUID(), activity_kind: 'generic', domains: ['exercise'], activity_id: result.activity_id, expected_revisions: body.refs };
    expect((await POST(request('commands', { kind: 'activity.correct', payload: correction }))).status).toBe(200);
    expect((await POST(request('commands', { kind: 'activity.correct', payload: { ...correction, operation_key: randomUUID() } }))).status).toBe(409);
    const current = await (await activityRoute(new Request(`http://localhost:3000/api/lp2/activities?id=${result.activity_id}`))).json();
    expect((await POST(request('commands', { kind: 'activity.cancel', payload: { operation_key: randomUUID(), activity_id: result.activity_id, expected_revisions: current.refs } }))).status).toBe(200);
    const after = await (await timeSummaryRoute(summaryUrl('from=2026-10-14&to=2026-10-14&tz=Asia%2FTokyo'))).json();
    expect(after.totals.interval_union_minutes).toBe(0); expect(after.excluded.cancelled).toBe(1);
    context.cookie = undefined;
    expect((await timeSummaryRoute(summaryUrl('from=2026-10-14&to=2026-10-14&tz=UTC'))).status).toBe(401);
    expect((await activityRoute(new Request(`http://localhost:3000/api/lp2/activities?id=${result.activity_id}`))).status).toBe(401);
    expect((await POST(request('commands', { kind: 'activity.create', payload: { ...payload, operation_key: randomUUID() } }, 'https://foreign.example'))).status).toBe(403);
  });
  it('records a plan and its shortened actual as separate series through authenticated HTTP', async () => {
    const plan = { operation_key: randomUUID(), title: '運動', time: { kind: 'interval', start: '2026-10-20T18:00:00+09:00', end: '2026-10-20T18:30:00+09:00', timezone: 'Asia/Tokyo' }, domains: ['exercise'] };
    const created = await POST(request('commands', { kind: 'schedule.create', payload: plan }));
    expect(created.status).toBe(200);
    const { schedule_id, refs } = await created.json();
    const scheduleUrl = (query: string) => new Request(`http://localhost:3000/api/lp2/schedules?${query}`);
    const fromPlan = { operation_key: randomUUID(), schedule: refs[0], changes: { duration_minutes: 20 } };
    const recorded = await POST(request('commands', { kind: 'activity.record_from_schedule', payload: fromPlan }));
    expect(recorded.status).toBe(200);
    const actual = await recorded.json();
    expect(await (await POST(request('commands', { kind: 'activity.record_from_schedule', payload: fromPlan }))).json()).toEqual(actual);
    const detail = await scheduleRoute(scheduleUrl(`id=${schedule_id}`));
    expect(detail.status).toBe(200);
    const body = await detail.json();
    expect(body.schedule).toMatchObject({ planned_minutes: 30, revision: 1 });
    expect(body.actual).toMatchObject({ duration_only_minutes: 20, records: actual.refs });
    expect(JSON.stringify(body)).not.toContain('owner_id');
    const activity = await (await activityRoute(new Request(`http://localhost:3000/api/lp2/activities?id=${actual.activity_id}`))).json();
    expect(activity.activity.schedules).toEqual([{ type: 'schedule', id: schedule_id, revision: 1, status: 'active' }]);
    const summary = await (await timeSummaryRoute(new Request('http://localhost:3000/api/lp2/time-summary?from=2026-10-20&to=2026-10-20&tz=Asia%2FTokyo'))).json();
    expect(summary.plan.totals.interval_union_minutes).toBe(30); expect(summary.totals.duration_only_minutes).toBe(20);
    const unlinked = await POST(request('commands', { kind: 'activity.set_schedules', payload: { operation_key: randomUUID(), activity_id: actual.activity_id, expected_revisions: activity.refs, schedule_ids: [] } }));
    expect(unlinked.status).toBe(200);
    expect((await POST(request('commands', { kind: 'schedule.correct', payload: { ...plan, operation_key: randomUUID(), schedule_id, expected_revisions: [{ ...refs[0], revision: 2 }] } }))).status).toBe(409);
    expect((await POST(request('commands', { kind: 'schedule.cancel', payload: { operation_key: randomUUID(), schedule_id, expected_revisions: refs } }))).status).toBe(200);
    expect((await POST(request('commands', { kind: 'activity.record_from_schedule', payload: { ...fromPlan, operation_key: randomUUID() } }))).status).toBe(409);
    for (const query of ['id=not-a-uuid', `id=${schedule_id}&id=${schedule_id}`, `id=${schedule_id}&owner=other`, '']) expect((await scheduleRoute(scheduleUrl(query))).status).toBe(422);
    expect((await scheduleRoute(scheduleUrl(`id=${randomUUID()}`))).status).toBe(404);
    expect((await POST(request('commands', { kind: 'schedule.create', payload: { ...plan, operation_key: randomUUID(), owner_id: 'other' } }))).status).toBe(422);
    context.cookie = undefined;
    expect((await scheduleRoute(scheduleUrl(`id=${schedule_id}`))).status).toBe(401);
    expect((await POST(request('commands', { kind: 'schedule.create', payload: { ...plan, operation_key: randomUUID() } }))).status).toBe(401);
    context.cookie = createSession(config);
    expect((await POST(request('commands', { kind: 'schedule.create', payload: { ...plan, operation_key: randomUUID() } }, 'https://foreign.example'))).status).toBe(403);
  });
  it('reads the protected slots a proposed interval overlaps through authenticated HTTP (#97)', async () => {
    const at = (time: string) => `2026-11-02T${time}:00+09:00`;
    const created = await POST(request('commands', { kind: 'schedule.create', payload: { operation_key: randomUUID(), title: '休息を守る', occupancy: 'protected', domains: [], time: { kind: 'interval', start: at('22:00'), end: at('23:30'), timezone: 'Asia/Tokyo' } } }));
    expect(created.status).toBe(200);
    const { schedule_id } = await created.json();
    const overlapUrl = (query: Record<string, string>) => new Request(`http://localhost:3000/api/lp2/schedules?${new URLSearchParams(query)}`);
    const proposed = { protected_overlaps: '1', start: at('21:00'), end: at('22:30'), timezone: 'Asia/Tokyo' };
    const found = await scheduleRoute(overlapUrl(proposed));
    expect(found.status).toBe(200);
    expect(await found.json()).toEqual({ protected_overlaps: [{ ref: { type: 'schedule', id: schedule_id, revision: 1 }, title: '休息を守る', start: at('22:00'), end: at('23:30'), timezone: 'Asia/Tokyo' }] });
    expect((await (await scheduleRoute(overlapUrl({ ...proposed, end: at('22:00') }))).json()).protected_overlaps).toEqual([]);
    expect((await (await scheduleRoute(overlapUrl({ ...proposed, exclude: schedule_id }))).json()).protected_overlaps).toEqual([]);
    for (const query of [{ ...proposed, protected_overlaps: '0' }, { ...proposed, id: schedule_id }, { ...proposed, owner: 'other' }, { protected_overlaps: '1', start: at('21:00'), timezone: 'Asia/Tokyo' }, { ...proposed, exclude: 'x' }, { ...proposed, start: at('23:00') }])
      expect((await scheduleRoute(overlapUrl(query))).status, JSON.stringify(query)).toBe(422);
    expect((await scheduleRoute(new Request(`http://localhost:3000/api/lp2/schedules?${new URLSearchParams(proposed)}&start=${encodeURIComponent(at('21:30'))}`))).status).toBe(422);
    context.cookie = undefined;
    expect((await scheduleRoute(overlapUrl(proposed))).status).toBe(401);
  });
});
