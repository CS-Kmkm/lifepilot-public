"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { dayCloseChangeFields, type DayCloseResult, type DayCloseView as DayCloseDto, type EstimatedRow } from "@/contracts/lp2-day-close";
import { newOperationKey, postJson } from "../api";
import { LoadState } from "../detail";
import { HeadingHelp } from "../HeadingHelp";
import { useLoad, useView } from "../hooks";
import { formatDate, formatMinutes, hrefWith, isLocalDate, todayIn } from "../model";
import { Button, Card, Field, Input, Notification, StatusBadge, Textarea } from "../primitives";
import { GuardedLink as Link, useShell } from "../Shell";
import { actionLabels, buildItems, categoryLabels, choiceFieldId, dayCloseHref, dayCloseUrl, firstInvalidId, initialChoice, timeLabel, type FieldError, type RowChoice } from "./model";

/**
 * /day-close (#217): one day's estimated actuals, each row confirmed 予定どおり, 変更 (only the difference) or やらなかった,
 * then one 「この日を締める」 for the whole day. The request is one transaction on the server; after a lost answer the same
 * choices are resent under the same operation key, so nothing is recorded twice; until that outcome is known the
 * choices stay locked, so a changed request never runs under a new key after the first may have been applied (#231
 * B10-05). A 変更 the screen refuses is shown on its field and focused (B05-B06-04). Today and the 7 days before it can be
 * closed, one day at a time; an older day is shown as an estimate only.
 */
export function DayCloseView() {
  const { state, params, now } = useView();
  const router = useRouter();
  const tz = state.tz, today = todayIn(tz, now);
  const requested = params.get("date");
  const date = isLocalDate(requested) ? requested : today;
  const load = useLoad<DayCloseDto>(dayCloseUrl(date, tz));
  return (
    <div className="lp2-stack lp2-stack-loose">
      <header className="lp2-page-head">
        <div className="lp2-page-title">
          <p className="lp2-eyebrow">1日の締め・{tz}</p>
          <h1>1日の締め</h1>
          <p className="lp2-lede">予定・習慣・家事・献立から推定した実績を確かめ、1回の確定でまとめて記録します。推定は、確定するまで記録や集計に含まれません。</p>
        </div>
      </header>
      <Field id="day-close-date" label="締める日" hint="今日と、その前の7日間を1日ずつ締められます。">
        <Input type="date" value={date} max={today} onChange={event => { if (isLocalDate(event.target.value)) router.replace(dayCloseHref(tz, event.target.value)); }} />
      </Field>
      <LoadState outcome={load.current} noun="この日の推定実績" back="/home" onReload={load.reload}>
        {view => <DayBody key={`${view.date}|${view.timezone}`} view={view} reload={load.reload} />}
      </LoadState>
    </div>
  );
}

type Result = { tone: "success" | "warning" | "error"; text: string; stale?: boolean };

