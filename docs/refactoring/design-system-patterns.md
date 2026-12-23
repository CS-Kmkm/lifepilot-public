# LP2 のデザインシステム：トークン・部品・画面の型

#231（Phase 3）B05・B06。LP2 の画面を作る・直す・確認するときの共通の約束である。トークンは`src/features/lp2/lp2.css`の`.lp2`、部品は`src/features/lp2/primitives/`（`index.ts`から読み込む）、確認は`tests/lp2/primitives.test.ts`。外部の UI ライブラリや StyleX は使わず、React 19 と CSS だけで作る。

既存の`.lp2-*`クラスと`--lp2-*`トークンは値も名前もそのまま残し、意味のトークンはその別名として足した（Wave 1）。Wave 2 と #231 の仕上げで、頻度の高い画面から部品へ移した。今の実例は次のとおり（移していない画面は末尾の「残りの移行」）。

| 画面 | 使っている部品 |
| --- | --- |
| 「＋」（記録を追加。`src/features/lp2/QuickAdd.tsx`） | `Dialog`、`List`、`Notification` |
| 食事のすばやく記録（`/domains/food`、`food/QuickFoodPanel.tsx`） | `Card`、`Button`、`Field`＋`Input`、`List`、`StatusBadge`、`Notification` |
| タスク・習慣（`/manage/tasks`、`planning/PlanningView.tsx`） | `Tabs` |
| 1日の締め（`/day-close`、`day-close/`） | `Card`、`Button`、`Notification` ほか |
| 取り込みの確認（`/records/review`、`ingestion/`） | `Card`、`Button`、`StatusBadge` ほか（確認の案内は`Notification`の見た目だけを使う`ReviewGuidance`。カードの一部なので live region にしない） |

## 意味のトークン

新しい CSS と部品は、色の名前（`--lp2-forest`など）ではなく次の意味の名前を使う。値は既存のトークンを参照するので、元の色を変えれば両方が変わる。

| 用途 | トークン | 値（参照先） |
| --- | --- | --- |
| 背景 | `--lp2-color-bg` | `--lp2-bg`（#f7f7f2） |
| 面 | `--lp2-color-surface`／`-surface-subtle`／`-surface-tint` | `--lp2-paper`／`--lp2-sage`／`--lp2-tint` |
| 文字 | `--lp2-color-text`／`-text-2` | `--lp2-text`／`--lp2-text-2` |
| 補足の文字 | `--lp2-color-text-muted` | `--lp2-muted`（#566357。紙の上で 4.5:1 以上） |
| 線 | `--lp2-color-border`／`-border-strong`／`-border-control` | `--lp2-line`／`--lp2-line-strong`／`--lp2-field`（入力欄の枠。3:1 以上） |
| 主な操作 | `--lp2-color-primary`／`-primary-strong`／`-on-primary` | `--lp2-forest`／`--lp2-forest-dark`／`--lp2-paper` |
| 情報 | `--lp2-color-info`／`-info-soft`／`-info-line` | `--lp2-forest-dark`／`--lp2-sage`／#d3dccb |
| 成功 | `--lp2-color-success`／`-success-soft`／`-success-line` | `--lp2-ok`／`--lp2-ok-soft`／#c5dccb |
| 注意 | `--lp2-color-warning`／`-warning-soft`／`-warning-line`／`-warning-accent` | `--lp2-warn`／`--lp2-warn-soft`／#ecd6b4／#b27424 |
| 危険・失敗 | `--lp2-color-danger`／`-danger-soft`／`-danger-line` | `--lp2-danger`／`--lp2-danger-soft`／#e6c4bf |
| 使えない入力欄 | `--lp2-color-disabled-surface` | #f1f3ec |
| フォーカス | `--lp2-color-focus`／`-focus-on-dark` | `--lp2-focus`／`--lp2-focus-light`（濃い緑の面の上） |
| 余白 | `--lp2-space-1`〜`-6`、`-8` | .25rem・.5rem・.75rem・1rem・1.25rem・1.5rem・2rem |
| 角丸 | `--lp2-radius-xs`／`-sm`／`-md`／`-lg`／`-xl`／`-pill` | 6px／10px／12px／14px（`--lp2-radius`）／18px／999px |
| 文字の大きさ | `--lp2-font-xs`／`-sm`／`-base`／`-md`／`-lg`／`-xl` | .8125rem／.875rem／.9375rem（本文）／1rem／1.22rem（h2）／1.75rem（h1） |
| 行の高さ | `--lp2-leading-tight`／`-snug`／`-body` | 1.3／1.5／1.7 |
| 押せる大きさ | `--lp2-target-min`／`-target-min-fine` | 44px（タッチ・スマートフォン）／24px（WCAG 2.2 AA の下限） |

