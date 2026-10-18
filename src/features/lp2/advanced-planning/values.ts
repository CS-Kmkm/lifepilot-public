import { formatDate, isLocalDate } from "../model";

// Field values shared by the Goal and Procedure forms. Pure, so every rule is unit-testable.
// Unknown stays null: nothing here turns a missing date, quantity or unit into zero or today.
export type Errors = Record<string, string>;
export type Built<T> = { ok: true; value: T } | { ok: false; errors: Errors };

/**
 * A date that may be stated or deliberately left open (unknown, or not set). "" is not answered yet:
 * a date that becomes relevant by a state change (achieved, reached, done, completed) starts there,
 * so neither a date nor "unknown" is ever chosen for the person.
 */
export interface DateChoice { mode: "known" | "open" | ""; date: string }
export const dateChoice = (value: string | null): DateChoice => ({ mode: value === null ? "open" : "known", date: value ?? "" });
export const unanswered = (): DateChoice => ({ mode: "", date: "" });
/** The stated date, null when left open, or an error when "known" has no valid date or nothing was chosen. */
export function readDate(choice: DateChoice, field: string, label: string, openLabel: string, errors: Errors): string | null {
  if (choice.mode === "") { errors[field] = `${label}を「日付を指定」で入力するか、「${openLabel}」を選んでください。`; return null; }
  if (choice.mode === "open") return null;
  if (!isLocalDate(choice.date)) { errors[field] = `${label}を1980-01-01〜2199-12-31の日付で入力するか、「${openLabel}」を選んでください。`; return null; }
  return choice.date;
}
export const dateText = (value: string | null, open: string) => value === null ? open : formatDate(value);

const titleLimit = 500, noteLimit = 10_000;
export function readTitle(text: string, field: string, errors: Errors, label = "名前"): string {
  const trimmed = text.trim();
  if (!trimmed) errors[field] = `${label}を入力してください。`;
  else if ([...trimmed].length > titleLimit || trimmed.includes("\u0000")) errors[field] = `${label}は500文字以内で入力してください。`;
  return trimmed;
}
export function readNote(text: string, field: string, errors: Errors): string {
  if (text.length > noteLimit || text.includes("\u0000")) errors[field] = "メモは10000文字以内で入力してください。";
  return text;
}
/** Optional short text (unit, reference): trimmed, empty is null. */
export function readOptionalText(text: string, max: number, field: string, label: string, errors: Errors): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if ([...trimmed].length > max || trimmed.includes("\u0000")) errors[field] = `${label}は${max}文字以内で入力してください。`;
  return trimmed;
}

/**
 * An exact nonnegative quantity with at most 6 decimals, up to 1,000,000,000, written as plain digits.
 * Anything else is refused, never rounded. Empty text is not zero: it is "not entered" (null).
 */
export function parseQuantity(text: string): number | null | "invalid" {
  const normalized = text.normalize("NFKC").trim();
  if (!normalized) return null;
  if (normalized.includes(",") && !/^\d{1,3}(,\d{3})+(\.\d{1,6})?$/.test(normalized)) return "invalid";
  const plain = normalized.replace(/,/g, "");
  if (!/^\d{1,10}(\.\d{1,6})?$/.test(plain)) return "invalid";
  const value = Number(plain);
  return Number.isFinite(value) && value <= 1_000_000_000 ? value : "invalid";
}

/** Whole display position 0..1,000,000; steps with equal positions keep the order the Query gives them. */
export function parsePosition(text: string): number | null {
  const trimmed = text.normalize("NFKC").trim();
  if (!/^\d{1,7}$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value <= 1_000_000 ? value : null;
}

/** aria-describedby for an input: its hint and its error, when present. */
export const describedBy = (id: string, error?: string, hint?: boolean) => [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(" ") || undefined;
