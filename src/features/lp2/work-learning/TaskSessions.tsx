"use client";

import { useState } from "react";
import { StatusBadge } from "../detail";
import { useLoad } from "../hooks";
import { statuses, type Status } from "../model";
import { ListState, StateBadge } from "../planning/parts";
import { GuardedLink as Link } from "../Shell";
import { Pager, SelectField, usePages } from "./parts";
import { sessionDisplayTitle, sessionHref, sessionStatusLabels, taskSessionsUrl, type Page, type RelatedSession } from "./sessions";
import "../planning/planning.css";
import "./work-learning.css";

/**
 * The work and learning sessions that name one Task, read only. These are the sessions' own FKs, not
 * the Task's editable Activity links: they are changed from each session's correction, never here, and
 * linking a session never completes the Task. Mount it on the Task detail beside its links.
 */
export function TaskSessions({ taskId, tz, returnTo }: { taskId: string; tz: string; returnTo: string }) {
  const [status, setStatus] = useState<Status>("all");
  const url = taskSessionsUrl(taskId, status);
  const { current, reload, dataKey } = useLoad<Page<RelatedSession>>(url);
  return (
    <section className="lp2-panel lp2-stack" aria-labelledby="task-sessions-title">
      <div className="lp2-panel-head">
        <h2 id="task-sessions-title">このタスクを選んだ仕事・学習</h2>
        <button type="button" className="lp2-button lp2-quiet" onClick={reload}>仕事・学習の一覧を更新</button>
      </div>
      <p className="lp2-hint">仕事・学習の記録の側でこのタスクを選んだものです。結び付きは各記録の訂正で変えます。記録してもタスクは完了になりません。</p>
      <SelectField id="task-sessions-status" label="表示する記録" value={status} options={statuses.map(value => [value, sessionStatusLabels[value]] as [string, string])} onChange={value => setStatus(value as Status)} />
      <ListState outcome={current} noun="仕事・学習の記録" onReload={reload}>
        {first => <TaskSessionPages key={dataKey ?? url} first={first} url={url} tz={tz} returnTo={returnTo} />}
      </ListState>
    </section>
  );
}

function TaskSessionPages({ first, url, tz, returnTo }: { first: Page<RelatedSession>; url: string; tz: string; returnTo: string }) {
  const pages = usePages(first, url, item => [item.session.id, item.session.revision]);
  if (!pages.items.length) return <p className="lp2-empty" data-testid="task-sessions-empty">この条件に合う仕事・学習の記録はありません。</p>;
  return (
    <>
      <ul className="lp2-plan-items" data-testid="task-sessions">
        {pages.items.map(({ session, activity }) => {
          const family = session.type === "work_session" ? "work" : "learning";
          return (
            <li key={session.id} className="lp2-plan-item" data-cancelled={session.status !== "active" || undefined}>
              <div className="lp2-plan-item-main">
                <span className="lp2-meta">{family === "work" ? "仕事" : "学習"}</span>
                <Link href={sessionHref(family, session.id, tz, returnTo)} className="lp2-plan-item-title">{sessionDisplayTitle(activity.title, session.content)}</Link>
                {activity.title !== null && <span className="lp2-meta lp2-wl-clamp">{session.content}</span>}
              </div>
              <span className="lp2-plan-badges">
                {session.status !== "active" && <StatusBadge status={session.status} />}
                {activity.status !== "active" && <StateBadge text="活動は取消済み" tone="off" />}
              </span>
            </li>
          );
        })}
      </ul>
      <Pager shown={pages.items.length} total={pages.total} cursor={pages.cursor} busy={pages.busy} error={pages.error} more={() => void pages.more()} testId="task-sessions-count" />
    </>
  );
}