文字の大きさは必ず rem で書く。px の文字はブラウザーの文字サイズの設定に従わず、`eval:ui`の text-200-setting で「大きくならない要素」として数えられる（docs/evaluation/ui.md）。

## 状態の表し方（すべての部品で同じ）

どの状態も色だけで表さない（WCAG 1.4.1）。色に加えて形・文字・カーソルのどれかを必ず添える。

| 状態 | 見た目 | 支援技術への伝え方 |
| --- | --- | --- |
| フォーカス | 3px の実線の輪郭（`--lp2-focus-ring-width`）、2px 離す。消さない。濃い面では`--lp2-color-focus-on-dark` | 要素そのもののフォーカス |
| 使えない | 不透明度 .5（`--lp2-disabled-opacity`）と「禁止」カーソル。入力欄は灰色の面と淡い枠 | `disabled`。処理中のボタンなどフォーカスを残したいときは`aria-disabled="true"`（押しても何もしない） |
| 誤り | 入力欄の枠を危険色で太く（枠＋1px の影）、欄の下に「!」の印と文字 | `aria-invalid="true"`と、誤りの文への`aria-describedby`。誤りの文は`role="alert"` |
| 処理中 | 回る輪（形）と文字（「保存しています…」など）。ボタンの不透明度は落とさない | `aria-busy="true"`と`aria-disabled="true"`。文字を替えないときは視覚的に隠した「（処理中）」 |
| 選択中のタブ | 枠と下線（擬似要素の`border`。強制カラーでも残る）。大きさは変えない | `aria-selected="true"` |
| 状態の札・通知 | 種類ごとに形の違う印（• i ✓ ! ×）と文字 | 文字そのもの。通知は視覚的に隠した種類の語（「エラー：」など）を先に読む |

動きを減らす設定（`prefers-reduced-motion: reduce`）では、`.lp2`の中のアニメーションと遷移を止める（既存の一括の規則）。部品は新しい動きを足していない。処理中の輪は止まっても形と文字が残るので、状態は伝わる。

## 部品

すべて`@/features/lp2/primitives`から読み込む。既存のクラス（`.lp2-button`、`.lp2-field`、`.lp2-card`、`.lp2-badge`、`.lp2-notice`）をそのまま使うので、手で書いた要素と並べても見た目がそろう。

