# LP2 物理スキーマ v23 のERDと制約のレビュー（#100）

2026-10-22。対象は main（`d5bbd73`）の [共通DDL](../../src/lp2/schema.ts) と各族の `src/lp2/*-schema.ts` で、物理版 `physicalSchemaVersion = 23`、86テーブルです。#100 の完了条件「ACC-01/03/10のデータ例をERD/制約に落とし、同一owner FK・参照種別・一意性・原子性・削除をレビュー」に対応します。論理契約は [共通データと集計の契約](data-model-v2.md)、購入基盤の実装は [購入基盤の最初の実装](core-contract.md) です。本番DDLと旧データ移行は#100の非対象です。

> 物理版24（#92）は `food_versions.activity_id` を加えます。任意の列で、`(owner_id, activity_id)` → `activities(owner_id, id)` の `ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED` 参照、索引 `(owner_id, activity_id)`、`lp2.check_food` による「調理・摂取以外の版の非NULLを拒否」を持ちます。出力形式は22です。差分と物理版24の表一覧は [物理スキーマv24の差分](physical-schema-erd-v24.md) にあり、この文書の数値と付録は物理版23の時点の値のままです。

数値と付録の表は、DDLをPGlite（`@electric-sql/pglite` 0.3.14）に適用し、`pg_constraint` と `pg_trigger` から取り出したものです。手で数えた値ではありません。生成と照合は [schema-inventory.test.ts](../../tests/lp2/schema-inventory.test.ts) が行い、DDLと付録がずれると `pnpm test` で失敗します。DDLを変えたら、環境変数 `LIFEPILOT_UPDATE_SCHEMA_INVENTORY=1` を付けてこの試験を実行し、付録を作り直します。本文の数値も合わせます。PowerShellでは `$env:LIFEPILOT_UPDATE_SCHEMA_INVENTORY='1'; pnpm test tests/lp2/schema-inventory.test.ts; Remove-Item Env:LIFEPILOT_UPDATE_SCHEMA_INVENTORY`、Git Bashでは `LIFEPILOT_UPDATE_SCHEMA_INVENTORY=1 pnpm test tests/lp2/schema-inventory.test.ts` です。

ERDの基数は、物理制約で保証するものだけを表します。「購入には明細が1件以上」のようにApplicationが保証する基数は、各節の表に書きます。

## 共通の骨格

```mermaid
erDiagram
  owner_scopes ||--o{ records : "owner_id"
  owner_scopes ||--o{ operations : "owner_id"
  records ||--o| detail_table : "(owner_id,id) 1対1"
  records ||--o{ domain_assignments : "(owner_id,record_id)"
  source_connections ||--o{ source_items : "connection_id"
  source_items ||--o{ records : "records.source_item_id（出所）"
  records {
    text owner_id PK
    uuid id PK
    text record_type "44種の許可リスト・変更不可"
    int revision
    text status "active/cancelled/deleted"
    text certainty "unknown/estimated/observed/user_confirmed"
    uuid source_item_id FK
  }
  detail_table {
    text owner_id PK
    uuid id PK "records と同じID"
  }
  operations {
    text owner_id PK
    text operation_key PK
    text request_hash
    jsonb result
  }
```

- **registryと詳細表**：`records` は型・revision・状態・確度・出所の共通メタデータだけを持ちます。事実は型ごとの詳細表（44種）に置き、詳細表の `(owner_id,id)` は `records` を参照します。
- **型の照合**：詳細表ごとの `detail_type` 制約トリガー（44個）が、registryの `record_type` とその表の種別の一致を検査します。`immutable_type` トリガーが種別の変更を拒否します。
- **Record種別を持たない表**：42表あります。registryと操作の表（`owner_scopes`、`records`、`schema_version`、`operations`、`domain_assignments`）のほかは、子・関連・履歴の表です（例：`clothing_seasons`、`ingestion_interpretations`）。親の表を同じownerの複合キーで参照するので、ownerの範囲は親から外れません。

## 観点ごとのレビュー

