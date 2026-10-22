"use client";

import { useMemo, useState, type FormEvent } from "react";
import type { CommandResult } from "../api";
import { RefreshProblem } from "../detail";
import { Field, Notices } from "../fields";
import { useCommand, useLoad, useView } from "../hooks";
import { domainLabels, domains, statuses, type Domain, type Status } from "../model";
import { ListState } from "../planning/parts";
import { GuardedLink as Link } from "../Shell";
import { ContextForm } from "./forms";
import { focusLater, Pager, SelectField, SessionStatus, usePages } from "./parts";
import {
  contextCreatePayload, contextHref, contextKindLabel, contextKindLabels, contextKinds, contextListUrl, contextsHref, contextStatusLabels, defaultContextFilter, emptyContextDraft, orderedDomainText, workspaceHref,
  type Context, type ContextContent, type ContextFilter, type ContextKind, type Page, type SessionResult,
} from "./sessions";
import "../planning/planning.css";
import "./work-learning.css";

const isKind = (value: string | null): value is ContextKind => contextKinds.some(kind => kind === value);

/**
 * /manage/contexts: Projects, topics, exams and other Contexts. Create one, and find any (also
 * retired) by kind, Domain and name, page by page. ?kind=project opens with that kind chosen.
 */
export function ContextsWorkspace() {
  const { state, notices, params } = useView();
  const rawKind = params.get("kind");
  const presetKind = isKind(rawKind) ? rawKind : null;
  const [filter, setFilter] = useState<ContextFilter>(() => ({ ...defaultContextFilter, kind: presetKind ?? "" }));
  const url = contextListUrl(filter);
  const load = useLoad<Page<Context>>(url);
  const self = contextsHref(state.tz);
  return (
    <div className="lp2-stack lp2-stack-loose">
      <header className="lp2-page-head lp2-page-head-compact">
        <div className="lp2-page-title">
          <p className="lp2-eyebrow">管理</p>
          <h1 className="lp2-display">文脈・プロジェクト</h1>
          <p className="lp2-lede">仕事のプロジェクト、学習のテーマや試験など、記録をまとめる単位です。仕事や学習の記録は、それぞれの記録でプロジェクト・文脈を選べます。</p>
        </div>
        <div className="lp2-head-actions">
          <Link href={workspaceHref("work", state.tz)} className="lp2-button lp2-quiet">仕事の記録へ</Link>
          <Link href={workspaceHref("learning", state.tz)} className="lp2-button lp2-quiet">学習の記録へ</Link>
        </div>
      </header>
      <Notices notices={notices} />
      {rawKind !== null && !presetKind && <p role="status" className="lp2-notice">種類の指定を確認できないため、選んでいません。</p>}
      <div className="lp2-plan-layout">
        <section className="lp2-card lp2-stack lp2-plan-create" aria-labelledby="context-create-title">
          <h2 id="context-create-title">文脈を追加</h2>
          <ContextCreate kind={presetKind ?? "project"} tz={state.tz} returnTo={self} onCreated={load.reload} />
        </section>
        <section className="lp2-card lp2-stack lp2-plan-list" aria-labelledby="context-list-title">
          <ContextList filter={filter} onFilter={setFilter} url={url} load={load} tz={state.tz} returnTo={self} />
        </section>
      </div>
    </div>
  );
}

/** A saved Context is final: the form stays locked with a link to it until the person starts the next one. */
function ContextCreate({ kind, tz, returnTo, onCreated }: { kind: ContextKind; tz: string; returnTo: string; onCreated(): void }) {
  const command = useCommand();
  const [round, setRound] = useState(0);
  const [created, setCreated] = useState<{ id: string; name: string } | null>(null);
  const initial = useMemo(() => emptyContextDraft(kind), [kind]);
  const done = command.phase.kind === "done";
  const submit = (content: ContextContent) => {
    void command.send("context.create", key => contextCreatePayload(key, content), (result: CommandResult) => {
      const id = (result as SessionResult).context_id;
      if (id) setCreated({ id, name: content.name });
      onCreated();
    });
  };
  const next = () => { command.reset(); setCreated(null); setRound(value => value + 1); focusLater("new-context-name"); };
  return (
    <ContextForm key={round} id="new-context" initial={initial} submitLabel="文脈を追加" locked={command.locked || done} saved={done} onSubmit={submit}>
      <SessionStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} success={created && (
        <>
          <p>「{created.name}」を追加しました。</p>
          <div className="lp2-actions">
            <Link href={contextHref(created.id, tz, returnTo)} className="lp2-button">追加した文脈を開く</Link>
            <button type="button" className="lp2-button lp2-primary" onClick={next}>続けて追加する</button>
          </div>
        </>
      )} />
    </ContextForm>
  );
}

