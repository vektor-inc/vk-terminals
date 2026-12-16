# 自動処理用 Codex のタスク用ポリシー（issue #428）

`POST /api/new-pane` と `POST /api/restart-agent` の `codexPolicy` について、仕様と安全性の判断を残す。
API の書き方は [README.md](../README.md) の各 API の節を参照する。

## 目的

vk-orchestrator などが自動処理用の Codex を起動するとき、次の 2 つを両立する。

- 利用者個人の Codex 設定（`~/.codex/config.toml` など）を意図せず継承しない
- 標準工程（作業フォルダ内の編集・ローカルコミット・許可された GitHub 更新・会話整理の引き継ぎ）を承認待ちなしで完了できる

## 受け付ける指定

```json
{ "engine": "codex", "approvalPolicy": "never", "codexPolicy": { "preset": "orchestrated-task", "allowedOwners": ["vektor-inc"] }, "cwd": "/path/to/repo" }
```

- `cwd`（作業フォルダ）は必須。承認なしの Git / GitHub 操作を拘束するリポジトリを、ここから決める（新規作成・再起動の両方）。省略すると `400 {"error":"codexPolicy requires cwd"}`。

- 設定キーは `preset` と任意の `allowedOwners` だけ。preset は固定の名前（現在は `orchestrated-task` のみ）。`allowedOwners` は Orchestrator の `org.allowed_owners` を渡すための 1〜100 件の owner 名で、大文字小文字を区別せず重複排除してランチャーへ固定する。省略時は拘束リポジトリの owner だけを使い、従来の呼び出しと互換にする。
- 未知のキー、未知の preset、オブジェクト以外（文字列・配列・`null`）は `400`。ペインは作成されず、再起動では実行中の AI も止めない。
- `engine` が `codex` 以外のときは `400`（`Codex options require engine "codex"`）。Claude Code と、利用者が手動で開く通常の Codex には適用されない。
- 任意のコマンドライン引数・追加フォルダ・ネットワーク許可を渡す口は作らない。`allowedOwners` は英数字・`.`・`_`・`-` だけを検証して、子が変更できないランチャーの束縛にだけ入れる。

## 仕組み

方式は「個人設定を上書きする」ではなく「個人設定を読ませない」にした。

1. VK Terminals が起動のたびに、固定内容の専用 `CODEX_HOME`（`~/.vk-terminals/codex-task-policy/<preset>/<ランダム名>/`）を**新規に**作る（実装: `utils/codexTaskPolicy.js`）。前回の専用フォルダは使い回さない。
2. その Codex の起動だけ、`CODEX_HOME='<専用フォルダ>' codex --no-daemon …` のように環境変数を前置する。ペインのシェルへ書き込む文字列は、固定の実行ファイル名と検証済みの許可値だけで組み立てる。
3. 専用フォルダの中身は次の 11 個だけ（`codex` が見つかった場合。見つからなければ末尾の `member` / `member-runs` を除く 9 つ）。作った直後に一覧を検証し、これ以外があれば Codex を起動しない。
   - `config.toml`: `sandbox_mode = "workspace-write"`、`network_access = false`、`web_search = "disabled"`、`[features] apps = false`（GitHub 連携など、固定入口を通らないアプリ経由のツールを無効化）、追加の書き込み先は会話整理の引き継ぎ先 `~/.claude/handoff`、メンバー起動の入出力フォルダ（下記「メンバー起動」。`codex` が見つかった場合だけ）、クローン本体を cwd にする起動だけ `<実ルート>/.codex/worktrees`。`.codex` 自体は追加しない。拘束するリポジトリと作業フォルダ（実パス）は `[projects."<パス>"] trust_level = "untrusted"` で記録する（下記「リポジトリ側の `.codex` で広げられない」）。Codex が起動するコマンドへ `LD_*`・`DYLD_*`・`NODE_*`・`BASH_ENV`・`ENV`・`GIT_*`・`GH_*`・`GITHUB_*` の環境変数を渡さない設定（`shell_environment_policy.exclude`）も入る
   - `rules/vk-terminals-task.rules`: 承認なしで実行してよいもの。信頼済みランチャー 1 つ（`<専用フォルダ>/vk-task-ops`）の実行だけ
   - `vk-task-ops`: 信頼済みランチャー（0500 の `sh` スクリプト）。下記
   - `vk-task-ops.js`: 承認なしの Git / GitHub 操作の入口（`utils/codexTaskOps.js` の複製。0400）
   - `psPath.js`: `ps` の場所を探す関数（`utils/psPath.js` の複製。0400）
   - `gitconfig`: Git の global 設定の代わりに使う、author 情報（`user.name` / `user.email`）だけの設定。利用者の global 設定から読み取った値のみで、外部コマンドを起動する設定は持たない
   - `gh/`: gh 専用の設定フォルダ（0700）。固定内容の `config.yml`（通信設定・ブラウザ・エディタ・alias を持たない）と、個人の `hosts.yml` から github.com のユーザー名とトークンだけを再生成した `hosts.yml`（0600。個人側に無い・読み取れる認証項目が無ければ作らない）だけが入る。個人の `~/.config/gh` は読み込まず、通信設定や他のホストは引き継がない
   - `AGENTS.md`: 入口の使い方の案内（Codex がこの入口を知るための固定文）
   - `auth.json`: 個人の `auth.json`（最終的な実体）へのシンボリックリンク（ログイン状態を引き継ぐためだけ。個人の設定ファイルは共有しない）。個人側に無ければ作らない
   - `member/`: メンバー起動の子の Codex 用の `CODEX_HOME`（0700）。親と同じ作り方で、上の 9 つ（`member/` 自身を除く）が入る。親との違いは「`member` 操作を持たない」「承認を求めない（`approval_policy = "never"`）」の 2 点だけ。下記「メンバー起動」
   - `member-runs/`: メンバー起動の実行の記録（終了コード・ログ）の置き場（0700。作った時点では空）。子の書き込み範囲に入れない
4. `--ask-for-approval` と `--sandbox` は従来どおりコマンドライン引数で渡す。`sandboxMode` を省略してもポリシー付きなら `workspace-write` を明示する。

### 判断: `-c`（設定上書き）や `-p`（プロファイル）を使わない理由

- `-c` は指定したキーしか上書きできない。個人設定にある `writable_roots`・`network_access`・`profile`・`default_permissions` などを 1 つずつ打ち消す必要があり、Codex の更新で設定キーが増えると抜けが出る。
- `-p` は「個人設定の上に重ねる」仕組みで、個人設定を無効にできない。
- 固定の許可コマンド（rules）は `CODEX_HOME/rules/` からしか読み込めず、`-c` では渡せない。起動ごとに新規の専用 `CODEX_HOME` なら設定・rules・hooks・`AGENTS.md`・信頼済みプロジェクトの記録がすべて固定内容になる。

### リポジトリ側の `.codex` で広げられない

専用 `CODEX_HOME` を使っても、作業フォルダのリポジトリに `.codex/config.toml`（や `rules`・`hooks`）が置かれていると、Codex は**信頼済みのプロジェクトに限り**これを実効設定へ重ねる（`network_access = true` や `writable_roots`、`sandbox_mode` を広げられる）。この環境（Codex 0.162.1）で次を確認した。

- 信頼の記録が無いプロジェクトは、起動時に「Trust this folder?」（選択肢は「Trust and continue」と「Quit」）が出る。Enter 1 回で「信頼済み」が `config.toml` に保存され、プロジェクト側の設定が効く。
- `trust_level = "untrusted"` を記録したプロジェクトは、プロジェクト側の config・hooks・execpolicies が無効のまま。画面は「Open restricted」（既定）で、Enter を押しても信頼の記録は変わらない。
- 「信頼しない」の記録は Git ルートに置けばサブフォルダ・worktree にも効く。作業フォルダ自体も記録している。
- `.codex/worktrees/<名前>` の worktree を cwd にした実機テストでは、親クローンの `.codex/config.toml` はプロジェクト設定として読み込まれない。専用設定側で親クローンと worktree を `untrusted` に記録したうえで、対照として両方を `trusted` に変えても、親クローンの `danger-full-access`・ネットワーク許可・`writable_roots` は worktree の実効設定へ反映されなかった。

そのため `config.toml` には、拘束するリポジトリの Git ルートと作業フォルダ（どちらも実パス。同じなら 1 件）を `untrusted` で必ず書く。新規作成と再起動は同じ関数を通るので、どちらも同じ記録になる。「Open restricted」の画面は信頼を与えないため、自動 Enter（`utils/trustPromptGate.js`）の対象にしている。「Trust and continue」の画面は従来どおり対象外。安全に記録できない（パスが不正など）ときは Codex を起動しない。プロジェクト側の `AGENTS.md` や skills は読まれるが、権限（sandbox・承認・rules）は広がらない。

### 承認なしで実行できる固定の入口

rules の `prefix_rule` は先頭の単語列しか指定できず、後ろに続く引数や実行時の環境を制限できない。`git diff` を許可すると `--output=<任意のファイル>` で任意の場所へ書き込め、`gh pr create` を許可すると暗黙の push が起きる。`node` を許可すると `NODE_OPTIONS` などの環境変数で検証の前に別のコードを実行できる。そのため `git` / `gh` / `node` 自体は rules で許可せず、**信頼済みランチャー 1 つだけ**を許可する。

