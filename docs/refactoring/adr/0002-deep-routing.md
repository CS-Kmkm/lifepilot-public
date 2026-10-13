# ADR-02 — URLを第一級のページ状態にする（旧提案: 採用）

> **履歴資料（2026-10-12時点）:** 以下の現行実装の記述・提案・チェックリストは当時の記録です。新設計は[LP2仕様](../README.md)、継承・置換の判断は[対応表](../feature-map.md)を参照してください。旧ADRの承認、旧URL/Command/データ互換、旧フェーズ順は後続実装の必須条件ではありません。

**Status: LP2で置換（継承/置換の詳細は対応表）— 以下は旧提案の記録。** [全ADR概要](../r0-architecture-decisions.md) / [製品コンセプト](../product-concept.md)。現時点のmainに実装済みと解釈しない。

**Context:** 現行`src/app/page.tsx` → `LifePilotApp.tsx`、`setPage`切替。Search/Reviewは`openPage(domain,date)`で画面移動するが、独立URLではない。

**Decision:** App Router上の深いURLを利用し、`/`は`/today`へ。R0目標は以下（最終実装の具体的な動的セグメントはR1でADRを補完可能）:

| 共通 | Domain | Perspective |
| --- | --- | --- |
| `/today`、`/inbox`、`/assistant`、`/search`、`/settings` | `/domains/food`、`/domains/food/meals`、`planning`、`cooking`、`stock`、`nutrition` | `/manage/tasks`、`routines`、`procedures`、`/manage/goals` |
| `/`（互換入口） | `/domains/health`、`sleep`、`exercise`、`measurements` | `/manage/calendar`、`planning`、`workday`、`/manage/finance`、`transactions`、`payments`、`recurring`、`accounts`、`import`、`/manage/inventory`、`/insights/review` |

各派生URLはフルパスを基底から連結する（表の`planning`は`/domains/food/planning`等）。元レコード参照はクエリ文字列の`?record=<ID>`等、安定したURL契約を採用し、IDが削除・復元されたときも元の操作と履歴/失効状態を適切に示す。**このパラメータ名はR1でテスト可能な契約として固定する**。

旧URL`/`、クライアントの`href="#today"`、ChatGPT callback `?chatgpt`、食事の選択日、検索・Reviewの元Recordリンクを確認し、旧hashへのアクセスを無言で無効化しない。Back/Forward/Reloadに加え、未保存フォームの離脱時の扱いを定義する。ここではデータ永続化を増やさない。

## 旧判定項目（当時の記録・LP2の開始条件ではない）

- 当時の確認項目: 採用・修正・却下の判断と根拠を記録
- 当時の確認項目: 採用時は対象のR1〜R7（必要な場合はD0 #100）のIssue本文・テストへ反映
- 当時の確認項目: 保存データや既存Commandの互換変更をする場合は別ADR・移行試験を要求