| 観点 | DBで保証すること | Applicationで保証すること | 根拠の試験 |
| --- | --- | --- | --- |
| 同一owner FK | 外部キー171件はすべて `owner_id` から始まる複合キーで、参照先の `(owner_id, …)` を指す。主キーも `schema_version` 以外はすべて `owner_id` を含む。別ownerの行は参照できない | ownerは認証から決め、body のowner指定を拒否。trusted Repositoryの生SQLはowner条件を必ず付ける（RLSは未実装） | `purchase.test.ts:18`（owner分離）、`wardrobe.test.ts:145`（別owner・同一owner FK）、各 `*-api.test.ts`（偽装ownerの拒否） |
| 参照種別 | 列ごとの参照は型付きの詳細表を指す（例：`purchase_lines.purchase_id → purchases`）。種類を選べる関連は、`context_record_links` が `records(owner_id,id,record_type)` の一意制約へ型込みで参照し、許可する型をCHECKで限定する | 取り込みの反映先 `ingestion_effects`・`ingestion_links` は `records` を種別なしで参照し、DBは種別を限定しない。反映先の型は、候補の種類ごとの書込み処理（購入・支払・Activity・食事など）が決める。`ingestion_rules` トリガーは反映先の出所（`records.source_item_id`）とrevisionだけを検査し、種別は検査しない。API入力のRecordRefは `type` を任意の文字列として受ける。各書込み処理が影響する記録をDBから読み、版の照合（`assertRevisions`）が、読んだ記録の種別・ID・revisionと入力の集合が完全に一致しなければ拒否する | `database.test.ts:147`（不整合な復元の拒否）、`ingestion.test.ts:79`（改ざんした反映の拒否） |
| 一意性 | 主キーのほかに一意制約が16件。例：在庫状態は品目ごとに1件（`inventory_states(owner,product_id)`）、睡眠の観測は就床ごとに1件（`sleep_observations(owner,bed_activity_id)`）、Routineの発生は日ごとに1件（`tasks(owner,routine_id,occurrence_on)`）、運動実績は予定・Activityごとに1件 | 取得元の同一判定（connection・external_id・source_revision・content_hash）は索引だけで、一意制約ではない。Applicationの扱いは3通り。(1) 安定IDがあり、版と内容も同じ取得は、保存済みの取得を返す（`duplicate`）。(2) 安定IDが同じで版か内容が違う取得は、訂正版として新しい取得を作る。過去の版に反映先があればその照合を、なければどの版を採用するかの明示的な選択を求める。(3) 安定IDがなく内容が同じ取得は、新しい取得を作り、反映の前に別の出来事かを本人が確認する | `ingestion.test.ts:17`（安定IDの同じ取得は保存済みの取得を返す）、`ingestion.test.ts:33`（安定IDなしでは2件目を作り、確認なしの反映を `source_similar` で拒否） |
| 原子性 | 外部キー155件と、族ごとの不変条件の制約トリガー（金額の上限、在庫、取り込み、衣服、家事など）は `DEFERRABLE INITIALLY DEFERRED` で、COMMIT時にまとめて検査する。一つでも違反すれば全体が戻る。`operations(owner_id,operation_key)` が操作結果を同じトランザクションで保存する | 更新はownerの行ロックとrepeatable readで直列化し、serialization失敗は5回まで再試行。古いrevisionは `expected_revisions` の照合で全体を拒否 | `activity.test.ts:74`（同時再送・キー再利用）、`household-consumption.test.ts`（全書込み後の失敗で巻き戻し）、`work-learning.test.ts:346`（実PostgreSQLの同時訂正） |
| 削除 | 外部キー167件が `ON DELETE RESTRICT` で、参照されている行の削除はその場で拒否する。PostgreSQLの `RESTRICT` は、外部キーが遅延可能（151件）でも削除時の検査を遅延しない。遅延可能の指定は、参照する側の行の挿入・更新の検査をCOMMITまで待つことに効く。残る4件（`product_lifecycle` と履歴から `products` への参照）は遅延検査の `NO ACTION` で、参照が残っているかをCOMMIT時に検査する。事実の取消は `records.status` で表し、物理削除しない。23種は `deleted` を持たない。照合・解釈・置換などの履歴表は更新・削除を拒否するトリガーを持つ | 取消・訂正は影響するRecordRefとrevisionを全部求める。原文の伏字は事実の取消と別の操作 | `ingestion.test.ts:65`（新しい事実だけを取消、原文の伏字は別） |

### 残るリスク（設計判断として記録）

- 取得元の重複は一意制約ではなく、Applicationが検出して本人に示します。安定IDのない同じ内容の取得を、別の出来事として扱う正当な場合（同額の別決済）があるためです。
- 古いrevisionの拒否と許可取消後の反映拒否は、ownerロック下のApplicationの検査です。DBは `revision>0` と、取り込みの関連が反映先より新しい版を指さないことだけを検査します。
- `ingestion_effects`・`ingestion_links` の参照先の種別は、DBでもトリガーでも限定しません。反映できる種別が増えても表を変えずに済む代わりに、誤った種別の反映先を書かないことは、候補の種類ごとの書込み処理だけが保証します。
- `product_lifecycle` の4件だけ削除時動作が `NO ACTION` です。`RESTRICT` と違い、同じトランザクション内で参照元も消せば品目を削除できます。品目の統合履歴は更新・削除を拒否するトリガーを持つため、現在の操作ではこの差は表れません。
- Domainの7値の正は `src/lp2/types.ts` の `domains` ですが、DDLのCHECK（`domain_assignments`、`transaction_domain_allocations`、`product_lifecycle`）、復元の検査、いくつかのQueryの入力契約は同じ7値を直書きしています。2026-10-22時点では一致していますが、値を増やすときは全箇所を一緒に変える必要があります。

