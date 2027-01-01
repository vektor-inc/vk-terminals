# Codex の起動試行（attemptId）を記録・照会する API（issue #657）

承認後はこの仕様書を正とする。承認された仕様案は次の issue コメント（5 点の判断はすべて推奨案で確定）。

- https://github.com/vektor-inc/vk-terminals/issues/657#issuecomment-7121033414
- https://github.com/vektor-inc/vk-terminals/issues/657#issuecomment-7121062935

## 登場するものとつながり方

- VK Orchestrator（司令塔）が、HTTP の API で VK Terminals（ペインと Codex プロセスを実際に起動するアプリ）へ「この起動試行（`attemptId`）で、この初期指示を持った Codex を 1 つ起動して」と依頼する。
- VK Terminals は試行ごとの記録（帳簿）を持ち、同じ `attemptId` が何度届いても Codex は 1 つしか起動しない。
- VK Orchestrator は応答を受け取れなかったときも、`attemptId` で状態を照会してから次の行動を決める。

## 今の仕組みで足りなかったところ

- 新規ペイン API（`POST /api/new-pane`）は、知らない項目を黙って無視して `{ ok: true }` を返す。未対応の版へ `attemptId` を送ると、成功したように見える。
- 同じ API は、15 秒でペインの報告が来なければ時間切れ（504）を返すが、その後で画面側が遅れてペインを作るのは止めていない。「結果不明」はこの経路で起きる。
- VK Orchestrator は、ペインを起動してから指示本文と Enter を端末入力（`/api/send`）として別々に送っていた。

## 1. API の形

### 対応機能の確認

既存の `GET /api/codex-task-capabilities` の `capabilities` に `launchAttempts` を足す。

```json
{
  "available": true,
  "contractVersion": 1,
  "agents": ["codex"],
  "maxPromptBytes": 65536,
  "receiptMethods": ["codex-rollout-v1"],
  "ledgerId": "<UUID>"
}
```

- `ledgerId` は帳簿の識別子。帳簿（`~/.vk-terminals/launch-attempts/`）が作り直されると変わる。
- 帳簿を用意できないときは `{ "available": false, "reason": "..." }`。

### 起動要求: `POST /api/launch-attempts`

受け付ける項目は次だけ。知らない項目は `400 UNKNOWN_FIELD` で拒否する。新しい入口なので、旧版は 404 を返す。この 2 つにより、照会を飛ばしても「未対応の版へ送って成功扱い」は起きない。

- `attemptId`（必須）: 1 回の起動試行を一意に表す UUID v4（小文字）
- `agent`（必須）: 当面は `"codex"` だけ
- `cwd`（必須）: 作業フォルダ。実在するフォルダの絶対パス
- `prompt`（必須）: 初期指示。上限は UTF-8 で 64KiB
- `codexPolicy`（必須）: 自動タスク用の権限制限（`docs/codex-task-policy.md`）
- 既存の新規ペイン API と同じ起動オプションのうち Codex で意味のあるもの: `approvalPolicy`・`sandboxMode`・`model`・`stashed`

本文は、改行を LF にそろえ、前後の空白を除いてから扱う（実装時の決定。シェルのコマンド置換は末尾の改行を落とすため、Codex に渡る本文と要約値の対象をここで一致させる）。`promptDigest` はこの正規化後の本文の値。

応答は、「起動コマンドを書き込んだ」か「失敗が確定した」ところまで最大 10 秒待つ。

- 書き込んだ・最終状態: `200`、本文は状態照会と同じ形
- 時間切れ: `202`（受け付け済み・処理中）、本文は状態照会と同じ形
- 処理前の拒否: `4xx` / `5xx`、本文は `{ "attemptId"?, "ledgerId"?, "phase": "rejected", "error": { code, retry, message } }`

同じ `attemptId` の送り直し:

- 本文と起動オプションが同じ: ペインを作らず、今の状態を返す
- 違う: `409 ATTEMPT_CONFLICT`
- 保持期間を過ぎて要約値だけが残っている: `409 ATTEMPT_EXPIRED`

### 状態照会: `GET /api/launch-attempts/<attemptId>`

