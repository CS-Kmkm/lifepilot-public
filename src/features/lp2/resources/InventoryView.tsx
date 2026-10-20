"use client";

import { InventoryWorkspace } from "../inventory/InventoryWorkspace";

/**
 * /manage/inventory: the Stock specialist list over the canonical inventory Query (complete cursor,
 * Product detail links, standalone Product creation). The bounded resources aggregate is no longer read here.
 */
export function InventoryView() {
  return <InventoryWorkspace />;
}