## 共通型と利用者

#100の2つ目の条件（#101/#88/#107/#99が未決の共通型を増やさずに実装できる）の照合です。[要件対応](requirements-traceability.md)のD1〜D6で#100が決めるとした事項は、次の共通の定義になっています。4つの利用者は、これらを自分で定義し直さずに読み込んでいます（各ファイル先頭のimport）。

| 決定 | 共通の定義 | 利用者 |
| --- | --- | --- |
| D1 型付き表・関係 | `detailTypes` と族ごとのDDL（[schema.ts](../../src/lp2/schema.ts)、付録） | #101（DDL・復元）、全族 |
| D2 同一owner FK・削除 | 複合キーの外部キーと `ON DELETE`（上の観点表、付録） | 全族 |
| D3 Record種別・RecordRef・Domain | `RecordRef`・`domains`・`activityKinds`（[types.ts](../../src/lp2/types.ts)）、`recordRef`・`expectedRevisions`（[kernel.ts](../../src/lp2/kernel.ts)） | #88 `service.ts`、#99 `activity.ts`、#107 `ingestion.ts` と `contracts/lp2-ingestion.ts` |
| D4 操作キー・版・原子的適用 | `operationKey`・`runCommand`・`requestHash`・`assertRevisions`・`registerRecord`（kernel.ts） | #88、#99、#107（`runCommand`・`assertRevisions`・`registerRecord`、入力契約の `operationKey`） |
| 時間・数量 | 区間と時刻の検査（`time.ts`・`fields.ts`）、数量の固定小数点（`quantities.ts`） | #99、#107、#101（復元の検査） |
| D5 取得・照合 | 取得のDDLと候補の型（`ingestion-schema.ts`、`contracts/lp2-ingestion.ts`） | #107 |
| D6 新形式のexport/restore | 族ごとの復元行の型と検査を集めた [recovery.ts](../../src/lp2/recovery.ts) | #101 |

既知の重複は、上の「残るリスク」に書いたDomainの7値の直書きです。新しい共通型ではなく、同じ値の写しです。

## ACC-01 混在購入と後から来る決済

食材800円＋洗剤200円を1回確認し、後で同額の決済ログを取り込んで本人が照合する例です。

```mermaid
erDiagram
  purchases ||--o{ purchase_lines : "purchase_id"
  products ||--o{ purchase_lines : "product_id"
  purchase_lines ||--o{ stock_movements : "purchase_line_id（receive）"
  purchases ||--o{ transactions : "purchase_id"
  transactions ||--o{ allocations : "transaction_id"
  purchase_lines ||--o{ allocations : "purchase_line_id"
  records ||--o{ domain_assignments : "明細・Allocation"
  source_items ||--o| ingestion_items : "id"
  ingestion_items ||--o{ ingestion_interpretations : "revision"
  source_items ||--o{ ingestion_effects : "source_item_id"
  transactions ||--o{ account_postings : "transaction_id"
  accounts ||--o{ account_postings : "account_id"
```

| 段階 | 保存される行 | 効く制約 |
| --- | --- | --- |
| 購入の確認 | 購入に明細が1件以上あることは購入の入力契約が保証する。`purchases` 1、`purchase_lines` 2（800・200）、`stock_movements` の入庫2、`transactions` の支出1（1,000、`account_id` はnullで口座不明）、`allocations` 2（800・200）。`domain_assignments` は明細とAllocationの両方にfood・householdを付ける | 金額は整数・上限のCHECK。`money_totals` トリガーがAllocationの合計を取引額以下に保ち、Allocationの明細が同じ購入に属することを検査。`durable_stock` が耐久品の在庫移動を拒否 |
| 決済ログの取込 | `source_items`（`needs_review`）、`ingestion_items`、`ingestion_interpretations` の版1。取引は作らない | 取込の項目があれば解釈が1件以上あること、解釈の版が1から連続すること、`applied` なら反映先があることを `ingestion_rules` が検査。解釈の履歴は変更不可 |
| 本人の照合 | `account_postings`（支出と口座を結ぶ支払）を出所付きで1件、`ingestion_effects` 1件。取得は `applied` | 反映先の `records.source_item_id` が取得と一致し、反映時のrevision以上であること。支払はAllocationを増やさないので、支出は1,000のまま |
| 再送 | 応答消失後の同じ操作キーは、`operations` の保存済みの結果を返す。決済ログの再取込は、安定IDと版・内容が同じなら保存済みの取得を返し、安定IDがなければ新しい取得として本人の確認を求める（上の一意性の行） | `operations` の主キー。同じキーで内容が違えば409 |