- 本文・ファイルパス・会話の中身は返さない。
- 照会のたびに受領の記録を 1 回だけ確認し、状態を進める。待ち合わせ（繰り返しの照会）は VK Orchestrator 側で行う。
- 帳簿に無い `attemptId` は `200` で `{ "phase": "unknown", "reason": "attempt-not-found", "error": { "code": "ATTEMPT_NOT_FOUND", "retry": "forbidden" } }`。404 は「未対応の旧版」の意味に使うため、記録なしには使わない。記録なしで `ledgerId` が送信前に見た値と同じなら、要求は受け付けられていないので、同じ `attemptId` で送り直してよい。
- 保持期間を過ぎた `attemptId` は `200` で `phase: unknown`、`reason: attempt-expired`、`error.retry: forbidden`（照会では unknown なので forbidden。送り直しの `409 ATTEMPT_EXPIRED` は処理前の拒否なので not-useful）。

応答の形:

```json
{
  "attemptId": "<UUID>",
  "agent": "codex",
  "ledgerId": "<UUID>",
  "contractVersion": 1,
  "phase": "awaiting-receipt",
  "milestones": { "requestAccepted": "<ISO 8601>", "launchWritten": "<ISO 8601 | null>", "receiptConfirmed": "<ISO 8601 | null>" },
  "binding": { "termId": "<ペイン番号 | null>", "paneGeneration": 1, "sessionId": "<Codex のセッション ID | null>", "promptDigest": "sha256:<16進64桁>" },
  "receipt": { "method": "codex-rollout-v1" },
  "error": { "code": "...", "retry": "...", "message": "..." }
}
```

`error` は失敗したときだけ返す。

## 2. 状態とエラーの持ち方

`phase` は大分類で、VK Orchestrator はこの値で次の行動を決める。値は 4 つで、エージェントの種類に関係なく共通。

- `rejected`: 処理前に拒否した（最終状態）
- `awaiting-receipt`: 受け付けたが、受領をまだ確認できていない
- `received`: 対象の Codex セッションが指示を受領した（最終状態）
- `unknown`: 結果を確定できない（最終状態。自動で再試行してはいけない）

- `milestones`: 各段階を通過した時刻。`requestAccepted`（API 要求を受け付けた）、`launchWritten`（端末へ起動コマンドを書き込んだ）、`receiptConfirmed`（Codex の受領を確認した）
- `binding`: 結び付け先。ペイン（`termId` とペインの世代）、Codex セッションの ID（`sessionId`）、指示本文の要約値（`promptDigest`、SHA-256）
- `receipt.method`: 受領を確かめた方法（`codex-rollout-v1`）。将来 Claude Code を載せるときは、この値と `agent` を足すだけで済み、`phase` と再試行の判定は変えない
- `error`: `code`（機械向けの固定文字列）、`retry`、`message`

`retry` は 3 値。

- `allowed`: 処理前の一時的な拒否で、同じ `attemptId` で送り直してよい
- `not-useful`: 送り直しても通らない（要求を直す必要がある）
- `forbidden`: 起動した可能性があるので、自動で送り直してはいけない

決まり事:

- `allowed` と `not-useful` は `phase` が `rejected` のときだけ出る。
- 帳簿に記録を残すのは受け付けた試行だけ。HTTP エラー（4xx / 5xx）で拒否した後に同じ `attemptId` で送り直すのは常に安全。受け付けた後の失敗は HTTP エラーにせず、`phase` で返す。
- 受け付けた後、Codex を起動する前に止まったもの（下表の「記録済みの rejected」）は帳簿に残るため、同じ `attemptId` では結果が変わらない。Codex は起動していないので、新しい `attemptId` で依頼し直してよい（実装時の決定。`retry` は `not-useful`）。

VK Orchestrator 側への約束:

- 知らない `phase` は `unknown` として扱う
- 知らない `retry` は `forbidden` として扱う

### エラーコードの一覧

処理前の拒否（HTTP エラー。帳簿に残らない）:

