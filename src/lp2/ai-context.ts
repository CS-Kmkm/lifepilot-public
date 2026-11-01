import { randomUUID } from "node:crypto";
import { foodContentInput } from "./food-schema";
import {
  ackAnswerInput, buildContextInput, claimLeaseMinutes, contextLifetimeMinutes, externalDailyLimit, foodPlanningProposalShape, grantPermissionInput, maximumAnswerLineLength, maximumAnswerLines, maximumAttempts,
  maximumPermissionDays, maximumProposals, minimumClaimMinutes, purposeDomains, revokePermissionInput, sendContextInput, workerAnswerInput, workerFailInput, workerHeartbeatInput, workerAliveSeconds, workerInstructionVersion, workerSeenWriteSeconds,
  type AiAnswerAckResult, type AiAnswerLine, type AiConsultationList, type AiConsultationSummary, type AiContextAnswer, type AiContextGap, type AiContextManifest, type AiContextSendResult, type AiContextState, type AiDestination, type AiFailureReason, type AiPermission,
  type AiPermissionResult, type AiPurpose, type AiStopReason, type AiWorkerClaim, type AiWorkerHeartbeat, type AiWorkerOutcome, type FoodPlanningMaterial,
} from "../contracts/lp2-ai-context";
import { DomainError } from "../contracts/domain";
import { checkContext, contextSql, rereadContext, type ContextRow } from "./ai-context-gate";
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
const isoOrNull = (value: Date | string | null) => value === null ? null : iso(value);
const ms = (value: Date | string) => new Date(value).getTime();
const within = (period: { from: string; to: string }, permission: { period_from: string; period_to: string }) => period.from >= permission.period_from && period.to <= permission.period_to;
function checkPeriod(period: { from: string; to: string }) {
  checkLocalDate(period.from); checkLocalDate(period.to);
  if (period.from > period.to) fail("invalid_input", "期間の順序を確認してください。", 422);
}
/** Only refs of the material may be quoted: a value without evidence in the manifest is not shown as evidence. */
function narrowAnswer(lines: readonly AiAnswerLine[], material: FoodPlanningMaterial): AiAnswerLine[] {
  const known = new Set(material.refs.map(r => `${r.type}/${r.id}/${r.revision}`));
  return lines.slice(0, maximumAnswerLines).map(line => ({ text: String(line.text).slice(0, maximumAnswerLineLength), refs: (line.refs ?? []).filter(r => known.has(`${r.type}/${r.id}/${r.revision}`)).map(r => ref(r.type, r.id, r.revision)) }));
}
/** What a refusal of the claim or answer gate does to a queued or claimed Context (#182 gates 2 and 3). Anything else is rethrown. */
function gateRefusal(error: unknown): { state: "expired"; reason: null } | { state: "stopped"; reason: AiStopReason } {
  if (error instanceof DomainError && error.code === "ai_context_expired") return { state: "expired", reason: null };
  if (error instanceof DomainError && (error.code === "source_stopped" || error.code === "revision_conflict")) return { state: "stopped", reason: error.code };
  throw error;
}
/**
 * The state a read shows, computed from the stored state and the clock: the write paths store the same result later
 * (settle), and nothing is ever claimed or answered past these instants, so a late write changes no behaviour.
 */
export function settledState(x: Pick<ContextRow, "state" | "attempts" | "expires_at" | "lease_expires_at" | "finished_at" | "failure_reason">, now: Date):
  { state: AiContextState; lease_expires_at: Date | null; finished_at: Date | null; failure_reason: AiFailureReason | null } {
  const at = now.getTime(), current = { state: x.state, lease_expires_at: x.lease_expires_at, finished_at: x.finished_at, failure_reason: x.failure_reason };
  // The last claim ending before the expiry failed at that instant, and stays failed after the expiry too.
  if (x.state === "claimed" && x.attempts >= maximumAttempts && at >= ms(x.lease_expires_at!) && ms(x.lease_expires_at!) < ms(x.expires_at)) return { state: "failed", lease_expires_at: null, finished_at: new Date(x.lease_expires_at!), failure_reason: "no_answer" };
  if ((x.state === "queued" || x.state === "claimed") && at >= ms(x.expires_at)) return { state: "expired", lease_expires_at: null, finished_at: new Date(x.expires_at), failure_reason: null };
  if (x.state === "claimed" && at >= ms(x.lease_expires_at!)) return { ...current, state: "queued", lease_expires_at: null };
  return current;
}
/**
 * An instant written next to an earlier one of another writer (requested_at, claimed_at) is never before it, even when two
 * server instances' clocks differ slightly: the table's order checks would otherwise refuse a valid step.
 */