type Load<T> = ReturnType<typeof useLoad<T>>;
function ContextList({ filter, onFilter, url, load, tz, returnTo }: { filter: ContextFilter; onFilter(next: ContextFilter): void; url: string; load: Load<Page<Context>>; tz: string; returnTo: string }) {
  const [draft, setDraft] = useState(filter);
  const { current, problem, reload, dataKey } = load;
  const set = (patch: Partial<ContextFilter>) => setDraft({ ...draft, ...patch });
  const apply = (event: FormEvent) => { event.preventDefault(); if (contextListUrl(draft) === url) reload(); else onFilter(draft); };
  const conditions = [contextStatusLabels[filter.status], filter.kind && contextKindLabels[filter.kind], filter.domain && `領域: ${domainLabels[filter.domain]}`, filter.q.trim() && `「${filter.q.trim()}」を含む`].filter(Boolean).join("・");
  return (
    <>
      <div className="lp2-panel-head">
        <h2 id="context-list-title">文脈</h2>
        <button type="button" className="lp2-button lp2-quiet" onClick={reload}>最新の内容を読み込む</button>
      </div>
      <div className="lp2-filters">
        <p className="lp2-meta" data-testid="context-conditions">表示中の条件: {conditions}</p>
        <details>
          <summary>条件を変える</summary>
          <form className="lp2-stack" onSubmit={apply} noValidate>
            <div className="lp2-row">
              <Field id="context-filter-q" label="名前（任意）"><input id="context-filter-q" type="search" maxLength={100} value={draft.q} onChange={event => set({ q: event.target.value })} /></Field>
              <SelectField id="context-filter-kind" label="種類" value={draft.kind} options={[["", "すべて"], ...contextKinds.map(kind => [kind, contextKindLabels[kind]] as [string, string])]} onChange={value => set({ kind: value as "" | ContextKind })} />
            </div>
            <div className="lp2-row">
              <SelectField id="context-filter-domain" label="領域" value={draft.domain} options={[["", "すべて"], ...domains.map(domain => [domain, domainLabels[domain]] as [string, string])]} onChange={value => set({ domain: value as "" | Domain })} />
              <SelectField id="context-filter-status" label="状態" value={draft.status} options={statuses.map(value => [value, contextStatusLabels[value]] as [string, string])} onChange={value => set({ status: value as Status })} />
            </div>
            <div className="lp2-actions"><button type="submit" className="lp2-button lp2-primary">この条件で表示</button></div>
          </form>
        </details>
      </div>
      <RefreshProblem problem={problem} noun="文脈の一覧" onReload={reload} />
      <ListState outcome={current} noun="文脈" onReload={reload}>
        {page => <ContextPages key={dataKey ?? url} first={page} url={url} tz={tz} returnTo={returnTo} />}
      </ListState>
    </>
  );
}

function ContextPages({ first, url, tz, returnTo }: { first: Page<Context>; url: string; tz: string; returnTo: string }) {
  const pages = usePages(first, url, item => [item.id, item.revision]);
  if (!pages.items.length) return <p className="lp2-empty" data-testid="context-empty">この条件に合う文脈はありません。</p>;
  return (
    <>
      <ul className="lp2-plan-items" data-testid="context-list">
        {pages.items.map(item => (
          <li key={item.id} className="lp2-plan-item" data-cancelled={item.status !== "active" || undefined} data-testid="context-row">
            <div className="lp2-plan-item-main">
              <Link href={contextHref(item.id, tz, returnTo)} className="lp2-plan-item-title">{item.name}</Link>
              <p className="lp2-meta">{contextKindLabel(item.context_kind)}・{orderedDomainText(item.domains)}</p>
              {item.note.trim() && <p className="lp2-wl-content">{item.note}</p>}
            </div>
            {item.status !== "active" && <span className="lp2-plan-badges"><span className="lp2-badge lp2-badge-off">使用終了</span></span>}
          </li>
        ))}
      </ul>
      <Pager shown={pages.items.length} total={pages.total} cursor={pages.cursor} busy={pages.busy} error={pages.error} more={() => void pages.more()} testId="context-count" />
    </>
  );
}