根拠の試験は `ingestion-residual.test.ts:25`（ACC01、1,000円に600円と400円の支払で支出は一つ）と `ingestion.test.ts:17`、明細と領域は `purchase.test.ts:18` です。

## ACC-03 散歩しながら学習、別デバイスの観測、時刻不明の運動

```mermaid
erDiagram
  activities ||--o{ domain_assignments : "exercise と learning"
  activities ||--o{ schedule_activity_links : "予定との対応"
  schedules ||--o{ schedule_activity_links : "schedule_id"
  source_items ||--o{ ingestion_effects : "観測から作った Activity"
  source_connections ||--o{ coverage : "取得範囲"
```

| 記録 | 保存される行 | 効く制約 |
| --- | --- | --- |
| 20:00–20:30 散歩しながら学習 | `activities` 1件（`time_kind='interval'`、timezone付き）と `domain_assignments` 2件（exercise・learning、確認済み） | 区間・所要時間・不明の3形をCHECKで排他にする。区間は分単位で終了が開始より後、31日以内 |
| 別デバイスの観測 | 取得から作る場合は別の `activities` 1件と `ingestion_effects`。既存のActivityへは統合しない | 重なりを禁じる制約は置かない（DATA-03：重なるだけで統合しない）。重なりは時間のQueryが未照合として示し、取り込みでは別の出来事かを本人が決める |
| 時刻不明の運動20分 | `activities` 1件（`time_kind='duration'`、`local_date`、`duration_minutes=20`） | 区間の列はnullでなければならない。架空の時刻を作れない |
| 取得範囲 | `coverage`（取得元・データ種別・期間・状態） | 期間は `from_date<=to_date`。状態は5値 |

全体30分・領域各30分・時刻不明20分の別小計は、保存した行から時間のQueryが計算します。根拠は `time.test.ts:80`（ACC-03）、`time.test.ts:103`（重なりを統合せず未照合として示す）、`activity.test.ts:202`（DB）、`ingestion-residual.test.ts:84`（重なる取り込みは別の出来事の判断が必要）です。

## ACC-10 古い版・再送・許可取消・原本削除・空の所有者への復元

| 場面 | 保存の仕組み | 効く制約・検査 |
| --- | --- | --- |
| 古いrevision | `records.revision` | 影響する全RecordRefの版をApplicationが照合し、一件でも古ければ全体を拒否 |
| 応答消失後の再送 | `operations(owner_id,operation_key)` に入力のハッシュと結果 | 主キーで二重適用を防ぐ。同じキー・同じ内容は同じ結果、違う内容は409 |
| 許可取消 | `source_connections.authorized`・`auto_apply`・`external_send` | 停止中の取得元からの反映をApplicationが拒否（`source_stopped`） |
| 原本削除 | `source_items.raw_text` の伏字と、事実の取消は別の操作 | 確定した事実が出所として参照している取得は、`records.source_item_id` の `RESTRICT` で物理削除できない |
| 空の所有者への復元 | 復元は全表を一括で書き、遅延検査でCOMMIT時に全制約を確かめる | 既存データがあれば409（`restore_target_not_empty`）。未知の将来版は拒否。接続の3つの許可はfalseで復元し、`applied` の取得と反映先を保つので再実行しない |

根拠は `independent-restore.test.ts:46`（別DBへ同じID・関連・操作で復元）、`ingestion.test.ts:79`（接続を停止して復元、改ざんの拒否）、`independent-restore.test.ts:46` の中の検査（接続の3つの許可と限定規則の `enabled` がすべてfalse。実装は `src/lp2/recovery.ts` の復元時の書換え）、`database.test.ts:278`（将来の物理版の拒否）、`activity.test.ts:74`（同時再送）です。

## 付録：テーブル一覧（物理版23）

主キー・一意制約・参照は、`owner_id` を除いた列で示します。参照はすべて同じ `owner_id` を含む複合キーです。※は削除時動作が `NO ACTION`（遅延検査）の参照で、ほかはすべて `RESTRICT` です。

<!-- schema-inventory:start -->
表86、Record種別44、外部キー171（ON DELETE RESTRICT 167、NO ACTION 4、遅延可能 155）、一意制約16、トリガー175。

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
| `food_versions` |  | owner,entry_id,revision |  | entry_id→food_entries; plan_id→food_entries; recipe_id,recipe_revision→food_versions(entry_id,revision) |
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
