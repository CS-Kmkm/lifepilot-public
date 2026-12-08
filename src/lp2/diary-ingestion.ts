import { createHash } from "node:crypto";
import { DomainError } from "../contracts/domain";
import {
  diaryConnectionName, diaryExtractCancelInput, diaryExtractEnqueueInput, diaryPermissionRevokeInput, diaryPermissionSaveInput, diarySourceSaveInput,
  type DiaryCommandResult, type DiaryIngestionDestination, type DiaryIngestionJobState, type DiaryJob, type DiaryJobSummary, type DiaryMappedItem, type DiaryMapping,
  type DiaryPermission, type DiaryProvenance, type DiaryRunResult, type DiarySource, type DiarySourceResult,
} from "../contracts/lp2-diary-ingestion";
import { inferenceError } from "../contracts/lp2-inference";
import { receiveInput } from "../contracts/lp2-ingestion";
import { diaryExtractionPromptVersion, runDiaryExtraction, type DiaryExtractionModel, type DiaryExtractionRun } from "./diary-extraction";
import { mapDiaryResolutionToCandidates } from "./diary-ingestion-mapper";
import { diaryResolverVersion, resolveDiaryExtraction } from "./diary-resolution";
import { assertRevisable } from "./fields";
import { Lp2IngestionService } from "./ingestion";
import { assertRevisions, canonical, fail, parse, registerRecord, requestLabels, runCommand, uuid } from "./kernel";
import { canonicalTimezone } from "./time";
import type { Lp2Store, RecordRef, SqlConnection } from "./types";

/**
 * #230 C05: the permissioned bridge from a stored diary text to source items of Lp2IngestionService. Saving a text needs no
 * permission; extracting it needs this owner's own diary permission, checked when queued, when the job starts and again
 * right before anything is received. Every value that decides where a fact goes (owner, connection, source identity and
 * revision, operation key) comes from the stored rows, never from the model or the caller's text.
 */
type DiaryCommand = "diary.permission.save" | "diary.permission.revoke" | "diary.source.save" | "diary.extract.enqueue" | "diary.extract.cancel";
/** Persisted request-hash labels of the diary commands, registered in kernel requestLabels: never change one. */
const label = (kind: DiaryCommand) => requestLabels[kind];
const ref = (type: string, id: string, revision: number): RecordRef => ({ type, id, revision });
const textHash = (text: string) => createHash("sha256").update(text).digest("hex");
/** The content hash Lp2IngestionService stores for a source item's raw text. */
const itemHash = (text: string) => createHash("sha256").update(canonical(text)).digest("hex");
const iso = (ms: number | null) => ms === null ? null : new Date(ms).toISOString();

type PermissionRow = { id: string; enabled: boolean; allow_external_ai: boolean; destination: DiaryIngestionDestination; send_scope: "single_diary_text_only"; expires_ms: number | null;
  connection_id: string; revision: number; status: string; connection_revision: number; authorized: boolean; auto_apply: boolean; external_send: boolean; method: string };
type SourceRow = { id: string; source_revision: number; raw_text: string; content_hash: string; observed_ms: number; timezone: string; revision: number };
type JobRow = { id: string; source_id: string; source_revision: number; destination: DiaryIngestionDestination; state: DiaryIngestionJobState; attempt: number; error_kind: string | null;
  retryable: boolean | null; error_detail: string | null; model: string | null; model_version: string | null; prompt_version: string | null; resolver_version: string | null;
  summary: DiaryJobSummary | null; finished_ms: number | null; revision: number };

const permissionSql = `SELECT p.id,p.enabled,p.allow_external_ai,p.destination,p.send_scope,(extract(epoch FROM p.expires_at)*1000)::float8 AS expires_ms,p.connection_id,r.revision,r.status,
 cr.revision AS connection_revision,c.authorized,c.auto_apply,c.external_send,k.method FROM lp2.diary_ingestion_permissions p JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.id
 JOIN lp2.source_connections c ON c.owner_id=p.owner_id AND c.id=p.connection_id JOIN lp2.records cr ON cr.owner_id=c.owner_id AND cr.id=c.id
 JOIN lp2.ingestion_connections k ON k.owner_id=c.owner_id AND k.id=c.id WHERE p.owner_id=$1`;
