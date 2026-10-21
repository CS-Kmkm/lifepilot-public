import type { RecordRef } from "../lp2/types";

export const productKinds = ["material", "prepared", "durable"] as const;
export type ProductKind = typeof productKinds[number];
export interface ProductDto {
  id: string; name: string; unit: string; product_kind: ProductKind;
  status: string; ref: RecordRef;
  /** Retired or merged identities keep their own ledger; canonical names the Product new acquisitions use instead. */
  lifecycle: { retired: boolean; canonical: { id: string; name: string } | null };
}
export const productChoiceLabel = (p: ProductDto) => `${p.name}（${p.unit}）${p.lifecycle.canonical ? `・統合元（統合先: ${p.lifecycle.canonical.name}）` : p.lifecycle.retired ? "・使用終了" : ""}`;
export interface ProductPage { items: ProductDto[]; total: number; has_more: boolean; next_cursor: string | null }
