"use client";
import { useState } from "react";
import type { HouseholdConsumption, HouseholdConsumptionCancelPreview, HouseholdConsumptionPage } from "@/contracts/lp2-household-consumption";
import { postJson } from "../api";
import { CommandStatus } from "../fields";
import { HeadingHelp } from "../HeadingHelp";
import { useCommand } from "../hooks";
import { GuardedLink as Link } from "../Shell";
import { ReadFailure, useFreshRead, usePaged } from "../wardrobe/hooks";
import { PagedFooter, PagedState } from "../wardrobe/parts";
import { taskHref, activityHref } from "./model";

const shape = (page: HouseholdConsumptionPage) => ({ items: page.items, total: page.total_count, cursor: page.has_more ? page.next_cursor : null });
const keyOf = (item: HouseholdConsumption) => item.id;
export function HouseholdConsumptions({ choreId, here, tz }: { choreId: string; here: string; tz: string }) {
  const list = usePaged<HouseholdConsumptionPage, HouseholdConsumption>(`/api/lp2/household-consumptions?chore_id=${choreId}&status=all&limit=30`, shape, keyOf);
  return <section className="lp2-card lp2-stack" aria-label="家事の実消費"><HeadingHelp id="household-consumptions-title" title="実際に使った消耗品" name="実際に使った消耗品" testId="household-consumptions-help"><p>実施時に数量の記録を選んだものだけを表示しています。タスクの再開や取消と、実際に使った物の取消は別です。</p></HeadingHelp><PagedState list={list} noun="実消費の履歴" />
    {!list.loading && !list.failure && !list.items.length && <p>数量を記録した消費はまだありません。</p>}
    <ul className="lp2-list">{list.items.map(item => <Consumption key={`${item.id}-${item.ref.revision}`} item={item} here={here} tz={tz} done={list.reload} />)}</ul><PagedFooter list={list} noun="実消費の履歴" unit="件" /></section>;
}
function Consumption({ item, here, tz, done }: { item: HouseholdConsumption; here: string; tz: string; done(): void }) {
  const command = useCommand(), fresh = useFreshRead();
  const [preview, setPreview] = useState<HouseholdConsumptionCancelPreview | null>(null), [problem, setProblem] = useState("");
  const prepare = async () => {
    const result = await fresh.run(async () => {
      const response = await postJson<HouseholdConsumptionCancelPreview>("/api/lp2/household-consumptions", { action: "cancel", consumption_id: item.id });
      if (response.kind !== "ok") throw new ReadFailure(response, "消費取消の影響");
      return response.data;
    });
    if (!result) return;
    if (result.ok) { setPreview(result.value); setProblem(""); } else setProblem(result.message);
  };
  return <li className="lp2-stack"><strong>{item.product_name} · {item.quantity === null ? "数量不明" : `${item.quantity}${item.unit}`}</strong><p>{item.occurred_on} · {item.status === "active" ? "消費を記録済み" : "消費を取消済み"}</p><div className="lp2-actions"><Link href={`/manage/inventory/${item.product_id}?return=${encodeURIComponent(here)}`}>在庫と根拠を見る</Link><Link href={taskHref(item.task_id, tz, here)}>元の実施：{item.sources.task.title}</Link>{item.activity_id && <Link href={activityHref(item.activity_id, tz, here)}>同じ活動・時間</Link>}</div>
    {item.sources.task.status !== "active" || item.sources.task.state !== "completed" ? <p className="lp2-hint">元のタスクは{item.sources.task.status !== "active" ? "取消済み" : "未完了に戻っています"}。この消費の事実は独立して残っています。</p> : null}
    {item.status === "active" && !preview && <button type="button" className="lp2-button lp2-quiet" disabled={command.locked || fresh.busy} onClick={() => void prepare()}>この消費の取消を確認</button>}
    {problem && <p role="alert">{problem}</p>}
    {preview && <div className="lp2-notice lp2-stack"><p>この消費を取り消します。タスクや活動の状態は変わりません。</p><p>現在量：{preview.before.current.quantity ?? "不明"} → {preview.after.current.quantity ?? "不明"}。残量確認に含まれる古い消費の取消では、現在量が変わらない場合があります。</p><button type="button" className="lp2-button" disabled={command.locked} onClick={() => void command.send("household.consumption.cancel", operation_key => ({ operation_key, consumption_id: item.id, expected_revisions: preview.refs, impact_acknowledgement: preview.acknowledgement }), done)}>確認した消費を取り消す</button></div>}
    <CommandStatus phase={command.phase} onRetry={() => void command.retry()} onResolve={() => void command.resolveUnknown()} success="消費を取り消しました。元の履歴は残っています。" />
  </li>;
}
