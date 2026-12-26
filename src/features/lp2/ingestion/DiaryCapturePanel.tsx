"use client";
import { useEffect, useRef, useState, type RefObject } from "react";
import { useRouter } from "next/navigation";
import type { IngestionCandidate, IngestionCancelPreview, IngestionItem, IngestionPreview } from "@/contracts/lp2-ingestion";
import type { DiaryJob, DiaryPermission, DiaryProvenance, DiaryRunResult, DiarySource } from "@/contracts/lp2-diary-ingestion";
import { getJson, postJson, type CommandResult, type Outcome } from "../api";
import { useCommand, useLoad, useView } from "../hooks";
import { useReportSettled } from "../detail";
import { CommandStatus, Field } from "../fields";
import { HeadingHelp } from "../HeadingHelp";
import { GuardedLink as Link, useUnsaved } from "../Shell";
import { Button } from "../primitives";
import { CandidateBatchBar, useCandidateBatch } from "./CandidateBatchBar";
import { CandidateReviewCard, type CandidateActionHandler } from "./CandidateReviewCard";
import { applyHold, batchPreviewVerdict, canBatchConfirm, fromDiaryCandidate, partitionForBatch, sortCandidatesForReview, type ReviewActionKey, type ReviewCandidate } from "./ReviewCandidateModel";

/**
 * #230 C06: a diary on /capture. The text is saved durably with no AI permission; extraction needs the diary's own permission
 * (independent of food_planning, one stored text per run); its candidates are reviewed, applied, excluded and undone here.
 */
type ListedSource = Omit<DiarySource, "raw_text"> & { snippet: string };
type Overview = { permission: DiaryPermission | null; sources: ListedSource[]; selected_source?: DiarySource; jobs?: DiaryJob[]; provenance?: DiaryProvenance[]; items?: IngestionItem[] };
type Run = { phase: "idle" } | { phase: "running"; job: string | null } | { phase: "failed"; job: string | null; retryable: boolean; message: string } | { phase: "done"; result: DiaryRunResult };

const classNames: Record<string, string> = { activity: "活動", meal: "食事", purchase: "購入", payment: "支払", stock_change: "在庫の増減", sleep: "睡眠", measurement: "計測", unsupported: "対象外の出来事" };
const exclusionNames: Record<string, string> = { planned: "予定（まだしていない）", not_occurred: "しなかったこと", non_author_actor: "本人以外の行動", unsupported: "記録の対象外", conditional: "条件付きの話", reported: "伝聞", superseded: "言い直す前の記述" };
const manualReasons: Record<string, string> = {
  stock_change_requires_manual_inventory_action: "在庫の増減は日記からは記録しません。在庫の画面で、ご自身の操作として記録してください。",
  missing_required_fields: "記録に必要な値が日記に書かれていません。", candidate_schema_invalid: "候補の形が記録の条件に合いません。",
  measurement_metric_unsupported: "この計測項目は記録できません。", unsupported_event: "記録できる種類の出来事ではありません。",
};
const fieldNames: Record<string, string> = { title: "内容", local_date: "日付", amount: "金額", item: "品目", unit: "単位", time: "時刻", duration_minutes: "時間", metric: "計測項目", value: "値" };
const failureText = (o: Outcome<unknown>, fallback: string) => o.kind === "rejected" || o.kind === "not_found" ? o.message : o.kind === "unauthenticated" ? "ログインの有効期限が切れました。ログインし直してください。" : fallback;
const permitted = (p: DiaryPermission | null, now: Date) => !!p && p.enabled && (p.expires_at === null || Date.parse(p.expires_at) > now.getTime());

