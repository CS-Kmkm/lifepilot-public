"use client";

import { useEffect, useRef, useState, type MouseEvent } from "react";
import type { RecordRef } from "../api";
import { BackLink, LoadState, Missing, RefreshProblem, StatusBadge } from "../detail";
import type { DiffRow } from "../drafts";
import { Notices } from "../fields";
import { HeadingHelp } from "../HeadingHelp";
import { useLoad, useView } from "../hooks";
import { formatDate, hrefWith, isUuid, type ViewState } from "../model";
import { taskStateText } from "../planning/planning";
import { confirmDiscard, GuardedLink as Link, useUnsaved } from "../Shell";
import { ConfirmBlock, movedOf, statusOf, useFlow } from "../wardrobe/flow";
import { dirtyOf, edit, rebaseTracked, track, type Tracked } from "../wardrobe/model";
import { FocusedStatus } from "../wardrobe/parts";
import { ChoreHistory } from "./ChoreHistory";
import { HouseholdConsumptions } from "./HouseholdConsumptions";
import { freshProducts } from "./fresh";
import { AsOf } from "./HouseholdView";
import {
  buildChore, choreDiffRows, choreDraftOf, choreHref, choreUrl, correctChorePayload, dateText, historicalOf, householdReturn, householdState, isRunning, lastPerformedText, membershipLabel,
  onDay, productChoiceOf, projectionNext, projectionRuleText, retireChorePayload, routineHref, sameRefSet, taskHref, activityHref, unionRefs, workspaceHref,
  type ChoreContent, type ChoreDraft, type ChoreErrors, type HistoricalTask, type HouseholdChoreDetail, type HouseholdHistoryItem, type HouseholdPerformanceDto,
} from "./model";
import { ChoreFields, consumableNote, ProductFacts, type SchedulingOption } from "./parts";
import { RecordPanel, type ChoreStep, type Recorded } from "./RecordPanel";
import "../resources/resources.css";
import "./household.css";

/** /records/household-chore/[id]: one chore as of the visible day, its rule, consumables and full history. */
export function ChoreDetailView({ id }: { id: string }) {
  const { state, notices, params, now } = useView();
  const view = householdState(state);
  const returnTo = householdReturn(params.get("return"), now);
  const back = returnTo ?? workspaceHref(view);
  const valid = isUuid(id);
  const asOf = view.to;
  const { outcome, current, problem, reload } = useLoad<HouseholdChoreDetail>(valid ? choreUrl(id, asOf) : null);
  if (!valid) return <Missing noun="家事" back={back} />;
  const here = choreHref(id, view, returnTo ?? undefined);
  return (
    <div className="lp2-stack" key={hrefWith(`/records/household-chore/${id}`, view)}>
      <BackLink href={back} label="← 戻る" />
      <Notices notices={notices} />
      <AsOf state={view} now={now} testId="chore-as-of" hrefFor={day => choreHref(id, onDay(view, day), returnTo ?? undefined)} />
      <RefreshProblem problem={problem} noun="家事" onReload={reload} />
      <LoadState outcome={current} noun="家事" back={back} onReload={reload}>
        {detail => <ChoreBody key={detail.chore.id} detail={detail} fresh={outcome?.kind === "ok"} reload={reload} state={view} here={here} />}
      </LoadState>
    </div>
  );
}

function PerformanceLink({ performance, tz, here, empty }: { performance: HouseholdPerformanceDto | null; tz: string; here: string; empty: string }) {
  if (!performance) return <>{empty}</>;
  return <><Link href={taskHref(performance.task_id, tz, here)}>{formatDate(performance.completed_on)}</Link>（{membershipLabel(performance.membership)}・「{performance.title}」）</>;
}

