import type { AiContextState, AiDestination, AiFailureReason, AiPermission, AiPurpose, AiStopReason } from "@/contracts/lp2-ai-context";
import type { RecordRef } from "../api";
import { addDays, dayCount, hrefWith, isLocalDate, type ViewState } from "../model";
import { localPartsIn } from "../zoned";

// #165: pure helpers of the AI consultation screens (settings and the food page). No fetch, no DOM.
// The limits mirror src/contracts/lp2-ai-context.ts, whose module also holds the server schemas and cannot load in the browser.
export const maximumPermissionDays = 31;
export const externalDailyLimit = 5;
export const contextLifetimeMinutes = 30;
export const maximumAttempts = 2;
export const minimumClaimMinutes = 2;
/** How often the food page reads the state of a consultation again while it waits (design, 本人の判断（2026-10-29）). */
export const consultPollMilliseconds = 5000;

export const purposeLabels: Record<AiPurpose, string> = { food_planning: "献立・買い物の相談", short_text_candidates: "短文の記録候補化", learning_plan: "次週の学習計画案", spending_review: "支出の振り返り", search_help: "関連記録の探索補助" };
export const aiPurposes = Object.keys(purposeLabels) as AiPurpose[];
/** Only food_planning has a Context builder; the others are shown as not yet available. */
export const availablePurposes: readonly AiPurpose[] = ["food_planning"];
export const destinationLabels: Record<AiDestination, string> = { synthetic: "合成の応答（LifePilotの外には何も送りません）", codex_pc: "本人のPCのCodex" };
/** What a food_planning Context never carries (ai-context-material.ts). */
export const withheldText = "メモ、購入金額、店名は送りません。";

export interface Period { from: string; to: string }
/** The grant form's default: from 7 days before today to 7 days after it. */
export const defaultGrantPeriod = (today: string): Period => ({ from: addDays(today, -7), to: addDays(today, 7) });
/** Why a grant period would be refused, in the server's terms; null when it can be sent. */
export function grantPeriodProblem(period: Period): string | null {
  if (!isLocalDate(period.from) || !isLocalDate(period.to)) return "開始日と終了日を入力してください。";
  if (period.from > period.to) return "期間の順序を確認してください。";
  if (dayCount(period.from, period.to) > maximumPermissionDays) return `許可の期間は${maximumPermissionDays}日以内で指定してください。`;
  return null;
}

/** Permissions a Context can be built from now: active, not past their 23:59, and of the one use with a builder. */
export const usablePermissions = (permissions: readonly AiPermission[]) => permissions.filter(p => p.status === "active" && !p.expired && availablePurposes.includes(p.purpose));

const clamp = (date: string, period: Period) => date < period.from ? period.from : date > period.to ? period.to : date;
/**
 * The consultation's default periods inside the permission: shopping for the next 7 days from today, and nutrition for
 * the 7 days before the shopping period. Nutrition is null when the permission has no day before the shopping period.
 */
export function defaultConsultPeriods(today: string, permission: Period): { shopping: Period; nutrition: Period | null } {
  const from = clamp(today, permission), to = clamp(addDays(from, 6), permission);
  const end = addDays(from, -1);
  const nutrition = end < permission.from ? null : { from: clamp(addDays(from, -7), permission), to: end };
  return { shopping: { from, to }, nutrition };
}
/** Why a consultation period cannot be used with the permission; null when it can. */
export function consultPeriodProblem(label: string, period: Period, permission: Period): string | null {
  if (!isLocalDate(period.from) || !isLocalDate(period.to)) return `${label}の開始日と終了日を入力してください。`;
  if (period.from > period.to) return `${label}の期間の順序を確認してください。`;
  if (period.from < permission.from || period.to > permission.to) return `${label}は許可した期間（${permission.from}〜${permission.to}）の中で選んでください。`;
  return null;
}

/** A timestamp as the local date and time of a timezone, e.g. 2026-10-27 23:59（Asia/Tokyo）. */
export function localStamp(timestamp: string, timezone: string): string {
  const { date, time } = localPartsIn(Date.parse(timestamp), timezone);
  return `${date} ${time}（${timezone}）`;
}

/** The page a ref of an answer line opens, if it has one: a food record on the food page, a Product on its inventory page. */
export function refHref(ref: RecordRef, state: ViewState): string | null {
  if (ref.type === "food_entry") return hrefWith("/domains/food", state, { entry: ref.id });
  if (ref.type === "product") return `/manage/inventory/${ref.id}`;
  return null;
}
const refNouns: Record<string, string> = { food_entry: "食事の記録", product: "品目", inventory_state: "在庫の状態" };
export const refNoun = (type: string) => refNouns[type] ?? "記録";