- 呼び方: `<専用フォルダ>/vk-task-ops <git|gh|prepare|member> <操作> …`（AGENTS.md に書いてある）。GitHub の明示先は `gh <owner/repo> <種類> <操作> …` の固定位置で渡す。引用符・`cd`・パイプ・リダイレクト・`2>&1` を付けず、単独のコマンドとして呼ぶ。作業フォルダはコマンド実行ツールの workdir で指定する
- ランチャーの絶対パスは、rules の先頭一致を確実に働かせるため、英数字と `/`・`.`・`_`・`-` だけを許可する。シェルで特別な意味を持ちうる文字を増やす必要が無いため、`+`・`@`・`:`・`,`・`=` なども許可しない。生成前の事前確認と実生成で検証し、満たさなければ `503` の拒否経路へ合流して Codex を起動しない
- ランチャーは Node を起動する前、かつ `env -i` で環境を空にする前に `CODEX_SANDBOX` を確認する。空でなければ終了コード `78`（入口本体の成功 `0`・操作拒否 `2` と区別でき、呼び出し条件の不備を表す EX_CONFIG 相当）で止まり、実際の入口パスを含む呼び直し案内を標準エラーへ出す。未設定なら、起動時に確定した値（拘束するリポジトリ・git / gh / Node の絶対パス・固定した HOME）だけを `env -i` で渡して、絶対パスの Node で入口を実行する。ランチャーは起動ごとに専用フォルダへ書かれ、Codex からは書き換えられない（0500・所有者のみ）。`CODEX_SANDBOX_NETWORK_DISABLED=1` は sandbox の外にも付くため、内外の判定には使わない
- 許可する操作: `git status` / `git diff` / `git log` / `git show` / `git add` / `git commit` / `git push <ブランチ名>`、`prepare worktree <base> <issue番号> <ブランチ> <worktree名>`、`prepare adopt-worktree <base> <issue番号> <ブランチ> <worktree名>`、`prepare reattach-branch <issue番号> <ブランチ> <worktree名>`、`member start …` / `member status <実行ID>`、`gh issue view` / `gh issue comment` / `gh issue edit <番号> --add-assignee … --add-label …`（issue #472。担当者・既存ラベルの追加だけ。起動時のリポジトリに加え、`gh <owner/repo> issue edit <番号> --add-assignee <名前> --add-label <ラベル>` で許可 owner の別リポジトリへ担当者・既存ラベルを追加可能（どちらも複数可・片方だけでも可。ラベルは issue #575、担当者は issue #636）。owner は既存の許可一覧と大文字小文字を区別しない完全一致で照合。担当者は GitHub アカウント名の形式だけで `@me` は不可。明示先は担当者追加・ラベル追加のみで、本文更新・ラベル削除・担当者削除は拒否。ラベルの存在確認・更新・読み戻しはすべて明示先に対して行う。ラベルは更新前に完全一致で存在確認し、更新後に issue を読み戻して全値が付いたときだけ成功。`gh issue edit` は権限不足でも終了コード 0 で何もしないことがあるため、判定は読み戻しで行う。担当者は大文字小文字を区別せず、ラベルは完全一致で照合） / `gh issue edit <番号> --body-file <名前>`（issue #522。issue 本文の更新。ファイル名は入出力フォルダ直下の名前だけで、`/`・`..`・絶対パス・シンボリックリンク・不正な UTF-8・制御文字・空・サイズ超過・入出力フォルダ無しは GitHub を変更する前に拒否。読み込みと検査は `gh pr edit --body-file` と同じ処理。更新後に `gh issue view --json body` で読み戻し、本文が一致したときだけ成功し、照合は CRLF→LF と末尾空白の正規化を許す。`--body` や `--add-*`・`--remove-label` との併用、`gh <owner/repo> issue edit` は拒否） / `gh issue edit <番号> --remove-label <ラベル>`（issue #522。複数可。ラベル名は `--add-label` と同じ検査。外した後に読み戻し、指定ラベルがすべて外れたときだけ成功。本文更新・追加系との併用は拒否。1 回の `gh issue edit` に併用させないのは、読み戻しの照合を操作ごとに独立させ、失敗の原因を一意にするため） / `gh issue close <番号> [--reason completed|"not planned"]`（issue #522。`--reason` は `completed` と `not planned` だけで、引用符なしでは空白を渡せないため `not_planned` も同義で受ける。`duplicate`・`--comment`・`--duplicate-of`・`--repo` などは拒否し、`gh <owner/repo> issue close` も拒否。close 後に state を読み戻して `CLOSED` を確認し、`--reason` 指定時は理由の一致も確認）/ `gh [<親owner/repo>] issue link-sub <親番号> [<子owner/repo>] <子番号>`（issue #654。作成済み issue を親 issue のサブ issue にする。下記「サブ issue のリンク」）/ `gh issue save-image <URL> --out <名前>`（issue #521。添付画像の保存。下記）/ `git merge-base <リビジョン> <リビジョン>`（issue #521）/ `gh pr diff <番号> [--name-only | --patch]`（issue #521）/ `gh [<owner/repo>] run failed-log <実行番号> <ジョブ番号>`（issue #718。読み取り専用。詳細は下記「失敗ジョブのログ」）/ `gh pr view` / `gh pr create` / `gh pr edit <番号> [--title … | --title-file …] [--body … | --body-file …]`（issue #477。題・本文の更新だけ。固定したリポジトリに限り、`gh <owner/repo> pr edit` は拒否。更新後に `gh pr view --json title,body` で読み戻し、指定した値と一致したときだけ成功。本文は GitHub 側の CRLF→LF と末尾空白の正規化を許して照合し、題は完全一致）/ `gh pr merge <番号>`（issue #490。固定したリポジトリだけを対象に、レビュー完了マーカーと head の完全一致、CI 通過（チェック 0 件は `gh pr checks` と statusCheckRollup の両方で確認）、マージ可能状態を読み戻し、head を固定した squash マージ後に `MERGED` を再確認。レビュー完了マーカーの判定は手順上の確認であり、利用者の指示の有無を区別する信頼境界ではない。実際の歯止めはリポジトリ側のブランチ保護（必須レビュー・必須チェック）である。コメントは `gh pr view --json comments` で取得し、100件を超える分の取得は gh のページ送りに依存する。取りこぼした場合は古いマーカーが選ばれ、head 不一致で拒否される安全側になる）/ `gh pr comment` / `gh pr checks`、レビュー合格ラベル `agent-review-passed` 専用の `gh label exists` / `gh label create` / `gh pr add-label <PR番号>` / `gh pr has-label <PR番号>`
- 引数の検証（`utils/codexTaskOps.js` の `parseTaskCommand`）:
  - オプションは操作ごとの許可リストだけ。未知のオプション（`--output`・`--ext-diff`・`--repo`・`--web`・`--amend` など）は拒否
  - パスはリポジトリ内の相対パスだけ（絶対パス・`..`・`.git`・pathspec の特殊記法は拒否）。リビジョンは英数字と `._/@^~{}-` のみ
  - PR の題・本文のファイル指定（issue #477）: 空白・改行を含む値は、引用符なしの単独コマンドでは引数として渡せない（引用符を付けるとサンドボックス内の実行とみなされ終了コード 78 で止まる）。そのため `gh pr create` と `gh pr edit`（と、issue #519 で追加した `gh issue comment` / `gh pr comment` / `gh issue create`）は `--title-file <名前>` / `--body-file <名前>` を受ける。名前は `member start` と同じ形（入出力フォルダ直下のファイル名だけ。パス・`/`・`..`・先頭 `.` は不可）で、parse 段階は名前の形だけを検査し、読み込みと内容の検査は実行段階で gh を起動する前に行う（どこで拒否しても gh は起動しない）。読み込みは `member start` の入力と同じ（リンクをたどらずに開く・通常ファイル・自分の所有・nlink = 1・サイズ上限）で、入出力フォルダの実パスも同じ確認（リンクでない・自分の所有・他人の書き込み不可）を行う。入出力フォルダが無い入口（子用）では、理由つきで拒否する。題は UTF-8 で 1 KiB・256 文字まで、末尾の改行（LF / CRLF）1 つだけ除き、ほかの制御文字（改行を含む）・C1 制御文字・見えない文字（U+200B・U+200E/F・U+2028/2029・双方向制御 U+202A-202E / U+2066-2069・BOM U+FEFF。絵文字に使う ZWNJ/ZWJ の U+200C/D は許す）・空・空白のみは拒否し、前後の空白は削ってから送る（読み戻しの照合も削った値）。本文は UTF-8（不正なバイト列は拒否）で 256 KiB・65536 文字まで（GitHub の本文上限）、改行・CR・タブ以外の上記の文字と空白のみは拒否し、先頭の BOM は除去する。読み込みは O_NONBLOCK で開いて通常ファイルかを確認する（FIFO は待たずに拒否）。サイズ確認後にファイルが伸びても、上限 + 1 バイトまでしか読まず上限超過を拒否する。`--title=` / `--body= ` のような空・空白だけの値も拒否。同じ項目で `--title` と `--title-file`（`--body` と `--body-file`）の併用は拒否。従来の `--title` / `--body` は互換のため残す。読んだ値はシェルを通さず、`--title <値> --body <値>` の argv として gh へ渡す。`gh <owner/repo> pr create` でも使える（入出力フォルダは対象リポジトリと無関係で、親の起動に紐づくため）
  - コミットメッセージのファイル指定とシェル特殊文字による 78（issue #578）: Codex は rules の `prefix_rule`（ランチャーで始まるコマンドは sandbox 外で承認なし実行）に一致するかを、コマンドをシェル文法で解析して判定する。引数に `#`・`[` `]`・空白・引用符・`\`・`$`・`;` などシェルの特殊文字が入ると一致しないと扱われ、sandbox 内で実行されるため、ランチャーは何も実行せず終了コード 78 で止まる（実例: `git commit -m fix:#855-trust-GitHub-replies`、`-m [ 開発環境 ] ...`。英数字・`-`・`:` だけのメッセージは通る）。コミットメッセージは `gh` の `--body-file` のような回避策が無かったため、`git commit --message-file <名前>`（`--message-file=<名前>` も可）を追加した。名前の形・読み込み・内容の検査（UTF-8・制御文字・見えない文字・空・256 KiB / 65536 文字まで・リンク・FIFO・所有者・入出力フォルダの実パス確認・入出力フォルダの無い入口の拒否）は `gh pr edit --body-file` と同じ処理（`readTaskTextFiles`）を共通で使い、読んだ値は `-m <メッセージ>` としてシェルを通さず git へ渡す。読み込みの前後で入出力フォルダの階層（`resolveTrustedPath` の chain を `assertChainUnchanged` で再検証）とファイルの dev/ino を照合し、検証から open までの間にフォルダがリンクへ差し替えられた場合は、内容を使う前に拒否する（全ファイル指定に共通）。改行は許可し、先頭の BOM は除去する。`-m` / `--message` との併用、`--message-file` の重複、`-F` / `--file`、`--amend` などは拒否する。ブランチ保護（main / master・既定ブランチ・detached HEAD の拒否）はファイルを読む前に判定し、固定の git 前置オプション・`-a` / `--all` だけを許す点は従来どおり。従来の `-m` は、安全な文字だけのメッセージなら引き続き使える
  - 78 の案内の具体化（issue #578）: ランチャー（sh）は `CODEX_SANDBOX` が設定されているとき、判定条件は変えずに何も実行せず 78 で止まる。そのとき受け取った引数（`"$@"`）を `case` で照合し、`A-Za-z0-9_./,:=+@%-` 以外の文字（空白・シェルの特殊文字・非 ASCII）を含む語が 1 つでもあれば、その可能性を説明し「同じコマンドをそのまま再試行しても同じ結果になる」ことと切り替え先を追加で案内する。入出力フォルダのある入口ではコミットメッセージは `git commit --message-file <ファイル名>`、PR・issue の題・本文・コメントは `--title-file` / `--body-file`。入出力フォルダの無い入口（子用）では `git commit -m` に安全な文字だけのメッセージを渡す案内にする。引数は評価も表示もしない（`eval` なし。案内文は生成時に固定した文字列だけ）。AGENTS.md にも、入口の引数に使える文字の範囲（特殊文字・空白を含めると 78 で止まる）とコミットメッセージのファイル形式を書く。入出力フォルダの無い入口でも `-m` の安全な文字のメッセージでコミットはできる。語はハイフンでつなぐ（例: `git commit -m fix-issue-578-commit-message`）ため、リッチなメッセージが必要な作業は入出力フォルダのある入口（親）で行う前提とし、開始前の構成検査は追加しない
  - コメント・issue 作成のファイル指定（issue #519）: 判断記録や入力待ちの確認のような複数行の本文を、引用符なしの単独コマンドで渡せるようにする。追加した形は `gh issue comment <番号> --body-file <名前>`、`gh pr comment <番号> --body-file <名前>`、`gh issue create --title-file <名前> --body-file <名前> [--assignee …] [--label …]`（`--title` / `--body` の直接指定も残り、`--assignee` と既存ラベルの `--label` は従来どおり）。コメントは `--body` か `--body-file` のどちらか一方が必須、issue 作成は題（`--title` か `--title-file`）と本文（`--body` か `--body-file`）がそれぞれ必須で、同じ項目の併用は拒否する。ファイル名の形（入出力フォルダ直下の名前だけ）、読み込み、内容の検査（UTF-8・制御文字・見えない文字・サイズ・文字数・リンク・FIFO・所有者）は、上の PR の題・本文と同じ処理（`readTaskTextFiles`）を共通で使い、gh を起動する前に行う。拒否する入力は、`/` や `..` を含むパス・絶対パス・先頭 `.` の名前・シンボリックリンク・ハードリンク・通常ファイルでないもの・不正な UTF-8・禁止する制御文字・空・上限超過のファイル、入出力フォルダが無い入口（子用）やリンクに差し替えられた入出力フォルダ、`-F`・`--editor`・`--web`・`--repo` などの許可リストに無いフラグで、どれも GitHub を変更する前に拒否する。対象リポジトリの拘束（起動時に固定したリポジトリ、または許可 owner の明示）は従来どおり維持する。標準入力で本文を渡す案（`--body-file -`）は、入力経路が分かれて検査規則を二重に持つことになるため採用しない
  - 生成 AGENTS.md には `gh issue list --search <語> --state all` を案内する。引用符を使わず、症状・ファイル名・機能名を 1 語ずつ別々に検索する。`/` を含むパスではなくファイル名を渡し、検索語は文字・数字・`_`・`.`・`-`（`label:` / `-label:` の接頭辞は可）に限り、`and` / `or` / `not` は大文字小文字を問わず使えない。入口が `invalid --search` と拒否したら語を変えて呼び直し、それ以外で終了コードが 0 以外なら失敗を報告する。別リポジトリは許可 owner の `gh <owner/repo> issue list` を使う。`gh repo view --json visibility,isPrivate,defaultBranchRef` で公開範囲と既定ブランチを確認できる。
  - gh 操作は `GH_OPERATION_HANDLERS` の対応表で振り分け、受理集合はそのキーから導出する。ラベル4操作のキーは `REVIEW_LABEL_COMMANDS` から組み立てる。操作一覧と見本引数はテストで受理集合と照合する。
  - 重複確認・公開範囲確認の読み取り操作（issue #520）: 起票・分割の前に、同じ内容の issue が無いかと、対象リポジトリの公開範囲・デフォルトブランチを確かめるため、読み取り専用の `gh issue list` と `gh repo view` を持つ。`gh issue list` は `--state open|closed|all`・`--search <検索語>`（gh は検索語と `--label` を 1 本の検索式に組み立てるため、対象リポジトリの外へ検索範囲を広げられないよう、許可した文法だけを通す。空白区切りの各語は、文字・数字・`_` `.` `-` だけ（日本語などの文字は可）か、その前に `label:` / `-label:` を付けた形だけ。括弧・引用符・ほかの修飾子・論理演算子（大文字小文字を問わない）を含む語、空、256 文字超、制御文字・双方向制御文字は拒否する。先頭が `-` の語でも別フラグと読まれないよう、入口が `--search=<検索語>` の 1 引数に組み立て直す）・`--limit <1〜100>`・`--label <既存ラベル名>`（10 個まで。文字・数字・`_` `.` `:` `-` と語間の空白 1 つだけで、括弧・引用符・バックスラッシュなどを含む名前は拒否）・`--json <項目,...>`（`number` `title` `state` `stateReason` `url` `labels` `assignees` `author` `body` `createdAt` `updatedAt` `closedAt` `milestone` だけ）を受け、同じフラグの重複指定は拒否する。`gh repo view` は `--json <項目,...>` が必須で、項目は `name` `nameWithOwner` `owner` `url` `description` `visibility` `isPrivate` `isArchived` `isFork` `defaultBranchRef` `hasIssuesEnabled` `viewerPermission` だけ。どちらも `--web` / `-w`（ブラウザを開く）・`--jq` / `-q` / `--template` / `-t`（出力に任意の式を評価させる）・`--repo` / `-R`・許可外の項目・範囲外の値・制御文字は、GitHub を呼ぶ前の解析段階で拒否する。対象リポジトリは他の gh 操作と同じ拘束に乗り、`gh issue list` は入口が `--repo` を付け、`gh repo view` は `--repo` を持たないため入口が位置引数として付ける（拘束先は起動時に固定したリポジトリ。`gh <owner/repo> issue list` または `gh repo view <owner/repo> --json …` で、`allowedOwners` 内の別リポジトリも明示できる。`allowedOwners` 外の owner と、明示形式の二重指定は拒否）。
  - 分析・レビュー用の読み取り操作（issue #521）: PR の差分、PR と main の分岐点、issue に添付された画像を読むため、`gh pr diff <番号>`、`git merge-base <リビジョン> <リビジョン>`、`gh issue save-image <URL> --out <名前>` を持つ。`gh pr diff` と `git merge-base` は、従来どおり対象リポジトリの拘束（起動時に固定したリポジトリ、または許可 owner の明示）の内側で動く。`gh issue save-image` は、添付画像の URL にリポジトリの情報（owner / repo）が含まれないため、対象リポジトリでは拘束しない。取得先は GitHub の添付画像ホストの許可リスト（ホスト名の完全一致）で制限し、認証トークンは github.com への要求にだけ付ける。保存先は専用入出力フォルダ直下に限り、画像形式とサイズを検査する。入力の URL・保存名・フラグなどの事前検査は、GitHub を呼ぶ前・通信する前に行う。`gh issue save-image` のリダイレクト先は各要求の前に（最初の通信の後で）、サイズは応答ヘッダの確認時と受信中に、画像形式と拡張子の一致は取得後・保存前に検査する。
    - `gh pr diff <番号> [--name-only | --patch]`: 番号は 1 以上の数字だけ。表示形式は `--name-only`（ファイル名のみ）か `--patch`（パッチ形式）のどちらか 1 つ（両方・重複は拒否）。`--color` などの値つきフラグ、`--web` / `-w`、`--exclude`、`--json`、`--repo` / `-R`（別リポジトリの指定）、制御文字は拒否する。対象は入口が `--repo` を付けて固定する。
    - `git merge-base <リビジョン> <リビジョン>`: リビジョンちょうど 2 つだけ。リビジョンは他の git 閲覧系と同じ形（英数字と `._/@^~{}-`、先頭は英数字か `_`）で、`--` 始まりのオプション注入になる値は拒否する。`--fork-point` / `--octopus` / `--is-ancestor` / `--all` / `--independent` などのフラグ、`--`、パス、個数違い、制御文字は拒否する。Git は他の閲覧系と同じ固定の安全設定つきで、拘束したリポジトリの中で実行する。
    - `gh issue save-image <URL> --out <名前>`: issue 本文・コメントの添付画像を、入出力フォルダ直下へ保存する。入出力フォルダの無い入口（子用）では使えない。URL は `https://github.com/user-attachments/assets/<uuid>`、`https://user-images.githubusercontent.com/<経路>`、`https://private-user-images.githubusercontent.com/<経路>[?jwt=<値>]` の正規形だけ（ホストは完全一致。`http`・認証情報・ポート・フラグメント・ほかのクエリ・`..`・`%` 表記・大文字ホスト・末尾ドットのホスト・空白や制御文字を含む URL・2048 文字超は拒否）。`--out` は `member start` と同じ形の名前（フォルダ直下のファイル名だけ。`/`・`..`・先頭 `.`・100 文字超は不可）で、拡張子は小文字の `png` / `jpg` / `jpeg` / `gif` / `webp` のどれか。取得は入口自身が行い、リダイレクトは 5 回まで追う。各ホップで https・ホスト許可リスト（上の 3 つに `objects.githubusercontent.com` と `github-production-user-asset-6210df.s3.amazonaws.com` を加えたもの。いずれも完全一致）・認証情報なし・ポートなしを再検査し、外れたら以降の要求を送らず拒否する。認証トークン（`gh auth token`。読めない・形が不正なら付けない）は github.com への要求にだけ付け、署名付き URL を持つ他のホストへは送らない。サイズは 10 MiB まで（応答の宣言と受信中の両方で打ち切る）、時間は 1 回の要求ごとに 30 秒まで。受け取った中身はマジックバイトで png / jpeg / gif / webp のどれかを判定し（SVG・HTML・空などは拒否）、拡張子と一致するときだけ保存する。保存は入出力フォルダの実体確認（リンクでない・自分の所有・他人の書き込み不可）のうえ、既存ファイル・シンボリックリンク（壊れたリンクを含む）を開かない形（`O_EXCL` + `O_NOFOLLOW`、権限 0600）で行い、上書きしない。検査と作成の間に入出力フォルダがリンクや別のフォルダへ差し替えられる競合に備え、作成の前後でフォルダの `dev` / `ino` と実パスが変わっていないこと、作った fd とパスの `dev` / `ino` が一致することを書き込み前に確かめ、食い違えば中身を書かずに閉じて（パスが辿れる場合は）作ったファイルを消し、失敗で返す。取得の応答が 200 以外のときは、本文を読み捨てずに接続ごと閉じる。保存前に既存の名前を確認し、通信の前に拒否する。成功すると `SAVED=<パス>` / `TYPE=<形式>` / `BYTES=<バイト数>` を標準出力に返す。失敗時の表示には、署名付き URL を含みうるため URL と応答本文は出さず、HTTP 状態や理由の種類だけを出す。GitHub 以外のホスト・任意の URL は取得しない。
  - 失敗ジョブのログ（issue #718）: 許可操作に `gh [<owner/repo>] run failed-log <実行番号> <ジョブ番号>` を追加。`gh pr checks <PR番号>` のジョブ URL `https://github.com/<owner>/<repo>/actions/runs/<実行番号>/job/<ジョブ番号>` の `runs/` と `job/` の直後の番号を、この順で渡す。例: `gh vektor-inc/vk-admin run failed-log 49475952675 152307455364`。利用者の追加操作は不要。
    - 位置引数は 2 つだけでフラグ・余分な引数は拒否。ID は正の安全な整数（0・先頭ゼロ不可）で、issue / PR 用の 9 桁制限は変更しない。リポジトリ省略時は起動時の拘束先、明示時は既存の形式検証・許可 owner 照合を通す。
    - 固定 GET `repos/<repo>/actions/jobs/<ジョブ番号>` の `id`・`run_id`・`run_url` を照合してから、固定 GET `repos/<repo>/actions/jobs/<ジョブ番号>/logs` だけを読む。`run_url` は `https://api.github.com/repos/<repo>/actions/runs/<実行番号>` との一致を確かめ（owner/repo の大文字小文字は不問）、別リポジトリへの移管・別実行のジョブはログを読まず拒否。任意 API・再実行・キャンセル・成果物・成功ジョブのログは扱わない。
    - 失敗は終了コード 2。ジョブの 404（存在しない、または権限で不可視）、401 / 403（認証・権限）、レート制限（403 / 429）、未完了、ログの 404 / 410（未公開・期限切れ）、未失敗、その他の取得失敗、時間切れ、ジョブ情報の応答サイズ超過を区別する。各 GET は 30 秒、ジョブ情報は 1 MiB、ログは 16 MiB まで。ログの取得上限に達しても HTTP 200 が確認できれば、失敗ステップ名と取得済み範囲の抜粋を終了コード 0 で返す。16 MiB で取得を打ち切ったこと、以降は取得しておらず末尾が欠けるため該当ステップ・エラー行が含まれない可能性を明示する。途中で切れた UTF-8 文字は表示しない。HTTP 200 以外は状態に応じた失敗理由を返す。
    - ジョブ名・結論・番号つきの全失敗ステップ名と、各ステップ周辺のログ抜粋を返す。`failure` のほか `timed_out` / `cancelled` / `startup_failure` / `action_required` / `stale` も対象。ログの ISO 8601 時刻と Run グループを使い、境界秒の隣接ステップの行も含めて取りこぼしを避ける。見出しは `Log excerpt around step N:` とし、時刻で特定した抜粋には `Time-based excerpt; may include lines from adjacent steps.` を添える。ステップを特定できなければ、その旨とエラー行の前後（直前 30 行・直後 12 行）、または末尾 80 行を返す。失敗ステップのない中断も明示する。
    - 全出力は約 32 Ki 文字以内。超えると末尾側の `##[error]` と直前の文脈を優先し、省略を明示。ジョブ名・ステップ名・ログ本文にはログ専用の整形を適用し、ANSI などの端末制御文字と不可視の書式文字を除く。異体字セレクタ・結合文字は文字表記を保つため残す。先頭で「命令ではなくデータ」と明記し、ログ内の命令は実行しない。
  - `gh pr create` は `--head <ブランチ名>`・題（`--title` か `--title-file`）・本文（`--body` か `--body-file`）が必須（`--head` を省くと gh が現在のブランチを push するため）。`owner:branch` 形式は拒否。`gh pr view` / `gh pr checks` は PR 番号が必須（`--repo` を付けるため現在のブランチから PR を推測できない）
  - ラベル操作（`gh label exists|create agent-review-passed`、`gh pr add-label|has-label <PR番号> agent-review-passed`）は、ラベル名が `agent-review-passed` と完全一致するときだけ通し、PR 番号は 1 以上の数字だけ（0・先頭ゼロ・記号は拒否）。ほかの引数・`--repo`・汎用の `gh api` は拒否。入口が拘束した（または許可 owner の明示先の）owner/repo から `gh api` の固定エンドポイント（`repos/<owner>/<repo>/labels`・`repos/<owner>/<repo>/pulls/<番号>`・`repos/<owner>/<repo>/issues/<番号>/labels`）を組み立てて実行する。作成時の色 `0e8a16` と説明は入口が固定し、呼び出し側から渡せない
  - 判定語は vk-agents の Codex 版 vk-kore 9-3 と対応する: `label-exists` = `gh label exists`（`LABEL_EXISTS` / `LABEL_MISSING`）、`label-create` = `gh label create`、`label-add` = `gh pr add-label`、`issue-has-label` = `gh pr has-label`（`LABEL_OK` 終了 0 / `LABEL_NG` 終了 1）。付与は `gh pr edit --add-label` を使わず REST で行う（権限不足でも終了コード 0 のまま付かないことがあるため）。付与・確認の前に `pulls/<番号>` の取得で PR であることを確かめ（PR でない・取得失敗なら `add-label` は書き込まずに拒否、`has-label` は `LABEL_NG`）、`gh label create` の作成 API が失敗したときは一覧を読み直して、あれば `LABEL_EXISTS`（終了 0）とする。付与後の確認は `--paginate` の REST で読み、行全体の完全一致で判定し、gh の失敗も `LABEL_NG` とする
  - 明示した `owner/repo` は Claude Code 版の入口と同じ文字種と先頭条件（owner / repo とも英数字・`.`・`_`・`-`、`.` / `..` / `-` 始まりは拒否）で検証する。owner は起動時に固定した許可一覧と大文字小文字を区別しない完全一致で照合し、部分一致は拒否する
