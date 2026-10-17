import { z } from "zod";
import { learningMaterialUrl, learningQuantity, learningUnitKinds } from "../contracts/lp2-work-learning";
import { fail } from "./kernel";

export const workLearningDetailTypes = { work_sessions: "work_session", learning_materials: "learning_material", learning_sessions: "learning_session" } as const;
export const workLearningRecoveryTables = ["work_sessions", "learning_materials", "material_purchase_links", "learning_sessions"] as const;
const detail = (table: string, fields: string) => `CREATE TABLE IF NOT EXISTS lp2.${table}(owner_id text NOT NULL,id uuid NOT NULL,${fields},PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);`;
const fk = (column: string, table: string) => `FOREIGN KEY(owner_id,${column}) REFERENCES lp2.${table}(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED`;
const note = "text CHECK(length(%s)<=10000)";
const quantity = (column: string) => `${column} numeric CHECK(${column}>=0 AND ${column}<=1000000000 AND ${column}=round(${column},6))`;
const unitKinds = learningUnitKinds.map(kind => `'${kind}'`).join(",");
export const workLearningSchemaSql = `
${detail("work_sessions", `activity_id uuid NOT NULL,project_id uuid,task_id uuid,content text NOT NULL CHECK(length(content) BETWEEN 1 AND 10000 AND content=btrim(content)),result_note ${note.replace("%s", "result_note")},${fk("activity_id", "activities")},${fk("project_id", "contexts")},${fk("task_id", "tasks")}`)}
${detail("learning_materials", `title text NOT NULL CHECK(length(title) BETWEEN 1 AND 500 AND title=btrim(title)),url text CHECK(length(url)<=2000 AND url ~ '^https?://'),note ${note.replace("%s", "note")},unit_kind text NOT NULL CHECK(unit_kind IN (${unitKinds})),unit_label text CHECK(length(unit_label) BETWEEN 1 AND 100 AND unit_label=btrim(unit_label)),${quantity("total_quantity")},CHECK((unit_kind='unknown' AND unit_label IS NULL AND total_quantity IS NULL) OR (unit_kind='custom' AND unit_label IS NOT NULL) OR (unit_kind IN ('page','chapter','session') AND unit_label IS NULL))`)}
CREATE TABLE IF NOT EXISTS lp2.material_purchase_links(owner_id text NOT NULL,material_id uuid NOT NULL,purchase_line_id uuid NOT NULL,PRIMARY KEY(owner_id,material_id,purchase_line_id),${fk("material_id", "learning_materials")},${fk("purchase_line_id", "purchase_lines")});
${detail("learning_sessions", `activity_id uuid NOT NULL,material_id uuid,context_id uuid,task_id uuid,goal_id uuid,content text NOT NULL CHECK(length(content) BETWEEN 1 AND 10000 AND content=btrim(content)),understanding_note ${note.replace("%s", "understanding_note")},
 material_revision integer CHECK(material_revision>0),material_title text CHECK(length(material_title) BETWEEN 1 AND 500),progress_unit_kind text CHECK(progress_unit_kind IN (${unitKinds})),progress_unit_label text CHECK(length(progress_unit_label) BETWEEN 1 AND 100),${quantity("progress_total")},${quantity("progress_value")},
 ${fk("activity_id", "activities")},${fk("material_id", "learning_materials")},${fk("context_id", "contexts")},${fk("task_id", "tasks")},${fk("goal_id", "goals")},
 CHECK((material_id IS NULL AND material_revision IS NULL AND material_title IS NULL AND progress_unit_kind IS NULL AND progress_unit_label IS NULL AND progress_total IS NULL AND progress_value IS NULL)
 OR (material_id IS NOT NULL AND material_revision IS NOT NULL AND material_title IS NOT NULL AND progress_unit_kind IS NOT NULL
 AND ((progress_unit_kind='unknown' AND progress_unit_label IS NULL AND progress_total IS NULL AND progress_value IS NULL)
 OR (progress_unit_kind='custom' AND progress_unit_label IS NOT NULL) OR (progress_unit_kind IN ('page','chapter','session') AND progress_unit_label IS NULL))
 AND (progress_value IS NULL OR progress_total IS NULL OR progress_value<=progress_total)))`)}
CREATE INDEX IF NOT EXISTS work_sessions_project_idx ON lp2.work_sessions(owner_id,project_id,id);
CREATE INDEX IF NOT EXISTS work_sessions_activity_idx ON lp2.work_sessions(owner_id,activity_id,id);
CREATE INDEX IF NOT EXISTS work_sessions_task_idx ON lp2.work_sessions(owner_id,task_id,id);
CREATE INDEX IF NOT EXISTS learning_sessions_material_idx ON lp2.learning_sessions(owner_id,material_id,id);
CREATE INDEX IF NOT EXISTS learning_sessions_activity_idx ON lp2.learning_sessions(owner_id,activity_id,id);
CREATE INDEX IF NOT EXISTS learning_sessions_context_idx ON lp2.learning_sessions(owner_id,context_id,id);
CREATE INDEX IF NOT EXISTS learning_sessions_task_idx ON lp2.learning_sessions(owner_id,task_id,id);
CREATE INDEX IF NOT EXISTS learning_sessions_goal_idx ON lp2.learning_sessions(owner_id,goal_id,id);
CREATE INDEX IF NOT EXISTS material_purchase_line_idx ON lp2.material_purchase_links(owner_id,purchase_line_id,material_id);
CREATE OR REPLACE FUNCTION lp2.check_work_learning_target(scope text,key uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF (SELECT count(*) FROM lp2.material_purchase_links WHERE owner_id=scope AND material_id=key)>100 THEN RAISE EXCEPTION 'LP2 work learning invariant' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.work_sessions s JOIN lp2.records r ON r.owner_id=s.owner_id AND r.id=s.id JOIN lp2.activities a ON a.owner_id=s.owner_id AND a.id=s.activity_id
 LEFT JOIN lp2.contexts c ON c.owner_id=s.owner_id AND c.id=s.project_id
 WHERE s.owner_id=scope AND r.status='active' AND (s.id=key OR s.activity_id=key OR s.project_id=key)
 AND (a.activity_kind<>'generic' OR (s.project_id IS NOT NULL AND c.context_kind<>'project') OR NOT EXISTS(SELECT 1 FROM lp2.domain_assignments d WHERE d.owner_id=a.owner_id AND d.record_id=a.id AND d.domain='work' AND d.confirmed)))
 OR EXISTS(SELECT 1 FROM lp2.learning_sessions s JOIN lp2.records r ON r.owner_id=s.owner_id AND r.id=s.id JOIN lp2.activities a ON a.owner_id=s.owner_id AND a.id=s.activity_id
 WHERE s.owner_id=scope AND r.status='active' AND (s.id=key OR s.activity_id=key) AND (a.activity_kind<>'generic' OR NOT EXISTS(SELECT 1 FROM lp2.domain_assignments d WHERE d.owner_id=a.owner_id AND d.record_id=a.id AND d.domain='learning' AND d.confirmed))) THEN
 RAISE EXCEPTION 'LP2 work learning invariant' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.work_sessions s JOIN lp2.records r ON r.owner_id=s.owner_id AND r.id=s.id
 WHERE s.owner_id=scope AND r.status='active' AND (s.id=key OR s.activity_id=key)
 AND EXISTS(SELECT 1 FROM lp2.work_sessions other JOIN lp2.records other_record ON other_record.owner_id=other.owner_id AND other_record.id=other.id
 WHERE other.owner_id=scope AND other.activity_id=s.activity_id AND other.id<>s.id AND other_record.status='active'))
 OR EXISTS(SELECT 1 FROM lp2.learning_sessions s JOIN lp2.records r ON r.owner_id=s.owner_id AND r.id=s.id
 WHERE s.owner_id=scope AND r.status='active' AND (s.id=key OR s.activity_id=key)
 AND EXISTS(SELECT 1 FROM lp2.learning_sessions other JOIN lp2.records other_record ON other_record.owner_id=other.owner_id AND other_record.id=other.id
 WHERE other.owner_id=scope AND other.activity_id=s.activity_id AND other.id<>s.id AND other_record.status='active')) THEN
 RAISE EXCEPTION 'LP2 work learning invariant' USING ERRCODE='23514'; END IF;
 END $$;
CREATE OR REPLACE FUNCTION lp2.check_work_learning_relations() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE scope text; key uuid; previous uuid; BEGIN
 scope:=CASE WHEN TG_OP='DELETE' THEN OLD.owner_id ELSE NEW.owner_id END;
 IF TG_TABLE_NAME='material_purchase_links' THEN key:=CASE WHEN TG_OP='DELETE' THEN OLD.material_id ELSE NEW.material_id END;
 ELSIF TG_TABLE_NAME='domain_assignments' THEN key:=CASE WHEN TG_OP='DELETE' THEN OLD.record_id ELSE NEW.record_id END;
 ELSE key:=CASE WHEN TG_OP='DELETE' THEN OLD.id ELSE NEW.id END; END IF;
 PERFORM lp2.check_work_learning_target(scope,key);
 IF TG_OP='UPDATE' THEN
 IF TG_TABLE_NAME='material_purchase_links' THEN previous:=OLD.material_id; ELSIF TG_TABLE_NAME='domain_assignments' THEN previous:=OLD.record_id; ELSE previous:=OLD.id; END IF;
 IF previous IS DISTINCT FROM key OR OLD.owner_id IS DISTINCT FROM scope THEN PERFORM lp2.check_work_learning_target(OLD.owner_id,previous); END IF;
 END IF; RETURN NULL; END $$;
${["work_sessions", "learning_sessions", "activities", "contexts", "domain_assignments", "material_purchase_links"].map(table => `DROP TRIGGER IF EXISTS work_learning_relations ON lp2.${table}; CREATE CONSTRAINT TRIGGER work_learning_relations AFTER INSERT OR UPDATE OR DELETE ON lp2.${table} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_work_learning_relations();`).join("\n")}
DROP TRIGGER IF EXISTS work_learning_record_status ON lp2.records;
CREATE CONSTRAINT TRIGGER work_learning_record_status AFTER UPDATE ON lp2.records DEFERRABLE INITIALLY DEFERRED
 FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION lp2.check_work_learning_relations();
`;
const id = z.uuid(), base = { owner_id: z.string().min(1), id };
const storedNote = z.string().refine(value => [...value].length <= 10000 && !value.includes("\0")).nullable();
const storedContent = z.string().refine(value => value === value.trim() && [...value].length > 0 && [...value].length <= 10000 && !value.includes("\0"));
const storedTitle = z.string().refine(value => value === value.trim() && [...value].length > 0 && [...value].length <= 500 && !value.includes("\0"));
const storedUnit = z.string().refine(value => value === value.trim() && [...value].length > 0 && [...value].length <= 100 && !value.includes("\0")).nullable();
const materialRow = z.object({ ...base, title: storedTitle, url: learningMaterialUrl.nullable(), note: storedNote, unit_kind: z.enum(learningUnitKinds), unit_label: storedUnit, total_quantity: learningQuantity.nullable() }).strict()
  .refine(row => row.unit_kind === "unknown" ? row.unit_label === null && row.total_quantity === null : row.unit_kind === "custom" ? row.unit_label !== null : row.unit_label === null);