function describe(c: IngestionCandidate): string {
  switch (c.kind) {
    case "activity": return `活動「${c.content.title ?? "無題"}」${c.content.time.kind === "interval" ? "" : ` ${c.content.time.local_date}`}`;
    case "food": return `食事「${c.content.title}」 ${c.content.occurred_on ?? "日付不明"}`;
    case "purchase": return `購入「${c.content.title}」 ${c.content.purchased_on ?? "日付不明"} · ${c.content.lines.map(l => `${l.name} ${l.amount}円`).join("、")}`;
    case "payment": return `支払 ${c.amount}円 · ${c.paid_on ?? "日付不明"}`;
    default: return classNames[c.kind] ?? c.kind;
  }
}
/** The inline corrections a diary candidate offers: its title, its day and its amount, where it has them. */
const titleOf = (c: IngestionCandidate) => c.kind === "activity" ? c.content.title ?? "" : c.kind === "food" || c.kind === "purchase" ? c.content.title : null;
const dateOf = (c: IngestionCandidate) => c.kind === "activity" ? c.content.time.kind === "interval" ? null : c.content.time.local_date : c.kind === "food" ? c.content.occurred_on ?? "" : c.kind === "purchase" ? c.content.purchased_on ?? "" : c.kind === "payment" ? c.paid_on ?? "" : null;
const amountOf = (c: IngestionCandidate) => c.kind === "payment" ? c.amount : c.kind === "purchase" && c.content.lines.length === 1 ? c.content.lines[0].amount : null;
function corrected(c: IngestionCandidate, patch: { title?: string; date?: string; amount?: number }): IngestionCandidate {
  if (c.kind === "activity") return { ...c, content: { ...c.content, ...(patch.title !== undefined ? { title: patch.title || null } : {}), ...(patch.date && c.content.time.kind !== "interval" ? { time: { ...c.content.time, local_date: patch.date } } : {}) } };
  if (c.kind === "food") return { ...c, content: { ...c.content, ...(patch.title !== undefined ? { title: patch.title } : {}), ...(patch.date !== undefined ? { occurred_on: patch.date || null } : {}) } };
  if (c.kind === "purchase") return { ...c, content: { ...c.content, ...(patch.title !== undefined ? { title: patch.title } : {}), ...(patch.date !== undefined ? { purchased_on: patch.date || null } : {}),
    ...(patch.amount !== undefined && c.content.lines.length === 1 ? { lines: [{ ...c.content.lines[0], amount: patch.amount }] } : {}) } };
  if (c.kind === "payment") return { ...c, ...(patch.date !== undefined ? { paid_on: patch.date || null } : {}), ...(patch.amount !== undefined ? { amount: patch.amount } : {}) };
  return c;
}

