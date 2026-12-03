"use client";

import { useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { ActivityView, CommandResult } from "../api";
import { RefreshProblem, StatusBadge, UnconfirmedBadge } from "../detail";
import { describeTime } from "../drafts";
import { Field, Notices } from "../fields";
import { useCommand, useLoad, useView } from "../hooks";
import { formatDate, isUuid, statuses, todayIn, viewIdentity, type Status } from "../model";
import { againLearningDraft, againParam, againWorkDraft } from "../rerecord";
import { ListState, StateBadge } from "../planning/parts";
import { GuardedLink as Link, useUnsaved } from "../Shell";
import { focusInvalid, LearningFieldsEditor, SourceFields, WorkFieldsEditor } from "./forms";
import { MaterialsSection } from "./MaterialsSection";
import { focusLater, FreshPicksNotice, freshBlocked, Pager, SelectField, SessionStatus, useFreshPicks, usePages } from "./parts";
import {
  adoptPicks, buildLearningFields, buildSource, buildWorkFields, checkSessionFilter, contextsHref, emptyCreate, emptyLearningFields, emptyWorkFields,
  familyNames, lastDays, learningCreatePayload, listLimit, orderedDomainText, pickActivity, progressBasis, progressText, recordOf, relatedText, sessionFilterText, sessionHref, sessionListUrl, sessionStatusLabels, sessionUrl,
  workCreatePayload, workspaceHref, sessionDisplayTitle, newActivityDisplayName, type AnyView, type BuiltSource, type CreateDraft, type Family, type LearningContent, type LearningFields, type Page, type Picked, type PickedActivity,
  type SessionErrors, type SessionFilter, type SessionResult, type SessionScope, type WorkContent, type WorkFields, type LearningView, type WorkView,
} from "./sessions";
import "../planning/planning.css";
import "./work-learning.css";

const ledes: Record<Family, string> = {
  work: "仕事の時間と内容を残します。タスクがなくても記録でき、プロジェクトやタスクは必要なときだけ結べます。",
  learning: "学んだ内容と時間、教材の進み具合を残します。教材・文脈・タスク・目標は必要なときだけ結べます。",
};

/**
 * /domains/work and /domains/learning: record a session (a new Activity, or one already recorded),
 * and read the paged history of a period with its full count. ?attach=<activity id> offers that
 * Activity for attaching; nothing is chosen until the person chooses it.
 */
export function SessionWorkspace({ family }: { family: Family }) {
  const view = useView();
  // Use the Shell's canonical identity: real period/status changes start a new view;
  // equivalent query spellings keep its filter and unsaved input mounted.
  const identity = viewIdentity(new URL(`/domains/${family}?${view.params}`, "http://lp2.invalid"), view.now);
  return <SessionWorkspaceBody key={identity} family={family} view={view} />;
}
function SessionWorkspaceBody({ family, view }: { family: Family; view: ReturnType<typeof useView> }) {
  const { state, notices, params, now } = view;
  // "Today" of the shown page: the default date of a new session and of the history period (see ShownClock).
  const today = todayIn(state.tz, now);
  const self = workspaceHref(family, state.tz);
  const rawAttach = params.get("attach");
  const attachId = rawAttach && isUuid(rawAttach) ? rawAttach : null;
  // 「変えて記録」 (#212): the form starts from an earlier session of this family (?again=<id>), dated today.
  const rawAgain = params.get(againParam);
  const againId = rawAgain && isUuid(rawAgain) ? rawAgain : null;
  const [filter, setFilter] = useState<SessionFilter>(() => ({ status: state.status, from: state.from, to: state.to, tz: state.tz }));
  const url = sessionListUrl(family, filter);
  const load = useLoad<Page<AnyView>>(url);
  const name = familyNames[family];
  return (
    <div className="lp2-stack lp2-stack-loose">
      <header className="lp2-page-head lp2-page-head-compact">
        <div className="lp2-page-title">
          <p className="lp2-eyebrow">生活領域</p>
          <h1 className="lp2-display">{name}</h1>
          <p className="lp2-lede">{ledes[family]}</p>
        </div>
        <div className="lp2-head-actions">
          <Link href={contextsHref(state.tz, family === "work" ? { kind: "project" } : {})} className="lp2-button lp2-quiet">{family === "work" ? "プロジェクトを作る・見る" : "文脈（試験・テーマ）を作る・見る"}</Link>
        </div>
      </header>
      <Notices notices={notices} />
      {rawAttach && !attachId && <p role="status" className="lp2-notice">付ける活動の指定を確認できないため、選んでいません。</p>}
      <div className="lp2-plan-layout">
        <section className="lp2-card lp2-stack lp2-plan-create" aria-labelledby={`${family}-create-title`}>
          <h2 id={`${family}-create-title`}>{name}を記録</h2>
          {againId ? <AgainSession family={family} id={againId} tz={state.tz} today={today} returnTo={self} onCreated={load.reload} />
            : <SessionCreate family={family} tz={state.tz} today={today} attachId={attachId} returnTo={self} onCreated={load.reload} />}
        </section>
        <section className="lp2-card lp2-stack lp2-plan-list" aria-labelledby={`${family}-list-title`}>
          <SessionList family={family} filter={filter} onFilter={setFilter} url={url} load={load} returnTo={self} />
        </section>
      </div>
      {family === "learning" && <MaterialsSection tz={state.tz} today={today} returnTo={self} />}
    </div>
  );
}

interface Spec<F, C> {
  empty(): F;
  build(fields: F): { ok: true; value: C } | { ok: false; errors: SessionErrors };
  payload(key: string, content: C, source: BuiltSource): object;
  picks(fields: F): (Picked | null)[];
  editor(props: { id: string; fields: F; onChange(next: F): void; errors: SessionErrors; disabled: boolean }): ReactNode;
}
const workSpec: Spec<WorkFields, WorkContent> = {
  empty: emptyWorkFields, build: buildWorkFields, payload: workCreatePayload, picks: fields => [fields.project, fields.task],
  editor: props => <WorkFieldsEditor {...props} />,
};
const learningSpec: Spec<LearningFields, LearningContent> = {
  empty: emptyLearningFields, build: fields => buildLearningFields(fields, null), payload: learningCreatePayload, picks: fields => [fields.material, fields.context, fields.task, fields.goal],
  editor: props => <LearningFieldsEditor {...props} basis={progressBasis(props.fields, null)} />,
};

/** The create form started from an earlier session: read it, then the form with its content and links, dated today. */
function AgainSession({ family, id, tz, today, returnTo, onCreated }: { family: Family; id: string; tz: string; today: string; returnTo: string; onCreated(): void }) {
  const { current, reload } = useLoad<AnyView>(sessionUrl(family, id));
  const view = current?.kind === "ok" && recordOf(current.data).status === "active" ? current.data : null;
  const [prefill, setPrefill] = useState<CreateDraft<WorkFields> | CreateDraft<LearningFields> | null>(null);
  if (!prefill && view) setPrefill(family === "work" ? againWorkDraft(view as WorkView, today, tz) : againLearningDraft(view as LearningView, today, tz));
  if (current === null) return <p role="status" className="lp2-loading">元の記録を読み込んでいます…</p>;
  const problem = current.kind !== "ok" ? (current.kind === "not_found" ? "元の記録が見つかりません。" : "元の記録を読み込めませんでした。") : prefill ? null : "取消した記録は同じ内容で記録できません。";
  return (
    <div className="lp2-stack">
      {problem ? (
        <div role="alert" className="lp2-notice lp2-warn" data-testid="again-problem">
          <p>{problem}</p>
          <div className="lp2-actions">
            {current.kind !== "ok" && current.kind !== "not_found" && <button type="button" className="lp2-button" onClick={reload}>もう一度読み込む</button>}
            <Link href={returnTo}>空の入力欄から記録する</Link>
          </div>
        </div>
      ) : <p className="lp2-notice" data-testid="again-note">前回と同じ内容と関連先を入れています。結果・理解のメモと進捗は空にしています。日付は今日（{formatDate(today)}）です。前の記録は変わりません。</p>}
      {prefill && <SessionCreate family={family} tz={tz} today={today} attachId={null} returnTo={returnTo} onCreated={onCreated} prefill={prefill} />}
    </div>
  );
}

/** A saved session is final: the form stays locked with links to it until the person starts the next one. */
function SessionCreate({ family, tz, today, attachId, returnTo, onCreated, prefill = null }: { family: Family; tz: string; today: string; attachId: string | null; returnTo: string; onCreated(): void;
  /** The first form's content (#212 「変えて記録」); 続けて記録する starts the next one empty. */
  prefill?: CreateDraft<WorkFields> | CreateDraft<LearningFields> | null }) {
  const command = useCommand();
  const [round, setRound] = useState(0);
  const [created, setCreated] = useState<{ id: string; activityId: string; attached: boolean } | null>(null);
  const done = (result: CommandResult, attached: boolean) => {
    const value = result as SessionResult, id = family === "work" ? value.work_id : value.learning_id;
    if (id && value.activity_id) setCreated({ id, activityId: value.activity_id, attached });
    onCreated();
  };
  const next = () => { command.reset(); setCreated(null); setRound(value => value + 1); focusLater(`${family}-new-content`); };
  const other: Family = family === "work" ? "learning" : "work";
  const success = created && (
    <>
      <p>{familyNames[family]}を記録しました。{created.attached ? "選んだ活動のタイトル・時間はそのままです。" : "活動も一緒に記録しました。"}</p>
      <div className="lp2-actions">
        <Link href={sessionHref(family, created.id, tz, returnTo)} className="lp2-button">記録した{familyNames[family]}を開く</Link>
        <Link href={workspaceHref(other, tz, { attach: created.activityId })} className="lp2-button lp2-quiet">同じ活動に{familyNames[other]}も付ける</Link>
        <button type="button" className="lp2-button lp2-primary" onClick={next}>続けて記録する</button>
      </div>
    </>
  );
  const props = { family, tz, today, attachId, command, onDone: done, success };
  const first = round === 0 ? prefill : null;
  return family === "work" ? <CreateForm key={round} {...props} spec={workSpec} prefill={first as CreateDraft<WorkFields> | null} /> : <CreateForm key={round} {...props} spec={learningSpec} prefill={first as CreateDraft<LearningFields> | null} />;
}

function CreateForm<F extends object, C>({ family, tz, today, attachId, command, onDone, success, spec, prefill }: {
  family: Family; tz: string; today: string; attachId: string | null; command: ReturnType<typeof useCommand>; onDone(result: CommandResult, attached: boolean): void; success: ReactNode; spec: Spec<F, C>;
  prefill: CreateDraft<F> | null;
}) {
  const initial = useMemo(() => prefill ?? emptyCreate(spec.empty(), today, tz, family), [prefill, spec, today, tz, family]);
  const [draft, setDraft] = useState<CreateDraft<F>>(initial);
  const [errors, setErrors] = useState<SessionErrors>({});
  const form = useRef<HTMLFormElement>(null);
  const saved = command.phase.kind === "done";
  const locked = command.locked || saved;
  const dirty = !saved && JSON.stringify(draft) !== JSON.stringify(initial);
  useUnsaved(dirty);
  const picks = [...(draft.mode === "attach" ? [draft.attach] : []), ...spec.picks(draft.fields)].filter((pick): pick is Picked => pick !== null);
  const fresh = useFreshPicks(picks, command.phase.kind);
  const adopt = (latest: Picked[]) => {
    if (command.locked) return;
    command.reset();
    setDraft(current => ({ ...current, attach: current.attach ? adoptPicks({ attach: current.attach }, latest).attach : null, fields: adoptPicks(current.fields, latest) }));
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    const source = buildSource(draft), fields = spec.build(draft.fields);
    if (!source.ok || !fields.ok) {
      setErrors({ ...(source.ok ? {} : source.errors), ...(fields.ok ? {} : fields.errors) });
      focusInvalid(form.current);
      return;
    }
    setErrors({});
    if (freshBlocked(fresh)) return;
    const kind = `${family}.${source.value.mode === "new" ? "record" : "attach"}`;
    void command.send(kind, key => spec.payload(key, fields.value, source.value), result => onDone(result, source.value.mode === "attach"));
  };
  const chooseAttach = (pick: PickedActivity) => { setDraft({ ...draft, mode: "attach", attach: pick }); focusLater(`${family}-new-source-attach-label`); };
  return (
    <form ref={form} className="lp2-stack lp2-form" onSubmit={submit} noValidate>
      {attachId && draft.attach?.ref.id !== attachId && !saved && <AttachOffer id={attachId} onUse={chooseAttach} disabled={locked} />}
      {spec.editor({ id: `${family}-new`, fields: draft.fields, onChange: fields => setDraft({ ...draft, fields }), errors, disabled: locked })}
      <SourceFields id={`${family}-new-source`} family={family} mode={draft.mode} record={draft.record} attach={draft.attach} errors={errors} tz={tz} period={{ from: today, to: today }} disabled={locked} compact
        onMode={mode => setDraft({ ...draft, mode })} onRecord={record => setDraft({ ...draft, record })} onAttach={attach => setDraft({ ...draft, attach })} />
      {draft.mode === "new" && <p className="lp2-hint lp2-wl-break" data-testid="activity-name-preview">空欄なら、今回の内容の先頭を全体の表示名に使います。全体の表示名: <strong>{newActivityDisplayName(draft.record.title, "content" in draft.fields && typeof draft.fields.content === "string" ? draft.fields.content : "") || "（内容を入力すると表示します）"}</strong></p>}
      {!saved && <FreshPicksNotice fresh={fresh} locked={command.locked} onAdopt={adopt} />}
      <SessionStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} success={success} />
      <div className="lp2-actions">
        <button type="submit" className="lp2-button lp2-primary" disabled={locked}>{familyNames[family]}を記録する</button>
      </div>
    </form>
  );
}

