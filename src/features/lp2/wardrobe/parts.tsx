"use client";

import type { ReactNode } from "react";
import type { TaskDetailDto } from "@/contracts/lp2-planning";
import type { ActivityView } from "../api";
import { describeTime } from "../drafts";
import { useLoad } from "../hooks";
import { GuardedLink as Link } from "../Shell";
import { useFocusOn, type Paged } from "./hooks";
import { activityHref, activityUrl, itemKindLabels, possessionLabels, taskHref, taskUrl, type ActivityChoice, type ItemAvailabilityDto, type PickedItem, type Possession, type TaskChoice } from "./model";
import "../resources/resources.css";
import "./wardrobe.css";

export function PossessionBadge({ possession }: { possession: Possession }) {
  const warn = possession === "lent" || possession === "disposed";
  return <span className={warn ? "lp2-badge lp2-badge-warn" : "lp2-badge"}>{possessionLabels[possession]}</span>;
}
/** Kind, possession and record status of an item, each as its own fact. */
export function ItemFacts({ item }: { item: ItemAvailabilityDto | PickedItem }) {
  return (
    <span className="lp2-wardrobe-facts">
      <span className="lp2-badge">{itemKindLabels[item.item_kind]}</span>
      <PossessionBadge possession={item.possession} />
      {item.status !== "active" && <span className="lp2-badge lp2-badge-off">記録を取消済み</span>}
    </span>
  );
}

/** A status line that takes focus once it is on screen with new text (a save, a refusal of a preparation). */
export function FocusedStatus({ text, tone = "success", testId, children }: { text: string; tone?: "success" | "warn" | "plain"; testId?: string; children?: ReactNode }) {
  const ref = useFocusOn<HTMLDivElement>(text);
  if (!text) return null;
  return (
    <div ref={ref} tabIndex={-1} role={tone === "warn" ? "alert" : "status"} data-testid={testId}
      className={tone === "success" ? "lp2-notice lp2-success" : tone === "warn" ? "lp2-notice lp2-warn" : "lp2-notice"}>
      <p>{text}</p>
      {children}
    </div>
  );
}

/** Count, loaded share and continuation of a paged list, with its failures; the list itself is the caller's. */
export function PagedFooter<T>({ list, noun, unit, testId }: { list: Paged<T>; noun: string; unit: string; testId?: string }) {
  return (
    <div className="lp2-stack lp2-stack-tight">
      {list.total !== null && <p className="lp2-hint" data-testid={testId}>{list.hasMore ? `全${list.total}${unit}のうち${list.items.length}${unit}を読み込みました。` : `全${list.total}${unit}をすべて読み込みました。`}</p>}
      {list.total === null && list.items.length > 0 && <p className="lp2-hint" data-testid={testId}>{list.hasMore ? `${list.items.length}${unit}を読み込みました。続きがあります。` : `${list.items.length}${unit}をすべて読み込みました。`}</p>}
      {list.error && (
        <div role="alert" className="lp2-notice lp2-warn">
          <p>{list.error}</p>
          <div className="lp2-actions"><button type="button" className="lp2-button" onClick={() => void list.more()} disabled={list.busy}>続きを再試行</button><button type="button" className="lp2-button lp2-quiet" onClick={list.reload}>最初から読み込み直す</button></div>
        </div>
      )}
      {list.hasMore && <div><button type="button" className="lp2-button" onClick={() => void list.more()} disabled={list.busy}>{list.busy ? "読み込んでいます…" : `${noun}の続きを読み込む`}</button></div>}
    </div>
  );
}
/** Loading, failure and kept-data problems of a paged list's first page. */
export function PagedState<T>({ list, noun }: { list: Paged<T>; noun: string }) {
  if (list.loading) return <p role="status" className="lp2-muted">{noun}を読み込んでいます…</p>;
  const failure = list.problem ?? list.failure;
  if (!failure) return null;
  if (failure.kind === "unauthenticated") return <p role="status" className="lp2-notice">ログインすると{noun}を読み込みます。入力と選択はそのまま残ります。</p>;
  return (
    <div role="alert" className="lp2-notice lp2-warn">
      <p>{failure.kind === "rejected" ? failure.message : `${noun}を読み込めませんでした。`}{list.problem ? " 表示は前回読み込んだ内容です。" : ""}</p>
      <div><button type="button" className="lp2-button" onClick={list.reload}>もう一度読み込む</button></div>
    </div>
  );
}

/** An Activity named from its own read and linked to its detail; never an id-only card. */
export function ActivityName({ id, tz, returnTo, known }: { id: string; tz: string; returnTo?: string; known?: ActivityChoice | null }) {
  const { current } = useLoad<ActivityView>(activityUrl(id));
  const view = current?.kind === "ok" ? current.data.activity : null;
  const title = view ? view.title ?? (view.activity_kind === "bed_interval" ? "就床区間" : "（内容なし）") : known?.title ?? null;
  return (
    <span>
      <Link href={activityHref(id, tz, returnTo)}>{title ?? "活動の記録"}</Link>
      {view && <span className="lp2-muted"> {describeTime(view.time)}</span>}
      {view && view.status !== "active" && <span className="lp2-badge lp2-badge-off">取消済み</span>}
      {current === null && <span className="lp2-muted">（内容を読み込んでいます…）</span>}
      {current && current.kind !== "ok" && !known && <span className="lp2-muted">（内容を読み込めませんでした）</span>}
    </span>
  );
}
const taskStates: Record<string, string> = { todo: "未完了", completed: "完了", skipped: "見送り" };
export const taskStateLabel = (state: string) => taskStates[state] ?? "状態不明";
/** A Task named from its own read and linked to the shared Task detail route. */
export function TaskName({ id, tz, returnTo, known }: { id: string; tz: string; returnTo?: string; known?: TaskChoice | null }) {
  const { current } = useLoad<TaskDetailDto>(taskUrl(id));
  const task = current?.kind === "ok" ? current.data.task : null;
  const href = taskHref(id, tz, returnTo);
  const title = task?.title ?? known?.title ?? "タスク";
  return (
    <span>
      {href ? <Link href={href}>{title}</Link> : <strong>{title}</strong>}
      {task && <span className="lp2-muted"> {taskStateLabel(task.state)}{task.intended_on ? `・予定日 ${task.intended_on}` : ""}</span>}
      {task && task.status !== "active" && <span className="lp2-badge lp2-badge-off">取消済み</span>}
      {current === null && <span className="lp2-muted">（内容を読み込んでいます…）</span>}
      {current && current.kind !== "ok" && !known && <span className="lp2-muted">（内容を読み込めませんでした）</span>}
    </span>
  );
}