/** onSettled: whether the first read has answered, for what the page shows below (AfterLoad). */
export function DiaryCapturePanel({ onChanged, onSettled }: { onChanged(): void; onSettled?(settled: boolean): void }) {
  const { params, state, now } = useView(), router = useRouter();
  const selected = params.get("diary");
  const overview = useLoad<Overview>(`/api/lp2/diary-ingestion${selected ? `?source_id=${encodeURIComponent(selected)}` : ""}`);
  const data = overview.current?.kind === "ok" ? overview.current.data : null;
  useReportSettled(overview.current !== null, onSettled);
  const source = selected && data?.selected_source?.id === selected ? data.selected_source : null;
  const permission = data?.permission ?? null, allowed = permitted(permission, now);
  const select = (id: string | null) => router.replace(id ? `/capture?diary=${encodeURIComponent(id)}` : "/capture");
  const reload = () => { overview.reload(); onChanged(); };

  // The text being written: a new diary, or an edit of the selected one (a new source revision).
  const [draft, setDraft] = useState<{ for: string | null; text: string } | null>(null);
  const saved = source?.raw_text ?? "", text = draft && draft.for === selected ? draft.text : saved, dirty = text !== saved;
  useUnsaved(dirty);
  const save = useCommand();
  const submit = () => {
    const observed = source?.observed_at ?? new Date().toISOString(), zone = source?.timezone ?? state.tz;
    save.reset();
    void save.send("diary.source.save", operation_key => ({ operation_key, expected_revisions: source ? [source.ref] : [], ...(source ? { source_id: source.id } : {}), raw_text: text, observed_at: observed, timezone: zone }),
      result => { setDraft(null); const id = (result as CommandResult & { source_id?: string }).source_id; if (id && id !== selected) select(id); reload(); });
  };

  return <section className="lp2-card lp2-stack" aria-labelledby="diary-capture-title" data-testid="diary-capture">
    <HeadingHelp id="diary-capture-title" title="日記から記録する" name="日記" topic="使い方" testId="diary-capture-help" className="lp2-panel-head">
      <p>日記の本文はAIの許可がなくても保存できます。保存した日記から活動・食事・購入・支払の候補を抽出し、1件ずつ確認・修正してから記録に反映します。予定・しなかったこと・本人以外の行動は記録しません。</p>
      <p>抽出した候補はここと「確認待ち」の両方に並びます。反映した記録は、日記の原文と抽出の出どころを残したまま取り消せます。</p>
    </HeadingHelp>
    {overview.outcome && overview.outcome.kind !== "ok" && <p role="alert">{failureText(overview.outcome, "日記を読み込めませんでした。")}{selected && <> <button type="button" className="lp2-button" onClick={() => select(null)}>日記の選択を解除</button></>}</p>}
    {data && data.sources.length > 0 && <Field id="diary-source" label="保存した日記"><select id="diary-source" data-testid="diary-source-select" value={selected ?? ""} disabled={save.locked} onChange={e => select(e.target.value || null)}>
      <option value="">新しい日記を書く</option>
      {data.sources.map(s => <option key={s.id} value={s.id}>{new Date(s.observed_at).toLocaleDateString("ja-JP")} · 版{s.source_revision} · {s.snippet}</option>)}
    </select></Field>}
    <form className="lp2-stack" onSubmit={e => { e.preventDefault(); submit(); }}>
      <Field id="diary-raw-text" label={source ? `日記の本文（版${source.source_revision}を編集）` : "日記の本文"}>
        <textarea id="diary-raw-text" data-testid="diary-raw-text" rows={6} required value={text} disabled={save.locked || (!!selected && !source)} onChange={e => setDraft({ for: selected, text: e.target.value })}/>
      </Field>
      <div className="lp2-actions"><button className="lp2-button lp2-button-primary" data-testid="diary-save-button" disabled={save.locked || !text.trim() || !dirty}>日記を保存</button>
        {selected && <button type="button" className="lp2-button" disabled={save.locked} onClick={() => { setDraft(null); select(null); }}>新しい日記を書く</button>}</div>
      <CommandStatus phase={save.phase} onRetry={save.retry} onResolve={save.resolveUnknown} success="日記を保存しました。"/>
    </form>
    {data && <DiaryPermissionControls permission={permission} allowed={allowed} done={reload}/>}
    {source && data && <DiaryExtraction key={source.id} source={source} permission={allowed ? permission : null} dirty={dirty} data={data} reload={reload}/>}
  </section>;
}

function DiaryPermissionControls({ permission, allowed, done }: { permission: DiaryPermission | null; allowed: boolean; done(): void }) {
  const command = useCommand();
  const permit = () => {
    const expires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    command.reset();
    void command.send("diary.permission.save", operation_key => ({ operation_key, expected_revisions: permission ? [permission.ref] : [], enabled: true, destination: "local_only", allow_external_ai: false, expires_at: expires }), done);
  };
  const revoke = () => { if (!permission) return; command.reset(); void command.send("diary.permission.revoke", operation_key => ({ operation_key, expected_revisions: [permission.ref] }), done); };
  return <section className="lp2-stack" aria-labelledby="diary-permission-title">
    <h3 id="diary-permission-title">日記の抽出の許可</h3>
    <p className="lp2-notice">この許可は献立の相談（food_planning）の許可とは独立しています。抽出の対象は、選んだ日記本文 1 件のみです。</p>
    <p data-testid="diary-permission-status">{allowed ? "有効" : "停止中"}{permission && <> · {permission.destination === "local_only" ? "ローカル抽出（外部への送信なし）" : "外部AI"} · 期限 {permission.expires_at ? new Date(permission.expires_at).toLocaleString("ja-JP") : "取り消すまで"}</>}</p>
    {allowed && permission?.destination === "external_ai" && <p className="lp2-notice" role="note">外部AIへの抽出では、日記本文 1 件を外部に送信します。現在は外部AIが設定されていないため、抽出は失敗します。</p>}
    <div className="lp2-actions">
      <button type="button" className="lp2-button" data-testid="diary-permit-local" disabled={command.locked} onClick={permit}>ローカル抽出を許可（7日間）</button>
      {permission?.enabled && <button type="button" className="lp2-button" data-testid="diary-revoke-permission" disabled={command.locked} onClick={revoke}>許可を取り消す</button>}
    </div>
    <CommandStatus phase={command.phase} onRetry={command.retry} onResolve={command.resolveUnknown} success="許可を更新しました。"/>
  </section>;
}