/** The Activity named by ?attach, read for its title and time; the person decides whether to attach to it. */
function AttachOffer({ id, onUse, disabled }: { id: string; onUse(pick: PickedActivity): void; disabled: boolean }) {
  const { current, reload } = useLoad<ActivityView>(`/api/lp2/activities?id=${encodeURIComponent(id)}`);
  if (current === null) return <p role="status" className="lp2-muted">付ける候補の活動を読み込んでいます…</p>;
  if (current.kind !== "ok") return (
    <div role="alert" className="lp2-notice lp2-warn">
      <p>{current.kind === "not_found" ? "付ける候補の活動が見つかりません。" : current.kind === "unauthenticated" ? "ログインすると付ける候補の活動を表示します。" : "付ける候補の活動を読み込めませんでした。"}</p>
      {current.kind !== "not_found" && <button type="button" className="lp2-button" onClick={reload}>もう一度読み込む</button>}
    </div>
  );
  const view = current.data, usable = view.activity.status === "active" && view.activity.activity_kind === "generic";
  return (
    <div className="lp2-notice" data-testid="attach-offer">
      <p>この活動に付けて記録できます: <strong>{view.activity.title ?? "（タイトルなし）"}</strong>（{describeTime(view.activity.time)}・{orderedDomainText(view.activity.domains)}）</p>
      {usable ? <div><button type="button" className="lp2-button" onClick={() => onUse(pickActivity(view))} disabled={disabled}>この活動に付ける</button></div>
        : <p>この活動は{view.activity.status !== "active" ? "取消済み" : "一般の活動ではない"}ため、付けられません。</p>}
    </div>
  );
}