| 部品 | 主な引数 | 決まっていること |
| --- | --- | --- |
| `Button` | `variant`（`primary`・`secondary`・`quiet`・`danger`）、`size`（`sm`・`md`）、`loading`、`loadingLabel`、`type`（既定`button`） | ネイティブの`<button>`。`md`は高さ44px、`sm`は2rem（タッチ端末と640px未満では44px）。`loading`中はフォーカスを残したまま押せない。フォームの送信は`type="submit"`を明示する。`buttonClassName()`でリンクにも同じ見た目を付けられる |
| `Field`＋`Input`・`Select`・`Textarea` | `label`、`hint`、`error`、`required`、`disabled`、`id`（省略時は自動） | `<label for>`で欄と結ぶ。補足は欄の上（自動入力の候補に隠れない）、誤りは欄の下。`aria-describedby`は「誤り 補足」の順、`aria-invalid`は誤りがある間だけ。必須はラベルに「（必須）」と`required`。欄の文字は16px以上（`max(1rem, 1em)`。iOS の拡大を防ぐ）。誤りは送信時か欄を離れたときに出し、打つたびには出さない |
| `Tabs` | `label`（タブ列の名前）、`items`（`id`・`label`・`panel`・`disabled`）、`selectedId`／`defaultSelectedId`、`onSelect`、`activation`（`automatic`・`manual`）、`tablistClassName`、`panelFocusable`（既定`true`） | `role="tablist"`・`tab`・`tabpanel`。Tab キーで入ると選択中のタブに止まり（ロービング tabIndex）、←→で移動（端で折り返す）、Home・End で端へ。使えないタブは飛ばす。既定は「移ると選ぶ」。表示に読み込みや URL の変更が伴うときは`manual`（Enter・Space で選ぶ）。タブ列は1行で、入りきらなければ横に流れる。`aria-controls`は付けない。画面間の移動には使わない（それは`.lp2-tabs`のリンクと`aria-current`）。パネルはすべて描いたまま`hidden`で隠すので、入力は切り替えても残る。パネルが入力欄から始まるときは`panelFocusable={false}`にし、Shift+Tab で欄からタブへ直接戻れるようにする |
| `Dialog` | `open`、`onClose(returnValue)`、`title`、`description`、`footer`、`closedBy`（`closerequest`・`any`・`none`）、`onCancel`、`initialFocusRef`、`testId` | ネイティブの`<dialog>`を`showModal()`で開く。背後を操作できなくする・フォーカスを中に留める・Esc で閉じる・開いた要素へフォーカスを返すのはブラウザーに任せ、`role="dialog"`・`aria-modal`・自前のフォーカストラップは付けない。名前は`aria-labelledby`（見出し）、説明は`aria-describedby`。閉じるボタンは`requestClose()`を使うので、未保存の確認を`onCancel`に書けば Esc と同じく効く。開いたまま画面から外された場合だけ、開いた要素へフォーカスを戻す。背後のスクロールは`overscroll-behavior`で止める。`.lp2`の中に置く（トークンが効くように）。`open`が正で、`onClose`の後も`open`が`true`のままなら開き直す（ブラウザーが2度目の Esc を止められずに閉じても、中の入力と送信中の操作は残る） |
| `List` | `items`、`itemKey`、`renderItem`、`empty`、`variant`（`divided`・`plain`）、`itemClassName`、`<ul>`の属性 | 1つの`<ul>`と項目ごとの`<li>`（読み上げで件数が分かる）。0件のときは空の`<ul>`ではなく`empty`の文を出す。`divided`は`.lp2-list`の区切り線、`plain`は画面のクラスで並べる。役割やキー操作は足さない。行の中のリンク・ボタンは行が持つ |
| `Card` | `as`（`section`・`article`・`div`）、`title`、`headingLevel`、`actions`、`footer`、`tone`（`default`・`quiet`・`attention`） | `section`・`article`は見出しで名前を付ける。見出しの段は画面の見出しの1つ下 |
| `StatusBadge` | `tone`（`neutral`・`info`・`success`・`warning`・`danger`）、`children`（状態の文字。必須）、`announceTone` | 印＋文字。印は`aria-hidden`。文字だけで種類が分からないときは`announceTone`で「注意：」などを読む |
| `Notification` | `tone`（`info`・`success`・`warning`・`error`）、`title`、`children`、`action`、`onDismiss`、`returnFocusRef` | 情報・成功は`role="status"`、注意・エラーは`role="alert"`。読み上げるのは文だけで、ボタンは live region の外。`action`は画面の別の場所にもある操作の近道に限る。閉じたあとのフォーカスは`returnFocusRef`へ |

live region は、ページにある領域の中身が変わったときに確実に読まれる。通知は、画面に置いたままの入れ物（シェルの保存の知らせの領域など）の中に出し、入れ物と同時に作らない。モーダルの中や、モーダルが開いている間の背後には通知を出さない。