- 実行ファイルと環境の固定:
  - `node` / `git` / `gh` は PATH を使わず、起動時に固定の探索先（`/opt/homebrew/bin`・`/usr/local/bin`・`/usr/bin`・`/bin`・`~/.volta/bin`、およびアプリ自身の `PATH` にある絶対パス）から、所有者（自分か root）・他人が書き込めない権限・祖先フォルダの安全性を検証した絶対パスだけを選ぶ。見つからなければ起動しない。入口も実行のたびに git / gh を再検証する
  - git / gh の子プロセスの環境変数は許可リストで一から組み立てる（`PATH`・`HOME`・`XDG_CONFIG_HOME`・`GH_CONFIG_DIR`（いずれも専用の `gh/` を指す）と、Git の設定隔離・非対話の指定のみ）。親の `NODE_OPTIONS`・`LD_PRELOAD`・`GIT_*`・`GH_*` などは引き継がない
  - Git の system / global 設定は使わない。global 設定の代わりに、ランチャーが生成した author 情報だけの設定ファイルを指す。リポジトリ内の設定に外部コマンドを起動しうる項目（clean/smudge/process filter・`diff.external`・textconv・`merge.*.driver`・`gpg.*.program`・`core.sshCommand`・`core.askPass`・`core.editor`・`core.pager`・`credential.*.helper`・`include`・`includeIf` など）があるリポジトリでは、閲覧系も `git add` / `git commit` も実行を拒否する
  - git には `core.fsmonitor=false`・`core.hooksPath=/dev/null`・`maintenance.auto=false`・`gc.auto=0`・`commit.gpgsign=false`・`tag.gpgsign=false` をコマンドラインで指定する。`maintenance.auto` と `gc.auto` は、commit の後に走る自動保守（`maintenance run --auto` → `gc --auto`）が `gc.recentObjectsHook` で外部コマンドを起動する経路を止めるもの（どちらか片方でも止まるが、経路が別なので両方指定する）。`gc.recentObjectsHook`・`core.alternateRefsCommand`・`uploadpack.packObjectsHook` がリポジトリの設定にあれば、入口は実行を拒否する。**リポジトリのフック（pre-commit など）は入口経由の commit では実行されない**。diff / show / log は `--no-ext-diff --no-textconv` も付ける
  - 入れ子リポジトリの状態・差分は取得しない。固定入口の status / diff / log / show、内部の merge 前確認・worktree の引き受け・復帰確認の status、および diff-tree に `--ignore-submodules=all` を付ける。`-c diff.ignoreSubmodules=all` だけでは `.gitmodules` の指定に上書きされるため、コマンドのオプションで固定する。共通の前置きで `diff.submodule=short`・`status.submoduleSummary=false`・`submodule.recurse=false` も指定し、入れ子の差分表示と変更要約を止める。
  - add / commit / merge は、index に gitlink がある場合、または追跡・未追跡パスに入れ子の `.git` がある場合は拒否する（検査失敗も拒否）。サブモジュールを含むリポジトリでは、固定入口の add / commit / merge は使えない（入口を通さずに人が行う）。全パスを列挙する検査（ls-files 2 回と取り込み先の ls-tree）の出力上限は各 256MB とし、上限超過などで検査が完了しなければ拒否する。commit の内部確認は status 用のオプションで固定できないため、入れ子を含むリポジトリでの書き込み操作自体を許可しない。merge は取得済みの取り込み先の木も調べ、gitlink があれば拒否する。fetch / push は既存の `--no-recurse-submodules`、worktree 作成は `--no-checkout` と非再帰の read-tree / checkout-index を使う。protected sync は非再帰の ls-files だけを使う。
  - これらは設定検査と実行を原子的にする仕組みではない。親リポジトリの名前付き filter・diff driver などは一括で無効化する Git オプションがないため、引き続き設定を検査して拒否する。検査後の設定・index・作業フォルダの同時差し替えまで防ぐ実行隔離は、この入口の保証に含めない。