/** What the person can do after each refusal of a build, a material read or a send. */
export type Recovery = "rebuild" | "settings" | "periods" | "none";
export function problemOf(code: string, message: string): { text: string; recovery: Recovery } {
  switch (code) {
    case "ai_context_expired": return { text: `相談の期限（作成から${contextLifetimeMinutes}分）が切れたため、送っていません。使う記録を集め直してください。`, recovery: "rebuild" };
    case "revision_conflict": return { text: "相談に使う記録が、集めた後に更新されました。送っていません。最新の記録から集め直してください。", recovery: "rebuild" };
    case "source_stopped": return { text: `${message} 設定で許可し直すと、新しく相談できます。`, recovery: "settings" };
    case "ai_permission_expired": return { text: "この許可は期限（許可した日の23:59）を過ぎています。設定で許可し直してください。", recovery: "settings" };
    case "ai_daily_limit": return { text: `外部のAIへの相談は直近24時間で${externalDailyLimit}回までです。何も送っていません。時間をおいてから相談してください。`, recovery: "none" };
    case "ai_out_of_scope": return { text: "許可した期間の外は相談に使えません。期間を選び直してください。", recovery: "periods" };
    case "ai_conflict": return { text: `${message}`, recovery: "rebuild" };
    default: return { text: message, recovery: "none" };
  }
}

/** What the food page says about an external consultation in each state, and whether it waits for a later state. */
export interface ConsultStatus { label: string; text: string; waiting: boolean }
const failureTexts: Record<AiFailureReason, string> = {
  no_answer: `PCから回答が届きませんでした（${maximumAttempts}回とも）。`,
  invalid_answer: "PCから届いた回答の形が正しくありませんでした。",
  tool_use: "Codexがツールを使おうとしたため、回答を作るのを止めました。",
  codex_error: "PCのCodexで回答を作れませんでした。",
};
const stopTexts: Record<AiStopReason, string> = {
  source_stopped: "設定で外部のAIへの送信が止められたため、回答を使いません。設定で許可し直してから、新しく相談してください。",
  revision_conflict: "相談に使う記録が送った後に更新されたため、回答を使いません。最新の記録から新しく相談してください。",
};
/**
 * `claim_closed`: queued, but too close to its expiry for the worker to take it (the server's minimumClaimMinutes), so it
 * expires unsent; it is still read again until it shows expired, and starting the PC would not help.
 */
export function consultStatus(x: { state: AiContextState; attempts: number; failure_reason: AiFailureReason | null; stop_reason: AiStopReason | null; claim_closed?: boolean }): ConsultStatus {
  switch (x.state) {
    case "built": return { label: "未送信", text: "まだ送っていません。", waiting: false };
    case "queued": if (x.claim_closed) return { label: "期限切れ間近", text: x.attempts > 0
      ? `相談の期限まで${minimumClaimMinutes}分を切ったため、PCの常駐プログラムはもう受け取りません。このまま期限切れになります。1回目でPCに渡した後のため、外部に送った可能性があります。新しく相談してください。`
      : `相談の期限まで${minimumClaimMinutes}分を切ったため、PCの常駐プログラムはもう受け取りません。外部には送らずに期限切れになります。新しく相談してください。`, waiting: true };
    return x.attempts > 0
      ? { label: "待機中（送り直し）", text: `1回目の回答が届かなかったため、PCの常駐プログラムがもう一度受け取るのを待っています（最大${maximumAttempts}回）。`, waiting: true }
      : { label: "待機中", text: "PCの常駐プログラムが受け取るのを待っています。", waiting: true };
    case "claimed": return { label: `処理中（${x.attempts}回目）`, text: "PCの常駐プログラムが受け取り、Codexで回答を作っています。", waiting: true };
    case "answered": return { label: "回答あり", text: "回答が届きました。", waiting: false };
    case "sent": return { label: "回答済み", text: "合成の応答で回答しました。", waiting: false };
    case "failed": return { label: "失敗", text: `${x.failure_reason ? failureTexts[x.failure_reason] : "回答が得られませんでした。"}新しく相談してください。`, waiting: false };
    case "stopped": return { label: "停止", text: x.stop_reason ? stopTexts[x.stop_reason] : "相談を止めました。新しく相談してください。", waiting: false };
    case "expired": return { label: "期限切れ", text: x.attempts > 0
      ? "回答を受け取る前に相談の期限が来ました。PCに渡した後のため、外部に送った可能性があります。新しく相談してください。"
      : "PCの常駐プログラムが受け取る前に相談の期限が来ました。外部には送っていません。新しく相談してください。", waiting: false };
    case "revoked": return { label: "取消", text: "許可を取り消したため、この相談は止まっています。", waiting: false };
  }
}
