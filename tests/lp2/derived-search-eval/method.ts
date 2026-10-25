import type { Lp2Services } from "../../../src/lp2/commands";
import type { Lp2Store, SqlConnection } from "../../../src/lp2/types";
import type { ReturnedRecord } from "./metrics";
import type { Question } from "./questions";

/** What a method may use: the canonical store and Commands as owner A, and (on PostgreSQL) a direct connection for its own derived schema. */
export interface MethodContext { store: Lp2Store; services: Lp2Services; owner: string; db: SqlConnection | null }
export interface MethodResult {
  /**
   * Every record the method matched, best first, each with its score; records of equal score are one tie group. Because all
   * matches are returned, the tie group at rank 10 is complete by construction and nothing hides behind the shown count.
   */
  records: ReturnedRecord[];
  /** The count the method would show; the runner marks the run invalid unless it equals records.length. */
  count: number;
  /** Text the method shows with the count, if any; it is checked for forbidden terms like titles and snippets. */
  countDisplay: string | null;
  /** True while the derived index has not caught up with the canonical records (the method shows 更新待ち). */
  pending: boolean;
}
/** One search method under evaluation: the baseline or an evaluation-only candidate. */
export interface Method {
  name: string; version: string; settings: Record<string, unknown>;
  /** Creates what the method needs (its own schema, extensions); runs once on the fixed set before the first index build. */
  setup(ctx: MethodContext): Promise<void>;
  /** Incremental derived update after canonical changes; returns when the index reflects them and search reports pending=false. */
  refresh(ctx: MethodContext): Promise<void>;
  /** Builds the whole derived index from the canonical records (after clear, or on first build). */
  rebuild(ctx: MethodContext): Promise<void>;
  /** Empties the derived index. */
  clear(ctx: MethodContext): Promise<void>;
  /** The relations the derived index uses, with pg_total_relation_size of each (「変更系列」 10.2). */
  sizeRelations(ctx: MethodContext): Promise<{ name: string; bytes: number }[]>;
  search(ctx: MethodContext, question: Question): Promise<MethodResult>;
}