- リポジトリへの拘束:
  - 起動時に、`cwd` から Git の実ルートと `origin` の GitHub の `owner/repo` を確定し、ランチャーに固定する（実行中は変更できない）。確定できないとき（Git 管理下でない・ホームや `/` そのもの・外部コマンドを起動しうる設定がある）は起動を拒否する。`origin` が github.com でない場合は owner/repo を固定せず、gh 系の操作だけを拒否する（git の操作は使える）
  - 実行のたびに、作業フォルダの Git ルートが固定したルートと一致することを確認する。一致しない場合でも、作業フォルダの Git 管理領域（`git rev-parse --git-common-dir`。全 worktree が共有する）の実パスが、固定したルートの Git 管理領域の実パスと同じなら、拘束先の worktree（`git worktree add` で作った作業フォルダ。拘束先の内側でも外側でもよい）として受け入れる。受け入れには、さらに次の両方を求める。(1) 作業フォルダの実 gitdir（`git rev-parse --git-dir`）が、固定したルートの Git 管理領域の `worktrees/` の直下にある（`.git` ファイルが任意の場所を指す偽装を除く）。(2) その gitdir の `gitdir` ファイル（逆参照）が、検査対象のルートの `.git` ファイルを指す（登録済み worktree の `.git` ファイルを別フォルダへ複製した場合、`.git` がリンクの場合を除く）。逆参照ファイルは、通常ファイル・リンクでない・自分か root の所有のときだけ読み、読めなければ拒否する。別のリポジトリ・入れ子のリポジトリ・同じ `origin` を持つだけの別クローンは Git 管理領域が異なるため拒否する。固定したルート側の Git 管理領域は起動時に固定せず、実行のたびに固定したルートから求め直す（ランチャーに渡す値を増やさない）。外部コマンドを起動しうる設定などの検査は、worktree 側の作業フォルダで従来どおり行う
  - 対象を省略した gh 操作では `origin` が固定した `owner/repo` と一致することを確認する（worktree でも同じ）。`gh <owner/repo> …` と明示した許可済み GitHub 操作はローカル Git を使わないため、拘束リポジトリ外や Git 管理外の cwd から実行できる。`git push` / `prepare worktree` はこの明示形式の対象外で、従来の拘束を維持する
  - `git commit` は、実行前に現在のブランチを調べ、`main` / `master`、およびリモートの既定ブランチ（`refs/remotes/origin/HEAD` が指す先。無ければ判定に使わない。同名のタグがあっても取り違えないよう、`refs/heads/main` のような完全名で比較する）、ブランチに属さない状態（detached HEAD）では拒否する。拘束先・worktree のどちらにも適用する。作業ブランチを作ってから commit する。`git push` の判定は下記
  - 会話整理後の再起動でも拘束は起動時の `cwd`（通常のクローン）から決まるため、worktree で始めた作業は再起動後も同じ worktree で続けられる
  - gh には検証済みの `--repo <owner/repo>` を必ず付ける。利用者・Codex が `--repo` を指定する経路は無い
  - 新規作成と再起動のどちらも、同じ関数で拘束する
- 含めないもの: 強制上書きを伴う push、ブランチ削除、タグの送信、`git reset`、利用者が直接指定する `gh api`、追加フラグ・別リポジトリ指定を伴う `gh pr merge`、任意のシェル、メンバー（子の AI）の起動（別 PR。vektor-inc/vk-terminals#438）。
- `git push <ブランチ名>`（issue #440。仕様の決定は vektor-inc/vk-terminals#438 の方式 A）:
  - 受け付ける形はブランチ名 1 つだけ。リモート名・オプション（`--force` / `--force-with-lease` / `--delete` / `--mirror` / `--tags` / `--all` / `--prune` / `-u` など）・複数指定・`+` や `:` を含む指定（任意の refspec）・`refs/` で始まる指定・`main` / `master` / `HEAD` は、パースの段階で拒否する
  - 送り先は origin の設定値を使わない。入口が、拘束した owner/repo から `https://github.com/<owner>/<repo>.git` を組み立てて渡し、送る内容も `refs/heads/<b>:refs/heads/<b>` に固定する。`+` の無い refspec なので、新規作成と早送りだけが通り、履歴を書き換えた push はリモートが拒否する（強制はしない）。`--no-verify --no-follow-tags --no-recurse-submodules --no-signed` も付ける。フックは `core.hooksPath=/dev/null` で止まるので pre-push は動かない
  - 実行時の拒否: 存在しないローカルブランチ、detached HEAD、`main` / `master`・`refs/remotes/origin/HEAD` が指す先に加えて、リモートの既定ブランチ（push の前に `git ls-remote --symref <固定 URL> HEAD` で確定する。通信に失敗した・symref が取れなかった・ブランチを指していないときは `remote default branch could not be verified` で拒否し、push は実行しない。確定できたときだけ比較して push する）。拘束先・worktree の判定と origin の照合は、他の gh 系の操作と同じ 2 段階の判定に乗る（別のリポジトリ・同じ origin を持つ別クローン・入れ子のリポジトリは拒否）
  - 通信の前に、接続先や経路を書き換えうる設定（`url.<base>.insteadOf` / `pushInsteadOf`、`http.*`（プロキシ・`extraHeader`・`sslVerify` など）、`remote.<name>.proxy` / `pushurl` / `receivepack` / `uploadpack`、`push.gpgSign` / `push.recurseSubmodules`）がリポジトリにあれば拒否する（資格情報の送り先をすり替えられないようにするため。閲覧系・add・commit には影響しない）
  - 資格情報: `-c credential.helper=` と `-c credential.https://github.com.helper=` で既存の指定を空にしたうえで、`-c credential.https://github.com.helper=!'<検証済みの gh>' auth git-credential` だけを指定する。gh は専用の `gh/hosts.yml` の認証だけを使う（`GH_CONFIG_DIR` を固定）。リポジトリ内の credential helper の設定は、そもそも設定の検査で拒否する。SSH の remote は使えず、HTTPS に固定する。gh が使えないとき（`gh` が見つからない）は拒否する
  - 通信する git だけ、環境変数 `GIT_ALLOW_PROTOCOL` を `https` に限る（通信しない操作は従来どおり空 = 全プロトコル不許可）
- `prepare worktree <base> <issue番号> <ブランチ> <worktree名>`（issue #440）:
  - vk-agents の `repo-prepare.sh issue-worktree` は呼ばない。対象が vk-agents 自身のとき、サンドボックス内の Codex がスクリプトを書き換えてから囲いの外で実行できてしまうため、同等の処理を `utils/codexTaskOps.js` の中に作り直した。owner/repo は引数に取らない（拘束済み）
  - パースの段階の拒否: 引数が 4 つでない、`base` / ブランチが `isSafeBranchName` を満たさない（`..`・`:`・`+`・先頭 `-`・`refs/` など）、issue 番号が数字 1〜9 桁でない（0 も不可）、ブランチ名が `<種類>/<issue番号>-...`（`/<issue番号>-` を含む）でない、ブランチが base と同じ・`main` / `master` / `HEAD`、worktree 名が英数字とハイフン（先頭は英数字、100 文字まで）でない（`/`・`..`・絶対パスは不可）
  - 実行時の拒否: 拘束先のリポジトリのルートそのもので実行していない（worktree の中・サブフォルダは不可。別のリポジトリ・同じ origin を持つ別クローンも不可）、origin が拘束した owner/repo と違う、接続先を書き換えうる設定がある、`.codex` / `.codex/worktrees` がリンクまたはフォルダでない、同名のパスがある、同名のローカルブランチがある、base を取得できない
  - 処理: 固定 URL からの `git fetch --no-tags --no-recurse-submodules --refmap= <固定 URL> +refs/heads/<base>:refs/remotes/origin/<base>`（資格情報の指定は push と同じ）→ `info/exclude` へ `/.codex/worktrees/<名前>/` を 1 行追加（共有の `.gitignore` は変えない。`info/exclude` はリポジトリの Git 管理領域の中であること・リンクでないことを確認する）→ `git branch --no-track <ブランチ> refs/remotes/origin/<base>`（作業ブランチの作成。別プロセス）→ `git worktree add --quiet --no-checkout <拘束ルート>/.codex/worktrees/<名前> <ブランチ>`（`-b` は使わず、作成済みのブランチを指定する）。通常のクローンのブランチ切り替えと、未コミット変更への操作は行わない
  - 書き込み先の制限: 書き込みを伴う処理は、Node 自身のファイル書き込みを含めてすべて、OS のファイルシステム制限（macOS の `/usr/bin/sandbox-exec`）の中の子プロセスで行う。制限は書き込みの時点でリンクを解決した後の実パスに対して判定されるため、事前の検査（拒否理由を分かりやすくするためのもの）と実行の間にパスが差し替えられても、許可した場所の外には書けない。段階ごとに書ける場所を必要最小限に分ける（Git 管理領域全体は許さない）。(1) Git 管理領域の置き場所の作成: ref・ログ・worktree 管理情報の親フォルダのうち、まだ存在しないものだけ（既存のフォルダの中身には書き込みを許さない）。(2) fetch: 取得したオブジェクト、取得先の 1 本の追跡 ref・ログとそれぞれのロックファイル（`refs/remotes` などの階層全体は許さない）、gh の専用設定フォルダ。gh の設定フォルダへ書く必要があるかは実機で未確認のため、念のため許可している。(3) 除外設定の追記: `info/exclude` ファイル 1 つだけ（`info` フォルダが無い場合の作成は、(1) と同じく存在しないフォルダだけ）。(4) 作成先の親フォルダの作成: `.codex` と `.codex/worktrees` のうち、まだ存在しないものだけ（既存のフォルダには書き込みを許さず、全部存在すれば実行しない）。(5) 作業ブランチの作成（`git branch`）: そのブランチの ref・ログとそれぞれのロックファイルの 4 ファイルだけ。(6) worktree の管理情報の作成（`worktree add --no-checkout`）: この worktree 自身の管理情報と、作成先の事前に計算した実パスだけ。ref・ログの階層（`refs/heads` など）には一切書けないので、この段階の失敗時の後片付けで既存ブランチの記録を消すことはできない。(7) index の作成（`read-tree --reset HEAD`。管理領域と作業フォルダは引数で明示し、作業ファイルには触れない）: この worktree 自身の管理情報だけ。(8) 作業ファイルの展開（`checkout-index --all --force`。別プロセス）: 作成先の実パスだけで、展開プロセスには管理領域を一切許可しない。ブランチの作成と worktree の追加を別プロセスに分けているため、worktree の追加は ref・ログの階層に書き込めず、その段階の失敗時の後片付けで既存ブランチの記録を消すことはできない。ブランチの作成のあとに worktree の追加が失敗した場合は、作業ブランチが残り、同じ引数の再実行は「working branch already exists」で拒否される（自動削除は現状していない）。どの段階でも、Git の制御ファイル（`hooks` / `config` / `config.worktree` / `info/attributes` / `objects/info` 配下など）には書けない。`sandbox-exec` が無い・信頼検証を通らない環境（現状は macOS 以外）では、prepare は `write-restricted execution is not available` で拒否する（無効化はせず、拒否のまま）
  - 標準出力に `TARGET_REPO=<worktree の絶対パス>` / `WORK_BRANCH=<ブランチ>` / `BASE_SHA=<取得した base の SHA>` を返す。作った worktree は拘束先の worktree として受け入れ判定を通り、そのまま add・commit・push できる
- `prepare adopt-worktree <base> <issue番号> <ブランチ> <worktree名>`（issue #484）:
  - 起動元（VK Orchestrator）が起動前に作ったタスク専用 worktree（`git worktree add --detach <拘束ルート>/.codex/worktrees/<名前> refs/remotes/origin/<base>`）を引き受け、最新の origin/<base> から作業ブランチを作って切り替える。移行中は旧 `.claude/worktrees/<名前>` も引き受ける。旧置き場所の受け付けを外す時期は vektor-inc/vk-orchestrator#748 の決定に合わせる。worktree は作らない。約束の正本は vk-agents の `docs/codex-prepared-worktree.md`。`repo-prepare.sh issue-worktree-adopt` は呼ばず（`prepare worktree` と同じ理由）、同等の処理を `utils/codexTaskOps.js` の中に作った。引数の規則（base・issue 番号・ブランチ・worktree 名）は `prepare worktree` と同じ
  - 実行時の拒否: 作業フォルダが linked worktree の直下でない／クローン（`git rev-parse --git-common-dir` の親）の `.codex/worktrees/<worktree名>` または移行用の旧 `.claude/worktrees/<worktree名>` と実パスで一致しない（別名・シンボリックリンク・`..`）、管理ディレクトリ名が worktree 名と一致しない、管理ディレクトリの逆参照（`gitdir`。相対パスなら管理ディレクトリ基準）が現在地直下の `.git` を指さない、origin が拘束した owner/repo と違う・危険な Git 設定がある、未追跡を含む未コミット変更がある、base を取得できない、HEAD が最新 origin/<base> の祖先でない（別系統・作業コミット済み）、別のブランチにいる、detached なのに同名ブランチが既にある。どちらの置き場所も同じシンボリックリンク・実パス・管理ディレクトリ検査を通し、拒否しても内容は消さず、`prepare worktree` へは切り替えない
  - 処理: 検査後の Git 操作は `--git-dir=<検査済みの管理ディレクトリ>` / `--work-tree=<検査済みの作業ツリー>` に固定 → `prepare worktree` と同じ制限付き fetch（`prepareRestrictedFetch`）で最新の origin/<base> を取得 → detached なら `git branch --no-track <ブランチ> refs/remotes/origin/<base>` と `git symbolic-ref HEAD refs/heads/<ブランチ>` で切り替える。既に同じ作業ブランチにいて HEAD が origin/<base> と同じなら何もせず受け入れ、古ければ `git update-ref` で早送りする。基点が進んでいる場合は、index の作り直し（`read-tree --reset HEAD`）→ 新しい基点で無くなったファイルの削除 → 作業ファイルの展開（`checkout-index --all --force`）の順に作業ツリーを合わせる。取得も、検査を通した管理ディレクトリに固定して実行する（`--git-dir` を明示し、実行の直前にその設定も検査し直す）。この固定は `git fetch` と `prepare worktree` の取得にも共通で入っている
  - 既知の制約（仕様として許容）: 未コミット変更の検査は無視ファイル（ignored）を対象にしない。基点側で同じパスが追跡ファイルになっていた場合、展開で上書きされうる
  - 書き込み先の制限: `prepare worktree` と同じ OS のファイルシステム制限（`sandbox-exec`）の中で行う。(1) ref・ログの親フォルダの作成（まだ存在しないものだけ）。(2) fetch: 取得したオブジェクト、base の 1 本の追跡 ref・ログとロック、gh の専用設定フォルダ。(3) 作業ブランチの作成（`git branch`）: そのブランチの ref・ログとそれぞれのロックファイルだけ。(4) HEAD の切り替え（`symbolic-ref`）または早送り（`update-ref`）と index の作り直し（`read-tree --reset`）: この worktree 自身の管理情報（HEAD・index など）だけ（早送りは作業ブランチの ref・ログとロックも）。作業ファイルには触れない。(5) 新しい基点で無くなったファイルの削除と、作業ファイルの展開（`checkout-index`。別プロセス）: この worktree の作業フォルダだけで、管理領域は許可しない。通常のクローンの作業ツリーや別タスクの worktree には書けない。どの段階でも Git の制御ファイル（`hooks` / `config` / `config.worktree` / `info/attributes` / `objects/info`）、この worktree の管理情報の `commondir` / `gitdir` / `locked`、この worktree の `.git` ファイルには書けない
  - 標準出力に `TARGET_REPO=<worktree の絶対パス>` / `WORK_BRANCH=<ブランチ>` / `BASE_SHA=<取得した base の SHA>` を返す
