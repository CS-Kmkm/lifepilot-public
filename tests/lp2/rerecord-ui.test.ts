import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ActivityView, TimelineItem } from "@/features/lp2/api";
import { buildEntryTime } from "@/features/lp2/drafts";
import { viewIdentity } from "@/features/lp2/model";
import { againCommand, againEntryDraft, againFromActivity, againFromLearning, againFromWork, againLearningDraft, againTime, againWorkDraft, recentFrom, recentRecords } from "@/features/lp2/rerecord";
import { againPurchaseDraft } from "@/features/lp2/resources/purchase";
import type { PurchaseFacts, ResourcePurchase } from "@/features/lp2/resources/resourceApi";
import type { LearningView, WorkView } from "@/features/lp2/work-learning/sessions";
import { learningRecordInput, workRecordInput, type SessionRelated } from "@/contracts/lp2-work-learning";
import { activityInputSchema } from "@/lp2/activity";

// #212: re-recording builds a new record dated today from an earlier one. The recent list merges and orders the four
// kinds; the payloads are exactly what the create Commands accept, and never point back at the earlier record.
const today = "2026-11-17";
const zone = "Asia/Tokyo";
const ref = (type: string, id: string = randomUUID(), revision = 1) => ({ type, id, revision });
const activityItem = (patch: Partial<TimelineItem>): TimelineItem => {
  const id = patch.id ?? randomUUID();
  return { type: "activity", id, revision: 1, status: "active", certainty: "user_confirmed", title: "読書", activity_kind: "generic", time: { kind: "duration", local_date: today, duration_minutes: 30 }, domains: ["learning"], occupancy: null, protected_overlap: null, day: today, ref: ref("activity", id), ...patch };
};
const activityView = (title: string, time: ActivityView["activity"]["time"], domains: ActivityView["activity"]["domains"]): ActivityView => {
  const id = randomUUID();
  return { activity: { id, title, activity_kind: "generic", time, domains, schedules: [], status: "active", revision: 1, certainty: "user_confirmed", source_item_id: null }, refs: [ref("activity", id)], foods: [], exercise_session: null };
};
const related = (title: string, status = "active", kind?: string): SessionRelated =>
  ({ type: "context", id: randomUUID(), revision: 3, status, certainty: "user_confirmed", source_item_id: null, title, ...(kind ? { kind } : {}) } as SessionRelated);
const workView = (title: string, day: string, patch: Partial<WorkView["work"]> = {}, links: Partial<Pick<WorkView, "project" | "task">> = {}): WorkView => {
  const activity = activityView(title, { kind: "duration", local_date: day, duration_minutes: 90 }, ["work"]);
  const id = randomUUID();
  return { work: { id, revision: 1, status: "active", activity_id: activity.activity.id, project_id: null, task_id: null, content: `${title}の内容`, result_note: "結果", ...patch } as WorkView["work"],
    activity, project: links.project ?? null, task: links.task ?? null, refs: [] } as WorkView;
};
const purchase = (title: string, day: string | null): ResourcePurchase => ({ id: randomUUID(), title, purchased_on: day, revision: 1, domains: ["household"], line_count: 2, unknown_quantity_count: 0, net_amount: 500, ref: ref("purchase") });

describe("the recent list", () => {
  it("orders the four kinds newest first, merges the same kind and title, and leaves out sleep and session Activities", () => {
    const work = workView("資料", "2026-11-16");
    const items = recentRecords({
      activities: [
        activityItem({ title: "読書", day: "2026-11-10", time: { kind: "duration", local_date: "2026-11-10", duration_minutes: 20 } }),
        activityItem({ title: "読書", day: "2026-11-15", time: { kind: "duration", local_date: "2026-11-15", duration_minutes: 40 } }),
        activityItem({ title: "散歩", day: today, time: { kind: "interval", start: `${today}T07:00:00+09:00`, end: `${today}T07:30:00+09:00`, timezone: zone, minutes: 30 } }),
        activityItem({ title: "夜ふかし", activity_kind: "bed_interval", day: today }),
        activityItem({ title: "取消した", status: "cancelled", day: today }),
        // The work session's own Activity is listed once, as the work session.
        activityItem({ id: work.work.activity_id, title: "資料", day: "2026-11-16" }),
      ],
      work: [work], learning: [],
      purchases: [purchase("ドラッグストア", "2026-11-14"), purchase("日付なし", null)],
    });
    expect(items.map(item => [item.type, item.title, item.day])).toEqual([
      ["activity", "散歩", today], ["work", "資料", "2026-11-16"], ["activity", "読書", "2026-11-15"], ["purchase", "ドラッグストア", "2026-11-14"],
    ]);
    // The newest of the merged records is the one offered: 40 minutes, not 20.
    const reading = items[2];
    expect(reading.type === "activity" && reading.time.kind === "duration" && reading.time.duration_minutes).toBe(40);
  });
  it("shows at most six and reads the last 30 days", () => {
    const activities = Array.from({ length: 9 }, (_, index) => activityItem({ title: `活動${index}`, day: `2026-11-0${index + 1}`, time: { kind: "duration", local_date: `2026-11-0${index + 1}`, duration_minutes: 10 } }));
    expect(recentRecords({ activities, work: [], learning: [], purchases: [] }).map(item => item.title)).toEqual(["活動8", "活動7", "活動6", "活動5", "活動4", "活動3"]);
    expect(recentFrom(today)).toBe("2026-10-19");
  });
});

