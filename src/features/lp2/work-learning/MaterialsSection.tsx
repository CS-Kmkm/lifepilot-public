"use client";

import { useMemo, useState, type FormEvent } from "react";
import { RefreshProblem } from "../detail";
import { Field } from "../fields";
import { useCommand, useLoad } from "../hooks";
import { statuses, type Status } from "../model";
import { ListState } from "../planning/parts";
import { GuardedLink as Link } from "../Shell";
import { MaterialForm } from "./forms";
import { focusLater, Pager, SelectField, SessionStatus, usePages } from "./parts";
import {
  defaultMaterialFilter, defaultPeriod, emptyMaterialDraft, materialCreatePayload, materialHref, materialListUrl, materialStatusLabels, totalText, unitKindLabels, unitKinds,
  type MaterialContent, type MaterialFilter, type MaterialView, type Page, type SessionResult, type UnitKind,
} from "./sessions";

/** Reusable learning materials: add one, and find any (also retired) by title and unit, page by page. */
export function MaterialsSection({ tz, today, returnTo }: { tz: string; today: string; returnTo: string }) {
  const [filter, setFilter] = useState<MaterialFilter>(defaultMaterialFilter);
  const url = materialListUrl(filter);
  const load = useLoad<Page<MaterialView>>(url);
  return (
    <div className="lp2-plan-layout" id="materials">
      <section className="lp2-card lp2-stack lp2-plan-create" aria-labelledby="material-create-title">
        <h2 id="material-create-title">教材を追加</h2>
        <p className="lp2-hint">教材は何度でも学習に結べます。単位や総量が分からなくても追加できます。</p>
        <MaterialCreate tz={tz} today={today} returnTo={returnTo} onCreated={load.reload} />
      </section>
      <section className="lp2-card lp2-stack lp2-plan-list" aria-labelledby="material-list-title">
        <MaterialList filter={filter} onFilter={setFilter} url={url} load={load} tz={tz} returnTo={returnTo} />
      </section>
    </div>
  );
}

function MaterialCreate({ tz, today, returnTo, onCreated }: { tz: string; today: string; returnTo: string; onCreated(): void }) {
  const command = useCommand();
  const [round, setRound] = useState(0);
  const [created, setCreated] = useState<{ id: string; title: string } | null>(null);
  const initial = useMemo(() => emptyMaterialDraft(), []);
  const done = command.phase.kind === "done";
  const submit = (content: MaterialContent) => {
    void command.send("learning.material.create", key => materialCreatePayload(key, content), result => {
      const id = (result as SessionResult).material_id;
      if (id) setCreated({ id, title: content.title });
      onCreated();
    });
  };
  const next = () => { command.reset(); setCreated(null); setRound(value => value + 1); focusLater("new-material-title"); };
  return (
    <MaterialForm key={round} id="new-material" initial={initial} submitLabel="教材を追加" locked={command.locked || done} saved={done} tz={tz} period={defaultPeriod(today)} onSubmit={submit}>
      <SessionStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} success={created && (
        <>
          <p>教材「{created.title}」を追加しました。</p>
          <div className="lp2-actions">
            <Link href={materialHref(created.id, tz, returnTo)} className="lp2-button">追加した教材を開く</Link>
            <button type="button" className="lp2-button lp2-primary" onClick={next}>続けて追加する</button>
          </div>
        </>
      )} />
    </MaterialForm>
  );
}

type Load<T> = ReturnType<typeof useLoad<T>>;
function MaterialList({ filter, onFilter, url, load, tz, returnTo }: { filter: MaterialFilter; onFilter(next: MaterialFilter): void; url: string; load: Load<Page<MaterialView>>; tz: string; returnTo: string }) {
  const [draft, setDraft] = useState(filter);
  const { current, problem, reload, dataKey } = load;
  const set = (patch: Partial<MaterialFilter>) => setDraft({ ...draft, ...patch });
  const apply = (event: FormEvent) => { event.preventDefault(); if (materialListUrl(draft) === url) reload(); else onFilter(draft); };
  return (
    <>
      <div className="lp2-panel-head">
        <h2 id="material-list-title">教材</h2>
        <button type="button" className="lp2-button lp2-quiet" onClick={reload}>最新の内容を読み込む</button>
      </div>
      <div className="lp2-filters">
        <p className="lp2-meta" data-testid="material-conditions">表示中の条件: {materialStatusLabels[filter.status]}{filter.unitKind ? `・${unitKindLabels[filter.unitKind]}` : ""}{filter.q.trim() ? `・「${filter.q.trim()}」を含む` : ""}</p>
        <details>
        <summary>条件を変える</summary>
        <form className="lp2-stack" onSubmit={apply} noValidate>
          <div className="lp2-row">
            <Field id="material-filter-q" label="教材名（任意）"><input id="material-filter-q" type="search" maxLength={500} value={draft.q} onChange={event => set({ q: event.target.value })} /></Field>
            <SelectField id="material-filter-unit" label="単位" value={draft.unitKind} options={[["", "すべて"], ...unitKinds.map(kind => [kind, unitKindLabels[kind]] as [string, string])]} onChange={value => set({ unitKind: value as "" | UnitKind })} />
            <SelectField id="material-filter-status" label="状態" value={draft.status} options={statuses.map(value => [value, materialStatusLabels[value]] as [string, string])} onChange={value => set({ status: value as Status })} />
          </div>
          <div className="lp2-actions"><button type="submit" className="lp2-button lp2-primary">この条件で表示</button></div>
        </form>
        </details>
      </div>
      <RefreshProblem problem={problem} noun="教材の一覧" onReload={reload} />
      <ListState outcome={current} noun="教材" onReload={reload}>
        {page => <MaterialPages key={dataKey ?? url} first={page} url={url} tz={tz} returnTo={returnTo} />}
      </ListState>
    </>
  );
}
function MaterialPages({ first, url, tz, returnTo }: { first: Page<MaterialView>; url: string; tz: string; returnTo: string }) {
  const pages = usePages(first, url, item => [item.material.id, item.material.revision]);
  if (!pages.items.length) return <p className="lp2-empty" data-testid="material-empty">この条件に合う教材はありません。</p>;
  return (
    <>
      <ul className="lp2-plan-items" data-testid="material-list">
        {pages.items.map(({ material, purchases }) => (
          <li key={material.id} className="lp2-plan-item" data-cancelled={material.status !== "active" || undefined} data-testid="material-row">
            <div className="lp2-plan-item-main">
              <Link href={materialHref(material.id, tz, returnTo)} className="lp2-plan-item-title">{material.title}</Link>
              <p className="lp2-meta">{totalText(material.unit_kind, material.unit_label, material.total_quantity)}{purchases.length > 0 && `・購入明細${purchases.length}件`}</p>
            </div>
            {material.status !== "active" && <span className="lp2-plan-badges"><span className="lp2-badge lp2-badge-off">使用終了</span></span>}
          </li>
        ))}
      </ul>
      <Pager shown={pages.items.length} total={pages.total} cursor={pages.cursor} busy={pages.busy} error={pages.error} more={() => void pages.more()} testId="material-count" />
    </>
  );
}