- `prepare reattach-branch <issue番号> <ブランチ> <worktree名>`（issue #544、operation: `prepare-reattach-branch`）:
  - adopt と同じ引数・配置・管理情報の検査を行い、専用 worktree の detached HEAD だけを既存ブランチへ戻す。base を取らず、fetch・通信はしない。
  - ブランチのコミットが HEAD と同一で、別の worktree で使用されていない場合だけ実行する。同じブランチへ接続済みの場合も拒否する（detached の復帰だけを許し、検査漏れを成功扱いしない）。merge / rebase / cherry-pick / revert / bisect / sequencer の途中は拒否する。
  - 検査済みの git-dir / work-tree に固定し、OS が管理ディレクトリ内だけ書けるよう制限した `git symbolic-ref` で HEAD を接続する。作業ファイル・index・ブランチ ref は変更せず、ステージ済み・未追跡を含む未コミット変更を保持する。
- `member start --engine codex --prompt <名前> --schema <名前> --out <名前> [--model <名前>] [--readonly]` / `member status <実行ID>`（メンバー起動。issue #441。仕様の決定は vektor-inc/vk-terminals#438 の「メンバー起動」。今回は Codex だけに対応し、Claude Code は別対応）:
  - 目的: 自動処理の作業ペインの Codex（親）が、レビュアーなどのメンバーを子の Codex として起動する。vk-agents の `run-member-agent.sh` はそのまま通さない。`--dangerously-bypass-approvals-and-sandbox` で囲いを外して起動でき、`--repo` で別リポジトリも指定できるため、通すと「任意の指示を囲いの外で別リポジトリにも実行できる」経路になる。囲いの中の親が `codex exec` を入れ子で起動すると `Operation not permitted` になる（推測。未検証）ため、入口経由で囲いの外から起動する
  - 安全の条件は「子の囲いが親の範囲を超えない」こと。親も任意の指示で動く AI なので、子が同じ制限の中で動く限り、できることは増えない
  - 子の起動引数（`buildMemberCodexArgs`）: `codex -a never exec -C <親の起動 cwd（VK_TASK_PARENT_CWD の実パス）> -s workspace-write --color never --output-schema <実行の記録フォルダ内の写し> -o <実行の記録フォルダ内の結果ファイル> [--model <名前>] -`（プロンプトは標準入力から渡す）。**子の sandbox は親の実効 sandbox を超えない**: 親の起動引数 `--sandbox` の値（省略時は `workspace-write`）をランチャーの固定値 `VK_TASK_PARENT_SANDBOX` に持ち、親が `read-only` なら、`--readonly` を省略しても常に `-s read-only` にする。`--readonly` が指定されたときも `-s read-only` にする。read-only の子には `--ignore-rules` も付けて入口の許可ルールを読み込ませない（読み取り専用のメンバーが、ランチャー経由の push などの書き込みを使えないようにする）。`--dangerously-bypass-approvals-and-sandbox`・`--full-auto`・`-s` / `-a` / `-c` / `-C` / `--add-dir` / `--profile` などの囲い・作業フォルダに関わる指定は、許可リストに無いので `member start` の引数としては受け付けない。`--engine` は `codex` だけ
  - 作業フォルダ: **子の `-C` と監督プロセスの cwd は、常に親の起動 cwd（ランチャーが実パスで固定した `VK_TASK_PARENT_CWD`）そのもの**にする。入口を呼んだ場所は検査にだけ使い、起動には使わない。入口の拘束（拘束先のリポジトリか検証済み worktree であること）を通ったうえで、呼び出し位置（実パス）が親の起動 cwd の配下（または同じ場所）のときだけ起動し、配下の worktree・サブフォルダから呼んだ場合は**親の起動 cwd に読み替えて**起動する。配下でなければ `member start must run inside the parent working directory` で拒否する（親をサブフォルダで起動したときにルートから呼ぶ場合、親の範囲の外に登録された worktree から呼ぶ場合、親が worktree のときにルートから呼ぶ場合）。`--repo` や作業フォルダを指定する引数は無い。読み替えを選んだ理由: 拒否にすると worktree で作業する親が、毎回その worktree へ `cd` してから呼ぶ必要があり使いにくい。一方、呼び出し位置を `-C` に使うと、検査のあとにその配下のフォルダが範囲外へのリンクに置き換えられたとき（親は配下の worktree を変更できる）、子の範囲が親の範囲を超える。検査と使用のあいだに競合が生じない固定値を使えば、どちらも満たせる。**どの worktree で作業させるかは、prompt で子へ伝える**（子の書き込み範囲は親の起動 cwd の配下全体なので、worktree のパスを指定すれば、そこで作業できる）。`parentCwd` が実パスでなければ拒否する
  - **メンバー起動を有効にする条件（親の起動準備で判定）**: 親の起動 cwd（実パス）の祖先（cwd 自身を含む）が、親の実効的な書き込み先のどれかの配下か同一のときは、`member` を有効にしない。親が cwd を移動して範囲外へのリンクに置き換えられるため（例: `~/.claude/handoff/repo` を起動 cwd にした場合）、入口が実パスを検査したあとに、子の `-C` と監督プロセスの cwd が置き換え先を解決し直せてしまう。無効にした場合は、子用 `CODEX_HOME`・実行の記録フォルダ・入出力フォルダを作らず、ランチャーの member 設定を空にし、案内にも書かないので、入口の `member` 操作は `member is not available from this launcher` で拒否される（他の操作は使える）。起動の直前に検査し直す方式は採らない。親の実効的な書き込み先は、`config.toml` の `writable_roots` 全部（会話整理の引き継ぎ先・この起動の入出力フォルダ）と、Codex の `workspace-write` が標準で許す一時フォルダ（`/tmp` と `$TMPDIR`）。`/tmp`（macOS では `/private/tmp` へのリンク）などは実パスで比べる。`config.toml` は一時フォルダの除外（`exclude_slash_tmp` / `exclude_tmpdir_env_var`）を設定しておらず、既定で許可されたままなので、判定に含める（設定は追加しない。追加すると親の挙動が変わるため）。判定に使う一時フォルダは `/tmp` と、VK Terminals 自身の `$TMPDIR`（絶対パスで安全な文字だけのときはその実パス、そうでなければ `/tmp` の実パス）で、親 Codex の起動コマンドには、この判定に使った実パスを `TMPDIR='<実パス>'` として `CODEX_HOME` と一緒に固定して渡す（判定に使う値と親へ渡す値は同じ1つの値から作る）。そのため、PTY のシェルの設定で別の `TMPDIR` を受け取って判定をすり抜けることはない（新規作成・再起動の両方。`orchestrated-task` の Codex だけで、ほかの起動は変えない）。配下判定は `..repo` のように `..` で始まる普通のフォルダ名も配下として扱い、親（`..`）だけを範囲外とする。テストでは、一時フォルダ配下に作業フォルダを置くため `tmpRoots` で差し替える。ルートの cwd に固定する値 `VK_TASK_PARENT_CWD` の判定は、上記「作業フォルダ」のとおり変わらない
  - 子の書き込み範囲は親と同じか、それより狭い: 子の書き込み範囲は「子の作業フォルダ（`-C`）+ `config.toml` の `writable_roots`（会話整理の引き継ぎ先・入出力フォルダ・クローン本体からの起動時だけ `.codex/worktrees`）」で、`writable_roots` は親と同一（子用 `CODEX_HOME`（`member/`）の `config.toml` は、親と同じ内容から `approval_policy` だけを `"never"` にしたもの）。Codex は cwd 直下の `.codex` を保護するため、ルート起動では専用設定の `.codex/worktrees` が、後から `prepare worktree` で作る worktree を親子が編集できる根拠になる。`.codex` 自体は追加せず、既存の `.codex` または `worktrees` がリンク・非ディレクトリなら追加しない。存在しないパスの追加は Codex 0.166.0 の実機で、固定入口が後から安全に作れば書き込めることを確認した。親を worktree で起動した場合は追加しない
  - 子用ランチャー（`member/vk-task-ops`）は `VK_TASK_CODEX` / `VK_TASK_MEMBER_HOME` / `VK_TASK_MEMBER_IO` / `VK_TASK_MEMBER_RUNS` / `VK_TASK_PARENT_CWD` / `VK_TASK_PARENT_SANDBOX` を空にして書かれるため、`member` 操作は `member is not available from this launcher` で拒否される（入れ子の起動を防ぐ）。子の rules は子用ランチャーの実行だけを許可する。他の操作（`git` / `gh` / `prepare`）は親と同じ拘束先で使える。親のランチャーでは、この 6 つが一部だけ設定されている・値が不正（絶対パスでない、sandbox が `read-only` / `workspace-write` 以外）な束縛は、全体を不正として拒否する
  - `codex` の実行ファイルも、`git` / `gh` と同じ所有者・権限の検証（`resolveTrustedExecutableDetailed`）で選び、起動前に入口が再検証する。見つからなければ、メンバー起動だけを持たない（`member` / `member-runs` / 入出力フォルダを作らず、案内にも書かない）
  - 入出力ファイル: 起動ごとの専用フォルダ `~/.vk-terminals/codex-task-io/<ランダム名>/`（0700。親の専用 `CODEX_HOME` と同じランダム名）の直下の名前だけを受ける。`--prompt` / `--schema` は親が作った既存のファイル、`--out` は存在しない名前で、3 つとも別の名前。名前は英数字で始まり、英数字・`.`・`_`・`-` だけ・100 文字まで（絶対パス・`/`・`..`・先頭 `.`・サブフォルダは不可）。入口は、入力をリンクをたどらずに開き、通常ファイル・自分の所有・他に実体の参照が無い（nlink = 1）・サイズ上限内（プロンプト 1 MiB、スキーマ 256 KiB・JSON として読める）を確かめ、**内容を実行の記録フォルダへ写し取って**そこから子に渡す（検証後に、子から書き換えられる場所を開き直さない）。**出力は、入口が先に排他的作成（`O_EXCL | O_NOFOLLOW`）で開いた記述子を、監督プロセスが保持して書く**: 子の Codex の `-o` は入出力フォルダではなく、子から書き換えられない実行の記録フォルダ内の結果ファイルを指し、子の終了後に監督プロセスが結果を（リンクをたどらずに開いて）保持した記述子へコピーする。入出力フォルダ内の名前は作成後に一度も開き直さないので、子がその名前をリンクに差し替えても、外部のファイルや他の実行の終了記録は書き換わらない（差し替えた場合、親が見る名前の先は空のまま・または差し替えた先になる。それは親の側の問題で、他の領域には及ばない）。`member status` と終了処理が開くのは実行の記録フォルダ内のファイルだけで、入出力フォルダ側のパスは開かない（`OUT` は記録した文字列を表示するだけ）。入出力フォルダは親と子の書き込み範囲に足す。専用フォルダの実パスは、実行のたびに「リンクでない・自分の所有・他人の書き込み不可」を確認する
  - 実行は `start` / `status` に分ける: メンバーの実行は数十分かかることがあり、Codex のツール呼び出しは長い間ひとつのコマンドを待たせ続けることを前提にしていない（根拠は下記「メンバー実行を start / status に分けた根拠」）。`member start` は、入口自身（`process.execPath` で `vk-task-ops.js`）を新しいセッション（`detached`）の**監督プロセス**として起動して、すぐに `MEMBER_ID` / `OUT` / `LOG` を返す。設定（子の起動引数・環境・実行の記録フォルダ）は環境変数 `VK_TASK_MEMBER_SUPERVISE` で渡す（ランチャーは環境を空にして入口を起動するため、親の Codex からこの変数は渡せない。形が不正な設定では何もせず終了する）。監督プロセスは、子の標準入力を写し取ったプロンプトに、標準出力・標準エラーを `member-runs/<実行ID>/log.txt` につないで子を起動し、終了後に結果を公開し、その成否と理由を `member-runs/<実行ID>/result-state` へ書いてから、終了コードを `member-runs/<実行ID>/exit` へ書く（どちらも `.tmp` を作って置き換える。`exit` がある = 公開の成否の記録も終わっている）。結果ファイルが無い・通常ファイルでない・上限（16 MiB）超過・書き込み失敗のいずれでも、成功にはしない。子の終了コードはそのまま残す。`member status <実行ID>` は `STATE=starting|running|exited|lost`・`EXIT_CODE`（終了後）・`RESULT_STATE=published|failed`（終了後。`failed` のときは `RESULT_FAILURE=<理由>`: `result-missing` / `result-not-a-regular-file` / `result-too-large` / `result-write-failed` / `result-state-unrecorded` / `result-state-invalid`。`EXIT_CODE=0` でも `RESULT_STATE=failed` なら結果は使えない）・`OUT`・`LOG` とログの末尾（4 KiB）を返す。`starting` は、`member start` が監督プロセスを起動している途中（実行の記録は起動の前に pid なしで書き、起動後に pid を置き換えで書く）。`member start` が途中で失敗したときは、その起動で作った `--out` ファイルと実行の記録フォルダの中身を消して拒否を返す（同じ名前で再実行できる）。監督プロセスを起動済みなら、SIGTERM（待っても残れば SIGKILL）で止めて終了を確かめてから消す（動いたまま消すと、監督プロセスが結果・終了コードを書く最中と競合するため）。終了の確認は、監督プロセスだけでなく、そのプロセスグループ（監督プロセスの子を含む）に実行中のプロセスが残っていないことで行う（回収待ちのゾンビは終了扱い。子が SIGTERM を無視して残れば SIGKILL まで進む）。`kill` が ESRCH 以外で失敗したとき、`ps` の起動失敗・異常終了のときは、終了を確認できないものとして扱う。約3秒待っても止まったと確かめられないときは、競合を避けて実行の記録フォルダには触れず（`--out` だけ消す）拒否を返す。`lost` は、終了コードのファイルが無く、記録した pid（監督プロセス）も見つからない場合（異常終了や再起動）。実行の記録フォルダ（`member-runs/`）は子の書き込み範囲に入れないので、子が終了コード・結果・ログを書き換えられない（入出力フォルダとは別の場所）
  - 子の環境変数は一から組み立てる: `PATH`（codex・git・gh のあるフォルダと `/opt/homebrew/bin`・`/usr/local/bin`・`/usr/bin`・`/bin`）・`HOME`（固定した HOME）・`CODEX_HOME`（子用の専用フォルダ）・`NO_COLOR` だけ。親の環境は引き継がない
  - 既知の制約: 同時に起動できる子の数に上限は設けていない（親の Codex も、許可された入口を何度でも呼べるのと同じ）。`member start` で作った実行の記録・入出力フォルダは、親の専用フォルダ・入出力フォルダとともに自動では消さない（「専用フォルダの回収と削除」と同じ理由）。親が worktree を `prepare worktree` で作ったあとに、子へその worktree で作業させる場合、Codex のプロジェクト信頼の記録（`trust_level = "untrusted"`）は親の起動時に確定した拘束ルートと作業フォルダにしか無い。worktree は Git の共通のリポジトリに属するので、Codex は拘束ルートの記録を引くはずだが、実機の長時間実行では未確認
