import { createHash } from "node:crypto";
import { z } from "zod";
import { batchApplyInput, connectionInput, coverageInput, receiveInput, sourceRuleInput, sourceActionInput, ingestionPreviewInput, ingestionListInput, type IngestionCandidate, type IngestionEffect, type IngestionItem, type IngestionPreview, type IngestionResult, type IngestionRuleApplication, type IngestionVersion, type IngestionCancelPreview, type IngestionReview, type IngestionReviewFlag, ingestionReviewFlags, ingestionReviewPriority, ingestionReviewRank } from "../contracts/lp2-ingestion";
import { diaryConfirmationWarningCodes, diaryManualReviewWarningCodes } from "../contracts/lp2-diary-ingestion";
import { assertRevisions, canonical, fail, parse, registerRecord, runCommand, uuid } from "./kernel";
import { assertRevisable, normalizeInterval } from "./fields";
import { Lp2Service } from "./service";
import { Lp2ActivityService } from "./activity";
import { Lp2ExerciseService } from "./exercise";
import { checkAiProposal } from "./ai-context-gate";
import { Lp2FoodService } from "./food";
import { Lp2FinanceService } from "./finance";
import { Lp2HealthService } from "./health";
import { canonicalTimezone, checkLocalDate, localDateAt, minuteMs } from "./time";
import type { Lp2Store, RecordRef, SqlConnection } from "./types";
import { quantityToScaled } from "./quantities";
import { purchaseAmounts } from "./purchase-amounts";

const hash = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const ref = (id: string, revision: number, type = "source_item"): RecordRef => ({ id, revision, type });
type Connection = { id: string; name: string; method: string; authorized: boolean; auto_apply: boolean; external_send: boolean; revision: number };
type Action = z.infer<typeof sourceActionInput>;
type Created = { id: string; type: string };
/** Records a purchase creates; its Products, accounts and inventory states may be reused, so they are never stamped. */
const purchaseFacts = new Set(["purchase", "purchase_line", "transaction", "allocation", "stock_movement"]);
const effectSql = "SELECT r.id,r.record_type AS type,r.revision,r.status,e.applied_revision,p.transaction_id FROM lp2.ingestion_effects e JOIN lp2.records r ON r.owner_id=e.owner_id AND r.id=e.record_id LEFT JOIN lp2.account_postings p ON p.owner_id=r.owner_id AND p.id=r.id WHERE e.owner_id=$1 AND e.source_item_id=$2 ORDER BY r.id";
type LogCandidate = Extract<IngestionCandidate, { kind: "payment" | "refund" }>;
/** #180: the payment log's own counterparty, description and method, kept on the posting only when the log gave them. */
const logDetails = (c: LogCandidate) => Object.fromEntries((["counterparty", "description", "method"] as const).flatMap(key => c[key] ? [[key, c[key]]] : [])) as { counterparty?: string; description?: string; method?: string };
const logDetailText = (c: LogCandidate) => { const d = logDetails(c), parts = [d.counterparty && `取引先 ${d.counterparty}`, d.description && `取引内容 ${d.description}`, d.method && `取引方法 ${d.method}`].filter(Boolean); return parts.length ? [`入出金に記録する原文の項目：${parts.join("・")}`] : []; };
/** Canonical preview reads compose with this transaction; public writes are never nested. */
function snapshot(tx: SqlConnection): Lp2Store { return { initialize: async () => {}, close: async () => {}, transact: async () => fail("read_only", "読み取り専用です。"), read: async (_owner, work) => work(tx), query: async (_owner, sql, values) => tx.query(sql, values) }; }
/** Local adapters only. Every canonical writer runs inside the source owner's command transaction. */
/** A timestamptz as PostgreSQL prints it (e.g. "2026-10-22 10:01:02.123456+09"), with every field in range. */
function storedInstant(value:string) {
  const m=/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?([+-])(\d{2})(?::(\d{2}))?(?::(\d{2}))?$/.exec(value);
  if(!m) return false;
  const [year,month,day,hour,minute,second]=m.slice(1,7).map(Number),[offsetHour,offsetMinute,offsetSecond]=[m[8],m[9]??"0",m[10]??"0"].map(Number);
  return month>=1&&month<=12&&day>=1&&day<=new Date(Date.UTC(year,month,0)).getUTCDate()&&hour<24&&minute<60&&second<60&&offsetHour<=15&&offsetMinute<60&&offsetSecond<60;
}
const metricNames: Record<string, string> = { body_weight: "体重", body_temperature: "体温", resting_heart_rate: "安静時心拍数", condition: "体調", step_count: "歩数" };
const unitNames: Record<string, string> = { kg: "kg", celsius: "℃", bpm: "拍/分", score_1_5: "/5", steps: "歩" };
function effectLines(candidate: IngestionCandidate): string[] {
  // #200: a night's sleep and a measurement from a health export.
  if(candidate.kind==='sleep') {const c=candidate.content;return [`睡眠を追加: ${c.sleep_date} / 睡眠 ${c.sleep_minutes??'不明'}分${c.bed?` / 就床 ${c.bed.start}〜${c.bed.end}`:' / 就床区間なし'}`];}
  if(candidate.kind==='measurement') {const c=candidate.content;return [`計測を追加: ${metricNames[c.metric]??c.metric} ${c.value}${unitNames[c.unit]??c.unit} / ${c.measured_on}${c.source_label?` / 作成元 ${c.source_label}`:''}`];}
  return candidate.kind==='purchase'?[`購入・明細・支出を一緒に追加（日付 ${candidate.content.purchased_on??'不明'}）`,...candidate.content.lines.map(l=>`${l.name}: ${l.amount}円 / ${l.quantity??'数量不明'}${l.unit}`)]:candidate.kind==='payment'?[`既存の支出に${candidate.amount}円の口座出入金を追加（新しい支出は作成しません）`,...logDetailText(candidate)]:candidate.kind==='refund'?[`購入の支出に${candidate.amount}円の返金を追加し、口座への入金を記録（日付 ${candidate.refunded_on??'不明'}。新しい支出は作成せず、在庫は変わりません）`,...logDetailText(candidate)]:candidate.kind==='activity'?[`活動を追加: ${candidate.content.title??'就床'} / ${candidate.content.time.kind==='duration'?`${candidate.content.time.duration_minutes}分`:candidate.content.time.kind==='unknown'?'時間不明':`${candidate.content.time.start}〜${candidate.content.time.end}`}`,...(candidate.exercise?[`運動の実績を一緒に追加（${candidate.exercise.plan?'予定から記録':candidate.exercise.menu_ref?'メニューの種目':`種目${candidate.exercise.items?.length??0}件`}）`]:[])]:[`食事を追加: ${candidate.content.title} / ${candidate.content.occurred_on??'日付不明'}`,"指定した品目・数量だけ在庫に反映"];
}
/** Pending source-item states: received and not yet applied, reconciled or closed. */
const pendingStates=['needs_review','ready','failed','parsed','received'];
/**
 * #231 B09: the review flags of a source item x (with its ingestion item i and current interpretation v), one boolean column
 * per flag, read from stored structure as the preview reads it: identity peers by external id (or by content without one),
 * effects and links of those peers, the latest waiting version by receipt, a payment's chosen expense and account, and the
 * diary provenance's missing values and warnings. The codes are fixed constants, never input.
 */
const sqlList=(list:readonly string[])=>`ARRAY[${list.map(c=>`'${c}'`).join(',')}]::text[]`;
const sqlPending=`(${pendingStates.map(c=>`'${c}'`).join(',')})`;
const identityPeer="SELECT 1 FROM lp2.source_items p WHERE p.owner_id=x.owner_id AND p.connection_id=x.connection_id AND p.external_id=x.external_id AND p.id<>x.id";
const hasFacts=(alias:string)=>`(EXISTS(SELECT 1 FROM lp2.ingestion_effects e WHERE e.owner_id=${alias}.owner_id AND e.source_item_id=${alias}.id) OR EXISTS(SELECT 1 FROM lp2.ingestion_links l WHERE l.owner_id=${alias}.owner_id AND l.source_item_id=${alias}.id))`;
const diaryWarning=(codes:readonly string[])=>`EXISTS(SELECT 1 FROM lp2.diary_ingestion_provenance d CROSS JOIN LATERAL jsonb_array_elements(d.warnings) w WHERE d.owner_id=x.owner_id AND d.source_item_id=x.id AND w->>'code'=ANY(${sqlList(codes)}))`;
const reviewFlagSql:Readonly<Record<IngestionReviewFlag,string>>={
  applied_effects:"EXISTS(SELECT 1 FROM lp2.ingestion_effects e WHERE e.owner_id=x.owner_id AND e.source_item_id=x.id)",
  superseded_version:`(x.external_id IS NOT NULL AND x.state IN ${sqlPending} AND EXISTS(${identityPeer} AND p.state IN ${sqlPending} AND ((SELECT pi.received_at FROM lp2.ingestion_items pi WHERE pi.owner_id=p.owner_id AND pi.id=p.id),p.id)>(i.received_at,x.id)))`,
  prior_version_facts:`(x.external_id IS NOT NULL AND EXISTS(${identityPeer} AND ${hasFacts('p')}))`,
  missing_match:"COALESCE(v.candidate->>'kind' IN ('payment','refund') AND (v.candidate->>'transaction_id' IS NULL OR v.candidate->>'account_id' IS NULL),false)",
  changed_version:`(x.external_id IS NOT NULL AND EXISTS(${identityPeer}))`,
  duplicate_content:"(x.external_id IS NULL AND EXISTS(SELECT 1 FROM lp2.source_items p WHERE p.owner_id=x.owner_id AND p.connection_id=x.connection_id AND p.content_hash=x.content_hash AND p.id<>x.id))",
  diary_manual_review:diaryWarning(diaryManualReviewWarningCodes),
  no_candidate:"(v.candidate IS NULL OR jsonb_typeof(v.candidate)='null')",
  failed:"x.state='failed'",
  diary_missing_fields:"EXISTS(SELECT 1 FROM lp2.diary_ingestion_provenance d WHERE d.owner_id=x.owner_id AND d.source_item_id=x.id AND jsonb_array_length(d.missing_fields)>0)",
  diary_confirmation:diaryWarning(diaryConfirmationWarningCodes),
};
const reviewFlagNames=Object.keys(ingestionReviewFlags) as IngestionReviewFlag[];
/** The flag columns as a lateral subquery f over x, i and v. */
const reviewFlagsLateral=`CROSS JOIN LATERAL (SELECT ${reviewFlagNames.map(f=>`${reviewFlagSql[f]} AS ${f}`).join(',')}) f`;
const reviewItemFrom="lp2.source_items x JOIN lp2.ingestion_items i USING(owner_id,id) JOIN lp2.ingestion_interpretations v ON v.owner_id=x.owner_id AND v.source_item_id=x.id AND v.revision=i.interpretation_revision";
/** The review rank in SQL, folded from the same flag kinds as ingestionReviewPriority. */
const reviewRankSql=(()=>{const of=(kind:string)=>reviewFlagNames.filter(f=>ingestionReviewFlags[f]===kind).map(f=>`f.${f}`).join(' OR ');
  return `CASE WHEN x.state IN ('applied','reconciled','rejected') THEN ${ingestionReviewRank.settled} WHEN ${of('conflict')} THEN ${ingestionReviewRank.conflict} WHEN ${of('ambiguous')} THEN ${ingestionReviewRank.ambiguous} WHEN ${of('needs_review')} THEN ${ingestionReviewRank.needs_review} ELSE ${ingestionReviewRank.clear} END`;})();
