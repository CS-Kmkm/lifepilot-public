import { foodContentInput } from "./food-schema";
import {
  buildContextInput, contextLifetimeMinutes, externalDailyLimit, grantPermissionInput, maximumPermissionDays, purposeDomains, revokePermissionInput, sendContextInput,
  type AiAnswerLine, type AiContextGap, type AiContextManifest, type AiContextSendResult, type AiDestination, type AiPermission, type AiPermissionResult, type AiPurpose, type FoodPlanningMaterial,
} from "../contracts/lp2-ai-context";
import { checkContext, contextSql, type ContextRow } from "./ai-context-gate";
import { foodPlanningMaterial, foodPlanningRuleVersion } from "./ai-context-material";
import { assertRevisable } from "./fields";
import { Lp2IngestionService } from "./ingestion";
import { assertRevisions, fail, parse, registerRecord, runCommand, uuid } from "./kernel";
import { addDays, canonicalTimezone, checkLocalDate, dateToMinute, localDateAt, minuteMs, startOfLocalDay } from "./time";
import type { Lp2Store, RecordRef, SqlConnection } from "./types";

/**
 * What a destination answers for one Context: answer lines quoting the material with their refs, and proposals as values only.
 * A responder never chooses a Command, an owner or expected_revisions: the service decides them from the purpose and the manifest.
 */
export type AiResponder = (material: FoodPlanningMaterial) => Promise<{ answer: AiAnswerLine[]; proposals: unknown[] }>;
const purposeLabels: Record<AiPurpose, string> = { food_planning: "献立・買い物の相談", short_text_candidates: "短文の記録候補化", learning_plan: "次週の学習計画案", spending_review: "支出の振り返り", search_help: "関連記録の探索補助" };
const shortageReasons: Record<string, string> = { planned_unknown: "献立の分量が未入力", not_observed: "在庫の確認記録なし", level: "在庫は目安だけ", stale_level: "在庫の目安が古い", unknown: "在庫の量が不明", inconsistent: "在庫の記録が矛盾" };
const maximumProposals = 20;

/**
 * The synthetic destination: answers from the material only, quoting Query values and their refs, never computing totals,
 * and leaving unknown values unknown. It makes no proposals; scripted proposals come from a responder a test supplies.
 */
export const syntheticResponder: AiResponder = async material => {
  const answer: AiAnswerLine[] = [];
  // Each line's own Product and inventory state, and the plans that need it: never another Product's evidence.
  const evidence = (line: FoodPlanningMaterial["shopping"]["lines"][number]) => [...line.refs, ...material.refs.filter(r => r.type === "food_entry" && line.plans.some(p => p.id === r.id))];
  for (const line of material.shopping.lines) {
    const reason = line.planned_unknown_count > 0 ? shortageReasons.planned_unknown : shortageReasons[line.current.status] ?? "不明";
    const text = line.shortage === null ? `${line.name}: 判断できない（${reason}）` : Number(line.shortage) > 0 ? `${line.name}: ${line.shortage} ${line.unit} 不足` : `${line.name}: 不足なし`;
    answer.push({ text, refs: evidence(line) });
  }
  if (material.nutrition) {
    const p = material.nutrition.protein_g;
    answer.push({ text: `記録された摂取${material.nutrition.recorded_intakes}件のうち、たんぱく質が分かる${p.known_count}件の合計 ${p.known_sum} g、不明${p.unknown_count}件`, refs: material.refs.filter(r => r.type === "food_entry") });
  }
  answer.push({ text: "記録されていない食事があるかは分かりません。", refs: [] });
  return { answer, proposals: [] };
};

type PermissionRow = { id: string; revision: number; status: string; purpose: AiPurpose; destination: AiDestination; period_from: string; period_to: string; timezone: string; granted_at: Date; expires_at: Date; connection_id: string; connection_revision: number };
const permissionSql = `SELECT p.id,r.revision,r.status,p.purpose,p.destination,p.period_from::text,p.period_to::text,p.timezone,p.granted_at,p.expires_at,p.connection_id,cr.revision AS connection_revision
  FROM lp2.ai_permissions p JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.id JOIN lp2.records cr ON cr.owner_id=p.owner_id AND cr.id=p.connection_id`;
