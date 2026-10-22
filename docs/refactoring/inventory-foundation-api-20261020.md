# 在庫基盤API

FD07の部分成果として、#85の共通在庫と、#84・#92の食事、#95の消耗品利用が共有する基盤を定義する。方針は[食事・在庫設計](stock-food-design-20261019.md)、型は[在庫契約](../../src/contracts/lp2-inventory.ts)、受入れ状況は[機能対応表](feature-delivery-status-20261016.md)を参照する。

在庫は品目ごとに一つ持ち、購入・使用・廃棄・返品・残量確認を関連付ける。金額は既存の購入・取引・配分が保持する。数量の記録から支出や活動時間を作らない。

## 対象と数量

`material`・`prepared`の各Productに、残高を保存しない`inventory_state`を一つ持たせる。`tracked`は在庫管理の対象、`catalog_only`は品目登録のみを表す。単独登録では`tracked`が既定で、在庫に反映しない購入から作った品目は`catalog_only`になる。入出庫・残量確認を記録すると管理対象になり、履歴の取消だけでは自動解除しない。衣服などの`durable`は数量在庫を持たない。

入出庫の入力は、正の有限数または明示的な`null`。1件の上限は10億、小数6桁までで、符号は`receive`・`use`・`discard`・`return`から決める。残量の正確な確認値は0も認める。数量の出力・集計は小数文字列であり、JavaScriptの数値へ変換して丸めない。集計値には1件分の上限を適用しない。

残量確認は`exact`、`level`、`unknown`を区別する。段階量は`plenty | enough | low | none`で、`none`を数値0へ変換しない。確認がなければ初期残量は不明であり、全期間の記録上の増減を現在量と区別する。実際の使用で計算が負になっても記録を拒否せず、現在量を不整合として示す。

## 更新

認証済みの`POST /api/lp2/commands`へ`{ kind, payload }`を送る。所有者はセッションから決まり、payloadに指定しない。各更新は`operation_key`を持つ。同じキー・同じ入力の再送は元の結果を返し、後の取消を元に戻さない。

| kind | 主な内容 |
| --- | --- |
| `product.create` | 名前・単位・種類・領域・任意の管理対象区分。架空の購入を作らず品目を登録 |
| `inventory.movement.record` | 品目・種類・数量・前後関係を持つ`movements`を1〜100件保存 |
| `inventory.movement.replace` | 元の`movement_id`と`replacement`を指定し、取消と置換を一括実行 |
| `inventory.movement.cancel` | 元の入出庫を履歴として残して取消 |
| `inventory.observation.record_current` | 現在の残量を確認。`covers_all_recorded_actuals: true`を明示 |
| `inventory.observation.correct` | 同じ確認IDの値・確認日・領域を訂正。元の確認範囲を維持 |
| `inventory.observation.cancel` | 確認IDと順序を残して取消し、有効な直前の確認へ戻す |

在庫更新は、判断に必要な`{ type, id, revision }`を`expected_revisions`へ送る。現在の確認、確認の訂正・取消、入出庫の置換・取消では、影響Queryの`refs`と`acknowledgement`を用い、後者を`impact_acknowledgement`として送る。確定時にも同じ影響を再計算し、古い判断なら更新を拒否する。未対応の影響や競合を、部分的な成功として保存しない。

入出庫の新規登録では在庫詳細の`refs`に、参照する残量確認や返品根拠のrefを加える。判断に使った読み取り結果のrefを保持し、競合時は変更内容を再確認してから新しいrefへ切り替える。

入出庫の前後関係は次から明示する。購入日・実施日から推測しない。

| position | 意味 |
| --- | --- |
| `{ kind: "before_first" }` | 最初の残量確認より前 |
| `{ kind: "after_observation", observation_id }` | 指定した確認と、その次の確認の間。取消済みの確認も履歴として参照可能 |
| `{ kind: "unresolved" }` | 確認との前後が未確定 |

