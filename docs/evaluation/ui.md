# UI の評価（#229 A04）

画面の到達・状態・幅ごとの見た目と、操作の負担を、使い捨ての DB と合成シナリオ（[合成生活シナリオ](scenarios.md)）の上で自動で測る。#210 の基準値（[操作基準値](../refactoring/operation-baseline-20261113.md)、`tests/browser/lp2-operation-baseline.spec.ts`、`burden.ts`、`playwright.config.ts`）は変えず、`pnpm eval:ui`（suite `baseline`）でそのまま実行する。新しい suite はそれとは別の設定と別の基準値を持つ。

## コマンド

```powershell
pnpm eval:ui                                   # #210 の基準値（変更なし）
pnpm eval:ui --suite capture                   # 画面の撮影・測定と新しい操作の流れ
pnpm eval:ui --suite capture --compare <run-id>  # 前の実行と同じ画面・状態・幅のスクリーンショットを比べる
```

`--suite capture` の流れ：build → 使い捨ての PostgreSQL → サーバー2つ（何も書かない `tests` DB の「空」と、`live` DB の「投入済み」）→ A03 のシナリオを seed 229 で Command から投入して読み取りで確認（`seed-report.json`）→ Playwright（`playwright.eval.config.ts`）→ 報告 → 片付け。

固定する条件：時刻帯 Asia/Tokyo、locale ja-JP、deviceScaleFactor 1、明るい配色、動きを減らす設定、worker 1、シナリオの seed 229。幅は 320 / 360 / 390 / 768 / 1440 CSS px（高さは 800、768 は 1024、1440 は 900）。

## 何を撮るか（`tests/browser/eval/manifest.ts`）

試験のファイルは `tests/browser/eval/*.eval.ts`（`*.spec.ts` にしないので、既定の `pnpm exec playwright test` は拾わない）。

- 画面：[画面一覧](../refactoring/screen-inventory-20261103.md)の 2.1〜2.3 の29画面と、投入した記録の詳細4つ（活動・購入・タスク・睡眠）。
- 幅：主要な流れ（ホーム、活動の記録、購入の記録、記録の履歴、予定と記録、食事）は5つの幅すべて、そのほかは 360 と 1440。
- 状態：

| 状態 | 内容 | データの種類 |
| --- | --- | --- |
| empty | 何も書いていない DB（初回利用） | 合成 |
| normal | 日付の範囲を持つ画面は `SC-DAY-ALL-AREAS` の日。範囲を持たない画面（在庫、品目、タスク、設定など）は投入したすべての記録を映す | 合成。範囲を持たない画面は mixed（合成と半合成が混ざるので別の系列） |
| many | 1日120件（`SC-DENSE-DAY`）、91日の範囲（`SC-MONTHS-LEARNING`）。範囲を持たない画面には normal と同じ画面しかないので撮らない | 合成 |
| semi-synthetic | ATUS の人日（`SC-ATUS-DAYS`） | 半合成 |
| loading | API の読み取りを5秒遅らせ、1秒後に撮る | 合成 |
| error | API の読み取り（GET）に 500 を返し、文字のあるエラーの表示（文書の `role=alert`。Next.js のルートの読み上げ用の要素は shadow root の中なので数えない）が15秒以内に出るかを見る。出てから撮る | 合成 |
| text-200 | 文字200%の近似（ルートの font-size 200%。ブラウザーの文字拡大は再現できない） | 合成 |

## 撮影ごとに測るもの

| 項目 | 内容 | 目標 |
| --- | --- | --- |
| スクリーンショット | ページ全体の PNG（`captures/<画面>--<状態>--<幅>.png`）と sha256。`--compare` のとき、同じ名前の画像と画素の差の割合（ブラウザーの canvas で計算）。ページ全体の画像では、固定の上下の帯（ヘッダー・下のタブバー）が最初の画面の位置に1回だけ写る（Playwright の全体撮影の性質で、実際の表示では画面に固定されている） | 差の判断は人が行う |
| 横のはみ出し | ページの横スクロール量（px）と、画面の外にはみ出す要素。実際に横にスクロールする入れ物（overflow-x が auto か scroll で、中身が入れ物より広い）の中は意図した内部スクロールとして除く。overflow-x が hidden・clip の入れ物に切られて見えない要素は `clipped_elements` として別に記録する（文字の省略表示などがあるので目標にはしない） | 0 |
| 遮蔽 | 見えている操作要素の中心が、固定・sticky の層（ナビ・ダイアログ）に覆われている数。先頭と末尾までスクロールした位置で候補を探し、その要素を画面の中央までスクロールしても覆われたままのものだけを数える（スクロールの途中で帯の下に入るだけのものは数えない）。「見えている」は、大きさがあり、`checkVisibility()` が真で、閉じた `<details>` の中（その summary を除く）にないこと | 0 |
| 小さい操作対象 | 24 × 24 CSS px 未満の操作要素。WCAG 2.2 の 2.5.8 の例外のうち、配置から判断できるもの（文中にある inline の要素、24 × 24 以上のラベルが同じ操作を担う入力、中心の半径12px の円がほかの操作要素にも、ほかの小さい操作要素の円にも重ならない間隔）は除く。例外を除く前の数も `small_targets_raw` に残す | 0（主要なモバイル操作は 44px 程度が設計の目標） |
| axe | axe-core 4.14.0（`@axe-core/playwright` 4.14.0）、WCAG 2.0/2.1/2.2 の A・AA の規則。影響度ごとの数と規則 | serious・critical が 0 |
| 情報量 | `burden.ts` の `density()`（#210 と同じ数え方） | 記録のみ |
| 性能（ラボ値） | Navigation Timing（TTFB、DOMContentLoaded、load）、LCP、CLS（layout shift の最大のセッション窓：間隔1秒未満・窓5秒以内）。ほかの測定でスクロールする前に読む | 記録のみ。ローカルの自動実行の値で、実利用の値ではない |
| UI と API の突合 | normal のホーム・記録の履歴・予定と記録で、投入した活動の題名が main に見えるか | 欠け0 |
| エラー | ページの例外と console のエラー | 0 |