function DiaryExtraction({ source, permission, dirty, data, reload }: { source: DiarySource; permission: DiaryPermission | null; dirty: boolean; data: Overview; reload(): void }) {
  const [run, setRun] = useState<Run>({ phase: "idle" });
  const command = useCommand(), alive = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useUnsaved(run.phase === "running");
  const execute = async (job: string) => {
    setRun({ phase: "running", job });
    const outcome = await postJson<DiaryRunResult>("/api/lp2/diary-ingestion", { job_id: job });
    if (!alive.current) return;
    reload();
    if (outcome.kind === "ok") setRun(outcome.data.state === "failed"
      ? { phase: "failed", job, retryable: outcome.data.error?.retryable ?? false, message: outcome.data.error?.detail || "抽出できませんでした。" }
      : { phase: "done", result: outcome.data });
    // An unknown answer may still be running or never have reached the server: the same job is tried again.
    else setRun({ phase: "failed", job, retryable: outcome.kind === "unknown", message: failureText(outcome, "抽出の結果を受け取れませんでした。") });
  };
  const enqueue = () => {
    if (!permission) return;
    command.reset(); setRun({ phase: "running", job: null });
    void command.send("diary.extract.enqueue", operation_key => ({ operation_key, expected_revisions: [source.ref], source_id: source.id, destination: permission.destination }),
      result => void execute((result as CommandResult & { id: string }).id)).then(result => { if (!result && alive.current) setRun({ phase: "idle" }); });
  };
  const retry = () => { if (run.phase !== "failed") return; if (run.retryable && run.job) void execute(run.job); else enqueue(); };
  const summary = run.phase === "done" ? run.result.summary : data.jobs?.find(j => j.summary)?.summary ?? null;
  const running = run.phase === "running" || command.locked;
  return <section className="lp2-stack" aria-labelledby="diary-extract-title">
    <h3 id="diary-extract-title">候補の抽出と確認</h3>
    {!permission && <p>抽出するには、上の「ローカル抽出を許可（7日間）」が必要です。</p>}
    {dirty && <p>本文の変更を保存してから抽出します。</p>}
    <div className="lp2-actions"><button type="button" className="lp2-button lp2-button-primary" data-testid="diary-extract-button" disabled={!permission || dirty || running} onClick={enqueue}>候補を抽出</button></div>
    <CommandStatus phase={command.phase} onRetry={command.retry} onResolve={command.resolveUnknown}/>
    {run.phase === "running" && <p role="status" data-testid="diary-extract-progress">日記（版{source.source_revision}）から候補を抽出しています…</p>}
    {run.phase === "failed" && <div role="alert" className="lp2-notice" data-testid="diary-extract-error"><p>抽出できませんでした：{run.message}</p>
      <button type="button" className="lp2-button" data-testid="diary-retry-button" disabled={!permission} onClick={retry}>再試行</button></div>}
    {run.phase === "done" && run.result.summary && <p role="status" data-testid="diary-extract-done">抽出しました：候補 {run.result.summary.candidate_count}件・手入力 {run.result.summary.manual_only_count}件・記録しない {run.result.summary.excluded_count}件</p>}
    {run.phase === "done" && run.result.state !== "extracted" && <p role="status">抽出は{run.result.state === "cancelled" ? "中止されました" : "終了しました"}。</p>}
    {summary && summary.excluded.length > 0 && <details data-testid="diary-excluded"><summary>記録しない出来事 {summary.excluded.length}件</summary>
      <ul>{summary.excluded.map(e => <li key={e.fingerprint}>{classNames[e.classification] ?? e.classification}：{e.reasons.map(r => exclusionNames[r] ?? r).join("・")}</li>)}</ul></details>}
    <DiaryCandidates provenance={data.provenance ?? []} items={data.items ?? []} done={reload}/>
  </section>;
}

