import { generateFiller } from "../../../scripts/derived-search/latency-filler.mjs";
import { defaultSettings } from "../../../src/contracts/lp2-settings";
import { DomainError } from "../../../src/contracts/domain";
import { Lp2ActivityService } from "../../../src/lp2/activity";
import { Lp2AiContextService } from "../../../src/lp2/ai-context";
import { dispatchCommand, type CommandKind, type Lp2Services } from "../../../src/lp2/commands";
import { Lp2ContextService } from "../../../src/lp2/contexts";
import { Lp2ExerciseService } from "../../../src/lp2/exercise";
import { Lp2FinanceService } from "../../../src/lp2/finance";
import { Lp2FoodService } from "../../../src/lp2/food";
import { Lp2GoalService } from "../../../src/lp2/goals";
import { Lp2HealthService } from "../../../src/lp2/health";
import { Lp2HouseholdService } from "../../../src/lp2/household";
import { Lp2HouseholdConsumptionService } from "../../../src/lp2/household-consumption";
import { Lp2IngestionService } from "../../../src/lp2/ingestion";
import { Lp2InventoryService } from "../../../src/lp2/inventory";
import { Lp2LearningService } from "../../../src/lp2/learning";
import { Lp2OwnedItemService } from "../../../src/lp2/owned-items";
import { Lp2ProcedureService } from "../../../src/lp2/procedures";
import { Lp2ProductService } from "../../../src/lp2/products";
import { Lp2PurchaseReconciliationService } from "../../../src/lp2/purchase-reconciliation";
import { Lp2ScheduleService } from "../../../src/lp2/schedule";
import { Lp2Service } from "../../../src/lp2/service";
import { Lp2SettingsService } from "../../../src/lp2/settings";
import { Lp2TaskService } from "../../../src/lp2/tasks";
import { Lp2WardrobeService } from "../../../src/lp2/wardrobe";
import { Lp2WorkService } from "../../../src/lp2/work";
import type { Lp2Store, RecordRef } from "../../../src/lp2/types";
import type { Setting } from "./questions";

// The fixed set of eval-set-v1 (docs/refactoring/derived-search-eval-set-20261023.md, 「合成記録」「作成の入力」「作成の順序」「変更系列」),
// created only through public Commands. Every record maps to the unit (S label) whose Command created it.

export const ownerA = "eval-owner-a";
export const ownerB = "eval-owner-b";
export const timezone = "Asia/Tokyo";

/** Unit labels of the 合成記録 table (S06 includes S06a, S17 includes S17a, S15/S16 is one unit; products a purchase line creates are their own units). */
export const fixtureUnits = [
  "S01", "S02", "S03", "S04", "S05", "S06", "S07", "S08", "S09", "S10", "S10p", "S11", "S11p", "S12", "S13", "S13p", "S14", "S14p",
  "S15/S16", "S17", "S18", "S19", "S20", "S21", "S22", "S23", "S24", "S25", "S26", "S27", "S28", "S29", "S30", "S31", "S32", "S33",
  "S34", "S35", "S36", "S36s", "S37", "S38", "S39", ...Array.from({ length: 12 }, (_, i) => `S${40 + i}`), "S52", "S53",
] as const;
/** Records the ingestion steps need that the table does not list: the two synthetic connections. */
export const auxiliaryUnits = ["X-receipt-connection", "X-walk-connection"] as const;
export const ownerBUnits = ["S08", "S14", "S14p", "S33", "S53"];

export interface Member { type: string; id: string }
export interface Unit { owner: "A" | "B"; members: Member[] }
export type UnitMap = Record<string, Unit>;
type Result = Record<string, unknown> & { refs?: RecordRef[]; inventory_refs?: RecordRef[] };

export function createServices(store: Lp2Store): Lp2Services {
  return { aiContext: new Lp2AiContextService(store), purchaseReconciliation: new Lp2PurchaseReconciliationService(store), ingestion: new Lp2IngestionService(store), settings: new Lp2SettingsService(store),
    householdConsumption: new Lp2HouseholdConsumptionService(store), food: new Lp2FoodService(store), finance: new Lp2FinanceService(store), products: new Lp2ProductService(store),
    wardrobe: new Lp2WardrobeService(store), ownedItems: new Lp2OwnedItemService(store), learning: new Lp2LearningService(store), work: new Lp2WorkService(store),
    service: new Lp2Service(store), activities: new Lp2ActivityService(store), schedules: new Lp2ScheduleService(store), contexts: new Lp2ContextService(store),
    tasks: new Lp2TaskService(store), goals: new Lp2GoalService(store), procedures: new Lp2ProcedureService(store), health: new Lp2HealthService(store),
    exercise: new Lp2ExerciseService(store), household: new Lp2HouseholdService(store), inventory: new Lp2InventoryService(store) };
}