| code | HTTP | retry | 意味 |
|---|---|---|---|
| `INVALID_JSON` | 400 | not-useful | 本文が JSON のオブジェクトでない |
| `UNKNOWN_FIELD` | 400 | not-useful | 知らない項目がある |
| `INVALID_ATTEMPT_ID` | 400 | not-useful | `attemptId` が小文字の UUID v4 でない |
| `UNSUPPORTED_AGENT` | 400 | not-useful | `agent` が `codex` でない |
| `INVALID_CWD` | 400 | not-useful | `cwd` が実在するフォルダの絶対パスでない |
| `INVALID_PROMPT` | 400 | not-useful | 本文が空・文字列でない・NUL を含む |
| `PROMPT_TOO_LARGE` | 400 | not-useful | 本文が UTF-8 で 64KiB を超える |
| `CODEX_POLICY_REQUIRED` | 400 | not-useful | `codexPolicy` が無い |
| `INVALID_LAUNCH_OPTIONS` | 400 | not-useful | 起動オプションが不正 |
| `UNSUPPORTED_SHELL` | 400 | not-useful | ペインのシェルが sh / bash / zsh でない（Windows を含む） |
| `ATTEMPT_CONFLICT` | 409 | not-useful | 同じ `attemptId` で本文または起動オプションが違う |
| `ATTEMPT_EXPIRED` | 409 | not-useful | 保持期間を過ぎた `attemptId` |
| `FORBIDDEN_ORIGIN` | 403 | not-useful | 許可されない Origin |
| `PAYLOAD_TOO_LARGE` | 413 | not-useful | 要求の本文が 1MiB を超える |
| `APP_SHUTTING_DOWN` | 503 | allowed | アプリの終了中 |
| `WINDOW_UNAVAILABLE` | 503 | allowed | ウィンドウが無い |
| `CODEX_POLICY_UNAVAILABLE` | 503 | allowed | 自動タスク用ポリシーを用意できない |
| `GITHUB_UNREACHABLE` | 503 | allowed | GitHub へ到達できない（`githubReachability` を添える） |
| `LEDGER_UNAVAILABLE` | 503 | allowed | 帳簿を作れない・保存できない |
| `LEDGER_FULL` | 503 | allowed | 帳簿の件数が上限 |

記録済みの rejected（`phase: rejected`。Codex は起動していない）:

| code | 意味 |
|---|---|
| `PANE_CREATION_FAILED` | ペインを作れなかった |
| `PANE_CREATION_TIMEOUT` | 受け付けから 30 秒以内にペインが作られなかった（遅れて届いた作成は弾く） |
| `LAUNCH_CANCELLED` | 起動コマンドを書く前にペインが閉じた・入れ替わった、または準備中に利用者がキー入力した |
| `SHELL_NOT_READY` | シェルの準備を 15 秒以内に確かめられなかった（起動コマンドは書かない） |
| `LEDGER_WRITE_FAILED` | 起動コマンドを書く意図を保存できなかった（書かずに止めた） |
| `APP_RESTARTED_BEFORE_LAUNCH` | 起動コマンドを書く前にアプリが止まった |

unknown（`phase: unknown`、`retry: forbidden`）:

| code | 意味 |
|---|---|
| `RECEIPT_TIMEOUT` | 起動コマンドを書いてから 180 秒以内に受領を確認できなかった |
| `PANE_CLOSED` | 受領の前にペインが閉じられた |
| `PANE_REPLACED` | 受領の前にペインの AI が再起動された（世代が変わった） |
| `APP_RESTARTED` | 起動中にアプリが再起動し、ペインが残っていない |
| `AGENT_EXITED_EARLY` | 起動直後に Codex が終了し、受領の記録が無い |
| `LAUNCH_WRITE_FAILED` | 起動コマンドの書き込みが例外になった |
| `ROLLOUT_UNREADABLE` | 受領の記録を読めない |
| `ROLLOUT_UNRECOGNIZED` | 受領の記録の形式を判別できない |
| `RECORD_UNREADABLE` | 帳簿の記録を読めない、または必須項目・型・状態どうしの整合を満たさない（例: `launchWritten` があるのに `launchIntentAt` が無い） |
| `ATTEMPT_NOT_FOUND` | 帳簿に無い（照会のみ。`reason: attempt-not-found`） |
| `ATTEMPT_EXPIRED` | 保持期間を過ぎた（照会のみ。`reason: attempt-expired`。POST の 409 とは retry が違う） |