type Load<T> = ReturnType<typeof useLoad<T>>;

/**
 * The paged history of one family narrowed to one canonical FK (a material, a Context): its own
 * period, zone and status, with the full count. Used on the detail pages of what the sessions point to.
 */
export function ScopedSessions({ family, scope, tz, today, returnTo, heading, prefix }: { family: Family; scope: SessionScope; tz: string; today: string; returnTo: string; heading: string; prefix: string }) {
  const [filter, setFilter] = useState<SessionFilter>(() => ({ status: "all", ...lastDays(today, 366), tz }));
  const url = sessionListUrl(family, filter, listLimit, scope);
  const load = useLoad<Page<AnyView>>(url);
  return <SessionList family={family} filter={filter} onFilter={setFilter} url={url} load={load} returnTo={returnTo} scope={scope} heading={heading} prefix={prefix} />;
}

function SessionList({ family, filter, onFilter, url, load, returnTo, scope = {}, heading, prefix = family }: {
  family: Family; filter: SessionFilter; onFilter(next: SessionFilter): void; url: string; load: Load<Page<AnyView>>; returnTo: string; scope?: SessionScope; heading?: string; prefix?: string;
}) {
  const [draft, setDraft] = useState(filter);
  const [error, setError] = useState("");
  const { current, problem, reload, dataKey } = load;
  const set = (patch: Partial<SessionFilter>) => setDraft({ ...draft, ...patch });
  const apply = (event: FormEvent) => {
    event.preventDefault();
    const message = checkSessionFilter(draft);
    setError(message ?? "");
    if (message) return;
    if (sessionListUrl(family, draft, listLimit, scope) === url) reload(); else onFilter(draft);
  };
  const name = familyNames[family];
  return (
    <>
      <div className="lp2-panel-head">
        <h2 id={`${prefix}-list-title`}>{heading ?? `${name}の記録`}</h2>
        <button type="button" className="lp2-button lp2-quiet" onClick={reload}>最新の内容を読み込む</button>
      </div>
      <div className="lp2-filters">
        <p className="lp2-meta" data-testid={`${prefix}-conditions`}>表示中の条件: {sessionFilterText(filter)}</p>
        <details>
          <summary>条件を変える</summary>
          <form className="lp2-stack" onSubmit={apply} noValidate>
            <div className="lp2-row">
              <Field id={`${prefix}-filter-from`} label="期間の始まり"><input id={`${prefix}-filter-from`} type="date" value={draft.from} onChange={event => set({ from: event.target.value })} aria-invalid={!!error} /></Field>
              <Field id={`${prefix}-filter-to`} label="期間の終わり"><input id={`${prefix}-filter-to`} type="date" value={draft.to} onChange={event => set({ to: event.target.value })} aria-invalid={!!error} /></Field>
            </div>
            <div className="lp2-row">
              <SelectField id={`${prefix}-filter-status`} label="記録" value={draft.status} options={statuses.map(value => [value, sessionStatusLabels[value]] as [string, string])} onChange={value => set({ status: value as Status })} />
              <Field id={`${prefix}-filter-tz`} label="タイムゾーン" hint="日付の区切りをこの地域の暦で数えます。">
                <input id={`${prefix}-filter-tz`} type="text" autoComplete="off" spellCheck={false} value={draft.tz} onChange={event => set({ tz: event.target.value.trim() })} aria-describedby={`${prefix}-filter-tz-hint`} />
              </Field>
            </div>
            {error && <p role="alert" className="lp2-error">{error}</p>}
            <div className="lp2-actions">
              <button type="submit" className="lp2-button lp2-primary">この条件で表示</button>
            </div>
          </form>
        </details>
      </div>
      <RefreshProblem problem={problem} noun={`${name}の一覧`} onReload={reload} />
      <ListState outcome={current} noun={`${name}の記録`} onReload={reload}>
        {page => <SessionPages key={dataKey ?? url} family={family} first={page} url={url} tz={filter.tz} returnTo={returnTo} prefix={prefix} />}
      </ListState>
    </>
  );
}