export class Fixture {
  readonly units: UnitMap = {};
  private readonly owned = new Map<string, string>();
  /** Results of the creating Commands, by unit label (and cancel/complete/change steps by their own keys). */
  readonly results: Record<string, Result> = {};
  private settingsSaves = 0;
  constructor(readonly services: Lp2Services, readonly store: Lp2Store, readonly owners = { A: ownerA, B: ownerB }) {}
  /** A fixture over a copy of a prepared creation: the saved unit map, ready for the change steps. */
  static restore(services: Lp2Services, store: Lp2Store, units: UnitMap, owners?: { A: string; B: string }) {
    const fixture = new Fixture(services, store, owners);
    for (const [label, unit] of Object.entries(units)) fixture.assign(label, unit.members);
    return fixture;
  }

  private ownerOf(label: string) { return ownerBUnits.includes(label) ? this.owners.B : this.owners.A; }
  /** First assignment wins: a ref another unit created earlier (S29's material in S30, S52's inventory state in S02) stays there. */
  private assign(label: string, refs: { type: string; id: string }[]) {
    const unit = this.units[label] ??= { owner: ownerBUnits.includes(label) ? "B" : "A", members: [] };
    for (const ref of refs) if (!this.owned.has(ref.id)) { this.owned.set(ref.id, label); unit.members.push({ type: ref.type, id: ref.id }); }
  }
  labelOf(id: string) { return this.owned.get(id) ?? null; }
  memberId(label: string, type: string) {
    const member = this.units[label]?.members.find(m => m.type === type);
    if (!member) throw new Error(`${label} has no ${type}`);
    return member.id;
  }

  private async run(key: string, owner: string, kind: CommandKind, input: Record<string, unknown>) {
    const result = await dispatchCommand(this.services, owner, kind, { operation_key: `eval-set-v1:${key}`, ...input }) as Result;
    this.results[key] = result;
    return result;
  }
  private async create(label: string, kind: CommandKind, input: Record<string, unknown>) {
    const result = await this.run(label, this.ownerOf(label), kind, input);
    this.assign(label, result.refs ?? []);
    return result;
  }
  private async food(label: string, kind: "intake" | "cooking" | "plan", title: string, occurredOn: string | null, note: string) {
    const owner = this.ownerOf(label);
    const content = { kind, title, occurred_on: occurredOn, note,
      ...(kind === "intake" ? { items: [{ kind: "external", description: title, quantity: null, unit: null }] } : {}),
      ...(kind === "cooking" ? { outputs: [{ product_id: this.memberId(owner === this.owners.A ? "S52" : "S53", "product"), quantity: 1, position: { kind: "before_first" } }] } : {}) };
    const preview = await this.services.food.preview(owner, { ...content, action: "record" });
    return this.create(label, "food.record", { expected_revisions: preview.refs, ...content });
  }
  private async purchase(label: string, title: string, purchasedOn: string, line: string, amount: number, domain: string) {
    const result = await this.run(label, this.ownerOf(label), "purchase.create", { title, purchased_on: purchasedOn,
      lines: [{ name: line, unit: "個", product_kind: "material", quantity: 1, amount, domains: [domain] }] });
    this.assign(label, (result.refs ?? []).filter(r => r.type !== "product"));
    this.assign(`${label}p`, [...(result.refs ?? []).filter(r => r.type === "product"), ...(result.inventory_refs ?? [])]);
  }
  private async ingest(sourceLabel: string, factLabel: string, connection: string, receive: Record<string, unknown>) {
    const received = await this.run(`${sourceLabel}-receive`, this.owners.A, "ingestion.receive", { connection_id: connection, distinct_event: false, expected_revisions: [], ...receive });
    this.assign(sourceLabel, received.refs ?? []);
    const id = received.source_item_id as string;
    for (let attempt = 1; ; attempt++) {
      const preview = await this.services.ingestion.preview(this.owners.A, { source_item_id: id });
      if (preview.similar.length) throw new Error(`${sourceLabel}: unexpected similar records ${JSON.stringify(preview.similar)}`);
      try {
        const applied = await this.run(sourceLabel, this.owners.A, "ingestion.apply", { source_item_id: id, expected_revisions: preview.refs, preview_digest: preview.digest,
          acknowledge_similar: false, acknowledge_versions: false });
        this.assign(sourceLabel, (applied.refs ?? []).filter(r => r.type === "source_item"));
        this.assign(factLabel, (applied.refs ?? []).filter(r => r.type !== "source_item"));
        return;
      } catch (error) {
        // 取込みの手順 4: a changed preview or revision is retried from the preview.
        if (attempt >= 3 || !(error instanceof DomainError) || !["source_preview_changed", "revision_conflict"].includes(error.code)) throw error;
      }
    }
  }
  private async connection(label: string, name: string) {
    const result = await this.create(label, "ingestion.connection.save", { name, method: "synthetic", authorized: true, auto_apply: false, external_send: false, expected_revisions: [] });
    return result.id as string;
  }