## 3. 初期指示を起動時に一体で渡す方法

- 指示本文を、権限 0600 のファイルへ書く。置き場所は `~/.vk-terminals/launch-attempts/<attemptId>/prompt.txt`（フォルダは 0700）。
- 起動コマンドの末尾に `-- "$(cat '<そのパス>')"` を付け、Codex の起動引数として渡す。シェルに打ち込むのは短いパスだけ。長文・日本語・改行・引用符・`$`・バッククォート・`!`・タブは欠けず、展開もされない。シェルの履歴にも本文は残らない。`--` の後ろに置くので、"-" で始まる本文もオプションとして解釈されない（実装時の決定）。
- 採らなかった案: 本文を引用符で直接埋め込む案（上の問題がすべて残る）、標準入力で渡す案（対話画面の Codex は起動引数でしか初期指示を受けない）。
- 対応するシェルは sh / bash / zsh だけ。それ以外は処理前に拒否する（`UNSUPPORTED_SHELL`）。
- 本文の上限は UTF-8 で 64KiB。超えたら処理前に拒否する（`PROMPT_TOO_LARGE`）。
- 制約: 起動引数は、同じマシンの `ps` から見える。
- 起動直後に Codex が終了したとき同じコマンドで 1 回だけ起動し直す処理（vektor-inc/vk-terminals#621）は、起動試行では行わない（指示の二重渡しになるため）。
- 受領か最終状態になったら `prompt.txt` を消し、要約値だけを残す。

## 4. 「Codex が指示を受領した」の判定

- 自動タスク用ポリシー付きの Codex は、起動のたびに専用の CODEX_HOME を新しく作って動く（vektor-inc/vk-terminals#428）。配下の会話記録ファイル（rollout）は、その起動の Codex 1 つだけのもの。
- その `sessions` 配下の rollout に、要約値が一致する利用者の発言が現れたら `received` にし、`session_meta` の ID を `sessionId` として結び付ける。端末画面の文字列や入力欄の見た目には依存しない。
- 記録の先頭には AGENTS.md などが入るため、「最初の発言」ではなく「一致する発言があるか」で判定する。メンバー用の子 Codex の記録（専用フォルダ内の `member/`）は対象にしない。
- rollout の形式（既知の新旧両方に対応）:
  - 新しい形式: `response_item`（`role: user` の `message` の `input_text`）と、`event_msg` の `item_completed`（`item.type: UserMessage` の `content[].text`）
  - 古い形式: `event_msg` の `user_message`（`message`）
  - 先頭行が `session_meta`（`payload.id` あり）でない、途中の行が JSON でない場合は知らない形式として `unknown`（`ROLLOUT_UNRECOGNIZED`）。書きかけの最後の行は無視する。
- 採らなかった案: Codex の hooks（フックを信頼するかの扱いと、Codex の版への依存が増える）。

### 実物の Codex での確認（実装前に実施）

codex-cli 0.171.0 で、専用 CODEX_HOME（`trust_level = "untrusted"` を記録）を使い、tmux 上で `codex "$(cat '<本文ファイル>')"` として起動して確かめた。

- 信頼確認の画面（Open restricted）を通った後、初期指示は追加の入力なしで自動送信された。
- 日本語・改行・二重引用符・単引用符・`$HOME`・バッククォート・`!!`・タブ・バックスラッシュを含む本文が、rollout の `response_item`（`input_text`）と `event_msg` の `item_completed`（`UserMessage`）の両方に、SHA-256 が一致する形で残った。先頭には AGENTS.md などの別の `input_text` があった。
- `codex --no-daemon -- --version` は版の表示ではなく対話画面の起動になり、`--` の後ろが本文として扱われた。

## 5. 帳簿の保存と再起動・競合の扱い

- 保存先は `~/.vk-terminals/launch-attempts/<attemptId>/record.json`。権限（フォルダ 0700・ファイル 0600）を検証しながら、一時ファイルに書いてから置き換える（`utils/privateFile.js`）。帳簿の識別子は同じフォルダの `ledger.json`。
- 保存の順序:
  1. メモリ上の帳簿で、同じ `attemptId` が無いことを確認して登録する
  2. 受け付けの記録と本文を保存する。失敗したら登録を取り消し、`LEDGER_UNAVAILABLE`（`allowed`）で拒否する
  3. ペインを作る
  4. 「起動コマンドを書く」という意図を記録してから書き込み、書いた後に `launchWritten` を記録する
