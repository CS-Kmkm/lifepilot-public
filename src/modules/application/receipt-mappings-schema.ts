import { z } from "zod";
import { uuid, version, instant } from "./validation";
const text = z.string().max(200);
export const receiptMappingSchema = z.object({ id: uuid, version, store: text, name: text, raw_name: text, source_unit: z.string().max(20), product_id: uuid, unit: z.string().min(1).max(20), factor: z.number().positive().max(1_000_000).nullable(), confirmed_at: instant }).strict();
export const receiptMappingCommands = [
  z.object({ kind: z.literal("receipt.mapping.edit"), operation_key: uuid, expected_version: version, payload: z.object({ id: uuid, product_id: uuid, unit: z.string().min(1).max(20), factor: z.number().positive().max(1_000_000).nullable() }).strict() }).strict(),
  z.object({ kind: z.literal("receipt.mapping.delete"), operation_key: uuid, expected_version: version, payload: z.object({ id: uuid }).strict() }).strict(),
] as const;
