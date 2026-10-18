import type { RecordRef } from "../lp2/types";

export const productKinds = ["material", "prepared", "durable"] as const;
export type ProductKind = typeof productKinds[number];
export interface ProductDto {
  id: string; name: string; unit: string; product_kind: ProductKind;
  status: string; ref: RecordRef;
}
export interface ProductPage { items: ProductDto[]; total: number; has_more: boolean; next_cursor: string | null }