const notBefore = (now: Date, earlier: Date | null) => earlier !== null && ms(earlier) > now.getTime() ? new Date(earlier) : now;
/** JSON with a lone UTF-16 surrogate cannot become jsonb; refused before it reaches the database. */
export const wellFormed = (value: unknown): boolean => typeof value === "string" ? value.isWellFormed() : Array.isArray(value) ? value.every(wellFormed)
  : value !== null && typeof value === "object" ? Object.entries(value).every(([k, v]) => k.isWellFormed() && wellFormed(v)) : true;
const workerSeenStale =(lastSeen: Date | null, now: Date) => lastSeen === null || ms(lastSeen) <= now.getTime() - workerSeenWriteSeconds * 1000 || ms(lastSeen) > now.getTime();
const workerAlive = (lastSeen: Date | null, now: Date) => lastSeen !== null && ms(lastSeen) > now.getTime() - workerAliveSeconds * 1000;
const workerSeenSql = "SELECT last_seen_at FROM lp2.ai_worker_status WHERE owner_id=$1";

/** #103 purpose-limited AI, and #182 the queue an external send goes through. See ai-async-consultation-design-20261029.md. */
/** A queued Context the claim no longer hands out (it takes only those with minimumClaimMinutes left), as the screens show it. */
const claimClosed = (state: AiContextState, expiresAt: Date | string, now: Date) => state === "queued" && ms(expiresAt) < now.getTime() + minimumClaimMinutes * minuteMs;