/** #231 B09: a diary candidate in the review model shared with /records/review. */
const diaryModel = (p: DiaryProvenance, item: IngestionItem): ReviewCandidate => fromDiaryCandidate(p, item, {
  title: item.candidate ? describe(item.candidate) : classNames[p.event_classification] ?? p.event_classification,
  kindLabel: classNames[p.event_classification] ?? p.event_classification, fieldNames });

function DiaryCandidates({ provenance, items, done }: { provenance: DiaryProvenance[]; items: IngestionItem[]; done(): void }) {
  const byId = new Map(items.map(i => [i.id, i]));
  const [checked, setChecked] = useState<string[]>([]);
  const batch = useCandidateBatch(done);
  // #231 B05/B06: a card is redrawn (new key) after its own action; the new card takes focus, so it is not dropped on <body>.
  const focusAfterRef = useRef<string | null>(null);
  // Conflicts, ambiguous and needs-review candidates first; clear ones below, for a batch. A candidate the last batch held
  // back carries its hold, so it moves up and leaves the batch.
  const rows = sortCandidatesForReview(provenance.flatMap(p => { const item = byId.get(p.source_item_id); return item ? [{ ...applyHold(diaryModel(p, item), batch.holds[item.id]), p, item }] : []; }));
  const { clear, individual } = partitionForBatch(rows);
  const chosen = checked.filter(id => clear.some(c => c.id === id));
  const confirm = () => void batch.run(chosen.map(id => ({ id, label: rows.find(r => r.id === id)?.title ?? "候補" })), () => setChecked([]));
  if (!rows.length) return <p data-testid="diary-candidate-list">この日記から抽出した候補はまだありません。</p>;
  return <div className="lp2-stack">
    <ul className="lp2-stack" data-testid="diary-candidate-list" style={{ listStyle: "none", padding: 0 }}>
      {rows.map(row => <li key={`${row.id}:${row.item.ref.revision}`}>
        <DiaryCandidate candidate={row} p={row.p} item={row.item} locked={batch.busy} done={done} focusAfterRef={focusAfterRef}
          selection={canBatchConfirm(row) ? { checked: checked.includes(row.id), onChange: on => setChecked(list => on ? [...list, row.id] : list.filter(id => id !== row.id)) } : undefined}/>
      </li>)}
    </ul>
    <CandidateBatchBar testIdPrefix="diary" clearCount={clear.length} individualCount={individual.length} selectedCount={chosen.length} onConfirm={confirm}
      onSelectAll={() => setChecked(clear.map(c => c.id))} onClearSelection={() => setChecked([])} busy={batch.busy} checking={batch.checking} held={batch.held} problem={batch.problem}>
      <CommandStatus phase={batch.command.phase} onRetry={batch.command.retry} onResolve={batch.command.resolveUnknown} success="選んだ候補を反映しました。"/>
    </CandidateBatchBar>
  </div>;
}