キーボード：主要な画面を 1440 の normal で調べる。最初の Tab でスキップリンクに来るか、その Enter で main に入れるか。続けて先頭から Tab を80回押し、フォーカスの表示がない回数と、main に初めて入った回を記録する。表示は、要素・それを包むラベル・親の outline か box-shadow が、フォーカスを外したときと違うこと（カードの影のような常にある装飾は表示とみなさない）。日付・時刻の入力は、Chromium が欄の中の区切りを強調して示すので計算済みのスタイルでは判定できず、`native_segment_focus` として別に数える。

## 操作の流れ（新しい基準値）

#210 の S1〜S6 とは別の名前（F-*）で、別の基準値とする。数え方は `burden.ts` の `measure()` と同じで、そのほかに次を別の指標として足す：入力した文字数、既定値を書き換えた欄の数、Command の待ち時間、失敗した Command の数、INP の代理値（流れの間の最も長い Event Timing。ラボの代理値で、実利用の INP ではない）。全ページの読み込みをまたいだ流れでは、ページ内で数える値は数えられないので `null`（0 ではない）。

| 流れ | 内容 | 目標（改訂の「既知の予定・再記録」） |
| --- | --- | --- |
| `F-PLAN-TO-ACTUAL` | ホームの予定（日付だけ・30分）から「予定どおり記録」 | 入力0〜1項目、確定1回、画面移動0 |
| `F-NEW-ACTIVITY` | 記録の画面で、時間だけの活動を1件 | 記録のみ |

戻る・再読込・未保存：ホーム → 記録の履歴 → 戻る、再読込、入力途中の再読込（確認が出るか、入力が残るか）を観察して記録する（合否にしない）。

## 合否と報告

- 試験が失敗するのは、画面が表示されないとき（文書が 400 以上、main が出ない、読み込み中が終わらない）と、操作の流れが完了しないときだけ。1つの撮影が失敗しても同じ画面のほかの撮影は続け、失敗した撮影は理由つきで報告に残す。目標に届かない項目（操作の流れの目標とキーボードを含む）は失敗にせず、報告の「指摘」に画面・状態・幅・証拠・画像つきで並べる。Phase 1 は基準値を記録する段階で、ここで出た値を Phase 2 以降の比較の元にする。
- 報告は実行ディレクトリの `ui-report.json`（`lifepilot.eval.ui-report/v1`）と `ui-report.html`。合成と半合成は別に集計する（`series`）。`results.json`（`lifepilot.eval.ui-results/v1`）には各撮影の値がそのまま入る。`run.json` の `seed` に投入の結果の要約が入る。
- Vision レビュー：観点（主操作の明瞭さ、視覚階層、整列、余白、文字の可読性、状態・根拠の表示、一貫性）だけを記録し、承認されたモデルがないので未評価。行うときも補助で、単独の合否にしない。

## 入れなかったもの

- Lighthouse CI：依存が重く、ラボの性能値は Performance API で取れるので入れない。
- Modern Web Guidance（MWG）：公式の `npx modern-web-guidance install` は、版を固定しない取り込みでテレメトリも既定で有効なので使わない。本人の判断（#240、2026-11-25）で、v1.0.0（commit `4dd9683`、Apache-2.0、公開から2週間以上の最新版）のガイド209件をそのまま `.agents/skills/modern-web-guidance/` に置き、手順（`SKILL.md`）を「手元の `INDEX.tsv` で探して読む。npx は実行しない」に書き換えた（テレメトリなし。`legacy-scan` は使えない）。Claude Code からは `.claude/skills/modern-web-guidance/` の案内で同じ場所を読む。出所と変更点は `PROVENANCE.md`。ガイドは指針で、合否の判定には使わない（評価の証拠は実測）。
- ダークテーマ：アプリに暗い配色がない（`prefers-color-scheme` もテーマの設定もない）ので、明るい配色だけを撮る。