const learningRow = z.object({ ...base, activity_id: id, material_id: id.nullable(), context_id: id.nullable(), task_id: id.nullable(), goal_id: id.nullable(), content: storedContent, understanding_note: storedNote,
  material_revision: z.number().int().positive().nullable(), material_title: storedTitle.nullable(), progress_unit_kind: z.enum(learningUnitKinds).nullable(), progress_unit_label: storedUnit, progress_total: learningQuantity.nullable(), progress_value: learningQuantity.nullable(),
}).strict().refine(row => row.material_id === null ? [row.material_revision, row.material_title, row.progress_unit_kind, row.progress_unit_label, row.progress_total, row.progress_value].every(value => value === null)
  : row.material_revision !== null && row.material_title !== null && row.progress_unit_kind !== null
    && (row.progress_unit_kind === "unknown" ? row.progress_unit_label === null && row.progress_total === null && row.progress_value === null : row.progress_unit_kind === "custom" ? row.progress_unit_label !== null : row.progress_unit_label === null)
    && (row.progress_value === null || row.progress_total === null || row.progress_value <= row.progress_total));
export const workLearningRecoveryRows = {
  work_sessions: z.object({ ...base, activity_id: id, project_id: id.nullable(), task_id: id.nullable(), content: storedContent, result_note: storedNote }).strict(),
  learning_materials: materialRow,
  material_purchase_links: z.object({ owner_id: z.string().min(1), material_id: id, purchase_line_id: id }).strict(),
  learning_sessions: learningRow,
};
export function validateWorkLearningRecovery(tables: Record<string, unknown[]>) {
  const invalid = (): never => fail("invalid_recovery_facts", "仕事・学習の型・単位・関連を確認してください。", 422);
  type Registry = { owner_id: string; id: string; record_type: string; status: string; revision: number };
  const registry = new Map((tables.records ?? []).map(raw => { const row = raw as Registry; return [`${row.owner_id}/${row.id}`, row]; }));
  const activity = new Map((tables.activities ?? []).map(raw => { const row = raw as { owner_id: string; id: string; activity_kind: string }; return [`${row.owner_id}/${row.id}`, row]; }));
  const contexts = new Map((tables.contexts ?? []).map(raw => { const row = raw as { owner_id: string; id: string; context_kind: string }; return [`${row.owner_id}/${row.id}`, row]; }));
  const domains = new Set((tables.domain_assignments ?? []).filter(raw => (raw as { confirmed: boolean }).confirmed).map(raw => { const row = raw as { owner_id: string; record_id: string; domain: string }; return `${row.owner_id}/${row.record_id}/${row.domain}`; }));
  const typed = (owner: string, key: string | null, type: string) => { if (key !== null && registry.get(`${owner}/${key}`)?.record_type !== type) invalid(); };
  const materialPurchases = new Map<string, number>();
  for (const table of workLearningRecoveryTables) {
    const seen = new Set<string>();
    for (const raw of tables[table] ?? []) {
      const parsed = workLearningRecoveryRows[table].safeParse(raw); if (!parsed.success) invalid();
      const row = parsed.data! as Record<string, unknown>, owner = row.owner_id as string;
      if (table === "material_purchase_links") {
        typed(owner, row.material_id as string, "learning_material"); typed(owner, row.purchase_line_id as string, "purchase_line");
        const key = `${owner}/${row.material_id}/${row.purchase_line_id}`; if (seen.has(key)) invalid(); seen.add(key);
        const materialKey = `${owner}/${row.material_id}`, count = (materialPurchases.get(materialKey) ?? 0) + 1;
        if (count > 100) invalid(); materialPurchases.set(materialKey, count); continue;
      }
      const key = row.id as string, type = workLearningDetailTypes[table]; typed(owner, key, type);
      const status = registry.get(`${owner}/${key}`)?.status;
      if (!["active", "cancelled"].includes(status ?? "") || seen.has(`${owner}/${key}`)) invalid(); seen.add(`${owner}/${key}`);
      if (table === "learning_materials") continue;
      typed(owner, row.activity_id as string, "activity"); typed(owner, row.task_id as string | null, "task");
      if (status === "active") {
        if (activity.get(`${owner}/${row.activity_id}`)?.activity_kind !== "generic" || !domains.has(`${owner}/${row.activity_id}/${table === "work_sessions" ? "work" : "learning"}`)) invalid();
        const activityKey = `${owner}/activity/${row.activity_id}`; if (seen.has(activityKey)) invalid(); seen.add(activityKey);
      }
      if (table === "work_sessions") { typed(owner, row.project_id as string | null, "context"); if (status === "active" && row.project_id !== null && contexts.get(`${owner}/${row.project_id}`)?.context_kind !== "project") invalid(); }
      else {
        typed(owner, row.context_id as string | null, "context"); typed(owner, row.material_id as string | null, "learning_material"); typed(owner, row.goal_id as string | null, "goal");
        if (row.material_id !== null && (row.material_revision as number) > (registry.get(`${owner}/${row.material_id}`)?.revision ?? 0)) invalid();
      }
    }
  }
}