## 画面の型

設計とレビューは次の6つの型で考える。1つの画面が複数の型を持ってよい（一覧の中の空状態など）。

### 1. 一覧＋検索・絞り込み

実例：「＋」の最近の記録（`List`）、食事のすばやく記録の候補と在庫の確認（`List`）、タスク・習慣の切り替え（`Tabs`）。

- 見出し → 絞り込み（`<search>`の中のフォーム。`Field`と`Button`）→ 件数 → 一覧の順に置く。
- 絞り込みは「適用」を押して反映する。選択肢を変えただけで送信しない。適用した条件は URL に残し、戻ったときに同じ一覧になる。
- 一覧の各行は詳細へのリンクを1つ持つ。状態は`StatusBadge`で文字と印を添える。
- 同じ画面の中で見方を切り替えるだけなら`Tabs`、URL ごとに別の画面なら`.lp2-tabs`のリンク。

### 2. 詳細

実例：食事の画面の詳細（`/domains/food?entry=…`）。

- 見出し（記録の名前）→ 状態（`StatusBadge`）→ 事実（`.lp2-facts`）→ 関連 → 操作の順。
- 操作は`Card`の`actions`か末尾にまとめ、主な操作を1つだけ`primary`にする。取消・削除は`danger`で、確認の`Dialog`を通す。
- 戻り先は一覧の絞り込みを保つ（`safeReturn`）。

### 3. 入力

実例：食事のすばやく記録の「外食・惣菜の名前」（`Field`＋`Input`、`Button type="submit"`）、1日の締め（`/day-close`）。

- `<form>`の中に、1列で`Field`を並べる。ラベルは欄の上、補足は欄の上、誤りは欄の下。
- 必須は「（必須）」と`required`。任意の部分は折りたたみ（`.lp2-fold`）に入れ、閉じた見出しに今の値を出す。
- 送信は`Button type="submit" variant="primary"`。送信中は`loading`にして二重送信を防ぐ。送信前に押せなくはしない（押してから誤りを示す）。
- 送信で誤りがあれば、最初の誤りの欄へフォーカスを移す。

### 4. 確認

実例：食事のすばやく記録の「記録する前に確認してください」（在庫の変更前と変更後）、1日の締めの確認。

- 取り消せない操作や、影響が大きい操作の前に`Dialog`で確かめる。題は問い（「記録を削除しますか？」）、説明に結果（「元に戻せません」）。
- `initialFocusRef`は安全な方（「やめる」）に向ける。危険な操作は`danger`。
- 入力の変更点を確かめる画面は、変更前と変更後を並べる（`.lp2-diff`）。

### 5. 空状態

実例：「＋」の「直近30日の記録はまだありません。」（`List`の`empty`。下に「新しく記録」がある）。

- 「何がないか」と「次に何をすればよいか」を1つずつ書き、その操作を置く（`.lp2-empty`＋`Button`またはリンク）。
- 絞り込みの結果が0件のときは、条件を緩める操作（「条件を外す」）を出す。何も記録がないときと文を分ける。

### 6. 失敗と回復

実例：食事のすばやく記録の「…は記録していません」（`Notification tone="warning"`と「入力を残して変えて記録」「最新の内容を読み込む」）。同じ状態は画面が違っても同じ部品で表す：すばやく記録の確認中と「記録していません」は、食事の画面と「＋」で同じ`QuickFoodChecking`・`QuickFoodNotRecorded`を使う。

### 「＋」から保存したあと

「＋」（記録を追加）から保存したときは、元の画面にとどまり、シェルの保存の知らせ（「…を開く」）から記録を開けるようにする。食事のすばやく記録もこれに従う（#231 B07 の「保存後は食事画面」は、知らせのリンクで食事の画面の記録へ1回で行けることで満たし、既知の献立・定番の「0遷移」を優先する）。食事の画面を表示しているときは、その画面が一覧を読み直し、実施を記録した献立はすばやく記録の候補から外れる。「変えて記録」「詳しく入力」は、食事の画面の完全なフォームを元の内容（外食の名前を含む）で開く。

