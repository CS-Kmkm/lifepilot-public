import { createHash } from "node:crypto";
import { z } from "zod";
import { contextActionInput, contextListInput, contextRecordsInput, contextRecordsListInput, contextTargetTypes, correctContextInput, createContextInput } from "../contracts/lp2-planning";
import { assertRevisable, confirmedDomains, replaceConfirmedDomains } from "./fields";
import { assertRevisions, canonical, fail, parse, recordRef, runCommand, registerRecord, uuid } from "./kernel";
import type { Domain, Lp2Store, RecordRef, SqlConnection } from "./types";
import type { ContextMemberDto } from "../contracts/lp2-planning";

export interface PlanningRecord extends RecordRef { status: string; certainty: string; source_item_id: string | null }
const cursorPayload = z.object({ v: z.literal(1), f: z.string().regex(/^[0-9a-f]{32}$/), k: uuid }).strict();
export const planningQueryFingerprint = (conditions: object) => createHash("sha256").update(canonical(conditions)).digest("hex").slice(0, 32);
export const encodePlanningCursor = (fingerprint: string, lastId: string) => Buffer.from(JSON.stringify({ v: 1, f: fingerprint, k: lastId })).toString("base64url");
export function decodePlanningCursor(cursor: string | undefined, fingerprint: string) {
  if (cursor === undefined) return null;
  let raw: unknown;
  try { const decoded = Buffer.from(cursor, "base64url"); if (decoded.toString("base64url") !== cursor) throw new Error("Noncanonical cursor"); raw = JSON.parse(decoded.toString("utf8")); }
  catch { return fail("invalid_cursor", "続きの位置を確認できません。条件を確認して最初から読み込み直してください。", 422); }
  const parsed = cursorPayload.safeParse(raw);
  if (!parsed.success || parsed.data.f !== fingerprint) return fail("invalid_cursor", "別の条件の続き位置は使えません。最初から読み込み直してください。", 422);
  return parsed.data.k;
}
export async function planningRecord(tx: SqlConnection, owner: string, id: string, type?: string): Promise<PlanningRecord> {
  const row = (await tx.query<PlanningRecord>("SELECT id,record_type AS type,revision,status,certainty,source_item_id FROM lp2.records WHERE owner_id=$1 AND id=$2", [owner, id])).rows[0];
  if (!row || (type && row.type !== type)) fail("not_found", "記録が見つかりません。", 404);
  return row;
}
export const planningRef = (row: RecordRef): RecordRef => ({ type: row.type, id: row.id, revision: row.revision });
export function uniquePlanningRefs(refs: RecordRef[]) { return [...new Map(refs.map(ref => [ref.id, planningRef(ref)])).values()]; }
export async function activePlanningRecord(tx: SqlConnection, owner: string, id: string, type?: string) {
  const row = await planningRecord(tx, owner, id, type);
  if (row.status !== "active") fail("planning_conflict", "使用終了・取消済みの記録は新しく関連付けられません。");
  return row;
}
export async function bumpPlanning(tx: SqlConnection, owner: string, row: RecordRef) {
  assertRevisable(row.revision);
  await tx.query("UPDATE lp2.records SET revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2", [owner, row.id]);
  return { ...planningRef(row), revision: row.revision + 1 };
}
/** One optional explicit typed Context link; canonical specialist Context FKs are not duplicated here. */
export async function changeContextLinkInTransaction(tx: SqlConnection, owner: string, raw: unknown) {
  const input = parse(z.object({ context: recordRef.safeExtend({ type: z.literal("context") }), target: recordRef, action: z.enum(["add", "remove"]) }).strict(), raw);
  if (!contextTargetTypes.some(type => type === input.target.type)) fail("invalid_input", "関連先の型を確認してください。", 422);
  const context = await planningRecord(tx, owner, input.context.id, "context"), target = await planningRecord(tx, owner, input.target.id, input.target.type);
  assertRevisions([planningRef(context), planningRef(target)], [input.context, input.target]);
  const exists = (await tx.query("SELECT 1 FROM lp2.context_record_links WHERE owner_id=$1 AND context_id=$2 AND record_id=$3", [owner, context.id, target.id])).rows.length > 0;
  if (input.action === "add" && !exists) {
    if (context.status !== "active" || target.status !== "active") fail("planning_conflict", "使用終了・取消済みの記録は新しく関連付けられません。");
    await tx.query("INSERT INTO lp2.context_record_links(owner_id,context_id,record_id,record_type) VALUES($1,$2,$3,$4)", [owner, context.id, target.id, target.type]);
  } else if (input.action === "remove" && exists) await tx.query("DELETE FROM lp2.context_record_links WHERE owner_id=$1 AND context_id=$2 AND record_id=$3", [owner, context.id, target.id]);
  else return planningRef(context);
  return bumpPlanning(tx, owner, context);
}
/** Read-only union: generic extras and canonical specialist ownership share one deduplicated projection. */
const contextMembers = `WITH members AS (
 SELECT record_id AS id FROM lp2.context_record_links WHERE owner_id=$1 AND context_id=$2
 UNION SELECT id FROM lp2.work_sessions WHERE owner_id=$1 AND project_id=$2
 UNION SELECT id FROM lp2.learning_sessions WHERE owner_id=$1 AND context_id=$2
)`;
const contextMemberColumns = "r.id,r.record_type AS type,r.revision,r.status,r.certainty,r.source_item_id,EXISTS(SELECT 1 FROM lp2.context_record_links link WHERE link.owner_id=$1 AND link.context_id=$2 AND link.record_id=r.id) AS added_link";
export class Lp2ContextService {
  constructor(private readonly store: Lp2Store) {}
  async createContext(owner: string, raw: unknown) {
    const input = parse(createContextInput, raw);
    return runCommand(this.store, owner, "context.create", input, async tx => {
      const id = await registerRecord(tx, owner, "context");
      await tx.query("INSERT INTO lp2.contexts(owner_id,id,name,context_kind,note) VALUES($1,$2,$3,$4,$5)", [owner, id, input.name, input.context_kind, input.note]);
      await replaceConfirmedDomains(tx, owner, id, input.domains);
      return { context_id: id, refs: [{ type: "context", id, revision: 1 }] };
    });
  }
  async correctContext(owner: string, raw: unknown) {
    const input = parse(correctContextInput, raw);
    return runCommand(this.store, owner, "context.correct", input, async tx => {
      const current = await planningRecord(tx, owner, input.context_id, "context");
      assertRevisions([planningRef(current)], input.expected_revisions);
      if (current.status !== "active") fail("planning_conflict", "使用終了した文脈は訂正できません。");
      await tx.query("UPDATE lp2.contexts SET name=$3,context_kind=$4,note=$5 WHERE owner_id=$1 AND id=$2", [owner, current.id, input.name, input.context_kind, input.note]);
      await replaceConfirmedDomains(tx, owner, current.id, input.domains);
      return { context_id: current.id, refs: [await bumpPlanning(tx, owner, current)] };
    });
  }
  async retireContext(owner: string, raw: unknown) {
    const input = parse(contextActionInput, raw);
    return runCommand(this.store, owner, "context.retire", input, async tx => {
      const current = await planningRecord(tx, owner, input.context_id, "context");
      assertRevisions([planningRef(current)], input.expected_revisions);
      if (current.status !== "active") fail("planning_conflict", "この文脈は使用終了しています。");
      const ref = await bumpPlanning(tx, owner, current);
      await tx.query("UPDATE lp2.records SET status='cancelled' WHERE owner_id=$1 AND id=$2", [owner, current.id]);
      return { context_id: current.id, refs: [ref] };
    });
  }
  async setContextRecords(owner: string, raw: unknown) {
    const input = parse(contextRecordsInput, raw);
    return runCommand(this.store, owner, "context.set_records", input, async tx => {
      const current = await activePlanningRecord(tx, owner, input.context_id, "context");
      if (new Set(input.records.map(ref => ref.id)).size !== input.records.length) fail("invalid_input", "関連先を重複させないでください。", 422);
      const prior = (await tx.query<{ id: string }>("SELECT record_id AS id FROM lp2.context_record_links WHERE owner_id=$1 AND context_id=$2", [owner, current.id])).rows;
      const refs = [planningRef(current)];
      for (const ref of input.records) {
        const target = await planningRecord(tx, owner, ref.id, ref.type);
        assertRevisions([planningRef(target)], [ref]);
        if (target.status !== "active" && !prior.some(row => row.id === ref.id)) fail("planning_conflict", "取消済みの記録は新しく関連付けられません。");
        refs.push(planningRef(target));
      }
      assertRevisions(refs, input.expected_revisions);
      await tx.query("DELETE FROM lp2.context_record_links WHERE owner_id=$1 AND context_id=$2", [owner, current.id]);
      for (const ref of input.records) await tx.query("INSERT INTO lp2.context_record_links(owner_id,context_id,record_id,record_type) VALUES($1,$2,$3,$4)", [owner, current.id, ref.id, ref.type]);
      return { context_id: current.id, refs: [await bumpPlanning(tx, owner, current)] };
    });
  }
  async getContext(owner: string, rawId: string) {
    const id = parse(uuid, rawId);
    return this.store.read(owner, async tx => {
      const record = await planningRecord(tx, owner, id, "context");
      const context = (await tx.query<{ name: string; context_kind: "project" | "topic" | "exam" | "other"; note: string; domains: Domain[] }>(`SELECT c.name,c.context_kind,c.note,${confirmedDomains("c")} AS domains FROM lp2.contexts c WHERE c.owner_id=$1 AND c.id=$2`, [owner, id])).rows[0];
      const records = (await tx.query<ContextMemberDto>(`${contextMembers} SELECT ${contextMemberColumns} FROM members m JOIN lp2.records r ON r.owner_id=$1 AND r.id=m.id ORDER BY r.id LIMIT 201`, [owner, id])).rows;
      const total = Number((await tx.query<{ count: string }>(`${contextMembers} SELECT count(*) FROM members`, [owner, id])).rows[0].count);
      return { context: { ...record, ...context }, records: records.slice(0, 200), records_total_count: total, records_has_more: records.length > 200, records_next_cursor: records.length > 200 ? encodePlanningCursor(planningQueryFingerprint({ owner, family: "context_records", context_id: id }), records[199].id) : null, refs: [planningRef(record)] };
    });
  }
  async listContexts(owner: string, raw: unknown = {}) {
    const input = parse(contextListInput, raw);
    const fingerprint = planningQueryFingerprint({ owner, family: "context", status: input.status, domain: input.domain ?? null, kind: input.kind ?? null, q: input.q ?? null });
    const after = decodePlanningCursor(input.cursor, fingerprint);
    return this.store.read(owner, async tx => {
      const values: unknown[] = [owner]; const where = ["c.owner_id=$1"];
      const add = (sql: string, value: unknown) => { values.push(value); where.push(sql.replace("?", `$${values.length}`)); };
      if (input.status !== "all") add("r.status=?", input.status);
      if (input.kind) add("c.context_kind=?", input.kind);
      if (input.q) add("position(lower(?) in lower(c.name))>0", input.q);
      if (input.domain) add("EXISTS(SELECT 1 FROM lp2.domain_assignments d WHERE d.owner_id=c.owner_id AND d.record_id=c.id AND d.confirmed AND d.domain=?)", input.domain);
      const total = Number((await tx.query<{ count: string }>(`SELECT count(*) FROM lp2.contexts c JOIN lp2.records r USING(owner_id,id) WHERE ${where.join(" AND ")}`, values)).rows[0].count);
      if (after) add("c.id>?::uuid", after);
      values.push(input.limit + 1);
      const items = (await tx.query<PlanningRecord & { name: string; context_kind: string; note: string; domains: Domain[] }>(`SELECT c.id,'context' AS type,c.name,c.context_kind,c.note,r.revision,r.status,r.certainty,r.source_item_id,${confirmedDomains("c")} AS domains FROM lp2.contexts c JOIN lp2.records r USING(owner_id,id) WHERE ${where.join(" AND ")} ORDER BY c.id LIMIT $${values.length}`, values)).rows;
      return { items: items.slice(0, input.limit), total_count: total, has_more: items.length > input.limit, next_cursor: items.length > input.limit ? encodePlanningCursor(fingerprint, items[input.limit - 1].id) : null };
    });
  }
  async listContextRecords(owner: string, raw: unknown) {
    const input = parse(contextRecordsListInput, raw), id = input.context_id;
    const fingerprint = planningQueryFingerprint({ owner, family: "context_records", context_id: id });
    const after = decodePlanningCursor(input.cursor, fingerprint);
    return this.store.read(owner, async tx => {
      const context = await planningRecord(tx, owner, id, "context");
      const total = Number((await tx.query<{ count: string }>(`${contextMembers} SELECT count(*) FROM members`, [owner, id])).rows[0].count);
      const rows = (await tx.query<ContextMemberDto>(`${contextMembers} SELECT ${contextMemberColumns} FROM members m JOIN lp2.records r ON r.owner_id=$1 AND r.id=m.id WHERE ($3::uuid IS NULL OR r.id>$3) ORDER BY r.id LIMIT $4`, [owner, id, after, input.limit + 1])).rows;
      return { items: rows.slice(0, input.limit), total_count: total, has_more: rows.length > input.limit, next_cursor: rows.length > input.limit ? encodePlanningCursor(fingerprint, rows[input.limit - 1].id) : null, refs: [planningRef(context)] };
    });
  }
}