const ref = (type: string, id: string, revision: number): RecordRef => ({ type, id, revision: Number(revision) });
const iso = (value: Date | string) => new Date(value).toISOString();
const within = (period: { from: string; to: string }, permission: { period_from: string; period_to: string }) => period.from >= permission.period_from && period.to <= permission.period_to;
function checkPeriod(period: { from: string; to: string }) {
  checkLocalDate(period.from); checkLocalDate(period.to);
  if (period.from > period.to) fail("invalid_input", "期間の順序を確認してください。", 422);
}

/** #103: purpose-limited AI without any external send. See ai-context-gates-design-20261020.md and .ai/tasks/ai-context-foundation-103.md. */
export class Lp2AiContextService {
  private readonly now: () => Date;
  private readonly responders: Partial<Record<AiDestination, AiResponder>>;
  constructor(private readonly store: Lp2Store, options: { now?: () => Date; responders?: Partial<Record<AiDestination, AiResponder>> } = {}) {
    this.now = options.now ?? (() => new Date());
    this.responders = options.responders ?? { synthetic: syntheticResponder };
  }
  private async permission(tx: SqlConnection, owner: string, id: string): Promise<PermissionRow> {
    const row = (await tx.query<PermissionRow>(`${permissionSql} WHERE p.owner_id=$1 AND p.id=$2`, [owner, id])).rows[0];
    return row ?? fail("not_found", "AIの許可が見つかりません。", 404);
  }
  private async context(tx: SqlConnection, owner: string, id: string): Promise<ContextRow> {
    const row = (await tx.query<ContextRow>(`${contextSql} WHERE x.owner_id=$1 AND x.id=$2`, [owner, id])).rows[0];
    return row ?? fail("not_found", "AIの相談が見つかりません。", 404);
  }
  /** A new permission for one use, period and destination, valid until 23:59 of today in the person's timezone; re-authorizing is a new grant. */
  async grant(owner: string, raw: unknown): Promise<AiPermissionResult> {
    const input = parse(grantPermissionInput, raw);
    const timezone = canonicalTimezone(input.timezone);
    checkPeriod(input.period);
    if ((dateToMinute(input.period.to) - dateToMinute(input.period.from)) / 1440 >= maximumPermissionDays) fail("invalid_period", `許可の期間は${maximumPermissionDays}日以内で指定してください。`, 422);
    return runCommand(this.store, owner, "ai.permission.grant", input, async tx => {
      assertRevisions([], input.expected_revisions);
      const now = this.now(), today = localDateAt(Math.floor(now.getTime() / minuteMs), timezone);
      const expires = new Date((startOfLocalDay(addDays(today, 1), timezone) - 1) * minuteMs);
      if (now.getTime() >= expires.getTime()) fail("ai_permission_expired", "今日の許可の期限（23:59）を過ぎています。日付が変わってから許可してください。");
      // The proposals of this permission arrive through their own connection, which a revoke stops.
      const connection = await registerRecord(tx, owner, "source_connection");
      await tx.query("INSERT INTO lp2.source_connections(owner_id,id,name,authorized,auto_apply,external_send) VALUES($1,$2,$3,true,false,false)", [owner, connection, `AIの相談（${purposeLabels[input.purpose]}）`]);
      await tx.query("INSERT INTO lp2.ingestion_connections(owner_id,id,method) VALUES($1,$2,'ai')", [owner, connection]);
      const id = await registerRecord(tx, owner, "ai_permission");
      await tx.query("INSERT INTO lp2.ai_permissions(owner_id,id,purpose,destination,period_from,period_to,timezone,granted_at,expires_at,connection_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        [owner, id, input.purpose, input.destination, input.period.from, input.period.to, timezone, now.toISOString(), expires.toISOString(), connection]);
      return { permission_id: id, refs: [ref("ai_permission", id, 1), ref("source_connection", connection, 1)] };
    });
  }
  /** Stops every later build, send and apply of this permission. What was already sent cannot be recalled. */
  async revoke(owner: string, raw: unknown): Promise<AiPermissionResult> {
    const input = parse(revokePermissionInput, raw);
    return runCommand(this.store, owner, "ai.permission.revoke", input, async tx => {
      const p = await this.permission(tx, owner, input.permission_id);
      assertRevisions([ref("ai_permission", p.id, p.revision)], input.expected_revisions);
      if (p.status !== "active") fail("ai_conflict", "この許可はすでに取り消されています。");
      assertRevisable(p.revision); assertRevisable(p.connection_revision);
      await tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, p.id]);
      await tx.query("UPDATE lp2.source_connections SET authorized=false,auto_apply=false WHERE owner_id=$1 AND id=$2", [owner, p.connection_id]);
      await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, p.connection_id]);
      const open = (await tx.query<{ id: string }>("UPDATE lp2.ai_contexts SET state='revoked' WHERE owner_id=$1 AND permission_id=$2 AND state<>'revoked' RETURNING id", [owner, p.id])).rows;
      for (const x of open) await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, x.id]);
      return { permission_id: p.id, refs: [ref("ai_permission", p.id, p.revision + 1), ref("source_connection", p.connection_id, p.connection_revision + 1)] };
    });
  }
  /**
   * Reads the canonical Queries and records the manifest: every RecordRef and revision read, and every gap. The material is
   * not stored and not part of the Command result (which the operation journal keeps): read it with material().
   */
  async build(owner: string, raw: unknown): Promise<{ context_id: string; refs: RecordRef[] }> {
    const input = parse(buildContextInput, raw);
    checkPeriod(input.shopping); if (input.nutrition) checkPeriod(input.nutrition);
    return runCommand(this.store, owner, "ai.context.build", input, async tx => {
      if (input.permission.type !== "ai_permission") fail("revision_conflict", "参照する記録の種類を確認してください。");
      const p = await this.permission(tx, owner, input.permission.id), now = this.now();
      assertRevisions([ref("ai_permission", p.id, p.revision)], [input.permission]);
      if (p.status !== "active") fail("source_stopped", "この用途のAIの許可は取り消されています。");
      if (now.getTime() >= new Date(p.expires_at).getTime()) fail("ai_permission_expired", "許可の期限が切れています。範囲・宛先・期間を確かめて、許可し直してください。");
      if (p.purpose !== "food_planning") fail("ai_purpose_unavailable", "この用途の相談はまだ作れません。", 422);
      if (!within(input.shopping, p) || (input.nutrition && !within(input.nutrition, p))) fail("ai_out_of_scope", "許可した期間の外は相談に使えません。", 422);
      const material = await foodPlanningMaterial(tx, owner, input.shopping, input.nutrition);
      const expires = new Date(Math.min(new Date(p.expires_at).getTime(), now.getTime() + contextLifetimeMinutes * minuteMs));
      const id = await registerRecord(tx, owner, "ai_context");
      await tx.query(`INSERT INTO lp2.ai_contexts(owner_id,id,permission_id,permission_revision,purpose,destination,shopping_from,shopping_to,nutrition_from,nutrition_to,rule_version,model_version,created_at,expires_at,state)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NULL,$12,$13,'built')`, [owner, id, p.id, p.revision, p.purpose, p.destination, input.shopping.from, input.shopping.to, input.nutrition?.from ?? null, input.nutrition?.to ?? null, foodPlanningRuleVersion, now.toISOString(), expires.toISOString()]);
      for (const r of material.refs) await tx.query("INSERT INTO lp2.ai_context_refs(owner_id,context_id,record_id,record_type,revision) VALUES($1,$2,$3,$4,$5)", [owner, id, r.id, r.type, r.revision]);
      for (const [ordinal, g] of material.gaps.entries()) await tx.query("INSERT INTO lp2.ai_context_gaps(owner_id,context_id,ordinal,kind,subject_id,reason,count) VALUES($1,$2,$3,$4,$5,$6,$7)", [owner, id, ordinal, g.kind, g.subject_id, g.reason, g.count]);
      return { context_id: id, refs: [ref("ai_context", id, 1)] };
    });
  }
  /**
   * The material of a Context before it is sent, read again from the canonical Queries; refused when it no longer matches
   * the manifest. After the send the answer was given once, and the proposals the person applies change what a new read shows.
   */
  async material(owner: string, id: string): Promise<FoodPlanningMaterial> {
    parse(uuid, id);
    return this.store.read(owner, async tx => {
      const x = await this.context(tx, owner, id);
      if (x.state !== "built") fail("ai_conflict", "送信した相談の材料は読み直しません。新しく相談を作ってください。");
      return checkContext(tx, owner, x, this.now());
    });
  }
  /**
   * The send gate, then the destination's responder. Proposals become review items of the permission's connection; the
   * answer is returned once and never stored, so a replay of the same operation returns the result with `answer: null`.
   */
  async send(owner: string, raw: unknown): Promise<Omit<AiContextSendResult, "answer"> & { answer: AiAnswerLine[] | null }> {
    const input = parse(sendContextInput, raw);
    let answer: AiAnswerLine[] | null = null;
    const result = await runCommand(this.store, owner, "ai.context.send", input, async tx => {
      if (input.context.type !== "ai_context") fail("revision_conflict", "参照する記録の種類を確認してください。");
      const x = await this.context(tx, owner, input.context.id), now = this.now();
      // A revoke raises the Context's revision too: report the revoke itself, not a stale ref, so the person sees why.
      if (x.state === "revoked" || x.permission_status !== "active") fail("source_stopped", "この用途のAIの許可は取り消されています。送信も候補の反映もしません。");
      assertRevisions([ref("ai_context", x.id, x.revision)], [input.context]);
      if (x.state === "sent") fail("ai_conflict", "この相談は送信済みです。新しく相談を作ってください。");
      await checkContext(tx, owner, x, now);
      const responder = this.responders[x.destination as AiDestination];
      if (!responder) fail("ai_destination_unavailable", "この宛先への送信はまだ使えません。", 422);
      if (x.destination !== "synthetic") {
        // The daily cap counts every external send of the last 24 hours, whatever the timezone of each permission: the owner
        // has no single stored timezone, and a calendar day per permission would let two permissions pass the cap.
        const since = new Date(now.getTime() - 1440 * minuteMs);
        const { sent } = (await tx.query<{ sent: number }>("SELECT count(*)::int AS sent FROM lp2.ai_contexts WHERE owner_id=$1 AND destination<>'synthetic' AND sent_at>$2 AND sent_at<=$3", [owner, since.toISOString(), now.toISOString()])).rows[0];
        if (sent >= externalDailyLimit) fail("ai_daily_limit", `外部のAIへの相談は1日${externalDailyLimit}回までです。`);
      }
      const material = await foodPlanningMaterial(tx, owner, { from: x.shopping_from, to: x.shopping_to }, x.nutrition_from ? { from: x.nutrition_from, to: x.nutrition_to! } : null);
      const response = await responder!(structuredClone(material));
      // Only refs of the material may be quoted: a value without evidence in the manifest is not shown as evidence.
      const known = new Set(material.refs.map(r => `${r.type}/${r.id}/${r.revision}`));
      answer = response.answer.slice(0, 200).map(line => ({ text: String(line.text).slice(0, 2000), refs: (line.refs ?? []).filter(r => known.has(`${r.type}/${r.id}/${r.revision}`)).map(r => ref(r.type, r.id, r.revision)) }));
      const ingestion = new Lp2IngestionService(this.store), received: string[] = [];
      let refused = 0;
      for (const [ordinal, raw] of response.proposals.slice(0, maximumProposals).entries()) {
        const content = foodContentInput.safeParse(raw);
        // A proposal is a value of the one Command this use allows: a new plan of the permission's period, nothing else.
        // No free text beyond a short title: a note, an item description or a nutrition source could carry the material or the
        // answer into the stored candidate. A plan proposal names Products and quantities only.
        if (!content.success || content.data.kind !== "plan" || !content.data.occurred_on || content.data.occurred_on < x.shopping_from || content.data.occurred_on > x.shopping_to || content.data.plan_id || content.data.recipe_id
          || content.data.note !== "" || content.data.nutrition !== null || content.data.items.length || content.data.outputs.length || [...content.data.title].length > 100) { refused++; continue; }
        const item = await ingestion.receiveInTransaction(tx, owner, { operation_key: input.operation_key, expected_revisions: [], connection_id: x.connection_id, external_id: `${x.id}/${ordinal}`, source_revision: "1",
          raw_text: "", observed_on: localDateAt(Math.floor(now.getTime() / minuteMs), x.timezone), candidate: { kind: "food", content: content.data }, distinct_event: false }, true);
        await tx.query("INSERT INTO lp2.ai_context_proposals(owner_id,source_item_id,context_id,ordinal) VALUES($1,$2,$3,$4)", [owner, item.source_item_id, x.id, ordinal]);
        received.push(item.source_item_id!);
      }
      refused += Math.max(0, response.proposals.length - maximumProposals);
      assertRevisable(x.revision);
      await tx.query("UPDATE lp2.ai_contexts SET state='sent',sent_at=$3 WHERE owner_id=$1 AND id=$2", [owner, x.id, now.toISOString()]);
      await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, x.id]);
      return { context_id: x.id, refs: [ref("ai_context", x.id, x.revision + 1)], source_item_ids: received, refused_proposals: refused };
    });
    return { ...result, answer };
  }
  async getPermission(owner: string, id: string): Promise<AiPermission> {
    parse(uuid, id);
    return this.store.read(owner, async tx => this.permissionView(await this.permission(tx, owner, id)));
  }
  listPermissions(owner: string): Promise<AiPermission[]> {
    return this.store.read(owner, async tx => (await tx.query<PermissionRow>(`${permissionSql} WHERE p.owner_id=$1 ORDER BY p.granted_at DESC,p.id LIMIT 100`, [owner])).rows.map(p => this.permissionView(p)));
  }
  private permissionView(p: PermissionRow): AiPermission {
    return { id: p.id, purpose: p.purpose, destination: p.destination, domains: purposeDomains[p.purpose], period: { from: p.period_from, to: p.period_to }, timezone: p.timezone, granted_at: iso(p.granted_at),
      expires_at: iso(p.expires_at), status: p.status as "active" | "cancelled", expired: this.now().getTime() >= new Date(p.expires_at).getTime(), connection_id: p.connection_id, ref: ref("ai_permission", p.id, p.revision) };
  }
  /** The manifest of a Context: what was read at which revision, the gaps, and the state of each proposal. */
  async getContext(owner: string, id: string): Promise<AiContextManifest> {
    parse(uuid, id);
    return this.store.read(owner, async tx => {
      const x = await this.context(tx, owner, id);
      const refs = (await tx.query<{ record_type: string; record_id: string; revision: number }>("SELECT record_type,record_id,revision FROM lp2.ai_context_refs WHERE owner_id=$1 AND context_id=$2 ORDER BY record_id,record_type", [owner, id])).rows;
      const gaps = (await tx.query<AiContextGap>("SELECT kind,subject_id,reason,count FROM lp2.ai_context_gaps WHERE owner_id=$1 AND context_id=$2 ORDER BY ordinal", [owner, id])).rows;
      const proposals = (await tx.query<{ source_item_id: string; state: string }>("SELECT a.source_item_id,s.state FROM lp2.ai_context_proposals a JOIN lp2.source_items s ON s.owner_id=a.owner_id AND s.id=a.source_item_id WHERE a.owner_id=$1 AND a.context_id=$2 ORDER BY a.ordinal", [owner, id])).rows;
      return { id: x.id, purpose: x.purpose as AiPurpose, permission_ref: ref("ai_permission", x.permission_id, x.permission_revision), destination: x.destination as AiDestination,
        shopping: { from: x.shopping_from, to: x.shopping_to }, nutrition: x.nutrition_from ? { from: x.nutrition_from, to: x.nutrition_to! } : null, rule_version: x.rule_version, model_version: x.model_version,
        created_at: iso(x.created_at), expires_at: iso(x.expires_at), expired: this.now().getTime() >= new Date(x.expires_at).getTime(), state: x.state, sent_at: x.sent_at ? iso(x.sent_at) : null,
        refs: refs.map(r => ref(r.record_type, r.record_id, r.revision)), gaps: gaps.map(g => ({ ...g, count: g.count === null ? null : Number(g.count) })), proposals, ref: ref("ai_context", x.id, x.revision) };
    });
  }
}