function DiaryCandidate({ candidate, p, item, selection, locked, done: reload, focusAfterRef }: { candidate: ReviewCandidate; p: DiaryProvenance; item: IngestionItem; selection?: { checked: boolean; onChange(on: boolean): void }; locked: boolean; done(): void; focusAfterRef: RefObject<string | null> }) {
  const command = useCommand(), [review, setReview] = useState<IngestionPreview | null>(null), [reading, setReading] = useState(false), [problem, setProblem] = useState(""), [last, setLast] = useState<"exclude" | "retry">("exclude");
  const anchor = `diary-card-${item.id}`, editId = `diary-edit-button-${item.id}`;
  // An action that changed this item redraws the card: the redrawn card takes focus.
  const done = () => { focusAfterRef.current = item.id; reload(); };
  useEffect(() => { if (focusAfterRef.current === item.id) { focusAfterRef.current = null; document.getElementById(anchor)?.focus(); } }, [focusAfterRef, item.id, anchor]);
  const open = async () => {
    setReading(true); setProblem("");
    const outcome = await postJson<IngestionPreview>("/api/lp2/ingestion", { source_item_id: item.id });
    setReading(false);
    if (outcome.kind === "ok") setReview(outcome.data); else setProblem(failureText(outcome, "差分を確認できませんでした。もう一度お試しください。"));
  };
  // Closing the review returns focus to 確認・修正, which comes back with it.
  const closing = useRef(false);
  useEffect(() => { if (!review && closing.current) { closing.current = false; document.getElementById(editId)?.focus(); } }, [review, editId]);
  const exclude = () => { setLast("exclude"); command.reset(); void command.send("ingestion.reject", operation_key => ({ operation_key, source_item_id: item.id, expected_revisions: [item.ref] }), done); };
  const retry = () => { setLast("retry"); command.reset(); void command.send("ingestion.retry", operation_key => ({ operation_key, source_item_id: item.id, expected_revisions: [item.ref], ...(item.candidate ? { candidate: item.candidate } : {}) }), done); };
  const busy = locked || reading || command.locked;
  // An open review's preview moves a conflict or a similar record up front; the review shows the diff itself, and the
  // applied records are listed (with undo) by DiaryApplied.
  const shown = { ...applyHold(candidate, review ? batchPreviewVerdict(review) ?? undefined : undefined), related: candidate.related.filter(r => r.relation !== "applied") };
  // #231 B09: 再処理 is the recovery of a failed item, and of an excluded one that applied nothing (it goes back to waiting).
  const waiting = item.state === "needs_review" && !review, failed = item.state === "failed", restorable = candidate.restorable;
  const pressed = (key: "exclude" | "retry") => command.locked && last === key;
  const actions: Partial<Record<ReviewActionKey, CandidateActionHandler>> = {
    ...(waiting && item.candidate ? { edit: { label: "確認・修正", testId: "diary-preview-item", id: editId, disabled: busy && !reading, loading: reading, onAction: () => { if (!busy) void open(); } } } : {}),
    ...(failed || restorable ? { retry: { label: failed ? "再処理" : "確認待ちに戻す（再処理）", testId: "diary-retry-item", disabled: busy && !pressed("retry"), loading: pressed("retry"), onAction: () => { if (!busy) retry(); } } } : {}),
    ...(waiting || failed ? { reject: { label: "除外する", testId: "diary-exclude-item", disabled: busy && !pressed("exclude"), loading: pressed("exclude"), onAction: () => { if (!busy) exclude(); } } } : {}),
  };
  return <CandidateReviewCard candidate={shown} testIdPrefix="diary" testIds={{ reasons: "diary-warnings" }} headingLevel={4} actions={actions} anchorId={anchor}
    attributes={{ "data-state": item.state, "data-classification": p.event_classification, "data-disposition": p.disposition }}
    selection={selection && { ...selection, disabled: busy }} renderLink={(href, label) => <Link href={href}>{label}</Link>}>
    {item.candidate === null && item.state === "needs_review" && <div className="lp2-notice" data-testid="diary-manual-only"><p>手入力が必要です：{manualReasons[p.reason ?? ""] ?? "日記からは記録の候補を作れませんでした。"}{p.missing_fields.length > 0 && ` 不足：${p.missing_fields.map(f => fieldNames[f] ?? f).join("・")}`}</p>
      <p><Link href={`/records/review?source=${encodeURIComponent(item.id)}`}>確認待ちで手入力する</Link></p></div>}
    {review && item.candidate && <DiaryReview item={item} candidate={item.candidate} first={review} close={() => { closing.current = true; setReview(null); }} done={done}/>}
    {(item.state === "applied" || item.effects.length > 0) && <DiaryApplied item={item} done={done}/>}
    {problem && <p role="alert">{problem}</p>}
    <CommandStatus phase={command.phase} onRetry={command.retry} onResolve={command.resolveUnknown} success={last === "retry" ? "確認待ちに戻しました。日記の原文はそのまま残ります。" : "除外しました。日記の原文はそのまま残ります。"}/>
  </CandidateReviewCard>;
}