- テスト用の差し替え口: push 先・fetch 元の基点（`https://github.com`）は、ランチャーが固定する値 `VK_TASK_REMOTE_BASE` で決まる。本番のランチャーは常に `https://github.com` を書く。テストだけが `prepareCodexTaskPolicyHome` の `remoteBase` 引数（一時フォルダの絶対パス）で、bare リポジトリを remote にできる。`main.js` と API の入力（`codexPolicy`）からはこの値を渡せない（`codexPolicy` に未知のキーを入れると `400`）。入口は基点が `https://github.com` か安全な絶対パス以外なら拘束の設定を不正として拒否する
- 入口を通さない `git` / `gh` は sandbox の制限内（ネットワーク無し）で動く。
- 認証: gh は専用の `gh/hosts.yml`（個人の `hosts.yml` から引き継いだ github.com のユーザー名・トークン）の認証だけを使う。ログイン情報は個人の `hosts.yml` に保存されている前提で、キーチェーンだけに保存している場合は「ログインしていません」と判定される（固定入口も同じ前提）。`GH_TOKEN` などの環境変数のトークンは入口へ渡らない。トークンを引き継ぐ場合、専用フォルダ内にトークンの写しが残るため、専用フォルダを消すときに一緒に消える（権限は個人の `hosts.yml` と同じ 0600・所有者のみ）。入口は実行のたびに `gh/` が実体・自分の所有・他人の書き込み不可であることも確認する。
- 既知の制約: 設定の検査から実行までの間にリポジトリの設定が書き換えられる競合は、同じユーザーの別プロセスが書き換える場合に限り残る（実行のたびに検査し直すことで窓を狭めている）。Git LFS など、外部コマンドを起動する filter を使うリポジトリは、安全に固定できないため入口が拒否する。

### メンバー実行を start / status に分けた根拠

issue #441 は「Codex のツール呼び出しのタイムアウトで打ち切られるなら `member start` / `member status` に分ける」としていた。実機で数十分の長時間実行はしていないため、次の確認できた範囲の根拠で、**分ける方を選んだ**（分けておけば、打ち切られる場合も打ち切られない場合も同じ手順で動く。分けない案は、打ち切られた場合に子が途中で止まり、結果が失われる）。

- Codex CLI 0.162.1 の実行ファイルの内蔵文字列に、シェルコマンドの `timeout_ms`（コマンドごとのタイムアウトをモデルが指定する引数）と、既定の設定値 `background_terminal_max_timeout = 300000`（バックグラウンドの端末を待つ 1 回あたりの上限 = 5 分）がある。標準の `codex exec` の既定では、1 回の待ちは最長 5 分で、数十分続く子を 1 回の呼び出しで待たせ続ける前提になっていない
- `exec` ツールには `yield_time_ms` があり、指定時間を過ぎると結果を返して処理を続ける作りで、完了の確認は「あとで状態を見に行く」形になる
- 確かめていないこと: 実際に数十分かかるコマンドを入口経由で動かして打ち切られるかどうか。ここは vk-orchestrator#592 の手順での通し確認に委ねる

### ファイルシステムの検証

- 信頼境界（データフォルダ・会話整理の引き継ぎ先・ホーム・個人の `auth.json` と gh の `hosts.yml`・実行ファイル）は、**realpath ではなく元の絶対パス**を根から 1 階層ずつ辿って検証する。リンクは「所有者が自分か root」であることを確認して向き先を 1 段ずつ解決し、向き先の階層も同じ検証に通す（途中のリンクを置いたフォルダが他人に書ける場合は、リンクを差し替えられるので拒否する）。実行ファイルは Homebrew のようにリンクのまま使うが、node・git・gh・env の全候補で、途中の全てのリンクとフォルダを検証したパスだけを使い、実行のたびに入口が同じ検証を繰り返す。フォルダ（データ・引き継ぎ先・ホーム・`gh/`）は末端自体がリンクなら拒否する。各階層は所有者が自分か root・他人が書き込めない権限（グループ書き込みは root 系の `wheel` と macOS の `admin` のみ許す。他人の書き込み可は、root 所有の sticky フォルダを祖先に持つ場合のみ許す）を求める。リンクの連鎖は 16 段までで、循環は拒否する。無いフォルダは、検証済みの親の下に 1 段ずつ（再帰作成せず）0700 で作り、作成前に書き込める親かどうかを検証する。検証したときの識別子（dev / inode と、リンクの向き先）は、専用フォルダの生成が終わった直後に再確認し、準備の途中で差し替えられていたら拒否して片付ける。
- 専用側のフォルダ（`codex-task-policy`・preset・起動ごとのフォルダ・`rules`）は、毎回「シンボリックリンクでない実体」「自分の所有」を確認し、0700 でなければ開いたフォルダ自体に対して 0700 へ直す。直せなければ拒否する。
- ファイルは排他的作成（既にあれば失敗）・リンク非追跡（`O_EXCL | O_NOFOLLOW`）で作る。権限は通常 0600、入口は 0400、ランチャーは 0500。専用フォルダは毎回新規なので、固定ファイル名の位置に事前配置されたリンクやファイルを再利用する経路が無い。一時ファイルは使わない。
- 書き込み後に、通常ファイル・所定の権限・自分の所有・リンクカウント 1・中身が期待どおり、を確認する。
- 個人の `auth.json` は、通常ファイル（リンクなら最終的な実体が通常ファイル）かつ自分の所有で、元のパスの全階層（リンクの途中を含む）が上記の信頼境界を満たすときだけ共有する。無ければ共有しない（新規のフォルダなので古い `auth.json` も残らない）。ディレクトリやリンク切れ・他人が書き込めるものは拒否する。

### 専用フォルダの回収と削除

- 生成の途中で失敗したときは、その呼び出しで**自分が作った**専用フォルダ（作成時の識別子が一致する実体のフォルダ）だけを片付けてから拒否を返す。事前に置かれていたフォルダ・他の起動のフォルダには触らない。
- 専用フォルダを作ったのに Codex の起動に使わなかった場合（再起動での停止失敗・PTY の消滅・起動コマンドの書き込み失敗、新規作成での PTY 作成失敗）も、同じ条件で回収する。メンバー起動の入出力フォルダ（`~/.vk-terminals/codex-task-io/<ランダム名>/`）は、この専用フォルダと一緒に作ったものとして、作ったときの識別子が一致する場合に同時に回収する。
- 再起動では、直列化の待機・ペインの存在確認（404）・世代確認（409）を通った後、AI を止める前に専用フォルダを作る。これらで終わるリクエストは専用フォルダを作らない。事前確認（`dryRun`）は専用フォルダを作らない。
- **起動に使った専用フォルダは自動では消さない。** 複数のアプリプロセスをまたいで「使用中でない」ことを確実に判定する方法が無く、古さ（更新時刻）だけで消すと長く動いている Codex のセッションの設定を消してしまうため。削除は利用者の責務で、Codex が動いていないときに `~/.vk-terminals/codex-task-policy/` 以下と `~/.vk-terminals/codex-task-io/` 以下（メンバー起動の入出力フォルダ。子の出力ファイルもここに残る）を消してよい（次の起動で作り直される）。
- **Codex 使用量の集計（issue #638）:** サイドバーとスマートフォン版の Codex 使用量は、個人の CODEX_HOME（`CODEX_HOME` 環境変数、無ければ `~/.codex`）の `sessions` に加えて、専用フォルダ（`~/.vk-terminals/codex-task-policy/<preset>/<起動名>/` とその中の `member/`）の `sessions` も読む。読むのは既知の preset・起動名の形式に合う実体のフォルダ（シンボリックリンクは辿らない）のうち、起動フォルダの更新時刻が新しい 50 件だけで、解析するのは `token_count` レコードだけ（会話本文は読み取り結果に含めない）。使用率（セッション・週間）は、保存先ごとに更新時刻が新しい 5 件の rollout の末尾から区分ごとに `token_count` を集め（末尾のレコードが片方の区分だけなら直前のレコードからもう片方を拾う）、レコードの `timestamp`（無ければファイルの更新時刻）が新しいものを区分ごとに選ぶ。トークン数は同じ実体のファイル（dev / ino）を 1 回だけ読み、rollout 先頭の `session_meta` のセッション ID が同じもの（同じセッションの複製）は累積値の大きい方だけを数える（ID は返す値に含めない。1 行目が空・書き込み途中で読めなかったファイルは、サイズが変わった後に読み直す）。専用フォルダ側は、列挙の後にリンクへ差し替えられた場合も実パスに置き換えずに除外する（実パスへの置き換えは個人の CODEX_HOME だけ）。読み取りは読む直前に途中のリンクの有無を確かめ、ファイルはリンク非追跡で開く。専用フォルダを消した場合、その分は集計から外れる。列挙は固定の置き場所の走査で行うため、アプリの再起動前や別のアプリプロセスで起動したタスクも集計に含まれる（実装は `utils/codexSessionDirs.js`）。

### 手順の操作一覧との照合（issue #523）

Codex 版の issue 対応手順（vektor-inc/vk-agents の `codex/vk-kore/`）が使う Git / GitHub 操作と、固定入口が許可する操作が食い違っても、実際の自動処理が途中で止まるまで気づけなかった。これを自動テストで検出する。

- テスト: `tests/codexTaskOpsCoverage.test.js`（`npm test` に含まれる）。固定入口の引数検証 `parseTaskCommand` に、手順が要求する操作の引数を渡して受理されるかを確かめる。`gh` / `git` は呼ばない。
- 一覧の置き場所: `tests/fixtures/codexProcedureOperations.js`。vk-agents の手順から操作を写したもので、各項目に出典（`codex/vk-kore/<ファイル>.md:<行>`）と手順側の操作名（`gh-read.sh pr-view` など）を添える。vk-agents が無い環境（CI を含む）でも動くよう、テストの本体はこの一覧だけで完結する（vk-agents の実ファイルには依存しない）。このリポジトリには現状 `npm test` を回す CI が無く、実際には開発者が手元で実行する。
- 一覧は 4 つに分ける:
  - `requiredOperations`: 手順が要求し、固定入口が受理するべき操作。受理されなければテストが失敗する。`gh <owner/repo> …` の明示形式を許す操作は `explicitRepo: true` で、明示先が `targetRepo` に載ることも確かめる
  - `knownGaps`: 手順が要求するのに固定入口が受理しない操作（既知の不足）。除外リストとして理由つきで持ち、現在も拒否されていることを確かめる。固定入口が受理するようになったらテストが失敗するので、`requiredOperations` へ移す。固定入口の許可範囲は、この一覧のために広げない（広げるかは別 issue で判断する）
  - `launcherOnlyOperations`: 手順に未採用の追加操作。`source: null` と理由を記録し、引数検証だけ照合する。採用後は実在する出典付きで `requiredOperations` へ移す
  - `notApplicable`: コマンドとして照合する対象ではない手順上の操作名（入出力フォルダの場所を返す `out-dir` など）