function DayBody({ view, reload }: { view: DayCloseDto; reload(): void }) {
  const { expire } = useShell();
  const [choices, setChoices] = useState<Record<string, RowChoice>>({});
  const [errors, setErrors] = useState<Record<string, FieldError>>({});
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  // The last send whose outcome is unknown: the same choices go again under its key, never a new one.
  const pending = useRef<{ content: string; key: string } | null>(null);
  // Set while that outcome is unknown: the choices are locked until the resend settles it or the day is read again.
  const [unsettled, setUnsettled] = useState(false);
  const rows = view.estimated.rows, totals = view.estimated.totals;
  const choiceOf = (row: EstimatedRow) => choices[row.key] ?? initialChoice(row);
  const change = (row: EstimatedRow, patch: Partial<RowChoice>) => setChoices(current => ({ ...current, [row.key]: { ...(current[row.key] ?? initialChoice(row)), ...patch } }));
  const included = rows.filter(row => choiceOf(row).include).length;
  const day = { from: view.date, to: view.date, tz: view.timezone, domains: [], status: "active" as const };
  const others = view.unclosed.days.filter(other => other.date !== view.date);

  async function close() {
    const built = buildItems(rows, choiceOf);
    const invalid = firstInvalidId(rows, built.errors);
    // Rendered first, so the field's error and aria-invalid exist when focus moves to it.
    flushSync(() => { setErrors(built.errors); if (invalid) setResult({ tone: "error", text: "入力を確認してください。何も記録していません。" }); });
    if (invalid) { document.getElementById(invalid)?.focus(); return; }
    if (!built.items.length) return;
    const content = JSON.stringify({ date: view.date, tz: view.timezone, items: built.items });
    const key = pending.current?.content === content ? pending.current.key : newOperationKey();
    pending.current = { content, key };
    setBusy(true); setResult(null);
    const outcome = await postJson<DayCloseResult>("/api/lp2/day-close", { operation_key: key, date: view.date, tz: view.timezone, items: built.items });
    setBusy(false);
    if (outcome.kind === "ok") {
      pending.current = null; setUnsettled(false); setChoices({});
      setResult({ tone: "success", text: `${outcome.data.applied.length}件を確定して記録しました。訂正や取消は、それぞれの記録の詳細からできます。` });
      reload(); return;
    }
    if (outcome.kind === "unauthenticated") { expire(); setResult({ tone: "warning", text: "ログインし直してから、もう一度「この日を締める」を押してください。同じ操作として送り直します。" }); return; }
    // The server refuses the whole request as one: a refusal settles this key, and this key wrote nothing. The choices
    // were locked since any earlier unknown send, so that send had this same key and was not applied either.
    if (outcome.kind === "not_found" || (outcome.kind === "rejected" && (outcome.status === 409 || outcome.status === 422))) {
      pending.current = null; setUnsettled(false);
      setResult({ tone: "error", text: `${outcome.message}この操作では、この日の記録を1件も変えていません。`, stale: outcome.kind === "not_found" || outcome.status === 409 }); return;
    }
    setUnsettled(true);
    setResult({ tone: "warning", stale: true, text: "保存できたか確認できません。結果が分かるまで、選んだ内容を変えられないようにしています。もう一度「この日を締める」を押すと同じ操作として送り直すので、二重には記録されません。最新の内容を読み込むと、記録されたかどうかを確かめられます。" });
  }
  function reread() { pending.current = null; setUnsettled(false); setResult(null); setChoices({}); setErrors({}); reload(); }

  return (
    <div className="lp2-stack">
      {others.length > 0 && (
        <Notification tone="info" title={`締めていない日があります（直近${view.unclosed.window_days}日）`}>
          <ul className="lp2-list" data-testid="day-close-unclosed">
            {others.map(other => <li key={other.date}><Link href={dayCloseHref(view.timezone, other.date)}>{formatDate(other.date)}（推定 {other.count}件）</Link></li>)}
          </ul>
        </Notification>
      )}
      {!view.closable && (
        <Notification tone="info">{view.date > view.today ? "まだ来ていない日は締められません。" : `${view.unclosed.window_days}日より前の日は締めの対象外です。推定のまま表示しています。`}</Notification>
      )}
      {/* What 推定 counts is a definition (#224, #230 B03): behind the heading's 「？」, not always shown. */}
      <Card aria-labelledby="day-close-estimates-title">
        <HeadingHelp id="day-close-estimates-title" title={`${formatDate(view.date)}の推定実績`} name={`${formatDate(view.date)}の推定実績`} className="lp2-card-head" testId="day-close-help"
          after={<div className="lp2-actions">
            <Link className="lp2-button" href={hrefWith("/records/new", day)} data-testid="day-close-add">＋ 予定外の記録を追加</Link>
            <Link className="lp2-button" href={view.review.href} data-testid="day-close-review">確認待ち {view.review.count}件</Link>
          </div>}>
          <p>推定は確定した実績とは別に数え、合計しません。金額・在庫・睡眠・体調・仕事は推定しません。</p>
        </HeadingHelp>
        <p className="lp2-hint" data-testid="day-close-totals">推定 {totals.count}件・{formatMinutes(totals.minutes)}{totals.unknown_minutes_count ? `（ほかに時間不明 ${totals.unknown_minutes_count}件）` : ""}。{view.date === view.today && rows.some(row => row.time.kind === "date") ? "時刻のない今日の予定・習慣・献立は、今日が始まった時から推定に含めています。" : ""}</p>
        {rows.length ? (
          <ul className="lp2-rows" data-testid="day-close-rows">
            {rows.map(row => <DayCloseRow key={row.key} row={row} choice={choiceOf(row)} error={errors[row.key]} disabled={!view.closable || busy || unsettled} onChange={patch => change(row, patch)} />)}
          </ul>
        ) : <p className="lp2-empty" data-testid="day-close-empty">この日に確定を待つ推定実績はありません。</p>}
      </Card>
      {/* The Notification's message is the only live region (B05-B06-05): this container is not one. */}
      <div data-testid="day-close-result">
        {result && <Notification tone={result.tone} action={result.stale ? { label: "最新の内容を読み込む", onAction: reread } : undefined}>{result.text}</Notification>}
      </div>
      {view.closable && rows.length > 0 && (
        <div className="lp2-actions">
          <Button variant="primary" loading={busy} loadingLabel="締めています…" aria-disabled={included === 0 || undefined} onClick={() => { void close(); }} data-testid="day-close-confirm">この日を締める</Button>
          <span className="lp2-hint">{included}件をまとめて確定します。1件でも確定できないときは、どれも記録しません。</span>
        </div>
      )}
    </div>
  );
}