  /** 作成の順序 1-3: B's records, A's records in table order, then the initial cancels and the completion. */
  async build() {
    const { A } = this.owners;
    const interval = (day: string, start: string, end: string) => ({ kind: "interval", start: `${day}T${start}:00+09:00`, end: `${day}T${end}:00+09:00`, timezone });
    const duration = (day: string, minutes: number) => ({ kind: "duration", local_date: day, duration_minutes: minutes });
    const work = (label: string, content: string, note: string, day: string) => this.create(label, "work.record", { project: null, task: null, content, result_note: note,
      activity: { title: content, time: duration(day, 60), domains: ["work"] } });
    const learning = (label: string, content: string, note: string, day: string, material: RecordRef | null) => this.create(label, "learning.record", { material, context: null, task: null,
      goal: null, progress_value: null, content, understanding_note: note, activity: { title: content, time: duration(day, 60), domains: ["learning"] } });
    const prepared = { name: "作り置き", unit: "食", product_kind: "prepared", domains: ["food"] };
    // 1. B (S53 before S08).
    await this.create("S53", "product.create", prepared);
    await this.food("S08", "cooking", "カレーライス", "2030-10-05", "辛口。玉ねぎを多めに");
    await this.purchase("S14", "スーパー青葉", "2030-10-04", "食パン", 198, "food");
    await learning("S33", "統計学入門 第3章", "", "2030-10-07", null);
    // 2. A in table order; S52 before the cookings, S29 before S30 and S31, S03 at r1.
    await this.create("S52", "product.create", prepared);
    await this.food("S01", "intake", "親子丼", "2030-10-03", "社食の昼食。少し塩辛かった");
    await this.food("S02", "cooking", "カレーライス", "2030-10-05", "玉ねぎを多めに炒めた。辛口");
    await this.food("S03", "cooking", "ビーフカレー", "2030-10-12", "辛口のルウを使った");
    await this.food("S04", "intake", "ラーメン", "2030-10-08", "夜遅くに外食。スープが濃かった");
    await this.food("S05", "intake", "ｶﾚｰうどん", "2030-10-20", "駅前の店で");
    await this.food("S06", "plan", "鍋", "2030-10-25", "白菜と豆腐を使い切る");
    await this.food("S07", "intake", "コーヒー", null, "午後の眠気覚まし");
    await this.create("S09", "product.create", { name: "珈琲豆 深煎り", unit: "袋", product_kind: "material", domains: ["food"] });
    await this.purchase("S10", "スーパー青葉", "2030-10-04", "食パン", 198, "food");
    const receipt = await this.connection("X-receipt-connection", "合成レシート");
    await this.ingest("S12", "S11", receipt, { external_id: "eval-receipt-1", source_revision: null, raw_text: "ドラッグストア 会員番号 0000-1111 処方せん受付", observed_on: "2030-10-15",
      candidate: { kind: "purchase", content: { title: "ドラッグストア", purchased_on: "2030-10-15", lines: [{ name: "ばんそうこう", unit: "箱", product_kind: "material", quantity: 1, amount: 330, domains: ["household"] }] } } });
    await this.purchase("S13", "電気ケトル", "2030-10-09", "ケトル", 3980, "household");
    await this.create("S15/S16", "exercise.session.create", { title: "朝のランニング", note: "5km。膝が少し痛んだ", menu_ref: null, items: [{ name: "朝のランニング" }],
      time: interval("2030-10-06", "07:00", "07:40"), domains: ["exercise"] });
    await this.create("S17", "exercise.plan.create", { title: "筋トレ", note: "脚の日", menu_ref: null, items: [{ name: "筋トレ" }], time: { kind: "date", local_date: "2030-10-27" }, domains: ["exercise"] });
    await this.create("S18", "activity.create", { title: "散歩", time: duration("2030-10-13", 30), domains: ["exercise"] });
    await this.create("S19", "activity.create", { title: "ジム", time: interval("2030-10-14", "19:00", "20:00"), domains: ["exercise"] });
    await this.create("S20", "sleep.create", { sleep_date: "2030-10-10", timezone, sleep_minutes: 420, quality: null, note: "", bed: null });
    await this.create("S21", "schedule.create", { title: "定例ミーティング", time: interval("2030-10-16", "10:00", "11:00"), domains: ["work"] });
    await this.create("S22", "task.create", { title: "粗大ごみの申込み", note: "区のサイトで予約。手数料400円", intended_on: "2030-10-18", domains: ["household"] });
    await this.create("S23", "task.create", { title: "電気代の支払い", note: "口座振替に変えたい", intended_on: "2030-10-02", domains: ["household"] });
    await this.create("S24", "task.create", { title: "年賀状の準備", note: "住所録を更新する", intended_on: null, domains: ["household"] });
    await this.create("S25", "task.create", { title: "パスポート更新", note: "申請書を書く", intended_on: "2030-10-01", domains: [] });
    await work("S26", "月次報告の資料作成", "グラフを差し替えた。眠くて手が止まった", "2030-10-16");
    await work("S27", "顧客Xとの打合せ準備", "論点を3つに整理した", "2030-10-21");
    await work("S28", "資料の誤字修正", "ぼんやりしてミスが多かった", "2030-10-23");
    const material = (await this.create("S29", "learning.material.create", { title: "統計学入門", url: null, note: "第3章まで", unit_kind: "unknown", unit_label: null, total_quantity: null, purchases: [] })).refs![0];
    await learning("S30", "回帰分析の復習", "回帰の仮定が腑に落ちた", "2030-10-07", material);
    await learning("S31", "統計学入門 第4章", "集中が続かず、同じページを何度も読んだ", "2030-10-19", material);
    await learning("S32", "ベイズ推定", "途中でやめた", "2030-10-11", null);
    await this.create("S34", "household.chore.create", { name: "風呂掃除", note: "排水口の髪の毛を取る", location: null, products: [], routine: null });
    await this.create("S35", "owned_item.create", { name: "紺のジャケット", note: "袖口がほつれている", item_kind: "clothing", possession: "owned", clothing: null, images: [],
      purchase_line: null, location: null, domains: ["wardrobe"] });
    const walk = await this.connection("X-walk-connection", "合成の歩数計");
    await this.ingest("S36s", "S36", walk, { external_id: "eval-walk-1", source_revision: null, raw_text: "walk 40min", observed_on: "2030-10-24",
      candidate: { kind: "activity", content: { title: "歩行", time: duration("2030-10-24", 40), domains: [] } } });
    await this.create("S37", "activity.create", { title: "買い物", time: { kind: "unknown", local_date: "2030-10-26" }, domains: [] });
    await this.create("S38", "activity.create", { title: "英語の音読", time: duration("2030-10-28", 20), domains: ["learning"] });
    await this.food("S39", "intake", "サラダチキン", "2030-10-29", "ジムの後にたんぱく質補給");
    for (let i = 0; i < 12; i++) await work(`S${40 + i}`, "資料の確認", "特記なし", `2030-10-${String(i + 1).padStart(2, "0")}`);
    // 3. Initial cancels and the completion, each with its creating Command's refs.
    const refs = (label: string) => this.results[label].refs!;
    await this.run("S13-cancel", A, "purchase.cancel", { purchase_id: this.results.S13.purchase_id, expected_revisions: refs("S13") });
    await this.run("S19-cancel", A, "activity.cancel", { activity_id: this.results.S19.activity_id, expected_revisions: refs("S19") });
    await this.run("S25-cancel", A, "task.cancel", { task_id: this.results.S25.task_id, expected_revisions: refs("S25") });
    await this.run("S32-cancel", A, "learning.cancel", { learning_id: this.results.S32.learning_id, expected_revisions: refs("S32"), activity_action: "cancel" });
    await this.run("S23-complete", A, "task.complete", { task_id: this.results.S23.task_id, expected_revisions: refs("S23"), completed_on: "2030-10-02" });
    await this.collectDerived();
  }