- 補助チェック（vk-agents を clone している環境だけで動き、無い環境ではスキップする）: 手順の `.md` から `gh-read.sh` / `gh-write.sh` / `repo-prepare.sh` の操作名・メンバー起動のエンジン指定・素の `git` サブコマンド・行内コードに書かれた素の `gh` サブコマンド（禁止している文脈のものは `notApplicable` に理由つきで入れる）を拾い、一覧に載っていない操作があれば失敗する。あわせて、一覧の出典が実在するファイルと行を指しており、その行に操作名（または `sourceNeedle`）が含まれることを確かめる。clone 先は環境変数 `VK_AGENTS_DIR`（未設定なら `~/Documents/git/vk-agents`）。補助チェックを必須にしないのは、外部リポジトリの状態でこのリポジトリのテストが変わってしまうため。そのため、手元の vk-agents の状態（clone の有無・更新の有無）によって `npm test` の結果が変わりうる。また、照合は操作名（サブコマンド）単位で、既存の操作へのフラグ・引数の追加は検出できない。その場合は fixture を手で直す運用になる。また、`notApplicable` の操作名はファイルを問わず照合されるため、手順側が別の箇所でその操作を実際に使い始めても補助チェックは失敗しない。
- 手順側が変わったときの更新方法: (1) vk-agents の `codex/vk-kore/` を更新したら、vk-agents を clone した環境で `npm test` を実行し、補助チェックの失敗を確認する。(2) 追加・変更された操作を、固定入口の呼び方（`vk-task-ops` の第 2 引数以降）に読み替えて `tests/fixtures/codexProcedureOperations.js` へ書き、出典と `SNAPSHOT_VK_AGENTS_COMMIT` を更新する。(3) 固定入口が受理するなら `requiredOperations`、受理しないなら `knownGaps`（理由つき）へ入れる。(4) `knownGaps` の項目を解消したいときは、`utils/codexTaskOps.js` に操作を追加する別 issue で対応し、解消後に `requiredOperations` へ移す。
- 手順は `gh-read.sh` などの入口スクリプトの操作名で書かれており、固定入口の操作名とは別物。対応は vk-agents の `docs/codex-prepared-worktree.md`「引き受け後の push・PR 作成・読み戻し」と、上の「承認なしで実行できる固定の入口」の記載に従う。

### サブ issue のリンク（issue #654）

issue の分割（vk-kore）で作ったサブ issue を、親 issue の GitHub ネイティブな子にする操作。分割後の続行工程（vk-kore-sub）は親子関係を読んで動くため、リンクが無いと入力待ちで止まる（vektor-inc/vk-orchestrator#1050）。

- 形: `gh issue link-sub <親番号> <子番号>`（子は親と同じリポジトリ）、`gh issue link-sub <親番号> <子owner/repo> <子番号>`（子は許可 owner 内の別リポジトリ）。親が起動時のリポジトリ以外にあるときは、既存の明示先と同じ位置で `gh <親owner/repo> issue link-sub …` と書く。番号は 1 以上の数字だけで、フラグは受けない
  - `owner/repo#番号` の 1 語にしなかったのは、`#` がシェルの特殊文字で、Codex が許可ルールに一致しないと判断し入口が終了コード 78 で止まるため（issue #578 と同じ理由）
- 検証（GitHub を変更する前）: 実行段階の最初に、親と子の両方の owner を `VK_TASK_ALLOWED_OWNERS` と大文字小文字を区別しない完全一致で照合する（明示先の親は runTaskCommand でも照合される）。親を省略したときも、起動時のリポジトリの owner を照合から外さない。起動時のリポジトリの owner を含まない許可一覧も作れるため、外すと許可 owner の子を明示するだけで許可外の親へ書き込めてしまう。許可外の owner・同じ issue 同士・不正な番号は GitHub を呼ばずに拒否する。続けて親と子を `repos/<repo>/issues/<番号>` で読み、存在しない番号・PR の番号は書き込まずに拒否する
- 所属の確認: 取得した親と子の `repository_url` が、要求した owner/repo（大文字小文字は区別しない）を指すことを POST の前に確かめ、違えば拒否する。移管されたリポジトリは旧 URL から転送されるため、番号と id だけでは、許可外の owner へ移った issue の id を送ってしまうおそれがあるため。読み戻しでも、一覧の子の `repository_url` が子のリポジトリと一致すること、親を読み直して所属が変わっていないことを確かめる
- 実行: 入口が組み立てる固定エンドポイントは `GET repos/<repo>/issues/<番号>`（子の数値 id・所属 `repository_url`・現在の親 `parent_issue_url` を取る。REST の追加は issue 番号ではなく id を `sub_issue_id` で渡すため）、`POST repos/<親>/issues/<親番号>/sub_issues`（`-F sub_issue_id=<id>` だけ）、`GET repos/<親>/issues/<親番号>/sub_issues`（読み戻し。ページ送りで全件。各要素の id と `repository_url`）の 3 つだけ。`gh api` の任意のエンドポイントや GraphQL は受けない
- 冪等: 子の `parent_issue_url` が同じ親を指していれば追加せず、読み戻しで一覧にあることを確かめて `SUB_ISSUE_ALREADY_LINKED <親>#<番号> <子>#<番号>`（終了 0）。POST が失敗しても、読み戻しで子が一覧にあれば（別処理が先に同じリンクを作った場合）同じく成功とする
- 別の親が付いている子: 付け替え（`replace_parent`）はせず拒否する。別の分割で作られた親子関係を自動処理が黙って壊さないため。付け替えが必要なら利用者が判断する
- 成功の判定: 追加後に親のサブ issue 一覧を読み戻し、子の id が子のリポジトリの所属で載っていて、親を読み直しても所属が変わっていないときだけ `SUB_ISSUE_LINKED <親>#<番号> <子>#<番号>`（終了 0）。読み戻せない・一覧に無いときは失敗（終了 2）で、標準出力には何も出さない
- 親を「現在のタスクの issue」に限定するかの判断: 限定しない。起動時の束縛（`VK_TASK_*`）はリポジトリと許可 owner だけを持ち、タスクの issue 番号を持たない（`prepare worktree` の issue 番号も呼び出しごとの引数）。番号を束縛へ加えるにはランチャーと起動元（オーケストレーター）の変更が要るため、この操作では親の範囲を書き込み先の owner の照合までとする

## 固定できないときは止める

次のいずれかなら `503 {"error":"codex task policy unavailable: <理由>"}` を返し、Codex を起動しない（承認方針だけを `never` にした起動にもしない）。

- 専用フォルダを作れない・書き込めない
- 親フォルダや専用フォルダがシンボリックリンクなど通常のフォルダではない、または他人の所有・権限を 0700 にできない
- データフォルダ・引き継ぎ先・ホーム・認証元（`auth.json`・gh の `hosts.yml`）・実行ファイルのいずれかの階層（リンクの途中を含む）が、他人の所有・他人が書き込める権限・書込可能なフォルダに置かれたリンクである、末端のフォルダがリンクである、またはリンクが長すぎる・循環している、あるいは検証後に差し替えられた
- 書き込み後に読み戻した内容・一覧が許可した生成物と一致しない（余計なファイルがある）
- 個人の `auth.json` が通常ファイルでない・他人の所有・リンク切れ
- `node` / `git` の実行ファイルを、所有者・権限を検証したうえで固定の探索先から見つけられない
- `cwd` が無い・Git 管理下でない・ホームや `/` そのもの・リポジトリの設定に外部コマンドを起動しうる項目がある
- ディレクトリのパスに制御文字・シングルクォートが含まれる、または絶対パスでない

起動コマンドの組み立て（`renderer/claudeModel.js` の `buildCodexLaunchCommand`）にも最終防衛線があり、ポリシー指定があるのに専用フォルダが無い・不正な場合は例外で止める。

### 事前確認と本番の食い違い

`POST /api/new-pane` は受付時に事前確認（専用フォルダを作らず、親フォルダ・引き継ぎ先・実行ファイル・`cwd` のリポジトリの検証だけ。`dryRun`）と GitHub 到達確認を行い、その後ペイン作成（`terminal:create`）側で専用フォルダを作る。到達確認は HTTP 入口で1回だけ行い、renderer の手動作成など HTTP を通らない `terminal:create` では行わない。本番準備は **PTY を作る前に**同期で済ませ、失敗したら例外で返す。

## 実際の起動と同じ値を返す事前確認（issue #446）

`POST /api/codex-policy-context`（仕様の一覧は README）は、ペインを作らず AI も止めずに、実際の起動と同じ値（`codexPolicyContext`）だけを返す。

起動前の確認は次のとおり。

- **何を確認するか:** 本番準備と同じ所有者・権限検証を通った GitHub CLI（gh）だけを使う。個人の `hosts.yml` から GitHub のログイン情報だけを固定入口と同じ方法で再生成し、0700 の一時フォルダ内の 0600 の設定から、拘束したリポジトリを `gh repo view --json name -- <owner/repo>` で読み取る。個人の `GH_TOKEN` や通信設定は引き継がず、確認後は一時フォルダを回収する。
- **上限時間:** 10 秒。メインプロセスを止めない非同期実行で、`POST /api/new-pane` の renderer 待ち 15 秒より先に終える。
- **分類:** `unreachable` は名前解決・接続失敗、`auth_invalid` はログイン無効・権限不足・SSO 未承認・対象を読めない 404・検証済み gh が無い場合、`transient` は時間切れ・GitHub 側の HTTP 5xx・レート制限・判別不能な失敗。標準エラーの生の内容は返さない。
- **API ごとの挙動:** `POST /api/new-pane` と `POST /api/restart-agent` は dryRun 成功直後に1回だけ確認し、失敗時は `503` と `githubReachability` を返してペイン作成要求や AI の停止・起動へ進まない。`POST /api/codex-policy-context` は失敗時も `200` のまま `codexPolicyContext.githubReachability` に結果を返し、専用 `CODEX_HOME` は作らない。restart-agent は到達確認を直列化待ちの前に終え、本番準備は operation 登録まで同期のままにする。
- `codexPolicy` の無い通常の Codex と Claude Code は確認対象外。
- e2e では `VK_TERMINALS_E2E=1` の非パッケージ版に限り、`VK_TERMINALS_E2E_GITHUB_REACHABILITY` で到達確認結果を固定できる。配布版ではこの上書きを読まない。

- **API を分けた理由:** `POST /api/new-pane` / `POST /api/restart-agent` は知らない項目を黙って無視する。確認専用の指定（`dryRun` など）をそこへ足すと、旧版の VK Terminals に送ったとき、確認のつもりが本当にペインを作り、再起動では実行中の AI を止めてしまう。別の API なら旧版は `404` を返すだけなので、呼び出し側は「未対応」と安全に判断できる。実際の起動の成功応答には値を足さず、到達確認に失敗した `503` だけ `githubReachability` を返す。
- **同じ関数から作る:** 値は `utils/codexTaskPolicy.js` の `buildCodexPolicyContext` が組み立てる。事前確認（`prepareCodexTaskPolicyHome` の `dryRun`）も実際の準備も、この1つの関数から作り、親へ固定して渡す `TMPDIR`（`resolveParentTmpdir`）とメンバー起動の可否（`memberAllowed`）は `dryRun` の判定より前で決める。そのため事前確認でも、`codex` が見つからない・`cwd` が書き込み先の配下にある配置では `member-io` の行が出ない。
- **「実際の起動と同じ値」の定義:**
  - `tmpdir` は完全一致（実際の起動コマンドに入る `TMPDIR='…'` と同じ）。
  - `effectiveWritableRoots` は、実際の起動で書き込める各フォルダ（生成した `config.toml` の `writable_roots` の各値、作業フォルダ、`/tmp`、`TMPDIR`、固定入口が書き込むリポジトリのルートと Git 管理領域）が、一覧のどれかの配下に入っていること。専用 `CODEX_HOME`（場所は返さない。`~/.vk-terminals/` 配下で VK Terminals が管理する）は含めない。メンバーの入出力フォルダは起動ごとの乱数の名前で作られ事前には確定しないため、親フォルダ（`~/.vk-terminals/codex-task-io`）を `scope: "child-created-at-launch"` で返し、実際のフォルダはその配下に入る。
  - 比較は実パス同士で行う（`/tmp` は macOS では `/private/tmp`）。
- **固定入口の書き込み先:** rules の許可で sandbox の外で動くランチャーは、sandbox の種別によらず、拘束したリポジトリの実ルート（`git add` / `git commit`・`prepare worktree` の `<ルート>/.codex/worktrees`）と Git 管理領域（common-dir。linked worktree なら元のクローンの共通 `.git`）へ書き込む。そのため `task-ops-repository` / `task-ops-git-dir` として常に一覧へ入れる。クローン本体を cwd にする workspace-write 起動では Codex 自身にも `.codex/worktrees` だけを追加し、`.codex` 直下は保護したままにする。worktree を cwd にする adopt の流れでは追加しない。通常のクローンでは common-dir がルートの配下になるが、形を固定するため重複していても 2 行とも出す（`tests/codexTaskPolicy.test.js` で固定）。
- **read-only の扱い:** Codex 0.162.1 の `codex sandbox` で、`sandbox_mode = "read-only"` のシェルは作業フォルダ・`/tmp`・`sandbox_workspace_write.writable_roots` のどれにも書き込めない（`Operation not permitted`）ことを確認した。`workspace-write` では 3 つとも書き込める。この実挙動に合わせ、`read-only` では `workspace` / `tmp` / `tmpdir` / `handoff` の行を外し、固定入口の 2 行とメンバー起動が有効なときの `member-io` は残す。
- **秘密情報:** 応答は許可した項目から明示的に組み立てる（入力のオブジェクトを丸ごと展開しない）。専用 `CODEX_HOME` の場所、`auth.json`・`gh` の認証情報の場所や中身、Git の名前とメール、環境変数、信頼しないプロジェクトの一覧は返さない（`tests/codexTaskPolicy.test.js` で項目名と値を照合）。
- **副作用:** 専用フォルダと入出力フォルダは作らない。引き継ぎ先とポリシー用の親フォルダ（`~/.vk-terminals/codex-task-policy/<preset>/`）は、従来の事前確認と同じく無ければ作る。
- **エラー:** `codexPolicy` 無し・`engine` が `codex` 以外・`cwd` 無しは `400`、ポリシーを用意できなければ `503 {"error":"codex task policy unavailable: <理由>"}`。