- 起動コマンドを書く前の待ち（zsh・bash・fish）:
  - 端末が読み取る前の入力は約 1,024 バイト（macOS）までしか溜められないため、準備コマンドをシェルが読んだという合図を受け取ってから起動コマンドを書く。合図が届けばすぐ書く
  - zsh の準備完了の合図は、行の編集が始まり、長い行を受け取れる状態になってから出す（プロンプトの展開中は、まだ受け取れない）。`zle -F` で出すため、利用者の zle の widget には触れない。行の編集が使えない場合（`unsetopt zle`・`ignorebraces`）は `precmd` で出す。移動後の掛け直しも同じ。zsh の準備コマンドの行は 1,024 バイト以内にする
  - bash と fish の準備完了の合図は、プロンプトの表示前（`PROMPT_COMMAND`・`fish_prompt`）に出る
  - 準備コマンドは `$SHELL` の名前で選ぶ。起動時の設定が別のシェルへ `exec` する環境に備え、合図を待つ間は 2 秒おきに PTY の PID で動いているプログラム名を確かめる。`$SHELL` と違うシェル（`sh`・`bash`・`zsh`・`fish`・`dash`・`ksh`・`mksh`・`ash`・`tcsh`・`csh`・PowerShell など）が 2 回続けて見え、そのシェルが端末の前景にあれば、行を消す Ctrl+U を書き、合図を待たずに起動コマンドを書く。別のプログラムが前景にある間は書かずに確認を続け、15 秒を超えたら `SHELL_NOT_READY` にする。後始末は書かず、AI の生死の表示は「不明」になる。準備コマンドより後に入力があった場合は、何も書かない
  - 再起動と起動し直しでは、準備コマンドを書く前に実際のプログラム名を 1 回確かめる（合図に対応するシェルはプロセス一覧 1 回、対応しないシェルは PID 1 つの照会）。`$SHELL` と違うシェルなら、合図に対応していないシェルと同じく、準備コマンドを書かずに起動コマンドを書く。前の準備コマンドが未読でも止めない。書くのは、そのシェルが端末の前景に来てからで、期限（最長 15 秒）までに来なければ、シェルの準備ができない失敗にする。調べられない・シェル以外の場合は `$SHELL` で準備する
  - 既知の制限（長い行が切れる・合図が入力の途中で出る）:
    - `unsetopt zle` の zsh は端末が行単位の入力のままのため、プロンプトの展開の速さにかかわらず、約 1,024 バイトを超える起動コマンドは途中で切れる。`ignorebraces` の zsh は、合図を `precmd` で出すため、プロンプトの展開が遅いと切れることがある
    - 準備の hook より後ろに並ぶ `precmd`（準備の後に登録されたものなど）が `vared` などで入力を読む zsh では、その入力の開始で準備完了の合図が出て、起動コマンドがその入力として読まれる。前に並ぶ `precmd` が入力を待つ場合は合図が出ず、時間切れになる
    - 起動の遅い bash では、準備コマンド（約 3,200 バイト）自体が端末の上限で切れて合図が来ず、起動コマンドを書かずに `SHELL_NOT_READY` になる（この待ちを入れる前の版でも起動に失敗する条件）
    - 起動時の設定が別のシェルへ切り替える環境では、合図を待たずに起動コマンドを書くため、切り替え先の起動が遅いと途中で切れることがある（この待ちを入れる前の版と同じ）
    - 起動設定の中に入力待ち（`read` や選択画面など）があると、準備コマンドがその入力として読まれる。切り替え先のシェルでも、組み込みの入力待ちや、シェルと同じプロセスグループで動くプログラム（bash の起動設定から動かす外部コマンドなど）は前景の確認で見分けられず、起動コマンドがその入力として読まれる
    - 起動設定が `exec tmux` などでシェル以外に置き換わる構成では、内側のシェルの準備を確かめられず `SHELL_NOT_READY` になる
    - bash は、プロンプトの展開が遅いと、長い起動コマンドが途中で切れることがある。再起動で長い `cwd` を指定すると、移動の行が約 1,024 バイトを超えて切れ、移動を確かめられない失敗になることがある。移動の行には結果の合図などで約 300 バイトが加わるため、`cwd` がおよそ 700 バイトを超えると当たる
  - 準備の設定に失敗したという合図でも、シェルは入力を読めているので起動コマンドを書く
  - 合図が 15 秒以内に来なければ、何も書かずに `rejected`（`SHELL_NOT_READY`）にする。意図の記録より前に止めるため、Codex は起動していない。後から合図が届いても書かない。上限の根拠は `utils/agentLifecycle.js` の `DEFAULT_SHELL_READY_TIMEOUT_MS`
  - 合図に対応していないシェルは、合図を待たずに起動コマンドを書く。対応するシェルでは、PID が無効・プロセス一覧を取得できない場合も合図を待つ（AI の生死の表示は「不明」になる）
  - 起動試行ではないペインと AI の再起動も同じ待ちを使う
