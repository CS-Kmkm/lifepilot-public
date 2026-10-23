import { fail } from "./kernel";

/**
 * The expense and the per-line allocations of a purchase (DATA-04). Without a paid total the expense is the line
 * sum and every line is allocated in full. A paid total above the lines (tax, fees) leaves the difference
 * unallocated; below them (a discount) the lines share it in proportion, each rounded down, and the yen that cannot
 * be split stay unallocated. Allocations never exceed the expense, and the lines' own amounts are never changed.
 */
export function purchaseAmounts(lineAmounts: readonly number[], paidTotal: number | null | undefined): { amount: number; allocations: number[] } {
  const sum = lineAmounts.reduce((total, amount) => total + BigInt(amount), BigInt(0));
  const amount = paidTotal === null || paidTotal === undefined ? sum : BigInt(paidTotal);
  if (sum > BigInt(Number.MAX_SAFE_INTEGER) || amount > BigInt(Number.MAX_SAFE_INTEGER)) fail("invalid_amount", "合計金額が扱える範囲を超えています。", 422);
  const allocations = amount >= sum ? lineAmounts.map(Number) : lineAmounts.map(line => Number(BigInt(line) * amount / sum));
  return { amount: Number(amount), allocations };
}