function SessionPages({ family, first, url, tz, returnTo, prefix }: { family: Family; first: Page<AnyView>; url: string; tz: string; returnTo: string; prefix: string }) {
  const pages = usePages(first, url, item => { const record = recordOf(item); return [record.id, record.revision]; });
  if (!pages.items.length) return <p className="lp2-empty" data-testid={`${prefix}-empty`}>この期間・条件に合う{familyNames[family]}の記録はありません。</p>;
  return (
    <>
      <ul className="lp2-plan-items" data-testid={`${prefix}-list`}>
        {pages.items.map(item => <SessionRow key={recordOf(item).id} family={family} view={item} tz={tz} returnTo={returnTo} />)}
      </ul>
      <Pager shown={pages.items.length} total={pages.total} cursor={pages.cursor} busy={pages.busy} error={pages.error} more={() => void pages.more()} testId={`${prefix}-count`} />
    </>
  );
}

function SessionRow({ family, view, tz, returnTo }: { family: Family; view: AnyView; tz: string; returnTo: string }) {
  const record = recordOf(view), activity = view.activity.activity;
  const cancelled = record.status !== "active";
  const related = ("work" in view
    ? [view.project && `プロジェクト: ${relatedText(view.project)}`, view.task && `タスク: ${relatedText(view.task)}`]
    : [view.material && `教材: ${view.material.title}・${progressText(view.progress)}`, view.context && `文脈: ${relatedText(view.context)}`,
      view.task && `タスク: ${relatedText(view.task)}`, view.goal && `目標: ${relatedText(view.goal)}`]).filter((text): text is string => !!text);
  return (
    <li className="lp2-plan-item" data-cancelled={cancelled || undefined} data-testid={`${family}-row`}>
      <div className="lp2-plan-item-main">
        <Link href={sessionHref(family, record.id, tz, returnTo)} className="lp2-plan-item-title">{sessionDisplayTitle(activity.title, record.content)}</Link>
        <p className="lp2-meta">{describeTime(activity.time)}・{orderedDomainText(activity.domains)}</p>
        {activity.title !== null && <p className="lp2-wl-content">{record.content}</p>}
        {related.map(text => <p key={text} className="lp2-meta">{text}</p>)}
      </div>
      <div className="lp2-plan-badges">
        {cancelled && <StatusBadge status={record.status} />}
        {cancelled && activity.status === "active" && <StateBadge text="活動は有効（時間に含む）" />}
        {activity.status !== "active" && <StateBadge text="活動も取消済み" tone="off" />}
        <UnconfirmedBadge record={activity} />
      </div>
    </li>
  );
}
