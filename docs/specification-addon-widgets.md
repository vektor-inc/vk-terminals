# 追加リストの表示と作業ペイン起動

宣言ファイルの形式、ID、文字列制限は [VK Orchestrator の追加ウィジェット仕様](https://github.com/vektor-inc/vk-orchestrator/blob/main/docs/specification-addon-widgets.md) を正とする。ここでは VK Terminals 側の表示と操作を定める。

## 読み込み

`~/.vk-terminals/config.json` の絶対パス `addonWidgetsPath` と配列 `addonWidgetIds` を使い、登録順に `<id>.json` を読む。ID は英小文字、数字、ハイフンの契約に適合するものだけを使う。main プロセスで宣言全体を検査し、`schemaVersion: 1`、`kind: "addon-list"` の有効なファイルだけを renderer へ渡す。ファイルが無い、壊れている、契約に合わない場合はそのリストを表示しない。ファイル変更は定期監視で画面へ反映する。

## 表示

タスク一覧の直後、格納ペインの前に、追加リストごとの折りたたみ可能なカードを置く。新しい宣言を一度も見ていないリストは表示せず、一度表示したリストは情報が古くなっても残す。古さは `updatedAt` と `staleThresholdMs` から毎回判定し、注記を表示する。カードは検査済みの文字列をテキストとして描画し、URL は開く直前にも http/https を検査する。スマートフォン版には表示しない。

## 確認と起動

`openPane` ボタンで、作業フォルダと初期プロンプトを示す確認ダイアログを開く。キャンセルを初期フォーカスとし、Escape と背景クリックでも閉じる。確定時は renderer からリスト ID とカード ID だけを main へ渡す。main はファイルを再読込して検査し、作業フォルダが存在するディレクトリであることを確かめたうえで既存の新規ペイン作成経路を使う。初期プロンプトは所有者だけが読める一時ファイルに書き、`launchAttempts.buildPromptArgument` を通して起動引数に渡す。本文はシェルのコマンド文字列に挿入しない。連打による重複起動を防ぐ。
