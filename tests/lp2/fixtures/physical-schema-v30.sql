CREATE SCHEMA IF NOT EXISTS lp2;
DO $$ BEGIN
 IF to_regclass('lp2.schema_version') IS NULL AND EXISTS(SELECT 1 FROM pg_tables WHERE schemaname='lp2') THEN
 RAISE EXCEPTION 'LP2 unversioned schema is incompatible; initialize a new database'; END IF;
END $$;
CREATE TABLE IF NOT EXISTS lp2.schema_version(singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), version integer NOT NULL);
INSERT INTO lp2.schema_version(singleton,version) VALUES(true,30) ON CONFLICT DO NOTHING;
DO $$ BEGIN
 IF (SELECT version FROM lp2.schema_version WHERE singleton) IS DISTINCT FROM 30 THEN
 RAISE EXCEPTION 'LP2 physical schema version is incompatible'; END IF;
END $$;
-- A retained draft layout used permanent session/activity uniqueness. Refuse it rather than silently preserving incompatible semantics.
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
 WHERE n.nspname='lp2' AND t.relname IN ('work_sessions','learning_sessions') AND c.contype='u'
 AND pg_get_constraintdef(c.oid) LIKE 'UNIQUE (owner_id, activity_id)%') THEN
 RAISE EXCEPTION 'LP2 draft permanent session uniqueness is incompatible; initialize a new database'; END IF;
END $$;
CREATE TABLE IF NOT EXISTS lp2.owner_scopes(owner_id text PRIMARY KEY CHECK(length(owner_id)>0));
CREATE TABLE IF NOT EXISTS lp2.records(
 owner_id text NOT NULL REFERENCES lp2.owner_scopes(owner_id) ON DELETE RESTRICT,
 id uuid NOT NULL, record_type text NOT NULL CHECK(record_type IN ('owner_settings','ai_permission','ai_context','product','purchase','purchase_line','stock_movement','account','transaction','allocation','source_connection','source_item','coverage','activity','schedule','context','routine','task','goal','goal_progress','goal_milestone','procedure','procedure_step','sleep_observation','health_measurement','exercise_menu','exercise_entry','work_session','learning_material','learning_session','owned_item','outfit','wear','care','household_chore','inventory_state','stock_observation','food_entry','household_consumption','account_posting','transaction_domain_allocation','finance_budget','finance_contract','finance_bill','bill_match','source_rule')),
 revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
 status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','cancelled','deleted')),
 CHECK(record_type NOT IN ('activity','schedule','context','task','routine','goal','goal_progress','goal_milestone','procedure','procedure_step','sleep_observation','health_measurement','exercise_menu','exercise_entry','work_session','learning_material','learning_session','household_chore','inventory_state','stock_movement','stock_observation','food_entry','household_consumption') OR status IN ('active','cancelled')),
 certainty text NOT NULL DEFAULT 'user_confirmed' CHECK(certainty IN ('unknown','estimated','observed','user_confirmed')),
 source_item_id uuid, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(owner_id,id));
