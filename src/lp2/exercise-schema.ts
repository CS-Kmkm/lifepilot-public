import { z } from "zod";
import { DomainError } from "../contracts/domain";

/** Appended after Activity and Schedule tables exist. All cross-record checks run at commit. */
export const exerciseDetailTypes = { exercise_menus: "exercise_menu", exercise_entries: "exercise_entry" } as const;
export const exerciseRecoveryTables = ["exercise_menus", "exercise_menu_items", "exercise_entries", "exercise_entry_items"] as const;
const owner_id = z.string().min(1);
const id = z.uuid().transform(value => value.toLowerCase());
const name = z.string().min(1).refine(value => value === value.trim() && [...value].length <= 500);
const note = z.string().refine(value => [...value].length <= 1000).nullable();
const decimal = (max: number, positive: boolean) => z.number().finite().min(positive ? 0.001 : 0).max(max)
  .refine(value => /^(?:0|[1-9]\d*)(?:\.\d{1,3})?$/.test(value.toString()));
const item = { owner_id, position: z.number().int().min(0).max(49), name, note,
  sets: z.number().int().min(1).max(10000).nullable(), reps: z.number().int().min(1).max(1000000).nullable(),
  distance_m: decimal(10000000, true).nullable(), load_kg: decimal(10000, false).nullable() };
export const exerciseRecoveryRows = {
  exercise_menus: z.strictObject({ owner_id, id, name, note }),
  exercise_menu_items: z.strictObject({ ...item, menu_id: id }),
  exercise_entries: z.strictObject({ owner_id, id, kind: z.enum(["plan", "session"]), note,
    menu_id: id.nullable(), menu_revision: z.number().int().positive().nullable(), schedule_id: id.nullable(), activity_id: id.nullable(), from_plan_id: id.nullable(), outcome: z.enum(["pending", "skipped", "performed"]) }),
  exercise_entry_items: z.strictObject({ ...item, entry_id: id }),
} as const;