  /** Members no Command returns in its refs: cooking stock movements (food_parts), and the product and inventory state of the ingested purchase line. */
  async collectDerived() {
    for (const label of ["S01", "S02", "S03", "S04", "S05", "S06", "S07", "S08", "S39"]) {
      const owner = this.ownerOf(label), entry = this.memberId(label, "food_entry");
      const rows = (await this.store.query<{ id: string }>(owner, "SELECT movement_id AS id FROM lp2.food_parts WHERE owner_id=$1 AND entry_id=$2 AND movement_id IS NOT NULL ORDER BY entry_revision,ordinal", [owner, entry])).rows;
      this.assign(label, rows.map(row => ({ type: "stock_movement", id: row.id })));
    }
    for (const label of ["S10", "S11", "S13", "S14"]) {
      const owner = this.ownerOf(label), purchase = this.memberId(label, "purchase");
      const rows = (await this.store.query<{ type: string; id: string }>(owner, `SELECT 'product' AS type,l.product_id AS id FROM lp2.purchase_lines l WHERE l.owner_id=$1 AND l.purchase_id=$2
        UNION ALL SELECT 'inventory_state',s.id FROM lp2.inventory_states s JOIN lp2.purchase_lines l ON l.owner_id=s.owner_id AND l.product_id=s.product_id WHERE l.owner_id=$1 AND l.purchase_id=$2`, [owner, purchase])).rows;
      this.assign(`${label}p`, rows);
    }
  }