## 未評価

通信断と競合の画面、UI 部品のコントラスト（3:1）、タッチ操作そのもの、実利用の INP、Vision レビュー。理由は `ui-report.json` の `unevaluated` に入る。

## 実行結果

2026-11-24、Windows 11、Node 22.18.0、Chromium（Playwright 1.63 の固定版）、PostgreSQL 17（embedded-postgres 17.10.0-beta.17）、commit 98f74dc（PR #236 の先頭）に A04 の作業ツリーを足した状態。

**#210 の基準値**：`pnpm eval:ui --reuse-build`（run `20261124T045149Z-98f74dc-882b`）。13件すべて passed。6場面の入力・選択・確定・画面移動・操作の数は、両方の幅で[操作基準値](../refactoring/operation-baseline-20261113.md)の「#211 の後の値」と同じ。

**capture**：`pnpm eval:ui --suite capture --reuse-build`（run `20261124T045414Z-98f74dc-f9fb`。build は同じアプリのコードで直前に作り直したもの）。試験36件すべて passed（8.7分）。シナリオ14件を投入（合成13、半合成1、すべて確認が通った）。

| 項目 | 値 |
| --- | --- |
| 撮影 | 205（empty 76、normal 84、many 19、semi-synthetic 10、loading 2、error 8、text-200 6）。未評価・失敗0 |
| 系列 | 合成153（指摘のある撮影21）、半合成10（0）、mixed 42（1） |
| 横のはみ出し・遮蔽 | 0・0 |
| 24px 未満 | 例外を除く前2,238、除いた後5：品目の整理の一括選択のチェックボックス（20×20、360）、食事の献立へのリンク（高さ19px、4つの幅） |
| axe（serious・critical） | 21撮影：`definition-list`（serious、`dl` の子の要素が規則に合わない）が振り返り・時間・食事で21、`scrollable-region-focusable`（serious）が時間の 360 で2撮影 |
| エラーの表示 | API に 500 を返した8撮影すべてで、文字のあるエラーの表示が出た |
| キーボード | 主要6画面すべて、スキップリンクから main に入れる。Tab 80回でフォーカスの表示がない要素0、main に入るのは30回目（メニューを通るため） |
| UI と API の突合 | ホーム・記録の履歴・予定と記録の15撮影で欠け0 |
| 性能（ラボ、160撮影） | LCP 中央値400 ms・95%点668 ms・最大1,392 ms。CLS 中央値0.112・95%点0.233・最大0.668。TTFB 中央値7 ms |
| 戻る・再読込・未保存 | 戻る・再読込は元の画面に戻る。入力途中の再読込では確認（beforeunload）が出て、入力は残らない |

操作の流れ（新しい基準値）：

| 流れ | 幅 | 入力 | 選択 | 確定 | 画面移動 | 操作 | 入力文字数 | Command 待ち ms | INP 代理 ms（ラボ） | 目標 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `F-PLAN-TO-ACTUAL` | 1440 | 0 | 0 | 1 | 1 | 3 | 0 | 55 | 120 | 画面移動が1（目標0）で未達 |
| `F-PLAN-TO-ACTUAL` | 360 | 0 | 0 | 1 | 1 | 3 | 0 | 107 | 40 | 同上 |
| `F-NEW-ACTIVITY` | 1440 | 2 | 0 | 1 | 0 | 1 | 13 | 39 | 64 | — |
| `F-NEW-ACTIVITY` | 360 | 2 | 0 | 1 | 0 | 1 | 13 | 36 | 24 | — |

時間と待ち時間は、ローカルの合成データでの自動実行の値で、人の操作時間ではない。

### 問題一覧（Phase 2 へ）

| 重さ | 画面 | 再現 | 内容 | 対象 |
| --- | --- | --- | --- | --- |
| 高 | 振り返り `/review`、時間 `/manage/time`、食事 `/domains/food` | capture の empty・normal・many・text-200、全幅 | axe `definition-list`：`dl` の中に `dt`/`dd`（とその組の `div`）以外の要素がある | Phase 2（UI） |
| 高 | 時間 `/manage/time` | capture の normal・many、360 | axe `scrollable-region-focusable`：横にスクロールする領域にキーボードで入れない | Phase 2（UI） |
| 中 | 品目の整理 `/manage/products` | capture の normal、360 | 一括選択のチェックボックスが 20×20 で、近くの操作要素との間隔が足りない | Phase 2（UI） |
| 中 | 食事 `/domains/food` | capture の normal、360〜1440 | 献立へのリンクの高さが19px で、近くの操作要素との間隔が足りない | Phase 2（UI） |
| 中 | ホームの予定 → 予定どおり記録 | `F-PLAN-TO-ACTUAL` | 予定の画面へ移るので画面移動が1（改訂の目標は0） | Phase 2（UI） |
| 情報 | 全画面 | capture の normal | CLS の最大0.668（ラボ）。データの読み込み後の配置の変化と考えられる。実利用の値ではない | Phase 2 で確認 |