const sourceColumns = "s.id,s.source_revision,s.content_hash,(extract(epoch FROM s.observed_at)*1000)::float8 AS observed_ms,s.timezone,r.revision";
const jobSql = `SELECT j.id,j.source_id,j.source_revision,j.destination,j.state,j.attempt,j.error_kind,j.retryable,j.error_detail,j.model,j.model_version,j.prompt_version,j.resolver_version,
 j.summary_json AS summary,(extract(epoch FROM j.finished_at)*1000)::float8 AS finished_ms,r.revision FROM lp2.diary_ingestion_jobs j JOIN lp2.records r USING(owner_id,id) WHERE j.owner_id=$1`;

/** Why this permission does not allow an extraction to `destination` now, or null. The food_planning permission never counts. */
function permissionDenial(p: PermissionRow | undefined, destination: DiaryIngestionDestination, now: Date): DomainError | null {
  if (!p || !p.enabled || p.status !== "active") return new DomainError("source_stopped", "日記の取り込みが許可されていません。設定で日記の取り込みを許可してください。", 409);
  if (p.expires_ms !== null && now.getTime() >= p.expires_ms) return new DomainError("ai_permission_expired", "日記の取り込みの許可の期限が切れています。許可し直してください。", 409);
  if (destination === "external_ai" && !p.allow_external_ai) return new DomainError("source_stopped", "日記の本文を外部のAIへ送ることは許可されていません。", 409);
  // The dedicated connection is changed only here; one stopped or set to apply without review elsewhere stops extraction.
  if (p.method !== "manual" || !p.authorized || p.auto_apply || p.external_send) return new DomainError("source_stopped", "日記取り込みの取得元が停止または変更されています。許可を保存し直してください。", 409);
  return null;
}
const toPermission = (p: PermissionRow): DiaryPermission => ({ id: p.id, enabled: p.enabled, allow_external_ai: p.allow_external_ai, destination: p.destination, send_scope: p.send_scope,
  expires_at: iso(p.expires_ms), connection_id: p.connection_id, ref: ref("diary_ingestion_permission", p.id, p.revision), connection_ref: ref("source_connection", p.connection_id, p.connection_revision) });
const toJob = (j: JobRow): DiaryJob => ({ id: j.id, source_id: j.source_id, source_revision: j.source_revision, destination: j.destination, state: j.state, attempt: j.attempt,
  error_kind: j.error_kind, retryable: j.retryable, error_detail: j.error_detail, model: j.model, model_version: j.model_version, prompt_version: j.prompt_version,
  resolver_version: j.resolver_version, summary: j.summary, finished_at: iso(j.finished_ms), ref: ref("diary_ingestion_job", j.id, j.revision) });
const runResult = (j: JobRow, source_item_ids: string[] = []): DiaryRunResult => ({ job_id: j.id, state: j.state, summary: j.summary, source_item_ids,
  error: j.state === "failed" ? { kind: j.error_kind!, retryable: j.retryable!, detail: j.error_detail ?? "" } : null });