/** Validate relations and denormalized snapshots before restore starts writing rows. */
export function validateExerciseRecovery(tables: unknown): void {
  const invalid = (): never => { throw new DomainError("invalid_recovery_facts", "復元データの運動記録・関係・状態に不整合があります。", 422); };
  const parsed = z.object({
    records: z.array(z.object({ id, record_type: z.string(), status: z.string(), certainty: z.string(), revision: z.number().int().positive() })),
    schedules: z.array(z.object({ id })), activities: z.array(z.object({ id, activity_kind: z.string() })),
    schedule_activity_links: z.array(z.object({ activity_id: id, schedule_id: id })),
    domain_assignments: z.array(z.object({ record_id: id, domain: z.string(), confirmed: z.boolean() })),
    exercise_menus: exerciseRecoveryRows.exercise_menus.array(), exercise_menu_items: exerciseRecoveryRows.exercise_menu_items.array(),
    exercise_entries: exerciseRecoveryRows.exercise_entries.array(), exercise_entry_items: exerciseRecoveryRows.exercise_entry_items.array(),
  }).safeParse(tables);
  const data = parsed.success ? parsed.data : invalid();
  const records = new Map(data.records.map(row => [row.id, row]));
  const menus = new Map(data.exercise_menus.map(row => [row.id, row]));
  const entries = new Map(data.exercise_entries.map(row => [row.id, row]));
  const scheduleIds = new Set(data.schedules.map(row => row.id));
  const activities = new Map(data.activities.map(row => [row.id, row]));
  const links = new Set(data.schedule_activity_links.map(row => `${row.activity_id}/${row.schedule_id}`));
  const exerciseDomains = new Set(data.domain_assignments.filter(row => row.domain === "exercise" && row.confirmed).map(row => row.record_id));
  const sessionActivities = new Set<string>();
  const checkItems = (rows: { position: number }[]) => {
    if (rows.length < 1 || rows.length > 50 || new Set(rows.map(row => row.position)).size !== rows.length || rows.some(row => row.position >= rows.length)) invalid();
  };
  for (const row of data.exercise_menus) {
    if (records.get(row.id)?.record_type !== "exercise_menu" || !["active", "cancelled"].includes(records.get(row.id)?.status ?? "")) invalid();
    checkItems(data.exercise_menu_items.filter(item => item.menu_id === row.id));
  }
  if (data.exercise_menu_items.some(row => !menus.has(row.menu_id))) invalid();
  for (const row of data.exercise_entries) {
    const status = records.get(row.id)?.status;
    if (records.get(row.id)?.record_type !== "exercise_entry" || !["active", "cancelled"].includes(status ?? "")) invalid();
    checkItems(data.exercise_entry_items.filter(item => item.entry_id === row.id));
    if ((row.menu_id === null) !== (row.menu_revision === null) || (row.menu_id !== null && (!menus.has(row.menu_id) || records.get(row.menu_id)!.revision < row.menu_revision!))) invalid();
    if (row.kind === "plan") {
      if (row.schedule_id === null || row.activity_id !== null || row.from_plan_id !== null || !scheduleIds.has(row.schedule_id) || records.get(row.schedule_id)?.status !== status || !exerciseDomains.has(row.schedule_id)) invalid();
      const activeActual = data.schedule_activity_links.some(link => link.schedule_id === row.schedule_id && records.get(link.activity_id)?.status === "active" && records.get(link.activity_id)?.certainty === "user_confirmed");
      const activeSessions = data.exercise_entries.filter(session => session.kind === "session" && session.from_plan_id === row.id && records.get(session.id)?.status === "active" && records.get(session.activity_id!)?.certainty === "user_confirmed");
      if (!(["pending", "skipped"] as string[]).includes(row.outcome) || (row.outcome === "skipped" && activeActual) || activeSessions.length > 1) invalid();
    } else {
      if (row.schedule_id !== null || row.activity_id === null || !activities.has(row.activity_id) || row.outcome !== "performed") invalid();
      // #161: only an active session needs an active generic exercise Activity; a cancelled one may have kept it.
      if (status !== "active") continue;
      if (activities.get(row.activity_id!)?.activity_kind !== "generic" || records.get(row.activity_id!)?.status !== "active" || !exerciseDomains.has(row.activity_id!)) invalid();
      if (sessionActivities.has(row.activity_id!)) invalid();
      sessionActivities.add(row.activity_id!);
      if (row.from_plan_id !== null) {
        const plan = entries.get(row.from_plan_id);
        if (!plan || plan.kind !== "plan" || !plan.schedule_id || !links.has(`${row.activity_id}/${plan.schedule_id}`)) invalid();
      }
    }
  }
  if (data.exercise_entry_items.some(row => !entries.has(row.entry_id))) invalid();
}
export const exerciseSchemaSql = `
CREATE TABLE IF NOT EXISTS lp2.exercise_menus(
 owner_id text NOT NULL,id uuid NOT NULL,name text NOT NULL CHECK(length(name) BETWEEN 1 AND 500 AND name=btrim(name)),
 note text CHECK(note IS NULL OR length(note)<=1000),PRIMARY KEY(owner_id,id),
 FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.exercise_menu_items(
 owner_id text NOT NULL,menu_id uuid NOT NULL,position integer NOT NULL CHECK(position BETWEEN 0 AND 49),
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 500 AND name=btrim(name)),note text CHECK(note IS NULL OR length(note)<=1000),
 sets integer CHECK(sets BETWEEN 1 AND 10000),reps integer CHECK(reps BETWEEN 1 AND 1000000),
 distance_m numeric CHECK(distance_m>0 AND distance_m<=10000000 AND distance_m=round(distance_m,3)),
 load_kg numeric CHECK(load_kg>=0 AND load_kg<=10000 AND load_kg=round(load_kg,3)),
 PRIMARY KEY(owner_id,menu_id,position),FOREIGN KEY(owner_id,menu_id) REFERENCES lp2.exercise_menus(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.exercise_entries(
 owner_id text NOT NULL,id uuid NOT NULL,kind text NOT NULL CHECK(kind IN ('plan','session')),
 note text CHECK(note IS NULL OR length(note)<=1000),
 menu_id uuid,menu_revision integer CHECK(menu_revision>0),schedule_id uuid,activity_id uuid,from_plan_id uuid,
 outcome text NOT NULL CHECK((kind='plan' AND outcome IN ('pending','skipped')) OR (kind='session' AND outcome='performed')),
 CHECK((menu_id IS NULL)=(menu_revision IS NULL)),
 CHECK((kind='plan' AND schedule_id IS NOT NULL AND activity_id IS NULL AND from_plan_id IS NULL)
 OR (kind='session' AND schedule_id IS NULL AND activity_id IS NOT NULL)),
 PRIMARY KEY(owner_id,id),UNIQUE(owner_id,schedule_id),
 FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,menu_id) REFERENCES lp2.exercise_menus(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,schedule_id) REFERENCES lp2.schedules(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,activity_id) REFERENCES lp2.activities(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,from_plan_id) REFERENCES lp2.exercise_entries(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.exercise_entry_items(
 owner_id text NOT NULL,entry_id uuid NOT NULL,position integer NOT NULL CHECK(position BETWEEN 0 AND 49),
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 500 AND name=btrim(name)),note text CHECK(note IS NULL OR length(note)<=1000),
 sets integer CHECK(sets BETWEEN 1 AND 10000),reps integer CHECK(reps BETWEEN 1 AND 1000000),
 distance_m numeric CHECK(distance_m>0 AND distance_m<=10000000 AND distance_m=round(distance_m,3)),
 load_kg numeric CHECK(load_kg>=0 AND load_kg<=10000 AND load_kg=round(load_kg,3)),
 PRIMARY KEY(owner_id,entry_id,position),FOREIGN KEY(owner_id,entry_id) REFERENCES lp2.exercise_entries(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE INDEX IF NOT EXISTS exercise_entries_menu_idx ON lp2.exercise_entries(owner_id,menu_id);
CREATE INDEX IF NOT EXISTS exercise_entries_from_plan_idx ON lp2.exercise_entries(owner_id,from_plan_id);
CREATE INDEX IF NOT EXISTS exercise_entries_activity_idx ON lp2.exercise_entries(owner_id,activity_id);

CREATE OR REPLACE FUNCTION lp2.check_exercise_menu(scope text,key uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE amount integer; BEGIN
 IF NOT EXISTS(SELECT 1 FROM lp2.exercise_menus WHERE owner_id=scope AND id=key) THEN RETURN; END IF;
 SELECT count(*) INTO amount FROM lp2.exercise_menu_items WHERE owner_id=scope AND menu_id=key;
 IF amount<1 OR amount>50 OR EXISTS(SELECT 1 FROM lp2.exercise_menu_items WHERE owner_id=scope AND menu_id=key AND position>=amount) THEN
 RAISE EXCEPTION 'LP2 exercise invariant: menu items' USING ERRCODE='23514'; END IF;
 IF NOT EXISTS(SELECT 1 FROM lp2.records WHERE owner_id=scope AND id=key AND record_type='exercise_menu' AND status IN ('active','cancelled')) THEN
 RAISE EXCEPTION 'LP2 exercise invariant: menu record' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_exercise_entry(scope text,key uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE e lp2.exercise_entries%ROWTYPE; amount integer; own_status text; timed_status text; linked_plan lp2.exercise_entries%ROWTYPE; BEGIN
 SELECT * INTO e FROM lp2.exercise_entries WHERE owner_id=scope AND id=key;
 IF NOT FOUND THEN RETURN; END IF;
 SELECT status INTO own_status FROM lp2.records WHERE owner_id=scope AND id=key AND record_type='exercise_entry';
 IF own_status IS NULL OR own_status NOT IN ('active','cancelled') THEN
 RAISE EXCEPTION 'LP2 exercise invariant: entry record' USING ERRCODE='23514'; END IF;
 SELECT count(*) INTO amount FROM lp2.exercise_entry_items WHERE owner_id=scope AND entry_id=key;
 IF amount<1 OR amount>50 OR EXISTS(SELECT 1 FROM lp2.exercise_entry_items WHERE owner_id=scope AND entry_id=key AND position>=amount) THEN
 RAISE EXCEPTION 'LP2 exercise invariant: entry items' USING ERRCODE='23514'; END IF;
 IF e.menu_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM lp2.records WHERE owner_id=scope AND id=e.menu_id AND record_type='exercise_menu' AND revision>=e.menu_revision) THEN
 RAISE EXCEPTION 'LP2 exercise invariant: menu snapshot' USING ERRCODE='23514'; END IF;
 IF e.kind='plan' THEN
 SELECT r.status INTO timed_status FROM lp2.schedules s JOIN lp2.records r ON r.owner_id=s.owner_id AND r.id=s.id
 WHERE s.owner_id=scope AND s.id=e.schedule_id AND r.record_type='schedule';
 IF timed_status IS DISTINCT FROM own_status OR NOT EXISTS(SELECT 1 FROM lp2.domain_assignments d WHERE d.owner_id=scope AND d.record_id=e.schedule_id AND d.domain='exercise' AND d.confirmed) THEN
 RAISE EXCEPTION 'LP2 exercise invariant: plan Schedule' USING ERRCODE='23514'; END IF;
 IF e.outcome='skipped' AND EXISTS(SELECT 1 FROM lp2.schedule_activity_links l JOIN lp2.records r ON r.owner_id=l.owner_id AND r.id=l.activity_id
 WHERE l.owner_id=scope AND l.schedule_id=e.schedule_id AND r.status='active' AND r.certainty='user_confirmed') THEN
 RAISE EXCEPTION 'LP2 exercise invariant: skipped plan has actual' USING ERRCODE='23514'; END IF;
 IF (SELECT count(*) FROM lp2.exercise_entries se JOIN lp2.records r ON r.owner_id=se.owner_id AND r.id=se.id
 JOIN lp2.records ar ON ar.owner_id=se.owner_id AND ar.id=se.activity_id
 WHERE se.owner_id=scope AND se.from_plan_id=e.id AND se.kind='session' AND r.status='active' AND ar.certainty='user_confirmed')>1 THEN
 RAISE EXCEPTION 'LP2 exercise invariant: multiple active sessions' USING ERRCODE='23514'; END IF;
 ELSIF own_status='active' THEN
 -- #161: an active session's Activity is an active generic exercise Activity; a cancelled session may keep its Activity.
 SELECT r.status INTO timed_status FROM lp2.activities a JOIN lp2.records r ON r.owner_id=a.owner_id AND r.id=a.id
 WHERE a.owner_id=scope AND a.id=e.activity_id AND r.record_type='activity' AND a.activity_kind='generic';
 IF timed_status IS DISTINCT FROM 'active' OR NOT EXISTS(SELECT 1 FROM lp2.domain_assignments d WHERE d.owner_id=scope AND d.record_id=e.activity_id AND d.domain='exercise' AND d.confirmed) THEN
 RAISE EXCEPTION 'LP2 exercise invariant: session Activity' USING ERRCODE='23514'; END IF;
 IF (SELECT count(*) FROM lp2.exercise_entries se JOIN lp2.records r ON r.owner_id=se.owner_id AND r.id=se.id
 WHERE se.owner_id=scope AND se.activity_id=e.activity_id AND se.kind='session' AND r.status='active')>1 THEN
 RAISE EXCEPTION 'LP2 exercise invariant: multiple sessions on one Activity' USING ERRCODE='23514'; END IF;
 IF e.from_plan_id IS NOT NULL THEN
 SELECT * INTO linked_plan FROM lp2.exercise_entries WHERE owner_id=scope AND id=e.from_plan_id AND kind='plan';
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM lp2.schedule_activity_links WHERE owner_id=scope AND activity_id=e.activity_id AND schedule_id=linked_plan.schedule_id) THEN
 RAISE EXCEPTION 'LP2 exercise invariant: plan link' USING ERRCODE='23514'; END IF;
 END IF;
 END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_exercise_affected(scope text,key uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE touched uuid; BEGIN
 PERFORM lp2.check_exercise_menu(scope,key);
 FOR touched IN SELECT DISTINCT e.id FROM lp2.exercise_entries e WHERE e.owner_id=scope AND
 (e.id=key OR e.menu_id=key OR e.schedule_id=key OR e.activity_id=key OR e.from_plan_id=key OR
 (e.kind='plan' AND e.schedule_id IN (SELECT l.schedule_id FROM lp2.schedule_activity_links l WHERE l.owner_id=scope AND l.activity_id=key)))
 LOOP PERFORM lp2.check_exercise_entry(scope,touched); END LOOP;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_exercise_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP<>'DELETE' THEN
 PERFORM lp2.check_exercise_affected(NEW.owner_id,CASE TG_TABLE_NAME
 WHEN 'exercise_menu_items' THEN (to_jsonb(NEW)->>'menu_id')::uuid WHEN 'exercise_entry_items' THEN (to_jsonb(NEW)->>'entry_id')::uuid
 WHEN 'schedule_activity_links' THEN (to_jsonb(NEW)->>'activity_id')::uuid WHEN 'domain_assignments' THEN (to_jsonb(NEW)->>'record_id')::uuid ELSE (to_jsonb(NEW)->>'id')::uuid END);
 IF TG_TABLE_NAME='schedule_activity_links' THEN PERFORM lp2.check_exercise_affected(NEW.owner_id,(to_jsonb(NEW)->>'schedule_id')::uuid); END IF;
 END IF;
 IF TG_OP<>'INSERT' THEN
 PERFORM lp2.check_exercise_affected(OLD.owner_id,CASE TG_TABLE_NAME
 WHEN 'exercise_menu_items' THEN (to_jsonb(OLD)->>'menu_id')::uuid WHEN 'exercise_entry_items' THEN (to_jsonb(OLD)->>'entry_id')::uuid
 WHEN 'schedule_activity_links' THEN (to_jsonb(OLD)->>'activity_id')::uuid WHEN 'domain_assignments' THEN (to_jsonb(OLD)->>'record_id')::uuid ELSE (to_jsonb(OLD)->>'id')::uuid END);
 IF TG_TABLE_NAME='schedule_activity_links' THEN PERFORM lp2.check_exercise_affected(OLD.owner_id,(to_jsonb(OLD)->>'schedule_id')::uuid); END IF;
 END IF;
 RETURN NULL;
END $$;
${["exercise_menus", "exercise_menu_items", "exercise_entries", "exercise_entry_items", "records", "schedules", "activities", "domain_assignments", "schedule_activity_links"].map(table => `DROP TRIGGER IF EXISTS exercise_invariant ON lp2.${table};
CREATE CONSTRAINT TRIGGER exercise_invariant AFTER INSERT OR UPDATE OR DELETE ON lp2.${table}
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_exercise_trigger();`).join("\n")}
`;