/** One estimated row: what it is, its 推定 mark, whether it is included, the three outcomes and 変更's difference editor. */
export function DayCloseRow({ row, choice, error, disabled, onChange }: { row: EstimatedRow; choice: RowChoice; error?: FieldError; disabled: boolean; onChange(patch: Partial<RowChoice>): void }) {
  const fields = dayCloseChangeFields[row.source], name = `day-close-${row.key}`;
  const errorOf = (field: FieldError["field"]) => error?.field === field ? error.message : undefined;
  return (
    <li className="lp2-row-item" data-testid="day-close-row" data-key={row.key}>
      <div className="lp2-row-main lp2-stack lp2-stack-tight">
        <span className="lp2-row-title">{row.title} <StatusBadge tone="info">推定</StatusBadge></span>
        <span className="lp2-meta">{categoryLabels[row.category]}・{timeLabel(row)}・{row.minutes === null ? "時間不明" : formatMinutes(row.minutes)}</span>
        <label><input type="checkbox" checked={choice.include} disabled={disabled} onChange={event => onChange({ include: event.target.checked })} /> この日の締めに含める</label>
        <fieldset className="lp2-actions" disabled={disabled || !choice.include}>
          <legend className="lp2-visually-hidden">{row.title}の結果</legend>
          {row.actions.map(action => (
            <label key={action}><input type="radio" name={name} value={action} checked={choice.action === action} onChange={() => onChange({ action })} /> {actionLabels[action]}</label>
          ))}
        </fieldset>
        {choice.include && choice.action === "modified" && (
          <div className="lp2-stack lp2-stack-tight" data-testid="day-close-diff">
            {fields.includes("title") && <Field id={choiceFieldId(row, "title")} label="内容" hint={`予定: ${row.title}`} error={errorOf("title")}><Input value={choice.title} disabled={disabled} onChange={event => onChange({ title: event.target.value })} /></Field>}
            {fields.includes("duration_minutes") && <Field id={choiceFieldId(row, "minutes")} label="実際にかかった時間（分）" hint={`予定: ${row.minutes === null ? "不明" : formatMinutes(row.minutes)}`} error={errorOf("minutes")}><Input type="number" inputMode="numeric" min={1} max={1440} value={choice.minutes} disabled={disabled} onChange={event => onChange({ minutes: event.target.value })} /></Field>}
            {fields.includes("note") && <Field id={choiceFieldId(row, "note")} label="メモ" hint="入力すると献立のメモの代わりに記録します。" error={errorOf("note")}><Textarea value={choice.note} disabled={disabled} onChange={event => onChange({ note: event.target.value })} /></Field>}
          </div>
        )}
      </div>
    </li>
  );
}