export class Lp2DiaryIngestionService {
  private readonly now: () => Date;
  constructor(private readonly store: Lp2Store, private readonly ingestion: Lp2IngestionService = new Lp2IngestionService(store), options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date());
  }
  private async permissionRow(tx: SqlConnection, owner: string) { return (await tx.query<PermissionRow>(permissionSql, [owner])).rows[0] as PermissionRow | undefined; }
  private async sourceRow(tx: SqlConnection, owner: string, id: string): Promise<SourceRow> {
    const row = (await tx.query<SourceRow>(`SELECT ${sourceColumns},s.raw_text FROM lp2.diary_ingestion_sources s JOIN lp2.records r USING(owner_id,id) WHERE s.owner_id=$1 AND s.id=$2`, [owner, id])).rows[0];
    return row ?? fail("not_found", "日記が見つかりません。", 404);
  }
  private async jobRow(tx: SqlConnection, owner: string, id: string): Promise<JobRow> {
    return (await tx.query<JobRow>(`${jobSql} AND j.id=$2`, [owner, id])).rows[0] ?? fail("not_found", "日記の抽出が見つかりません。", 404);
  }
  /** One job state change raises the job's revision. */
  private async updateJob(tx: SqlConnection, owner: string, job: JobRow, set: string, values: unknown[]) {
    assertRevisable(job.revision);
    await tx.query(`UPDATE lp2.diary_ingestion_jobs SET ${set},updated_at=now() WHERE owner_id=$1 AND id=$2`, [owner, job.id, ...values]);
    await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, job.id]);
  }
  private markFailed(tx: SqlConnection, owner: string, job: JobRow, kind: string, retryable: boolean, detail: string) {
    return this.updateJob(tx, owner, job, "state='failed',error_kind=$3,retryable=$4,error_detail=$5,finished_at=now()", [kind.slice(0, 100), retryable, detail.slice(0, 2000)]);
  }

  getPermission(owner: string): Promise<DiaryPermission | null> {
    return this.store.read(owner, async tx => { const p = await this.permissionRow(tx, owner); return p ? toPermission(p) : null; });
  }
  /** Creates or replaces the owner's diary permission and keeps its dedicated connection stopped with it, never auto-applying. */
  savePermission(owner: string, raw: unknown): Promise<DiaryCommandResult> {
    const p = parse(diaryPermissionSaveInput, raw);
    return runCommand(this.store, owner, label("diary.permission.save"), p, async tx => {
      const current = await this.permissionRow(tx, owner);
      assertRevisions(current ? [ref("diary_ingestion_permission", current.id, current.revision)] : [], p.expected_revisions);
      if (p.expires_at !== null && Date.parse(p.expires_at) <= this.now().getTime()) fail("invalid_input", "許可の期限は今より後の日時にしてください。", 422);
      let id: string, connection: string;
      if (current) {
        assertRevisable(current.revision); assertRevisable(current.connection_revision);
        ({ id, connection_id: connection } = current);
        await tx.query("UPDATE lp2.source_connections SET name=$3,authorized=$4,auto_apply=false,external_send=false WHERE owner_id=$1 AND id=$2", [owner, connection, diaryConnectionName, p.enabled]);
        await tx.query("UPDATE lp2.diary_ingestion_permissions SET enabled=$3,allow_external_ai=$4,destination=$5,send_scope=$6,expires_at=$7,updated_at=now() WHERE owner_id=$1 AND id=$2",
          [owner, id, p.enabled, p.allow_external_ai, p.destination, p.send_scope, p.expires_at]);
        await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=ANY($2::uuid[])", [owner, [id, connection]]);
      } else {
        connection = await registerRecord(tx, owner, "source_connection");
        await tx.query("INSERT INTO lp2.source_connections(owner_id,id,name,authorized,auto_apply,external_send) VALUES($1,$2,$3,$4,false,false)", [owner, connection, diaryConnectionName, p.enabled]);
        await tx.query("INSERT INTO lp2.ingestion_connections(owner_id,id,method) VALUES($1,$2,'manual')", [owner, connection]);
        id = await registerRecord(tx, owner, "diary_ingestion_permission");
        await tx.query("INSERT INTO lp2.diary_ingestion_permissions(owner_id,id,enabled,allow_external_ai,destination,send_scope,expires_at,connection_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
          [owner, id, p.enabled, p.allow_external_ai, p.destination, p.send_scope, p.expires_at, connection]);
      }
      const saved = toPermission((await this.permissionRow(tx, owner))!);
      return { id, refs: [saved.ref, saved.connection_ref] };
    });
  }
  /** Stops extraction and the dedicated connection. Texts, jobs, received items and their provenance stay. */
  revokePermission(owner: string, raw: unknown): Promise<DiaryCommandResult> {
    const p = parse(diaryPermissionRevokeInput, raw);
    return runCommand(this.store, owner, label("diary.permission.revoke"), p, async tx => {
      const current = await this.permissionRow(tx, owner);
      if (!current) return fail("not_found", "日記の取り込みの許可がありません。", 404);
      assertRevisions([ref("diary_ingestion_permission", current.id, current.revision)], p.expected_revisions);
      if (!current.enabled) fail("source_stopped", "日記の取り込みの許可はすでに取り消されています。");
      assertRevisable(current.revision); assertRevisable(current.connection_revision);
      await tx.query("UPDATE lp2.diary_ingestion_permissions SET enabled=false,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, current.id]);
      await tx.query("UPDATE lp2.source_connections SET authorized=false,auto_apply=false,external_send=false WHERE owner_id=$1 AND id=$2", [owner, current.connection_id]);
      await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=ANY($2::uuid[])", [owner, [current.id, current.connection_id]]);
      return { id: current.id, refs: [ref("diary_ingestion_permission", current.id, current.revision + 1), ref("source_connection", current.connection_id, current.connection_revision + 1)] };
    });
  }

  /** Durable text, with or without any AI permission. A changed text, instant or timezone is the next source revision. */
  saveSource(owner: string, raw: unknown): Promise<DiarySourceResult> {
    const p = parse(diarySourceSaveInput, raw);
    return runCommand(this.store, owner, label("diary.source.save"), p, async tx => {
      const timezone = canonicalTimezone(p.timezone), contentHash = textHash(p.raw_text), observed = Date.parse(p.observed_at);
      const result = (s: { id: string; source_revision: number; revision: number }): DiarySourceResult =>
        ({ id: s.id, source_id: s.id, source_revision: s.source_revision, content_hash: contentHash, refs: [ref("diary_ingestion_source", s.id, s.revision)] });
      if (!p.source_id) {
        assertRevisions([], p.expected_revisions);
        const id = await registerRecord(tx, owner, "diary_ingestion_source");
        await tx.query("INSERT INTO lp2.diary_ingestion_sources(owner_id,id,source_revision,raw_text,content_hash,observed_at,timezone) VALUES($1,$2,1,$3,$4,$5::timestamptz,$6)", [owner, id, p.raw_text, contentHash, p.observed_at, timezone]);
        return result({ id, source_revision: 1, revision: 1 });
      }
      const current = await this.sourceRow(tx, owner, p.source_id);
      assertRevisions([ref("diary_ingestion_source", current.id, current.revision)], p.expected_revisions);
      if (current.content_hash === contentHash && current.observed_ms === observed && current.timezone === timezone) return result(current);
      assertRevisable(current.source_revision); assertRevisable(current.revision);
      await tx.query("UPDATE lp2.diary_ingestion_sources SET source_revision=source_revision+1,raw_text=$3,content_hash=$4,observed_at=$5::timestamptz,timezone=$6,updated_at=now() WHERE owner_id=$1 AND id=$2",
        [owner, current.id, p.raw_text, contentHash, p.observed_at, timezone]);
      await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, current.id]);
      return result({ id: current.id, source_revision: current.source_revision + 1, revision: current.revision + 1 });
    });
  }
  getSource(owner: string, id: string): Promise<DiarySource> {
    const sourceId = parse(uuid, id);
    return this.store.read(owner, async tx => {
      const s = await this.sourceRow(tx, owner, sourceId);
      return { id: s.id, source_revision: s.source_revision, raw_text: s.raw_text, content_hash: s.content_hash, observed_at: iso(s.observed_ms)!, timezone: s.timezone, ref: ref("diary_ingestion_source", s.id, s.revision) };
    });
  }
  /** Stored diaries without their text, newest observation first. */
  listSources(owner: string): Promise<Omit<DiarySource, "raw_text">[]> {
    return this.store.read(owner, async tx => (await tx.query<Omit<SourceRow, "raw_text">>(`SELECT ${sourceColumns} FROM lp2.diary_ingestion_sources s JOIN lp2.records r USING(owner_id,id) WHERE s.owner_id=$1 ORDER BY s.observed_at DESC,s.id`, [owner])).rows
      .map(s => ({ id: s.id, source_revision: s.source_revision, content_hash: s.content_hash, observed_at: iso(s.observed_ms)!, timezone: s.timezone, ref: ref("diary_ingestion_source", s.id, s.revision) })));
  }

  /** Queues one extraction of the source revision the owner saw, under this owner's own diary permission. */
  enqueueExtraction(owner: string, raw: unknown): Promise<DiaryCommandResult> {
    const p = parse(diaryExtractEnqueueInput, raw);
    return runCommand(this.store, owner, label("diary.extract.enqueue"), p, async tx => {
      const denied = permissionDenial(await this.permissionRow(tx, owner), p.destination, this.now());
      if (denied) throw denied;
      const source = await this.sourceRow(tx, owner, p.source_id);
      assertRevisions([ref("diary_ingestion_source", source.id, source.revision)], p.expected_revisions);
      const id = await registerRecord(tx, owner, "diary_ingestion_job");
      await tx.query("INSERT INTO lp2.diary_ingestion_jobs(owner_id,id,source_id,source_revision,destination,state) VALUES($1,$2,$3,$4,$5,'queued')", [owner, id, source.id, source.source_revision, p.destination]);
      return { id, refs: [ref("diary_ingestion_job", id, 1)] };
    });
  }
  /** Stops a queued or running job; a running model call's answer is then never received. */
  cancelJob(owner: string, raw: unknown): Promise<DiaryCommandResult> {
    const p = parse(diaryExtractCancelInput, raw);
    return runCommand(this.store, owner, label("diary.extract.cancel"), p, async tx => {
      const job = await this.jobRow(tx, owner, p.job_id);
      assertRevisions([ref("diary_ingestion_job", job.id, job.revision)], p.expected_revisions);
      if (job.state !== "queued" && job.state !== "running") fail("diary_job_finished", "この抽出はすでに終わっています。");
      await this.updateJob(tx, owner, job, "state='cancelled',finished_at=now()", []);
      return { id: job.id, refs: [ref("diary_ingestion_job", job.id, job.revision + 1)] };
    });
  }
  getJob(owner: string, id: string): Promise<DiaryJob> {
    const jobId = parse(uuid, id);
    return this.store.read(owner, async tx => toJob(await this.jobRow(tx, owner, jobId)));
  }
  listProvenanceForSource(owner: string, id: string): Promise<DiaryProvenance[]> {
    const sourceId = parse(uuid, id);
    return this.store.read(owner, async tx => (await tx.query<DiaryProvenance>(`SELECT p.source_item_id,p.diary_source_id,p.diary_source_revision,p.job_id,p.event_fingerprint,p.event_classification,p.disposition,p.reason,
 p.missing_fields,p.evidence_spans,p.warnings,p.related_fingerprints,s.state AS source_item_state FROM lp2.diary_ingestion_provenance p JOIN lp2.source_items s ON s.owner_id=p.owner_id AND s.id=p.source_item_id
 WHERE p.owner_id=$1 AND p.diary_source_id=$2 ORDER BY p.diary_source_revision,p.created_at,p.event_fingerprint,p.source_item_id`, [owner, sourceId])).rows);
  }

  /**
   * Runs one queued (or retryable failed) job: C02 extraction of the stored text, C03 resolution, C04 factuality, C05 mapping.
   * The model call runs outside any transaction. A failure receives nothing; a success receives every candidate and every
   * manual-only item, with their provenance, in one transaction. A permission that no longer holds is a typed refusal.
   */
  async runExtractionJob(owner: string, jobId: string, model: DiaryExtractionModel, options: { signal?: AbortSignal } = {}): Promise<DiaryRunResult> {
    const id = parse(uuid, jobId);
    const claim = await this.store.transact(owner, async tx => {
      const job = await this.jobRow(tx, owner, id);
      const denied = permissionDenial(await this.permissionRow(tx, owner), job.destination, this.now());
      if (denied) {
        if (job.state === "queued" || job.state === "failed") await this.markFailed(tx, owner, job, denied.code, false, denied.message);
        return { denied };
      }
      if (job.state !== "queued" && !(job.state === "failed" && job.retryable)) return fail("diary_job_not_runnable", "待機中か、再試行できる失敗の抽出だけを実行できます。");
      const source = await this.sourceRow(tx, owner, job.source_id);
      if (source.source_revision !== job.source_revision) {
        await this.markFailed(tx, owner, job, "stale", false, "日記が変更されたため、この抽出は実行しません。新しい版で抽出し直してください。");
        return { done: await this.jobRow(tx, owner, id) };
      }
      const attempt = job.attempt + 1;
      await this.updateJob(tx, owner, job, "state='running',attempt=$3,error_kind=NULL,retryable=NULL,error_detail=NULL,finished_at=NULL,summary_json=NULL,model=$4,model_version=$5,prompt_version=$6,resolver_version=$7",
        [attempt, model.model, model.model_version, diaryExtractionPromptVersion, diaryResolverVersion]);
      return { source, attempt };
    });
    if ("denied" in claim) throw claim.denied;
    if ("done" in claim && claim.done) return runResult(claim.done);
    const { source, attempt } = claim;
    const diarySource = { id: source.id, revision: String(source.source_revision), observed_at: iso(source.observed_ms)!, timezone: source.timezone };
    let run: DiaryExtractionRun;
    try { run = await runDiaryExtraction({ source: diarySource, rawText: source.raw_text }, model, { signal: options.signal }); }
    catch (error) { run = { status: "failed", error: inferenceError("unavailable"), chunk: null, detail: error instanceof Error ? error.message : String(error), chunks: [] }; }
    if (run.status === "failed") return this.finishFailed(owner, id, attempt, run.error.kind, run.error.retryable, run.detail);
    let mapping: DiaryMapping;
    try { mapping = mapDiaryResolutionToCandidates(resolveDiaryExtraction(run.extraction, source.raw_text)); }
    catch (error) { return this.finishFailed(owner, id, attempt, "schema_error", false, error instanceof Error ? error.message : String(error)); }
    const issues = run.issues.length;
    const outcome = await this.store.transact(owner, async tx => {
      const job = await this.jobRow(tx, owner, id);
      // Cancelled or claimed again meanwhile: this answer is not received.
      if (job.state !== "running" || job.attempt !== attempt) return { done: runResult(job) };
      const permission = await this.permissionRow(tx, owner), denied = permissionDenial(permission, job.destination, this.now());
      if (denied) { await this.markFailed(tx, owner, job, denied.code, false, denied.message); return { denied }; }
      if ((await this.sourceRow(tx, owner, job.source_id)).source_revision !== job.source_revision) {
        await this.markFailed(tx, owner, job, "stale", false, "抽出中に日記が変更されたため、結果を取り込みませんでした。");
        return { done: runResult(await this.jobRow(tx, owner, id)) };
      }
      const ids: string[] = [];
      let duplicates = 0, candidates = 0;
      for (const item of [...mapping.candidates, ...mapping.manual_only]) {
        const received = await this.receive(tx, owner, permission!.connection_id, job, attempt, item);
        if (received.duplicate) duplicates++;
        // Counted as stored: a health candidate demoted by receive() is manual-only.
        if (received.candidate) candidates++;
        ids.push(received.id);
        await tx.query(`INSERT INTO lp2.diary_ingestion_provenance(owner_id,source_item_id,diary_source_id,diary_source_revision,job_id,event_fingerprint,event_classification,disposition,reason,missing_fields,evidence_spans,warnings,related_fingerprints)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12::jsonb,$13::jsonb) ON CONFLICT (owner_id,source_item_id) DO NOTHING`,
          [owner, received.id, job.source_id, job.source_revision, job.id, item.fingerprint, item.classification, received.candidate ? "candidate" : "manual_only", received.reason,
            JSON.stringify(item.missing_fields), JSON.stringify(item.evidence_spans), JSON.stringify(received.warnings), JSON.stringify(item.related_fingerprints)]);
      }
      const summary: DiaryJobSummary = { candidate_count: candidates, manual_only_count: ids.length - candidates, excluded_count: mapping.excluded.length,
        received_count: ids.length - duplicates, duplicate_count: duplicates, issue_count: issues,
        excluded: mapping.excluded.map(e => ({ event_id: e.event_id, fingerprint: e.fingerprint, classification: e.classification, reasons: e.reasons })) };
      await this.updateJob(tx, owner, job, "state='extracted',summary_json=$3::jsonb,finished_at=now()", [JSON.stringify(summary)]);
      return { done: runResult(await this.jobRow(tx, owner, id), ids) };
    });
    if ("denied" in outcome) throw outcome.denied;
    return outcome.done;
  }
  private async finishFailed(owner: string, id: string, attempt: number, kind: string, retryable: boolean, detail: string): Promise<DiaryRunResult> {
    return this.store.transact(owner, async tx => {
      const job = await this.jobRow(tx, owner, id);
      if (job.state !== "running" || job.attempt !== attempt) return runResult(job);
      await this.markFailed(tx, owner, job, kind, retryable, detail);
      return runResult(await this.jobRow(tx, owner, id));
    });
  }
  /**
   * Receives one mapped item into the dedicated connection: its fingerprint is the source identity and the stored source
   * revision its version. A health candidate whose identity already has an applied version is received without its
   * candidate, so a changed diary never replaces applied sleep or measurement facts without the owner reviewing it.
   */
  private async receive(tx: SqlConnection, owner: string, connection: string, job: JobRow, attempt: number, item: DiaryMappedItem) {
    const revision = String(job.source_revision);
    let candidate = item.candidate, reason = item.reason, warnings = item.warnings;
    if (candidate?.kind === "sleep" || candidate?.kind === "measurement") {
      const applied = (await tx.query("SELECT 1 FROM lp2.source_items WHERE owner_id=$1 AND connection_id=$2 AND external_id=$3 AND state='applied' AND NOT (source_revision IS NOT DISTINCT FROM $4 AND content_hash=$5) LIMIT 1",
        [owner, connection, item.fingerprint, revision, itemHash(item.evidence_text)])).rows.length > 0;
      if (applied) {
        warnings = [...warnings, { code: "health_revision_requires_review", detail: "同じ記述の前の版が反映済みです。この候補は確認してから手で反映してください。", candidate }];
        candidate = null; reason = "health_revision_requires_review";
      }
    }
    const result = await this.ingestion.receiveInTransaction(tx, owner, receiveInput.parse({
      operation_key: `diary:${job.id}:${attempt}:${item.fingerprint.slice(-24)}`, expected_revisions: [], connection_id: connection, external_id: item.fingerprint,
      source_revision: revision, raw_text: item.evidence_text, observed_on: item.observed_on, candidate,
    }), false);
    return { id: result.source_item_id ?? result.id, duplicate: result.duplicate === true, candidate, reason, warnings };
  }
}