function DiaryReview({ item, candidate: received, first, close, done }: { item: IngestionItem; candidate: IngestionCandidate; first: IngestionPreview; close(): void; done(): void }) {
  const [candidate, setCandidate] = useState(received), [preview, setPreview] = useState<IngestionPreview | null>(first);
  const [ack, setAck] = useState(false), [ackVersions, setAckVersions] = useState(false), [reading, setReading] = useState(false), [problem, setProblem] = useState("");
  const command = useCommand(), [action, setAction] = useState<"apply" | "reject" | null>(null);
  useUnsaved(JSON.stringify(candidate) !== JSON.stringify(received));
  // #231 B05/B06: the review takes focus when it opens and when its diff is read again (the button that asked is replaced by it).
  const region = useRef<HTMLDivElement>(null), diff = useRef<HTMLDivElement>(null), shownPreview = useRef<IngestionPreview | null>(first);
  useEffect(() => { region.current?.focus(); }, []);
  useEffect(() => { if (preview && preview !== shownPreview.current) diff.current?.focus(); shownPreview.current = preview; }, [preview]);
  const change = (patch: { title?: string; date?: string; amount?: number }) => { setCandidate(c => corrected(c, patch)); setPreview(null); setAck(false); setAckVersions(false); };
  const prepare = async () => {
    setReading(true); setProblem("");
    const outcome = await postJson<IngestionPreview>("/api/lp2/ingestion", { source_item_id: item.id, candidate });
    setReading(false);
    if (outcome.kind === "ok") setPreview(outcome.data); else setProblem(failureText(outcome, "差分を確認できませんでした。もう一度お試しください。"));
  };
  const busy = reading || command.locked, title = titleOf(candidate), date = dateOf(candidate), amount = amountOf(candidate), field = `diary-edit-${item.id}`;
  return <div className="lp2-stack" role="region" aria-label="候補の確認と修正" data-testid="diary-review" ref={region} tabIndex={-1}>
    <fieldset className="lp2-stack" disabled={command.locked}>
      <legend>候補の修正</legend>
      {title !== null && <Field id={`${field}-title`} label="内容"><input id={`${field}-title`} value={title} onChange={e => change({ title: e.target.value })}/></Field>}
      {date !== null && <Field id={`${field}-date`} label="日付"><input id={`${field}-date`} type="date" value={date} onChange={e => change({ date: e.target.value })}/></Field>}
      {amount !== null && <Field id={`${field}-amount`} label="金額（円）"><input id={`${field}-amount`} type="number" min={1} step={1} value={amount} onChange={e => change({ amount: Number(e.target.value) })}/></Field>}
    </fieldset>
    {!preview && <div className="lp2-actions"><Button loading={busy} onClick={() => void prepare()}>修正した内容で差分を確認</Button></div>}
    {preview && <div className="lp2-stack" role="region" aria-label="反映する差分" ref={diff} tabIndex={-1}>
      <h4>反映する差分</h4><ul>{preview.effects.map((e, i) => <li key={i}>{e}</li>)}</ul>
      {preview.similar.length > 0 && <><p>既処理・似た記録があります。</p>{preview.similar.map((s, i) => <p key={`${s.id}-${i}`}><Link href={s.href}>{s.title || "過去の記録"} {s.amount && `${s.amount}円`}</Link></p>)}
        <label><input type="checkbox" checked={ack} disabled={command.locked} onChange={e => setAck(e.target.checked)}/> 既処理と比べ、別の出来事として追加します</label></>}
      {preview.versions.length > 0 && <p>この日記の以前の版から作った候補が {preview.versions.length}件あります。</p>}
      {preview.version_selection_required && preview.latest_version_id === item.id && <label><input type="checkbox" checked={ackVersions} disabled={command.locked} onChange={e => setAckVersions(e.target.checked)}/> 比較したこの候補を採用し、他の未反映の版を中止します</label>}
      {preview.conflict && <p role="alert" data-testid="diary-conflict">過去の反映または不足情報との衝突があります。正本は変更せず、確認待ちに残します。{candidate.kind === "payment" && "支払は「確認待ち」で購入の支出と口座を選んでから反映します。"}</p>}
      <div className="lp2-actions">
        <Button variant="primary" data-testid="diary-apply-item" aria-disabled={(command.locked && action !== "apply") || preview.conflict || (!!preview.similar.length && !ack) || (preview.version_selection_required && !ackVersions) || undefined} loading={command.locked && action === "apply"}
          onClick={() => { if (command.locked) return; setAction("apply"); command.reset(); void command.send("ingestion.apply", operation_key => ({ operation_key, source_item_id: item.id, candidate, expected_revisions: preview.refs, preview_digest: preview.digest, acknowledge_similar: ack, acknowledge_versions: ackVersions }), done); }}>反映する</Button>
        <Button aria-disabled={(command.locked && action !== "reject") || undefined} loading={command.locked && action === "reject"} onClick={() => { if (command.locked) return; setAction("reject"); command.reset(); void command.send("ingestion.reject", operation_key => ({ operation_key, source_item_id: item.id, expected_revisions: [item.ref] }), done); }}>除外する</Button>
        <Button aria-disabled={command.locked || undefined} onClick={close}>閉じる</Button>
      </div>
    </div>}
    {problem && <p role="alert">{problem}</p>}
    <CommandStatus phase={command.phase} onRetry={command.retry} onResolve={command.resolveUnknown} success="保存しました。"/>
  </div>;
}