export class Lp2IngestionService {
  constructor(private readonly store: Lp2Store) {}
  private async connection(tx: SqlConnection, owner: string, id: string): Promise<Connection> {
    const c = (await tx.query<Connection>("SELECT c.*,i.method,r.revision FROM lp2.source_connections c JOIN lp2.ingestion_connections i USING(owner_id,id) JOIN lp2.records r USING(owner_id,id) WHERE c.owner_id=$1 AND c.id=$2 AND r.status='active'", [owner,id])).rows[0];
    if (!c) fail("not_found", "取得元が見つかりません。",404); return c;
  }
  /** Canonical detail of a source fact, returning to the source item; a posting opens its parent transaction. */
  private href(id: string) {
    const back=encodeURIComponent(`/records/review?source=${id}`);
    return (e: { id: string; type: string; transaction_id: string | null }) => e.type==='purchase'?`/records/purchase/${e.id}?return=${back}`:e.type==='activity'?`/records/activity/${e.id}?return=${back}`:e.type==='food_entry'?`/domains/food?entry=${e.id}&return=${back}`:e.type==='exercise_entry'?`/records/exercise/${e.id}?return=${back}`:e.type==='sleep_observation'?`/records/sleep/${e.id}?return=${back}`:e.type==='health_measurement'?`/records/measurement/${e.id}?return=${back}`:e.type==='transaction'||e.type==='account_posting'?`/manage/money?f-kind=transactions&f-id=${e.transaction_id??e.id}&return=${back}`:null;
  }
  private async load(tx: SqlConnection, owner: string, id: string): Promise<IngestionItem> {
    const row = (await tx.query<IngestionItem & { revision: number }>(`SELECT s.*,c.name AS connection_name,k.method,i.observed_on::text,i.received_at::text,i.interpretation_revision,i.reason,v.candidate,r.revision FROM lp2.source_items s JOIN lp2.ingestion_items i USING(owner_id,id) JOIN lp2.source_connections c ON c.owner_id=s.owner_id AND c.id=s.connection_id JOIN lp2.ingestion_connections k ON k.owner_id=c.owner_id AND k.id=c.id JOIN lp2.ingestion_interpretations v ON v.owner_id=s.owner_id AND v.source_item_id=s.id AND v.revision=i.interpretation_revision JOIN lp2.records r ON r.owner_id=s.owner_id AND r.id=s.id WHERE s.owner_id=$1 AND s.id=$2`,[owner,id])).rows[0];
    if (!row) fail("not_found","取得した記録が見つかりません。",404);
    const link = this.href(id);
    const effects = (await tx.query<Omit<IngestionEffect, "href"> & { transaction_id: string | null }>(effectSql,[owner,id])).rows;
    const decisions = (await tx.query<IngestionItem["link_decisions"][number]>("SELECT decision_revision,action FROM lp2.ingestion_link_decisions WHERE owner_id=$1 AND source_item_id=$2 ORDER BY decision_revision",[owner,id])).rows;
    const links = (await tx.query<Omit<IngestionEffect, "href" | "applied_revision"> & { linked_revision: number; decision_revision: number; transaction_id: string | null }>("SELECT r.id,r.record_type AS type,r.revision,r.status,l.linked_revision,l.decision_revision,p.transaction_id FROM lp2.ingestion_links l JOIN lp2.records r ON r.owner_id=l.owner_id AND r.id=l.record_id LEFT JOIN lp2.account_postings p ON p.owner_id=r.owner_id AND p.id=r.id WHERE l.owner_id=$1 AND l.source_item_id=$2 ORDER BY l.decision_revision,r.id",[owner,id])).rows;
    const rule = (await tx.query<IngestionRuleApplication>("SELECT rule_id,rule_revision,max_amount,max_quantity::float8 AS max_quantity,valid_from::text,valid_to::text,product_ids FROM lp2.ingestion_rule_applications WHERE owner_id=$1 AND source_item_id=$2",[owner,id])).rows[0] ?? null;
    const { revision, ...item } = row;
    const review=await this.review(tx,owner,id,row.state);
    const history=links.map(l=>({...l,applied_revision:l.linked_revision,href:link(l)})), latest=decisions.at(-1);
    return { ...item, ref: ref(id,revision), review, rule_application: rule, effects: effects.map(e=>({...e,href:link(e)})), links: latest?.action==='link'?history.filter(l=>l.decision_revision===latest.decision_revision):[], link_decisions:decisions, link_history:history };
  }
  /** #231 B09: the item's review priority and flags, from stored structure. */
  private async review(tx: SqlConnection, owner: string, id: string, state: string): Promise<IngestionReview> {
    const row=(await tx.query<Record<IngestionReviewFlag,boolean>>(`SELECT f.* FROM ${reviewItemFrom} ${reviewFlagsLateral} WHERE x.owner_id=$1 AND x.id=$2`,[owner,id])).rows[0];
    const flags=row?reviewFlagNames.filter(f=>row[f]===true):[];
    return {priority:ingestionReviewPriority(state,flags),flags};
  }
  /** A source item's state change raises its revision: checked before SQL so exhaustion is a settled refusal. */
  private async touch(tx: SqlConnection, owner: string, item: { id: string; ref: RecordRef }, state: string, reason: string) {
    assertRevisable(item.ref.revision);
    await tx.query("UPDATE lp2.source_items SET state=$3 WHERE owner_id=$1 AND id=$2",[owner,item.id,state]);
    await tx.query("UPDATE lp2.ingestion_items SET reason=$3 WHERE owner_id=$1 AND id=$2",[owner,item.id,reason]);
    await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2",[owner,item.id]);
  }
  /** A corrected interpretation is a new immutable version; the counter is bounded like a revision. */
  private async interpret(tx: SqlConnection, owner: string, item: IngestionItem, candidate: IngestionCandidate) {
    assertRevisable(item.interpretation_revision);
    const revision=item.interpretation_revision+1;
    await tx.query("INSERT INTO lp2.ingestion_interpretations(owner_id,source_item_id,revision,candidate) VALUES($1,$2,$3,$4::jsonb)",[owner,item.id,revision,JSON.stringify(candidate)]);
    await tx.query("UPDATE lp2.ingestion_items SET interpretation_revision=$3 WHERE owner_id=$1 AND id=$2",[owner,item.id,revision]);
  }
  saveConnection(owner: string, raw: unknown) {
    const p=parse(connectionInput,raw);
    return runCommand(this.store,owner,"ingestion.connection.save",p,async tx=>{
      const current=p.id?await this.connection(tx,owner,p.id):null;
      assertRevisions(current?[ref(current.id,current.revision,"source_connection")]:[],p.expected_revisions);
      // #103: an AI source follows its permission; only ai.permission.grant and revoke change it.
      if(current?.method==='ai') fail("source_conflict","AIの相談の取得元は、AIの許可の付与と取消で変わります。");
      const id=p.id??await registerRecord(tx,owner,"source_connection");
      if(current) { assertRevisable(current.revision); await tx.query("UPDATE lp2.source_connections SET name=$3,authorized=$4,auto_apply=$5,external_send=false WHERE owner_id=$1 AND id=$2",[owner,id,p.name,p.authorized,p.authorized&&p.auto_apply]); await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2",[owner,id]); }
      else { await tx.query("INSERT INTO lp2.source_connections(owner_id,id,name,authorized,auto_apply,external_send) VALUES($1,$2,$3,$4,$5,false)",[owner,id,p.name,p.authorized,p.authorized&&p.auto_apply]); await tx.query("INSERT INTO lp2.ingestion_connections(owner_id,id,method) VALUES($1,$2,$3)",[owner,id,p.method]); }
      return {id,refs:[ref(id,(await this.connection(tx,owner,id)).revision,"source_connection")]};
    });
  }
  receive(owner: string, raw: unknown): Promise<IngestionResult> {
    const p=parse(receiveInput,raw);
    return runCommand(this.store,owner,"ingestion.receive",p,tx=>this.receiveInTransaction(tx,owner,p,false));
  }
  /**
   * Caller owns the outer owner transaction and operation. Only the AI Context service receives into an `ai` connection
   * (#103), each proposal tied to its Context; a direct receive into one is refused.
   */
  async receiveInTransaction(tx: SqlConnection, owner: string, p: z.infer<typeof receiveInput>, fromAiContext: boolean): Promise<IngestionResult> {
    assertRevisions([],p.expected_revisions); const c=await this.connection(tx,owner,p.connection_id);
    if((c.method==='ai')!==fromAiContext) fail("source_conflict","AIの相談の取得元には、相談からの提案だけが入ります。");
    if(!c.authorized) fail("source_stopped","取得元は停止中です。再認可してから取り込んでください。");
    const contentHash=hash(p.raw_text);
    // The same source identity, version and content replays the stored item instead of adding a second one.
    if(p.external_id) { const prior=(await tx.query<{id:string}>("SELECT id FROM lp2.source_items WHERE owner_id=$1 AND connection_id=$2 AND external_id=$3 AND source_revision IS NOT DISTINCT FROM $4 AND content_hash=$5 ORDER BY id LIMIT 1",[owner,c.id,p.external_id,p.source_revision,contentHash])).rows[0]; if(prior) {const item=await this.load(tx,owner,prior.id);return {id:item.id,source_item_id:item.id,duplicate:true,state:item.state,refs:[item.ref]};} }
    const prior=(await tx.query<{id:string}>("SELECT id FROM lp2.source_items WHERE owner_id=$1 AND connection_id=$2 AND (($3::text IS NOT NULL AND external_id=$3) OR ($3::text IS NULL AND content_hash=$4)) ORDER BY id LIMIT 1",[owner,c.id,p.external_id,contentHash])).rows[0];
    const reason=prior?(p.external_id?"同じ識別子の訂正版です。過去の反映を確認してください。":p.distinct_event?"別の出来事として取り込みました。":"同じ内容の取得があります。既処理を開くか、別の出来事として確認してください。"):(p.candidate?"反映前に内容を確認してください。":"原文を保存しました。記録の内容を入力してください。");
    const id=await registerRecord(tx,owner,"source_item");
    await tx.query("INSERT INTO lp2.source_items(owner_id,id,connection_id,external_id,source_revision,content_hash,raw_text,state) VALUES($1,$2,$3,$4,$5,$6,$7,'needs_review')",[owner,id,c.id,p.external_id,p.source_revision,contentHash,p.raw_text]);
    await tx.query("INSERT INTO lp2.ingestion_items(owner_id,id,observed_on,interpretation_revision,reason) VALUES($1,$2,$3,1,$4)",[owner,id,p.observed_on,reason]);
    await tx.query("INSERT INTO lp2.ingestion_interpretations(owner_id,source_item_id,revision,candidate) VALUES($1,$2,1,$3::jsonb)",[owner,id,JSON.stringify(p.candidate)]);
    if(prior&&p.external_id&&c.method!=='ai'&&(p.candidate?.kind==='sleep'||p.candidate?.kind==='measurement')) {
      const replaced=await this.replaceable(tx,owner,c.id,p.external_id,id,p.candidate);
      if(replaced) return this.replaceInTransaction(tx,owner,p.operation_key,id,replaced);
    }
    const rule=p.candidate && !prior && c.auto_apply ? await this.autoRule(tx,owner,c.id,p.candidate) : null;
    if(rule) {
      const preview=await this.previewInTransaction(tx,owner,id,p.candidate!);
      if(!preview.conflict&&!preview.similar.length) return this.applyInTransaction(tx,owner,{operation_key:p.operation_key,source_item_id:id,expected_revisions:preview.refs,acknowledge_similar:false,acknowledge_versions:false,preview_digest:preview.digest},rule);
    }
    return {id,source_item_id:id,state:"needs_review",refs:[ref(id,1)]};
  }
  /**
   * The bounded rule a new unique event satisfies without confirmation, or null. Scope: a dated purchase whose every line
   * names a prior-confirmed Product with an exact quantity and no stock effect; stock receipts always need review because a
   * date never decides their position against an observation. Any later edit of this source's applied facts stops automation.
   */
  private async autoRule(tx: SqlConnection, owner: string, connection: string, candidate: IngestionCandidate): Promise<IngestionRuleApplication & { connection_id: string } | null> {
    if(candidate.kind!=="purchase"||!candidate.content.purchased_on) return null;
    const c=candidate.content;
    if(c.inventory_states?.length||c.lines.some(l=>!l.product_id||l.stock_effect!=="none"||l.quantity===null)) return null;
    const changed=await tx.query("SELECT 1 FROM lp2.ingestion_effects e JOIN lp2.source_items s ON s.owner_id=e.owner_id AND s.id=e.source_item_id JOIN lp2.records r ON r.owner_id=e.owner_id AND r.id=e.record_id WHERE e.owner_id=$1 AND s.connection_id=$2 AND (r.revision<>e.applied_revision OR r.status<>'active') LIMIT 1",[owner,connection]);
    if(changed.rows.length) return null;
    const rules=(await tx.query<{id:string;revision:number;max_amount:number;max_quantity:string;valid_from:string;valid_to:string;product_ids:string[]}>("SELECT q.id,r.revision,q.max_amount,q.max_quantity::text,q.valid_from::text,q.valid_to::text,ARRAY(SELECT p.product_id FROM lp2.source_rule_products p WHERE p.owner_id=q.owner_id AND p.rule_id=q.id ORDER BY p.product_id) AS product_ids FROM lp2.source_rules q JOIN lp2.records r USING(owner_id,id) WHERE q.owner_id=$1 AND q.connection_id=$2 AND q.enabled AND r.status='active' AND $3::date BETWEEN q.valid_from AND q.valid_to ORDER BY q.id",[owner,connection,c.purchased_on])).rows;
    for(const rule of rules) {
      if(c.lines.every(l=>rule.product_ids.includes(l.product_id!))&&BigInt(purchaseAmounts(c.lines.map(l=>l.amount),c.paid_total).amount)<=BigInt(rule.max_amount)&&c.lines.reduce((s,l)=>s+quantityToScaled(l.quantity!)!,0n)<=quantityToScaled(Number(rule.max_quantity))!)
        return {rule_id:rule.id,rule_revision:rule.revision,max_amount:Number(rule.max_amount),max_quantity:Number(rule.max_quantity),valid_from:rule.valid_from,valid_to:rule.valid_to,product_ids:rule.product_ids,connection_id:connection};
    } return null;
  }
  /**
   * #200: the applied earlier version a changed health export version may replace without confirmation: the latest applied
   * version of the same identity, of the same kind, whose facts are all exactly as it applied them (no later edit by the
   * owner), with no version still waiting and no other record like the new one. Otherwise null, and it waits for review.
   */
  private async replaceable(tx: SqlConnection, owner: string, connection: string, externalId: string, id: string, candidate: Extract<IngestionCandidate, { kind: "sleep" | "measurement" }>) {
    const peers=(await tx.query<{id:string;state:string}>("SELECT s.id,s.state FROM lp2.source_items s JOIN lp2.ingestion_items i USING(owner_id,id) WHERE s.owner_id=$1 AND s.connection_id=$2 AND s.external_id=$3 AND s.id<>$4 ORDER BY i.received_at,s.id",[owner,connection,externalId,id])).rows;
    if(peers.some(p=>pendingStates.includes(p.state)||p.state==='reconciled')) return null;
    const applied=peers.filter(p=>p.state==='applied').at(-1);
    if(!applied) return null;
    const previous=await this.load(tx,owner,applied.id);
    if(previous.candidate?.kind!==candidate.kind||!previous.effects.length||previous.effects.some(e=>e.revision!==e.applied_revision||e.status!=='active')) return null;
    if((await this.healthSimilar(tx,owner,candidate,previous.effects.map(e=>e.id))).length) return null;
    return previous;
  }
  /** Cancels the earlier version's untouched facts and applies the new version in the receiving transaction. */
  private async replaceInTransaction(tx: SqlConnection, owner: string, operationKey: string, id: string, previous: IngestionItem): Promise<IngestionResult> {
    const undo=await this.cancellation(tx,owner,previous.id);
    await this.undo(tx,owner,undo,operationKey,'書き出し直しの新しい値で置き換え（原文保持）');
    const item=await this.load(tx,owner,id),created=await this.write(tx,owner,item.candidate!,operationKey),revisions=await this.stamp(tx,owner,id,created);
    await this.touch(tx,owner,item,"applied","書き出し直しの新しい値で自動更新");
    return {id,source_item_id:id,state:"applied",refs:[ref(id,item.ref.revision+1),ref(previous.id,previous.ref.revision+1),...created.map(r=>ref(r.id,revisions.get(r.id)!,r.type))]};
  }
  saveRule(owner: string, raw: unknown) {
    const p=parse(sourceRuleInput,raw);
    return runCommand(this.store,owner,"ingestion.rule.save",p,async tx=>{
      const connection=await this.connection(tx,owner,p.connection_id); if(!connection.authorized) fail("source_stopped","取得元を再認可してください。");
      if(connection.method==='ai') fail("source_conflict","AIの相談の候補は、確認なしに反映する規則の対象になりません。");
      const current=p.id?(await tx.query<{revision:number}>("SELECT r.revision FROM lp2.source_rules q JOIN lp2.records r USING(owner_id,id) WHERE q.owner_id=$1 AND q.id=$2",[owner,p.id])).rows[0]:null;
      if(p.id&&!current) fail("not_found","規則が見つかりません。",404);
      assertRevisions(current?[ref(p.id!,current.revision,"source_rule")]:[],p.expected_revisions);
      // Each mapping must have a prior explicitly confirmed applied purchase at this connection.
      for(const product of p.product_ids) {
        const evidence=await tx.query("SELECT 1 FROM lp2.ingestion_items i JOIN lp2.source_items s USING(owner_id,id) JOIN lp2.ingestion_effects e ON e.owner_id=i.owner_id AND e.source_item_id=i.id JOIN lp2.purchase_lines l ON l.owner_id=e.owner_id AND l.id=e.record_id JOIN lp2.records r ON r.owner_id=l.owner_id AND r.id=l.id WHERE i.owner_id=$1 AND s.connection_id=$2 AND l.product_id=$3 AND s.state='applied' AND i.reason='本人確認で反映' AND r.status='active' LIMIT 1",[owner,p.connection_id,product]);
        if(!evidence.rows.length) fail("source_rule_unconfirmed","この取得元で商品対応と初回購入を確認してから規則を作成してください。");
      }
      const id=p.id??await registerRecord(tx,owner,"source_rule");
      if(current) { assertRevisable(current.revision); await tx.query("UPDATE lp2.source_rules SET connection_id=$3,max_amount=$4,max_quantity=$5,valid_from=$6,valid_to=$7,enabled=$8 WHERE owner_id=$1 AND id=$2",[owner,id,p.connection_id,p.max_amount,p.max_quantity,p.valid_from,p.valid_to,p.enabled]);await tx.query("DELETE FROM lp2.source_rule_products WHERE owner_id=$1 AND rule_id=$2",[owner,id]);await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2",[owner,id]); }
      else await tx.query("INSERT INTO lp2.source_rules(owner_id,id,connection_id,max_amount,max_quantity,valid_from,valid_to,enabled) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",[owner,id,p.connection_id,p.max_amount,p.max_quantity,p.valid_from,p.valid_to,p.enabled]);
      for(const product of new Set(p.product_ids)) await tx.query("INSERT INTO lp2.source_rule_products(owner_id,rule_id,product_id) VALUES($1,$2,$3)",[owner,id,product]);
      return {id,refs:[ref(id,current?current.revision+1:1,"source_rule")]};
    });
  }
  /**
   * Active Activities that may be the same event as this candidate: overlapping intervals, untimed facts of the same day,
   * and across time kinds an untimed fact on a local day an interval touches (an interval's days are read in its own
   * timezone). Only a decision is asked for; nothing is merged or excluded from the time summary.
   */
  private async overlapping(tx: SqlConnection, owner: string, candidate: Extract<IngestionCandidate, { kind: "activity" }>) {
    const time=candidate.content.time;
    let start:string|null=null,end:string|null=null,first:string|null=null,last:string|null=null,day:string|null=null;
    if(time.kind==="interval") {const t=normalizeInterval(time);start=new Date(t.start*minuteMs).toISOString();end=new Date(t.end*minuteMs).toISOString();first=localDateAt(t.start,t.timezone);last=localDateAt(t.end-1,t.timezone);}
    else day=checkLocalDate(time.local_date);
    return (await tx.query<{id:string;title:string|null;revision:number}>(`SELECT a.id,a.title,r.revision FROM lp2.activities a JOIN lp2.records r ON r.owner_id=a.owner_id AND r.id=a.id WHERE a.owner_id=$1 AND r.status='active'
      AND (($2::timestamptz IS NOT NULL AND a.time_kind='interval' AND a.start_at<$3::timestamptz AND a.end_at>$2::timestamptz)
      OR ($2::timestamptz IS NOT NULL AND a.time_kind<>'interval' AND a.local_date BETWEEN $5::date AND $6::date)
      OR ($4::date IS NOT NULL AND a.time_kind<>'interval' AND a.local_date=$4::date)
      OR ($4::date IS NOT NULL AND a.time_kind='interval' AND (a.start_at AT TIME ZONE a.timezone)::date<=$4::date AND ((a.end_at-interval '1 minute') AT TIME ZONE a.timezone)::date>=$4::date)) ORDER BY a.id LIMIT 20`,[owner,start,end,day,first,last])).rows;
  }
  /** #200: active records the same health fact may already be: the same night's sleep, or the same metric on the same day. */
  private async healthSimilar(tx: SqlConnection, owner: string, candidate: Extract<IngestionCandidate, { kind: "sleep" | "measurement" }>, exclude: string[] = []) {
    const rows=candidate.kind==='sleep'
      ?(await tx.query<{id:string;revision:number}>("SELECT s.id,r.revision FROM lp2.sleep_observations s JOIN lp2.records r USING(owner_id,id) WHERE s.owner_id=$1 AND r.status='active' AND s.sleep_date=$2::date AND NOT s.id=ANY($3::uuid[]) ORDER BY s.id LIMIT 20",[owner,candidate.content.sleep_date,exclude])).rows
      :(await tx.query<{id:string;revision:number}>("SELECT h.id,r.revision FROM lp2.health_measurements h JOIN lp2.records r USING(owner_id,id) WHERE h.owner_id=$1 AND r.status='active' AND h.metric=$2 AND h.measured_on=$3::date AND NOT h.id=ANY($4::uuid[]) ORDER BY h.id LIMIT 20",[owner,candidate.content.metric,candidate.content.measured_on,exclude])).rows;
    const type=candidate.kind==='sleep'?'sleep_observation':'health_measurement',title=candidate.kind==='sleep'?`睡眠 ${candidate.content.sleep_date}`:`${metricNames[candidate.content.metric]??'計測'} ${candidate.content.measured_on}`;
    return rows.map(row=>({similar:{id:row.id,title,amount:"",href:`/records/${candidate.kind==='sleep'?'sleep':'measurement'}/${row.id}`},ref:ref(row.id,row.revision,type)}));
  }
  private async previewInTransaction(tx: SqlConnection, owner: string, id: string, override?: IngestionCandidate): Promise<IngestionPreview> {
    const item=await this.load(tx,owner,id),candidate=override??item.candidate;
    if(!candidate) return fail("source_candidate_required","記録する内容を入力してください。",422);
    const connection=await this.connection(tx,owner,item.connection_id);
    // #103: an AI proposal is previewed only while its permission, Context expiry and evidence still hold, as when applied.
    if(connection.method==='ai'&&!['applied','rejected','reconciled'].includes(item.state)) await checkAiProposal(tx,owner,item.id,new Date());
    const refs:RecordRef[]=[item.ref,ref(connection.id,connection.revision,"source_connection")];
    let conflict=item.state==="applied"||item.state==="reconciled"||item.effects.length>0;
    const similar:IngestionPreview["similar"]=[],versions:IngestionVersion[]=[];
    // Identity peers are complete: a truncated list must never hide an earlier canonical application.
    const peers=(await tx.query<{id:string;state:string}>("SELECT s.id,s.state FROM lp2.source_items s JOIN lp2.ingestion_items i USING(owner_id,id) WHERE s.owner_id=$1 AND s.connection_id=$2 AND (($3::text IS NOT NULL AND s.external_id=$3) OR ($3::text IS NULL AND s.content_hash=$4)) ORDER BY i.received_at,s.id",[owner,item.connection_id,item.external_id,item.content_hash])).rows;
    const prior=peers.filter(p=>p.id!==id),latest_version_id=peers.filter(p=>pendingStates.includes(p.state)).at(-1)?.id??id;
    for(const row of prior) {const previous=await this.load(tx,owner,row.id); refs.push(previous.ref,...[...previous.effects,...previous.link_history].map(e=>ref(e.id,e.revision,e.type)));if(!item.external_id)similar.push({id:previous.id,title:previous.reason,amount:"",href:`/records/review?source=${previous.id}`});versions.push({id:previous.id,source_revision:previous.source_revision,candidate:previous.candidate,state:previous.state,effects:previous.effects,links:previous.link_history});}
    // Existing canonical facts always require review/link. With no facts, explicitly choose the latest received candidate.
    const changedVersion=!!item.external_id&&prior.length>0;
    const hasPriorFacts=versions.some(v=>v.effects.length>0||v.links.length>0),version_selection_required=changedVersion&&!hasPriorFacts;
    if(changedVersion&&(hasPriorFacts||latest_version_id!==id)) conflict=true;
    if(candidate.kind==="purchase") {
      const rows=(await tx.query<{id:string;title:string;amount:string;revision:number}>("SELECT p.id,p.title,t.amount::text,r.revision FROM lp2.purchases p JOIN lp2.transactions t ON t.owner_id=p.owner_id AND t.purchase_id=p.id AND t.kind='expense' JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.id WHERE p.owner_id=$1 AND r.status='active' AND (p.purchased_on=$2::date AND t.amount=$3) ORDER BY p.id LIMIT 50",[owner,candidate.content.purchased_on,purchaseAmounts(candidate.content.lines.map(l=>l.amount),candidate.content.paid_total).amount])).rows;
      for(const row of rows) {similar.push({...row,href:`/records/purchase/${row.id}`});refs.push(ref(row.id,row.revision,"purchase"));}
      const ids=candidate.content.lines.flatMap(l=>l.product_id?[l.product_id]:[]);
      const targets=(await tx.query<{id:string;record_type:string;revision:number}>("SELECT id,record_type,revision FROM lp2.records WHERE owner_id=$1 AND (id=ANY($2::uuid[]) OR id IN (SELECT id FROM lp2.inventory_states WHERE owner_id=$1 AND product_id=ANY($2::uuid[]))) ORDER BY id",[owner,ids])).rows;
      refs.push(...targets.map(r=>ref(r.id,r.revision,r.record_type)));
      for(const l of candidate.content.lines) if(l.product_id) {const product=(await tx.query<{name:string;unit:string;product_kind:string;status:string}>("SELECT p.name,p.unit,p.product_kind,r.status FROM lp2.products p JOIN lp2.records r USING(owner_id,id) WHERE p.owner_id=$1 AND p.id=$2",[owner,l.product_id])).rows[0];if(!product||product.status!=='active'||product.name!==l.name||product.unit!==l.unit||product.product_kind!==l.product_kind)conflict=true;}
      for(const l of candidate.content.lines) if(l.product_id&&(l.stock_effect??(l.product_kind==='durable'?'none':'receive'))==='receive'&&!l.stock_position) {if((await tx.query("SELECT 1 FROM lp2.stock_observations WHERE owner_id=$1 AND product_id=$2 LIMIT 1",[owner,l.product_id])).rows.length) conflict=true;}
    } else if(candidate.kind==="payment") {
      if(!candidate.transaction_id||!candidate.account_id) conflict=true;
      else {const target=(await tx.query<{purchase_id:string|null;kind:string}>("SELECT purchase_id,kind FROM lp2.transactions WHERE owner_id=$1 AND id=$2",[owner,candidate.transaction_id])).rows[0];if(!target||!target.purchase_id||target.kind!=='expense')conflict=true;else refs.push(...await new Lp2FinanceService(this.store).postRefsInTransaction(tx,owner,candidate.transaction_id,[candidate.account_id]));}
    } else if(candidate.kind==="refund") {
      // #180: the purchase's expense and the account the money returned to are chosen by the owner, as for a payment.
      if(!candidate.transaction_id||!candidate.account_id) conflict=true;
      else {
        const target=(await tx.query<{purchase_id:string|null;kind:string;amount:string;refunded:string}>("SELECT t.purchase_id,t.kind,t.amount::text,(SELECT COALESCE(sum(f.amount::bigint::numeric),0) FROM lp2.transactions f JOIN lp2.records fr ON fr.owner_id=f.owner_id AND fr.id=f.id WHERE f.owner_id=t.owner_id AND f.refund_of=t.id AND fr.status='active')::text AS refunded FROM lp2.transactions t JOIN lp2.records r ON r.owner_id=t.owner_id AND r.id=t.id WHERE t.owner_id=$1 AND t.id=$2 AND r.status='active'",[owner,candidate.transaction_id])).rows[0];
        const account=(await tx.query<{id:string;record_type:string;revision:number}>("SELECT id,record_type,revision FROM lp2.records WHERE owner_id=$1 AND id=$2 AND record_type='account' AND status='active'",[owner,candidate.account_id])).rows[0];
        // More than is still unrefunded is shown as a conflict here rather than refused only when applied.
        if(!target||!target.purchase_id||target.kind!=='expense'||!account||BigInt(candidate.amount)>BigInt(target.amount)-BigInt(target.refunded)) conflict=true;
        else refs.push(...await new Lp2Service(this.store).purchaseRefsInTransaction(tx,owner,target.purchase_id),ref(account.id,account.revision,account.record_type));
      }
    } else if(candidate.kind==="food") refs.push(...await new Lp2FoodService(this.store).refsInTransaction(tx,owner,candidate.content));
    else if(candidate.kind==="sleep"||candidate.kind==="measurement") for(const row of await this.healthSimilar(tx,owner,candidate)) {similar.push(row.similar);refs.push(row.ref);}
    else {
      for(const row of await this.overlapping(tx,owner,candidate)) {similar.push({id:row.id,title:row.title??"活動",amount:"",href:`/records/activity/${row.id}`});refs.push(ref(row.id,row.revision,"activity"));}
      if(candidate.exercise&&candidate.content.activity_kind!=='generic') fail("invalid_input","運動の実績は一般の活動にだけ付けられます。",422);
      if(candidate.exercise) refs.push(...await new Lp2ExerciseService(this.store).attachRefsInTransaction(tx,owner,candidate.exercise));
    }
    const unique=[...new Map(refs.map(r=>[r.id,r])).values()].sort((a,b)=>a.id.localeCompare(b.id));
    const effects=effectLines(candidate);
    const linkable=changedVersion&&item.state!=="applied"&&item.state!=="reconciled"&&versions.some(v=>v.effects.some(e=>e.status==="active"));
    if(version_selection_required) effects.push('最後に受け取った未反映の候補を採用し、同じ識別子の他の未反映の候補を中止します。取得版の文字列から新旧は判断しません。原文と解釈は履歴に残します。');
    return {item,candidate,refs:unique,similar,effects,conflict,versions,linkable,version_selection_required,latest_version_id,digest:hash({id,candidate,refs:unique,similar,effects,conflict,linkable,version_selection_required,latest_version_id})};
  }
  /**
   * #180: purchase expenses a payment candidate may be for: the same amount on the same day, with nothing posted to them yet.
   * A proposal for the review to preselect only when exactly one fits; the owner still confirms it, and a refund gets none.
   */
  matches(owner: string, id: string) {
    parse(uuid,id);
    return this.store.read(owner,async tx=>{
      const c=(await this.load(tx,owner,id)).candidate;
      if(c?.kind!=='payment'||!c.paid_on) return {items:[] as {id:string;title:string;amount:number}[]};
      const items=(await tx.query<{id:string;title:string;amount:number}>("SELECT t.id,p.title,t.amount FROM lp2.transactions t JOIN lp2.records r ON r.owner_id=t.owner_id AND r.id=t.id JOIN lp2.purchases p ON p.owner_id=t.owner_id AND p.id=t.purchase_id WHERE t.owner_id=$1 AND r.status='active' AND t.kind='expense' AND t.amount=$2 AND p.purchased_on=$3::date AND NOT EXISTS(SELECT 1 FROM lp2.account_postings q JOIN lp2.records qr ON qr.owner_id=q.owner_id AND qr.id=q.id WHERE q.owner_id=t.owner_id AND q.transaction_id=t.id AND qr.status='active') ORDER BY t.id LIMIT 2",[owner,c.amount,c.paid_on])).rows;
      return {items};
    });
  }
  preview(owner: string, raw: unknown) {const p=parse(ingestionPreviewInput,raw); return this.store.read(owner,tx=>this.previewInTransaction(tx,owner,p.source_item_id,p.candidate));}
  /** Runs the canonical writer and returns exactly the records it created, from its own result, never by scanning the owner. */
  private async write(tx: SqlConnection, owner: string, candidate: IngestionCandidate, operationKey: string): Promise<Created[]> {
    if(candidate.kind==='purchase') return (await new Lp2Service(this.store).createPurchaseInTransaction(tx,owner,candidate.content)).refs.filter(r=>purchaseFacts.has(r.type)).map(r=>({id:r.id,type:r.type}));
    if(candidate.kind==='activity') {
      // #161: the Activity and its exercise detail in this one transaction; both carry the provenance.
      const content=candidate.exercise?{...candidate.content,domains:[...new Set([...candidate.content.domains,"exercise" as const])]}:candidate.content;
      const activity=(await new Lp2ActivityService(this.store).createInTransaction(tx,owner,content)).activity_id;
      if(!candidate.exercise) return [{id:activity,type:"activity"}];
      const session=await new Lp2ExerciseService(this.store).attachInTransaction(tx,owner,{...candidate.exercise,activity:ref(activity,1,"activity")});
      return [{id:activity,type:"activity"},{id:session.entry_id,type:"exercise_entry"}];
    }
    if(candidate.kind==='food') {
      const food=new Lp2FoodService(this.store),result=await food.recordInTransaction(tx,owner,{...candidate.content,expected_revisions:await food.refsInTransaction(tx,owner,candidate.content)});
      const movements=(await tx.query<{movement_id:string}>("SELECT movement_id FROM lp2.food_parts WHERE owner_id=$1 AND entry_id=$2 AND entry_revision=1 AND movement_id IS NOT NULL ORDER BY movement_id",[owner,result.entry_id])).rows;
      return [...result.refs.map(r=>({id:r.id,type:r.type})),...movements.map(m=>({id:m.movement_id,type:"stock_movement"}))];
    }
    if(candidate.kind==='sleep') {const r=await new Lp2HealthService(this.store).createSleepInTransaction(tx,owner,candidate.content);return [{id:r.sleep_id,type:"sleep_observation"},...(r.activity_id?[{id:r.activity_id,type:"activity"}]:[])];}
    if(candidate.kind==='measurement') return [{id:(await new Lp2HealthService(this.store).createMeasurementInTransaction(tx,owner,candidate.content)).measurement_id,type:"health_measurement"}];
    if(!candidate.transaction_id||!candidate.account_id) return fail("source_match_required","購入の支出と口座を選択してください。");
    const finance=new Lp2FinanceService(this.store),account=candidate.account_id;
    const post=async(transaction:string,direction:'in'|'out',paid_on:string|null)=>(await finance.postInTransaction(tx,owner,{operation_key:operationKey,transaction_id:transaction,expected_revisions:await finance.postRefsInTransaction(tx,owner,transaction,[account]),postings:[{account_id:account,direction,amount:candidate.amount,paid_on,...logDetails(candidate)}]})).posting_ids.map(id=>({id,type:"account_posting"}));
    if(candidate.kind==='payment') return post(candidate.transaction_id,'out',candidate.paid_on);
    // #180: the refund of the purchase's expense, then the money coming back into the account, in this one transaction.
    const purchases=new Lp2Service(this.store),purchase=(await tx.query<{purchase_id:string}>("SELECT purchase_id FROM lp2.transactions WHERE owner_id=$1 AND id=$2",[owner,candidate.transaction_id])).rows[0];
    const refund=await purchases.refundInTransaction(tx,owner,{operation_key:operationKey,transaction_id:candidate.transaction_id,amount:candidate.amount,expected_revisions:await purchases.purchaseRefsInTransaction(tx,owner,purchase.purchase_id)});
    return [{id:refund.transaction_id,type:"transaction"},...await post(refund.transaction_id,'in',candidate.refunded_on)];
  }
  private async applyInTransaction(tx: SqlConnection,owner:string,p:Action,rule:(IngestionRuleApplication & { connection_id: string })|null=null):Promise<IngestionResult> {
    const preview=await this.previewInTransaction(tx,owner,p.source_item_id,p.candidate);
    assertRevisions(preview.refs,p.expected_revisions);
    if(p.preview_digest!==preview.digest) fail("source_preview_changed","反映する差分を確認し直してください。");
    if(preview.conflict) fail("source_conflict","訂正版・反映済み・不足情報を確認してください。過去の事実は変更していません。");
    if(preview.version_selection_required&&!p.acknowledge_versions) fail("source_version_selection_required","同じ識別子の候補を比較し、最後に受け取った未反映の候補を採用することを確認してください。");
    if(preview.similar.length&&!p.acknowledge_similar) fail("source_similar","似た記録を確認し、別の出来事か判断してください。");
    const c=await this.connection(tx,owner,preview.item.connection_id);
    if(!c.authorized||(rule&&!c.auto_apply)) fail("source_stopped","取得元が停止されています。");
    // #103: an AI proposal is applied only while its permission, Context expiry and evidence still hold.
    if(c.method==='ai') await checkAiProposal(tx,owner,preview.item.id,new Date());
    if(!['needs_review','ready','failed','parsed','received'].includes(preview.item.state)) fail("source_conflict","この候補は反映できません。");
    assertRevisable(preview.item.ref.revision);
    const superseded=preview.version_selection_required?preview.versions.filter(v=>['needs_review','ready','failed','parsed','received'].includes(v.state)):[];
    for(const v of superseded) assertRevisable(preview.refs.find(r=>r.id===v.id)!.revision);
    const created=await this.write(tx,owner,preview.candidate,p.operation_key),revisions=await this.stamp(tx,owner,preview.item.id,created);
    if(rule) await tx.query("INSERT INTO lp2.ingestion_rule_applications(owner_id,source_item_id,rule_id,rule_revision,connection_id,max_amount,max_quantity,valid_from,valid_to,product_ids) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",[owner,preview.item.id,rule.rule_id,rule.rule_revision,rule.connection_id,rule.max_amount,rule.max_quantity,rule.valid_from,rule.valid_to,rule.product_ids]);
    if(p.candidate&&canonical(p.candidate)!==canonical(preview.item.candidate)) await this.interpret(tx,owner,preview.item,p.candidate);
    for(const v of superseded) await this.touch(tx,owner,{id:v.id,ref:preview.refs.find(r=>r.id===v.id)!},'rejected',`取得版 ${preview.item.source_revision??preview.item.id} の候補を本人が採用したため、この未反映の候補を中止`);
    await this.touch(tx,owner,preview.item,"applied",rule?"限定規則で自動反映":"本人確認で反映");
    return {id:preview.item.id,source_item_id:preview.item.id,state:"applied",refs:[ref(preview.item.id,preview.item.ref.revision+1),...superseded.map(v=>ref(v.id,preview.refs.find(r=>r.id===v.id)!.revision+1)),...created.map(r=>ref(r.id,revisions.get(r.id)!,r.type))]};
  }
  /** Only records this application created carry its provenance; reused Products, accounts and states never do. */
  private async stamp(tx: SqlConnection, owner: string, item: string, created: Created[]) {
    const revisions=new Map((await tx.query<{id:string;revision:number}>("SELECT id,revision FROM lp2.records WHERE owner_id=$1 AND id=ANY($2::uuid[])",[owner,created.map(r=>r.id)])).rows.map(r=>[r.id,r.revision]));
    for(const r of created) {await tx.query("UPDATE lp2.records SET source_item_id=$3 WHERE owner_id=$1 AND id=$2",[owner,r.id,item]);await tx.query("INSERT INTO lp2.ingestion_effects(owner_id,source_item_id,record_id,applied_revision) VALUES($1,$2,$3,$4)",[owner,item,r.id,revisions.get(r.id)]);}
    return revisions;
  }
  apply(owner:string,raw:unknown) {const p=parse(sourceActionInput,raw);return runCommand(this.store,owner,"ingestion.apply",p,tx=>this.applyInTransaction(tx,owner,p));}
  /**
   * #200: candidates the owner checked together in one list, applied in one transaction. Each must preview exactly as listed,
   * with no similar record, no changed version and nothing missing, and must be clear by its review flags (#231 B09: no value
   * the diary asks to check); any other refuses the whole batch for one-by-one review.
   */
  applyBatch(owner:string,raw:unknown) {const p=parse(batchApplyInput,raw);return runCommand(this.store,owner,"ingestion.apply_batch",p,async tx=>{
    assertRevisions([],p.expected_revisions);
    if(new Set(p.items.map(i=>i.source_item_id)).size!==p.items.length) fail("invalid_input","同じ候補が2回含まれています。",422);
    const results:IngestionResult[]=[];
    for(const item of p.items) {
      const preview=await this.previewInTransaction(tx,owner,item.source_item_id);
      if(preview.conflict||preview.similar.length||preview.version_selection_required) fail("source_batch_review","似た記録・訂正版・不足のある候補は、1件ずつ確認してください。");
      // #231 B09: only a clear candidate joins a batch; one whose values the diary asks to check, or with nothing to apply, is decided on its own.
      if(preview.item.review.priority!=="clear") fail("source_batch_review","確認が必要な値・訂正版・不足のある候補は、1件ずつ確認してください。");
      results.push(await this.applyInTransaction(tx,owner,{operation_key:p.operation_key,source_item_id:item.source_item_id,expected_revisions:preview.refs,preview_digest:item.preview_digest,acknowledge_similar:false,acknowledge_versions:false}));
    }
    return {id:results[0].id,refs:results.flatMap(r=>r.refs)};
  });}
  /** #200: what one file import covered, one row per data type; a period with no samples is covered with nothing recorded. */
  recordCoverage(owner:string,raw:unknown) {const p=parse(coverageInput,raw);return runCommand(this.store,owner,"ingestion.coverage.record",p,async tx=>{
    assertRevisions([],p.expected_revisions);const c=await this.connection(tx,owner,p.connection_id);
    if(c.method==='ai') fail("source_conflict","AIの相談の取得元には、取得範囲を記録しません。");
    if(!c.authorized) fail("source_stopped","取得元は停止中です。再認可してから取り込んでください。");
    const refs:RecordRef[]=[];
    for(const period of p.periods) {
      const id=await registerRecord(tx,owner,"coverage");
      await tx.query("INSERT INTO lp2.coverage(owner_id,id,connection_id,data_type,from_date,to_date,state,timezone,source_label,sample_count) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",[owner,id,c.id,period.data_type,period.from_date,period.to_date,period.state,canonicalTimezone(period.timezone),period.source_label,period.sample_count]);
      refs.push(ref(id,1,"coverage"));
    }
    return {id:refs[0].id,refs};
  });}
  /**
   * A changed source version reviewed against the facts an earlier version created. Nothing canonical changes: the exact
   * revisions compared are recorded, so a user's own later edit stays as it is. Correcting those facts is done in their detail.
   */
  link(owner:string,raw:unknown) {const p=parse(sourceActionInput,raw);return runCommand(this.store,owner,"ingestion.link",p,async tx=>{
    const preview=await this.previewInTransaction(tx,owner,p.source_item_id,p.candidate);
    assertRevisions(preview.refs,p.expected_revisions);
    if(p.preview_digest!==preview.digest) fail("source_preview_changed","照合する内容を確認し直してください。");
    if(!preview.linkable) fail("source_conflict","照合できる既存の記録がありません。");
    const targets=[...new Map(preview.versions.flatMap(v=>v.effects.filter(e=>e.status==="active")).map(e=>[e.id,e])).values()];
    assertRevisable(preview.item.ref.revision);
    const decision=preview.item.ref.revision+1;
    await tx.query("INSERT INTO lp2.ingestion_link_decisions(owner_id,source_item_id,decision_revision,action) VALUES($1,$2,$3,'link')",[owner,preview.item.id,decision]);
    for(const e of targets) await tx.query("INSERT INTO lp2.ingestion_links(owner_id,source_item_id,decision_revision,record_id,linked_revision) VALUES($1,$2,$3,$4,$5)",[owner,preview.item.id,decision,e.id,e.revision]);
    if(p.candidate&&canonical(p.candidate)!==canonical(preview.item.candidate)) await this.interpret(tx,owner,preview.item,p.candidate);
    await this.touch(tx,owner,preview.item,"reconciled","訂正版を既存の記録と照合済み（本人確認・記録は変更なし）");
    return {id:preview.item.id,source_item_id:preview.item.id,state:"reconciled",refs:[ref(preview.item.id,preview.item.ref.revision+1)]};
  });}
  /** Undo only the reconciliation decision. All compared revisions and all canonical facts remain untouched. */
  unlink(owner:string,raw:unknown) {const p=parse(sourceActionInput,raw);return runCommand(this.store,owner,"ingestion.unlink",p,async tx=>{
    const item=await this.load(tx,owner,p.source_item_id);assertRevisions([item.ref],p.expected_revisions);
    if(item.state!=='reconciled'||!item.links.length) fail('source_conflict','解除できる照合がありません。');
    assertRevisable(item.ref.revision);
    await tx.query("INSERT INTO lp2.ingestion_link_decisions(owner_id,source_item_id,decision_revision,action) VALUES($1,$2,$3,'unlink')",[owner,item.id,item.ref.revision+1]);
    await this.touch(tx,owner,item,'needs_review','既存の記録との照合を解除しました。正本は変更せず、比較した版は履歴に残しています。');
    return {id:item.id,source_item_id:item.id,state:'needs_review',refs:[ref(item.id,item.ref.revision+1)]};
  });}
  redact(owner:string,raw:unknown) {const p=parse(sourceActionInput,raw);return runCommand(this.store,owner,'ingestion.raw.redact',p,async tx=>{
    const item=await this.load(tx,owner,p.source_item_id);assertRevisions([item.ref],p.expected_revisions);assertRevisable(item.ref.revision);
    await tx.query("UPDATE lp2.source_items SET raw_text='' WHERE owner_id=$1 AND id=$2",[owner,item.id]);
    await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2",[owner,item.id]);
    return {id:item.id,refs:[ref(item.id,item.ref.revision+1)]};
  });}
  /**
   * Full erasure of one received item (DATA-05): its raw text and every interpreted candidate are emptied; the identity
   * kept to recognize a re-import (connection, external id, version, content hash) and the confirmed facts stay. LP2
   * keeps no derived search index or cache of this text, and operation results never contain it. A waiting item is
   * closed as rejected, since nothing is left to review.
   */
  erase(owner:string,raw:unknown) {const p=parse(sourceActionInput,raw);return runCommand(this.store,owner,'ingestion.erase',p,async tx=>{
    const item=await this.load(tx,owner,p.source_item_id);assertRevisions([item.ref],p.expected_revisions);assertRevisable(item.ref.revision);
    await tx.query("UPDATE lp2.source_items SET raw_text='',state=CASE WHEN state IN ('received','parsed','needs_review','ready','failed') THEN 'rejected' ELSE state END WHERE owner_id=$1 AND id=$2",[owner,item.id]);
    await tx.query("UPDATE lp2.ingestion_interpretations SET candidate=NULL WHERE owner_id=$1 AND source_item_id=$2 AND candidate IS NOT NULL",[owner,item.id]);
    await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2",[owner,item.id]);
    return {id:item.id,refs:[ref(item.id,item.ref.revision+1)]};
  });}
  private async cancellation(tx:SqlConnection,owner:string,id:string) {
    const item=await this.load(tx,owner,id);if(item.state!=='applied'||!item.effects.length) return fail('source_conflict','反映済みの記録を指定してください。');
    // A user's later correction is preserved, even if the cancellation caller knows its current revision.
    if(item.effects.some(e=>e.revision!==e.applied_revision||e.status!=='active')) return fail('source_conflict','反映後に本人訂正・後続の変更があります。各記録の詳細で確認してください。');
    const refs=[item.ref,...item.effects.map(e=>ref(e.id,e.revision,e.type))];
    let food:IngestionCancelPreview['food']=null;
    for(const e of item.effects) {
      if(e.type==='purchase') refs.push(...await new Lp2Service(this.store).purchaseRefsInTransaction(tx,owner,e.id));
      if(e.type==='food_entry') {food=await new Lp2FoodService(snapshot(tx)).preview(owner,{action:'cancel',entry_id:e.id});refs.push(...food.refs);}
      if(e.type==='exercise_entry') refs.push(...await new Lp2ExerciseService(this.store).cancelRefsInTransaction(tx,owner,e.id));
      if(e.type==='sleep_observation') refs.push(...await new Lp2HealthService(this.store).sleepRefsInTransaction(tx,owner,e.id));
      // #180: a refund from a payment log; the purchase it returned money for is checked as when it was applied.
      if(e.type==='transaction'&&!item.effects.some(x=>x.type==='purchase')) {const refund=(await tx.query<{purchase_id:string}>("SELECT purchase_id FROM lp2.transactions WHERE owner_id=$1 AND id=$2 AND kind='refund'",[owner,e.id])).rows[0];if(refund)refs.push(...await new Lp2Service(this.store).purchaseRefsInTransaction(tx,owner,refund.purchase_id));}
      if(e.type==='account_posting') {const posting=(await tx.query<{transaction_id:string;account_id:string}>("SELECT transaction_id,account_id FROM lp2.account_postings WHERE owner_id=$1 AND id=$2",[owner,e.id])).rows[0];refs.push(...await new Lp2FinanceService(this.store).postRefsInTransaction(tx,owner,posting.transaction_id,[posting.account_id]));}
    }
    const unique=[...new Map(refs.map(r=>[r.id,r])).values()].sort((a,b)=>a.id.localeCompare(b.id));
    return {item,refs:unique,food,digest:hash({action:'cancel',id,refs:unique,food}),effects:['この取得で新しく作成した事実を取り消します。保存した原文・解釈履歴は残ります。']};
  }
  cancelPreview(owner:string,id:string) {parse(uuid,id);return this.store.read(owner,tx=>this.cancellation(tx,owner,id));}
  cancel(owner:string,raw:unknown) {const p=parse(sourceActionInput,raw);return runCommand(this.store,owner,'ingestion.cancel',p,async tx=>{
    const preview=await this.cancellation(tx,owner,p.source_item_id);assertRevisions(preview.refs,p.expected_revisions);if(preview.digest!==p.preview_digest)return fail('source_preview_changed','取消の差分を確認し直してください。');
    return this.undo(tx,owner,preview,p.operation_key,'反映した事実を取消（原文保持）');
  });}
  /** Cancels exactly the facts an applied item created, checked by cancellation(), and closes the item with the reason. */
  private async undo(tx:SqlConnection,owner:string,preview:Awaited<ReturnType<Lp2IngestionService["cancellation"]>>,operationKey:string,reason:string):Promise<IngestionResult> {
    if(preview.food?.blocking) fail('food_conflict',preview.food.blocking.message);
    const effects=preview.item.effects;
    const purchase=effects.find(e=>e.type==='purchase'),food=effects.find(e=>e.type==='food_entry'),activity=effects.find(e=>e.type==='activity'),exercise=effects.find(e=>e.type==='exercise_entry');
    const sleep=effects.find(e=>e.type==='sleep_observation'),measurement=effects.find(e=>e.type==='health_measurement'),health=new Lp2HealthService(this.store);
    if(purchase){const service=new Lp2Service(this.store);await service.cancelPurchaseInTransaction(tx,owner,{purchase_id:purchase.id,expected_revisions:await service.purchaseRefsInTransaction(tx,owner,purchase.id)});}
    else if(food){const service=new Lp2FoodService(this.store);await service.cancelInTransaction(tx,owner,{entry_id:food.id,expected_revisions:preview.food!.refs,impact_acknowledgement:preview.food!.acknowledgement});}
    else if(exercise){const service=new Lp2ExerciseService(this.store);await service.cancelInTransaction(tx,owner,{entry_id:exercise.id,expected_revisions:await service.cancelRefsInTransaction(tx,owner,exercise.id)});}
    // #200: a sleep record cancels its bed interval with it, so it goes before the Activity branch.
    else if(sleep) await health.cancelSleepInTransaction(tx,owner,{operation_key:operationKey,sleep_id:sleep.id,expected_revisions:await health.sleepRefsInTransaction(tx,owner,sleep.id)});
    else if(measurement) await health.cancelMeasurementInTransaction(tx,owner,{operation_key:operationKey,measurement_id:measurement.id,expected_revisions:[ref(measurement.id,measurement.revision,'health_measurement')]});
    else if(activity) await new Lp2ActivityService(this.store).cancelInTransaction(tx,owner,{activity_id:activity.id,expected_revisions:[ref(activity.id,activity.revision,'activity')]});
    else for(const posting of effects.filter(e=>e.type==='account_posting')) {
      const row=(await tx.query<{transaction_id:string;revision:number}>("SELECT p.transaction_id,r.revision FROM lp2.account_postings p JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.transaction_id WHERE p.owner_id=$1 AND p.id=$2",[owner,posting.id])).rows[0];
      assertRevisable(posting.revision);assertRevisable(row.revision);
      await tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2",[owner,posting.id]);await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2",[owner,row.transaction_id]);
    }
    // #180: a refund it created is cancelled after its posting, and the expense it was a refund of moves on, as when it was made.
    if(!purchase) for(const created of effects.filter(e=>e.type==='transaction')) {
      const refund=(await tx.query<{refund_of:string;revision:number}>("SELECT t.refund_of,r.revision FROM lp2.transactions t JOIN lp2.records r ON r.owner_id=t.owner_id AND r.id=t.refund_of WHERE t.owner_id=$1 AND t.id=$2 AND t.kind='refund'",[owner,created.id])).rows[0];
      if(!refund) continue;
      const current=(await tx.query<{revision:number}>("SELECT revision FROM lp2.records WHERE owner_id=$1 AND id=$2",[owner,created.id])).rows[0];
      assertRevisable(current.revision);assertRevisable(refund.revision);
      await tx.query("UPDATE lp2.records SET status='cancelled',revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2",[owner,created.id]);await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2",[owner,refund.refund_of]);
    }
    await this.touch(tx,owner,preview.item,'rejected',reason);return {id:preview.item.id,state:'rejected',refs:[ref(preview.item.id,preview.item.ref.revision+1)]};
  }
  reject(owner:string,raw:unknown) {const p=parse(sourceActionInput,raw);return runCommand(this.store,owner,"ingestion.reject",p,async tx=>{const item=await this.load(tx,owner,p.source_item_id);assertRevisions([item.ref],p.expected_revisions);if(item.state==='reconciled') fail('source_conflict','先に既存の記録との照合を解除してください。');if(item.state==='applied'||item.effects.length) fail("source_conflict","反映済みの事実は各記録の詳細から取り消してください。原文の削除とは別操作です。");await this.touch(tx,owner,item,'rejected','候補の反映を中止');return {id:item.id,refs:[ref(item.id,item.ref.revision+1)]};});}
  retry(owner:string,raw:unknown) {const p=parse(sourceActionInput,raw);return runCommand(this.store,owner,"ingestion.retry",p,async tx=>{const item=await this.load(tx,owner,p.source_item_id);assertRevisions([item.ref],p.expected_revisions);if(item.state==='applied'||item.state==='reconciled'||item.effects.length) fail("source_conflict","反映済みの結果を開いてください。");if(!(await this.connection(tx,owner,item.connection_id)).authorized) fail("source_stopped","取得元を再認可してください。");if(!p.candidate&&!item.raw_text&&!item.candidate) fail("source_empty","原文も候補も残っていないため、再処理できません。",409);if(p.candidate) await this.interpret(tx,owner,item,p.candidate);await this.touch(tx,owner,item,'needs_review','再処理の内容を確認してください');return {id:item.id,refs:[ref(item.id,item.ref.revision+1)]};});}
  get(owner:string,id:string) {parse(uuid,id);return this.store.read(owner,tx=>this.load(tx,owner,id));}
  /** Received items page newest first (or by review priority, #231 B09), the other kinds by id; each cursor is query-bound and totals are exact counts, never a materialized owner list. */
  list(owner:string,raw:unknown) {const p=parse(ingestionListInput,raw);return this.store.read(owner,async tx=>{
    const scope=hash({owner,kind:p.kind,connection:p.connection_id??null,state:p.kind==='items'?p.state:null,...(p.kind==='items'&&p.order==='review'?{order:'review'}:{})}),cursor=p.kind==='items'?null:this.cursor(p.cursor,scope);
    const page=async<T extends {id:string}>(from:string,where:string,select:string,values:unknown[])=>{
      const total=Number((await tx.query<{count:string}>(`SELECT count(*) FROM ${from} WHERE ${where}`,values)).rows[0].count);
      const rows=(await tx.query<T>(`SELECT ${select} FROM ${from} WHERE ${where} AND ($${values.length+1}::uuid IS NULL OR x.id>$${values.length+1}) ORDER BY x.id LIMIT $${values.length+2}`,[...values,cursor,p.limit+1])).rows;
      const has_more=rows.length>p.limit,items=rows.slice(0,p.limit);
      return {items,total_count:total,has_more,next_cursor:has_more?Buffer.from(JSON.stringify({scope,id:items.at(-1)!.id})).toString('base64url'):null};
    };
    if(p.kind==='periods') {
      if(!p.connection_id) fail("invalid_input","取得元を指定してください。",422);
      const rows=(await tx.query<{id:string;data_type:string;from_date:string;to_date:string;state:string;timezone:string|null;source_label:string|null;sample_count:number|null}>("SELECT DISTINCT ON(x.data_type) x.id,x.data_type,x.from_date::text,x.to_date::text,x.state,x.timezone,x.source_label,x.sample_count FROM lp2.coverage x JOIN lp2.records r USING(owner_id,id) WHERE x.owner_id=$1 AND x.connection_id=$2 AND r.status='active' ORDER BY x.data_type,x.to_date DESC,r.created_at DESC,x.id",[owner,p.connection_id])).rows;
      return {items:rows,total_count:rows.length,has_more:false,next_cursor:null};
    }
    if(p.kind==='connections'||p.kind==='coverage') return page("lp2.source_connections x JOIN lp2.ingestion_connections k USING(owner_id,id) JOIN lp2.records r USING(owner_id,id)","x.owner_id=$1 AND ($2::uuid IS NULL OR x.id=$2)",
      "x.id,x.name,x.authorized,x.auto_apply,x.external_send,k.method,r.revision,(SELECT count(*)::int FROM lp2.source_items s WHERE s.owner_id=x.owner_id AND s.connection_id=x.id AND s.state='needs_review') AS pending_count,(SELECT max(i.received_at)::text FROM lp2.ingestion_items i JOIN lp2.source_items s USING(owner_id,id) WHERE s.owner_id=x.owner_id AND s.connection_id=x.id) AS last_received_at,(SELECT min(i.observed_on)::text FROM lp2.ingestion_items i JOIN lp2.source_items s USING(owner_id,id) WHERE s.owner_id=x.owner_id AND s.connection_id=x.id) AS observed_from,(SELECT max(i.observed_on)::text FROM lp2.ingestion_items i JOIN lp2.source_items s USING(owner_id,id) WHERE s.owner_id=x.owner_id AND s.connection_id=x.id) AS observed_to,(SELECT count(*)::int FROM lp2.source_items s WHERE s.owner_id=x.owner_id AND s.connection_id=x.id) AS received_count,CASE WHEN x.authorized THEN 'local_only' ELSE 'stopped' END AS coverage_state",[owner,p.connection_id??null]);
    if(p.kind==='rules') return page("lp2.source_rules x JOIN lp2.records r USING(owner_id,id)","x.owner_id=$1 AND ($2::uuid IS NULL OR x.connection_id=$2)",
      "x.*,r.revision,ARRAY(SELECT product_id FROM lp2.source_rule_products p WHERE p.owner_id=x.owner_id AND p.rule_id=x.id ORDER BY product_id) AS product_ids",[owner,p.connection_id??null]);
    // Received items read newest first (UX-02): keyset on the registry's creation time, then id, so pages never skip or repeat.
    const where="x.owner_id=$1 AND ($2::uuid IS NULL OR x.connection_id=$2) AND ($3='all' OR x.state=$3)",values=[owner,p.connection_id??null,p.state];
    const total=Number((await tx.query<{count:string}>(`SELECT count(*) FROM lp2.source_items x WHERE ${where}`,values)).rows[0].count);
    if(p.order==='review') {
      // #231 B09: review priority first across the whole queue, newest first inside it; the keyset carries the rank too.
      // Caveat: the rank is computed on each read, so an item whose rank changes between pages (a flag raised or cleared,
      // an item settled) can be skipped or repeated by the next page. The total is exact per read; the review queue's
      // client re-reads from the first page when it changes (usePaged restartOnTotalChange) and drops repeats by id.
      const after=this.reviewCursor(p.cursor,scope);
      const rows=(await tx.query<{id:string;at:string;rank:number}>(`SELECT q.id,q.at::text AS at,q.rank FROM (SELECT x.id,r.created_at AS at,${reviewRankSql} AS rank FROM ${reviewItemFrom} JOIN lp2.records r ON r.owner_id=x.owner_id AND r.id=x.id ${reviewFlagsLateral} WHERE ${where}) q WHERE ($4::int IS NULL OR q.rank>$4 OR (q.rank=$4 AND (q.at,q.id)<($5::timestamptz,$6::uuid))) ORDER BY q.rank,q.at DESC,q.id DESC LIMIT $7`,[...values,after?.rank??null,after?.at??null,after?.id??null,p.limit+1])).rows;
      const has_more=rows.length>p.limit,shown=rows.slice(0,p.limit),last=shown.at(-1);
      const items=[];for(const row of shown) items.push(await this.load(tx,owner,row.id));
      return {items,total_count:total,has_more,next_cursor:has_more&&last?Buffer.from(JSON.stringify({scope,rank:last.rank,at:last.at,id:last.id})).toString('base64url'):null};
    }
    const after=this.itemCursor(p.cursor,scope);
    const rows=(await tx.query<{id:string;at:string}>(`SELECT x.id,r.created_at::text AS at FROM lp2.source_items x JOIN lp2.records r USING(owner_id,id) WHERE ${where} AND ($4::timestamptz IS NULL OR (r.created_at,x.id)<($4::timestamptz,$5::uuid)) ORDER BY r.created_at DESC,x.id DESC LIMIT $6`,[...values,after?.at??null,after?.id??null,p.limit+1])).rows;
    const has_more=rows.length>p.limit,shown=rows.slice(0,p.limit),last=shown.at(-1);
    const items=[];for(const row of shown) items.push(await this.load(tx,owner,row.id));
    return {items,total_count:total,has_more,next_cursor:has_more&&last?Buffer.from(JSON.stringify({scope,at:last.at,id:last.id})).toString('base64url'):null};
  });}
  private itemCursor(cursor:string|undefined,scope:string):{at:string;id:string}|null {if(!cursor)return null;try{const at=z.string().refine(storedInstant);return parse(z.strictObject({scope:z.literal(scope),at,id:uuid}),JSON.parse(Buffer.from(cursor,'base64url').toString()));}catch{return fail('invalid_input','一覧の続きを読み直してください。',422);}}
  private reviewCursor(cursor:string|undefined,scope:string):{rank:number;at:string;id:string}|null {if(!cursor)return null;try{const at=z.string().refine(storedInstant);return parse(z.strictObject({scope:z.literal(scope),rank:z.number().int().min(0).max(4),at,id:uuid}),JSON.parse(Buffer.from(cursor,'base64url').toString()));}catch{return fail('invalid_input','一覧の続きを読み直してください。',422);}}
  private cursor(cursor:string|undefined,scope:string):string|null {if(!cursor)return null;try{return parse(z.strictObject({scope:z.literal(scope),id:uuid}),JSON.parse(Buffer.from(cursor,'base64url').toString())).id;}catch{return fail('invalid_input','一覧の続きを読み直してください。',422);}}
}