- 起動の準備中の扱い（`utils/paneLaunchRun.js`）。初回起動・起動し直し・再起動で同じ:
  - 合図に対応するシェル（`supportsPromptHook`。プロセス一覧に依らず判定する）では、起動コマンドを書き終えるか、書かないと決まるまで、そのペインへの `POST /api/send` は 409 で断る。対応しないシェルは断らない
  - 本文を書いて Enter を待つ送信があるときは、新しい送信を断ったうえで、終わってから起動を予約する
  - 利用者のキー入力はそのまま通す。合図に対応するシェルでは、入力があった起動は起動コマンドを書かない（起動試行は `rejected`）。起動時の設定が別のシェルへ切り替えた場合も同じ。停止の確認中の入力も数える。起動直後の終了の起動し直しは、終了を検知した後の入力があれば、合図に対応しないシェルでも起動し直さず、同じ案内を出す。取りやめたことは PTY へ書かず、ペインの表示の 1 行と、画面の隅の案内（`terminal:launch-cancelled`）で知らせる。ペインの表示の 1 行は、シェルの再表示・常駐エージェントのペインの置き換え・保持役（tmux）の再描画で見えなくなることがある。画面の隅の案内は画面の復元中でも送り、「閉じる」を押すまで残す（続けて起きた場合は最新の内容で置き換える）。通常のペインでは、起動する予定だったエンジンのコマンド（`claude` か `codex`）を入力する手順と、自動起動で渡す予定だった指示や指定が反映されないことを案内する。常駐エージェントでは、自動で起動し直すことを案内する。端末が自動で返す応答・通知は入力と数えない
  - 書いた準備コマンドと移動の行は、合図が届くまで未読として扱う。シェルが切り替わったと分かった場合は、切り替え前の準備コマンドの記録だけを捨てる。未読の間は次の行を書かず、15 秒以内に合図が無ければ時間切れにする。未読の行のあとに Ctrl+C が通り、その後の入力が無い場合は、短い合図の行を送り、答えがあればやり直す。分割して届いた合図は、起動世代が替わっても突き合わせる。期限切れ・起動の交代・利用者の入力のあとは、確認の行を含めて何も書かない。bash の後始末も、合図が届いた場合だけ書く
  - 再起動は、準備コマンドを書く直前に Ctrl+E と Ctrl+U を書き、シェルの入力行に残った文字を消す（利用者の入力には数えない。準備コマンドを書かない場合は、これも書かない）
    - 既知の制限: 次のどれかの途中で再起動が呼ばれると、行を消し切れず準備の合図が届かないため、起動コマンドを書かずに失敗することがある
      - vi の操作方法を設定したシェルで、カーソルを行の途中に戻している
      - 行末の `\` や閉じていない引用符で、続きの行を待っている
      - 履歴の検索や、補完候補の選択をしている
      - bash で Ctrl+X を押した直後（続く Ctrl+E と合わさって、外部エディタが開くことがある）
    - この失敗では AI は止まったままになる。外部エディタが開いた場合は、中身をすべて消して保存してから閉じる。保存せずに閉じると、書きかけの行が実行される。入力を取り消して通常のプロンプトに戻し、そこで Ctrl+C を押してから、何も入力せずに再起動し直す。同じ失敗が続く場合は、ペインを開き直す
    - 直さない理由: 入力の途中の状態をアプリから確かめる手段が無く、Ctrl+C を送る方法は、補完候補の選択中に効かず、キー入力を待っている起動設定を中断しうるため
  - `initialCommand` の監視は、準備の開始で止め、起動コマンドを書いた後に、実際に起動したエンジンで作り直す。再起動では、時間切れでは送らず、起動完了の表示を検知したときだけ送る。合図に対応するシェルでは、AI のプロセスを 10 秒以内に確認できた場合だけ作り直し（確認できなければ中止する）、送る直前にも AI が前景で動いていて、終了の合図を受け取っていないことを確かめる。起動せずに終わったら中止し、後の再起動でも送らない。最初の起動の `initialCommand` と、信頼確認への自動 Enter（最初の起動・再起動）も、起動した AI の終了の合図を受け取った後は書かない
  - 信頼確認への自動応答は、起動コマンドを書いた後にだけ行う（再起動では時間の窓もそこから数える）
- 保持役のペインが画面の復元中の場合、再起動は AI を止める前に復元の完了を待つ。待つのは最長 15 秒で、AI を止める前に必要な残り 10 秒を割り込まない範囲とする。終わらなければ何も止めずに「時間が足りない」失敗を返す（常駐エージェントは、控えた配下への指示も含めて何も送らず、失敗に数えず次の周期でやり直す）。起動直後の終了の起動し直しは、画面の復元と本文の送信の両方が終わるのを最長 15 秒待ち、過ぎたら起動し直さない。待った後や起動の途中で復元が始まっても、起動の処理は [specification-pane-holder.md](specification-pane-holder.md) のとおり進める
- 起動の準備は 1 回ごとに 15 秒の絶対期限を持ち、プロセスの照会と合図の待ちを残り時間で打ち切る。期限の後に届いた結果では書かない
- `POST /api/restart-agent` は、要求の開始から 25 秒の期限を各段階で共有する。AI を止める前の残りが 10 秒未満なら何も止めずに返し、期限を過ぎたら起動コマンドを書かない。本文の受信、`cwd` の確認、会話の探索と複製、Codex の承認方針の確認で使う Git の実行も、この期限で打ち切る（同期のファイル操作は打ち切れない）
- 再起動で `cwd` を指定した場合、移動の行は、実際に動いているシェルに合わせて作る。そのシェルで表せない `cwd` は、AI を止める前に 400 で断る。AI を止めた後に名前を調べられない場合は、`$SHELL` 向けの準備の合図が届き、止める前に調べた名前が `$SHELL` と同じなら、その名前を使う。実際のシェルを確かめられず移動の行を作れない場合は、移動の行も起動コマンドも書かず、移動の失敗として返す。ただし `cwd` が英数字と `/` `.` `_` `-` だけの絶対パスなら、そのまま送る
- 合図に対応するシェルには、移動だけの行を送り、成功の合図と、その後のプロンプト表示を確かめてから起動コマンドの行を送る。移動の結果と、移動後のプロンプト表示は、それぞれシェルの準備の上限（15 秒）まで待つ。移動に失敗した合図を受け取ったらすぐ返す（どちらも要求の残り時間を超えない。プロンプトの時間切れは、シェルの準備ができない失敗にする）。移動に失敗した・結果を確かめられない場合は起動コマンドを書かず失敗として返す
- 起動コマンドを書こうとした後は、起動した可能性があるため、起動用の資材（専用の設定フォルダ・複製した会話など）を残す
- 同じ `attemptId` が同時に届いた場合: 確認と登録の間に `await` を挟まない（Node の同期処理で途切れない）。記録フォルダの排他作成も併用する。2 本目は必ず 1 本目の記録を見て、第二のペインを作らない。ペインの作成時にも `attemptId` を照合し（`claimPane`）、時間切れの後に画面側が遅れて作ろうとした場合・同じ `attemptId` の 2 枚目を弾く。
- アプリ再起動後:
  - 起動コマンドを書く前で止まっていたもの: Codex は一度も起動していないので `rejected`（`APP_RESTARTED_BEFORE_LAUNCH`）。新しい `attemptId` でやり直してよい
  - 書いた後のもの: 受領を確認できれば `received`。ペインが生きていれば（tmux 保持の構成で同じ番号・同じ世代のペインが戻っていれば）確認を続け、それ以外は `unknown`（`APP_RESTARTED`）
- 受領の前にペインが入れ替わった・閉じられた場合は `unknown`。受領の後なら `received` のまま。判定は照会のたびに、受領の確認を先に行ってから行う。
- 保持期間:
  - 記録は最終状態になってから 7 日間残す
  - その後は `attemptId` と要約値だけを、受け付けから 30 日まで残す。期限切れの `attemptId` がまた届いたら拒否する（`ATTEMPT_EXPIRED`）
  - 期限の整理は、受け付け・送り直しの照合・状態照会のたびに、検索の前に行う（同じ `attemptId` の送り直しと照会しか来なくても期限が進む）
  - 要約値だけでない記録の件数の上限は 1000 件（`LEDGER_FULL`）。要約値だけの記録は 10000 件を超えたら古い順に消す
- 帳簿のフォルダが本人だけの 0700 でない・親フォルダを他人が書き込める・識別子を読めないときは帳簿を作らず、`LEDGER_UNAVAILABLE` で拒否する。
- `ledger.json` が無いときだけ識別子を作る。あるのに読めない・`ledgerId` が欠落・null・UUID でない場合は作り直さない（`ledgerId` が変わると、照会側が帳簿の作り直しと取り違えるため）。
- 初期化の後も、受け付けと保存（起動コマンドを書く直前の意図の記録を含む）のたびに、帳簿のフォルダが初期化時と同じ実体（dev/ino）で、本人だけの 0700 のままで、親フォルダを他人が書き込めないことを確かめる。違えば受け付けは `LEDGER_UNAVAILABLE`、起動直前なら書かずに `LEDGER_WRITE_FAILED` で止める。
- 復帰時は、通常の記録と要約値だけの記録の両方で、必須項目・型・状態どうしの整合（例: 書いた記録には書く意図とペインの結び付けがある、`rejected` は書く意図が無く retry が allowed / not-useful、`unknown` は retry が forbidden、`received` はセッション ID と受領時刻がある）を検証する。満たさない記録は「未起動」とはみなさず `unknown`（`RECORD_UNREADABLE`・`forbidden`）にし、同じ `attemptId` では第二のペインを作らない。

## 6. 変えないもの

- 既存の新規ペイン API、エージェントの再起動 API、Claude Code の受領確認 API（`/api/transcript-evidence`。vektor-inc/vk-terminals#417）、通常の手動ペイン起動の動作は変えない。
- 画面に新しく出る文言は無い。API の `message` や `code` は VK Orchestrator が読むもので、VK Terminals の画面には出ない。見え方の変化は 1 つだけで、ペイン内の Codex で指示が入力欄に残る形から、最初の発言として表示される形に変わる。

## 7. テスト

- 単体テスト（`tests/launchAttempts.test.js`）: 状態の移り変わり、送り直しと 409、同時に届いた 2 要求で作成が 1 回、保存に失敗したときの扱い、再起動からの復帰、要約値の取り方、rollout の新旧の形式と知らない形式、遅延起動（`utils/delayedLaunch.js`）に足した口
- E2E（`tests/e2e/launch-attempts.smoke.spec.js`）: 偽 Codex（`tests/e2e/helpers/fake-engine.js`）が受け取った初期指示を rollout へ書く。長文・日本語・改行・引用符・シェル記号の要約値の一致、応答前に通信を切ってからの送り直し・同時送信でペインと偽 Codex の起動が 1 回、ペインの入れ替え・閉じる、起動直後の終了、帳簿を保存できないとき・書く前に止まった記録。node-pty と tmux 保持の両方の構成で動かす
- 起動直後の終了の検知は、AI 本体の生死の追跡（`utils/agentLifecycle.js`）に頼る。負荷が高くその追跡が取得の時間切れ（750ms）で打ち切られた場合は検知できず、受領確認の時間切れ（`RECEIPT_TIMEOUT`）で `unknown` になる（どちらも `forbidden` で、自動で送り直さない点は同じ）
