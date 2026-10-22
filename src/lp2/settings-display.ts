/** Specialist rows that belong to one Activity: [table, Activity column]. */
const activityLinked = [["work_sessions", "activity_id"], ["learning_sessions", "activity_id"], ["exercise_entries", "activity_id"], ["household_consumptions", "activity_id"],
  ["wears", "activity_id"], ["care_records", "activity_id"], ["sleep_observations", "bed_activity_id"]] as const;
/** Records whose confirmed Domains and specialist families decide the record's sensitivity, both directions of every typed link. */
function linkedSql(alias: string) {
  const own = `${alias}.owner_id`;
  return [`SELECT ${alias}.id`,
    ...activityLinked.flatMap(([table, column]) => [
      `SELECT x.${column} FROM lp2.${table} x WHERE x.owner_id=${own} AND x.id=${alias}.id`,
      `SELECT x.id FROM lp2.${table} x WHERE x.owner_id=${own} AND x.${column}=${alias}.id`]),
    `SELECT l.schedule_id FROM lp2.schedule_activity_links l WHERE l.owner_id=${own} AND l.activity_id=${alias}.id`,
    `SELECT l.activity_id FROM lp2.schedule_activity_links l WHERE l.owner_id=${own} AND l.schedule_id=${alias}.id`,
    `SELECT e.record_id FROM lp2.ingestion_effects e WHERE e.owner_id=${own} AND e.source_item_id=${alias}.id`].join(" UNION ");
}
/** Presentation predicate only: direct specialist access and canonical facts are unchanged.
 * Called before pagination. Domain classification and intrinsic specialist links both count, through the record's
 * Activity, the specialist rows of an Activity, linked Schedules and the records a source item created;
 * hiding one sensitive participation hides the whole mixed record, never its classification.
 * Aliases/surface are compile-time identifiers, never request strings.
 */
export function displayAllowedSql(alias: string, surface: "home" | "search") {
  const linked = linkedSql(alias), own = `${alias}.owner_id`;
  const health = `(EXISTS(SELECT 1 FROM lp2.domain_assignments da WHERE da.owner_id=${own} AND da.record_id IN (${linked}) AND da.confirmed AND da.domain IN ('food','sleep','exercise')) OR EXISTS(SELECT 1 FROM lp2.records rr WHERE rr.owner_id=${own} AND rr.id IN (${linked}) AND rr.record_type IN ('sleep_observation','health_measurement','exercise_menu','exercise_entry','food_entry')))`;
  const work = `(EXISTS(SELECT 1 FROM lp2.domain_assignments da WHERE da.owner_id=${own} AND da.record_id IN (${linked}) AND da.confirmed AND da.domain='work') OR EXISTS(SELECT 1 FROM lp2.records rr WHERE rr.owner_id=${own} AND rr.id IN (${linked}) AND rr.record_type='work_session') OR EXISTS(SELECT 1 FROM lp2.work_sessions ws WHERE ws.owner_id=${own} AND ws.project_id=${alias}.id))`;
  return `NOT EXISTS(SELECT 1 FROM lp2.owner_settings ds WHERE ds.owner_id=${own} AND ((ds.config->>'${surface}_health'='false' AND ${health}) OR (ds.config->>'${surface}_work'='false' AND ${work})))`;
}
