# LifePilot Issue構造・依存関係・着手判断

> 監査更新: 2026-10-12。**この文書は全体の親子構造・依存と運用の索引のみ**を定義する。**個別作業の実装指示・仕様・完了条件は各Issue本文が唯一の正本**。 `main` = `b93103178b185a92e8efa16f9322dc3a175f40b7`（監査時点）。[設計PR #80](https://github.com/CS-Kmkm/lifepilot/pull/80) はレビュー・必須CI成功後、2026-10-12にmainへマージ済み（`c41fc03fa925f4f48a269a547327a223add27c82`）。次のゲートは [R0 #82](https://github.com/CS-Kmkm/lifepilot/issues/82) の監査ADRレビュー。

## 1. 管理対象は相互に別責務の3 Epic

| Epic | 子Issue | 目的と完了の意味 |
| --- | --- | --- |
| [#81](https://github.com/CS-Kmkm/lifepilot/issues/81) Refactor | [#82](https://github.com/CS-Kmkm/lifepilot/issues/82)・[#83](https://github.com/CS-Kmkm/lifepilot/issues/83)・[#84](https://github.com/CS-Kmkm/lifepilot/issues/84)・[#85](https://github.com/CS-Kmkm/lifepilot/issues/85)・[#86](https://github.com/CS-Kmkm/lifepilot/issues/86)・[#87](https://github.com/CS-Kmkm/lifepilot/issues/87)・[#88](https://github.com/CS-Kmkm/lifepilot/issues/88)・[#89](https://github.com/CS-Kmkm/lifepilot/issues/89) | **既存機能の再配置、UI・Query・Command境界の整理**。新生活領域・全データ正規化・Embedding実装まで完了したという意味ではない。 |
| [#90](https://github.com/CS-Kmkm/lifepilot/issues/90) Product Gaps | [#92](https://github.com/CS-Kmkm/lifepilot/issues/92)・[#93](https://github.com/CS-Kmkm/lifepilot/issues/93)・[#94](https://github.com/CS-Kmkm/lifepilot/issues/94)・[#95](https://github.com/CS-Kmkm/lifepilot/issues/95)・[#96](https://github.com/CS-Kmkm/lifepilot/issues/96)・[#97](https://github.com/CS-Kmkm/lifepilot/issues/97)・[#98](https://github.com/CS-Kmkm/lifepilot/issues/98)・[#99](https://github.com/CS-Kmkm/lifepilot/issues/99) | **当初9領域の要件不足を採否・優先順に補完**。いずれも現時点は「候補」であり、Open = 実装着手許可ではない。#99は生活全体の時間記録。 |
| [#91](https://github.com/CS-Kmkm/lifepilot/issues/91) Data/AI Foundation | [#100](https://github.com/CS-Kmkm/lifepilot/issues/100)・[#101](https://github.com/CS-Kmkm/lifepilot/issues/101)・[#102](https://github.com/CS-Kmkm/lifepilot/issues/102)・[#103](https://github.com/CS-Kmkm/lifepilot/issues/103) | **共通RDB契約とAI検索・Contextの将来設計**。#100は設計のみ、#101は採用判断後の移行実装。#102/103は設計。 |

**保留の参照先**: [#2](https://github.com/CS-Kmkm/lifepilot/issues/2)。#23/#75などは `not_planned` でClosed。新Epicや候補Issueの作成によって自動で再Open・採用・実運用済みとしない。**既存機能の完了実績**は閉じた #5/#6/#11/#21/#22等の履歴を参照し、候補 #92〜#99 に二重の完了判定を作らない。

### GitHubの親子関係について

**GitHubネイティブのSub-issue登録を2026-10-12に確認済み。** API `/issues/{id}/sub_issues` により、親 #81 に #82〜#89（8件）、親 #90 に #92〜#99（8件）、親 #91 に #100〜#103（4件）が登録され、各子Issueの `parent_issue_url` も正しい親を指すことを確認した。**親子関係はGitHubネイティブで登録済み**。一方で、下表の先行ブロッカーはIssue本文・本書で表す**論理的依存関係**であり、GitHubネイティブのBlocked by / Blockingが登録されたと意味しない。

## 2. 着手できる状態の意味

| 区分 | 条件 | 対象 |
| --- | --- | --- |
| **コンセプト設計統合済み** | PR #80はmainへマージ済み。R0 #82の監査・ADRレビューが次のゲート | #81・#82・#90・#91の設計基準 |
| **R0/ADRのレビュー待ち** | コンセプトPR #80の統合は完了。今後は #82のADRと先行Issue成果物の承認が必要 | R1〜R7、D0/D2/D3 |
| **機能の採用判断待ち** | 単なるIssue Openでは開始しない。ユーザーが対象/優先/Scopeを明示採用する | #92〜#99 |
| **DB移行の別途許可待ち** | D0のSchema ADR・比較テスト・切戻し・ユーザー承認が必須。本番DBには別の明示許可 | #101 |
| **外部実機・実モデル保留** | 以前の決定を変更しない | #2、#23、#75等 |

**設計を作ること／設計を承認すること／機能を採用すること／実装をPR化すること／PRをマージすること／本番へ適用することは別の状態**。すべてを「Open」だけで判断しない。

## 3. Blocking依存の隣接表（矢印は「後続は先行の成果を必要とする」）

#80のコンセプトPRは統合済みの共通開始ゲート。以下のIssue間の依存は**ハードな入力契約の依存**を表し、Epicの「全件完了」が別Epicの開始をブロックすることはない。

| 子Issue | 先行のブロッカー | 意味・注意 |
| --- | --- | --- |
| [#82](https://github.com/CS-Kmkm/lifepilot/issues/82) R0 現行機能・要求の監査 | #80の設計PRのみ | 現在の正本/要求を棚卸しして、D0が使う入力を確定。**D0承認をR0の完了条件にしない** |
| [#83](https://github.com/CS-Kmkm/lifepilot/issues/83) R1 Shell / Routing | [#82](https://github.com/CS-Kmkm/lifepilot/issues/82) | 各Issueの受入れを満たした成果/契約が必要 |
| [#84](https://github.com/CS-Kmkm/lifepilot/issues/84) R2 食事・健康再編 | [#83](https://github.com/CS-Kmkm/lifepilot/issues/83) | R1の共通ページ/Command基盤後、別々のPRで並行可 |
| [#85](https://github.com/CS-Kmkm/lifepilot/issues/85) R3 金銭・タスク・在庫再編 | [#83](https://github.com/CS-Kmkm/lifepilot/issues/83) | R1の共通ページ/Command基盤後、別々のPRで並行可 |
| [#86](https://github.com/CS-Kmkm/lifepilot/issues/86) R4 Calendar/Time Projection | [#84](https://github.com/CS-Kmkm/lifepilot/issues/84)、[#85](https://github.com/CS-Kmkm/lifepilot/issues/85) | 各Issueの受入れを満たした成果/契約が必要 |
| [#87](https://github.com/CS-Kmkm/lifepilot/issues/87) R5 Today/Search/Review | [#84](https://github.com/CS-Kmkm/lifepilot/issues/84)、[#85](https://github.com/CS-Kmkm/lifepilot/issues/85)、[#86](https://github.com/CS-Kmkm/lifepilot/issues/86) | 各Issueの受入れを満たした成果/契約が必要 |
| [#88](https://github.com/CS-Kmkm/lifepilot/issues/88) R6 Domain/Application境界 | [#83](https://github.com/CS-Kmkm/lifepilot/issues/83)、[#100](https://github.com/CS-Kmkm/lifepilot/issues/100) | #100の共通契約を先に確認。#101のDB移行作業は含めない |
| [#89](https://github.com/CS-Kmkm/lifepilot/issues/89) R7 統合回帰 | [#84](https://github.com/CS-Kmkm/lifepilot/issues/84)、[#85](https://github.com/CS-Kmkm/lifepilot/issues/85)、[#86](https://github.com/CS-Kmkm/lifepilot/issues/86)、[#87](https://github.com/CS-Kmkm/lifepilot/issues/87)、[#88](https://github.com/CS-Kmkm/lifepilot/issues/88) | 3軸・3層と横断フローの総合受入れ。#90/#91の全採用実装は不要 |
| [#92](https://github.com/CS-Kmkm/lifepilot/issues/92) Food追加機能 | [#84](https://github.com/CS-Kmkm/lifepilot/issues/84)、[#85](https://github.com/CS-Kmkm/lifepilot/issues/85) | 各Issueの受入れを満たした成果/契約が必要 |
| [#93](https://github.com/CS-Kmkm/lifepilot/issues/93) Sleep追加機能 | [#84](https://github.com/CS-Kmkm/lifepilot/issues/84) | 各Issueの受入れを満たした成果/契約が必要 |
| [#94](https://github.com/CS-Kmkm/lifepilot/issues/94) Exercise追加機能 | [#84](https://github.com/CS-Kmkm/lifepilot/issues/84) | 各Issueの受入れを満たした成果/契約が必要 |
| [#95](https://github.com/CS-Kmkm/lifepilot/issues/95) Household追加機能 | [#83](https://github.com/CS-Kmkm/lifepilot/issues/83)、[#85](https://github.com/CS-Kmkm/lifepilot/issues/85) | 各Issueの受入れを満たした成果/契約が必要 |
| [#96](https://github.com/CS-Kmkm/lifepilot/issues/96) Wardrobe追加機能 | [#85](https://github.com/CS-Kmkm/lifepilot/issues/85)、[#100](https://github.com/CS-Kmkm/lifepilot/issues/100) | 各Issueの受入れを満たした成果/契約が必要 |
| [#97](https://github.com/CS-Kmkm/lifepilot/issues/97) Work追加機能 | [#99](https://github.com/CS-Kmkm/lifepilot/issues/99)、[#100](https://github.com/CS-Kmkm/lifepilot/issues/100) | 各Issueの受入れを満たした成果/契約が必要 |
| [#98](https://github.com/CS-Kmkm/lifepilot/issues/98) Learning追加機能 | [#99](https://github.com/CS-Kmkm/lifepilot/issues/99)、[#100](https://github.com/CS-Kmkm/lifepilot/issues/100) | 各Issueの受入れを満たした成果/契約が必要 |
| [#99](https://github.com/CS-Kmkm/lifepilot/issues/99) 汎用Activity Time | [#86](https://github.com/CS-Kmkm/lifepilot/issues/86)、[#88](https://github.com/CS-Kmkm/lifepilot/issues/88)、[#100](https://github.com/CS-Kmkm/lifepilot/issues/100) | 既存の時間Projection/共通Command契約が先。新たなTimeEntry保存は別の機能追加 |
| [#100](https://github.com/CS-Kmkm/lifepilot/issues/100) D0 RDB設計ADR | [#82](https://github.com/CS-Kmkm/lifepilot/issues/82) | R0の現行Entity/Command棚卸しを入力にRDBのADRを定義 |
| [#101](https://github.com/CS-Kmkm/lifepilot/issues/101) D1 RDB段階移行 | [#88](https://github.com/CS-Kmkm/lifepilot/issues/88)、[#100](https://github.com/CS-Kmkm/lifepilot/issues/100) | 設計承認後に別途移行採用判断。PR着手と本番移行も別承認 |
| [#102](https://github.com/CS-Kmkm/lifepilot/issues/102) D2 検索/Embedding設計 | [#100](https://github.com/CS-Kmkm/lifepilot/issues/100) | D0のsource/owner/revision/deletion仕様を利用。D1全面移行を待つ必要なし |
| [#103](https://github.com/CS-Kmkm/lifepilot/issues/103) D3 Life Context設計 | [#100](https://github.com/CS-Kmkm/lifepilot/issues/100)、[#102](https://github.com/CS-Kmkm/lifepilot/issues/102) | D2検索契約の設計を参照。ただし初期の構造化SQL専用Contextは分離可能 |
 
**検証**: 上記Hard-blocking依存の閉路はない。#82→#100→#88→#101と進み、#82→#83→#84/#85→#86→#87、#88も通過して#89へ進む。Product Gap候補 #92〜#99は、先行作業と**採用決定の両方**を満たして初めて実装可能。

## 4. 競合しやすい責務の明確化

| 重なりそうな領域 | 前者 | 後者 | 結論 |
| --- | --- | --- | --- |
| R0とD0 | [#82](https://github.com/CS-Kmkm/lifepilot/issues/82) 既存要件・画面/Command/現在保存の棚卸し | [#100](https://github.com/CS-Kmkm/lifepilot/issues/100) 将来RDB/権限/関係/FKの設計ADR | **#82→#100。循環依存させない** |
| R6とD1 | [#88](https://github.com/CS-Kmkm/lifepilot/issues/88) StateStoreを抽象化したApplication/Query責務 | [#101](https://github.com/CS-Kmkm/lifepilot/issues/101) JSONBから正規化テーブルへの実データ移行 | 新DBの具体的な移行は#101のみ |
| R4と実活動時間 | [#86](https://github.com/CS-Kmkm/lifepilot/issues/86) 既存のTask/Plan/Resultの表示Projection | [#99](https://github.com/CS-Kmkm/lifepilot/issues/99) 新しいTimeEntryの記録と共通集計 | #86完了で#99の新機能が実装済みとはしない |
| R2とFood Gap | [#84](https://github.com/CS-Kmkm/lifepilot/issues/84) 既存食事・健康ページの再配置 | [#92](https://github.com/CS-Kmkm/lifepilot/issues/92) 追加の生活省力化機能 | 新規最適化や高度な候補生成は#92だけ |
| R3と家事/衣服等 | [#85](https://github.com/CS-Kmkm/lifepilot/issues/85) 既存全在庫/Task/金銭の共通UI | [#95](https://github.com/CS-Kmkm/lifepilot/issues/95)・[#96](https://github.com/CS-Kmkm/lifepilot/issues/96)等の新領域正本 | 本体リファクタリングで空の専門機能を作らない |
| D2とD3 | [#102](https://github.com/CS-Kmkm/lifepilot/issues/102) 文書/Chunk/Embedding/Search基盤 | [#103](https://github.com/CS-Kmkm/lifepilot/issues/103) 用途限定Life Context・Agent検索/操作契約 | 正本はRDB。Embeddingは派生Index。D3の構造化ContextはVector実装を必須としない |

## 5. Issue更新とAI実装エージェントの運用

- Epic: **一覧・採用/完了の状態・ブロッカー・PRへのリンクのみ**。個別のコード変更手順を重複して置かない。
- 子Issue: **親・区分（設計/改修/新規機能/移行）・着手判断・Hard-blocking依存・関連非ブロックIssue**を先頭の「追跡メタデータ」に記載する。実装の対象、非対象、テスト、受入れは**そのIssue自身の本文**を正とする。
- ブロック解除は「依存IssueがClosed」だけでは不足し、**その成果PRがマージ済みか、明示的な契約レビューが完了していること**を確認する。
- #90は全候補IssueがOpenだからといって「すべて実装する計画」としない。採用/不採用の判断を記録し、必要なら採用された子Issueだけ着手する。
- #91のうち#100/#102/#103は設計検討が主で、#101の実装は別途ゲートに置く。単なる「AI基盤設計完了」をEmbedding実装済みと言い換えない。
- 実装エージェントへの指示: 「最新main、#80、[構造表](issue-structure.md)、担当のIssue本文・直接ブロッカーの成果PRを確認し、採用・マージ・本番許可を勝手に推測せず、範囲を限定したPRを作りレビュー待ちで停止する。」

## 6. GitHubネイティブ機能の登録状況

- **Sub-issue: 完了。** #81（8件）、#90（8件）、#91（4件）、合計20件。親子の対応・件数をAPIで再取得して確認済み。
- **依存関係: 論理関係として管理。** 本書と各Issueの「先行ゲート」が現在の正本。GitHubネイティブのBlocking/Blocked byとしては未検証・未登録であり、必要なら別の操作で対応する。
- **進捗管理: 親EpicのSub-issues表示を利用可能。** IssueがOpenかどうかは着手許可や設計の採用を意味しない。
