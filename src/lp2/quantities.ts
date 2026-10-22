// Exact decimal quantities. Single public inputs are bounded finite numbers with at most six
// fractional digits; aggregates are scaled BigInt values rendered as unbounded decimal strings,
// never rounded and never converted back to a JavaScript number.

export const quantityScale = 1_000_000n;
export const maximumQuantity = 1_000_000_000;
export const maximumQuantityScaled = BigInt(maximumQuantity) * quantityScale;
/** Exact decimal interpretation of a public number; never round excess precision. */
export function quantityToScaled(value: number): bigint | null {
  if (!Number.isFinite(value)) return null;
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(value.toString());
  if (!match) return null;
  const fractional = match[3] ?? "";
  const exponent = Number(match[4] ?? 0) - fractional.length + 6;
  let units = BigInt(match[2] + fractional);
  if (exponent >= 0) units *= 10n ** BigInt(exponent);
  else {
    const divisor = 10n ** BigInt(-exponent);
    if (units % divisor !== 0n) return null;
    units /= divisor;
  }
  if (match[1]) units = -units;
  return units < -maximumQuantityScaled || units > maximumQuantityScaled ? null : units;
}
/** A stored PostgreSQL numeric read as text (at most six significant fractional digits); never rounded, never bounded. */
export function decimalToScaled(text: string): bigint {
  const match = /^(-?)(\d+)(?:\.(\d*))?$/.exec(text);
  if (!match) throw new Error("LP2 stored quantity is not a plain decimal");
  const fraction = (match[3] ?? "").replace(/0+$/, "");
  if (fraction.length > 6) throw new Error("LP2 stored quantity exceeds six decimal places");
  const units = BigInt(match[2]) * quantityScale + BigInt(fraction.padEnd(6, "0"));
  return match[1] ? -units : units;
}
/** Canonical decimal text of a scaled value: no exponent, no trailing fractional zeros, "-" only below zero. */
export function scaledToDecimal(value: bigint): string {
  const negative = value < 0n, absolute = negative ? -value : value;
  const fraction = (absolute % quantityScale).toString().padStart(6, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${absolute / quantityScale}${fraction ? `.${fraction}` : ""}`;
}