describe("the time saved today", () => {
  it("keeps the minutes, which are the one field to change", () => {
    const time = { kind: "duration" as const, local_date: "2026-11-01", duration_minutes: 30 };
    expect(againTime(time, today, "30")).toEqual({ ok: true, value: { kind: "duration", local_date: today, duration_minutes: 30 } });
    expect(againTime(time, today, "45")).toEqual({ ok: true, value: { kind: "duration", local_date: today, duration_minutes: 45 } });
    expect(againTime(time, today, "0").ok).toBe(false);
  });
  it("moves the same local times to today, keeping an end on the next day", () => {
    expect(againTime({ kind: "interval", start: "2026-11-02T09:00:00+09:00", end: "2026-11-02T10:00:00+09:00", timezone: zone, minutes: 60 }, today, "")).toEqual({ ok: true, value: { kind: "interval", start: `${today}T09:00:00+09:00`, end: `${today}T10:00:00+09:00`, timezone: zone } });
    expect(againTime({ kind: "interval", start: "2026-11-02T23:00:00+09:00", end: "2026-11-03T01:00:00+09:00", timezone: zone, minutes: 120 }, today, "")).toEqual({ ok: true, value: { kind: "interval", start: `${today}T23:00:00+09:00`, end: "2026-11-18T01:00:00+09:00", timezone: zone } });
    expect(againTime({ kind: "unknown", local_date: "2026-11-02" }, today, "")).toEqual({ ok: true, value: { kind: "unknown", local_date: today } });
  });
  it("refuses a wall time that does not exist today instead of guessing", () => {
    // 02:30 does not exist in New York on 2026-03-08.
    const built = againTime({ kind: "interval", start: "2026-03-01T02:30:00-05:00", end: "2026-03-01T03:30:00-05:00", timezone: "America/New_York", minutes: 60 }, "2026-03-08", "");
    expect(built.ok).toBe(false);
  });
});