- 読み込みや保存の失敗は`Notification tone="error"`（`role="alert"`）。何が起きたか、入力が残っているか、次に何をするかを書く。
- 「同じ操作で再試行」「保存されたか確認する」などの回復の操作を`action`か通知の近くに置く。入力は欄に残し、消さない。
- 欄ごとの誤りは`Field`の`error`。画面全体の失敗と欄の誤りを混ぜない。
- 処理中は`loading`のボタンと、ページの`aria-busy`（`.lp2-page`）で表す。「読み込んでいます…」を live region で何度も読ませない。

## 参照した modern-web-guidance

ローカルの写し（`.agents/skills/modern-web-guidance/`）だけを読んだ。

| ガイド | 反映したこと |
| --- | --- |
| `dialog`（guides/ui-components/dialog.md） | `showModal()`、`role`・`aria-modal`・フォーカストラップを付けない、`closedby`と Safari での代替、`returnValue`を読んだら空に戻す、`requestClose()`、`dialog[open]`だけで`display`を決める、背後のスクロールを止める CSS |
| `tabs`（guides/ui-components/tabs.md） | ボタンのタブ、`aria-selected`、`aria-controls`を付けない、選択中のタブにフォーカスが入る、既定は「移ると選ぶ」、選択中の印を色だけにしない・擬似要素の線で描く、1行で横に流す |
| `forms`（guides/forms/forms.md） | `<label for>`、`aria-describedby`・`aria-invalid`、必須の表示、欄の文字16px以上、送信時の誤りの扱い、補助のボタンに`type="button"` |
| `accessibility`（guides/accessibility/accessibility.md） | フォーカスの輪、押せる大きさ（24px以上、タッチでは大きく）、補足を欄の上に、live region の強さの使い分け、ネイティブのモーダル |
| `persistent-toast-notifications`（guides/ui-components/persistent-toast-notifications.md） | 通知のボタンを読み上げに含めない、閉じたあとのフォーカス、モーダルと通知を重ねない |
| `motion`（guides/ui-behaviors/motion.md） | 動きを減らす設定への対応 |

ガイドと違えた点：

- タブのロービングは`focusgroup`ではなく手で書いた。`focusgroup`は Chromium だけで、代替のライブラリは足さない決まりのため。
- 動きを減らす設定は、既存の一括の規則（`.01ms`）を残した。ガイドは個別の対応を勧めるが、既存の画面の挙動を変えないため。Wave 2 で個別の`@media (prefers-reduced-motion: no-preference)`へ移すかを決める。
- タブのパネルは`hidden="until-found"`ではなく`hidden`。ページ内検索で隠れたパネルを開く同期（`beforematch`）は Wave 2 で必要になったときに足す。

## 残りの移行

- 既存の`Field`（`src/features/lp2/fields.tsx`）は多くの画面がまだ使っている。補足を欄の下に置き、`aria-describedby`を各画面で組み立てている。部品の`Field`へ移すと補足が欄の上へ動き、欄の文字が15pxから16pxになるため、一括で置き換えず、画面ごとに`eval:ui`の撮影で前後を比べて移す。
- 「＋」（`.lp2-quick-sheet`）は`Dialog`へ移した。シートの位置と余白は`.lp2-dialog.lp2-quick-sheet`で決める。開いた要素へのフォーカスの戻りと Esc は`tests/browser/lp2-primitives-keyboard.spec.ts`で確かめる。
- タスク・習慣の切り替えは`Tabs`へ移した。タブの見た目は部品の`.lp2-tablist`にそろい、置き場所（幅）は`.lp2-plan-tabs`のまま。
- 既存の`.lp2-badge`は印を持たない。`StatusBadge`へ移すと幅が印の分だけ広がる。
- 1つの画面を移すたびに、その画面の`eval:ui --suite capture`の指摘が増えていないことを確かめる。