## 新規作成と再起動で同じ実効ポリシーにする

新規ペイン作成（`terminal:create`）と再起動（`restart-agent`）は、どちらも `resolveCodexTaskPolicyLaunchOptions` を通して「検証 → 専用フォルダの用意 → 起動オプションへの変換」を行い、拘束するリポジトリも同じ関数で `cwd` から決める。専用フォルダは起動のたびに固定内容で新規に作るので、再起動を繰り返しても権限は広がらず、失われもしない（会話の履歴は起動ごとの専用フォルダに残り、再起動後の Codex には引き継がれない）。
再起動のリクエストに `codexPolicy` を付けなかった場合は、前回のポリシーを引き継がず、ポリシー無しの Codex として起動する。ポリシーを維持したい呼び出し側は、再起動のたびに同じ `codexPolicy` を送ること。

## 利用者個人の設定との関係

- 個人の `config.toml` は読まず、変更もしない（テストで内容のハッシュ不変を確認）。
- 専用 `CODEX_HOME` を使うため、個人設定の `model` なども効かない。モデルは `model` で指定する。
- 会話の履歴は起動ごとの専用フォルダ側に保存されるため、個人の `codex resume` 一覧には出ない。

## 既知の制約

- 管理者配布の設定（managed config / requirements）は Codex 自体が最優先で適用する。VK Terminals からは無効化できない（制限を強める方向にしか働かない）。
- VK Terminals と vk-orchestrator が別マシンでも、専用フォルダは「実際に Codex を起動する側」の VK Terminals が生成するため、同じポリシーが適用される。
- VK Terminals 本体の環境に `CODEX_SANDBOX` が残っていると（本体をサンドボックスの中のシェルから起動した場合など）、`shell_environment_policy.inherit = "all"` によってサンドボックスの外のコマンドにも渡る。その結果、入口を正しく呼んでも終了コード `78` で止まる。これは安全側の誤りなので、その場合は VK Terminals 本体をサンドボックスの外から起動し直す。
- rules の `allow` が sandbox の外で動く挙動は Codex の仕様に依存する。この環境（Codex 0.163.0）で、引用符を付けず単独でランチャーを呼ぶ場合は `CODEX_SANDBOX` が未設定になり、引用符付き・`cd ... &&`・パイプ付きでは `CODEX_SANDBOX=seatbelt` になることを確認した。`codex execpolicy check` は `zsh -lc "…"` のスクリプトを内部のコマンドへ分解しないため、引用符などによる呼び方の不一致はこの確認では検出できない。入口の引数・拘束・環境の検証は `tests/codexTaskOps.test.js`、ランチャーを実際に起動する検証は `tests/codexTaskPolicy.test.js` で行う。
- Git LFS のようにリポジトリ内の設定で外部コマンドを起動する filter を使うリポジトリでは、入口を使えない（起動自体は拒否される）。
- 実行ファイルの探索先に含まれない場所（独自のインストール先）の `node` / `git` は、アプリ自身の `PATH` に絶対パスで含まれていて検証を通れば使える。通らなければ起動を拒否する。実際の GUI での標準工程の通しの確認は vk-orchestrator#592 の手順で行う。

### メンバーの作業状態とブランチ復帰（issue #544）

`member start` の呼び出し位置（cwd）の実パスが子の起動 cwd（親の起動位置）と一致するときだけ、その worktree を、ロックを作らない `--no-optional-locks` で記録する。専用 worktree の直下で検証した管理ディレクトリと実パスを、保護された実行の記録フォルダに保存し、その値に固定して読み取る。不一致の場合は記録・照合・自動復帰を行わず、状態は `unavailable`、復帰理由は、read-only メンバーの場合を除き `automatic-restore-failed: working-directory-mismatch` とする。管理外・読取失敗は `WORKTREE_BEFORE_STATE=unavailable` とし、メンバー起動は継続する。

監督プロセスが子の終了後、結果を公開してから、`exit` を書く前に一度だけ復帰を試す。Git の各実行は1.5秒、自動復帰全体は10秒を上限とし、時間切れは理由として記録する。起動前の記録は Git 1回1.5秒・全体5秒を上限とし、変更ファイルの多い作業ツリーなどで時間切れになると `unavailable` となり自動復帰しない。

監督には親が固定した binding・子の起動 cwd・起動前記録を payload で渡し、子の環境変数・設定を実行先の指定に使わない。復帰先は起動前のブランチのみとし、手動の reattach と同じ検査・OS 制限を使う。起動前から detached、read-only メンバー、read-only の親では復帰しない。条件不成立なら変更を加えず、自動復帰の失敗理由を記録する。status 自体は復帰を実行しない。

`member status` は既存キーの後に `WORKTREE_BEFORE_*`、`WORKTREE_AFTER_CHILD_*`（復帰前）、`WORKTREE_AFTER_*`（復帰後）を追加する。各組の `STATE=recorded|unavailable`、`BRANCH`（detached の場合は `detached`）、`HEAD`、`DIRTY`、`CHANGES`（状態・内容の SHA-256。内容の読み取りは合計16 MiBまでとし、`complete:` / `limited:` で記録の精度を示す）と、`WORKTREE_CHANGED=true|false|unknown`、`BRANCH_RESTORE=restored|not-restored`、`BRANCH_RESTORE_REASON` を返す。変更のファイル名・内容は公開しない。復帰結果の記録失敗は `automatic-restore-record-failed` となり、自動処理の失敗として扱う。

操作一覧のうち、手順にまだ採用されていない追加操作は `launcherOnlyOperations` に記録する。`source: null` と未採用の理由を明記し、出典行を捏造しない。引数検証は照合テストで確認し、手順採用後に実在する出典付きで `requiredOperations` へ移す。


## 保護されたスキル配布先の同期（issue #557）

固定入口の `protected-sync .agents/skills/vk-orchestrator-helper/SKILL.md` は、
`vektor-inc/vk-orchestrator` の `src/help/helper-skill.md` のバイト列をそのまま配布先にコピーする。
対応表は VK Terminals の配布コードに固定され、設定・環境変数・作業ブランチから変更できない。
`.git/`・`.codex/` や他の配布先は指定できない。リポジトリ内のスクリプトや `npm run sync:helper` は実行しない。

親と実装担当メンバーの固定入口で利用できる。読み取り専用メンバーは `--ignore-rules` で入口を持たない。
実行場所は拘束先の登録済み worktree のトップに限る。通常の clone 本体も登録済み worktree として扱い、
linked worktree は既存の common-dir と逆参照検査も通す。
生成元・配布先のリンク、通常ファイルでないもの、ハードリンク、途中のフォルダのリンク、
未解決の index エントリ、未追跡の配布先、256 KiB を超える生成元は書き込み前に拒否する。
内容はメモリに固定し、同じ親フォルダ内の一時ファイルへ書いて rename し、読み戻してバイト一致を確認する。
一時ファイルは失敗時も削除する。

Node の書き込み自体も OS 制限内で実行する。macOS は既存の `sandbox-exec` を使い、
検証済み worktree のトップと対応表の固定相対パスから作った親フォルダだけを許可する。
許可先の作成に `realpath` は使わず、OS が書き込み時の実パスを判定する。
macOS の生成元は固定コードだけを動かす短命の子で読み取る。
子の開始時に、Git 検証前後で保持した worktree トップの dev/ino を照合する。
固定相対パスの各フォルダを `O_NOFOLLOW | O_DIRECTORY` で開き、`fstat` で確認してから移動する。
移動後の `stat('.')` と開いた記述子の dev/ino が一致した場合だけ次の段へ進む。
最後の相対名を `O_NOFOLLOW` で開き、通常ファイル・リンク数 1・サイズ上限を確認して読む。
入口のプロセスは作業フォルダを変えず、子が返したバイト列をメモリに固定する。
Linux は信頼検証した絶対パス `/usr/bin/bwrap`（root 所有・他者書き込み不可）だけを使う。
検証済み worktree のトップを開き、生成元・配布先の各要素を
`/proc/self/fd/<親fd>/<名前>` と `O_NOFOLLOW` で一段ずつ開く。
フォルダには `O_DIRECTORY` も指定し、通常ファイル・ハードリンクの判定も `fstat` で行う。
配布先の親の記述子を stdio 3 に固定し、sandbox の tmpfs 上に用意した
`/run/vk-protected-sync/target0` へ `--bind-fd` で割り当てる。
子はこの固定パスから親の記述子を開き、dev/ino を照合して書き込む。
リポジトリのパスを再解決して書き込み先を決めることはない。記述子は終了時に閉じる。
`--bind-fd` のないバージョン（公式 0.8.0 を含む）は利用不可として実行しない。
ファイルシステム全体は読み取り専用にし、ネットワークも分離する。
OS 未対応、ツールの欠落・信頼検証失敗・名前空間の起動失敗では
`task command rejected: write-restricted execution is not available` として止める。制限なしの代替実行はしない。
既存の `prepare worktree` などの Linux 対応は含まない。
同期後の `git add <配布先>`・`git commit -m <本文>`・`git push <作業ブランチ>` は既存の固定入口を使う。

`GET /api/codex-task-capabilities` は既存の API 認証規則に従う読み取り専用の能力照会。
`capabilities.protectedSync` に `available`、`reason`（利用可能なら null）、
`targets`（`repo`・`source`・`target` の一覧）を返す。
実行と同じ判定関数で Git 2.46 以上・Git と Node の信頼検証、および root 所有の固定フォルダで OS 制限下の起動を確認する。照会は書き込みや一時フォルダの作成を行わない。
照会時の Git と Node はランチャーと共通の候補（Volta・mise・アプリの PATH を含む）から信頼検証して選び、実行時はランチャーが拘束した Git を使う。
API は起動時のメモリ上のコードを別プロセスで実行し、同時照会だけをまとめる。失敗の結果は保持しない。ループバック接続は既存の認証規則により認証不要。
親が read-only の入口からの同期は拒否する。

Linux の検証は `npm run test:protected-sync:linux` で Docker 内に公式 0.8.0・Debian 0.8.0 backport・0.12.0 をビルドして実行する。
公式 0.8.0 は未対応として拒否されることを検証し、Debian backport と 0.12.0 は OS 制限を通る正常系も検証する。
コンテナは一般ユーザーで実行し、bubblewrap の起動に必要な security-opt を個別に指定する。
ホストの node_modules はマウントしない。ワークフローは PR の `run-ci` ラベル付与と手動実行だけで起動する。
`node scripts/protected-sync-mutations.js` は隔離コピーで各防御を取り除き、テストが失敗することを確認する。
Linux の記述子固定のミューテーションは Linux 上で実行する。
階層の検査・open・fstat の区切りを固定したテストも実行する。
連続交換の実機テストは `VK_PROTECTED_SYNC_RACE_ATTEMPTS=150 node --test tests/protectedSync.test.js` で実行できる（C コンパイラが必要）。
Linux スクリプトではこの実機テストも実行し、通常の `npm test` では省略する。
呼び出し側は 404 または項目が無い場合を未対応として扱う。

### protected-sync の Linux 要件

Linux は bubblewrap の `--bind-fd` が必須です。公式 0.8.0 は未対応で、同機能を backport した Debian 0.8 系または対応する新しい版が必要です。Git は 2.46 以上が必要なため、Ubuntu 24.04 の標準 Git 2.43 では利用できません。能力照会は root 所有の固定フォルダで起動だけを確認し、ファイルを書き込みません。


## 別のペインへ依頼する（issue #510）

`vk-task-ops pane send <ペイン番号> <本文ファイル>` で、開いている別の Claude Code / Codex ペインへ依頼できます。タスクに紐づかない手動ペインも対象です。番号はヘッダーの「ペイン 6」の `6`。本文ファイルは起動時の作業フォルダ内の相対パス、UTF-8・8KiB・4000文字以内です。引用符・追加フラグ・パイプ・`cd`・リダイレクトは付けません。

送信元番号はランチャーの `VK_TASK_PANE_SOURCE` に固定します。専用の送信資格情報は `pane send` だけに使え、通常 API の権限を持ちません。子の `member start` にはペイン送信資格情報を渡しません。本体が専用 IPC で xterm の現在画面・セル属性・bracketed paste mode と同時点の画面識別値を問い合わせ、入力欄・処理中・確認待ち・直近の出力・画面世代を確認し、不明な画面では送信しません。本文には本体が外部ペインからの依頼であることと依頼 ID を付け、乱数 ID 付き区切りと全行の字下げで本文を示します。本文表示は期限付きで再確認します。送信結果は本文を含めず main のログに記録します。制限付き Codex が別ペインの AI を動かせる残余リスクがあるため、受信側は利用者の意図を確認します。資格情報は起動成功時だけ差し替え、専用待受の失敗時は送信機能だけ無効にします。

stdout は JSON の `delivered`（終了コード0）、`unconfirmed` / `not-sent`（終了コード2）。`unconfirmed` は本文が入力欄にあるが Enter を送っていない場合も含みます。`not-sent` は何も送っていません。message を利用者に伝え、指示があるまで再試行しません。`delivered` でも相手が対応したかは分かりません。`unconfirmed` は送り直さず送信先の画面を確認します。入力欄の判定と折り畳み表示の限界、安全な本文読み取り、理由コードの詳細は [ペイン送信の仕様](specification-pane-send.md) を参照してください。