function ChoreBody({ detail, fresh, reload, state, here }: { detail: HouseholdChoreDetail; fresh: boolean; reload(): void; state: ViewState; here: string }) {
  const tz = state.tz, asOf = detail.as_of;
  const flow = useFlow<HouseholdChoreDetail, ChoreStep>(detail, value => value.chore.revision, reload, "chore");
  const { command, target } = flow;
  const [tracked, setTracked] = useState<Tracked<ChoreDraft> | null>(null);
  const [errors, setErrors] = useState<ChoreErrors>({});
  const [prepared, setPrepared] = useState<{ rows: DiffRow[]; payload: (key: string) => object } | null>(null);
  const [pick, setPick] = useState<{ task: HistoricalTask; count: number } | null>(null);
  const [recorded, setRecorded] = useState<Recorded | null>(null);
  const [version, setVersion] = useState(0);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const restoreReviewFocus = useRef(false);
  useEffect(() => {
    if (flow.step === "correct" && restoreReviewFocus.current) {
      restoreReviewFocus.current = false;
      requestAnimationFrame(() => reviewButton.current?.focus());
    }
  }, [flow.step]);
  const correcting = flow.step === "correct" || flow.step === "confirm";
  useUnsaved(correcting && dirtyOf(tracked));
  const chore = detail.chore, active = chore.status === "active";
  const currentRoutine = detail.current_routine;
  const running = isRunning(currentRoutine ? currentRoutine.routine : null);
  const retained = new Set(target.products.map(product => product.id));

  const open = (next: ChoreStep) => (event: MouseEvent<HTMLButtonElement>) => {
    flow.open(next, event.currentTarget); setErrors({}); setPrepared(null); setPick(null);
    setTracked(next === "correct" ? track(choreDraftOf(detail, asOf, tz)) : null);
  };
  const close = () => { if (!confirmDiscard(correcting && dirtyOf(tracked))) return; flow.close(); setTracked(null); setPrepared(null); };
  /** Every field the person changed is tracked by itself, so a recompare keeps exactly those. */
  const change = (next: ChoreDraft) => setTracked(current => {
    if (!current) return current;
    let value = current;
    for (const field of Object.keys(next) as (keyof ChoreDraft)[]) if (JSON.stringify(next[field]) !== JSON.stringify(current.draft[field])) value = edit(value, field, next[field]);
    return value;
  });
  const rebase = () => {
    if (!flow.adopt()) return;
    setTracked(current => current && rebaseTracked(current, choreDraftOf(detail, asOf, tz)));
    setPrepared(null); flow.setStep(current => current === "confirm" ? "correct" : current);
  };
  const review = async () => {
    if (!tracked || flow.busy) return;
    const built = buildChore(tracked.draft, retained);
    if (!built.ok) { setErrors(built.errors); return; }
    setErrors({}); flow.setProblem("");
    const content: ChoreContent = built.value;
    const result = await flow.reads.run(async read => {
      const latest = await read<HouseholdChoreDetail>(choreUrl(target.chore.id, asOf), "この家事");
      if (latest.chore.revision !== target.chore.revision || !sameRefSet(latest.action_refs.correct, target.action_refs.correct)) return null;
      const products = await freshProducts(read, content.products, new Set(latest.products.map(product => product.id)));
      if (content.scheduling.mode !== "keep" && isRunning(latest.current_routine ? latest.current_routine.routine : null)) {
        throw new Error("今の繰返しは続けているため、外したり新しい繰返しに替えたりできません。先に繰返しの画面で休止または使用終了にしてください。");
      }
      return { latest, products };
    });
    if (!result) return;
    if (!result.ok) { flow.setProblem(result.message); return; }
    if (!result.value) { flow.stale("家事"); return; }
    const { latest, products } = result.value;
    const expected: RecordRef[] = unionRefs(latest.action_refs.correct, products);
    command.reset();
    setPrepared({ rows: choreDiffRows(latest, content), payload: key => correctChorePayload(key, latest.chore.id, content, products, expected) });
    flow.setStep("confirm");
  };
  const sendCorrect = () => {
    if (!prepared) return;
    void command.send("household.chore.correct", prepared.payload, () => {
      setTracked(null); setPrepared(null);
      flow.finish("訂正しました。作成済みのタスクや繰返しの名前は変えていません。");
    });
  };
  const retire = async () => {
    if (flow.busy) return;
    flow.setProblem("");
    const result = await flow.reads.run(async read => {
      const latest = await read<HouseholdChoreDetail>(choreUrl(target.chore.id, asOf), "この家事");
      if (latest.chore.revision !== target.chore.revision || !sameRefSet(latest.action_refs.retire, target.action_refs.retire)) return null;
      if (isRunning(latest.current_routine ? latest.current_routine.routine : null)) throw new Error("今の繰返しは続けているため、使用終了にできません。先に繰返しの画面で休止または使用終了にしてください。");
      return latest.action_refs.retire;
    });
    if (!result) return;
    if (!result.ok) { flow.setProblem(result.message); return; }
    if (!result.value) { flow.stale("家事"); return; }
    const expected = result.value;
    void command.send("household.chore.retire", key => retireChorePayload(key, target.chore.id, expected),
      () => flow.finish("家事を使用終了にしました。作成済みのタスク・活動・消耗品の関連はそのまま残っています。"));
  };
  /** A pending occurrence chosen in the history becomes the explicit target of the record panel. */
  const choose = (item: HouseholdHistoryItem, event: MouseEvent<HTMLButtonElement>) => {
    const task = historicalOf(item);
    if (flow.step === "view") { flow.open("record", event.currentTarget); setRecorded(null); setPick({ task, count: 1 }); return; }
    if ((flow.step === "record" || flow.step === "record-confirm") && !flow.busy) {
      command.reset(); flow.setStep("record");
      setPick(current => ({ task, count: (current?.count ?? 0) + 1 }));
      requestAnimationFrame(() => document.getElementById("lp2-chore-record")?.focus());
    }
  };
  const onRecorded = (value: Omit<Recorded, "count">) => { setRecorded(current => ({ ...value, count: (current?.count ?? 0) + 1 })); setVersion(current => current + 1); };
  const recording = flow.step === "record" || flow.step === "record-confirm";

  const schedulingOptions: SchedulingOption[] = currentRoutine
    ? [
      { mode: "keep", label: "今の繰返しのまま", hint: "繰返しの名前・ルールの直し、休止・再開・使用終了は繰返しの画面で行います。" },
      { mode: "none", label: "繰返しを外す", hint: "今の繰返しは履歴として残ります。今の繰返しが続いている間は選べません。", disabled: running },
      { mode: "replace", label: "新しい繰返しに替える", hint: "新しい繰返しを作ります。今の繰返しと作成済みのタスクは履歴として残ります。今の繰返しが続いている間は選べません。", disabled: running },
    ]
    : [
      { mode: "keep", label: "繰返しなしのまま", hint: "必要な時に、その日の実施として記録します。" },
      { mode: "replace", label: "繰返しを新しく作る", hint: "次の回は一件ずつ用意し、過去の分はまとめて作りません。" },
    ];
  const routineLink = currentRoutine && <Link href={routineHref(currentRoutine.routine.id, tz, here)}>繰返し「{currentRoutine.routine.title}」の画面を開く</Link>;
  return (
    <>
      <article className="lp2-card lp2-stack" aria-labelledby="lp2-chore-title">
        <p className="lp2-kicker">家事</p>
        <h1 id="lp2-chore-title">{chore.name} <StatusBadge status={chore.status} /></h1>
        <FocusedStatus text={flow.message} testId="chore-message" />
        {recorded && (
          <FocusedStatus key={recorded.count} text={`${formatDate(recorded.completedOn)}の実施を記録しました。`} testId="record-result">
            <ul className="lp2-list">
              <li>タスク: {recorded.taskId ? <Link href={taskHref(recorded.taskId, tz, here)}>{recorded.title}</Link> : recorded.title}（完了）</li>
              <li data-testid="record-result-activities">記録時の活動の関連: {recorded.activities === null ? "応答から確認できません。タスクの画面で確認してください。" : recorded.activities.length === 0 ? "ありません（活動は追加していません）" : recorded.activities.map((activity, index) => <span key={activity.id}>{index > 0 && "、"}<Link href={activityHref(activity.id, tz, here)}>活動{recorded.activities!.length > 1 ? index + 1 : ""}を開く</Link>{activity.status !== "active" && "（取消済み）"}</span>)}</li>
              <li data-testid="record-result-next">今の家事の次: {recorded.choreRevision !== null && detail.chore.revision >= recorded.choreRevision ? currentRoutine ? projectionNext(currentRoutine) : "繰返しはありません" : "最新の家事の状態を確認しています…"}</li>
            </ul>
          </FocusedStatus>
        )}
        {!active && <p className="lp2-notice" data-testid="chore-retired">この家事は使用終了しています。実施・訂正はできません。タスク・活動・消耗品の記録と履歴はそのまま見られます。</p>}
        <dl className="lp2-facts">
          <div><dt>場所</dt><dd data-testid="chore-location">{chore.location ?? "未記録"}</dd></div>
          <div><dt>前回の実施</dt><dd data-testid="chore-last"><PerformanceLink performance={detail.last_performed} tz={tz} here={here} empty={lastPerformedText(null)} /></dd></div>
          <div><dt>前回の予定回の完了</dt><dd><PerformanceLink performance={detail.last_scheduled_completion} tz={tz} here={here} empty="まだありません" /></dd></div>
          <div><dt>次</dt><dd className="lp2-household-next" data-testid="chore-next">{currentRoutine ? projectionNext(currentRoutine) : "繰返しはありません（予定は作りません）"}
            {currentRoutine?.pending_task && <> <Link href={taskHref(currentRoutine.pending_task.id, tz, here)}>その回を開く</Link></>}</dd></div>
          <div><dt>実施の履歴</dt><dd data-testid="chore-history-total">{detail.history_total_count}件（取消済み・未完了を含みます）</dd></div>
          {chore.note && <div><dt>メモ</dt><dd className="lp2-household-note">{chore.note}</dd></div>}
          <div><dt>記録の状態</dt><dd>{active ? "使用中" : "使用終了"}</dd></div>
        </dl>
        {active && flow.step === "view" && (
          <div className="lp2-stack lp2-stack-tight">
            <div className="lp2-actions">
              <button id="lp2-chore-action-record" type="button" className="lp2-button lp2-primary" onClick={event => { setRecorded(null); open("record")(event); }} disabled={!fresh}>実施を記録</button>
              <button id="lp2-chore-action-correct" type="button" className="lp2-button" onClick={open("correct")} disabled={!fresh}>訂正する</button>
            </div>
            <div className="lp2-danger-zone">
              <button id="lp2-chore-action-retire" type="button" className="lp2-button lp2-quiet lp2-danger" onClick={open("retire")} disabled={!fresh}>使用終了にする</button>
              <span className="lp2-hint">タスク・活動・消耗品の記録は変わりません（確認画面があります）。</span>
            </div>
            {!fresh && <p role="status" className="lp2-hint">最新の内容を読み込んでから操作できます。</p>}
          </div>
        )}
      </article>

      {recording && (
        <RecordPanel flow={flow} current={detail} asOf={asOf} tz={tz} pick={pick} reload={reload} onRecorded={onRecorded} />
      )}

      {correcting && tracked && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-chore-correct">
          <h2 id="lp2-chore-correct" tabIndex={-1}>この家事を訂正</h2>
          {movedOf(flow, "家事", rebase)}
          <FocusedStatus text={flow.problem} tone="warn" testId="chore-problem" />
          <div hidden={flow.step === "confirm"}>
            <form className="lp2-stack" noValidate onSubmit={event => { event.preventDefault(); void review(); }}>
              <ChoreFields id="chore-correct" draft={tracked.draft} onChange={change} errors={errors} locked={flow.busy} retained={retained} options={schedulingOptions}
                schedulingNote={currentRoutine && (
                  <p className={running ? "lp2-notice" : "lp2-hint"} data-testid="chore-scheduling-note">
                    {running ? "今の繰返しは続けています。外す・替えるには、先に繰返しの画面で休止または使用終了にしてください（この画面からは休止しません）。" : `今の繰返しは${currentRoutine.routine.status === "active" ? "休止中" : "使用終了"}です。外す・替えることができます。`}
                    {" "}{routineLink}
                  </p>
                )} />
              <div className="lp2-actions">
                <button ref={reviewButton} type="submit" className="lp2-button lp2-primary" disabled={flow.busy}>{flow.reads.busy ? "最新の内容を確認しています…" : "変更内容を確認"}</button>
                <button type="button" className="lp2-button lp2-quiet" onClick={close} disabled={command.locked}>訂正をやめる</button>
              </div>
            </form>
          </div>
          {flow.step === "confirm" && prepared && (
            <ConfirmBlock flow={flow} rows={prepared.rows} caption="訂正前と訂正後" sendLabel="この内容で訂正" onSend={sendCorrect} reload={reload} testId="chore-confirm"
              onBack={() => { if (command.locked) return; restoreReviewFocus.current = true; command.reset(); setPrepared(null); flow.setStep("correct"); }} onRecheck={() => void review()}
              note={<p className="lp2-hint">家事の名前を変えても、作成済みのタスクや繰返しの名前は変わりません。消耗品は既定として結び付けるだけで、残量・購入・支払いは変わりません。</p>} />
          )}
        </section>
      )}

      {flow.step === "retire" && (
        <section className="lp2-card lp2-stack" aria-labelledby="lp2-chore-retire">
          <h2 id="lp2-chore-retire" tabIndex={-1}>この家事を使用終了にしますか？</h2>
          {movedOf(flow, "家事", () => void flow.adopt())}
          <FocusedStatus text={flow.problem} tone="warn" testId="chore-problem" />
          <p>使用終了にすると、この家事には新しい実施を記録できなくなります。作成済みのタスク・活動・消耗品の関連と履歴はそのまま残ります。</p>
          {running && <p className="lp2-notice lp2-warn" data-testid="retire-running">今の繰返しは続けているため、使用終了にできません。先に繰返しの画面で休止または使用終了にしてください（この画面からは休止しません）。 {routineLink}</p>}
          {statusOf(flow, reload)}
          <div className="lp2-actions">
            <button type="button" className="lp2-button lp2-danger" onClick={() => void retire()} disabled={flow.busy || flow.moved || running}>使用終了にする</button>
            <button type="button" className="lp2-button" onClick={close} disabled={command.locked}>やめる</button>
          </div>
        </section>
      )}

      <RoutineSection detail={detail} tz={tz} here={here} />
      <ProductsSection detail={detail} />
      <HouseholdConsumptions key={version} choreId={chore.id} here={here} tz={tz} />
      <ChoreHistory choreId={chore.id} tz={tz} here={here} version={version} onPick={choose} pickLabel="この回を記録する"
        pickDisabled={!active || !fresh || flow.busy || !(flow.step === "view" || recording)} />
      <p className="lp2-hint"><Link href={workspaceHref(state)}>家事の一覧へ</Link></p>
    </>
  );
}

