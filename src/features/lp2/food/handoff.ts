import type { RecordRef } from "../api";
import type { FoodContent } from "./model";

/**
 * #231 B07: 「＋」's 食事をすばやく記録 and the food screen share drafts and saves without a reload.
 * - 「変えて記録」「詳しく入力」 from 「＋」 open the food screen's full form with the source's content and basis: a shown food
 *   screen takes the draft at once (offerFoodDraft); otherwise the draft waits under a token in the food screen's URL.
 * - A quick record saved from 「＋」 tells a shown food screen to read its lists again (announceFoodChanged), so the plan it
 *   carried out leaves the quick list.
 * Drafts stay in this tab's memory only: a reload or another tab starts with the empty food screen.
 */
export interface FoodDraft { content: FoodContent; basis: RecordRef[] }
/** The query parameter naming a waiting draft. Not part of the view's identity. */
export const foodDraftParam = "quick-draft";
const waiting = new Map<string, FoodDraft>();
const openEvent = "lp2-food-open-draft", changedEvent = "lp2-food-changed";
type OfferDetail = { draft: FoodDraft; taken: boolean | null };

/** Keeps a draft for the food screen the person moves to next and returns its token. Only the latest draft is kept. */
export function stashFoodDraft(draft: FoodDraft): string {
  waiting.clear();
  const token = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  waiting.set(token, draft);
  return token;
}
/** The waiting draft a token names (it stays until dropFoodDraft, so a Strict Mode re-render reads it again). */
export const peekFoodDraft = (token: string | null): FoodDraft | null => token ? waiting.get(token) ?? null : null;
export const dropFoodDraft = (token: string | null) => { if (token) waiting.delete(token); };
/** href with the waiting draft's token added. */
export function withFoodDraft(href: string, token: string): string {
  const url = new URL(href, "http://local");
  url.searchParams.set(foodDraftParam, token);
  return `${url.pathname}${url.search}`;
}

/**
 * Hands a draft to a shown food screen. null: no food screen is shown. true: it opened the full form. false: the person
 * kept the form already open there (the screen asked before replacing it).
 */
export function offerFoodDraft(draft: FoodDraft): boolean | null {
  if (typeof window === "undefined") return null;
  const detail: OfferDetail = { draft, taken: null };
  window.dispatchEvent(new CustomEvent<OfferDetail>(openEvent, { detail }));
  return detail.taken;
}
/** The food screen's side of offerFoodDraft: take returns whether the draft was opened. */
export function listenFoodDrafts(take: (draft: FoodDraft) => boolean): () => void {
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<OfferDetail>).detail;
    if (detail.taken === null) detail.taken = take(detail.draft);
  };
  window.addEventListener(openEvent, listener);
  return () => window.removeEventListener(openEvent, listener);
}

/** A food record was saved outside the food screen's own forms (from 「＋」). */
export function announceFoodChanged() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(changedEvent));
}
export function listenFoodChanged(changed: () => void): () => void {
  window.addEventListener(changedEvent, changed);
  return () => window.removeEventListener(changedEvent, changed);
}