CREATE TABLE IF NOT EXISTS lp2.products (
 owner_id text NOT NULL, id uuid NOT NULL, name text NOT NULL, unit text NOT NULL, product_kind text NOT NULL CHECK(product_kind IN ('material','prepared','durable')), PRIMARY KEY(owner_id,id),
 FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.purchases (
 owner_id text NOT NULL, id uuid NOT NULL, title text NOT NULL, purchased_on date, PRIMARY KEY(owner_id,id),
 FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.purchase_lines (
 owner_id text NOT NULL, id uuid NOT NULL, purchase_id uuid NOT NULL, product_id uuid NOT NULL,
 quantity numeric CHECK(quantity>0 AND quantity<=1000000000 AND quantity=round(quantity,6)), amount double precision NOT NULL CHECK (amount >= 0 AND amount <= 9007199254740991 AND amount = floor(amount)),
 stock_effect text NOT NULL CHECK(stock_effect IN ('receive','none')),
 FOREIGN KEY(owner_id,purchase_id) REFERENCES lp2.purchases(owner_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(owner_id,product_id) REFERENCES lp2.products(owner_id,id) ON DELETE RESTRICT, PRIMARY KEY(owner_id,id),
 FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
-- A movement is a positive magnitude or explicit unknown; its sign comes from its kind. Placement is explicit;
-- the coverage cohort is the root introduction revision and every replacement inherits it (inventory-schema.ts).
CREATE TABLE IF NOT EXISTS lp2.stock_movements (
 owner_id text NOT NULL, id uuid NOT NULL, product_id uuid NOT NULL, purchase_line_id uuid,
 movement_kind text NOT NULL CHECK(movement_kind IN ('receive','use','discard','return')),
 quantity numeric CHECK(quantity>0 AND quantity<=1000000000 AND quantity=round(quantity,6)),
 position_kind text NOT NULL CHECK(position_kind IN ('before_first','after_observation','unresolved')), anchor_observation_id uuid,
 introduction_revision integer NOT NULL CHECK(introduction_revision>0),
 coverage_revision integer NOT NULL CHECK(coverage_revision>0 AND coverage_revision<=introduction_revision),
 supersedes_id uuid, return_proof_line_id uuid, occurred_on date CHECK(occurred_on BETWEEN '1980-01-01' AND '2199-12-31'),
 CHECK((position_kind='after_observation')=(anchor_observation_id IS NOT NULL)),
 CHECK(purchase_line_id IS NULL OR movement_kind='receive'), CHECK(return_proof_line_id IS NULL OR movement_kind='return'),
 CHECK(supersedes_id IS DISTINCT FROM id),
 CHECK((supersedes_id IS NULL AND coverage_revision=introduction_revision) OR (supersedes_id IS NOT NULL AND coverage_revision<introduction_revision)),
 UNIQUE(owner_id,supersedes_id),
 FOREIGN KEY(owner_id,product_id) REFERENCES lp2.products(owner_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(owner_id,purchase_line_id) REFERENCES lp2.purchase_lines(owner_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(owner_id,supersedes_id) REFERENCES lp2.stock_movements(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,return_proof_line_id) REFERENCES lp2.purchase_lines(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED, PRIMARY KEY(owner_id,id),
 FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.accounts (
 owner_id text NOT NULL, id uuid NOT NULL, name text NOT NULL, PRIMARY KEY(owner_id,id),
 FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.transactions (
 owner_id text NOT NULL, id uuid NOT NULL, purchase_id uuid, account_id uuid, kind text NOT NULL CHECK(kind IN ('income','expense','refund','transfer')),
 amount double precision NOT NULL CHECK (amount >= 0 AND amount <= 9007199254740991 AND amount = floor(amount)), refund_of uuid, CHECK((kind='refund')=(refund_of IS NOT NULL)), CHECK(id IS DISTINCT FROM refund_of),
 FOREIGN KEY(owner_id,purchase_id) REFERENCES lp2.purchases(owner_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(owner_id,account_id) REFERENCES lp2.accounts(owner_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(owner_id,refund_of) REFERENCES lp2.transactions(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED, PRIMARY KEY(owner_id,id),
 FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.allocations (
 owner_id text NOT NULL, id uuid NOT NULL, transaction_id uuid NOT NULL, purchase_line_id uuid NOT NULL, refund_of_allocation_id uuid, amount double precision NOT NULL CHECK (amount >= 0 AND amount <= 9007199254740991 AND amount = floor(amount)),
 FOREIGN KEY(owner_id,refund_of_allocation_id) REFERENCES lp2.allocations(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,transaction_id) REFERENCES lp2.transactions(owner_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(owner_id,purchase_line_id) REFERENCES lp2.purchase_lines(owner_id,id) ON DELETE RESTRICT, PRIMARY KEY(owner_id,id),
 FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.domain_assignments(owner_id text NOT NULL,record_id uuid NOT NULL,
 domain text NOT NULL CHECK(domain IN ('food','sleep','exercise','household','wardrobe','work','learning')),
 basis text NOT NULL CHECK(basis IN ('user','explicit_context','confirmed_relation','rule_candidate')), confirmed boolean NOT NULL,
 PRIMARY KEY(owner_id,record_id,domain), FOREIGN KEY(owner_id,record_id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT);
CREATE TABLE IF NOT EXISTS lp2.operations(owner_id text NOT NULL REFERENCES lp2.owner_scopes(owner_id) ON DELETE RESTRICT,
 operation_key text NOT NULL CHECK(length(operation_key)>0), request_hash text NOT NULL, result jsonb NOT NULL,
 PRIMARY KEY(owner_id,operation_key));
CREATE TABLE IF NOT EXISTS lp2.source_connections (
 owner_id text NOT NULL, id uuid NOT NULL, name text NOT NULL, authorized boolean NOT NULL DEFAULT false, auto_apply boolean NOT NULL DEFAULT false, external_send boolean NOT NULL DEFAULT false, PRIMARY KEY(owner_id,id),
 FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.source_items (
 owner_id text NOT NULL, id uuid NOT NULL, connection_id uuid NOT NULL, external_id text, source_revision text, content_hash text NOT NULL, raw_text text NOT NULL,
 state text NOT NULL CHECK(state IN ('received','parsed','needs_review','ready','applied','reconciled','rejected','failed')),
 FOREIGN KEY(owner_id,connection_id) REFERENCES lp2.source_connections(owner_id,id) ON DELETE RESTRICT, PRIMARY KEY(owner_id,id),
 FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.coverage (
 owner_id text NOT NULL, id uuid NOT NULL, connection_id uuid NOT NULL, data_type text NOT NULL, from_date date NOT NULL, to_date date NOT NULL,
 state text NOT NULL CHECK(state IN ('unconnected','success','partial','failed','stopped')), CHECK(from_date<=to_date),
 FOREIGN KEY(owner_id,connection_id) REFERENCES lp2.source_connections(owner_id,id) ON DELETE RESTRICT, PRIMARY KEY(owner_id,id),
 FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.activities (
 owner_id text NOT NULL, id uuid NOT NULL, title text CHECK(length(title) BETWEEN 1 AND 500 AND title=btrim(title)),
 activity_kind text NOT NULL CHECK(activity_kind IN ('generic','bed_interval')),
 time_kind text NOT NULL CHECK(time_kind IN ('interval','duration','unknown')),
 start_at timestamptz, end_at timestamptz, timezone text CHECK(timezone ~ '^[A-Za-z][A-Za-z0-9_+/-]{0,63}$'),
 local_date date CHECK(local_date BETWEEN '1980-01-01' AND '2199-12-31'), duration_minutes integer CHECK(duration_minutes BETWEEN 1 AND 1440),
 CHECK((time_kind='interval' AND start_at IS NOT NULL AND end_at IS NOT NULL AND timezone IS NOT NULL AND local_date IS NULL AND duration_minutes IS NULL)
 OR (time_kind='duration' AND start_at IS NULL AND end_at IS NULL AND timezone IS NULL AND local_date IS NOT NULL AND duration_minutes IS NOT NULL)
 OR (time_kind='unknown' AND start_at IS NULL AND end_at IS NULL AND timezone IS NULL AND local_date IS NOT NULL AND duration_minutes IS NULL)),
 CHECK(start_at IS NULL OR (start_at >= timestamptz '1980-01-01T00:00:00.000Z' AND end_at <= timestamptz '2200-01-01T00:00:00.000Z' AND end_at > start_at
 AND extract(epoch FROM start_at) % 60 = 0 AND extract(epoch FROM end_at) % 60 = 0
 AND extract(epoch FROM end_at) - extract(epoch FROM start_at) <= 2678400)),
 CHECK(activity_kind<>'bed_interval' OR time_kind='interval'), CHECK(activity_kind<>'generic' OR title IS NOT NULL), PRIMARY KEY(owner_id,id),
 FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.schedules (
 owner_id text NOT NULL, id uuid NOT NULL, title text NOT NULL CHECK(length(title) BETWEEN 1 AND 500 AND title=btrim(title)),
 time_kind text NOT NULL CHECK(time_kind IN ('interval','date')),
 start_at timestamptz, end_at timestamptz, timezone text CHECK(timezone ~ '^[A-Za-z][A-Za-z0-9_+/-]{0,63}$'),
 local_date date CHECK(local_date BETWEEN '1980-01-01' AND '2199-12-31'), estimated_minutes integer CHECK(estimated_minutes BETWEEN 1 AND 1440),
 occupancy text NOT NULL DEFAULT 'reserved' CHECK(occupancy IN ('reserved','background','protected')),
 CHECK((time_kind='interval' AND start_at IS NOT NULL AND end_at IS NOT NULL AND timezone IS NOT NULL AND local_date IS NULL AND estimated_minutes IS NULL)
 OR (time_kind='date' AND start_at IS NULL AND end_at IS NULL AND timezone IS NULL AND local_date IS NOT NULL)),
 CHECK(occupancy='reserved' OR estimated_minutes IS NULL),
 CHECK(start_at IS NULL OR (start_at >= timestamptz '1980-01-01T00:00:00.000Z' AND end_at <= timestamptz '2200-01-01T00:00:00.000Z' AND end_at > start_at
 AND extract(epoch FROM start_at) % 60 = 0 AND extract(epoch FROM end_at) % 60 = 0
 AND extract(epoch FROM end_at) - extract(epoch FROM start_at) <= 2678400)), PRIMARY KEY(owner_id,id),
 FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
-- The link set belongs to the Activity; both ends are same-owner typed records.
CREATE TABLE IF NOT EXISTS lp2.schedule_activity_links(owner_id text NOT NULL, activity_id uuid NOT NULL, schedule_id uuid NOT NULL,
 PRIMARY KEY(owner_id,activity_id,schedule_id),
 FOREIGN KEY(owner_id,activity_id) REFERENCES lp2.activities(owner_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(owner_id,schedule_id) REFERENCES lp2.schedules(owner_id,id) ON DELETE RESTRICT);
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='lp2_records_source_fk' AND conrelid='lp2.records'::regclass) THEN
 ALTER TABLE lp2.records ADD CONSTRAINT lp2_records_source_fk FOREIGN KEY(owner_id,source_item_id)
 REFERENCES lp2.source_items(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED; END IF;
END $$;

DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conname='lp2_records_typed_unique' AND conrelid='lp2.records'::regclass) THEN ALTER TABLE lp2.records ADD CONSTRAINT lp2_records_typed_unique UNIQUE(owner_id,id,record_type); END IF; END $$;
CREATE TABLE IF NOT EXISTS lp2.contexts(owner_id text NOT NULL,id uuid NOT NULL,name text NOT NULL CHECK(length(name) BETWEEN 1 AND 500 AND name=btrim(name)),context_kind text NOT NULL CHECK(context_kind IN ('project','topic','exam','other')),note text NOT NULL DEFAULT '' CHECK(length(note)<=10000),PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.routines(owner_id text NOT NULL,id uuid NOT NULL,title text NOT NULL CHECK(length(title) BETWEEN 1 AND 500 AND title=btrim(title)),note text NOT NULL DEFAULT '' CHECK(length(note)<=10000),state text NOT NULL CHECK(state IN ('running','paused')),rule_kind text NOT NULL CHECK(rule_kind IN ('weekly','after_completion')),timezone text NOT NULL,interval_days integer CHECK(interval_days BETWEEN 1 AND 3660),anchor_on date NOT NULL,resume_from date,paused_on date,CHECK((rule_kind='weekly' AND interval_days IS NULL) OR (rule_kind='after_completion' AND interval_days IS NOT NULL)),CHECK((state='paused')=(paused_on IS NOT NULL)),PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.routine_weekdays(owner_id text NOT NULL,routine_id uuid NOT NULL,weekday smallint NOT NULL CHECK(weekday BETWEEN 0 AND 6),PRIMARY KEY(owner_id,routine_id,weekday),FOREIGN KEY(owner_id,routine_id) REFERENCES lp2.routines(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.tasks(owner_id text NOT NULL,id uuid NOT NULL,title text NOT NULL CHECK(length(title) BETWEEN 1 AND 500 AND title=btrim(title)),note text NOT NULL DEFAULT '' CHECK(length(note)<=10000),state text NOT NULL CHECK(state IN ('todo','completed','skipped')),intended_on date,estimated_minutes integer CHECK(estimated_minutes BETWEEN 1 AND 1440),completed_on date,skipped_on date,routine_id uuid,occurrence_on date,FOREIGN KEY(owner_id,routine_id) REFERENCES lp2.routines(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,UNIQUE(owner_id,routine_id,occurrence_on),CHECK((routine_id IS NULL)=(occurrence_on IS NULL)),CHECK((state='todo' AND completed_on IS NULL AND skipped_on IS NULL) OR (state='completed' AND completed_on IS NOT NULL AND skipped_on IS NULL) OR (state='skipped' AND completed_on IS NULL AND skipped_on IS NOT NULL)),PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.task_deadlines(owner_id text NOT NULL,task_id uuid NOT NULL,kind text NOT NULL CHECK(kind IN ('date','instant','unknown')),due_on date,due_at timestamptz,timezone text,PRIMARY KEY(owner_id,task_id),FOREIGN KEY(owner_id,task_id) REFERENCES lp2.tasks(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,CHECK((kind='date' AND due_on IS NOT NULL AND due_at IS NULL AND timezone IS NULL) OR (kind='instant' AND due_on IS NULL AND due_at IS NOT NULL AND timezone IS NOT NULL AND extract(epoch FROM due_at)%60=0) OR (kind='unknown' AND due_on IS NULL AND due_at IS NULL AND timezone IS NULL)));
CREATE TABLE IF NOT EXISTS lp2.task_activity_links(owner_id text NOT NULL,task_id uuid NOT NULL,activity_id uuid NOT NULL,PRIMARY KEY(owner_id,task_id,activity_id),FOREIGN KEY(owner_id,task_id) REFERENCES lp2.tasks(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,activity_id) REFERENCES lp2.activities(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.task_schedule_links(owner_id text NOT NULL,task_id uuid NOT NULL,schedule_id uuid NOT NULL,PRIMARY KEY(owner_id,task_id,schedule_id),FOREIGN KEY(owner_id,task_id) REFERENCES lp2.tasks(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,schedule_id) REFERENCES lp2.schedules(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.task_dependencies(owner_id text NOT NULL,task_id uuid NOT NULL,prerequisite_id uuid NOT NULL,waived boolean NOT NULL DEFAULT false,waiver_note text CHECK(length(waiver_note)<=10000),PRIMARY KEY(owner_id,task_id,prerequisite_id),FOREIGN KEY(owner_id,task_id) REFERENCES lp2.tasks(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,prerequisite_id) REFERENCES lp2.tasks(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,CHECK(task_id<>prerequisite_id),CHECK(NOT waived OR (waiver_note IS NOT NULL AND length(btrim(waiver_note))>0)));
CREATE TABLE IF NOT EXISTS lp2.context_record_links(owner_id text NOT NULL,context_id uuid NOT NULL,record_id uuid NOT NULL,record_type text NOT NULL CHECK(record_type IN ('activity','schedule','purchase','purchase_line','transaction','task','routine','goal','procedure','work_session','learning_material','learning_session')),PRIMARY KEY(owner_id,context_id,record_id),FOREIGN KEY(owner_id,context_id) REFERENCES lp2.contexts(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,record_id,record_type) REFERENCES lp2.records(owner_id,id,record_type) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE INDEX IF NOT EXISTS lp2_tasks_routine_idx ON lp2.tasks(owner_id,routine_id,state);
CREATE INDEX IF NOT EXISTS lp2_context_record_target_idx ON lp2.context_record_links(owner_id,record_id,context_id);
CREATE INDEX IF NOT EXISTS lp2_task_prerequisite_idx ON lp2.task_dependencies(owner_id,prerequisite_id);
CREATE OR REPLACE FUNCTION lp2.check_planning_pending(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 IF target IS NOT NULL AND (SELECT count(*) FROM lp2.tasks t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=scope AND t.routine_id=target AND t.state='todo' AND r.status='active')>1 THEN
 RAISE EXCEPTION 'LP2 routine has multiple pending tasks' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_planning_weekdays(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM lp2.routines r WHERE r.owner_id=scope AND r.id=target AND (r.rule_kind='weekly')<>EXISTS(SELECT 1 FROM lp2.routine_weekdays w WHERE w.owner_id=scope AND w.routine_id=target)) THEN
 RAISE EXCEPTION 'LP2 routine weekday shape invalid' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_planning_rules() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target uuid; bad boolean; BEGIN
 IF TG_TABLE_NAME='records' THEN
  IF TG_OP<>'DELETE' AND NEW.record_type='task' THEN SELECT routine_id INTO target FROM lp2.tasks WHERE owner_id=NEW.owner_id AND id=NEW.id; PERFORM lp2.check_planning_pending(NEW.owner_id,target); END IF;
  IF TG_OP<>'INSERT' AND OLD.record_type='task' THEN SELECT routine_id INTO target FROM lp2.tasks WHERE owner_id=OLD.owner_id AND id=OLD.id; PERFORM lp2.check_planning_pending(OLD.owner_id,target); END IF;
 ELSIF TG_TABLE_NAME='tasks' THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_planning_pending(NEW.owner_id,NEW.routine_id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_planning_pending(OLD.owner_id,OLD.routine_id); END IF;
 ELSIF TG_TABLE_NAME='routines' THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_planning_weekdays(NEW.owner_id,NEW.id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_planning_weekdays(OLD.owner_id,OLD.id); END IF;
 ELSIF TG_TABLE_NAME='routine_weekdays' THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_planning_weekdays(NEW.owner_id,NEW.routine_id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_planning_weekdays(OLD.owner_id,OLD.routine_id); END IF;
 ELSIF TG_TABLE_NAME='task_dependencies' AND TG_OP<>'DELETE' THEN
  WITH RECURSIVE walk(node) AS (SELECT NEW.prerequisite_id UNION SELECT d.prerequisite_id FROM walk w JOIN lp2.task_dependencies d ON d.owner_id=NEW.owner_id AND d.task_id=w.node)
  SELECT EXISTS(SELECT 1 FROM walk WHERE node=NEW.task_id) INTO bad;
  IF bad THEN RAISE EXCEPTION 'LP2 task dependency cycle' USING ERRCODE='23514'; END IF;
 END IF; RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS planning_rules ON lp2.routines; CREATE CONSTRAINT TRIGGER planning_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.routines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_planning_rules();
DROP TRIGGER IF EXISTS planning_rules ON lp2.routine_weekdays; CREATE CONSTRAINT TRIGGER planning_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.routine_weekdays DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_planning_rules();
DROP TRIGGER IF EXISTS planning_rules ON lp2.tasks; CREATE CONSTRAINT TRIGGER planning_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.tasks DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_planning_rules();
DROP TRIGGER IF EXISTS planning_rules ON lp2.records; CREATE CONSTRAINT TRIGGER planning_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_planning_rules();
DROP TRIGGER IF EXISTS planning_rules ON lp2.task_dependencies; CREATE CONSTRAINT TRIGGER planning_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.task_dependencies DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_planning_rules();


CREATE TABLE IF NOT EXISTS lp2.goals(owner_id text NOT NULL,id uuid NOT NULL,title text NOT NULL CHECK(length(title) BETWEEN 1 AND 500 AND title=btrim(title)),note text NOT NULL CHECK(length(note)<=10000),goal_kind text NOT NULL CHECK(goal_kind IN ('achievement','maintenance','protection')),state text NOT NULL CHECK(state IN ('active','paused','achieved')),achieved_on date CHECK(achieved_on BETWEEN '1980-01-01' AND '2199-12-31'),target_on date CHECK(target_on BETWEEN '1980-01-01' AND '2199-12-31'),measure_unit text CHECK(length(measure_unit) BETWEEN 1 AND 40 AND measure_unit=btrim(measure_unit)),target_quantity numeric CHECK(target_quantity>0 AND target_quantity<=1000000000 AND target_quantity=round(target_quantity,6)),CHECK(state='achieved' OR achieved_on IS NULL),CHECK(target_quantity IS NULL OR measure_unit IS NOT NULL),PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.goal_progress(owner_id text NOT NULL,id uuid NOT NULL,goal_id uuid NOT NULL,recorded_on date CHECK(recorded_on BETWEEN '1980-01-01' AND '2199-12-31') NOT NULL,value numeric CHECK(value>=0 AND value<=1000000000 AND value=round(value,6)) NOT NULL,unit text CHECK(length(unit) BETWEEN 1 AND 40 AND unit=btrim(unit)) NOT NULL,note text NOT NULL CHECK(length(note)<=10000),FOREIGN KEY(owner_id,goal_id) REFERENCES lp2.goals(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.goal_milestones(owner_id text NOT NULL,id uuid NOT NULL,goal_id uuid NOT NULL,title text NOT NULL CHECK(length(title) BETWEEN 1 AND 500 AND title=btrim(title)),note text NOT NULL CHECK(length(note)<=10000),target_on date CHECK(target_on BETWEEN '1980-01-01' AND '2199-12-31'),state text NOT NULL CHECK(state IN ('open','reached')),reached_on date CHECK(reached_on BETWEEN '1980-01-01' AND '2199-12-31'),CHECK(state='reached' OR reached_on IS NULL),FOREIGN KEY(owner_id,goal_id) REFERENCES lp2.goals(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.goal_task_links(owner_id text NOT NULL,goal_id uuid NOT NULL,task_id uuid NOT NULL,PRIMARY KEY(owner_id,goal_id,task_id),FOREIGN KEY(owner_id,goal_id) REFERENCES lp2.goals(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,task_id) REFERENCES lp2.tasks(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.procedures(owner_id text NOT NULL,id uuid NOT NULL,title text NOT NULL CHECK(length(title) BETWEEN 1 AND 500 AND title=btrim(title)),note text NOT NULL CHECK(length(note)<=10000),reference text CHECK(length(reference) BETWEEN 1 AND 200 AND reference=btrim(reference)),state text NOT NULL CHECK(state IN ('preparing','submitted','waiting','completed')),submitted_on date CHECK(submitted_on BETWEEN '1980-01-01' AND '2199-12-31'),completed_on date CHECK(completed_on BETWEEN '1980-01-01' AND '2199-12-31'),CHECK(state='completed' OR completed_on IS NULL),CHECK(submitted_on IS NULL OR completed_on IS NULL OR submitted_on<=completed_on),PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.procedure_steps(owner_id text NOT NULL,id uuid NOT NULL,procedure_id uuid NOT NULL,title text NOT NULL CHECK(length(title) BETWEEN 1 AND 500 AND title=btrim(title)),note text NOT NULL CHECK(length(note)<=10000),position integer NOT NULL CHECK(position BETWEEN 0 AND 1000000),state text NOT NULL CHECK(state IN ('pending','done')),done_on date CHECK(done_on BETWEEN '1980-01-01' AND '2199-12-31'),task_id uuid,CHECK(state='done' OR done_on IS NULL),FOREIGN KEY(owner_id,procedure_id) REFERENCES lp2.procedures(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,task_id) REFERENCES lp2.tasks(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.procedure_deadlines(owner_id text NOT NULL,procedure_id uuid NOT NULL,kind text NOT NULL CHECK(kind IN ('date','instant','unknown')),due_on date CHECK(due_on BETWEEN '1980-01-01' AND '2199-12-31'),due_at timestamptz CHECK(extract(epoch FROM due_at)%60=0 AND due_at>=timestamptz '1980-01-01T00:00:00.000Z' AND due_at<=timestamptz '2200-01-01T00:00:00.000Z'),timezone text CHECK(timezone ~ '^[A-Za-z][A-Za-z0-9_+/-]{0,63}$'),PRIMARY KEY(owner_id,procedure_id),FOREIGN KEY(owner_id,procedure_id) REFERENCES lp2.procedures(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,CHECK((kind='date' AND due_on IS NOT NULL AND due_at IS NULL AND timezone IS NULL) OR (kind='instant' AND due_on IS NULL AND due_at IS NOT NULL AND timezone IS NOT NULL) OR (kind='unknown' AND due_on IS NULL AND due_at IS NULL AND timezone IS NULL)));
CREATE INDEX IF NOT EXISTS lp2_goal_progress_parent_idx ON lp2.goal_progress(owner_id,goal_id,id);
CREATE INDEX IF NOT EXISTS lp2_goal_progress_latest_idx ON lp2.goal_progress(owner_id,goal_id,unit,recorded_on DESC,id DESC);
CREATE INDEX IF NOT EXISTS lp2_goal_milestone_parent_idx ON lp2.goal_milestones(owner_id,goal_id,id);
CREATE INDEX IF NOT EXISTS lp2_procedure_step_parent_idx ON lp2.procedure_steps(owner_id,procedure_id,position,id);
CREATE INDEX IF NOT EXISTS lp2_goal_task_target_idx ON lp2.goal_task_links(owner_id,task_id);
CREATE INDEX IF NOT EXISTS lp2_procedure_step_task_idx ON lp2.procedure_steps(owner_id,task_id);
CREATE OR REPLACE FUNCTION lp2.check_advanced_parent_membership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.owner_id IS DISTINCT FROM OLD.owner_id OR NEW.id IS DISTINCT FROM OLD.id THEN RAISE EXCEPTION 'LP2 advanced child identity is immutable' USING ERRCODE='23514'; END IF;
 IF TG_TABLE_NAME IN ('goal_progress','goal_milestones') THEN
  IF NEW.goal_id IS DISTINCT FROM OLD.goal_id THEN RAISE EXCEPTION 'LP2 advanced child parent is immutable' USING ERRCODE='23514'; END IF;
 ELSIF TG_TABLE_NAME='procedure_steps' THEN
  IF NEW.procedure_id IS DISTINCT FROM OLD.procedure_id THEN RAISE EXCEPTION 'LP2 advanced child parent is immutable' USING ERRCODE='23514'; END IF;
 END IF; RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS advanced_parent_membership ON lp2.goal_progress; CREATE TRIGGER advanced_parent_membership BEFORE UPDATE ON lp2.goal_progress FOR EACH ROW EXECUTE FUNCTION lp2.check_advanced_parent_membership();
DROP TRIGGER IF EXISTS advanced_parent_membership ON lp2.goal_milestones; CREATE TRIGGER advanced_parent_membership BEFORE UPDATE ON lp2.goal_milestones FOR EACH ROW EXECUTE FUNCTION lp2.check_advanced_parent_membership();
DROP TRIGGER IF EXISTS advanced_parent_membership ON lp2.procedure_steps; CREATE TRIGGER advanced_parent_membership BEFORE UPDATE ON lp2.procedure_steps FOR EACH ROW EXECUTE FUNCTION lp2.check_advanced_parent_membership();


CREATE TABLE IF NOT EXISTS lp2.sleep_observations (
 owner_id text NOT NULL,id uuid NOT NULL,sleep_date date NOT NULL CHECK(sleep_date BETWEEN '1980-01-01' AND '2199-12-31'),timezone text NOT NULL,
 sleep_minutes integer CHECK(sleep_minutes BETWEEN 0 AND 1440),quality smallint CHECK(quality BETWEEN 1 AND 5),note text CHECK(length(note)<=2000),bed_activity_id uuid,
 PRIMARY KEY(owner_id,id),UNIQUE(owner_id,bed_activity_id),
 FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,bed_activity_id) REFERENCES lp2.activities(owner_id,id) ON DELETE RESTRICT,
 CHECK(sleep_minutes IS NOT NULL OR quality IS NOT NULL OR bed_activity_id IS NOT NULL));
CREATE TABLE IF NOT EXISTS lp2.health_measurements (
 owner_id text NOT NULL,id uuid NOT NULL,measured_on date NOT NULL CHECK(measured_on BETWEEN '1980-01-01' AND '2199-12-31'),measured_at timestamptz,timezone text NOT NULL,
 metric text NOT NULL,value numeric NOT NULL CHECK(value=round(value,3)),unit text NOT NULL,method text NOT NULL CHECK(method IN ('manual','file','synthetic','device')),
 source_label text CHECK(length(source_label)<=200),note text CHECK(length(note)<=2000),PRIMARY KEY(owner_id,id),
 FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 CHECK((metric='body_weight' AND unit='kg' AND value>0 AND value<=1000)
 OR (metric='body_temperature' AND unit='celsius' AND value>0 AND value<=100)
 OR (metric='resting_heart_rate' AND unit='bpm' AND value>0 AND value<=500 AND value=trunc(value))
 OR (metric='condition' AND unit='score_1_5' AND value BETWEEN 1 AND 5 AND value=trunc(value))),
 CHECK(measured_at IS NULL OR (measured_at>=timestamptz '1980-01-01T00:00:00.000Z' AND measured_at<=timestamptz '2200-01-01T00:00:00.000Z' AND extract(epoch FROM measured_at)%60=0)));
CREATE INDEX IF NOT EXISTS sleep_observations_date_idx ON lp2.sleep_observations(owner_id,sleep_date,id);
CREATE INDEX IF NOT EXISTS health_measurements_date_idx ON lp2.health_measurements(owner_id,measured_on,id);
CREATE INDEX IF NOT EXISTS health_measurements_metric_idx ON lp2.health_measurements(owner_id,metric,measured_on,id);
CREATE OR REPLACE FUNCTION lp2.check_sleep_row(scope text,key uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM lp2.sleep_observations s JOIN lp2.records sr ON sr.owner_id=s.owner_id AND sr.id=s.id
 LEFT JOIN lp2.activities a ON a.owner_id=s.owner_id AND a.id=s.bed_activity_id
 LEFT JOIN lp2.records ar ON ar.owner_id=a.owner_id AND ar.id=a.id
 WHERE s.owner_id=scope AND s.id=key AND (
 NOT EXISTS(SELECT 1 FROM lp2.domain_assignments d WHERE d.owner_id=s.owner_id AND d.record_id=s.id AND d.domain='sleep' AND d.confirmed)
 OR (s.bed_activity_id IS NOT NULL AND (a.activity_kind<>'bed_interval' OR a.time_kind<>'interval' OR a.timezone<>s.timezone
 OR (a.end_at AT TIME ZONE s.timezone)::date<>s.sleep_date
 OR (sr.status='cancelled' AND ar.status='active')
 OR NOT EXISTS(SELECT 1 FROM lp2.domain_assignments d WHERE d.owner_id=a.owner_id AND d.record_id=a.id AND d.domain='sleep' AND d.confirmed))))) THEN
 RAISE EXCEPTION 'LP2 sleep bed invariant' USING ERRCODE='23514'; END IF;
 END $$;
CREATE OR REPLACE FUNCTION lp2.check_measurement_row(scope text,key uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM lp2.health_measurements h WHERE h.owner_id=scope AND h.id=key AND h.measured_at IS NOT NULL AND (h.measured_at AT TIME ZONE h.timezone)::date<>h.measured_on) THEN
 RAISE EXCEPTION 'LP2 measurement date invariant' USING ERRCODE='23514'; END IF;
 END $$;
CREATE OR REPLACE FUNCTION lp2.check_health_relations() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE scope text; key uuid; affected uuid; old_key uuid; BEGIN
 scope:=CASE WHEN TG_OP='DELETE' THEN OLD.owner_id ELSE NEW.owner_id END;
 IF TG_TABLE_NAME='domain_assignments' THEN key:=CASE WHEN TG_OP='DELETE' THEN OLD.record_id ELSE NEW.record_id END;
 ELSE key:=CASE WHEN TG_OP='DELETE' THEN OLD.id ELSE NEW.id END; END IF;
 IF TG_TABLE_NAME='health_measurements' THEN PERFORM lp2.check_measurement_row(scope,key);
 ELSIF TG_TABLE_NAME='sleep_observations' THEN PERFORM lp2.check_sleep_row(scope,key);
 ELSE
 -- Both lookups use the same-owner primary/unique indexes; never scan an owner's entire history.
 FOR affected IN SELECT id FROM lp2.sleep_observations WHERE owner_id=scope AND (id=key OR bed_activity_id=key)
 LOOP PERFORM lp2.check_sleep_row(scope,affected); END LOOP;
 END IF;
 IF TG_OP='UPDATE' THEN
 IF TG_TABLE_NAME='domain_assignments' THEN old_key:=OLD.record_id; ELSE old_key:=OLD.id; END IF;
 IF OLD.owner_id IS DISTINCT FROM scope OR old_key IS DISTINCT FROM key THEN
 FOR affected IN SELECT id FROM lp2.sleep_observations WHERE owner_id=OLD.owner_id AND (id=old_key OR bed_activity_id=old_key)
 LOOP PERFORM lp2.check_sleep_row(OLD.owner_id,affected); END LOOP;
 END IF; END IF;
 RETURN NULL; END $$;
DROP TRIGGER IF EXISTS health_relations ON lp2.sleep_observations;
CREATE CONSTRAINT TRIGGER health_relations AFTER INSERT OR UPDATE OR DELETE ON lp2.sleep_observations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_health_relations();
DROP TRIGGER IF EXISTS health_relations ON lp2.health_measurements;
CREATE CONSTRAINT TRIGGER health_relations AFTER INSERT OR UPDATE OR DELETE ON lp2.health_measurements DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_health_relations();
DROP TRIGGER IF EXISTS health_relations ON lp2.activities;
CREATE CONSTRAINT TRIGGER health_relations AFTER INSERT OR UPDATE OR DELETE ON lp2.activities DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_health_relations();
DROP TRIGGER IF EXISTS health_relations ON lp2.domain_assignments;
CREATE CONSTRAINT TRIGGER health_relations AFTER INSERT OR UPDATE OR DELETE ON lp2.domain_assignments DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_health_relations();
DROP TRIGGER IF EXISTS health_relations ON lp2.records;
CREATE CONSTRAINT TRIGGER health_relations AFTER INSERT OR UPDATE OR DELETE ON lp2.records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_health_relations();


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
DROP TRIGGER IF EXISTS exercise_invariant ON lp2.exercise_menus;
CREATE CONSTRAINT TRIGGER exercise_invariant AFTER INSERT OR UPDATE OR DELETE ON lp2.exercise_menus
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_exercise_trigger();
DROP TRIGGER IF EXISTS exercise_invariant ON lp2.exercise_menu_items;
CREATE CONSTRAINT TRIGGER exercise_invariant AFTER INSERT OR UPDATE OR DELETE ON lp2.exercise_menu_items
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_exercise_trigger();
DROP TRIGGER IF EXISTS exercise_invariant ON lp2.exercise_entries;
CREATE CONSTRAINT TRIGGER exercise_invariant AFTER INSERT OR UPDATE OR DELETE ON lp2.exercise_entries
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_exercise_trigger();
DROP TRIGGER IF EXISTS exercise_invariant ON lp2.exercise_entry_items;
CREATE CONSTRAINT TRIGGER exercise_invariant AFTER INSERT OR UPDATE OR DELETE ON lp2.exercise_entry_items
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_exercise_trigger();
DROP TRIGGER IF EXISTS exercise_invariant ON lp2.records;
CREATE CONSTRAINT TRIGGER exercise_invariant AFTER INSERT OR UPDATE OR DELETE ON lp2.records
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_exercise_trigger();
DROP TRIGGER IF EXISTS exercise_invariant ON lp2.schedules;
CREATE CONSTRAINT TRIGGER exercise_invariant AFTER INSERT OR UPDATE OR DELETE ON lp2.schedules
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_exercise_trigger();
DROP TRIGGER IF EXISTS exercise_invariant ON lp2.activities;
CREATE CONSTRAINT TRIGGER exercise_invariant AFTER INSERT OR UPDATE OR DELETE ON lp2.activities
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_exercise_trigger();
DROP TRIGGER IF EXISTS exercise_invariant ON lp2.domain_assignments;
CREATE CONSTRAINT TRIGGER exercise_invariant AFTER INSERT OR UPDATE OR DELETE ON lp2.domain_assignments
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_exercise_trigger();
DROP TRIGGER IF EXISTS exercise_invariant ON lp2.schedule_activity_links;
CREATE CONSTRAINT TRIGGER exercise_invariant AFTER INSERT OR UPDATE OR DELETE ON lp2.schedule_activity_links
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_exercise_trigger();


CREATE TABLE IF NOT EXISTS lp2.work_sessions(owner_id text NOT NULL,id uuid NOT NULL,activity_id uuid NOT NULL,project_id uuid,task_id uuid,content text NOT NULL CHECK(length(content) BETWEEN 1 AND 10000 AND content=btrim(content)),result_note text CHECK(length(result_note)<=10000),FOREIGN KEY(owner_id,activity_id) REFERENCES lp2.activities(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,project_id) REFERENCES lp2.contexts(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,task_id) REFERENCES lp2.tasks(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.learning_materials(owner_id text NOT NULL,id uuid NOT NULL,title text NOT NULL CHECK(length(title) BETWEEN 1 AND 500 AND title=btrim(title)),url text CHECK(length(url)<=2000 AND url ~ '^https?://'),note text CHECK(length(note)<=10000),unit_kind text NOT NULL CHECK(unit_kind IN ('page','chapter','session','custom','unknown')),unit_label text CHECK(length(unit_label) BETWEEN 1 AND 100 AND unit_label=btrim(unit_label)),total_quantity numeric CHECK(total_quantity>=0 AND total_quantity<=1000000000 AND total_quantity=round(total_quantity,6)),CHECK((unit_kind='unknown' AND unit_label IS NULL AND total_quantity IS NULL) OR (unit_kind='custom' AND unit_label IS NOT NULL) OR (unit_kind IN ('page','chapter','session') AND unit_label IS NULL)),PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.material_purchase_links(owner_id text NOT NULL,material_id uuid NOT NULL,purchase_line_id uuid NOT NULL,PRIMARY KEY(owner_id,material_id,purchase_line_id),FOREIGN KEY(owner_id,material_id) REFERENCES lp2.learning_materials(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,purchase_line_id) REFERENCES lp2.purchase_lines(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.learning_sessions(owner_id text NOT NULL,id uuid NOT NULL,activity_id uuid NOT NULL,material_id uuid,context_id uuid,task_id uuid,goal_id uuid,content text NOT NULL CHECK(length(content) BETWEEN 1 AND 10000 AND content=btrim(content)),understanding_note text CHECK(length(understanding_note)<=10000),
 material_revision integer CHECK(material_revision>0),material_title text CHECK(length(material_title) BETWEEN 1 AND 500),progress_unit_kind text CHECK(progress_unit_kind IN ('page','chapter','session','custom','unknown')),progress_unit_label text CHECK(length(progress_unit_label) BETWEEN 1 AND 100),progress_total numeric CHECK(progress_total>=0 AND progress_total<=1000000000 AND progress_total=round(progress_total,6)),progress_value numeric CHECK(progress_value>=0 AND progress_value<=1000000000 AND progress_value=round(progress_value,6)),
 FOREIGN KEY(owner_id,activity_id) REFERENCES lp2.activities(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,material_id) REFERENCES lp2.learning_materials(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,context_id) REFERENCES lp2.contexts(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,task_id) REFERENCES lp2.tasks(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,goal_id) REFERENCES lp2.goals(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 CHECK((material_id IS NULL AND material_revision IS NULL AND material_title IS NULL AND progress_unit_kind IS NULL AND progress_unit_label IS NULL AND progress_total IS NULL AND progress_value IS NULL)
 OR (material_id IS NOT NULL AND material_revision IS NOT NULL AND material_title IS NOT NULL AND progress_unit_kind IS NOT NULL
 AND ((progress_unit_kind='unknown' AND progress_unit_label IS NULL AND progress_total IS NULL AND progress_value IS NULL)
 OR (progress_unit_kind='custom' AND progress_unit_label IS NOT NULL) OR (progress_unit_kind IN ('page','chapter','session') AND progress_unit_label IS NULL))
 AND (progress_value IS NULL OR progress_total IS NULL OR progress_value<=progress_total))),PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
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
DROP TRIGGER IF EXISTS work_learning_relations ON lp2.work_sessions; CREATE CONSTRAINT TRIGGER work_learning_relations AFTER INSERT OR UPDATE OR DELETE ON lp2.work_sessions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_work_learning_relations();
DROP TRIGGER IF EXISTS work_learning_relations ON lp2.learning_sessions; CREATE CONSTRAINT TRIGGER work_learning_relations AFTER INSERT OR UPDATE OR DELETE ON lp2.learning_sessions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_work_learning_relations();
DROP TRIGGER IF EXISTS work_learning_relations ON lp2.activities; CREATE CONSTRAINT TRIGGER work_learning_relations AFTER INSERT OR UPDATE OR DELETE ON lp2.activities DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_work_learning_relations();
DROP TRIGGER IF EXISTS work_learning_relations ON lp2.contexts; CREATE CONSTRAINT TRIGGER work_learning_relations AFTER INSERT OR UPDATE OR DELETE ON lp2.contexts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_work_learning_relations();
DROP TRIGGER IF EXISTS work_learning_relations ON lp2.domain_assignments; CREATE CONSTRAINT TRIGGER work_learning_relations AFTER INSERT OR UPDATE OR DELETE ON lp2.domain_assignments DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_work_learning_relations();
DROP TRIGGER IF EXISTS work_learning_relations ON lp2.material_purchase_links; CREATE CONSTRAINT TRIGGER work_learning_relations AFTER INSERT OR UPDATE OR DELETE ON lp2.material_purchase_links DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_work_learning_relations();
DROP TRIGGER IF EXISTS work_learning_record_status ON lp2.records;
CREATE CONSTRAINT TRIGGER work_learning_record_status AFTER UPDATE ON lp2.records DEFERRABLE INITIALLY DEFERRED
 FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION lp2.check_work_learning_relations();


CREATE TABLE IF NOT EXISTS lp2.owned_items(owner_id text NOT NULL,id uuid NOT NULL,name text NOT NULL CHECK(length(name) BETWEEN 1 AND 500 AND name=btrim(name)),note text NOT NULL CHECK(length(note)<=10000),item_kind text NOT NULL CHECK(item_kind IN ('clothing','durable','other')),possession text NOT NULL CHECK(possession IN ('owned','stored','lent','disposed')),disposed_on date  CHECK(disposed_on BETWEEN '1980-01-01'::date AND '2199-12-31'::date),acquired_on date  CHECK(acquired_on BETWEEN '1980-01-01'::date AND '2199-12-31'::date),location text  CHECK(length(location) BETWEEN 1 AND 100 AND location=btrim(location)),purchase_line_id uuid,FOREIGN KEY(owner_id,purchase_line_id) REFERENCES lp2.purchase_lines(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,CHECK(possession='disposed' OR disposed_on IS NULL),CHECK(acquired_on IS NULL OR disposed_on IS NULL OR acquired_on<=disposed_on),PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.clothing_details(owner_id text NOT NULL,id uuid NOT NULL,category text  CHECK(length(category) BETWEEN 1 AND 100 AND category=btrim(category)),colors text  CHECK(length(colors) BETWEEN 1 AND 100 AND colors=btrim(colors)),size text  CHECK(length(size) BETWEEN 1 AND 100 AND size=btrim(size)),material text  CHECK(length(material) BETWEEN 1 AND 100 AND material=btrim(material)),purpose text  CHECK(length(purpose) BETWEEN 1 AND 100 AND purpose=btrim(purpose)),PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.owned_items(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.clothing_seasons(owner_id text NOT NULL,owned_item_id uuid NOT NULL,season text NOT NULL CHECK(season IN ('spring','summer','autumn','winter','all')),PRIMARY KEY(owner_id,owned_item_id,season),FOREIGN KEY(owner_id,owned_item_id) REFERENCES lp2.clothing_details(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.owned_item_images(owner_id text NOT NULL,owned_item_id uuid NOT NULL,position smallint NOT NULL CHECK(position BETWEEN 0 AND 9),url text NOT NULL CHECK(length(url)<=2048 AND url ~ '^https?://[^/[:space:]]+'),PRIMARY KEY(owner_id,owned_item_id,position),FOREIGN KEY(owner_id,owned_item_id) REFERENCES lp2.owned_items(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.outfits(owner_id text NOT NULL,id uuid NOT NULL,name text NOT NULL CHECK(length(name) BETWEEN 1 AND 500 AND name=btrim(name)),note text NOT NULL CHECK(length(note)<=10000),PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.outfit_items(owner_id text NOT NULL,outfit_id uuid NOT NULL,owned_item_id uuid NOT NULL,PRIMARY KEY(owner_id,outfit_id,owned_item_id),FOREIGN KEY(owner_id,outfit_id) REFERENCES lp2.outfits(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,owned_item_id) REFERENCES lp2.owned_items(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.wears(owner_id text NOT NULL,id uuid NOT NULL,worn_on date NOT NULL CHECK(worn_on BETWEEN '1980-01-01'::date AND '2199-12-31'::date),timezone text NOT NULL CHECK(timezone ~ '^[A-Za-z][A-Za-z0-9_+/-]{0,63}$'),note text NOT NULL CHECK(length(note)<=10000),outfit_id uuid,activity_id uuid,FOREIGN KEY(owner_id,outfit_id) REFERENCES lp2.outfits(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,activity_id) REFERENCES lp2.activities(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.wear_items(owner_id text NOT NULL,wear_id uuid NOT NULL,owned_item_id uuid NOT NULL,item_name text NOT NULL CHECK(length(item_name) BETWEEN 1 AND 500 AND item_name=btrim(item_name)),item_revision integer NOT NULL CHECK(item_revision BETWEEN 1 AND 2147483647),PRIMARY KEY(owner_id,wear_id,owned_item_id),FOREIGN KEY(owner_id,wear_id) REFERENCES lp2.wears(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,owned_item_id) REFERENCES lp2.owned_items(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.care_records(owner_id text NOT NULL,id uuid NOT NULL,owned_item_id uuid NOT NULL,kind text NOT NULL CHECK(kind IN ('wash','repair','cleaning','other')),performed_on date  CHECK(performed_on BETWEEN '1980-01-01'::date AND '2199-12-31'::date),timezone text NOT NULL CHECK(timezone ~ '^[A-Za-z][A-Za-z0-9_+/-]{0,63}$'),note text NOT NULL CHECK(length(note)<=10000),task_id uuid,activity_id uuid,transaction_id uuid,FOREIGN KEY(owner_id,owned_item_id) REFERENCES lp2.owned_items(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,task_id) REFERENCES lp2.tasks(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,activity_id) REFERENCES lp2.activities(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,transaction_id) REFERENCES lp2.transactions(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE INDEX IF NOT EXISTS lp2_outfit_item_target_idx ON lp2.outfit_items(owner_id,owned_item_id,outfit_id);
CREATE INDEX IF NOT EXISTS lp2_wear_item_target_idx ON lp2.wear_items(owner_id,owned_item_id,wear_id);
CREATE INDEX IF NOT EXISTS lp2_care_item_idx ON lp2.care_records(owner_id,owned_item_id,id);
CREATE INDEX IF NOT EXISTS lp2_owned_item_proof_idx ON lp2.owned_items(owner_id,purchase_line_id);
CREATE OR REPLACE FUNCTION lp2.check_wardrobe_item(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE kind text; live boolean; BEGIN
 SELECT t.item_kind,r.status='active' INTO kind,live FROM lp2.owned_items t JOIN lp2.records r USING(owner_id,id) WHERE t.owner_id=scope AND t.id=target;
 IF kind IS NULL THEN RETURN; END IF;
 IF (kind='clothing')<>EXISTS(SELECT 1 FROM lp2.clothing_details c WHERE c.owner_id=scope AND c.id=target) THEN RAISE EXCEPTION 'LP2 clothing extension shape invalid' USING ERRCODE='23514'; END IF;
 IF live AND kind='clothing' AND NOT EXISTS(SELECT 1 FROM lp2.domain_assignments d WHERE d.owner_id=scope AND d.record_id=target AND d.domain='wardrobe' AND d.confirmed) THEN RAISE EXCEPTION 'LP2 active clothing needs wardrobe domain' USING ERRCODE='23514'; END IF;
 IF live AND kind<>'clothing' AND EXISTS(SELECT 1 FROM lp2.outfit_items i JOIN lp2.records r ON r.owner_id=i.owner_id AND r.id=i.outfit_id WHERE i.owner_id=scope AND i.owned_item_id=target AND r.status='active') THEN RAISE EXCEPTION 'LP2 active outfit member must remain clothing' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.owned_items t JOIN lp2.purchase_lines l ON l.owner_id=t.owner_id AND l.id=t.purchase_line_id JOIN lp2.products p ON p.owner_id=l.owner_id AND p.id=l.product_id WHERE t.owner_id=scope AND t.id=target AND p.product_kind<>'durable') THEN RAISE EXCEPTION 'LP2 owned item proof must be durable purchase line' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.owned_item_images i WHERE i.owner_id=scope AND i.owned_item_id=target HAVING count(*)>0 AND max(position)<>count(*)-1) THEN RAISE EXCEPTION 'LP2 image order must be contiguous' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_wardrobe_outfit(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 IF (SELECT count(*) FROM lp2.outfit_items WHERE owner_id=scope AND outfit_id=target)>50 THEN RAISE EXCEPTION 'LP2 outfit member limit' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.outfit_items i JOIN lp2.records r ON r.owner_id=i.owner_id AND r.id=i.outfit_id JOIN lp2.owned_items t ON t.owner_id=i.owner_id AND t.id=i.owned_item_id JOIN lp2.records ir ON ir.owner_id=t.owner_id AND ir.id=t.id WHERE i.owner_id=scope AND i.outfit_id=target AND r.status='active' AND ir.status='active' AND t.item_kind<>'clothing') THEN RAISE EXCEPTION 'LP2 active outfit member must remain clothing' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_wardrobe_wear(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM lp2.wears WHERE owner_id=scope AND id=target) AND (SELECT count(*) FROM lp2.wear_items WHERE owner_id=scope AND wear_id=target) NOT BETWEEN 1 AND 50 THEN RAISE EXCEPTION 'LP2 wear snapshot member limit' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.wear_items i JOIN lp2.records r ON r.owner_id=i.owner_id AND r.id=i.owned_item_id WHERE i.owner_id=scope AND i.wear_id=target AND i.item_revision>r.revision) THEN RAISE EXCEPTION 'LP2 wear snapshot revision is in future' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_wardrobe_rules() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE scope text; BEGIN
 IF TG_OP='DELETE' THEN scope=OLD.owner_id; ELSE scope=NEW.owner_id; END IF;
 IF TG_TABLE_NAME='records' THEN
  IF TG_OP='DELETE' THEN RETURN NULL; END IF;
  IF NEW.record_type IN ('owned_item','outfit','wear','care') AND NEW.status NOT IN ('active','cancelled') THEN RAISE EXCEPTION 'LP2 wardrobe status invalid' USING ERRCODE='23514'; END IF;
  IF NEW.record_type='owned_item' THEN PERFORM lp2.check_wardrobe_item(scope,NEW.id); ELSIF NEW.record_type='outfit' THEN PERFORM lp2.check_wardrobe_outfit(scope,NEW.id); ELSIF NEW.record_type='wear' THEN PERFORM lp2.check_wardrobe_wear(scope,NEW.id); END IF;
 ELSIF TG_TABLE_NAME IN ('owned_items','clothing_details') THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_wardrobe_item(NEW.owner_id,NEW.id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_wardrobe_item(OLD.owner_id,OLD.id); END IF;
 ELSIF TG_TABLE_NAME='domain_assignments' THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_wardrobe_item(NEW.owner_id,NEW.record_id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_wardrobe_item(OLD.owner_id,OLD.record_id); END IF;
 ELSIF TG_TABLE_NAME='owned_item_images' THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_wardrobe_item(NEW.owner_id,NEW.owned_item_id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_wardrobe_item(OLD.owner_id,OLD.owned_item_id); END IF;
 ELSIF TG_TABLE_NAME='outfit_items' THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_wardrobe_outfit(NEW.owner_id,NEW.outfit_id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_wardrobe_outfit(OLD.owner_id,OLD.outfit_id); END IF;
 ELSIF TG_TABLE_NAME='outfits' THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_wardrobe_outfit(NEW.owner_id,NEW.id); END IF;
 ELSIF TG_TABLE_NAME='wear_items' THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_wardrobe_wear(NEW.owner_id,NEW.wear_id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_wardrobe_wear(OLD.owner_id,OLD.wear_id); END IF;
 ELSIF TG_TABLE_NAME='wears' AND TG_OP<>'DELETE' THEN
  PERFORM lp2.check_wardrobe_wear(scope,NEW.id);
 END IF; RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS wardrobe_rules ON lp2.records; CREATE CONSTRAINT TRIGGER wardrobe_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_wardrobe_rules();
DROP TRIGGER IF EXISTS wardrobe_rules ON lp2.owned_items; CREATE CONSTRAINT TRIGGER wardrobe_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.owned_items DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_wardrobe_rules();
DROP TRIGGER IF EXISTS wardrobe_rules ON lp2.clothing_details; CREATE CONSTRAINT TRIGGER wardrobe_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.clothing_details DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_wardrobe_rules();
DROP TRIGGER IF EXISTS wardrobe_rules ON lp2.owned_item_images; CREATE CONSTRAINT TRIGGER wardrobe_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.owned_item_images DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_wardrobe_rules();
DROP TRIGGER IF EXISTS wardrobe_rules ON lp2.domain_assignments; CREATE CONSTRAINT TRIGGER wardrobe_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.domain_assignments DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_wardrobe_rules();
DROP TRIGGER IF EXISTS wardrobe_rules ON lp2.outfits; CREATE CONSTRAINT TRIGGER wardrobe_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.outfits DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_wardrobe_rules();
DROP TRIGGER IF EXISTS wardrobe_rules ON lp2.outfit_items; CREATE CONSTRAINT TRIGGER wardrobe_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.outfit_items DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_wardrobe_rules();
DROP TRIGGER IF EXISTS wardrobe_rules ON lp2.wears; CREATE CONSTRAINT TRIGGER wardrobe_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.wears DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_wardrobe_rules();
DROP TRIGGER IF EXISTS wardrobe_rules ON lp2.wear_items; CREATE CONSTRAINT TRIGGER wardrobe_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.wear_items DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_wardrobe_rules();
DROP TRIGGER IF EXISTS wardrobe_rules ON lp2.care_records; CREATE CONSTRAINT TRIGGER wardrobe_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.care_records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_wardrobe_rules();
CREATE OR REPLACE FUNCTION lp2.immutable_wear_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'LP2 wear snapshots require explicit replacement' USING ERRCODE='23514'; END $$;
DROP TRIGGER IF EXISTS immutable_snapshot ON lp2.wear_items;
CREATE TRIGGER immutable_snapshot BEFORE UPDATE ON lp2.wear_items FOR EACH ROW EXECUTE FUNCTION lp2.immutable_wear_snapshot();


CREATE TABLE IF NOT EXISTS lp2.household_chores(owner_id text NOT NULL,id uuid NOT NULL,name text NOT NULL CHECK(length(name) BETWEEN 1 AND 500 AND name=btrim(name,U&'\0009\000a\000b\000c\000d\0020\00a0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200a\2028\2029\202f\205f\3000\feff')),note text NOT NULL DEFAULT '' CHECK(length(note)<=10000),location text CHECK(length(location) BETWEEN 1 AND 100 AND location=btrim(location,U&'\0009\000a\000b\000c\000d\0020\00a0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200a\2028\2029\202f\205f\3000\feff')),current_routine_id uuid,PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.household_chore_routines(owner_id text NOT NULL,chore_id uuid NOT NULL,routine_id uuid NOT NULL,PRIMARY KEY(owner_id,chore_id,routine_id),UNIQUE(owner_id,routine_id),FOREIGN KEY(owner_id,chore_id) REFERENCES lp2.household_chores(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,routine_id) REFERENCES lp2.routines(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conname='lp2_household_current_routine_fk' AND conrelid='lp2.household_chores'::regclass) THEN
 ALTER TABLE lp2.household_chores ADD CONSTRAINT lp2_household_current_routine_fk FOREIGN KEY(owner_id,id,current_routine_id) REFERENCES lp2.household_chore_routines(owner_id,chore_id,routine_id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED; END IF; END $$;
CREATE TABLE IF NOT EXISTS lp2.household_task_links(owner_id text NOT NULL,chore_id uuid NOT NULL,task_id uuid NOT NULL,PRIMARY KEY(owner_id,task_id),UNIQUE(owner_id,chore_id,task_id),FOREIGN KEY(owner_id,chore_id) REFERENCES lp2.household_chores(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,task_id) REFERENCES lp2.tasks(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.household_product_links(owner_id text NOT NULL,chore_id uuid NOT NULL,product_id uuid NOT NULL,PRIMARY KEY(owner_id,chore_id,product_id),FOREIGN KEY(owner_id,chore_id) REFERENCES lp2.household_chores(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,product_id) REFERENCES lp2.products(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.household_task_product_links(owner_id text NOT NULL,task_id uuid NOT NULL,product_id uuid NOT NULL,PRIMARY KEY(owner_id,task_id,product_id),FOREIGN KEY(owner_id,task_id) REFERENCES lp2.tasks(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,product_id) REFERENCES lp2.products(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE INDEX IF NOT EXISTS lp2_household_location_idx ON lp2.household_chores(owner_id,location);
CREATE INDEX IF NOT EXISTS lp2_household_current_routine_idx ON lp2.household_chores(owner_id,current_routine_id);
CREATE INDEX IF NOT EXISTS lp2_household_product_target_idx ON lp2.household_product_links(owner_id,product_id);
CREATE INDEX IF NOT EXISTS lp2_household_task_product_target_idx ON lp2.household_task_product_links(owner_id,product_id);
CREATE OR REPLACE FUNCTION lp2.check_household_task(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF target IS NULL THEN RETURN; END IF;
 IF EXISTS(SELECT 1 FROM lp2.household_task_links l JOIN lp2.tasks t ON t.owner_id=l.owner_id AND t.id=l.task_id WHERE l.owner_id=scope AND l.task_id=target AND t.routine_id IS NOT NULL) THEN RAISE EXCEPTION 'LP2 household invariant: scheduled task cannot have standalone membership' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.household_task_product_links p WHERE p.owner_id=scope AND p.task_id=target) THEN
  IF NOT EXISTS(SELECT 1 FROM lp2.household_task_links l WHERE l.owner_id=scope AND l.task_id=target)
   AND NOT EXISTS(SELECT 1 FROM lp2.tasks t JOIN lp2.household_chore_routines a ON a.owner_id=t.owner_id AND a.routine_id=t.routine_id WHERE t.owner_id=scope AND t.id=target) THEN RAISE EXCEPTION 'LP2 household invariant: performance product needs household membership' USING ERRCODE='23514'; END IF;
  IF (SELECT count(*) FROM lp2.household_task_product_links WHERE owner_id=scope AND task_id=target)>100 THEN RAISE EXCEPTION 'LP2 household invariant: performance product limit' USING ERRCODE='23514'; END IF;
  IF EXISTS(SELECT 1 FROM lp2.household_task_product_links l JOIN lp2.products p ON p.owner_id=l.owner_id AND p.id=l.product_id WHERE l.owner_id=scope AND l.task_id=target AND p.product_kind='durable') THEN RAISE EXCEPTION 'LP2 household invariant: durable product is not a consumable' USING ERRCODE='23514'; END IF;
 END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_household_chore(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF (SELECT count(*) FROM lp2.household_product_links WHERE owner_id=scope AND chore_id=target)>100 THEN RAISE EXCEPTION 'LP2 household invariant: default product limit' USING ERRCODE='23514'; END IF;
 IF (SELECT count(*) FROM lp2.household_chore_routines WHERE owner_id=scope AND chore_id=target)>100 THEN RAISE EXCEPTION 'LP2 household invariant: routine association limit' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.household_product_links l JOIN lp2.products p ON p.owner_id=l.owner_id AND p.id=l.product_id WHERE l.owner_id=scope AND l.chore_id=target AND p.product_kind='durable') THEN RAISE EXCEPTION 'LP2 household invariant: durable product is not a consumable' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_household_product(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM lp2.products p WHERE p.owner_id=scope AND p.id=target AND p.product_kind='durable'
  AND (EXISTS(SELECT 1 FROM lp2.household_product_links l WHERE l.owner_id=scope AND l.product_id=target) OR EXISTS(SELECT 1 FROM lp2.household_task_product_links l WHERE l.owner_id=scope AND l.product_id=target))) THEN RAISE EXCEPTION 'LP2 household invariant: durable product is not a consumable' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_household_rules() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_TABLE_NAME IN ('household_task_links','household_task_product_links') THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_household_task(NEW.owner_id,NEW.task_id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_household_task(OLD.owner_id,OLD.task_id); END IF;
 ELSIF TG_TABLE_NAME IN ('household_product_links','household_chore_routines') THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_household_chore(NEW.owner_id,NEW.chore_id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_household_chore(OLD.owner_id,OLD.chore_id); END IF;
 ELSIF TG_TABLE_NAME='tasks' THEN
  PERFORM lp2.check_household_task(NEW.owner_id,NEW.id); PERFORM lp2.check_household_task(OLD.owner_id,OLD.id);
 ELSIF TG_TABLE_NAME='products' THEN
  PERFORM lp2.check_household_product(NEW.owner_id,NEW.id);
 END IF; RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS household_rules ON lp2.household_task_links; CREATE CONSTRAINT TRIGGER household_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.household_task_links DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_household_rules();
DROP TRIGGER IF EXISTS household_rules ON lp2.household_task_product_links; CREATE CONSTRAINT TRIGGER household_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.household_task_product_links DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_household_rules();
DROP TRIGGER IF EXISTS household_rules ON lp2.household_product_links; CREATE CONSTRAINT TRIGGER household_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.household_product_links DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_household_rules();
DROP TRIGGER IF EXISTS household_rules ON lp2.household_chore_routines; CREATE CONSTRAINT TRIGGER household_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.household_chore_routines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_household_rules();
DROP TRIGGER IF EXISTS household_rules ON lp2.tasks;
CREATE CONSTRAINT TRIGGER household_rules AFTER UPDATE ON lp2.tasks DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.routine_id IS DISTINCT FROM NEW.routine_id OR OLD.id IS DISTINCT FROM NEW.id OR OLD.owner_id IS DISTINCT FROM NEW.owner_id) EXECUTE FUNCTION lp2.check_household_rules();
DROP TRIGGER IF EXISTS household_rules ON lp2.products;
CREATE CONSTRAINT TRIGGER household_rules AFTER UPDATE ON lp2.products DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.product_kind IS DISTINCT FROM NEW.product_kind) EXECUTE FUNCTION lp2.check_household_rules();
-- Routine associations and performance memberships are history: they are never rewritten or removed.
CREATE OR REPLACE FUNCTION lp2.immutable_household_history() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'LP2 household invariant: history is immutable' USING ERRCODE='23514'; END $$;
DROP TRIGGER IF EXISTS household_history_immutable ON lp2.household_chore_routines; CREATE TRIGGER household_history_immutable BEFORE UPDATE OR DELETE ON lp2.household_chore_routines FOR EACH ROW EXECUTE FUNCTION lp2.immutable_household_history();
DROP TRIGGER IF EXISTS household_history_immutable ON lp2.household_task_links; CREATE TRIGGER household_history_immutable BEFORE UPDATE OR DELETE ON lp2.household_task_links FOR EACH ROW EXECUTE FUNCTION lp2.immutable_household_history();
DROP TRIGGER IF EXISTS household_history_immutable ON lp2.household_task_product_links; CREATE TRIGGER household_history_immutable BEFORE UPDATE OR DELETE ON lp2.household_task_product_links FOR EACH ROW EXECUTE FUNCTION lp2.immutable_household_history();


CREATE TABLE IF NOT EXISTS lp2.purchase_line_replacements(owner_id text NOT NULL,purchase_id uuid NOT NULL,old_line_id uuid NOT NULL,new_line_id uuid,
 PRIMARY KEY(owner_id,old_line_id),UNIQUE(owner_id,new_line_id),CHECK(old_line_id IS DISTINCT FROM new_line_id),
 FOREIGN KEY(owner_id,purchase_id) REFERENCES lp2.purchases(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,old_line_id) REFERENCES lp2.purchase_lines(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,new_line_id) REFERENCES lp2.purchase_lines(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE INDEX IF NOT EXISTS purchase_line_replacements_new_idx ON lp2.purchase_line_replacements(owner_id,new_line_id);
CREATE OR REPLACE FUNCTION lp2.check_purchase_replacement(scope text,line uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM lp2.purchase_line_replacements x JOIN lp2.purchase_lines o ON o.owner_id=x.owner_id AND o.id=x.old_line_id
 JOIN lp2.records r ON r.owner_id=o.owner_id AND r.id=o.id LEFT JOIN lp2.purchase_lines n ON n.owner_id=x.owner_id AND n.id=x.new_line_id
 WHERE x.owner_id=scope AND (x.old_line_id=line OR x.new_line_id=line)
 AND (o.purchase_id<>x.purchase_id OR r.status<>'cancelled' OR (x.new_line_id IS NOT NULL AND (n.id IS NULL OR n.purchase_id<>x.purchase_id)))) THEN
 RAISE EXCEPTION 'LP2 inventory invariant: purchase replacement ownership' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_purchase_replacements() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_TABLE_NAME='purchase_line_replacements' THEN PERFORM lp2.check_purchase_replacement(NEW.owner_id,NEW.old_line_id);
 ELSE
  PERFORM lp2.check_purchase_replacement(NEW.owner_id,NEW.id);
  IF TG_OP='UPDATE' AND OLD.id IS DISTINCT FROM NEW.id THEN PERFORM lp2.check_purchase_replacement(OLD.owner_id,OLD.id); END IF;
 END IF;
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS purchase_replacement_rules ON lp2.purchase_line_replacements;
CREATE CONSTRAINT TRIGGER purchase_replacement_rules AFTER INSERT ON lp2.purchase_line_replacements DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_purchase_replacements();
DROP TRIGGER IF EXISTS purchase_replacement_rules ON lp2.purchase_lines;
CREATE CONSTRAINT TRIGGER purchase_replacement_rules AFTER UPDATE ON lp2.purchase_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_purchase_replacements();
DROP TRIGGER IF EXISTS purchase_replacement_rules ON lp2.records;
CREATE CONSTRAINT TRIGGER purchase_replacement_rules AFTER UPDATE ON lp2.records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
 WHEN (NEW.record_type='purchase_line') EXECUTE FUNCTION lp2.check_purchase_replacements();
CREATE OR REPLACE FUNCTION lp2.purchase_replacement_history() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 RAISE EXCEPTION 'LP2 inventory invariant: purchase replacement history is immutable' USING ERRCODE='23514'; END $$;
DROP TRIGGER IF EXISTS purchase_replacement_history ON lp2.purchase_line_replacements;
CREATE TRIGGER purchase_replacement_history BEFORE UPDATE OR DELETE ON lp2.purchase_line_replacements FOR EACH ROW EXECUTE FUNCTION lp2.purchase_replacement_history();


CREATE TABLE IF NOT EXISTS lp2.inventory_states(owner_id text NOT NULL, id uuid NOT NULL, product_id uuid NOT NULL,
 tracking text NOT NULL CHECK(tracking IN ('tracked','catalog_only')), UNIQUE(owner_id,product_id), PRIMARY KEY(owner_id,id), FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,product_id) REFERENCES lp2.products(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.stock_observations(owner_id text NOT NULL, id uuid NOT NULL, product_id uuid NOT NULL,
 sequence integer NOT NULL CHECK(sequence>0), introduction_revision integer NOT NULL CHECK(introduction_revision>1),
 covered_through_revision integer NOT NULL CHECK(covered_through_revision=introduction_revision-1),
 value_kind text NOT NULL CHECK(value_kind IN ('exact','level','unknown')),
 quantity numeric CHECK(quantity>=0 AND quantity<=1000000000 AND quantity=round(quantity,6)),
 level text CHECK(level IN ('plenty','enough','low','none')),
 observed_on date CHECK(observed_on BETWEEN '1980-01-01' AND '2199-12-31'),
 CHECK((value_kind='exact')=(quantity IS NOT NULL)), CHECK((value_kind='level')=(level IS NOT NULL)),
 UNIQUE(owner_id,product_id,sequence), UNIQUE(owner_id,product_id,introduction_revision), PRIMARY KEY(owner_id,id), FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,product_id) REFERENCES lp2.products(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conname='lp2_stock_movement_anchor_fk' AND conrelid='lp2.stock_movements'::regclass) THEN
 ALTER TABLE lp2.stock_movements ADD CONSTRAINT lp2_stock_movement_anchor_fk FOREIGN KEY(owner_id,anchor_observation_id) REFERENCES lp2.stock_observations(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED; END IF; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS stock_movements_receipt_idx ON lp2.stock_movements(owner_id,purchase_line_id) WHERE purchase_line_id IS NOT NULL;
CREATE OR REPLACE FUNCTION lp2.check_inventory_product(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE kind text; states integer; state_tracking text; state_revision integer; state_status text; BEGIN
 IF target IS NULL THEN RETURN; END IF;
 SELECT product_kind INTO kind FROM lp2.products WHERE owner_id=scope AND id=target;
 IF NOT FOUND THEN RETURN; END IF;
 SELECT count(*) INTO states FROM lp2.inventory_states WHERE owner_id=scope AND product_id=target;
 IF kind='durable' THEN
  IF states>0 OR EXISTS(SELECT 1 FROM lp2.stock_observations WHERE owner_id=scope AND product_id=target)
   OR EXISTS(SELECT 1 FROM lp2.purchase_lines WHERE owner_id=scope AND product_id=target AND stock_effect='receive') THEN RAISE EXCEPTION 'LP2 inventory invariant: durable product has no stock' USING ERRCODE='23514'; END IF;
  RETURN;
 END IF;
 IF states<>1 THEN RAISE EXCEPTION 'LP2 inventory invariant: consumable product needs one state' USING ERRCODE='23514'; END IF;
 SELECT s.tracking,r.revision,r.status INTO state_tracking,state_revision,state_status FROM lp2.inventory_states s JOIN lp2.records r ON r.owner_id=s.owner_id AND r.id=s.id WHERE s.owner_id=scope AND s.product_id=target;
 IF state_status IS DISTINCT FROM 'active' THEN RAISE EXCEPTION 'LP2 inventory invariant: state is metadata and stays active' USING ERRCODE='23514'; END IF;
 IF state_tracking='catalog_only' AND (EXISTS(SELECT 1 FROM lp2.stock_movements WHERE owner_id=scope AND product_id=target)
  OR EXISTS(SELECT 1 FROM lp2.stock_observations WHERE owner_id=scope AND product_id=target)) THEN RAISE EXCEPTION 'LP2 inventory invariant: stock history requires tracking' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.stock_movements WHERE owner_id=scope AND product_id=target AND introduction_revision>state_revision)
  OR EXISTS(SELECT 1 FROM lp2.stock_observations WHERE owner_id=scope AND product_id=target AND introduction_revision>state_revision) THEN RAISE EXCEPTION 'LP2 inventory invariant: introduction after state revision' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM (SELECT sequence,introduction_revision,lag(introduction_revision) OVER (ORDER BY sequence) AS previous,row_number() OVER (ORDER BY sequence) AS ordinal
  FROM lp2.stock_observations WHERE owner_id=scope AND product_id=target) o WHERE o.previous>=o.introduction_revision OR o.sequence<>o.ordinal) THEN RAISE EXCEPTION 'LP2 inventory invariant: observation sequence' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.stock_observations o JOIN lp2.stock_movements m ON m.owner_id=o.owner_id AND m.product_id=o.product_id AND m.introduction_revision=o.introduction_revision
  WHERE o.owner_id=scope AND o.product_id=target) THEN RAISE EXCEPTION 'LP2 inventory invariant: movement and observation share a command' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.stock_movements m LEFT JOIN lp2.stock_observations a ON a.owner_id=m.owner_id AND a.id=m.anchor_observation_id
  WHERE m.owner_id=scope AND m.product_id=target AND m.anchor_observation_id IS NOT NULL
  AND (a.id IS NULL OR a.product_id<>m.product_id OR a.introduction_revision>=m.coverage_revision)) THEN RAISE EXCEPTION 'LP2 inventory invariant: anchor' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.stock_movements m LEFT JOIN lp2.stock_movements p ON p.owner_id=m.owner_id AND p.id=m.supersedes_id
  LEFT JOIN lp2.records pr ON pr.owner_id=p.owner_id AND pr.id=p.id
  WHERE m.owner_id=scope AND m.product_id=target AND m.supersedes_id IS NOT NULL AND (p.id IS NULL OR p.product_id<>m.product_id OR (p.purchase_line_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM lp2.purchase_line_replacements x WHERE x.owner_id=m.owner_id AND x.old_line_id=p.purchase_line_id AND x.new_line_id=m.purchase_line_id)) OR (p.purchase_line_id IS NOT NULL AND (p.position_kind<>m.position_kind OR p.anchor_observation_id IS DISTINCT FROM m.anchor_observation_id)) OR (p.purchase_line_id IS NULL AND m.purchase_line_id IS NOT NULL)
  OR p.introduction_revision>=m.introduction_revision OR p.coverage_revision<>m.coverage_revision OR pr.status IS DISTINCT FROM 'cancelled')) THEN RAISE EXCEPTION 'LP2 inventory invariant: lineage' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.stock_movements m JOIN lp2.records mr ON mr.owner_id=m.owner_id AND mr.id=m.id
  JOIN lp2.purchase_lines l ON l.owner_id=m.owner_id AND l.id=m.purchase_line_id JOIN lp2.records lr ON lr.owner_id=l.owner_id AND lr.id=l.id
  WHERE m.owner_id=scope AND m.product_id=target AND (l.product_id<>m.product_id OR l.stock_effect<>'receive' OR mr.status<>lr.status OR m.quantity IS DISTINCT FROM l.quantity)) THEN RAISE EXCEPTION 'LP2 inventory invariant: receipt' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.purchase_lines l WHERE l.owner_id=scope AND l.product_id=target AND l.stock_effect='receive'
  AND NOT EXISTS(SELECT 1 FROM lp2.stock_movements m WHERE m.owner_id=l.owner_id AND m.purchase_line_id=l.id)) THEN RAISE EXCEPTION 'LP2 inventory invariant: receive line without receipt' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.stock_movements m JOIN lp2.purchase_lines l ON l.owner_id=m.owner_id AND l.id=m.return_proof_line_id
  WHERE m.owner_id=scope AND m.product_id=target AND l.product_id<>m.product_id) THEN RAISE EXCEPTION 'LP2 inventory invariant: return proof product' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_inventory_rules() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target uuid; BEGIN
 IF TG_TABLE_NAME='records' THEN
  SELECT t.product_id INTO target FROM (SELECT product_id FROM lp2.inventory_states WHERE owner_id=NEW.owner_id AND id=NEW.id
   UNION ALL SELECT product_id FROM lp2.stock_movements WHERE owner_id=NEW.owner_id AND id=NEW.id
   UNION ALL SELECT product_id FROM lp2.stock_observations WHERE owner_id=NEW.owner_id AND id=NEW.id
   UNION ALL SELECT product_id FROM lp2.purchase_lines WHERE owner_id=NEW.owner_id AND id=NEW.id) t LIMIT 1;
  PERFORM lp2.check_inventory_product(NEW.owner_id,target);
 ELSIF TG_TABLE_NAME='products' THEN
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_inventory_product(NEW.owner_id,NEW.id); END IF;
 ELSE
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_inventory_product(NEW.owner_id,NEW.product_id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_inventory_product(OLD.owner_id,OLD.product_id); END IF;
 END IF; RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS inventory_rules ON lp2.inventory_states;
CREATE CONSTRAINT TRIGGER inventory_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.inventory_states DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_inventory_rules();
DROP TRIGGER IF EXISTS inventory_rules ON lp2.stock_observations;
CREATE CONSTRAINT TRIGGER inventory_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.stock_observations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_inventory_rules();
DROP TRIGGER IF EXISTS inventory_rules ON lp2.stock_movements;
CREATE CONSTRAINT TRIGGER inventory_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.stock_movements DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_inventory_rules();
DROP TRIGGER IF EXISTS inventory_rules ON lp2.purchase_lines;
CREATE CONSTRAINT TRIGGER inventory_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.purchase_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_inventory_rules();
DROP TRIGGER IF EXISTS inventory_rules ON lp2.products;
CREATE CONSTRAINT TRIGGER inventory_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.products DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_inventory_rules();
DROP TRIGGER IF EXISTS inventory_rules ON lp2.records;
CREATE CONSTRAINT TRIGGER inventory_rules AFTER UPDATE ON lp2.records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
 WHEN (NEW.record_type IN ('inventory_state','stock_movement','stock_observation','purchase_line') AND (OLD.status IS DISTINCT FROM NEW.status OR OLD.revision IS DISTINCT FROM NEW.revision))
 EXECUTE FUNCTION lp2.check_inventory_rules();
-- Movements are immutable instances (correction is cancel-and-replace); an observation keeps its identity,
-- sequence and frontier while its value and date change or it is cancelled; a state keeps its Product and never stops tracking.
CREATE OR REPLACE FUNCTION lp2.inventory_history_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'LP2 inventory invariant: history is immutable' USING ERRCODE='23514'; END IF;
 IF TG_TABLE_NAME='stock_movements' THEN RAISE EXCEPTION 'LP2 inventory invariant: movement instances are immutable' USING ERRCODE='23514';
 ELSIF TG_TABLE_NAME='stock_observations' THEN
  IF (NEW.owner_id,NEW.id,NEW.product_id,NEW.sequence,NEW.introduction_revision,NEW.covered_through_revision) IS DISTINCT FROM (OLD.owner_id,OLD.id,OLD.product_id,OLD.sequence,OLD.introduction_revision,OLD.covered_through_revision) THEN RAISE EXCEPTION 'LP2 inventory invariant: observation identity and frontier are immutable' USING ERRCODE='23514'; END IF;
 ELSIF (NEW.owner_id,NEW.id,NEW.product_id) IS DISTINCT FROM (OLD.owner_id,OLD.id,OLD.product_id) OR (OLD.tracking='tracked' AND NEW.tracking<>'tracked') THEN RAISE EXCEPTION 'LP2 inventory invariant: state identity and tracking' USING ERRCODE='23514';
 END IF; RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS inventory_history ON lp2.inventory_states;
CREATE TRIGGER inventory_history BEFORE UPDATE OR DELETE ON lp2.inventory_states FOR EACH ROW EXECUTE FUNCTION lp2.inventory_history_guard();
DROP TRIGGER IF EXISTS inventory_history ON lp2.stock_observations;
CREATE TRIGGER inventory_history BEFORE UPDATE OR DELETE ON lp2.stock_observations FOR EACH ROW EXECUTE FUNCTION lp2.inventory_history_guard();
DROP TRIGGER IF EXISTS inventory_history ON lp2.stock_movements;
CREATE TRIGGER inventory_history BEFORE UPDATE OR DELETE ON lp2.stock_movements FOR EACH ROW EXECUTE FUNCTION lp2.inventory_history_guard();
-- Write context: the static rules above admit any coherent past cohort, so a normal fact INSERT must also use the
-- state revision created (1) or raised in its own transaction. The context is a transaction-local setting keyed by
-- owner and state, never a stored journal; COMMIT and ROLLBACK end it. A validated empty-owner restore instead
-- enables trusted historical insertion for that owner only, within its transaction.
CREATE OR REPLACE FUNCTION lp2.mark_inventory_write_context() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE context jsonb; BEGIN
 IF coalesce(current_setting('lp2.inventory_restore_owner',true),'')=NEW.owner_id THEN RETURN NULL; END IF;
 IF TG_OP='UPDATE' THEN
  IF NEW.revision<OLD.revision THEN RAISE EXCEPTION 'LP2 inventory invariant: state revision never decreases' USING ERRCODE='23514'; END IF;
  IF NEW.revision=OLD.revision THEN RETURN NULL; END IF;
 ELSIF NEW.revision<>1 THEN RETURN NULL;
 END IF;
 context:=coalesce(nullif(current_setting('lp2.inventory_write_context',true),'')::jsonb,'{}'::jsonb);
 PERFORM set_config('lp2.inventory_write_context',(context||jsonb_build_object(NEW.owner_id,coalesce(context->NEW.owner_id,'{}'::jsonb)||jsonb_build_object(NEW.id::text,NEW.revision)))::text,true);
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS inventory_write_context ON lp2.records;
CREATE TRIGGER inventory_write_context AFTER INSERT OR UPDATE OF revision ON lp2.records FOR EACH ROW
 WHEN (NEW.record_type='inventory_state') EXECUTE FUNCTION lp2.mark_inventory_write_context();
CREATE OR REPLACE FUNCTION lp2.inventory_write_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE kind text; state_id uuid; state_revision integer; context integer; cancelled integer; BEGIN
 IF coalesce(current_setting('lp2.inventory_restore_owner',true),'')=NEW.owner_id THEN RETURN NEW; END IF;
 IF TG_TABLE_NAME='inventory_states' THEN
  -- A state starts at revision 1 in its creating transaction, before any fact of its Product.
  context:=(nullif(current_setting('lp2.inventory_write_context',true),'')::jsonb->NEW.owner_id->>NEW.id::text)::integer;
  IF context IS DISTINCT FROM 1 OR NOT EXISTS(SELECT 1 FROM lp2.records WHERE owner_id=NEW.owner_id AND id=NEW.id AND revision=1)
   OR (NOT EXISTS(SELECT 1 FROM lp2.inventory_states WHERE owner_id=NEW.owner_id AND product_id=NEW.product_id)
   AND (EXISTS(SELECT 1 FROM lp2.stock_movements WHERE owner_id=NEW.owner_id AND product_id=NEW.product_id)
   OR EXISTS(SELECT 1 FROM lp2.stock_observations WHERE owner_id=NEW.owner_id AND product_id=NEW.product_id))) THEN RAISE EXCEPTION 'LP2 inventory invariant: write context of a new state' USING ERRCODE='23514'; END IF;
  RETURN NEW;
 END IF;
 SELECT s.id,r.revision INTO state_id,state_revision FROM lp2.inventory_states s JOIN lp2.records r ON r.owner_id=s.owner_id AND r.id=s.id
  WHERE s.owner_id=NEW.owner_id AND s.product_id=NEW.product_id;
 IF state_id IS NULL THEN
  SELECT product_kind INTO kind FROM lp2.products WHERE owner_id=NEW.owner_id AND id=NEW.product_id;
  -- Durable stock has no state: the deferred product rules refuse it.
  IF kind='durable' THEN RETURN NEW; END IF;
 END IF;
 context:=(nullif(current_setting('lp2.inventory_write_context',true),'')::jsonb->NEW.owner_id->>state_id::text)::integer;
 IF state_id IS NULL OR context IS DISTINCT FROM state_revision OR NEW.introduction_revision IS DISTINCT FROM state_revision THEN
  RAISE EXCEPTION 'LP2 inventory invariant: write context requires the state revision raised by this transaction' USING ERRCODE='23514'; END IF;
 -- A replacement inherits its predecessor's cohort only by cancelling that live instance in this same transaction,
 -- at the very state revision it is introduced at: no later bump may carry the cohort past an intervening fact.
 IF TG_TABLE_NAME='stock_movements' THEN
  IF NEW.supersedes_id IS NOT NULL THEN
   cancelled:=(nullif(current_setting('lp2.inventory_cancelled_movements',true),'')::jsonb->NEW.owner_id->>NEW.supersedes_id::text)::integer;
   IF cancelled IS NULL THEN RAISE EXCEPTION 'LP2 inventory invariant: write context requires the predecessor cancelled by this transaction' USING ERRCODE='23514'; END IF;
   IF cancelled IS DISTINCT FROM NEW.introduction_revision THEN RAISE EXCEPTION 'LP2 inventory invariant: write context requires the predecessor cancelled at this state revision' USING ERRCODE='23514'; END IF;
  END IF;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS inventory_write ON lp2.inventory_states;
CREATE TRIGGER inventory_write BEFORE INSERT ON lp2.inventory_states FOR EACH ROW EXECUTE FUNCTION lp2.inventory_write_guard();
DROP TRIGGER IF EXISTS inventory_write ON lp2.stock_observations;
CREATE TRIGGER inventory_write BEFORE INSERT ON lp2.stock_observations FOR EACH ROW EXECUTE FUNCTION lp2.inventory_write_guard();
DROP TRIGGER IF EXISTS inventory_write ON lp2.stock_movements;
CREATE TRIGGER inventory_write BEFORE INSERT ON lp2.stock_movements FOR EACH ROW EXECUTE FUNCTION lp2.inventory_write_guard();
-- Only an actual active-to-cancelled movement transition marks its owner and record for this transaction, with its
-- Product state's current revision, and only when this transaction created or raised the state to that revision;
-- without that fresh context it leaves no mark. A no-op status write does not mark, and COMMIT, ROLLBACK or a
-- rolled-back savepoint discard the mark with the setting.
CREATE OR REPLACE FUNCTION lp2.mark_inventory_cancellation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE context jsonb; state_id uuid; state_revision integer; fresh integer; BEGIN
 SELECT s.id,r.revision INTO state_id,state_revision FROM lp2.stock_movements m JOIN lp2.inventory_states s ON s.owner_id=m.owner_id AND s.product_id=m.product_id
  JOIN lp2.records r ON r.owner_id=s.owner_id AND r.id=s.id WHERE m.owner_id=NEW.owner_id AND m.id=NEW.id;
 fresh:=(nullif(current_setting('lp2.inventory_write_context',true),'')::jsonb->NEW.owner_id->>state_id::text)::integer;
 context:=coalesce(nullif(current_setting('lp2.inventory_cancelled_movements',true),'')::jsonb,'{}'::jsonb);
 IF state_id IS NULL OR fresh IS DISTINCT FROM state_revision THEN context:=context #- ARRAY[NEW.owner_id,NEW.id::text];
 ELSE context:=context||jsonb_build_object(NEW.owner_id,coalesce(context->NEW.owner_id,'{}'::jsonb)||jsonb_build_object(NEW.id::text,state_revision));
 END IF;
 PERFORM set_config('lp2.inventory_cancelled_movements',context::text,true);
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS inventory_cancellation ON lp2.records;
CREATE TRIGGER inventory_cancellation AFTER UPDATE ON lp2.records FOR EACH ROW
 WHEN (OLD.record_type='stock_movement' AND NEW.record_type='stock_movement' AND OLD.status='active' AND NEW.status='cancelled')
 EXECUTE FUNCTION lp2.mark_inventory_cancellation();
-- Cancelled movements and observations are terminal historical instances; only trusted restore is exempt.
CREATE OR REPLACE FUNCTION lp2.inventory_terminal_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF coalesce(current_setting('lp2.inventory_restore_owner',true),'')=OLD.owner_id THEN RETURN NEW; END IF;
 RAISE EXCEPTION 'LP2 inventory invariant: cancelled history is terminal' USING ERRCODE='23514';
END $$;
DROP TRIGGER IF EXISTS inventory_terminal ON lp2.records;
CREATE TRIGGER inventory_terminal BEFORE UPDATE ON lp2.records FOR EACH ROW
 WHEN (OLD.record_type IN ('stock_movement','stock_observation') AND OLD.status='cancelled' AND NEW.status IS DISTINCT FROM 'cancelled')
 EXECUTE FUNCTION lp2.inventory_terminal_guard();
CREATE OR REPLACE FUNCTION lp2.enable_inventory_restore(scope text) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF coalesce(scope,'')='' OR EXISTS(SELECT 1 FROM lp2.records WHERE owner_id=scope) OR EXISTS(SELECT 1 FROM lp2.inventory_states WHERE owner_id=scope)
  OR EXISTS(SELECT 1 FROM lp2.stock_movements WHERE owner_id=scope) OR EXISTS(SELECT 1 FROM lp2.stock_observations WHERE owner_id=scope) THEN
  RAISE EXCEPTION 'LP2 inventory restore context requires an empty owner' USING ERRCODE='55000'; END IF;
 PERFORM set_config('lp2.inventory_restore_owner',scope,true);
END $$;


CREATE TABLE IF NOT EXISTS lp2.food_entries(owner_id text NOT NULL,id uuid NOT NULL,kind text NOT NULL CHECK(kind IN ('recipe','preset','plan','cooking','intake')),schedule_id uuid,PRIMARY KEY(owner_id,id),UNIQUE(owner_id,schedule_id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,schedule_id) REFERENCES lp2.schedules(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,CHECK((kind='plan')=(schedule_id IS NOT NULL)));
CREATE TABLE IF NOT EXISTS lp2.food_versions(owner_id text NOT NULL,entry_id uuid NOT NULL,revision integer NOT NULL CHECK(revision>0),title text NOT NULL CHECK(length(title) BETWEEN 1 AND 500),note text NOT NULL CHECK(length(note)<=10000),occurred_on date CHECK(occurred_on BETWEEN '1980-01-01' AND '2199-12-31'),recipe_id uuid,recipe_revision integer,recipe_title text,plan_id uuid,activity_id uuid,PRIMARY KEY(owner_id,entry_id,revision),FOREIGN KEY(owner_id,entry_id) REFERENCES lp2.food_entries(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,plan_id) REFERENCES lp2.food_entries(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,activity_id) REFERENCES lp2.activities(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,CHECK(plan_id IS DISTINCT FROM entry_id),FOREIGN KEY(owner_id,recipe_id,recipe_revision) REFERENCES lp2.food_versions(owner_id,entry_id,revision) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,CHECK((recipe_id IS NULL AND recipe_revision IS NULL AND recipe_title IS NULL) OR (recipe_id IS NOT NULL AND recipe_revision IS NOT NULL AND recipe_title IS NOT NULL)));
CREATE TABLE IF NOT EXISTS lp2.food_parts(owner_id text NOT NULL,entry_id uuid NOT NULL,entry_revision integer NOT NULL,ordinal integer NOT NULL CHECK(ordinal BETWEEN 0 AND 299),role text NOT NULL CHECK(role IN ('ingredient','output','stock_intake','external')),product_id uuid,quantity numeric CHECK(quantity>0 AND quantity<=1000000000 AND quantity=round(quantity,6)),unit text,description text CHECK(length(description) BETWEEN 1 AND 500),position_kind text CHECK(position_kind IN ('before_first','after_observation','unresolved')),anchor_observation_id uuid,cooking_id uuid,movement_id uuid,PRIMARY KEY(owner_id,entry_id,entry_revision,ordinal),UNIQUE(owner_id,movement_id),FOREIGN KEY(owner_id,entry_id,entry_revision) REFERENCES lp2.food_versions(owner_id,entry_id,revision) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,product_id) REFERENCES lp2.products(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,anchor_observation_id) REFERENCES lp2.stock_observations(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,cooking_id) REFERENCES lp2.food_entries(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,movement_id) REFERENCES lp2.stock_movements(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,CHECK((role='external' AND product_id IS NULL AND description IS NOT NULL AND position_kind IS NULL AND anchor_observation_id IS NULL AND cooking_id IS NULL AND movement_id IS NULL) OR (role<>'external' AND product_id IS NOT NULL AND unit IS NOT NULL AND description IS NOT NULL AND position_kind IS NOT NULL AND ((position_kind='after_observation')=(anchor_observation_id IS NOT NULL)))),CHECK(cooking_id IS NULL OR role='stock_intake'));
CREATE TABLE IF NOT EXISTS lp2.food_nutrition(owner_id text NOT NULL,entry_id uuid NOT NULL,entry_revision integer NOT NULL,basis_quantity numeric NOT NULL CHECK(basis_quantity>0 AND basis_quantity<=1000000000 AND basis_quantity=round(basis_quantity,6)),basis_unit text NOT NULL CHECK(length(basis_unit) BETWEEN 1 AND 100),source text NOT NULL CHECK(length(source) BETWEEN 1 AND 1000),certainty text NOT NULL CHECK(certainty IN ('label','estimated','measured')),energy_kcal numeric CHECK(energy_kcal>=0 AND energy_kcal<=1000000000 AND energy_kcal=round(energy_kcal,6)),protein_g numeric CHECK(protein_g>=0 AND protein_g<=1000000000 AND protein_g=round(protein_g,6)),fat_g numeric CHECK(fat_g>=0 AND fat_g<=1000000000 AND fat_g=round(fat_g,6)),carbohydrate_g numeric CHECK(carbohydrate_g>=0 AND carbohydrate_g<=1000000000 AND carbohydrate_g=round(carbohydrate_g,6)),PRIMARY KEY(owner_id,entry_id,entry_revision),FOREIGN KEY(owner_id,entry_id,entry_revision) REFERENCES lp2.food_versions(owner_id,entry_id,revision) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE INDEX IF NOT EXISTS food_parts_cooking_idx ON lp2.food_parts(owner_id,cooking_id);
CREATE INDEX IF NOT EXISTS food_parts_product_idx ON lp2.food_parts(owner_id,product_id);
CREATE INDEX IF NOT EXISTS food_versions_activity_idx ON lp2.food_versions(owner_id,activity_id);
CREATE OR REPLACE FUNCTION lp2.check_food(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM lp2.food_entries e JOIN lp2.records r USING(owner_id,id) LEFT JOIN lp2.food_versions v ON v.owner_id=e.owner_id AND v.entry_id=e.id AND v.revision=r.revision WHERE e.owner_id=scope AND e.id=target AND (r.record_type<>'food_entry' OR r.status NOT IN ('active','cancelled') OR v.entry_id IS NULL)) THEN RAISE EXCEPTION 'LP2 food invariant: entry version' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.food_versions v JOIN lp2.food_entries e ON e.owner_id=v.owner_id AND e.id=v.entry_id JOIN lp2.records r ON r.owner_id=e.owner_id AND r.id=e.id WHERE e.owner_id=scope AND e.id=target AND (v.revision>r.revision OR (e.kind='plan' AND v.occurred_on IS NULL))) THEN RAISE EXCEPTION 'LP2 food invariant: version bounds' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.food_entries e JOIN lp2.records r USING(owner_id,id) JOIN lp2.food_versions v ON v.owner_id=e.owner_id AND v.entry_id=e.id AND v.revision=r.revision JOIN lp2.schedules s ON s.owner_id=e.owner_id AND s.id=e.schedule_id JOIN lp2.records sr ON sr.owner_id=s.owner_id AND sr.id=s.id WHERE e.owner_id=scope AND e.id=target AND (sr.status<>r.status OR s.title<>v.title OR s.time_kind<>'date' OR s.local_date IS DISTINCT FROM v.occurred_on)) THEN RAISE EXCEPTION 'LP2 food invariant: plan schedule agreement' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.food_parts p JOIN lp2.food_entries e ON e.owner_id=p.owner_id AND e.id=p.entry_id JOIN lp2.records r ON r.owner_id=e.owner_id AND r.id=e.id LEFT JOIN lp2.stock_movements m ON m.owner_id=p.owner_id AND m.id=p.movement_id LEFT JOIN lp2.records mr ON mr.owner_id=m.owner_id AND mr.id=m.id LEFT JOIN lp2.products pr ON pr.owner_id=p.owner_id AND pr.id=p.product_id WHERE p.owner_id=scope AND p.entry_id=target AND
 ((p.role='ingredient' AND e.kind NOT IN ('recipe','preset','plan','cooking')) OR (p.role='output' AND e.kind NOT IN ('recipe','preset','plan','cooking')) OR (p.role IN ('stock_intake','external') AND e.kind NOT IN ('recipe','preset','plan','cooking','intake')) OR
 (p.product_id IS NOT NULL AND pr.product_kind='durable') OR (p.role='output' AND pr.product_kind<>'prepared') OR
 ((e.kind IN ('cooking','intake') AND p.role<>'external')<>(p.movement_id IS NOT NULL)) OR
 (p.movement_id IS NOT NULL AND (m.purchase_line_id IS NOT NULL OR m.product_id<>p.product_id OR m.quantity IS DISTINCT FROM p.quantity OR m.position_kind<>p.position_kind OR m.anchor_observation_id IS DISTINCT FROM p.anchor_observation_id OR m.movement_kind<>CASE WHEN p.role='output' THEN 'receive' ELSE 'use' END OR (mr.status='active')<>(r.status='active' AND p.entry_revision=r.revision))))) THEN RAISE EXCEPTION 'LP2 food invariant: owned movement agreement' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.food_parts p JOIN lp2.food_entries c ON c.owner_id=p.owner_id AND c.id=p.cooking_id JOIN lp2.records cr ON cr.owner_id=c.owner_id AND cr.id=c.id JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.entry_id WHERE p.owner_id=scope AND p.entry_id=target AND (c.kind<>'cooking' OR NOT EXISTS(SELECT 1 FROM lp2.food_parts o WHERE o.owner_id=c.owner_id AND o.entry_id=c.id AND o.role='output' AND o.product_id=p.product_id) OR (r.status='active' AND p.entry_revision=r.revision AND (cr.status<>'active' OR NOT EXISTS(SELECT 1 FROM lp2.food_parts o WHERE o.owner_id=c.owner_id AND o.entry_id=c.id AND o.entry_revision=cr.revision AND o.role='output' AND o.product_id=p.product_id))))) THEN RAISE EXCEPTION 'LP2 food invariant: cooking allocation parent' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.food_parts o JOIN lp2.records cr ON cr.owner_id=o.owner_id AND cr.id=o.entry_id WHERE o.owner_id=scope AND o.entry_id=target AND o.role='output' AND o.entry_revision=cr.revision AND o.quantity IS NOT NULL AND o.quantity < (SELECT COALESCE(sum(p.quantity),0) FROM lp2.food_parts p JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.entry_id WHERE p.owner_id=o.owner_id AND p.cooking_id=o.entry_id AND p.product_id=o.product_id AND p.entry_revision=r.revision AND r.status='active')) THEN RAISE EXCEPTION 'LP2 food invariant: allocation exceeds output' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.food_parts p JOIN lp2.food_entries e ON e.owner_id=p.owner_id AND e.id=p.entry_id LEFT JOIN lp2.stock_observations o ON o.owner_id=p.owner_id AND o.id=p.anchor_observation_id WHERE p.owner_id=scope AND p.entry_id=target AND ((e.kind='intake' AND p.role IN ('ingredient','output')) OR (p.cooking_id IS NOT NULL AND e.kind NOT IN ('cooking','intake')) OR (p.anchor_observation_id IS NOT NULL AND o.product_id<>p.product_id))) THEN RAISE EXCEPTION 'LP2 food invariant: part shape' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.food_versions v JOIN lp2.food_entries recipe ON recipe.owner_id=v.owner_id AND recipe.id=v.recipe_id JOIN lp2.food_versions original ON original.owner_id=v.owner_id AND original.entry_id=v.recipe_id AND original.revision=v.recipe_revision WHERE v.owner_id=scope AND v.entry_id=target AND (recipe.kind NOT IN ('recipe','preset') OR original.title<>v.recipe_title)) THEN RAISE EXCEPTION 'LP2 food invariant: recipe snapshot' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.food_versions v JOIN lp2.food_entries e ON e.owner_id=v.owner_id AND e.id=v.entry_id JOIN lp2.food_entries plan ON plan.owner_id=v.owner_id AND plan.id=v.plan_id WHERE v.owner_id=scope AND v.entry_id=target AND (plan.kind<>'plan' OR e.kind NOT IN ('cooking','intake'))) THEN RAISE EXCEPTION 'LP2 food invariant: plan fulfilment' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.food_versions v JOIN lp2.food_entries e ON e.owner_id=v.owner_id AND e.id=v.entry_id WHERE v.owner_id=scope AND v.entry_id=target AND v.activity_id IS NOT NULL AND e.kind NOT IN ('cooking','intake')) THEN RAISE EXCEPTION 'LP2 food invariant: activity time' USING ERRCODE='23514'; END IF;
 -- #159: while its plan is active, a carried-out plan's time is linked to the plan's Schedule.
 IF EXISTS(SELECT 1 FROM lp2.food_entries e JOIN lp2.records r USING(owner_id,id) JOIN lp2.food_versions v ON v.owner_id=e.owner_id AND v.entry_id=e.id AND v.revision=r.revision JOIN lp2.food_entries plan ON plan.owner_id=v.owner_id AND plan.id=v.plan_id JOIN lp2.records pr ON pr.owner_id=plan.owner_id AND pr.id=plan.id WHERE e.owner_id=scope AND e.id=target AND r.status='active' AND pr.status='active' AND v.activity_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM lp2.schedule_activity_links l WHERE l.owner_id=e.owner_id AND l.activity_id=v.activity_id AND l.schedule_id=plan.schedule_id)) THEN RAISE EXCEPTION 'LP2 food invariant: plan activity link' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.food_entries e JOIN lp2.records r USING(owner_id,id) WHERE e.owner_id=scope AND e.id=target AND ((SELECT count(*) FROM lp2.food_versions v WHERE v.owner_id=e.owner_id AND v.entry_id=e.id)<>r.revision OR (r.status='active' AND e.kind='cooking' AND NOT EXISTS(SELECT 1 FROM lp2.food_parts p WHERE p.owner_id=e.owner_id AND p.entry_id=e.id AND p.entry_revision=r.revision AND p.role='output')) OR (r.status='active' AND e.kind='intake' AND NOT EXISTS(SELECT 1 FROM lp2.food_parts p WHERE p.owner_id=e.owner_id AND p.entry_id=e.id AND p.entry_revision=r.revision AND p.role IN ('stock_intake','external'))))) THEN RAISE EXCEPTION 'LP2 food invariant: complete versions and content' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.food_parts p JOIN lp2.food_versions v ON v.owner_id=p.owner_id AND v.entry_id=p.entry_id AND v.revision=p.entry_revision JOIN lp2.stock_movements m ON m.owner_id=p.owner_id AND m.id=p.movement_id WHERE p.owner_id=scope AND p.entry_id=target AND m.occurred_on IS DISTINCT FROM v.occurred_on) THEN RAISE EXCEPTION 'LP2 food invariant: movement date' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_food_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE scope text; key uuid; targets uuid[]; affected uuid; BEGIN
 scope:=CASE WHEN TG_OP='DELETE' THEN OLD.owner_id ELSE NEW.owner_id END;
 IF TG_TABLE_NAME IN ('food_versions','food_parts','food_nutrition') THEN
  key:=CASE WHEN TG_OP='DELETE' THEN OLD.entry_id ELSE NEW.entry_id END;
  SELECT array_agg(DISTINCT id) INTO targets FROM (SELECT key AS id UNION ALL SELECT cooking_id FROM lp2.food_parts WHERE owner_id=scope AND entry_id=key AND cooking_id IS NOT NULL) q;
 ELSIF TG_TABLE_NAME='food_entries' THEN
  key:=CASE WHEN TG_OP='DELETE' THEN OLD.id ELSE NEW.id END;
  SELECT array_agg(DISTINCT id) INTO targets FROM (SELECT key AS id UNION ALL SELECT entry_id FROM lp2.food_parts WHERE owner_id=scope AND cooking_id=key) q;
 ELSIF TG_TABLE_NAME='schedule_activity_links' THEN
  key:=CASE WHEN TG_OP='DELETE' THEN OLD.activity_id ELSE NEW.activity_id END;
  SELECT array_agg(DISTINCT entry_id) INTO targets FROM lp2.food_versions WHERE owner_id=scope AND activity_id=key;
 ELSE
  key:=CASE WHEN TG_OP='DELETE' THEN OLD.id ELSE NEW.id END;
  SELECT array_agg(DISTINCT id) INTO targets FROM (
   SELECT e.id FROM lp2.food_entries e WHERE e.owner_id=scope AND (e.id=key OR e.schedule_id=key)
   UNION ALL SELECT p.entry_id FROM lp2.food_parts p WHERE p.owner_id=scope AND (p.movement_id=key OR p.product_id=key OR p.cooking_id=key)
   UNION ALL SELECT p.cooking_id FROM lp2.food_parts p WHERE p.owner_id=scope AND p.movement_id=key AND p.cooking_id IS NOT NULL) q;
 END IF;
 IF targets IS NOT NULL THEN FOREACH affected IN ARRAY targets LOOP PERFORM lp2.check_food(scope,affected); END LOOP; END IF;
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS food_rules ON lp2.food_entries; CREATE CONSTRAINT TRIGGER food_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.food_entries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_food_trigger();
DROP TRIGGER IF EXISTS food_rules ON lp2.food_versions; CREATE CONSTRAINT TRIGGER food_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.food_versions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_food_trigger();
DROP TRIGGER IF EXISTS food_rules ON lp2.food_parts; CREATE CONSTRAINT TRIGGER food_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.food_parts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_food_trigger();
DROP TRIGGER IF EXISTS food_rules ON lp2.food_nutrition; CREATE CONSTRAINT TRIGGER food_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.food_nutrition DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_food_trigger();
DROP TRIGGER IF EXISTS food_rules ON lp2.records; CREATE CONSTRAINT TRIGGER food_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_food_trigger();
DROP TRIGGER IF EXISTS food_rules ON lp2.stock_movements; CREATE CONSTRAINT TRIGGER food_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.stock_movements DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_food_trigger();
DROP TRIGGER IF EXISTS food_rules ON lp2.schedules; CREATE CONSTRAINT TRIGGER food_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.schedules DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_food_trigger();
DROP TRIGGER IF EXISTS food_rules ON lp2.products; CREATE CONSTRAINT TRIGGER food_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.products DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_food_trigger();
DROP TRIGGER IF EXISTS food_rules ON lp2.schedule_activity_links; CREATE CONSTRAINT TRIGGER food_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.schedule_activity_links DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_food_trigger();
CREATE OR REPLACE FUNCTION lp2.food_history_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'LP2 food invariant: food versions and parts are immutable' USING ERRCODE='23514'; END $$;
DROP TRIGGER IF EXISTS food_history ON lp2.food_entries; CREATE TRIGGER food_history BEFORE UPDATE OR DELETE ON lp2.food_entries FOR EACH ROW EXECUTE FUNCTION lp2.food_history_guard();
DROP TRIGGER IF EXISTS food_history ON lp2.food_versions; CREATE TRIGGER food_history BEFORE UPDATE OR DELETE ON lp2.food_versions FOR EACH ROW EXECUTE FUNCTION lp2.food_history_guard();
DROP TRIGGER IF EXISTS food_history ON lp2.food_parts; CREATE TRIGGER food_history BEFORE UPDATE OR DELETE ON lp2.food_parts FOR EACH ROW EXECUTE FUNCTION lp2.food_history_guard();
DROP TRIGGER IF EXISTS food_history ON lp2.food_nutrition; CREATE TRIGGER food_history BEFORE UPDATE OR DELETE ON lp2.food_nutrition FOR EACH ROW EXECUTE FUNCTION lp2.food_history_guard();


CREATE TABLE IF NOT EXISTS lp2.routine_schedule_templates(owner_id text NOT NULL,routine_id uuid NOT NULL,start_time time NOT NULL CHECK(date_trunc('minute',start_time)=start_time),
 duration_minutes integer NOT NULL CHECK(duration_minutes BETWEEN 1 AND 1440),occupancy text NOT NULL CHECK(occupancy IN ('reserved','background','protected')),
 PRIMARY KEY(owner_id,routine_id),FOREIGN KEY(owner_id,routine_id) REFERENCES lp2.routines(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.routine_schedules(owner_id text NOT NULL,schedule_id uuid NOT NULL,routine_id uuid NOT NULL,occurrence_on date NOT NULL,auto_cancelled boolean NOT NULL DEFAULT false,
 PRIMARY KEY(owner_id,schedule_id),FOREIGN KEY(owner_id,schedule_id) REFERENCES lp2.schedules(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,routine_id) REFERENCES lp2.routines(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE INDEX IF NOT EXISTS routine_schedules_occurrence_idx ON lp2.routine_schedules(owner_id,routine_id,occurrence_on);
CREATE OR REPLACE FUNCTION lp2.check_routine_schedules(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 -- A template only on a weekly Routine, and at most one active Schedule per Routine occurrence.
 IF EXISTS(SELECT 1 FROM lp2.routine_schedule_templates t JOIN lp2.routines r ON r.owner_id=t.owner_id AND r.id=t.routine_id WHERE t.owner_id=scope AND t.routine_id=target AND r.rule_kind<>'weekly')
 OR EXISTS(SELECT 1 FROM lp2.routine_schedules l JOIN lp2.records sr ON sr.owner_id=l.owner_id AND sr.id=l.schedule_id WHERE l.owner_id=scope AND l.routine_id=target AND sr.status='active'
  GROUP BY l.occurrence_on HAVING count(*)>1) THEN RAISE EXCEPTION 'LP2 planning invariant: routine schedule' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_routine_schedules_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE row jsonb; target uuid; BEGIN
 row:=to_jsonb(CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END);
 IF TG_TABLE_NAME='routines' THEN target:=(row->>'id')::uuid;
 ELSE target:=(row->>'routine_id')::uuid; END IF;
 IF target IS NOT NULL THEN PERFORM lp2.check_routine_schedules(row->>'owner_id',target); END IF;
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS routine_schedule_rules ON lp2.routine_schedule_templates; CREATE CONSTRAINT TRIGGER routine_schedule_rules AFTER INSERT OR UPDATE ON lp2.routine_schedule_templates DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_routine_schedules_trigger();
DROP TRIGGER IF EXISTS routine_schedule_rules ON lp2.routine_schedules; CREATE CONSTRAINT TRIGGER routine_schedule_rules AFTER INSERT OR UPDATE ON lp2.routine_schedules DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_routine_schedules_trigger();
DROP TRIGGER IF EXISTS routine_schedule_rules ON lp2.routines; CREATE CONSTRAINT TRIGGER routine_schedule_rules AFTER INSERT OR UPDATE ON lp2.routines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_routine_schedules_trigger();


CREATE TABLE IF NOT EXISTS lp2.product_lifecycle(owner_id text NOT NULL,product_id uuid NOT NULL,retired boolean NOT NULL DEFAULT false,canonical_id uuid,
 PRIMARY KEY(owner_id,product_id),CHECK(product_id IS DISTINCT FROM canonical_id),CHECK(canonical_id IS NULL OR retired),
 FOREIGN KEY(owner_id,product_id) REFERENCES lp2.products(owner_id,id) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,canonical_id) REFERENCES lp2.products(owner_id,id) DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.product_lifecycle_history(owner_id text NOT NULL,product_id uuid NOT NULL,revision integer NOT NULL CHECK(revision>0),
 action text NOT NULL CHECK(action IN ('baseline','correct','retire','reactivate','classify','merge','merge_target')),
 name text NOT NULL CHECK(length(name)>0 AND length(name)<=500),unit text NOT NULL CHECK(length(unit)>0 AND length(unit)<=100),
 product_kind text NOT NULL CHECK(product_kind IN ('material','prepared','durable')),retired boolean NOT NULL,canonical_id uuid,domains text[] NOT NULL,
 CHECK(domains<@ARRAY['food','sleep','exercise','household','wardrobe','work','learning']::text[]),
 PRIMARY KEY(owner_id,product_id,revision),FOREIGN KEY(owner_id,product_id) REFERENCES lp2.products(owner_id,id) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,canonical_id) REFERENCES lp2.products(owner_id,id) DEFERRABLE INITIALLY DEFERRED);
CREATE OR REPLACE FUNCTION lp2.product_lifecycle_check(scope text) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM lp2.product_lifecycle l JOIN lp2.records r ON r.owner_id=l.owner_id AND r.id=l.product_id WHERE l.owner_id=scope AND
 (r.status<>'active' OR NOT EXISTS(SELECT 1 FROM lp2.product_lifecycle_history h WHERE h.owner_id=l.owner_id AND h.product_id=l.product_id))) THEN
 RAISE EXCEPTION 'LP2 product lifecycle invariant: metadata requires active historical identity and snapshot' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.product_lifecycle_history h JOIN lp2.records r ON r.owner_id=h.owner_id AND r.id=h.product_id WHERE h.owner_id=scope AND
 (h.revision>r.revision OR h.product_id=h.canonical_id OR (h.canonical_id IS NOT NULL AND NOT h.retired) OR h.domains IS DISTINCT FROM ARRAY(SELECT DISTINCT d FROM unnest(h.domains) d ORDER BY d))) THEN
 RAISE EXCEPTION 'LP2 product lifecycle invariant: historical snapshot shape' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.product_lifecycle l JOIN lp2.products p ON p.owner_id=l.owner_id AND p.id=l.product_id
 LEFT JOIN lp2.products t ON t.owner_id=l.owner_id AND t.id=l.canonical_id LEFT JOIN lp2.product_lifecycle tl ON tl.owner_id=l.owner_id AND tl.product_id=l.canonical_id
 LEFT JOIN lp2.records tr ON tr.owner_id=l.owner_id AND tr.id=l.canonical_id
 WHERE l.owner_id=scope AND l.canonical_id IS NOT NULL AND (t.id IS NULL OR tr.status<>'active' OR coalesce(tl.retired,false) OR tl.canonical_id IS NOT NULL OR t.unit<>p.unit OR t.product_kind<>p.product_kind)) THEN
 RAISE EXCEPTION 'LP2 product lifecycle invariant: canonical target' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.product_lifecycle_history h JOIN lp2.products p ON p.owner_id=h.owner_id AND p.id=h.product_id
 JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.id LEFT JOIN lp2.product_lifecycle l ON l.owner_id=p.owner_id AND l.product_id=p.id
 WHERE h.owner_id=scope AND h.revision=(SELECT max(x.revision) FROM lp2.product_lifecycle_history x WHERE x.owner_id=h.owner_id AND x.product_id=h.product_id)
 AND (h.revision<>r.revision OR h.name<>p.name OR h.unit<>p.unit OR h.product_kind<>p.product_kind OR h.retired<>coalesce(l.retired,false) OR h.canonical_id IS DISTINCT FROM l.canonical_id
 OR h.domains IS DISTINCT FROM ARRAY(SELECT d.domain FROM lp2.domain_assignments d WHERE d.owner_id=p.owner_id AND d.record_id=p.id AND d.confirmed ORDER BY d.domain))) THEN
 RAISE EXCEPTION 'LP2 product lifecycle invariant: latest snapshot' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.product_lifecycle_rules() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_TABLE_NAME='records' THEN
  IF TG_OP='DELETE' THEN IF OLD.record_type<>'product' THEN RETURN NULL; END IF;
  ELSE IF NEW.record_type<>'product' AND (TG_OP='INSERT' OR OLD.record_type<>'product') THEN RETURN NULL; END IF; END IF;
 END IF;
 IF TG_TABLE_NAME='domain_assignments' THEN
  IF TG_OP='DELETE' THEN IF NOT EXISTS(SELECT 1 FROM lp2.products WHERE owner_id=OLD.owner_id AND id=OLD.record_id) THEN RETURN NULL; END IF;
  ELSE IF NOT EXISTS(SELECT 1 FROM lp2.products WHERE owner_id=NEW.owner_id AND id=NEW.record_id) THEN RETURN NULL; END IF; END IF;
 END IF;
 IF TG_OP<>'DELETE' THEN PERFORM lp2.product_lifecycle_check(NEW.owner_id); END IF;
 IF TG_OP<>'INSERT' THEN PERFORM lp2.product_lifecycle_check(OLD.owner_id); END IF; RETURN NULL; END $$;
DROP TRIGGER IF EXISTS product_lifecycle_rules ON lp2.product_lifecycle; CREATE CONSTRAINT TRIGGER product_lifecycle_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.product_lifecycle DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.product_lifecycle_rules();
DROP TRIGGER IF EXISTS product_lifecycle_rules ON lp2.product_lifecycle_history; CREATE CONSTRAINT TRIGGER product_lifecycle_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.product_lifecycle_history DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.product_lifecycle_rules();
DROP TRIGGER IF EXISTS product_lifecycle_rules ON lp2.products; CREATE CONSTRAINT TRIGGER product_lifecycle_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.products DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.product_lifecycle_rules();
DROP TRIGGER IF EXISTS product_lifecycle_rules ON lp2.records; CREATE CONSTRAINT TRIGGER product_lifecycle_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.product_lifecycle_rules();
DROP TRIGGER IF EXISTS product_lifecycle_rules ON lp2.domain_assignments; CREATE CONSTRAINT TRIGGER product_lifecycle_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.domain_assignments DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.product_lifecycle_rules();
CREATE OR REPLACE FUNCTION lp2.product_lifecycle_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_TABLE_NAME='product_lifecycle_history' OR TG_OP='DELETE' OR (OLD.canonical_id IS NOT NULL AND (NEW.canonical_id IS DISTINCT FROM OLD.canonical_id OR NOT NEW.retired)) THEN
 RAISE EXCEPTION 'LP2 product lifecycle invariant: immutable history' USING ERRCODE='23514'; END IF; RETURN NEW; END $$;
DROP TRIGGER IF EXISTS product_lifecycle_immutable ON lp2.product_lifecycle_history;
CREATE TRIGGER product_lifecycle_immutable BEFORE UPDATE OR DELETE ON lp2.product_lifecycle_history FOR EACH ROW EXECUTE FUNCTION lp2.product_lifecycle_immutable();
DROP TRIGGER IF EXISTS product_lifecycle_immutable ON lp2.product_lifecycle;
CREATE TRIGGER product_lifecycle_immutable BEFORE UPDATE OR DELETE ON lp2.product_lifecycle FOR EACH ROW EXECUTE FUNCTION lp2.product_lifecycle_immutable();
CREATE OR REPLACE FUNCTION lp2.product_new_purchase_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF coalesce(current_setting('lp2.inventory_restore_owner',true),'')=NEW.owner_id THEN RETURN NEW; END IF;
 IF EXISTS(SELECT 1 FROM lp2.product_lifecycle l WHERE l.owner_id=NEW.owner_id AND l.product_id=NEW.product_id AND l.retired)
 AND NOT EXISTS(SELECT 1 FROM lp2.purchase_lines p WHERE p.owner_id=NEW.owner_id AND p.purchase_id=NEW.purchase_id AND p.product_id=NEW.product_id) THEN
 RAISE EXCEPTION 'LP2 product lifecycle invariant: select available canonical product' USING ERRCODE='23514'; END IF; RETURN NEW; END $$;
DROP TRIGGER IF EXISTS product_new_purchase_guard ON lp2.purchase_lines;
CREATE TRIGGER product_new_purchase_guard BEFORE INSERT ON lp2.purchase_lines FOR EACH ROW EXECUTE FUNCTION lp2.product_new_purchase_guard();


CREATE TABLE IF NOT EXISTS lp2.household_consumptions(owner_id text NOT NULL,id uuid NOT NULL,chore_id uuid NOT NULL,task_id uuid NOT NULL,activity_id uuid,product_id uuid NOT NULL,movement_id uuid NOT NULL,product_name text NOT NULL CHECK(length(product_name) BETWEEN 1 AND 500),unit text NOT NULL CHECK(length(unit) BETWEEN 1 AND 100),occurred_on date NOT NULL CHECK(occurred_on BETWEEN '1980-01-01' AND '2199-12-31'),PRIMARY KEY(owner_id,id),UNIQUE(owner_id,movement_id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,chore_id) REFERENCES lp2.household_chores(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,task_id) REFERENCES lp2.tasks(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,activity_id) REFERENCES lp2.activities(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,product_id) REFERENCES lp2.products(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,movement_id) REFERENCES lp2.stock_movements(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE INDEX IF NOT EXISTS household_consumptions_task_idx ON lp2.household_consumptions(owner_id,task_id,id);
CREATE INDEX IF NOT EXISTS household_consumptions_chore_idx ON lp2.household_consumptions(owner_id,chore_id,id);
CREATE INDEX IF NOT EXISTS household_consumptions_product_idx ON lp2.household_consumptions(owner_id,product_id);
CREATE OR REPLACE FUNCTION lp2.check_household_consumption(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM lp2.household_consumptions c JOIN lp2.records r ON r.owner_id=c.owner_id AND r.id=c.id JOIN lp2.stock_movements m ON m.owner_id=c.owner_id AND m.id=c.movement_id JOIN lp2.records mr ON mr.owner_id=m.owner_id AND mr.id=m.id JOIN lp2.products p ON p.owner_id=c.owner_id AND p.id=c.product_id WHERE c.owner_id=scope AND c.id=target AND (r.record_type<>'household_consumption' OR r.status NOT IN ('active','cancelled') OR mr.status<>r.status OR m.movement_kind<>'use' OR m.product_id<>c.product_id OR m.purchase_line_id IS NOT NULL OR m.return_proof_line_id IS NOT NULL OR m.occurred_on IS DISTINCT FROM c.occurred_on OR p.product_kind='durable' OR EXISTS(SELECT 1 FROM lp2.food_parts f WHERE f.owner_id=c.owner_id AND f.movement_id=c.movement_id) OR NOT EXISTS(SELECT 1 FROM lp2.household_task_product_links l WHERE l.owner_id=c.owner_id AND l.task_id=c.task_id AND l.product_id=c.product_id) OR NOT (EXISTS(SELECT 1 FROM lp2.household_task_links l WHERE l.owner_id=c.owner_id AND l.task_id=c.task_id AND l.chore_id=c.chore_id) OR EXISTS(SELECT 1 FROM lp2.tasks t JOIN lp2.household_chore_routines a ON a.owner_id=t.owner_id AND a.routine_id=t.routine_id WHERE t.owner_id=c.owner_id AND t.id=c.task_id AND a.chore_id=c.chore_id)))) THEN RAISE EXCEPTION 'LP2 household consumption invariant: owned use and historical source agreement' USING ERRCODE='23514'; END IF;

END $$;
CREATE OR REPLACE FUNCTION lp2.household_consumption_trigger() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE scope text; key uuid; target uuid; BEGIN
 scope:=CASE WHEN TG_OP='DELETE' THEN OLD.owner_id ELSE NEW.owner_id END;
 IF TG_TABLE_NAME='food_parts' THEN key:=CASE WHEN TG_OP='DELETE' THEN OLD.movement_id ELSE NEW.movement_id END;
 ELSIF TG_TABLE_NAME='household_task_product_links' OR TG_TABLE_NAME='task_activity_links' OR TG_TABLE_NAME='household_task_links' THEN key:=CASE WHEN TG_OP='DELETE' THEN OLD.task_id ELSE NEW.task_id END;
 ELSIF TG_TABLE_NAME='household_chore_routines' THEN key:=CASE WHEN TG_OP='DELETE' THEN OLD.chore_id ELSE NEW.chore_id END;
 ELSE key:=CASE WHEN TG_OP='DELETE' THEN OLD.id ELSE NEW.id END; END IF;
 FOR target IN SELECT c.id FROM lp2.household_consumptions c WHERE c.owner_id=scope AND (c.id=key OR c.movement_id=key OR c.task_id=key OR c.product_id=key OR c.chore_id=key) LOOP PERFORM lp2.check_household_consumption(scope,target); END LOOP; RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS household_consumption_rules ON lp2.household_consumptions; CREATE CONSTRAINT TRIGGER household_consumption_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.household_consumptions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.household_consumption_trigger();
DROP TRIGGER IF EXISTS household_consumption_rules ON lp2.records; CREATE CONSTRAINT TRIGGER household_consumption_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.household_consumption_trigger();
DROP TRIGGER IF EXISTS household_consumption_rules ON lp2.stock_movements; CREATE CONSTRAINT TRIGGER household_consumption_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.stock_movements DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.household_consumption_trigger();
DROP TRIGGER IF EXISTS household_consumption_rules ON lp2.products; CREATE CONSTRAINT TRIGGER household_consumption_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.products DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.household_consumption_trigger();
DROP TRIGGER IF EXISTS household_consumption_rules ON lp2.tasks; CREATE CONSTRAINT TRIGGER household_consumption_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.tasks DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.household_consumption_trigger();
DROP TRIGGER IF EXISTS household_consumption_rules ON lp2.household_task_product_links; CREATE CONSTRAINT TRIGGER household_consumption_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.household_task_product_links DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.household_consumption_trigger();
DROP TRIGGER IF EXISTS household_consumption_rules ON lp2.task_activity_links; CREATE CONSTRAINT TRIGGER household_consumption_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.task_activity_links DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.household_consumption_trigger();
DROP TRIGGER IF EXISTS household_consumption_rules ON lp2.household_task_links; CREATE CONSTRAINT TRIGGER household_consumption_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.household_task_links DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.household_consumption_trigger();
DROP TRIGGER IF EXISTS household_consumption_rules ON lp2.household_chore_routines; CREATE CONSTRAINT TRIGGER household_consumption_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.household_chore_routines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.household_consumption_trigger();
DROP TRIGGER IF EXISTS household_consumption_rules ON lp2.food_parts; CREATE CONSTRAINT TRIGGER household_consumption_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.food_parts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.household_consumption_trigger();
CREATE OR REPLACE FUNCTION lp2.household_consumption_history() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'LP2 household consumption invariant: source history is immutable' USING ERRCODE='23514'; END $$;
DROP TRIGGER IF EXISTS household_consumption_history ON lp2.household_consumptions;
CREATE TRIGGER household_consumption_history BEFORE UPDATE OR DELETE ON lp2.household_consumptions FOR EACH ROW EXECUTE FUNCTION lp2.household_consumption_history();

CREATE OR REPLACE FUNCTION lp2.settings_domains(value jsonb) RETURNS text[] LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN
 IF jsonb_typeof(value) IS DISTINCT FROM 'array' THEN RETURN NULL; END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(value) e WHERE jsonb_typeof(e)<>'string') THEN RETURN NULL; END IF;
 RETURN ARRAY(SELECT e FROM jsonb_array_elements_text(value) WITH ORDINALITY AS t(e,n) ORDER BY n);
END $$;
CREATE OR REPLACE FUNCTION lp2.valid_settings_config(config jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE ordered text[]; visible text[]; pinned text[]; BEGIN
 IF jsonb_typeof(config) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
 IF ARRAY(SELECT k FROM jsonb_object_keys(config) k ORDER BY k COLLATE "C") IS DISTINCT FROM ARRAY['domain_order','external_ai_health','external_ai_work','home_health','home_work','pinned_domains','search_health','search_work','visible_domains']::text[] THEN RETURN false; END IF;
 IF EXISTS(SELECT 1 FROM unnest(ARRAY['home_health','home_work','search_health','search_work','external_ai_health','external_ai_work']::text[]) k WHERE jsonb_typeof(config->k)<>'boolean') THEN RETURN false; END IF;
 ordered := lp2.settings_domains(config->'domain_order'); visible := lp2.settings_domains(config->'visible_domains'); pinned := lp2.settings_domains(config->'pinned_domains');
 IF ordered IS NULL OR visible IS NULL OR pinned IS NULL THEN RETURN false; END IF;
 IF cardinality(ordered)<>7 OR NOT ordered <@ ARRAY['food','sleep','exercise','household','wardrobe','work','learning']::text[] OR NOT ARRAY['food','sleep','exercise','household','wardrobe','work','learning']::text[] <@ ordered THEN RETURN false; END IF;
 IF NOT visible <@ ARRAY['food','sleep','exercise','household','wardrobe','work','learning']::text[] OR cardinality(visible)<>(SELECT count(DISTINCT v) FROM unnest(visible) v) THEN RETURN false; END IF;
 IF cardinality(pinned)>2 OR NOT pinned <@ visible OR cardinality(pinned)<>(SELECT count(DISTINCT v) FROM unnest(pinned) v) THEN RETURN false; END IF;
 RETURN true;
END $$;
CREATE TABLE IF NOT EXISTS lp2.owner_settings (
 owner_id text NOT NULL UNIQUE, id uuid NOT NULL, config jsonb NOT NULL CONSTRAINT owner_settings_config_shape CHECK(lp2.valid_settings_config(config)), PRIMARY KEY(owner_id,id),
 FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);

CREATE TABLE IF NOT EXISTS lp2.account_initial_balances(owner_id text NOT NULL,id uuid NOT NULL,initial_amount double precision CHECK(abs(initial_amount)<=9007199254740991 AND initial_amount=floor(initial_amount)),initial_on date,CHECK((initial_amount IS NULL)=(initial_on IS NULL)),PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.accounts(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.finance_transaction_details(owner_id text NOT NULL,id uuid NOT NULL,title text NOT NULL CHECK(length(btrim(title)) BETWEEN 1 AND 500),occurred_on date,PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.transactions(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.account_postings(owner_id text NOT NULL,id uuid NOT NULL,transaction_id uuid NOT NULL,account_id uuid NOT NULL,direction text NOT NULL CHECK(direction IN ('in','out')),amount double precision NOT NULL CHECK(amount>0 AND amount<=9007199254740991 AND amount=floor(amount)),paid_on date,FOREIGN KEY(owner_id,transaction_id) REFERENCES lp2.transactions(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,account_id) REFERENCES lp2.accounts(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.transaction_domain_allocations(owner_id text NOT NULL,id uuid NOT NULL,transaction_id uuid NOT NULL,domain text CHECK(domain IN ('food','sleep','exercise','household','wardrobe','work','learning')),category text CHECK(length(btrim(category)) BETWEEN 1 AND 100),amount double precision NOT NULL CHECK(amount>0 AND amount<=9007199254740991 AND amount=floor(amount)),refund_of_allocation_id uuid,CHECK(id IS DISTINCT FROM refund_of_allocation_id),FOREIGN KEY(owner_id,transaction_id) REFERENCES lp2.transactions(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,refund_of_allocation_id) REFERENCES lp2.transaction_domain_allocations(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.finance_budgets(owner_id text NOT NULL,id uuid NOT NULL,title text NOT NULL CHECK(length(btrim(title)) BETWEEN 1 AND 500),from_on date NOT NULL,to_on date NOT NULL,CHECK(from_on<=to_on),amount double precision NOT NULL CHECK(amount>=0 AND amount<=9007199254740991 AND amount=floor(amount)),domain text CHECK(domain IN ('food','sleep','exercise','household','wardrobe','work','learning')),category text CHECK(length(btrim(category)) BETWEEN 1 AND 100),PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.finance_contracts(owner_id text NOT NULL,id uuid NOT NULL,title text NOT NULL CHECK(length(btrim(title)) BETWEEN 1 AND 500),state text NOT NULL CHECK(state IN ('active','paused','ended')),PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.finance_bills(owner_id text NOT NULL,id uuid NOT NULL,title text NOT NULL CHECK(length(btrim(title)) BETWEEN 1 AND 500),contract_id uuid,amount double precision NOT NULL CHECK(amount>=0 AND amount<=9007199254740991 AND amount=floor(amount)),due_on date,state text NOT NULL CHECK(state IN ('open','cancelled')),FOREIGN KEY(owner_id,contract_id) REFERENCES lp2.finance_contracts(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.bill_matches(owner_id text NOT NULL,id uuid NOT NULL,bill_id uuid NOT NULL,transaction_id uuid NOT NULL,amount double precision NOT NULL CHECK(amount>0 AND amount<=9007199254740991 AND amount=floor(amount)),FOREIGN KEY(owner_id,bill_id) REFERENCES lp2.finance_bills(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,transaction_id) REFERENCES lp2.transactions(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE INDEX IF NOT EXISTS account_postings_transaction_id_idx ON lp2.account_postings(owner_id,transaction_id);
CREATE INDEX IF NOT EXISTS account_postings_account_id_idx ON lp2.account_postings(owner_id,account_id);
CREATE INDEX IF NOT EXISTS transaction_domain_allocations_transaction_id_idx ON lp2.transaction_domain_allocations(owner_id,transaction_id);
CREATE INDEX IF NOT EXISTS transaction_domain_allocations_refund_of_allocation_id_idx ON lp2.transaction_domain_allocations(owner_id,refund_of_allocation_id);
CREATE INDEX IF NOT EXISTS bill_matches_transaction_id_idx ON lp2.bill_matches(owner_id,transaction_id);
CREATE INDEX IF NOT EXISTS bill_matches_bill_id_idx ON lp2.bill_matches(owner_id,bill_id);
CREATE INDEX IF NOT EXISTS finance_bills_contract_id_idx ON lp2.finance_bills(owner_id,contract_id);
CREATE OR REPLACE FUNCTION lp2.check_finance(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM lp2.transaction_domain_allocations a JOIN lp2.records r ON r.owner_id=a.owner_id AND r.id=a.id JOIN lp2.transactions t ON t.owner_id=a.owner_id AND t.id=a.transaction_id LEFT JOIN lp2.transaction_domain_allocations o ON o.owner_id=a.owner_id AND o.id=a.refund_of_allocation_id LEFT JOIN lp2.records ore ON ore.owner_id=o.owner_id AND ore.id=o.id WHERE a.owner_id=scope AND (a.transaction_id=target OR a.id=target) AND r.status='active' AND ((t.kind='refund' AND (o.id IS NULL OR ore.status<>'active' OR o.transaction_id IS DISTINCT FROM t.refund_of OR o.domain IS DISTINCT FROM a.domain OR o.category IS DISTINCT FROM a.category)) OR (t.kind<>'refund' AND a.refund_of_allocation_id IS NOT NULL))) OR EXISTS(SELECT 1 FROM lp2.transaction_domain_allocations a WHERE a.owner_id=scope AND (a.transaction_id=target OR a.id=target) AND (SELECT COALESCE(sum(f.amount::bigint::numeric),0) FROM lp2.transaction_domain_allocations f JOIN lp2.records fr ON fr.owner_id=f.owner_id AND fr.id=f.id WHERE f.owner_id=a.owner_id AND f.refund_of_allocation_id=a.id AND fr.status='active')>a.amount::bigint::numeric) THEN RAISE EXCEPTION 'LP2 finance invariant: refund allocation' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.account_postings p JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.id JOIN lp2.transactions t ON t.owner_id=p.owner_id AND t.id=p.transaction_id JOIN lp2.records tr ON tr.owner_id=t.owner_id AND tr.id=t.id JOIN lp2.records ar ON ar.owner_id=p.owner_id AND ar.id=p.account_id WHERE p.owner_id=scope AND (p.transaction_id=target OR p.account_id=target) AND r.status='active' AND (tr.status<>'active' OR ar.status<>'active' OR t.account_id IS NOT NULL OR (t.kind='expense' AND p.direction<>'out') OR (t.kind IN ('income','refund') AND p.direction<>'in'))) THEN RAISE EXCEPTION 'LP2 finance invariant: posting parent or direction' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.transactions t JOIN lp2.records r ON r.owner_id=t.owner_id AND r.id=t.id LEFT JOIN LATERAL (SELECT COALESCE(sum(p.amount::bigint::numeric) FILTER(WHERE p.direction='in'),0) incoming,COALESCE(sum(p.amount::bigint::numeric) FILTER(WHERE p.direction='out'),0) outgoing,count(DISTINCT p.account_id) accounts,count(*) legs FROM lp2.account_postings p JOIN lp2.records pr ON pr.owner_id=p.owner_id AND pr.id=p.id WHERE p.owner_id=t.owner_id AND p.transaction_id=t.id AND pr.status='active') p ON true WHERE t.owner_id=scope AND t.id=target AND r.status='active' AND ((t.kind='transfer' AND (p.incoming<>t.amount::bigint::numeric OR p.outgoing<>t.amount::bigint::numeric OR p.accounts<>2 OR p.legs<>2)) OR (t.kind<>'transfer' AND p.incoming+p.outgoing>t.amount::bigint::numeric))) THEN RAISE EXCEPTION 'LP2 finance invariant: posting total' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.transaction_domain_allocations a JOIN lp2.records r ON r.owner_id=a.owner_id AND r.id=a.id JOIN lp2.transactions t ON t.owner_id=a.owner_id AND t.id=a.transaction_id JOIN lp2.records tr ON tr.owner_id=t.owner_id AND tr.id=t.id WHERE a.owner_id=scope AND (a.transaction_id=target OR a.id=target) AND r.status='active' AND (tr.status<>'active' OR t.purchase_id IS NOT NULL OR t.kind='transfer')) OR EXISTS(SELECT 1 FROM lp2.transactions t WHERE t.owner_id=scope AND t.id=target AND (SELECT COALESCE(sum(a.amount::bigint::numeric),0) FROM lp2.transaction_domain_allocations a JOIN lp2.records r ON r.owner_id=a.owner_id AND r.id=a.id WHERE a.owner_id=t.owner_id AND a.transaction_id=t.id AND r.status='active')>t.amount::bigint::numeric) THEN RAISE EXCEPTION 'LP2 finance invariant: allocation' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.bill_matches m JOIN lp2.records r ON r.owner_id=m.owner_id AND r.id=m.id JOIN lp2.finance_bills b ON b.owner_id=m.owner_id AND b.id=m.bill_id JOIN lp2.records br ON br.owner_id=b.owner_id AND br.id=b.id JOIN lp2.transactions t ON t.owner_id=m.owner_id AND t.id=m.transaction_id JOIN lp2.records tr ON tr.owner_id=t.owner_id AND tr.id=t.id WHERE m.owner_id=scope AND (m.transaction_id=target OR m.bill_id=target) AND r.status='active' AND (br.status<>'active' OR b.state<>'open' OR tr.status<>'active' OR t.kind<>'expense')) THEN RAISE EXCEPTION 'LP2 finance invariant: match parent' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.finance_bills b WHERE b.owner_id=scope AND b.id=target AND (SELECT COALESCE(sum(m.amount::bigint::numeric),0) FROM lp2.bill_matches m JOIN lp2.records r ON r.owner_id=m.owner_id AND r.id=m.id WHERE m.owner_id=b.owner_id AND m.bill_id=b.id AND r.status='active')>b.amount::bigint::numeric) OR EXISTS(SELECT 1 FROM lp2.transactions t WHERE t.owner_id=scope AND t.id=target AND (SELECT COALESCE(sum(m.amount::bigint::numeric),0) FROM lp2.bill_matches m JOIN lp2.records r ON r.owner_id=m.owner_id AND r.id=m.id WHERE m.owner_id=t.owner_id AND m.transaction_id=t.id AND r.status='active')>t.amount::bigint::numeric-(SELECT COALESCE(sum(f.amount::bigint::numeric),0) FROM lp2.transactions f JOIN lp2.records r ON r.owner_id=f.owner_id AND r.id=f.id WHERE f.owner_id=t.owner_id AND f.refund_of=t.id AND r.status='active')) THEN RAISE EXCEPTION 'LP2 finance invariant: match total' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_finance_affected(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$ DECLARE affected uuid; BEGIN
 FOR affected IN SELECT target UNION SELECT transaction_id FROM lp2.account_postings WHERE owner_id=scope AND id=target UNION SELECT transaction_id FROM lp2.transaction_domain_allocations WHERE owner_id=scope AND (id=target OR refund_of_allocation_id=target) UNION SELECT transaction_id FROM lp2.bill_matches WHERE owner_id=scope AND id=target UNION SELECT bill_id FROM lp2.bill_matches WHERE owner_id=scope AND id=target UNION SELECT refund_of FROM lp2.transactions WHERE owner_id=scope AND id=target AND refund_of IS NOT NULL
 LOOP PERFORM lp2.check_finance(scope,affected); END LOOP;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_finance_trigger() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE fact jsonb; key text; BEGIN
 IF TG_OP<>'DELETE' THEN fact:=to_jsonb(NEW); FOR key IN SELECT DISTINCT value FROM jsonb_each_text(fact) WHERE jsonb_each_text.key IN ('id','transaction_id','account_id','bill_id','refund_of','refund_of_allocation_id') AND value IS NOT NULL LOOP PERFORM lp2.check_finance_affected(NEW.owner_id,key::uuid); END LOOP; END IF;
 IF TG_OP<>'INSERT' THEN fact:=to_jsonb(OLD); FOR key IN SELECT DISTINCT value FROM jsonb_each_text(fact) WHERE jsonb_each_text.key IN ('id','transaction_id','account_id','bill_id','refund_of','refund_of_allocation_id') AND value IS NOT NULL LOOP PERFORM lp2.check_finance_affected(OLD.owner_id,key::uuid); END LOOP; END IF; RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS finance_rules ON lp2.records; CREATE CONSTRAINT TRIGGER finance_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_finance_trigger();
DROP TRIGGER IF EXISTS finance_rules ON lp2.transactions; CREATE CONSTRAINT TRIGGER finance_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.transactions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_finance_trigger();
DROP TRIGGER IF EXISTS finance_rules ON lp2.account_initial_balances; CREATE CONSTRAINT TRIGGER finance_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.account_initial_balances DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_finance_trigger();
DROP TRIGGER IF EXISTS finance_rules ON lp2.finance_transaction_details; CREATE CONSTRAINT TRIGGER finance_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.finance_transaction_details DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_finance_trigger();
DROP TRIGGER IF EXISTS finance_rules ON lp2.account_postings; CREATE CONSTRAINT TRIGGER finance_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.account_postings DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_finance_trigger();
DROP TRIGGER IF EXISTS finance_rules ON lp2.transaction_domain_allocations; CREATE CONSTRAINT TRIGGER finance_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.transaction_domain_allocations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_finance_trigger();
DROP TRIGGER IF EXISTS finance_rules ON lp2.finance_budgets; CREATE CONSTRAINT TRIGGER finance_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.finance_budgets DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_finance_trigger();
DROP TRIGGER IF EXISTS finance_rules ON lp2.finance_contracts; CREATE CONSTRAINT TRIGGER finance_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.finance_contracts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_finance_trigger();
DROP TRIGGER IF EXISTS finance_rules ON lp2.finance_bills; CREATE CONSTRAINT TRIGGER finance_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.finance_bills DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_finance_trigger();
DROP TRIGGER IF EXISTS finance_rules ON lp2.bill_matches; CREATE CONSTRAINT TRIGGER finance_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.bill_matches DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_finance_trigger();


CREATE TABLE IF NOT EXISTS lp2.ingestion_connections(owner_id text NOT NULL,id uuid NOT NULL,method text NOT NULL CHECK(method IN ('manual','file','synthetic','ai')),PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.source_connections(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.ingestion_items(owner_id text NOT NULL,id uuid NOT NULL,observed_on date,received_at timestamptz NOT NULL DEFAULT now(),interpretation_revision integer NOT NULL CHECK(interpretation_revision>0),reason text NOT NULL,PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.source_items(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.ingestion_interpretations(owner_id text NOT NULL,source_item_id uuid NOT NULL,revision integer NOT NULL CHECK(revision>0),candidate jsonb,PRIMARY KEY(owner_id,source_item_id,revision),FOREIGN KEY(owner_id,source_item_id) REFERENCES lp2.source_items(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.ingestion_effects(owner_id text NOT NULL,source_item_id uuid NOT NULL,record_id uuid NOT NULL,applied_revision integer NOT NULL CHECK(applied_revision>0),PRIMARY KEY(owner_id,source_item_id,record_id),FOREIGN KEY(owner_id,source_item_id) REFERENCES lp2.source_items(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,record_id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.source_rules(owner_id text NOT NULL,id uuid NOT NULL,connection_id uuid NOT NULL,max_amount double precision NOT NULL CHECK(max_amount BETWEEN 1 AND 9007199254740991 AND max_amount=floor(max_amount)),max_quantity numeric NOT NULL CHECK(max_quantity>0 AND max_quantity<=1000000000 AND max_quantity=round(max_quantity,6)),valid_from date NOT NULL,valid_to date NOT NULL,enabled boolean NOT NULL,CHECK(valid_from<=valid_to),PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,connection_id) REFERENCES lp2.source_connections(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.source_rule_products(owner_id text NOT NULL,rule_id uuid NOT NULL,product_id uuid NOT NULL,PRIMARY KEY(owner_id,rule_id,product_id),FOREIGN KEY(owner_id,rule_id) REFERENCES lp2.source_rules(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,product_id) REFERENCES lp2.products(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
-- Durable evidence of the exact rule version and conditions that applied an item without confirmation.
CREATE TABLE IF NOT EXISTS lp2.ingestion_rule_applications(owner_id text NOT NULL,source_item_id uuid NOT NULL,rule_id uuid NOT NULL,rule_revision integer NOT NULL CHECK(rule_revision>0),connection_id uuid NOT NULL,
 max_amount double precision NOT NULL CHECK(max_amount BETWEEN 1 AND 9007199254740991 AND max_amount=floor(max_amount)),max_quantity numeric NOT NULL CHECK(max_quantity>0 AND max_quantity<=1000000000 AND max_quantity=round(max_quantity,6)),
 valid_from date NOT NULL,valid_to date NOT NULL,product_ids uuid[] NOT NULL CHECK(cardinality(product_ids) BETWEEN 1 AND 100),CHECK(valid_from<=valid_to),
 PRIMARY KEY(owner_id,source_item_id),FOREIGN KEY(owner_id,source_item_id) REFERENCES lp2.source_items(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,rule_id) REFERENCES lp2.source_rules(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,connection_id) REFERENCES lp2.source_connections(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
-- A changed source version reviewed against the facts an earlier version created: the exact record revisions it was compared with.
CREATE TABLE IF NOT EXISTS lp2.ingestion_link_decisions(owner_id text NOT NULL,source_item_id uuid NOT NULL,decision_revision integer NOT NULL CHECK(decision_revision>0),action text NOT NULL CHECK(action IN ('link','unlink')),
 PRIMARY KEY(owner_id,source_item_id,decision_revision),FOREIGN KEY(owner_id,source_item_id) REFERENCES lp2.source_items(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.ingestion_links(owner_id text NOT NULL,source_item_id uuid NOT NULL,decision_revision integer NOT NULL CHECK(decision_revision>0),record_id uuid NOT NULL,linked_revision integer NOT NULL CHECK(linked_revision>0),
 PRIMARY KEY(owner_id,source_item_id,decision_revision,record_id),FOREIGN KEY(owner_id,source_item_id) REFERENCES lp2.source_items(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,record_id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(owner_id,source_item_id,decision_revision) REFERENCES lp2.ingestion_link_decisions(owner_id,source_item_id,decision_revision) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE INDEX IF NOT EXISTS ingestion_source_identity ON lp2.source_items(owner_id,connection_id,external_id,source_revision,content_hash);
CREATE INDEX IF NOT EXISTS ingestion_effect_target ON lp2.ingestion_effects(owner_id,record_id);
CREATE INDEX IF NOT EXISTS source_rule_connection ON lp2.source_rules(owner_id,connection_id);
CREATE OR REPLACE FUNCTION lp2.check_ingestion_item(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM lp2.ingestion_items i JOIN lp2.source_items s USING(owner_id,id) LEFT JOIN lp2.ingestion_interpretations c ON c.owner_id=i.owner_id AND c.source_item_id=i.id AND c.revision=i.interpretation_revision WHERE i.owner_id=scope AND i.id=target AND (c.source_item_id IS NULL OR (s.state='applied' AND NOT EXISTS(SELECT 1 FROM lp2.ingestion_effects e WHERE e.owner_id=i.owner_id AND e.source_item_id=i.id)))) THEN RAISE EXCEPTION 'LP2 ingestion invariant: interpretation or application' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.ingestion_items i WHERE i.owner_id=scope AND i.id=target AND
  ((SELECT count(*) FROM lp2.ingestion_interpretations v WHERE v.owner_id=i.owner_id AND v.source_item_id=i.id)<>i.interpretation_revision
   OR EXISTS(SELECT 1 FROM lp2.ingestion_interpretations v WHERE v.owner_id=i.owner_id AND v.source_item_id=i.id AND v.revision>i.interpretation_revision)))
  OR EXISTS(SELECT 1 FROM lp2.ingestion_interpretations v WHERE v.owner_id=scope AND v.source_item_id=target AND NOT EXISTS(SELECT 1 FROM lp2.ingestion_items i WHERE i.owner_id=v.owner_id AND i.id=v.source_item_id)) THEN
  RAISE EXCEPTION 'LP2 ingestion invariant: continuous interpretation history' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.ingestion_effects e JOIN lp2.records r ON r.owner_id=e.owner_id AND r.id=e.record_id WHERE e.owner_id=scope AND e.source_item_id=target AND (r.source_item_id IS DISTINCT FROM e.source_item_id OR r.revision<e.applied_revision)) THEN RAISE EXCEPTION 'LP2 ingestion invariant: effect provenance' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.source_items s WHERE s.owner_id=scope AND s.id=target AND ((s.state='reconciled')<>COALESCE((SELECT d.action='link' FROM lp2.ingestion_link_decisions d WHERE d.owner_id=s.owner_id AND d.source_item_id=s.id ORDER BY d.decision_revision DESC LIMIT 1),false)
  OR (s.state='reconciled' AND EXISTS(SELECT 1 FROM lp2.ingestion_effects e WHERE e.owner_id=s.owner_id AND e.source_item_id=s.id))))
  OR EXISTS(SELECT 1 FROM lp2.ingestion_links l JOIN lp2.records r ON r.owner_id=l.owner_id AND r.id=l.record_id WHERE l.owner_id=scope AND l.source_item_id=target AND r.revision<l.linked_revision)
  OR EXISTS(SELECT 1 FROM lp2.ingestion_rule_applications a JOIN lp2.source_items s ON s.owner_id=a.owner_id AND s.id=a.source_item_id WHERE a.owner_id=scope AND a.source_item_id=target AND a.connection_id<>s.connection_id) THEN
  RAISE EXCEPTION 'LP2 ingestion invariant: reviewed link or rule evidence' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.ingestion_link_decisions d JOIN lp2.records r ON r.owner_id=d.owner_id AND r.id=d.source_item_id WHERE d.owner_id=scope AND d.source_item_id=target AND
  (d.decision_revision>r.revision OR (d.action='link' AND NOT EXISTS(SELECT 1 FROM lp2.ingestion_links l WHERE l.owner_id=d.owner_id AND l.source_item_id=d.source_item_id AND l.decision_revision=d.decision_revision))))
  OR EXISTS(SELECT 1 FROM lp2.ingestion_links l JOIN lp2.ingestion_link_decisions d USING(owner_id,source_item_id,decision_revision) WHERE l.owner_id=scope AND l.source_item_id=target AND d.action<>'link')
  OR EXISTS(SELECT 1 FROM (SELECT action,lag(action) OVER(ORDER BY decision_revision) AS previous FROM lp2.ingestion_link_decisions WHERE owner_id=scope AND source_item_id=target) d WHERE (d.action='unlink' AND d.previous IS DISTINCT FROM 'link') OR (d.action='link' AND d.previous='link')) THEN
  RAISE EXCEPTION 'LP2 ingestion invariant: link decision history' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.ingestion_rules_trigger() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE scope text; target uuid; linked uuid; previous_scope text; previous_target uuid; BEGIN
 scope:=CASE WHEN TG_OP='DELETE' THEN OLD.owner_id ELSE NEW.owner_id END;
 IF TG_TABLE_NAME IN ('ingestion_interpretations','ingestion_effects','ingestion_links','ingestion_link_decisions','ingestion_rule_applications') THEN target:=CASE WHEN TG_OP='DELETE' THEN OLD.source_item_id ELSE NEW.source_item_id END;
 ELSE target:=CASE WHEN TG_OP='DELETE' THEN OLD.id ELSE NEW.id END; END IF;
 PERFORM lp2.check_ingestion_item(scope,target);
 IF TG_OP='UPDATE' THEN
  previous_scope:=OLD.owner_id;
  IF TG_TABLE_NAME IN ('ingestion_interpretations','ingestion_effects','ingestion_links','ingestion_link_decisions','ingestion_rule_applications') THEN previous_target:=OLD.source_item_id; ELSE previous_target:=OLD.id; END IF;
  IF previous_scope IS DISTINCT FROM scope OR previous_target IS DISTINCT FROM target THEN PERFORM lp2.check_ingestion_item(previous_scope,previous_target); END IF;
 END IF;
 IF TG_TABLE_NAME='records' THEN FOR linked IN SELECT source_item_id FROM lp2.ingestion_effects WHERE owner_id=scope AND record_id=target UNION SELECT source_item_id FROM lp2.ingestion_links WHERE owner_id=scope AND record_id=target LOOP PERFORM lp2.check_ingestion_item(scope,linked); END LOOP; END IF;
 RETURN NULL; END $$;
DROP TRIGGER IF EXISTS ingestion_rules ON lp2.ingestion_items; CREATE CONSTRAINT TRIGGER ingestion_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.ingestion_items DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.ingestion_rules_trigger();
DROP TRIGGER IF EXISTS ingestion_rules ON lp2.ingestion_interpretations; CREATE CONSTRAINT TRIGGER ingestion_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.ingestion_interpretations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.ingestion_rules_trigger();
DROP TRIGGER IF EXISTS ingestion_rules ON lp2.ingestion_effects; CREATE CONSTRAINT TRIGGER ingestion_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.ingestion_effects DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.ingestion_rules_trigger();
DROP TRIGGER IF EXISTS ingestion_rules ON lp2.ingestion_links; CREATE CONSTRAINT TRIGGER ingestion_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.ingestion_links DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.ingestion_rules_trigger();
DROP TRIGGER IF EXISTS ingestion_rules ON lp2.ingestion_link_decisions; CREATE CONSTRAINT TRIGGER ingestion_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.ingestion_link_decisions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.ingestion_rules_trigger();
DROP TRIGGER IF EXISTS ingestion_rules ON lp2.ingestion_rule_applications; CREATE CONSTRAINT TRIGGER ingestion_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.ingestion_rule_applications DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.ingestion_rules_trigger();
DROP TRIGGER IF EXISTS ingestion_rules ON lp2.source_items; CREATE CONSTRAINT TRIGGER ingestion_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.source_items DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.ingestion_rules_trigger();
DROP TRIGGER IF EXISTS ingestion_rules ON lp2.records; CREATE CONSTRAINT TRIGGER ingestion_rules AFTER INSERT OR UPDATE OR DELETE ON lp2.records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.ingestion_rules_trigger();
CREATE OR REPLACE FUNCTION lp2.keep_ingestion_interpretations() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 -- Full erasure (ingestion.erase) may only empty an interpretation's candidate; every other change stays refused.
 -- Nested so that NEW.candidate is read only on the table that has it.
 IF TG_TABLE_NAME='ingestion_interpretations' AND TG_OP='UPDATE' THEN
  IF NEW.candidate IS NULL AND NEW.owner_id=OLD.owner_id AND NEW.source_item_id=OLD.source_item_id AND NEW.revision=OLD.revision THEN RETURN NEW; END IF;
 END IF;
 RAISE EXCEPTION 'LP2 ingestion invariant: interpretations are immutable' USING ERRCODE='23514'; END $$;
DROP TRIGGER IF EXISTS ingestion_interpretations_immutable ON lp2.ingestion_interpretations;
CREATE TRIGGER ingestion_interpretations_immutable BEFORE UPDATE OR DELETE ON lp2.ingestion_interpretations FOR EACH ROW EXECUTE FUNCTION lp2.keep_ingestion_interpretations();
DROP TRIGGER IF EXISTS ingestion_links_immutable ON lp2.ingestion_links;
CREATE TRIGGER ingestion_links_immutable BEFORE UPDATE OR DELETE ON lp2.ingestion_links FOR EACH ROW EXECUTE FUNCTION lp2.keep_ingestion_interpretations();
DROP TRIGGER IF EXISTS ingestion_link_decisions_immutable ON lp2.ingestion_link_decisions;
CREATE TRIGGER ingestion_link_decisions_immutable BEFORE UPDATE OR DELETE ON lp2.ingestion_link_decisions FOR EACH ROW EXECUTE FUNCTION lp2.keep_ingestion_interpretations();
DROP TRIGGER IF EXISTS ingestion_rule_applications_immutable ON lp2.ingestion_rule_applications;
CREATE TRIGGER ingestion_rule_applications_immutable BEFORE UPDATE OR DELETE ON lp2.ingestion_rule_applications FOR EACH ROW EXECUTE FUNCTION lp2.keep_ingestion_interpretations();


CREATE TABLE IF NOT EXISTS lp2.ai_permissions(owner_id text NOT NULL,id uuid NOT NULL,purpose text NOT NULL CHECK(purpose IN ('food_planning','short_text_candidates','learning_plan','spending_review','search_help')),destination text NOT NULL CHECK(destination IN ('synthetic','sign_in_with_chatgpt')),
 period_from date NOT NULL,period_to date NOT NULL,timezone text NOT NULL CHECK(timezone ~ '^[A-Za-z][A-Za-z0-9_+/-]{0,63}$'),granted_at timestamptz NOT NULL,expires_at timestamptz NOT NULL,connection_id uuid NOT NULL,
 PRIMARY KEY(owner_id,id),UNIQUE(owner_id,connection_id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,connection_id) REFERENCES lp2.source_connections(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 CHECK(period_from<=period_to AND period_to-period_from<31),CHECK(isfinite(granted_at) AND isfinite(expires_at) AND expires_at>granted_at));
CREATE TABLE IF NOT EXISTS lp2.ai_contexts(owner_id text NOT NULL,id uuid NOT NULL,permission_id uuid NOT NULL,permission_revision integer NOT NULL CHECK(permission_revision>0),
 purpose text NOT NULL CHECK(purpose IN ('food_planning','short_text_candidates','learning_plan','spending_review','search_help')),destination text NOT NULL CHECK(destination IN ('synthetic','sign_in_with_chatgpt')),
 shopping_from date NOT NULL,shopping_to date NOT NULL,nutrition_from date,nutrition_to date,rule_version text NOT NULL CHECK(length(rule_version) BETWEEN 1 AND 100),model_version text CHECK(length(model_version) BETWEEN 1 AND 200),
 created_at timestamptz NOT NULL,expires_at timestamptz NOT NULL,state text NOT NULL CHECK(state IN ('built','sent','revoked')),sent_at timestamptz,
 PRIMARY KEY(owner_id,id),FOREIGN KEY(owner_id,id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,permission_id) REFERENCES lp2.ai_permissions(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
 CHECK(shopping_from<=shopping_to),CHECK((nutrition_from IS NULL)=(nutrition_to IS NULL) AND (nutrition_from IS NULL OR nutrition_from<=nutrition_to)),
 CHECK(isfinite(created_at) AND isfinite(expires_at) AND (sent_at IS NULL OR isfinite(sent_at))),CHECK(expires_at>created_at AND expires_at<=created_at+interval '30 minutes'),CHECK(state<>'built' OR sent_at IS NULL),CHECK(state<>'sent' OR sent_at IS NOT NULL));
CREATE INDEX IF NOT EXISTS ai_contexts_permission_idx ON lp2.ai_contexts(owner_id,permission_id);
CREATE TABLE IF NOT EXISTS lp2.ai_context_refs(owner_id text NOT NULL,context_id uuid NOT NULL,record_id uuid NOT NULL,record_type text NOT NULL CHECK(length(record_type) BETWEEN 1 AND 100),revision integer NOT NULL CHECK(revision>0),
 PRIMARY KEY(owner_id,context_id,record_id),FOREIGN KEY(owner_id,context_id) REFERENCES lp2.ai_contexts(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,record_id) REFERENCES lp2.records(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.ai_context_gaps(owner_id text NOT NULL,context_id uuid NOT NULL,ordinal integer NOT NULL CHECK(ordinal BETWEEN 0 AND 999),kind text NOT NULL CHECK(kind IN ('shortage_unknown','nutrient_unknown','coverage_unknown')),
 subject_id uuid,reason text NOT NULL CHECK(length(reason) BETWEEN 1 AND 100),count integer CHECK(count>=0),PRIMARY KEY(owner_id,context_id,ordinal),FOREIGN KEY(owner_id,context_id) REFERENCES lp2.ai_contexts(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE IF NOT EXISTS lp2.ai_context_proposals(owner_id text NOT NULL,source_item_id uuid NOT NULL,context_id uuid NOT NULL,ordinal integer NOT NULL CHECK(ordinal BETWEEN 0 AND 99),
 PRIMARY KEY(owner_id,source_item_id),UNIQUE(owner_id,context_id,ordinal),FOREIGN KEY(owner_id,source_item_id) REFERENCES lp2.source_items(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(owner_id,context_id) REFERENCES lp2.ai_contexts(owner_id,id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED);
CREATE OR REPLACE FUNCTION lp2.check_ai_context(scope text,key uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
 IF EXISTS(SELECT 1 FROM lp2.ai_permissions p LEFT JOIN lp2.records r ON r.owner_id=p.owner_id AND r.id=p.id LEFT JOIN lp2.ingestion_connections c ON c.owner_id=p.owner_id AND c.id=p.connection_id
  WHERE p.owner_id=scope AND (p.id=key OR p.connection_id=key) AND (r.record_type IS DISTINCT FROM 'ai_permission' OR r.status NOT IN ('active','cancelled') OR c.method IS DISTINCT FROM 'ai')) THEN RAISE EXCEPTION 'LP2 ai context invariant: permission' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.ai_contexts x JOIN lp2.ai_permissions p ON p.owner_id=x.owner_id AND p.id=x.permission_id LEFT JOIN lp2.records r ON r.owner_id=x.owner_id AND r.id=x.id
  WHERE x.owner_id=scope AND (x.id=key OR x.permission_id=key) AND (r.record_type IS DISTINCT FROM 'ai_context' OR x.purpose<>p.purpose OR x.destination<>p.destination OR x.expires_at>p.expires_at
  OR x.shopping_from<p.period_from OR x.shopping_to>p.period_to OR x.nutrition_from<p.period_from OR x.nutrition_to>p.period_to)) THEN RAISE EXCEPTION 'LP2 ai context invariant: context' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.ai_context_proposals a JOIN lp2.ai_contexts x ON x.owner_id=a.owner_id AND x.id=a.context_id JOIN lp2.ai_permissions p ON p.owner_id=x.owner_id AND p.id=x.permission_id
  JOIN lp2.source_items s ON s.owner_id=a.owner_id AND s.id=a.source_item_id WHERE a.owner_id=scope AND (a.context_id=key OR a.source_item_id=key) AND (s.connection_id<>p.connection_id OR x.state='built')) THEN RAISE EXCEPTION 'LP2 ai context invariant: proposal' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_ai_context_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE row jsonb; BEGIN
 row:=to_jsonb(CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END);
 PERFORM lp2.check_ai_context(row->>'owner_id',COALESCE(row->>'context_id',row->>'id')::uuid);
 IF TG_TABLE_NAME='ai_context_proposals' THEN PERFORM lp2.check_ai_context(row->>'owner_id',(row->>'source_item_id')::uuid); END IF;
 IF TG_TABLE_NAME='ai_permissions' THEN PERFORM lp2.check_ai_context(row->>'owner_id',(row->>'connection_id')::uuid); END IF;
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS ai_context_rules ON lp2.ai_permissions; CREATE CONSTRAINT TRIGGER ai_context_rules AFTER INSERT OR UPDATE ON lp2.ai_permissions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_ai_context_trigger();
DROP TRIGGER IF EXISTS ai_context_rules ON lp2.ai_contexts; CREATE CONSTRAINT TRIGGER ai_context_rules AFTER INSERT OR UPDATE ON lp2.ai_contexts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_ai_context_trigger();
DROP TRIGGER IF EXISTS ai_context_rules ON lp2.ai_context_proposals; CREATE CONSTRAINT TRIGGER ai_context_rules AFTER INSERT OR UPDATE ON lp2.ai_context_proposals DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_ai_context_trigger();
DROP TRIGGER IF EXISTS ai_context_rules ON lp2.records; CREATE CONSTRAINT TRIGGER ai_context_rules AFTER INSERT OR UPDATE ON lp2.records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.record_type IN ('ai_permission','ai_context')) EXECUTE FUNCTION lp2.check_ai_context_trigger();
-- A permission and what a manifest read never change; a Context only moves its state forward.
CREATE OR REPLACE FUNCTION lp2.ai_context_history_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_TABLE_NAME='ai_contexts' AND TG_OP='UPDATE' AND (to_jsonb(NEW)-'state'-'sent_at')=(to_jsonb(OLD)-'state'-'sent_at') AND OLD.state<>'revoked' AND (NEW.state='revoked' OR (OLD.state='built' AND NEW.state='sent')) THEN RETURN NEW; END IF;
 RAISE EXCEPTION 'LP2 ai context invariant: permissions and manifests are immutable' USING ERRCODE='23514';
END $$;
DROP TRIGGER IF EXISTS ai_context_history ON lp2.ai_permissions; CREATE TRIGGER ai_context_history BEFORE UPDATE OR DELETE ON lp2.ai_permissions FOR EACH ROW EXECUTE FUNCTION lp2.ai_context_history_guard();
DROP TRIGGER IF EXISTS ai_context_history ON lp2.ai_contexts; CREATE TRIGGER ai_context_history BEFORE UPDATE OR DELETE ON lp2.ai_contexts FOR EACH ROW EXECUTE FUNCTION lp2.ai_context_history_guard();
DROP TRIGGER IF EXISTS ai_context_history ON lp2.ai_context_refs; CREATE TRIGGER ai_context_history BEFORE UPDATE OR DELETE ON lp2.ai_context_refs FOR EACH ROW EXECUTE FUNCTION lp2.ai_context_history_guard();
DROP TRIGGER IF EXISTS ai_context_history ON lp2.ai_context_gaps; CREATE TRIGGER ai_context_history BEFORE UPDATE OR DELETE ON lp2.ai_context_gaps FOR EACH ROW EXECUTE FUNCTION lp2.ai_context_history_guard();
DROP TRIGGER IF EXISTS ai_context_history ON lp2.ai_context_proposals; CREATE TRIGGER ai_context_history BEFORE UPDATE OR DELETE ON lp2.ai_context_proposals FOR EACH ROW EXECUTE FUNCTION lp2.ai_context_history_guard();

-- A work background or a protected slot (#97, occupancy <> 'reserved') occupies no time: its kind is fixed at creation, and it is never
-- the plan of an actual, a Task's reserved time, a food plan or an exercise plan, whichever writer links it.
CREATE OR REPLACE FUNCTION lp2.check_schedule_occupancy() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.occupancy IS DISTINCT FROM OLD.occupancy THEN RAISE EXCEPTION 'LP2 schedule occupancy is immutable' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS immutable_occupancy ON lp2.schedules;
CREATE TRIGGER immutable_occupancy BEFORE UPDATE ON lp2.schedules FOR EACH ROW EXECUTE FUNCTION lp2.check_schedule_occupancy();
CREATE OR REPLACE FUNCTION lp2.check_background_relations() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target uuid := (to_jsonb(NEW)->>CASE WHEN TG_TABLE_NAME='schedules' THEN 'id' ELSE 'schedule_id' END)::uuid;
BEGIN
 IF target IS NULL OR NOT EXISTS(SELECT 1 FROM lp2.schedules s WHERE s.owner_id=NEW.owner_id AND s.id=target AND s.occupancy<>'reserved') THEN RETURN NULL; END IF;
 IF EXISTS(SELECT 1 FROM lp2.schedule_activity_links WHERE owner_id=NEW.owner_id AND schedule_id=target)
 OR EXISTS(SELECT 1 FROM lp2.task_schedule_links WHERE owner_id=NEW.owner_id AND schedule_id=target)
 OR EXISTS(SELECT 1 FROM lp2.food_entries WHERE owner_id=NEW.owner_id AND schedule_id=target)
 OR EXISTS(SELECT 1 FROM lp2.exercise_entries WHERE owner_id=NEW.owner_id AND schedule_id=target) THEN
 RAISE EXCEPTION 'LP2 background schedules cannot be related to actuals, tasks or specialist plans' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS background_relations ON lp2.schedules;
CREATE CONSTRAINT TRIGGER background_relations AFTER INSERT OR UPDATE ON lp2.schedules
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_background_relations();
DROP TRIGGER IF EXISTS background_relations ON lp2.schedule_activity_links;
CREATE CONSTRAINT TRIGGER background_relations AFTER INSERT OR UPDATE ON lp2.schedule_activity_links
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_background_relations();
DROP TRIGGER IF EXISTS background_relations ON lp2.task_schedule_links;
CREATE CONSTRAINT TRIGGER background_relations AFTER INSERT OR UPDATE ON lp2.task_schedule_links
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_background_relations();
DROP TRIGGER IF EXISTS background_relations ON lp2.food_entries;
CREATE CONSTRAINT TRIGGER background_relations AFTER INSERT OR UPDATE ON lp2.food_entries
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_background_relations();
DROP TRIGGER IF EXISTS background_relations ON lp2.exercise_entries;
CREATE CONSTRAINT TRIGGER background_relations AFTER INSERT OR UPDATE ON lp2.exercise_entries
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_background_relations();
-- Durable purchases are acquisition evidence, never consumable stock. Check only affected products.
CREATE OR REPLACE FUNCTION lp2.check_durable_stock(scope text,target uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM lp2.products p JOIN lp2.stock_movements m ON m.owner_id=p.owner_id AND m.product_id=p.id
 WHERE p.owner_id=scope AND p.id=target AND p.product_kind='durable') THEN
 RAISE EXCEPTION 'LP2 durable products cannot have consumable stock movements' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_durable_stock_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='products' THEN
  IF TG_OP<>'DELETE' THEN
   PERFORM lp2.check_durable_stock(NEW.owner_id,NEW.id);
   PERFORM lp2.check_wardrobe_item(t.owner_id,t.id) FROM lp2.owned_items t JOIN lp2.purchase_lines l ON l.owner_id=t.owner_id AND l.id=t.purchase_line_id
    WHERE l.owner_id=NEW.owner_id AND l.product_id=NEW.id;
  END IF;
 ELSE
  IF TG_OP<>'DELETE' THEN PERFORM lp2.check_durable_stock(NEW.owner_id,NEW.product_id); END IF;
  IF TG_OP<>'INSERT' THEN PERFORM lp2.check_durable_stock(OLD.owner_id,OLD.product_id); END IF;
 END IF; RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS durable_stock ON lp2.products;
CREATE CONSTRAINT TRIGGER durable_stock AFTER INSERT OR UPDATE OR DELETE ON lp2.products
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_durable_stock_trigger();
DROP TRIGGER IF EXISTS durable_stock ON lp2.stock_movements;
CREATE CONSTRAINT TRIGGER durable_stock AFTER INSERT OR UPDATE OR DELETE ON lp2.stock_movements
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_durable_stock_trigger();
CREATE OR REPLACE FUNCTION lp2.check_detail_type() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM lp2.records WHERE owner_id=NEW.owner_id AND id=NEW.id AND record_type=TG_ARGV[0]) THEN
 RAISE EXCEPTION 'LP2 detail record type mismatch' USING ERRCODE='23514'; END IF; RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS detail_type ON lp2.owner_settings;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.owner_settings
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('owner_settings');
DROP TRIGGER IF EXISTS detail_type ON lp2.ai_permissions;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.ai_permissions
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('ai_permission');
DROP TRIGGER IF EXISTS detail_type ON lp2.ai_contexts;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.ai_contexts
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('ai_context');
DROP TRIGGER IF EXISTS detail_type ON lp2.products;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.products
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('product');
DROP TRIGGER IF EXISTS detail_type ON lp2.purchases;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.purchases
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('purchase');
DROP TRIGGER IF EXISTS detail_type ON lp2.purchase_lines;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.purchase_lines
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('purchase_line');
DROP TRIGGER IF EXISTS detail_type ON lp2.stock_movements;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.stock_movements
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('stock_movement');
DROP TRIGGER IF EXISTS detail_type ON lp2.accounts;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.accounts
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('account');
DROP TRIGGER IF EXISTS detail_type ON lp2.transactions;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.transactions
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('transaction');
DROP TRIGGER IF EXISTS detail_type ON lp2.allocations;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.allocations
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('allocation');
DROP TRIGGER IF EXISTS detail_type ON lp2.source_connections;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.source_connections
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('source_connection');
DROP TRIGGER IF EXISTS detail_type ON lp2.source_items;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.source_items
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('source_item');
DROP TRIGGER IF EXISTS detail_type ON lp2.coverage;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.coverage
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('coverage');
DROP TRIGGER IF EXISTS detail_type ON lp2.activities;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.activities
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('activity');
DROP TRIGGER IF EXISTS detail_type ON lp2.schedules;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.schedules
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('schedule');
DROP TRIGGER IF EXISTS detail_type ON lp2.contexts;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.contexts
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('context');
DROP TRIGGER IF EXISTS detail_type ON lp2.routines;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.routines
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('routine');
DROP TRIGGER IF EXISTS detail_type ON lp2.tasks;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.tasks
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('task');
DROP TRIGGER IF EXISTS detail_type ON lp2.goals;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.goals
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('goal');
DROP TRIGGER IF EXISTS detail_type ON lp2.goal_progress;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.goal_progress
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('goal_progress');
DROP TRIGGER IF EXISTS detail_type ON lp2.goal_milestones;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.goal_milestones
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('goal_milestone');
DROP TRIGGER IF EXISTS detail_type ON lp2.procedures;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.procedures
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('procedure');
DROP TRIGGER IF EXISTS detail_type ON lp2.procedure_steps;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.procedure_steps
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('procedure_step');
DROP TRIGGER IF EXISTS detail_type ON lp2.sleep_observations;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.sleep_observations
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('sleep_observation');
DROP TRIGGER IF EXISTS detail_type ON lp2.health_measurements;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.health_measurements
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('health_measurement');
DROP TRIGGER IF EXISTS detail_type ON lp2.exercise_menus;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.exercise_menus
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('exercise_menu');
DROP TRIGGER IF EXISTS detail_type ON lp2.exercise_entries;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.exercise_entries
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('exercise_entry');
DROP TRIGGER IF EXISTS detail_type ON lp2.work_sessions;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.work_sessions
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('work_session');
DROP TRIGGER IF EXISTS detail_type ON lp2.learning_materials;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.learning_materials
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('learning_material');
DROP TRIGGER IF EXISTS detail_type ON lp2.learning_sessions;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.learning_sessions
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('learning_session');
DROP TRIGGER IF EXISTS detail_type ON lp2.owned_items;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.owned_items
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('owned_item');
DROP TRIGGER IF EXISTS detail_type ON lp2.outfits;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.outfits
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('outfit');
DROP TRIGGER IF EXISTS detail_type ON lp2.wears;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.wears
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('wear');
DROP TRIGGER IF EXISTS detail_type ON lp2.care_records;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.care_records
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('care');
DROP TRIGGER IF EXISTS detail_type ON lp2.household_chores;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.household_chores
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('household_chore');
DROP TRIGGER IF EXISTS detail_type ON lp2.inventory_states;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.inventory_states
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('inventory_state');
DROP TRIGGER IF EXISTS detail_type ON lp2.stock_observations;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.stock_observations
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('stock_observation');
DROP TRIGGER IF EXISTS detail_type ON lp2.food_entries;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.food_entries
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('food_entry');
DROP TRIGGER IF EXISTS detail_type ON lp2.household_consumptions;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.household_consumptions
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('household_consumption');
DROP TRIGGER IF EXISTS detail_type ON lp2.account_postings;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.account_postings
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('account_posting');
DROP TRIGGER IF EXISTS detail_type ON lp2.transaction_domain_allocations;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.transaction_domain_allocations
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('transaction_domain_allocation');
DROP TRIGGER IF EXISTS detail_type ON lp2.finance_budgets;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.finance_budgets
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('finance_budget');
DROP TRIGGER IF EXISTS detail_type ON lp2.finance_contracts;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.finance_contracts
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('finance_contract');
DROP TRIGGER IF EXISTS detail_type ON lp2.finance_bills;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.finance_bills
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('finance_bill');
DROP TRIGGER IF EXISTS detail_type ON lp2.bill_matches;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.bill_matches
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('bill_match');
DROP TRIGGER IF EXISTS detail_type ON lp2.source_rules;
CREATE CONSTRAINT TRIGGER detail_type AFTER INSERT OR UPDATE ON lp2.source_rules
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_detail_type('source_rule');
CREATE OR REPLACE FUNCTION lp2.check_record_type() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.record_type IS DISTINCT FROM OLD.record_type THEN RAISE EXCEPTION 'LP2 record type is immutable' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS immutable_type ON lp2.records;
CREATE TRIGGER immutable_type BEFORE UPDATE ON lp2.records FOR EACH ROW EXECUTE FUNCTION lp2.check_record_type();
CREATE INDEX IF NOT EXISTS records_source_item_id_idx ON lp2.records(owner_id,source_item_id);
CREATE INDEX IF NOT EXISTS purchase_lines_purchase_id_idx ON lp2.purchase_lines(owner_id,purchase_id);
CREATE INDEX IF NOT EXISTS purchase_lines_product_id_idx ON lp2.purchase_lines(owner_id,product_id);
CREATE INDEX IF NOT EXISTS stock_movements_product_id_idx ON lp2.stock_movements(owner_id,product_id);
CREATE INDEX IF NOT EXISTS stock_movements_purchase_line_id_idx ON lp2.stock_movements(owner_id,purchase_line_id);
CREATE INDEX IF NOT EXISTS stock_movements_anchor_observation_id_idx ON lp2.stock_movements(owner_id,anchor_observation_id);
CREATE INDEX IF NOT EXISTS stock_movements_return_proof_line_id_idx ON lp2.stock_movements(owner_id,return_proof_line_id);
CREATE INDEX IF NOT EXISTS transactions_purchase_id_idx ON lp2.transactions(owner_id,purchase_id);
CREATE INDEX IF NOT EXISTS transactions_account_id_idx ON lp2.transactions(owner_id,account_id);
CREATE INDEX IF NOT EXISTS transactions_refund_of_idx ON lp2.transactions(owner_id,refund_of);
CREATE INDEX IF NOT EXISTS allocations_transaction_id_idx ON lp2.allocations(owner_id,transaction_id);
CREATE INDEX IF NOT EXISTS allocations_purchase_line_id_idx ON lp2.allocations(owner_id,purchase_line_id);
CREATE INDEX IF NOT EXISTS allocations_refund_of_allocation_id_idx ON lp2.allocations(owner_id,refund_of_allocation_id);
CREATE INDEX IF NOT EXISTS source_items_connection_id_idx ON lp2.source_items(owner_id,connection_id);
CREATE INDEX IF NOT EXISTS coverage_connection_id_idx ON lp2.coverage(owner_id,connection_id);
CREATE INDEX IF NOT EXISTS activities_interval_idx ON lp2.activities(owner_id,start_at) WHERE time_kind='interval';
CREATE INDEX IF NOT EXISTS activities_local_date_idx ON lp2.activities(owner_id,local_date) WHERE time_kind<>'interval';
CREATE INDEX IF NOT EXISTS schedules_interval_idx ON lp2.schedules(owner_id,start_at) WHERE time_kind='interval';
CREATE INDEX IF NOT EXISTS schedules_local_date_idx ON lp2.schedules(owner_id,local_date) WHERE time_kind='date';
CREATE INDEX IF NOT EXISTS schedule_activity_links_schedule_idx ON lp2.schedule_activity_links(owner_id,schedule_id);
CREATE OR REPLACE FUNCTION lp2.check_transaction(scope text, key uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE t lp2.transactions%ROWTYPE; active boolean; BEGIN
 SELECT * INTO t FROM lp2.transactions WHERE owner_id=scope AND id=key;
 IF NOT FOUND THEN RETURN; END IF;
 SELECT status='active' INTO active FROM lp2.records WHERE owner_id=scope AND id=key;
 IF active AND (SELECT COALESCE(sum(a.amount),0) FROM lp2.allocations a JOIN lp2.records ar ON ar.owner_id=a.owner_id AND ar.id=a.id
 WHERE a.owner_id=scope AND a.transaction_id=key AND ar.status='active')>t.amount THEN
 RAISE EXCEPTION 'LP2 allocations exceed transaction' USING ERRCODE='23514'; END IF;
 IF (SELECT COALESCE(sum(r.amount),0) FROM lp2.transactions r JOIN lp2.records rr ON rr.owner_id=r.owner_id AND rr.id=r.id
 WHERE r.owner_id=scope AND r.refund_of=key AND rr.status='active')>t.amount THEN
 RAISE EXCEPTION 'LP2 refund exceeds original expense' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.transactions r JOIN lp2.records rr ON rr.owner_id=r.owner_id AND rr.id=r.id
 WHERE r.owner_id=scope AND r.refund_of=key AND rr.status='active' AND (t.kind<>'expense' OR NOT active)) THEN
 RAISE EXCEPTION 'LP2 refund original must be active expense' USING ERRCODE='23514'; END IF;
 IF active AND t.kind='refund' AND NOT EXISTS(SELECT 1 FROM lp2.transactions original JOIN lp2.records ore ON ore.owner_id=original.owner_id AND ore.id=original.id
 WHERE original.owner_id=scope AND original.id=t.refund_of AND original.kind='expense' AND ore.status='active') THEN
 RAISE EXCEPTION 'LP2 refund original must be active expense' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.allocations a JOIN lp2.purchase_lines l ON l.owner_id=a.owner_id AND l.id=a.purchase_line_id
 WHERE a.owner_id=scope AND a.transaction_id=key AND t.purchase_id IS DISTINCT FROM l.purchase_id) THEN
 RAISE EXCEPTION 'LP2 allocation purchase mismatch' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.allocations a LEFT JOIN lp2.allocations original ON original.owner_id=a.owner_id AND original.id=a.refund_of_allocation_id
 WHERE a.owner_id=scope AND a.transaction_id=key AND ((t.kind='refund' AND (original.transaction_id IS DISTINCT FROM t.refund_of OR original.purchase_line_id IS DISTINCT FROM a.purchase_line_id))
 OR (t.kind<>'refund' AND a.refund_of_allocation_id IS NOT NULL))) THEN
 RAISE EXCEPTION 'LP2 refund allocation reference mismatch' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM lp2.allocations original WHERE original.owner_id=scope AND original.transaction_id=key AND
 (SELECT COALESCE(sum(a.amount),0) FROM lp2.allocations a JOIN lp2.records ar ON ar.owner_id=a.owner_id AND ar.id=a.id
 WHERE a.owner_id=scope AND a.refund_of_allocation_id=original.id AND ar.status='active')>original.amount) THEN
 RAISE EXCEPTION 'LP2 refunded allocations exceed original' USING ERRCODE='23514'; END IF;
END $$;
-- Stock has no lifetime nonnegative rule: a recorded actual use is never refused by a ledger balance.
-- Receipt/Product agreement and every causal stock rule live in lp2.check_inventory_product.
CREATE OR REPLACE FUNCTION lp2.check_affected(scope text, family text, key uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE linked uuid; BEGIN
 IF family='transaction' THEN
 PERFORM lp2.check_transaction(scope,key);
 SELECT refund_of INTO linked FROM lp2.transactions WHERE owner_id=scope AND id=key;
 IF linked IS NOT NULL THEN PERFORM lp2.check_transaction(scope,linked); END IF;
 ELSIF family='allocation' THEN
 FOR linked IN SELECT transaction_id FROM lp2.allocations WHERE owner_id=scope AND id=key
 UNION SELECT original.transaction_id FROM lp2.allocations a JOIN lp2.allocations original ON original.owner_id=a.owner_id AND original.id=a.refund_of_allocation_id WHERE a.owner_id=scope AND a.id=key
 LOOP PERFORM lp2.check_transaction(scope,linked); END LOOP;
 ELSIF family='purchase_line' THEN
 FOR linked IN SELECT transaction_id FROM lp2.allocations WHERE owner_id=scope AND purchase_line_id=key
 LOOP PERFORM lp2.check_transaction(scope,linked); END LOOP;
 END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_money_totals() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE family text; BEGIN
 IF TG_TABLE_NAME='records' THEN family := COALESCE(NEW.record_type,OLD.record_type);
 ELSE family := CASE TG_TABLE_NAME WHEN 'transactions' THEN 'transaction' WHEN 'allocations' THEN 'allocation'
 WHEN 'purchase_lines' THEN 'purchase_line' END; END IF;
 IF TG_OP<>'DELETE' THEN PERFORM lp2.check_affected(NEW.owner_id,family,NEW.id); END IF;
 IF TG_OP<>'INSERT' THEN
 PERFORM lp2.check_affected(OLD.owner_id,family,OLD.id);
 IF TG_TABLE_NAME='transactions' THEN
 IF OLD.refund_of IS NOT NULL THEN PERFORM lp2.check_transaction(OLD.owner_id,OLD.refund_of); END IF;
 ELSIF TG_TABLE_NAME='allocations' THEN
 PERFORM lp2.check_transaction(OLD.owner_id,OLD.transaction_id);
 PERFORM lp2.check_affected(OLD.owner_id,'allocation',OLD.refund_of_allocation_id);
 END IF;
 END IF;
 RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_bed_sleep(scope text, key uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM lp2.activities a JOIN lp2.records r ON r.owner_id=a.owner_id AND r.id=a.id
 WHERE a.owner_id=scope AND a.id=key AND a.activity_kind='bed_interval' AND r.status='active'
 AND NOT EXISTS(SELECT 1 FROM lp2.domain_assignments d WHERE d.owner_id=a.owner_id AND d.record_id=a.id AND d.domain='sleep' AND d.confirmed)) THEN
 RAISE EXCEPTION 'LP2 bed interval requires confirmed sleep' USING ERRCODE='23514'; END IF;
END $$;
CREATE OR REPLACE FUNCTION lp2.check_bed_sleep_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='domain_assignments' THEN
 IF TG_OP<>'DELETE' THEN PERFORM lp2.check_bed_sleep(NEW.owner_id,NEW.record_id); END IF;
 IF TG_OP<>'INSERT' THEN PERFORM lp2.check_bed_sleep(OLD.owner_id,OLD.record_id); END IF;
 ELSIF TG_OP<>'DELETE' THEN PERFORM lp2.check_bed_sleep(NEW.owner_id,NEW.id); END IF;
 RETURN NULL;
END $$;
-- An active bed interval is a sleep record by definition, whichever writer changes it.
DROP TRIGGER IF EXISTS bed_sleep ON lp2.activities;
CREATE CONSTRAINT TRIGGER bed_sleep AFTER INSERT OR UPDATE ON lp2.activities
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_bed_sleep_trigger();
DROP TRIGGER IF EXISTS bed_sleep ON lp2.records;
CREATE CONSTRAINT TRIGGER bed_sleep AFTER INSERT OR UPDATE ON lp2.records
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_bed_sleep_trigger();
DROP TRIGGER IF EXISTS bed_sleep ON lp2.domain_assignments;
CREATE CONSTRAINT TRIGGER bed_sleep AFTER INSERT OR UPDATE OR DELETE ON lp2.domain_assignments
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_bed_sleep_trigger();
DROP TRIGGER IF EXISTS money_totals ON lp2.transactions;
CREATE CONSTRAINT TRIGGER money_totals AFTER INSERT OR UPDATE OR DELETE ON lp2.transactions
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_money_totals();
DROP TRIGGER IF EXISTS money_totals ON lp2.allocations;
CREATE CONSTRAINT TRIGGER money_totals AFTER INSERT OR UPDATE OR DELETE ON lp2.allocations
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_money_totals();
DROP TRIGGER IF EXISTS money_totals ON lp2.records;
CREATE CONSTRAINT TRIGGER money_totals AFTER INSERT OR UPDATE OR DELETE ON lp2.records
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_money_totals();
DROP TRIGGER IF EXISTS money_totals ON lp2.purchase_lines;
CREATE CONSTRAINT TRIGGER money_totals AFTER INSERT OR UPDATE OR DELETE ON lp2.purchase_lines
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lp2.check_money_totals();