export class Lp2AiContextService {
  private readonly now: () => Date;
  private readonly responder: AiResponder;
  constructor(private readonly store: Lp2Store, options: { now?: () => Date; responders?: { synthetic?: AiResponder } } = {}) {
    this.now = options.now ?? (() => new Date());
    this.responder = options.responders?.synthetic ?? syntheticResponder;
  }
  private async permission(tx: SqlConnection, owner: string, id: string): Promise<PermissionRow> {
    const row = (await tx.query<PermissionRow>(`${permissionSql} WHERE p.owner_id=$1 AND p.id=$2`, [owner, id])).rows[0];
    return row ?? fail("not_found", "AIの許可が見つかりません。", 404);
  }
  private async context(tx: SqlConnection, owner: string, id: string): Promise<ContextRow> {
    const row = (await tx.query<ContextRow>(`${contextSql} WHERE x.owner_id=$1 AND x.id=$2`, [owner, id])).rows[0];
    return row ?? fail("not_found", "AIの相談が見つかりません。", 404);
  }
  /** Every state change of a Context is a new revision of its record. */
  private async bump(tx: SqlConnection, owner: string, id: string, revision: number) {
    assertRevisable(revision);
    await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, id]);
  }
  /** Deletes the answers of this owner whose Context has expired, by the service clock (pg_cron runs the same rule globally). */
  private async purgeExpiredAnswers(tx: SqlConnection, owner: string, now: Date) {
    await tx.query("DELETE FROM lp2.ai_context_answers a USING lp2.ai_contexts x WHERE a.owner_id=$1 AND x.owner_id=a.owner_id AND x.id=a.context_id AND x.expires_at<=$2", [owner, now.toISOString()]);
  }
  /** Stores what settledState shows for every queued or claimed Context of the owner; only write paths call it. */
  private async settle(tx: SqlConnection, owner: string, now: Date) {
    const at = now.toISOString(), changed: { id: string; revision: number }[] = [];
    const run = async (sql: string) => changed.push(...(await tx.query<{ id: string; revision: number }>(`WITH moved AS (${sql} RETURNING id) SELECT m.id,r.revision FROM moved m JOIN lp2.records r ON r.owner_id=$1 AND r.id=m.id`, [owner, at])).rows);
    // The same order as settledState: a last claim that ended before the expiry failed, then the expiry, then the resend.
    await run(`UPDATE lp2.ai_contexts SET state='failed',failure_reason='no_answer',finished_at=lease_expires_at,claim_token=NULL,claimed_at=NULL,lease_expires_at=NULL WHERE owner_id=$1 AND state='claimed' AND lease_expires_at<=$2 AND lease_expires_at<expires_at AND attempts>=${maximumAttempts}`);
    await run("UPDATE lp2.ai_contexts SET state='expired',finished_at=expires_at,claim_token=NULL,claimed_at=NULL,lease_expires_at=NULL WHERE owner_id=$1 AND state IN ('queued','claimed') AND expires_at<=$2");
    await run(`UPDATE lp2.ai_contexts SET state='queued',claim_token=NULL,claimed_at=NULL,lease_expires_at=NULL WHERE owner_id=$1 AND state='claimed' AND lease_expires_at<=$2 AND attempts<${maximumAttempts}`);
    for (const x of changed) await this.bump(tx, owner, x.id, x.revision);
  }
  /** The end of a queued or claimed Context that a gate refused: expired or stopped, with no claim left. */
  private async end(tx: SqlConnection, owner: string, x: ContextRow, refusal: ReturnType<typeof gateRefusal>, now: Date) {
    const finished = refusal.state === "expired" ? new Date(x.expires_at) : notBefore(now, x.requested_at);
    await tx.query("UPDATE lp2.ai_contexts SET state=$3,stop_reason=$4,finished_at=$5,claim_token=NULL,claimed_at=NULL,lease_expires_at=NULL WHERE owner_id=$1 AND id=$2",
      [owner, x.id, refusal.state, refusal.reason, finished.toISOString()]);
    await this.bump(tx, owner, x.id, x.revision);
  }
  /**
   * The answer and claim gates check the expiry first, so an expiry is always `expired` (design, 相談の状態), then the one gate.
   * Returns the material read again, or what the refusal means for the Context.
   */
  private async gate(tx: SqlConnection, owner: string, x: ContextRow, now: Date): Promise<{ material: FoodPlanningMaterial } | { refusal: ReturnType<typeof gateRefusal> }> {
    if (now.getTime() >= ms(x.expires_at)) return { refusal: { state: "expired", reason: null } };
    try { return { material: await checkContext(tx, owner, x, now) }; }
    catch (error) { return { refusal: gateRefusal(error) }; }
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
  /**
   * Stops every later build, send, claim, answer and apply of this permission, and deletes the answers not yet read. What
   * was already sent, or claimed by the worker, cannot be recalled.
   */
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
      await tx.query("DELETE FROM lp2.ai_context_answers a USING lp2.ai_contexts x WHERE a.owner_id=$1 AND x.owner_id=a.owner_id AND x.id=a.context_id AND x.permission_id=$2", [owner, p.id]);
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
   * A proposal is a value of the one Command this use allows: a new plan of the permission's period, nothing else. No free
   * text beyond a short title: a note, an item description or a nutrition source could carry the material or the answer into
   * the stored candidate. Each accepted one becomes a review item of the permission's connection.
   */
  private async receiveProposals(tx: SqlConnection, owner: string, x: ContextRow, proposals: readonly unknown[], operationKey: string, now: Date) {
    const ingestion = new Lp2IngestionService(this.store), received: string[] = [];
    let refused = 0;
    for (const [ordinal, raw] of proposals.slice(0, maximumProposals).entries()) {
      const content = foodContentInput.safeParse(raw);
      if (!content.success || !wellFormed(content.data) || content.data.kind !== "plan" || !content.data.occurred_on || content.data.occurred_on < x.shopping_from || content.data.occurred_on > x.shopping_to || content.data.plan_id || content.data.recipe_id
        || content.data.note !== "" || content.data.nutrition !== null || content.data.items.length || content.data.outputs.length || [...content.data.title].length > 100) { refused++; continue; }
      const item = await ingestion.receiveInTransaction(tx, owner, { operation_key: operationKey, expected_revisions: [], connection_id: x.connection_id, external_id: `${x.id}/${ordinal}`, source_revision: "1",
        raw_text: "", observed_on: localDateAt(Math.floor(now.getTime() / minuteMs), x.timezone), candidate: { kind: "food", content: content.data }, distinct_event: false }, true);
      await tx.query("INSERT INTO lp2.ai_context_proposals(owner_id,source_item_id,context_id,ordinal) VALUES($1,$2,$3,$4)", [owner, item.source_item_id, x.id, ordinal]);
      received.push(item.source_item_id!);
    }
    return { received, refused: refused + Math.max(0, proposals.length - maximumProposals) };
  }
  /**
   * The send gate (gate 1). The synthetic destination answers inside the send: the answer is returned once and never stored,
   * so a replay of the same operation returns the result with `answer: null`. An external destination is only queued, and
   * counted against the cap; the worker claims it later (#182).
   */
  async send(owner: string, raw: unknown): Promise<AiContextSendResult> {
    const input = parse(sendContextInput, raw);
    let answer: AiAnswerLine[] | null = null;
    const result = await runCommand(this.store, owner, "ai.context.send", input, async tx => {
      if (input.context.type !== "ai_context") fail("revision_conflict", "参照する記録の種類を確認してください。");
      const x = await this.context(tx, owner, input.context.id), now = this.now();
      // A revoke raises the Context's revision too: report the revoke itself, not a stale ref, so the person sees why.
      if (x.state === "revoked" || x.permission_status !== "active") fail("source_stopped", "この用途のAIの許可は取り消されています。送信も候補の反映もしません。");
      assertRevisions([ref("ai_context", x.id, x.revision)], [input.context]);
      if (x.state !== "built") fail("ai_conflict", "この相談は送信済みです。新しく相談を作ってください。");
      const material = await checkContext(tx, owner, x, now);
      await this.purgeExpiredAnswers(tx, owner, now);
      if (x.destination !== "synthetic") {
        // The cap counts every external send queued in the last 24 hours, whatever its state afterwards (expired, failed,
        // stopped or revoked) and whatever the timezone of each permission: the owner has no single stored timezone, and a
        // calendar day per permission would let two permissions pass the cap. A resend is the same send and is not counted.
        // An instance whose clock is behind the one that built the Context still queues it no earlier than its creation
        // (ai_contexts_queue_order), as claim does with requested_at; the cap is counted at that same instant.
        const requested = notBefore(now, x.created_at), since = new Date(requested.getTime() - 1440 * minuteMs);
        const { queued } = (await tx.query<{ queued: number }>("SELECT count(*)::int AS queued FROM lp2.ai_contexts WHERE owner_id=$1 AND requested_at>$2 AND requested_at<=$3", [owner, since.toISOString(), requested.toISOString()])).rows[0];
        if (queued >= externalDailyLimit) fail("ai_daily_limit", `外部のAIへの相談は直近24時間で${externalDailyLimit}回までです。`);
        await tx.query("UPDATE lp2.ai_contexts SET state='queued',requested_at=$3 WHERE owner_id=$1 AND id=$2", [owner, x.id, requested.toISOString()]);
        await this.bump(tx, owner, x.id, x.revision);
        return { context_id: x.id, refs: [ref("ai_context", x.id, x.revision + 1)], state: "queued" as const, source_item_ids: [], refused_proposals: 0 };
      }
      const response = await this.responder(structuredClone(material));
      answer = narrowAnswer(response.answer, material);
      const { received, refused } = await this.receiveProposals(tx, owner, x, response.proposals, input.operation_key, now);
      await tx.query("UPDATE lp2.ai_contexts SET state='sent',sent_at=$3 WHERE owner_id=$1 AND id=$2", [owner, x.id, now.toISOString()]);
      await this.bump(tx, owner, x.id, x.revision);
      return { context_id: x.id, refs: [ref("ai_context", x.id, x.revision + 1)], state: "sent" as const, source_item_ids: received, refused_proposals: refused };
    });
    return { ...result, answer };
  }
  /**
   * The worker's claim (#182): settles the owner's queue, refreshes the worker's liveness, and hands out the oldest queued
   * Context that passes gate 2, with a new claim token. A Context the gate refuses becomes expired or stopped and the next
   * one is tried. Nothing is written when there is nothing to settle, purge, record or hand out. Not a Command: claims are
   * not in the operation journal, and the material is only in this response.
   */
  async claim(owner: string, recheck?: (tx: SqlConnection) => Promise<void>): Promise<AiWorkerClaim | null> {
    const checked = this.now(), at = checked.toISOString(), earliest = new Date(checked.getTime() + minimumClaimMinutes * minuteMs).toISOString();
    const pending = await this.store.read(owner, async tx => (await tx.query<{ settle: boolean; claimable: boolean; purge: boolean; seen: Date | null }>(`SELECT
      EXISTS(SELECT 1 FROM lp2.ai_contexts WHERE owner_id=$1 AND ((state IN ('queued','claimed') AND expires_at<=$2) OR (state='claimed' AND lease_expires_at<=$2))) AS settle,
      EXISTS(SELECT 1 FROM lp2.ai_contexts WHERE owner_id=$1 AND expires_at>=$3 AND (state='queued' OR (state='claimed' AND lease_expires_at<=$2 AND attempts<${maximumAttempts}))) AS claimable,
      EXISTS(SELECT 1 FROM lp2.ai_context_answers a JOIN lp2.ai_contexts x ON x.owner_id=a.owner_id AND x.id=a.context_id WHERE a.owner_id=$1 AND x.expires_at<=$2) AS purge,
      (SELECT last_seen_at FROM lp2.ai_worker_status WHERE owner_id=$1) AS seen`, [owner, at, earliest])).rows[0]);
    if (!pending.settle && !pending.claimable && !pending.purge && !workerSeenStale(pending.seen, checked)) return null;
    return this.store.transact(owner, async tx => {
      // The worker's token is checked again under the owner lock: a revoke committed since the route's check wins.
      await recheck?.(tx);
      // The clock of this attempt, after its snapshot: a send committed since the check above, or a retried attempt, is
      // measured against a later instant than the check.
      const now = this.now(), at = now.toISOString(), earliest = new Date(now.getTime() + minimumClaimMinutes * minuteMs).toISOString();
      await this.settle(tx, owner, now);
      await this.purgeExpiredAnswers(tx, owner, now);
      await this.markSeen(tx, owner, now);
      for (;;) {
        const x = (await tx.query<ContextRow>(`${contextSql} WHERE x.owner_id=$1 AND x.state='queued' AND x.expires_at>=$2 ORDER BY x.requested_at,x.id LIMIT 1`, [owner, earliest])).rows[0];
        if (!x) return null;
        const gated = await this.gate(tx, owner, x, now);
        if ("refusal" in gated) { await this.end(tx, owner, x, gated.refusal, now); continue; }
        const token = randomUUID(), claimed = notBefore(now, x.requested_at), lease = new Date(Math.min(claimed.getTime() + claimLeaseMinutes * minuteMs, ms(x.expires_at)));
        await tx.query("UPDATE lp2.ai_contexts SET state='claimed',attempts=attempts+1,claim_token=$3,claimed_at=$4,lease_expires_at=$5 WHERE owner_id=$1 AND id=$2", [owner, x.id, token, claimed.toISOString(), lease.toISOString()]);
        await this.bump(tx, owner, x.id, x.revision);
        return { claim_token: token, context_id: x.id, attempt: x.attempts + 1, lease_expires_at: lease.toISOString(), expires_at: iso(x.expires_at), server_now: at,
          material: gated.material, proposal_shape: foodPlanningProposalShape, instruction_version: workerInstructionVersion };
      }
    });
  }
  private async markSeen(tx: SqlConnection, owner: string, now: Date) {
    const at = now.toISOString(), stale = new Date(now.getTime() - workerSeenWriteSeconds * 1000).toISOString();
    await tx.query("INSERT INTO lp2.ai_worker_status(owner_id,last_seen_at) VALUES($1,$2) ON CONFLICT(owner_id) DO UPDATE SET last_seen_at=EXCLUDED.last_seen_at WHERE lp2.ai_worker_status.last_seen_at<=$3 OR lp2.ai_worker_status.last_seen_at>$2", [owner, at, stale]);
  }
  /** The stored outcome of a claim token, or null when nothing was reported for it yet. */
  private async report(tx: SqlConnection, owner: string, token: string): Promise<AiWorkerOutcome | null> {
    return (await tx.query<{ outcome: AiWorkerOutcome }>("SELECT outcome FROM lp2.ai_worker_reports WHERE owner_id=$1 AND claim_token=$2", [owner, token])).rows[0]?.outcome ?? null;
  }
  /** The Context the token currently claims, before its claim ends; anything else is a stale report and is refused. */
  private async claimed(tx: SqlConnection, owner: string, token: string, now: Date): Promise<ContextRow> {
    const x = (await tx.query<ContextRow>(`${contextSql} WHERE x.owner_id=$1 AND x.claim_token=$2 AND x.state='claimed'`, [owner, token])).rows[0];
    if (!x || now.getTime() >= ms(x.lease_expires_at!)) fail("ai_claim_stale", "この受け取りはもう有効ではありません。回答は使いません。");
    return x!;
  }
  private async settleReport(tx: SqlConnection, owner: string, x: ContextRow, token: string, kind: "answer" | "fail", outcome: AiWorkerOutcome, now: Date) {
    await tx.query("INSERT INTO lp2.ai_worker_reports(owner_id,claim_token,context_id,kind,outcome,reported_at) VALUES($1,$2,$3,$4,$5::jsonb,$6)", [owner, token, x.id, kind, JSON.stringify(outcome), now.toISOString()]);
    return outcome;
  }
  /**
   * The worker's answer for one claim (gate 3). A report already stored for the token is returned as is, so a resent report
   * never makes candidates twice. Otherwise only the current token before its claim ends is accepted; the gate reads the
   * material again, the answer quotes its refs only, and the proposals are restricted as for any responder. The answer text
   * is stored until it is acknowledged or the Context expires; the report keeps counts and refs only.
   */
  async answer(owner: string, raw: unknown, recheck?: (tx: SqlConnection) => Promise<void>): Promise<AiWorkerOutcome> {
    const input = parse(workerAnswerInput, raw);
    return this.store.transact(owner, async tx => {
      await recheck?.(tx);
      const now = this.now(), prior = await this.report(tx, owner, input.claim_token);
      if (prior) return prior;
      const x = await this.claimed(tx, owner, input.claim_token, now);
      await this.purgeExpiredAnswers(tx, owner, now);
      const gated = await this.gate(tx, owner, x, now);
      if ("refusal" in gated) {
        await this.end(tx, owner, x, gated.refusal, now);
        return this.settleReport(tx, owner, x, input.claim_token, "answer", { context_id: x.id, state: gated.refusal.state, reason: gated.refusal.reason }, now);
      }
      const lines = narrowAnswer(input.answer, gated.material), answered = notBefore(now, x.claimed_at);
      // The operation key of the received candidates comes from the claim token: one claim, one set of candidates.
      const { received, refused } = await this.receiveProposals(tx, owner, x, input.proposals, `ai-worker:${input.claim_token}`, now);
      await tx.query("INSERT INTO lp2.ai_context_answers(owner_id,context_id,lines,stored_at) VALUES($1,$2,$3::jsonb,$4)", [owner, x.id, JSON.stringify(lines), answered.toISOString()]);
      await tx.query("UPDATE lp2.ai_contexts SET state='answered',answered_at=$3,model_version=$4 WHERE owner_id=$1 AND id=$2", [owner, x.id, answered.toISOString(), input.model_version]);
      await this.bump(tx, owner, x.id, x.revision);
      return this.settleReport(tx, owner, x, input.claim_token, "answer", { context_id: x.id, state: "answered", source_item_ids: received, refused_proposals: refused, answer_lines: lines.length }, now);
    });
  }
  /**
   * The worker's failure for one claim: back to the queue for the resend while attempts remain, otherwise failed with the
   * reported kind. Idempotent per token like an answer; no Codex output is received.
   */
  async failClaim(owner: string, raw: unknown, recheck?: (tx: SqlConnection) => Promise<void>): Promise<AiWorkerOutcome> {
    const input = parse(workerFailInput, raw);
    return this.store.transact(owner, async tx => {
      await recheck?.(tx);
      const now = this.now(), prior = await this.report(tx, owner, input.claim_token);
      if (prior) return prior;
      const x = await this.claimed(tx, owner, input.claim_token, now);
      await this.purgeExpiredAnswers(tx, owner, now);
      const resend = x.attempts < maximumAttempts;
      if (resend) await tx.query("UPDATE lp2.ai_contexts SET state='queued',claim_token=NULL,claimed_at=NULL,lease_expires_at=NULL WHERE owner_id=$1 AND id=$2", [owner, x.id]);
      else await tx.query("UPDATE lp2.ai_contexts SET state='failed',failure_reason=$3,finished_at=$4,claim_token=NULL,claimed_at=NULL,lease_expires_at=NULL WHERE owner_id=$1 AND id=$2", [owner, x.id, input.reason, notBefore(now, x.claimed_at).toISOString()]);
      await this.bump(tx, owner, x.id, x.revision);
      return this.settleReport(tx, owner, x, input.claim_token, "fail", { context_id: x.id, state: resend ? "queued" : "failed", reason: input.reason }, now);
    });
  }
  /**
   * Liveness while the worker answers: refused once the claim is no longer current (answered, ended, revoked or past its
   * lease), so the worker stops early. Writes only when the liveness row is older than the write interval.
   */
  async heartbeat(owner: string, raw: unknown): Promise<AiWorkerHeartbeat> {
    const input = parse(workerHeartbeatInput, raw), now = this.now();
    const { x, seen } = await this.store.read(owner, async tx => ({ x: await this.claimed(tx, owner, input.claim_token, now),
      seen: (await tx.query<{ last_seen_at: Date }>(workerSeenSql, [owner])).rows[0]?.last_seen_at ?? null }));
    if (workerSeenStale(seen, now)) await this.store.transact(owner, tx => this.markSeen(tx, owner, now));
    return { context_id: x.id, lease_expires_at: iso(x.lease_expires_at!), expires_at: iso(x.expires_at), server_now: now.toISOString() };
  }
  /**
   * A stored answer for display, read only. Not shown after the Context's expiry, nor once acknowledged or revoked. Stale
   * when the same Queries read again no longer give the manifest's refs (for example a corrected stock): the apply of its
   * proposals stops at the gate anyway.
   */
  async getAnswer(owner: string, id: string): Promise<AiContextAnswer> {
    parse(uuid, id);
    return this.store.read(owner, async tx => {
      const x = await this.context(tx, owner, id), now = this.now();
      const row = (await tx.query<{ lines: AiAnswerLine[]; stored_at: Date }>("SELECT lines,stored_at FROM lp2.ai_context_answers WHERE owner_id=$1 AND context_id=$2", [owner, id])).rows[0];
      if (!row || x.state !== "answered" || now.getTime() >= ms(x.expires_at)) fail("ai_answer_unavailable", "表示できる回答はありません。表示して消したか、相談の期限が過ぎています。", 404);
      const { unchanged } = await rereadContext(tx, owner, x);
      return { context_id: x.id, lines: row!.lines, stored_at: iso(row!.stored_at), expires_at: iso(x.expires_at), stale: !unchanged, model_version: x.model_version, ref: ref("ai_context", x.id, x.revision) };
    });
  }
  /** After the answer was shown: deletes its text. Acknowledging an answer that is already gone changes nothing. */
  async ackAnswer(owner: string, raw: unknown): Promise<AiAnswerAckResult> {
    const input = parse(ackAnswerInput, raw);
    return runCommand(this.store, owner, "ai.context.answer.ack", input, async tx => {
      const x = await this.context(tx, owner, input.context_id);
      await this.purgeExpiredAnswers(tx, owner, this.now());
      const deleted = (await tx.query("DELETE FROM lp2.ai_context_answers WHERE owner_id=$1 AND context_id=$2 RETURNING context_id", [owner, x.id])).rows.length > 0;
      return { context_id: x.id, deleted };
    });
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
  /**
   * The manifest of a Context: what was read at which revision, the gaps, the state of each proposal, and the queue state
   * as of now. Read only: the state shown is computed (settledState), never written here.
   */
  async getContext(owner: string, id: string): Promise<AiContextManifest> {
    parse(uuid, id);
    return this.store.read(owner, async tx => {
      const x = await this.context(tx, owner, id), now = this.now(), shown = settledState(x, now);
      const refs = (await tx.query<{ record_type: string; record_id: string; revision: number }>("SELECT record_type,record_id,revision FROM lp2.ai_context_refs WHERE owner_id=$1 AND context_id=$2 ORDER BY record_id,record_type", [owner, id])).rows;
      const gaps = (await tx.query<AiContextGap>("SELECT kind,subject_id,reason,count FROM lp2.ai_context_gaps WHERE owner_id=$1 AND context_id=$2 ORDER BY ordinal", [owner, id])).rows;
      const proposals = (await tx.query<{ source_item_id: string; state: string }>("SELECT a.source_item_id,s.state FROM lp2.ai_context_proposals a JOIN lp2.source_items s ON s.owner_id=a.owner_id AND s.id=a.source_item_id WHERE a.owner_id=$1 AND a.context_id=$2 ORDER BY a.ordinal", [owner, id])).rows;
      const stored = (await tx.query("SELECT 1 FROM lp2.ai_context_answers WHERE owner_id=$1 AND context_id=$2", [owner, id])).rows.length > 0;
      const seen = (await tx.query<{ last_seen_at: Date }>(workerSeenSql, [owner])).rows[0]?.last_seen_at ?? null;
      const expired = now.getTime() >= ms(x.expires_at);
      return { id: x.id, purpose: x.purpose as AiPurpose, permission_ref: ref("ai_permission", x.permission_id, x.permission_revision), destination: x.destination as AiDestination,
        shopping: { from: x.shopping_from, to: x.shopping_to }, nutrition: x.nutrition_from ? { from: x.nutrition_from, to: x.nutrition_to! } : null, rule_version: x.rule_version, model_version: x.model_version,
        created_at: iso(x.created_at), expires_at: iso(x.expires_at), expired, state: shown.state, sent_at: isoOrNull(x.sent_at), requested_at: isoOrNull(x.requested_at),
        attempts: Number(x.attempts), lease_expires_at: isoOrNull(shown.lease_expires_at), answered_at: isoOrNull(x.answered_at), finished_at: isoOrNull(shown.finished_at),
        stop_reason: x.stop_reason, failure_reason: shown.failure_reason, answer_available: stored && shown.state === "answered" && !expired, worker_last_seen_at: isoOrNull(seen), worker_alive: workerAlive(seen, now),
        claim_closed: claimClosed(shown.state, x.expires_at, now), refs: refs.map(r => ref(r.record_type, r.record_id, r.revision)), gaps: gaps.map(g => ({ ...g, count: g.count === null ? null : Number(g.count) })), proposals, ref: ref("ai_context", x.id, x.revision) };
    });
  }
  /**
   * The consultations the food page offers again after it was left (design, 画面): external sends still waiting or being
   * answered, and answered ones whose answer can still be shown, newest first. Read only, with the states computed as in
   * getContext; an acknowledged, ended or expired one is not offered.
   */
  async listConsultations(owner: string): Promise<AiConsultationList> {
    return this.store.read(owner, async tx => {
      const now = this.now();
      const rows = (await tx.query<ContextRow & { stored: boolean }>(`SELECT q.*,EXISTS(SELECT 1 FROM lp2.ai_context_answers a WHERE a.owner_id=$1 AND a.context_id=q.id) AS stored
        FROM (${contextSql} WHERE x.owner_id=$1 AND x.state IN ('queued','claimed','answered') AND x.expires_at>$2) q ORDER BY q.requested_at DESC,q.id LIMIT 20`, [owner, now.toISOString()])).rows;
      const seen = (await tx.query<{ last_seen_at: Date }>(workerSeenSql, [owner])).rows[0]?.last_seen_at ?? null;
      const items: AiConsultationSummary[] = [];
      for (const x of rows) {
        const { state } = settledState(x, now);
        if (state !== "queued" && state !== "claimed" && !(state === "answered" && x.stored)) continue;
        items.push({ id: x.id, ref: ref("ai_context", x.id, x.revision), state, attempts: Number(x.attempts), requested_at: iso(x.requested_at!), expires_at: iso(x.expires_at),
          answer_available: state === "answered", claim_closed: claimClosed(state, x.expires_at, now), shopping: { from: x.shopping_from, to: x.shopping_to }, nutrition: x.nutrition_from ? { from: x.nutrition_from, to: x.nutrition_to! } : null });
      }
      return { items, worker_alive: workerAlive(seen, now) };
    });
  }
}
