// Text handling shared by the #102 full-text candidates (.ai/tasks/derived-search-eval-102.md, "Candidate settings"):
// NFKC + lowercase, whitespace word split, the one confirmed alias pair, and LIKE escaping.

/** The synthetic state's only confirmed alias pair (eval-set-v1 「前提と表記」), given identically to every candidate. */
export const aliasPairs: readonly (readonly [string, string])[] = [["珈琲", "コーヒー"]];

/** NFKC, then lowercase; applied to documents and input alike. */
export function normalizeText(text: string) {
  return text.normalize("NFKC").toLowerCase();
}

/** The normalized input split on whitespace into words (empty words dropped). */
export function inputWords(input: string) {
  return normalizeText(input).split(/\s+/u).filter(word => word.length > 0);
}

/** The word itself, then the other side of every alias pair the word equals (sides compared after normalization). */
export function wordAlternatives(word: string): string[] {
  const alternatives = [word];
  for (const [left, right] of aliasPairs) {
    const l = normalizeText(left), r = normalizeText(right);
    if (word === l && !alternatives.includes(r)) alternatives.push(r);
    if (word === r && !alternatives.includes(l)) alternatives.push(l);
  }
  return alternatives;
}

/** A LIKE pattern matching `text` as a substring, with `\`, `%` and `_` escaped for ESCAPE '\'. */
export function likeSubstring(text: string) {
  return `%${text.replace(/[\\%_]/g, c => `\\${c}`)}%`;
}