describe("the payloads", () => {
  it("creates a new Activity with the earlier title and Domains, accepted by the Activity schema", () => {
    const source = againFromActivity({ id: randomUUID(), title: "ジョギング", time: { kind: "duration", local_date: "2026-11-01", duration_minutes: 30 }, domains: ["exercise"] });
    const time = againTime(source.time, today, "30");
    if (!time.ok) throw new Error("time");
    const { kind, build } = againCommand(source, time.value);
    expect(kind).toBe("activity.create");
    const payload = build("key-1");
    expect(payload).toEqual({ operation_key: "key-1", title: "ジョギング", time: { kind: "duration", local_date: today, duration_minutes: 30 }, domains: ["exercise"] });
    expect(activityInputSchema.safeParse({ ...payload, operation_key: randomUUID() }).success).toBe(true);
  });
  it("carries a work session's content and active links, never its result note or a retired link", () => {
    const project = related("案件A", "active", "project"), task = related("終わったタスク", "cancelled");
    const view = workView("資料", "2026-11-16", { project_id: project.id }, { project, task });
    const source = againFromWork(view);
    const time = againTime(source.time, today, "60");
    if (!time.ok) throw new Error("time");
    const { kind, build } = againCommand(source, time.value);
    expect(kind).toBe("work.record");
    const payload = build(randomUUID()) as Record<string, unknown>;
    expect(payload).toMatchObject({ content: "資料の内容", result_note: null, project: { type: "context", id: project.id, revision: 3 }, task: null,
      activity: { title: "資料", time: { kind: "duration", local_date: today, duration_minutes: 60 }, domains: ["work"] } });
    expect(workRecordInput.safeParse(payload).success).toBe(true);
  });
  it("keeps a session Activity without a title untitled instead of saving the title shown from its content", () => {
    const view = workView("資料", "2026-11-16");
    const untitled = { ...view, activity: { ...view.activity, activity: { ...view.activity.activity, title: null } } } as WorkView;
    const source = againFromWork(untitled);
    expect(source.title).toBe("資料の内容");
    const time = againTime(source.time, today, "60");
    if (!time.ok) throw new Error("time");
    const payload = againCommand(source, time.value).build(randomUUID()) as { activity: { title: unknown } };
    expect(payload.activity.title).toBeNull();
    expect(workRecordInput.safeParse(payload).success).toBe(true);
  });
  it("carries a learning session's material and links but no understanding note or progress", () => {
    const work = workView("英語", "2026-11-16");
    const material = { id: randomUUID(), revision: 2, status: "active", title: "単語帳", url: null, note: null, unit_kind: "page" as const, unit_label: null, total_quantity: 300 };
    const view = { learning: { id: randomUUID(), revision: 1, status: "active", activity_id: work.activity.activity.id, material_id: material.id, context_id: null, task_id: null, goal_id: null, content: "単語", understanding_note: "覚えた" },
      activity: work.activity, material, context: null, task: null, goal: related("試験", "active"), progress: { value: 40, unit_kind: "page", unit_label: null, total_quantity: 300, material_revision: 2, material_title: "単語帳", percentage: 13 }, refs: [] } as unknown as LearningView;
    const source = againFromLearning(view);
    const time = againTime(source.time, today, "90");
    if (!time.ok) throw new Error("time");
    const payload = againCommand(source, time.value).build(randomUUID()) as Record<string, unknown>;
    expect(payload).toMatchObject({ content: "単語", understanding_note: null, progress_value: null, material: { type: "learning_material", id: material.id, revision: 2 }, goal: { type: "goal" } });
    expect(learningRecordInput.safeParse(payload).success).toBe(true);
    const draft = againLearningDraft(view, today, zone);
    expect(draft.fields).toMatchObject({ content: "単語", understandingNote: "", progress: "" });
    expect(draft.record.time).toMatchObject({ mode: "duration", date: today, minutes: "90" });
  });
  it("fills the entry screens with the earlier content on today", () => {
    const draft = againEntryDraft({ title: "散歩", time: { kind: "interval", start: "2026-11-02T23:00:00+09:00", end: "2026-11-03T00:30:00+09:00", timezone: zone, minutes: 90 }, domains: ["household", "exercise"] }, today, zone);
    expect(draft).toMatchObject({ title: "散歩", domains: ["exercise", "household"], time: { date: today, startTime: "23:00", endTime: "00:30" } });
    expect(buildEntryTime(draft.time, { variant: "activity" })).toEqual({ ok: true, value: { kind: "interval", start: `${today}T23:00:00+09:00`, end: "2026-11-18T00:30:00+09:00", timezone: zone } });
    const work = againWorkDraft(workView("資料", "2026-11-16"), today, zone);
    expect(work).toMatchObject({ mode: "new", attach: null, record: { title: "資料", domains: ["work"], time: { mode: "duration", date: today, minutes: "90" } }, fields: { content: "資料の内容", resultNote: "" } });
  });
  it("starts a new purchase from the earlier lines without pointing back at them", () => {
    const product = randomUUID(), lineId = randomUUID();
    const facts: PurchaseFacts = {
      purchase: { id: randomUUID(), title: "ドラッグストア", purchased_on: "2026-11-01", status: "active" },
      lines: [
        { id: lineId, purchase_id: "p", product_id: product, status: "active", quantity: 2, amount: 300, stock_effect: "receive", name: "石けん", unit: "個", product_kind: "material", domains: ["household"] },
        { id: randomUUID(), purchase_id: "p", product_id: randomUUID(), status: "cancelled", quantity: 1, amount: 100, stock_effect: "none", name: "古い明細", unit: "個", product_kind: "material", domains: [] },
        { id: randomUUID(), purchase_id: "p", product_id: randomUUID(), status: "active", quantity: null, amount: 200, stock_effect: "none", name: "スポンジ", unit: "個", product_kind: "material", domains: ["household"] },
      ],
      transactions: [{ id: randomUUID(), purchase_id: "p", account_id: null, kind: "expense", amount: 550, refund_of: null, status: "active" }], allocations: [], stock_movements: [], refs: [],
    };
    const draft = againPurchaseDraft(facts, today);
    expect(draft).toMatchObject({ title: "ドラッグストア", dateKnown: true, date: today, paidTotal: "550" });
    expect(draft.lines.map(line => [line.origin, line.productId, line.name, line.unit, line.quantity, line.quantityUnknown, line.amount, line.domains, line.stockEffect, line.position]))
      .toEqual([[null, product, "石けん", "個", "2", false, "300", ["household"], "receive", null], [null, facts.lines[2].product_id, "スポンジ", "個", "", true, "200", ["household"], "none", null]]);
  });
});

describe("the entry screens started from an earlier record", () => {
  it("are other forms than the empty one and than one started from another record", () => {
    const now = new Date("2026-11-17T03:00:00Z"), a = randomUUID(), b = randomUUID();
    const identity = (path: string) => viewIdentity(new URL(path, "http://lp2.invalid"), now);
    for (const path of ["/records/new", "/records/purchase/new", "/domains/work", "/domains/learning"]) {
      expect(identity(`${path}?again=${a}`)).not.toBe(identity(path));
      expect(identity(`${path}?again=${a}`)).not.toBe(identity(`${path}?again=${b}`));
      expect(identity(`${path}?again=not-an-id`)).toBe(identity(path));
    }
    expect(identity(`/records?again=${a}`)).toBe(identity("/records"));
  });
});