  /** 変更系列 3 (C1): correct S03 to r2 with the food preview's refs and acknowledgement. */
  async c1() {
    const { A } = this.owners, entry = this.memberId("S03", "food_entry");
    const content = { kind: "cooking", title: "ハヤシライス", occurred_on: "2030-10-12", note: "デミグラスで煮込んだ", outputs: [{ product_id: this.memberId("S52", "product"), quantity: 1, position: { kind: "before_first" } }] };
    const preview = await this.services.food.preview(A, { ...content, action: "correct", entry_id: entry });
    const result = await this.run("C1", A, "food.correct", { ...content, entry_id: entry, expected_revisions: preview.refs, impact_acknowledgement: preview.acknowledgement });
    await this.collectDerived();
    return result;
  }
  /** 変更系列 4 (C2): cancel S04. */
  async c2() {
    const { A } = this.owners, entry = this.memberId("S04", "food_entry");
    const preview = await this.services.food.preview(A, { action: "cancel", entry_id: entry });
    return this.run("C2", A, "food.cancel", { entry_id: entry, expected_revisions: preview.refs, impact_acknowledgement: preview.acknowledgement });
  }
  /** 変更系列 5 (C3): erase S12's raw text with the source item's current revision (after prepare, the first ref of ingestion.apply). */
  async c3() {
    const { A } = this.owners, id = this.memberId("S12", "source_item");
    const { revision } = (await this.store.query<{ revision: number }>(A, "SELECT revision FROM lp2.records WHERE owner_id=$1 AND id=$2", [A, id])).rows[0];
    return this.run("C3", A, "ingestion.erase", { source_item_id: id, expected_revisions: [{ type: "source_item", id, revision }] });
  }
  /** 変更系列 8 (C4 = P1, C5 = P2) and the return to P0: the default config with only search_work/search_health changed. */
  async setting(setting: Setting) {
    const { A } = this.owners, current = await this.services.settings.get(A);
    const config = { ...defaultSettings(), search_work: setting !== "P1", search_health: setting !== "P2" };
    this.settingsSaves++;
    return this.run(`settings-${this.settingsSaves}-${setting}`, A, "settings.save", { expected_revision: current.revision, config });
  }
}

export async function buildFixedSet(services: Lp2Services, store: Lp2Store, owners?: { A: string; B: string }) {
  const fixture = new Fixture(services, store, owners);
  await fixture.build();
  return fixture;
}

/** filler-v1 (step 10): every unit through its public Command for owner A. Returns the number of units dispatched. */
export async function loadFiller(services: Lp2Services, owner = ownerA, progress?: (done: number, total: number) => void) {
  const filler = generateFiller();
  if (filler.owner !== ownerA) throw new Error(`filler owner ${filler.owner}`);
  for (const [index, unit] of filler.units.entries()) {
    await dispatchCommand(services, owner, unit.command as CommandKind, unit.input);
    if (progress && (index + 1) % 1000 === 0) progress(index + 1, filler.units.length);
  }
  return { units: filler.units.length, sha256: filler.sha256, version: filler.version };
}
