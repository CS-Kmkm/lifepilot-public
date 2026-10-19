import type { TaskDetailDto } from "@/contracts/lp2-planning";
import type { ActivityView, RecordRef } from "../api";
import { describeTime } from "../drafts";
import type { Read } from "../wardrobe/flow";
import { mapLimit } from "../wardrobe/hooks";
import { activityUrl, productChoiceFromDto, productProblem, productRef, productUrl, taskUrl, type ActivityChoice, type HistoricalTask, type ProductChoice, type ProductDto } from "./model";

// Fresh reads right before a household Command is prepared. A chosen record whose revision changed
// since it was chosen is never adopted silently: the person is told what changed and reselects.
function changed(noun: string, before: string, after: string): never {
  throw new Error(`${noun}は選んだ後に変更されました。選んだ時: ${before}。現在: ${after}。入力と選択は残しています。選択を一度外してから選び直してください。`);
}
const productText = (product: ProductChoice) => `${product.name}（版${product.revision}・${product.status === "active" ? "使用中" : "使用終了・取消済み"}）`;

/** Every chosen Product read by id (independent of any candidate page), compared and checked as the backend decides. */
export async function freshProducts(read: Read, chosen: readonly ProductChoice[], retained: ReadonlySet<string>): Promise<RecordRef[]> {
  const latest = await mapLimit(chosen, 6, product => read<ProductDto>(productUrl(product.id), `品目「${product.name}」`));
  return latest.map((dto, index) => {
    const before = chosen[index], after = productChoiceFromDto(dto);
    if (after.revision !== before.revision || after.status !== before.status || after.kind !== before.kind) changed(`選んだ品目「${before.name}」`, productText(before), productText(after));
    const problem = productProblem(after, retained);
    if (problem) throw new Error(`品目「${after.name}」は選べません（${problem}）。選択から外してください。`);
    return productRef(after);
  });
}

/** An existing Activity to attach: it must still be the revision chosen, active and generic. */
export async function freshActivity(read: Read, choice: ActivityChoice): Promise<{ ref: RecordRef; view: ActivityView }> {
  const view = await read<ActivityView>(activityUrl(choice.id), "選んだ活動");
  const activity = view.activity;
  if (activity.revision !== choice.revision) changed("選んだ活動", `${choice.title}（版${choice.revision}）`, `${activity.title ?? "（題名なし）"}（版${activity.revision}・${describeTime(activity.time)}）`);
  if (activity.status !== "active") throw new Error("選んだ活動は取消済みのため、結び付けられません。選び直してください。");
  if (activity.activity_kind !== "generic") throw new Error("選んだ活動は汎用の活動ではないため、結び付けられません。選び直してください。");
  return { ref: { type: "activity", id: activity.id, revision: activity.revision }, view };
}

/**
 * An explicitly chosen historical occurrence, read through the canonical Task detail. Its refs (the
 * Task, its prerequisites and its Routine) and, when an Activity is attached, every retained Activity
 * link are exactly the decision set the backend checks for an occurrence target.
 */
export async function freshOccurrence(read: Read, chosen: HistoricalTask): Promise<TaskDetailDto> {
  const detail = await read<TaskDetailDto>(taskUrl(chosen.id), "選んだ予定回");
  const task = detail.task;
  if (task.revision !== chosen.revision) changed("選んだ予定回", `${chosen.title}（版${chosen.revision}）`, `${task.title}（版${task.revision}）`);
  if (task.status !== "active" || task.state !== "todo") throw new Error("選んだ予定回は、もう未完了ではありません（完了・見送り・取消済み）。実施の履歴を読み直してください。");
  if (!task.routine_id) throw new Error("選んだタスクは繰返しの回ではないため、予定回として記録できません。");
  return detail;
}