function DiaryApplied({ item, done }: { item: IngestionItem; done(): void }) {
  const command = useCommand(), [preview, setPreview] = useState<IngestionCancelPreview | null>(null), [reading, setReading] = useState(false), [problem, setProblem] = useState("");
  useUnsaved(!!preview);
  // #231 B05/B06: the undo check takes focus when read; 取り消しをやめる gives it back to 反映を取り消す.
  const region = useRef<HTMLDivElement>(null), backTo = useRef(false), undoId = `diary-undo-${item.id}`;
  useEffect(() => { if (preview) region.current?.focus(); else if (backTo.current) { backTo.current = false; document.getElementById(undoId)?.focus(); } }, [preview, undoId]);
  const read = async () => {
    setReading(true); setProblem("");
    const outcome = await getJson<IngestionCancelPreview>(`/api/lp2/ingestion-cancel-preview?id=${encodeURIComponent(item.id)}`);
    setReading(false);
    if (outcome.kind === "ok") setPreview(outcome.data); else setProblem(failureText(outcome, "取り消しの内容を確認できませんでした。"));
  };
  return <div className="lp2-stack">
    <ul>{item.effects.filter(e => e.href).map(e => <li key={e.id}><Link href={e.href!} data-testid="diary-canonical-link">反映した記録を開く（{e.status === "active" ? "有効" : "取消済み"}・版{e.revision}）</Link></li>)}</ul>
    {item.state === "applied" && !preview && <div className="lp2-actions"><Button id={undoId} data-testid="diary-undo-item" aria-disabled={command.locked || undefined} loading={reading} onClick={() => void read()}>反映を取り消す</Button></div>}
    {preview && <div className="lp2-stack" role="region" aria-label="反映の取り消し" ref={region} tabIndex={-1}>
      <ul>{preview.effects.map((e, i) => <li key={i}>{e}</li>)}</ul>
      {preview.food?.blocking && <p role="alert">{preview.food.blocking.message}</p>}
      <p>日記の原文と抽出の出どころは残ります。</p>
      <div className="lp2-actions">
        <Button variant="primary" data-testid="diary-undo-confirm" aria-disabled={!!preview.food?.blocking || undefined} loading={command.locked}
          onClick={() => { command.reset(); void command.send("ingestion.cancel", operation_key => ({ operation_key, source_item_id: item.id, expected_revisions: preview.refs, preview_digest: preview.digest }), () => { setPreview(null); done(); }); }}>原文を残して取り消す</Button>
        <Button aria-disabled={command.locked || undefined} onClick={() => { backTo.current = true; setPreview(null); }}>取り消しをやめる</Button>
      </div>
    </div>}
    {problem && <p role="alert">{problem}</p>}
    <CommandStatus phase={command.phase} onRetry={command.retry} onResolve={command.resolveUnknown}/>
  </div>;
}