現在の残量確認は、すでに記録された実際の入出庫をすべて含むという本人の確認を必要とする。確認日は表示上の根拠であり、過去の日付で履歴途中へ確認を挿入する機能ではない。入出庫の数量訂正は元の出来事が確認に含まれた関係を引き継ぎ、訂正した時刻を理由に確認後へ移さない。

購入明細の`stock_effect`は数量と独立した`receive | none`。`receive`は数量不明でも入庫1件を持ち、`none`は入庫を作らない。既存品目に取消済みを含む確認履歴がある場合、購入による入庫にも`stock_position`と`inventory_states`の正確な状態refが必要になる。購入が所有する入庫は購入側から更新し、汎用の入出庫操作では個別に取消・置換しない。

物理的返品は`return`で記録し、任意の購入明細を過去の根拠として関連付ける。返金だけでは在庫を動かさない。購入訂正・取消で扱う旧入庫品目と訂正後の入庫品目のいずれかに確認履歴があれば、明細対応付けの照合が実装されるまで拒否する。確認履歴がない場合は、購入を取り消しても独立した使用・返品の事実を残す。

## 読み取り

各Queryは認証を必要とし、結果を保存・更新しない。成功・失敗ともキャッシュさせない。

| GET | 内容 |
| --- | --- |
| `/api/lp2/inventory` | 品目一覧。既定は`tracked`。`tracking=all`でカタログのみの品目も含める |
| `/api/lp2/inventory?id=…` | 品目・状態ref・確認の基準・現在量・記録上の増減 |
| `/api/lp2/inventory-movements?product_id=…` | 入出庫履歴。`id`指定で個別詳細 |
| `/api/lp2/inventory-observations?product_id=…` | 残量確認履歴。`id`指定で個別詳細 |
| `/api/lp2/inventory-impact` | `action`と対象・変更値から、変更前後・必要なrefs・照合値を返す |

影響Queryの`action`は`observation.record_current`・`observation.correct`・`observation.cancel`・`movement.replace`・`movement.cancel`。例えば現在量10の確認では、`action=observation.record_current&product_id=…&value_kind=exact&quantity=10`を指定する。Queryには更新用の`inventory.`接頭辞を付けない。

一覧の`items / total_count / has_more / next_cursor`を利用して続きを取得する。1ページは最大100件で、履歴は既定で取消済みも含む。カーソルは所有者・一覧種別・絞り込みに結び付く。領域・未分類・日付不明などの条件で選んだ一部分を、全件として表示しない。品目の領域を絞っても、現在量の計算には他領域の入出庫を含める。

## 保全と後続範囲

通常のSQL履歴追加には、そのトランザクションで作成・更新した在庫状態の文脈を必要とする。取消と置換は同じ在庫版の中で行い、途中の残量確認をまたぐ置換や取消済み履歴の再有効化を認めない。正規の復元処理はアプリ側でバックアップ全体を検証し、空の所有者領域へ戻すときに、所有者を限定した一時的な復元文脈で過去の版を挿入する。SQLの復元補助関数が確認するのは所有者領域が空であることであり、バックアップの検証自体は行わない。この補助関数と復元文脈は、信頼されたDB実行者が扱う内部機構である。SQL実行者が文脈の設定自体を変更することを防ぐ機構ではない。静的な所有者・型・履歴関係の制約は復元中も保ち、コミット・ロールバック・接続再利用後に例外を残さない。

新形式はphysical18/export16。既存の各専門領域、根拠、分類、元の操作結果を保持し、古い形式は変換・削除せず拒否する。

この基盤には既存在庫表示の整合を含む。在庫の専門入力画面、購入画面での入庫有無・確認との前後関係の選択、確認後の購入訂正の照合、調理・摂取・栄養、家事の実消費画面は後続である。APIの部分成果だけでFD07や親Issueを完了にしない。
