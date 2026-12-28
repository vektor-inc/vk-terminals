# 追加リストの表示と作業ペイン起動

宣言ファイルの形式、ID、文字列制限は [VK Orchestrator の追加ウィジェット仕様](https://github.com/vektor-inc/vk-orchestrator/blob/main/docs/specification-addon-widgets.md) を正とする。ここでは VK Terminals 側の表示と操作を定める。

## 読み込み

`~/.vk-terminals/config.json` の絶対パス `addonWidgetsPath` と配列 `addonWidgetIds` を使い、登録順に `<id>.json` を読む。ID は英小文字、数字、ハイフンの契約に適合するものだけを使う。main プロセスで宣言全体を検査し、`schemaVersion: 1`、`kind: "addon-list"` の有効なファイルだけを renderer へ渡す。ファイルが無い、壊れている、契約に合わない場合はそのリストを表示しない。ファイル変更は定期監視で画面へ反映する。

## 表示

タスク一覧の直後、格納ペインの前に、追加リストごとの折りたたみ可能なカードを置く。新しい宣言を一度も見ていないリストは表示せず、一度表示したリストは情報が古くなっても残す。古さは `updatedAt` と `staleThresholdMs` から毎回判定し、注記を表示する。カードは検査済みの文字列をテキストとして描画し、URL は開く直前にも http/https を検査する。スマートフォン版には表示しない。

## 確認と起動

`openPane` ボタンで、作業フォルダと初期プロンプトを示す確認ダイアログを開く。キャンセルを初期フォーカスとし、Escape と背景クリックでも閉じる。確定時は renderer からリスト ID、カード ID、ダイアログを開いた時点の内容の照合値、選んだ選択肢の `id` と `value` だけを main へ渡す。指示の文章は渡さない。main はファイルを再読込して検査し、照合値が変わっていれば起動しない。作業フォルダが存在するディレクトリであることを確かめたうえで既存の新規ペイン作成経路を使う。初期プロンプトは所有者だけが読める一時ファイルに書き、`launchAttempts.buildPromptArgument` を通して起動引数に渡す。本文はシェルのコマンド文字列に挿入しない。連打による重複起動を防ぐ。

### 選択肢（`openPane.choices`）

`choices` は任意の配列で、起動のたびに変える指定を確認ダイアログの選択欄にする。

```json
"choices": [
  {
    "id": "publish",
    "label": "記事の公開",
    "options": [
      { "value": "manual", "label": "手動", "prompt": "" },
      { "value": "auto", "label": "自動", "prompt": "--publish=auto" }
    ]
  }
]
```

- 選択欄は 10 個まで、`options` は 1〜20 個。空の `choices` は、項目が無い場合と同じ扱いにする。
- `id`・`label`・`value` は 200 文字まで。`id` はカード内、`value` は同じ選択欄内で重複できない。制御文字の扱いは他の項目と同じ。
- `prompt` は必須の文字列。空文字列は何も足さない。空白だけの文字列は不正で、改行は `initialPrompt` と同じく使える。
- どの組み合わせを選んでも、足した後の指示が 8,000 文字に収まることを読み込み時に確かめる。
- 不正な項目が 1 つでもあれば、その一覧全体を表示しない。

各選択欄は先頭の選択肢を選んだ状態で開く。選んだ `prompt` のうち空でないものを、`choices` の並び順に半角スペース 1 つでつないで `initialPrompt` の後ろに足す。画面の完成形と main の起動は同じ関数（`utils/addonChoices.js`）で組み立てる。選択の不足・重複、宣言に無い `id` や `value`、選択欄が無いカードへの選択は起動を拒否する。

## タスク編集画面の run-ci と選択肢の注意文（追加リストとは別の契約）

以下は `kind: "task-list"` のタスクの `controls` に渡す仕様であり、追加リスト（`addon-list`）の仕様ではない。デスクトップ・モバイルともに適用する。

- `type: "select"`, `field: "reviewRunCi"`, `label: "run-ci"` とし、`section: { "id": "review", "label": "レビュー" }` に置く。値は `inherit`・`run`・`skip`。
- 選択肢の `command` は `{ "action": "set-review-run-ci", "taskId": "10", "to": "skip", "expected": "inherit" }` の形。単独の操作と `apply-batch` の `ops` の両方で受理する（ops 内では taskId は不要）。
- 各選択肢に任意文字列 `note` を渡せる。500 文字を超える部分は切り捨て、文字列以外・空・空白のみは未指定として扱う。現在値や無効な選択肢でも保持する。
- 実際に選ばれている選択肢の注意文だけを入力欄の下に表示する。保存前の選択・定期更新で再描画した未保存の選択にも追従する。注意文が無いときは表示と読み上げの参照を外す。
- 注意文は項目名には含めず、select の `aria-describedby` で説明として関連付ける。親子関係の説明がある場合は両方を保持する。
- `note` は `textContent` で描画し HTML として解釈しない。注意文の有無と文言は VK Orchestrator が決め、VK Terminals は固定文を持たない。

## タスク編集画面の全件 E2E（追加リストとは別の契約）

以下も `kind: "task-list"` のタスクの `controls` に渡す仕様であり、デスクトップ・モバイルともに適用する。

- `type: "select"`, `field: "reviewE2eFull"`, `label: "全件 E2E"` とし、`section: { "id": "review", "label": "レビュー" }` に置く。値は `auto`（自動・既定）・`skip`（スキップする）。
- 選択肢の `command` は `{ "action": "set-review-e2e-full", "taskId": "10", "to": "skip", "expected": "auto" }` の形。単独の操作と `apply-batch` の `ops` の両方で受理する（ops 内では taskId は不要）。
- この項目を渡さない版の VK Orchestrator の宣言も、そのまま表示・保存できる。
- 既存の `reviewE2e` は項目名と操作名（`set-review-e2e`）を変えない。VK Orchestrator が渡す表示名は `e2e` から `UI テスト（麗美）` に変わる。表示名は VK Orchestrator が決め、VK Terminals は固定文を持たない。