function RoutineSection({ detail, tz, here }: { detail: HouseholdChoreDetail; tz: string; here: string }) {
  const current = detail.current_routine;
  const history = detail.routines.filter(entry => !entry.current);
  return (
    <section className="lp2-card lp2-stack" aria-labelledby="chore-routine-title" data-testid="chore-routine">
      <HeadingHelp id="chore-routine-title" title="繰返し" name="繰返し" topic="操作の場所" testId="chore-routine-help">
        <p>繰返しの名前・ルールの訂正、休止・再開・使用終了、予定回の見送り・延期・取消・未完了に戻すことは、繰返しやタスクの画面で行います。休止中の分をまとめて作ることはありません。</p>
      </HeadingHelp>
      {current ? (
        <dl className="lp2-facts">
          <div><dt>今の繰返し</dt><dd><Link href={routineHref(current.routine.id, tz, here)}>{current.routine.title}</Link>{current.routine.status !== "active" && <StatusBadge status={current.routine.status} />}</dd></div>
          <div><dt>ルール</dt><dd>{projectionRuleText(current)}（{formatDate(current.routine.anchor_on)}から・{current.routine.timezone}）</dd></div>
          <div><dt>状態</dt><dd data-testid="chore-routine-state">{current.routine.status !== "active" ? "使用終了" : current.routine.state === "paused" ? `休止中${current.routine.paused_on ? `（${formatDate(current.routine.paused_on)}から）` : ""}` : "続けている"}</dd></div>
          <div><dt>未完了の予定回</dt><dd>{current.pending_task ? <><Link href={taskHref(current.pending_task.id, tz, here)}>{current.pending_task.title}</Link>（予定日 {dateText(current.pending_task.occurrence_on)}・{taskStateText(current.pending_task)}）</> : "ありません"}</dd></div>
          <div><dt>この繰返しの前回の完了</dt><dd>{current.last_completion?.completed_on ? formatDate(current.last_completion.completed_on) : "まだありません"}</dd></div>
        </dl>
      ) : <p className="lp2-muted">今の繰返しはありません。実施は単発の実施として記録します。</p>}
      {history.length > 0 && (
        <>
          <h3>以前の繰返し（履歴として残っています）</h3>
          <ul className="lp2-list" data-testid="chore-routine-history">
            {history.map(entry => (
              <li key={entry.routine.id}>
                <Link href={routineHref(entry.routine.id, tz, here)}>{entry.routine.title}</Link>{" "}
                <span className="lp2-muted">{entry.routine.status !== "active" ? "使用終了" : entry.routine.state === "paused" ? "休止中" : "続けている"}・前回の完了 {entry.last_completed_on ? formatDate(entry.last_completed_on) : "なし"}</span>
                {entry.pending_task_id && <> <Link href={taskHref(entry.pending_task_id, tz, here)}>未完了の回を開く</Link></>}
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="lp2-hint">関連する繰返しは全{detail.routines_total_count}件です。</p>
    </section>
  );
}

function ProductsSection({ detail }: { detail: HouseholdChoreDetail }) {
  const products = detail.products.map(productChoiceOf);
  return (
    <section className="lp2-card lp2-stack" aria-labelledby="chore-products-title" data-testid="chore-products">
      <HeadingHelp id="chore-products-title" title={consumableNote} name="関連する消耗品" topic="意味" testId="chore-products-help">
        <p>この家事でふつう使う物の既定です。実際に使った量・残量・在庫・購入・支払いではありません。実施ごとの関連は履歴に出ます。</p>
      </HeadingHelp>
      {products.length ? (
        <ul className="lp2-list">
          {products.map(product => <li key={product.id}><span className="lp2-household-row"><strong>{product.name}</strong> <ProductFacts product={product} /></span></li>)}
        </ul>
      ) : <p className="lp2-muted">既定の消耗品はありません（在庫がないという意味ではありません）。</p>}
      <p className="lp2-hint" data-testid="chore-products-total">全{detail.products_total_count}件</p>
    </section>
  );
}
