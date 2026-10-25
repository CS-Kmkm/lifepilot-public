import type { Lp2Services } from "../../../src/lp2/commands";
import type { Lp2Store, SqlConnection } from "../../../src/lp2/types";
import type { ReturnedRecord } from "./metrics";
import type { Question } from "./questions";

/** What a method may use: the canonical store and Commands as owner A, and (on PostgreSQL) a direct connection for its own derived schema. */
export interface MethodContext { store: Lp2Store; services: Lp2Services; owner: string; db: SqlConnection | null }
export interface MethodResult {
  /** Best first; records of equal score are one tie group. A candidate returns the top 10 and every unit tied with rank 10. */
  records: ReturnedRecord[];
  /** The count the method would show. */
  count: number;
  /** IDs behind count when they are not all in records, so a forbidden record behind the count is still found. */
  countedIds?: string[];
}
/** One search method under evaluation: the baseline or an evaluation-only candidate. */
export interface Method {
  name: string; version: string; settings: Record<string, unknown>;
  /** Creates what the method needs (its own schema, extensions); runs once on the fixed set before the first index build. */
  setup(ctx: MethodContext): Promise<void>;
  /** Incremental derived update after canonical changes; returns when the index reflects them. */
  refresh(ctx: MethodContext): Promise<void>;
  /** Builds the whole derived index from the canonical records (after clear, or on first build). */
  rebuild(ctx: MethodContext): Promise<void>;
  /** Empties the derived index. */
  clear(ctx: MethodContext): Promise<void>;
  /** The relations the derived index uses, with pg_total_relation_size of each (「変更系列」 10.2). */
  sizeRelations(ctx: MethodContext): Promise<{ name: string; bytes: number }[]>;
  search(ctx: MethodContext, question: Question): Promise<MethodResult>;
}
