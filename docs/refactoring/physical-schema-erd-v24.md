# LP2 物理スキーマ v24 の差分と表一覧（#92）

2026-10-23。物理版 `physicalSchemaVersion = 24`、出力形式 `exportFormatVersion = 22`。ERDの全体、観点ごとのレビュー、ACC-01/03/10のデータ例は [物理スキーマv23のERDと制約](physical-schema-erd-v23.md) のままで、この文書はv23からの差分と、現行DDLから生成した表一覧だけを持ちます。v23の文書の数値と付録は物理版23の時点の値です。

> 物理版25（#97）は `schedules.occupancy`（`reserved`／`background`）と、背景の予定の見積・関係・種類の変更を拒否する検査を加えます。出力形式は23です。差分と物理版25の表一覧は [物理スキーマv25の差分](physical-schema-erd-v25.md) にあり、この文書の数値と付録は物理版24の時点の値のままです。

## v23からの差分

[食事とActivityの関係](activity-contract.md#食事とactivityの関係92)の決定による変更だけです。表の数は86のままです。

| 対象 | 変更 |
| --- | --- |
| `food_versions.activity_id` | 任意の `uuid` 列。食事の版ごとに、その時間を持つActivityを0〜1件参照する |
| 外部キー | `(owner_id, activity_id)` → `activities(owner_id, id)`、`ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED`。別ownerのActivityは参照できない |
| 索引 | `food_versions_activity_idx`（`owner_id, activity_id`）。Activityの詳細の `foods` を引く |
| 検査 | `lp2.check_food` の「activity time」。調理（`cooking`）と摂取（`intake`）以外の版の非NULLの `activity_id` をCOMMIT時に拒否する |
| 出力形式22 | `food_versions` の行に `activity_id` を持つ。復元は参照先がregistryの `activity` 種別で、調理・摂取の版だけであることを検査する。形式21は従来どおり受け付けない |

一意制約は加えません。一つのActivityを複数の食事の記録が参照できます（時間はActivityで一度だけ数える）。

## 付録：テーブル一覧（物理版24）

DDLをPGliteに適用して取り出した値です。生成と照合は [schema-inventory.test.ts](../../tests/lp2/schema-inventory.test.ts) が行い、このファイル名は `physicalSchemaVersion` から決まります。DDLを変えたら `LIFEPILOT_UPDATE_SCHEMA_INVENTORY=1` を付けてこの試験を実行し、付録を作り直します（手順はv23の文書の冒頭）。主キー・一意制約・参照は、`owner_id` を除いた列で示します。参照はすべて同じ `owner_id` を含む複合キーです。※は削除時動作が `NO ACTION`（遅延検査）の参照で、ほかはすべて `RESTRICT` です。

<!-- schema-inventory:start -->
表86、Record種別44、外部キー172（ON DELETE RESTRICT 168、NO ACTION 4、遅延可能 156）、一意制約16、トリガー175。

| テーブル | Record種別 | 主キー | 一意（owner以外） | 参照（owner以外の列→表） |
| --- | --- | --- | --- | --- |
| `account_initial_balances` |  | owner,id |  | id→accounts |
| `account_postings` | account_posting | owner,id |  | account_id→accounts; id→records; transaction_id→transactions |
| `accounts` | account | owner,id |  | id→records |
| `activities` | activity | owner,id |  | id→records |
| `allocations` | allocation | owner,id |  | id→records; purchase_line_id→purchase_lines; refund_of_allocation_id→allocations; transaction_id→transactions |
| `bill_matches` | bill_match | owner,id |  | bill_id→finance_bills; id→records; transaction_id→transactions |
| `care_records` | care | owner,id |  | activity_id→activities; id→records; owned_item_id→owned_items; task_id→tasks; transaction_id→transactions |
| `clothing_details` |  | owner,id |  | id→owned_items |
| `clothing_seasons` |  | owner,owned_item_id,season |  | owned_item_id→clothing_details |
| `context_record_links` |  | owner,context_id,record_id |  | context_id→contexts; record_id,record_type→records(id,record_type) |
| `contexts` | context | owner,id |  | id→records |
| `coverage` | coverage | owner,id |  | connection_id→source_connections; id→records |
| `domain_assignments` |  | owner,record_id,domain |  | record_id→records |
| `exercise_entries` | exercise_entry | owner,id | activity_id; schedule_id | activity_id→activities; from_plan_id→exercise_entries; id→records; menu_id→exercise_menus; schedule_id→schedules |
| `exercise_entry_items` |  | owner,entry_id,"position" |  | entry_id→exercise_entries |
| `exercise_menu_items` |  | owner,menu_id,"position" |  | menu_id→exercise_menus |
| `exercise_menus` | exercise_menu | owner,id |  | id→records |
| `finance_bills` | finance_bill | owner,id |  | contract_id→finance_contracts; id→records |
| `finance_budgets` | finance_budget | owner,id |  | id→records |
| `finance_contracts` | finance_contract | owner,id |  | id→records |
| `finance_transaction_details` |  | owner,id |  | id→transactions |
| `food_entries` | food_entry | owner,id | schedule_id | id→records; schedule_id→schedules |
| `food_nutrition` |  | owner,entry_id,entry_revision |  | entry_id,entry_revision→food_versions(entry_id,revision) |
| `food_parts` |  | owner,entry_id,entry_revision,ordinal | movement_id | anchor_observation_id→stock_observations; cooking_id→food_entries; entry_id,entry_revision→food_versions(entry_id,revision); movement_id→stock_movements; product_id→products |
| `food_versions` |  | owner,entry_id,revision |  | activity_id→activities; entry_id→food_entries; plan_id→food_entries; recipe_id,recipe_revision→food_versions(entry_id,revision) |
| `goal_milestones` | goal_milestone | owner,id |  | goal_id→goals; id→records |
| `goal_progress` | goal_progress | owner,id |  | goal_id→goals; id→records |
| `goal_task_links` |  | owner,goal_id,task_id |  | goal_id→goals; task_id→tasks |
| `goals` | goal | owner,id |  | id→records |
| `health_measurements` | health_measurement | owner,id |  | id→records |
| `household_chore_routines` |  | owner,chore_id,routine_id | routine_id | chore_id→household_chores; routine_id→routines |
| `household_chores` | household_chore | owner,id |  | id→records; id,current_routine_id→household_chore_routines(chore_id,routine_id) |
| `household_consumptions` | household_consumption | owner,id | movement_id | activity_id→activities; chore_id→household_chores; id→records; movement_id→stock_movements; product_id→products; task_id→tasks |
| `household_product_links` |  | owner,chore_id,product_id |  | chore_id→household_chores; product_id→products |
| `household_task_links` |  | owner,task_id | chore_id,task_id | chore_id→household_chores; task_id→tasks |
| `household_task_product_links` |  | owner,task_id,product_id |  | product_id→products; task_id→tasks |
| `ingestion_connections` |  | owner,id |  | id→source_connections |
| `ingestion_effects` |  | owner,source_item_id,record_id |  | record_id→records; source_item_id→source_items |
| `ingestion_interpretations` |  | owner,source_item_id,revision |  | source_item_id→source_items |
| `ingestion_items` |  | owner,id |  | id→source_items |
| `ingestion_link_decisions` |  | owner,source_item_id,decision_revision |  | source_item_id→source_items |
| `ingestion_links` |  | owner,source_item_id,decision_revision,record_id |  | record_id→records; source_item_id→source_items; source_item_id,decision_revision→ingestion_link_decisions(source_item_id,decision_revision) |
| `ingestion_rule_applications` |  | owner,source_item_id |  | connection_id→source_connections; rule_id→source_rules; source_item_id→source_items |
| `inventory_states` | inventory_state | owner,id | product_id | id→records; product_id→products |
| `learning_materials` | learning_material | owner,id |  | id→records |
| `learning_sessions` | learning_session | owner,id |  | activity_id→activities; context_id→contexts; goal_id→goals; id→records; material_id→learning_materials; task_id→tasks |
| `material_purchase_links` |  | owner,material_id,purchase_line_id |  | material_id→learning_materials; purchase_line_id→purchase_lines |
| `operations` |  | owner,operation_key |  | owner→owner_scopes |
| `outfit_items` |  | owner,outfit_id,owned_item_id |  | outfit_id→outfits; owned_item_id→owned_items |
| `outfits` | outfit | owner,id |  | id→records |
| `owned_item_images` |  | owner,owned_item_id,"position" |  | owned_item_id→owned_items |
| `owned_items` | owned_item | owner,id |  | id→records; purchase_line_id→purchase_lines |
| `owner_scopes` |  | owner |  |  |
| `owner_settings` | owner_settings | owner,id |  | id→records |
| `procedure_deadlines` |  | owner,procedure_id |  | procedure_id→procedures |
| `procedure_steps` | procedure_step | owner,id |  | id→records; procedure_id→procedures; task_id→tasks |
| `procedures` | procedure | owner,id |  | id→records |
| `product_lifecycle` |  | owner,product_id |  | canonical_id→products※; product_id→products※ |
| `product_lifecycle_history` |  | owner,product_id,revision |  | canonical_id→products※; product_id→products※ |
| `products` | product | owner,id |  | id→records |
| `purchase_line_replacements` |  | owner,old_line_id | new_line_id | new_line_id→purchase_lines; old_line_id→purchase_lines; purchase_id→purchases |
| `purchase_lines` | purchase_line | owner,id |  | id→records; product_id→products; purchase_id→purchases |
| `purchases` | purchase | owner,id |  | id→records |
| `records` |  | owner,id | id,record_type | owner→owner_scopes; source_item_id→source_items |
| `routine_weekdays` |  | owner,routine_id,weekday |  | routine_id→routines |
| `routines` | routine | owner,id |  | id→records |
| `schedule_activity_links` |  | owner,activity_id,schedule_id |  | activity_id→activities; schedule_id→schedules |
| `schedules` | schedule | owner,id |  | id→records |
| `schema_version` |  | singleton |  |  |
| `sleep_observations` | sleep_observation | owner,id | bed_activity_id | bed_activity_id→activities; id→records |
| `source_connections` | source_connection | owner,id |  | id→records |
| `source_items` | source_item | owner,id |  | connection_id→source_connections; id→records |
| `source_rule_products` |  | owner,rule_id,product_id |  | product_id→products; rule_id→source_rules |
| `source_rules` | source_rule | owner,id |  | connection_id→source_connections; id→records |
| `stock_movements` | stock_movement | owner,id | supersedes_id | anchor_observation_id→stock_observations; id→records; product_id→products; purchase_line_id→purchase_lines; return_proof_line_id→purchase_lines; supersedes_id→stock_movements |
| `stock_observations` | stock_observation | owner,id | product_id,introduction_revision; product_id,sequence | id→records; product_id→products |
| `task_activity_links` |  | owner,task_id,activity_id |  | activity_id→activities; task_id→tasks |
| `task_deadlines` |  | owner,task_id |  | task_id→tasks |
| `task_dependencies` |  | owner,task_id,prerequisite_id |  | prerequisite_id→tasks; task_id→tasks |
| `task_schedule_links` |  | owner,task_id,schedule_id |  | schedule_id→schedules; task_id→tasks |
| `tasks` | task | owner,id | routine_id,occurrence_on | id→records; routine_id→routines |
| `transaction_domain_allocations` | transaction_domain_allocation | owner,id |  | id→records; refund_of_allocation_id→transaction_domain_allocations; transaction_id→transactions |
| `transactions` | transaction | owner,id |  | account_id→accounts; id→records; purchase_id→purchases; refund_of→transactions |
| `wear_items` |  | owner,wear_id,owned_item_id |  | owned_item_id→owned_items; wear_id→wears |
| `wears` | wear | owner,id |  | activity_id→activities; id→records; outfit_id→outfits |
| `work_sessions` | work_session | owner,id |  | activity_id→activities; id→records; project_id→contexts; task_id→tasks |
<!-- schema-inventory:end -->
