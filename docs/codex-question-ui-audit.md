# Codex 質問 UI の判定棚卸し（#784）

基準は openai/codex のタグ `rust-v0.178.0`。ソースをタグのアーカイブから取得し、質問の描画・入力欄・履歴・状態表示を確認した。外部ソースは描画の事実を調べるためだけに参照した。

## 描画系統

### request_user_input

`bottom_pane/request_user_input/mod.rs:603–693` の `footer_tips` / `wrap_footer_tips`、`render.rs`、`layout.rs`。

- 見出しは `Question N/M (K unanswered)`、自動解決時は ` · auto-resolves in …` が続く。
- 本体は Markdown の質問、番号付き選択肢（説明・URLは折り返す）、選択肢付きの `Add notes` と下書き、選択肢なしの `Type your answer (optional)` と自由入力。選択中は `›`。選択肢が収まらない場合は一部だけを表示し `option N/M` を追加。
- 全フッター部品は `option N/M`、`tab to add notes`、`tab or esc to clear notes`、`enter to submit answer`、`enter to submit all`、`←/→ to navigate questions`、`⌃p / ⌃n change question`、`esc to interrupt`。メモ入力中は esc 案内が省かれる場合がある。キーは設定で変更できる。
- 区切りは ` | `。`footer_hint.rs:201` の `wrap_hint_rows` は部品間で折り返し、行数上限はない。幅を超える部品は `render.rs` で単語境界の `…` に省略。高さ不足で本体・選択肢・案内が欠ける。
- `Submit with unanswered questions?` は未回答送信の確認画面。U8 は「記録のみの指摘」のため今回は保持対象に追加しない。

### async_questions

`bottom_pane/async_questions/mod.rs:125–130`、`render.rs:121–185`、`layout.rs`。旧画面ではなく現役のインライン質問。

- 複数問の進捗は `N of M`。単問では省かれる。質問タイトルは Markdown で折り返す。
- 本体は番号付き選択肢・深く字下げした説明・`Other`（名前付き Other を含む）・その場で編集する下書き、選択肢なしの `Type your answer`。履歴検索の案内、Vim モードも入力欄に表示される。
- 全フッター部品は `enter submit`、`⌃] skip`、`option N/M`、`⇧→ main prompt`（先頭）、`⇧→ prev question`（2問目以降）、`⇧← next question`（次問あり）、`⇧← queued messages`（最終問で送信待ちあり）。キー設定の上書き、inline flash（例 `Scroll to read the entire option`）もある。
- 区切りは空白3個。部品単位で2行・3行以上に折り返す。幅超過の部品は `…`。高さが足りないと選択肢をスクロールし `option N/M` を出す。質問・進捗・入力・フッター自体も切れる。

### 折りたたみとメイン入力欄

`bottom_pane/questions.rs:66–93` が `  ? N question(s)` と任意のカウントダウン、次行に `    ⇧← to answer` を描く。キーバインド未設定なら後者は出ない。`bottom_pane/mod.rs:2780–2860` が queued follow-up のプレビューの下、メイン入力欄の上に置く。展開中はメイン入力欄が質問エディターに置き換わる。

`chat_composer.rs:4675–5005`、`chat_composer/status_surface.rs`、`footer.rs`、`chat_composer/warning_notice.rs` が入力欄周辺を描く。

- `›` の行と、2桁分の字下げから始まる下書きの続き。空行を挟む場合もある。
- 状態行はモデル名（GPT- 接頭辞に限定されない）・推論設定・作業フォルダ・会話名など。会話名・パス・モデル行は幅に応じて折り返し／省略。設定可能な状態行は文言を列挙できない。
- `Plan mode (⇧tab to cycle)`、ショートカット案内、`tab to queue message`、context の残量だけの案内、履歴検索や入力モードの案内。幅・入力中か・処理中かによって一部を隠す／短縮／右寄せする。
- 警告は `⚠ N warnings · … to view`、短縮版 `⚠ N · …`、件数だけの `⚠ N`。幅不足や操作案内優先時には省かれる。
- `footer.rs` の `inset_footer_hint_area` も2桁の左余白を作る。固定文言ではなく字下げを使って入力欄の後続行を認識する。
- 状態表示の再開行は `status_indicator_widget.rs` による先頭の動作印と経過時間。詳細は字下げされた `  └ ` と続き行。本文の `•`・`◦`・`▸`、詳細の `└`、コード引用の終端は下書きにも現れるため、記号だけでは拒否しない。字下げのない本文や後続の本物の入力欄との構造で判定する。

### 履歴とその他の確認

`history_cell/async_questions.rs` は質問タイトルを `? ` と Markdown の選択肢で履歴に残す。`history_cell/request_user_input.rs` は回答済み／中断済み結果を描く。どちらも専用操作フッターを持たず、保持の根拠にしない。承認画面（`approval_overlay.rs` / `pending_thread_approvals.rs` 等）は権限承認であり質問UIではない。今回の質問保持を拡張しない。

## 系統 × 利用者状態（第4回・実装前の定義）

45ます = 受理36・拒否3・対象外6。十分な幅と高さ、既定キーを前提にする。対象外は質問エディターの plain_text がシェル実行・補完を無効にする4ますと、折りたたみ側に選択肢・メモ欄がない2ます。`!` 自体を回答文に書くことは禁止されない。

| 利用者状態 | request_user_input | async_questions | 折りたたみ |
|---|---|---|---|
| 何も書いていない | 受理 | 受理 | 受理 |
| 1行の書きかけ | 受理 | 受理 | 受理 |
| 複数行の書きかけ | 受理 | 受理 | 受理 |
| 箇条書き | 受理 | 受理 | 受理 |
| コード引用 | 受理 | 受理 | 受理 |
| 番号付きの行 | 受理 | 受理 | 受理 |
| フッターに似た文 | 受理 | 受理 | 受理 |
| 折りたたみ案内に似た文 | 受理 | 受理 | 受理 |
| 選択肢を選択 | 受理 | 受理 | 対象外: メイン入力欄は選択肢なし |
| メモ・Otherを書きかけ | 受理 | 受理 | 対象外: メイン入力欄はメモ欄なし |
| シェル入力 ! | 対象外: plain_textで無効 | 対象外: plain_textで無効 | 受理 |
| Vimモード | 受理 | 受理 | 受理 |
| 履歴検索 | 受理 | 受理 | 受理 |
| 補完一覧 | 対象外: plain_textで無効 | 対象外: plain_textで無効 | 受理 |
| 回答完了して通常入力欄 | 拒否 | 拒否 | 拒否 |

描画根拠（全て rust-v0.178.0 の codex-rs/tui/src）:

- request_user_input/mod.rs:199–212 の plain_text、603–693 のフッター、render.rs の見出しと入力欄: 編集しても見出し・フッターは残る。
- async_questions/mod.rs:88–100 の plain_text、render.rs:50–99,121–185 と chat_composer/inline_input.rs:167–220: 下書きで Type your answer が消えても submit・skip・main prompt/prev question は残る。履歴検索・Vimの表示はフッターの上。
- questions.rs:66–93 と bottom_pane/mod.rs:2810–2855: 折りたたみ案内の下にメイン入力欄。補完中も案内を残して AboveComposer を使う。
- chat_composer.rs:4680–4735,4880–5005 と effort_ignition.rs:105–109: シェル入力は !、Ultra は »、通常は ›。継続行は字下げされ、下書き内容を記号で区別できない。補完の候補は入力欄の上、command_popup の選択行は ›、他行は字下げされる。status_surface.rs と footer.rs はVim・履歴検索を入力欄周辺に描く。

受理・拒否39ますは tests/fixtures/codexQuestionStates.js に同じ名前で定義し、既存の判定・renderer経路へ渡し、受理は静止解除も通す。複数行は箇条書き・コード引用・番号・専用フッター・質問案内に似た文字列を別ますに分ける。終了後は根拠だけが消えた画面を使い、1分後も解除されたままを確かめる。

## 受理定義と公式との差

- request_user_input の既存の文法・省略判定を維持する。
- async_questions は末尾の連続行を空白3個以上で分解し、全部品が既知で、`enter submit` と `⌃] skip` の両方が必要。本体は `N of M`、番号付き選択肢2個以上、`option N/M` と選択肢1個以上、`Type your answer`、またはフッターの `⇧→ main prompt` / `⇧→ prev question` のいずれか。
- 折りたたみ案内後は空行か、`›` の入力欄と、空行・2文字以上字下げした続き行だけを認める。常設案内の文言は限定しない。現在画面の範囲で見るため長い下書きでも15行制限を設けない。記号による拒否はせず、引用案内が上にあれば最後の一致を使う。シェル入力 `!` と Ultra の `»` も入力欄として認め、補完候補の字下げ行・選択行を許す。
- 根拠は折りたたみ案内そのもの、または展開中のフッター全体。常設の最終行だけを根拠にしない。通常と管理ペインの構造判定で同じ根拠を返す。
- 公式は任意キー、操作中の flash、高さ不足、極小幅も描く。識別可能な送信操作と本体を要求するため、これらをすべては受理しない。引用された本文の誤保持を避けるための差。async_questions の省略部品は許さない。U8 以外の LOW 指摘も今回変更しない。

## 受理・拒否と状態遷移の表

前回87件のうち指定8件のみ拒否から受理へ変更し、受理49・拒否38件。状態表39件と追加回帰5件を加え、合計131件（受理88・拒否43件）。以下の全行が `tests/fixtures/codexQuestionScreens.js` のテストデータであり、通常判定と実際の `checkWaiting` の非静止評価を通す。受理全件について「質問表示 → 通常入力欄へ戻って静止 → 1分後も静止」を通し、利用者入力も追加の文字出力も不要で解除されることを検証する。組み合わせは単体テストで検証できるため E2E は追加しない。

| ケース | 現在画面 | 期待結果 |
|---|---|---|
| 保存済み実画面 | 受理 | 保持 |
| 折りたたまれた質問 | 受理 | 保持 |
| 質問とメイン入力欄 | 受理 | 保持 |
| 回答欄の操作フッター | 受理 | 保持 |
| 回答欄の末尾空行 | 受理 | 保持 |
| 処理中の本文: Continue? [y/N] | 拒否 | 解除 |
| 処理中の本文: Press Enter to continue | 拒否 | 解除 |
| 処理中の本文: Yes, allow | 拒否 | 解除 |
| 処理中の本文: Allow once | 拒否 | 解除 |
| 処理中の本文: Esc to cancel | 拒否 | 解除 |
| 次の依頼の入力後に前の説明が残る | 拒否 | 解除 |
| 引用された質問案内 | 拒否 | 解除 |
| コード内の質問案内 | 拒否 | 解除 |
| 引用されたフッター | 拒否 | 解除 |
| コード内の質問画面 | 拒否 | 解除 |
| フッター後に処理中の出力 | 拒否 | 解除 |
| 選択肢のないフッター | 受理 | 保持 |
| 選択肢とフッターの間に本文 | 受理 | 保持 |
| 案内のない質問数だけ | 拒否 | 解除 |
| 質問数のない操作案内だけ | 拒否 | 解除 |
| 公式: long_option_text | 受理 | 保持 |
| 公式: multi_question_first | 受理 | 保持 |
| 公式: multi_question_last | 受理 | 保持 |
| 公式: options_notes_visible | 受理 | 保持 |
| 公式: footer_wrap | 受理 | 保持 |
| 公式: hidden_options_footer | 受理 | 保持 |
| 公式: auto_resolution_countdown | 受理 | 保持 |
| 公式: freeform | 受理 | 保持 |
| 画面上端にチルダ引用の終了行だけ残る | 受理 | 保持 |
| 画面上端にコード引用の終了行だけ残る | 受理 | 保持 |
| 見出しなしで説明が折り返す選択肢 | 受理 | 保持 |
| 旧フッターでも説明の折り返しを許す | 受理 | 保持 |
| 3行のフッター | 受理 | 保持 |
| 5行のフッター | 受理 | 保持 |
| 案内部品の省略 | 受理 | 保持 |
| 送信部品の省略は見出しを要求 | 受理 | 保持 |
| 作業継続宣言後の質問 | 受理 | 保持 |
| 回答後に残った選択肢 | 拒否 | 解除 |
| 公式フッターの後で処理再開 | 拒否 | 解除 |
| 折りたたみの後で処理再開 | 拒否 | 解除 |
| 折りたたみの後で回答済み | 拒否 | 解除 |
| 折りたたみをチルダで引用 | 拒否 | 解除 |
| 公式質問全体をコード引用 | 拒否 | 解除 |
| 公式質問全体を引用符で引用 | 拒否 | 解除 |
| 選択肢だけを引用した本文 | 拒否 | 解除 |
| フッターだけを引用した本文 | 拒否 | 解除 |
| 送信なしのフッター | 拒否 | 解除 |
| 未知のフッター部品 | 拒否 | 解除 |
| 既知部品と異なる省略 | 拒否 | 解除 |
| 見出しなしの送信省略 | 拒否 | 解除 |
| 省略で部品を識別不能 | 拒否 | 解除 |
| 選択肢より浅い本文行 | 拒否 | 解除 |
| 公式 async: question_inline_history_search | 受理 | 保持 |
| 公式 async: question_multiline | 受理 | 保持 |
| 公式 async: question_named_other | 受理 | 保持 |
| 公式 async: question_wrapped_named_option | 受理 | 保持 |
| 公式 async: question_wrapped_other | 受理 | 保持 |
| 公式 async: question_wrapped_selected_option | 受理 | 保持 |
| 公式 async: question_wrapped_url | 受理 | 保持 |
| 公式 async: question_capped_other | 受理 | 保持 |
| 非同期の追加移動: ⇧← next question | 受理 | 保持 |
| 非同期の追加移動: ⇧← queued messages | 受理 | 保持 |
| 非同期の3行フッター | 受理 | 保持 |
| 非同期の不完全な文法: enter submit | 拒否 | 解除 |
| 非同期の不完全な文法: ⌃] skip | 拒否 | 解除 |
| 非同期の不完全な文法: enter submit   ⌃] skip   unknown | 拒否 | 解除 |
| 非同期の不完全な文法: enter submit ⌃] skip ⇧→ main prompt | 拒否 | 解除 |
| 折りたたみと保存済み入力欄: codex-short-request-80 | 受理 | 保持 |
| 折りたたみと保存済み入力欄: codex-784-hidden-hints | 受理 | 保持 |
| 折りたたみと保存済み入力欄: codex-short-request-plan | 受理 | 保持 |
| 折りたたみと入力欄の字下げ: › draft /   continued draft /   another line /   custom-model medium /   conversation name /     wrapped name | 受理 | 保持 |
| 折りたたみと入力欄の字下げ: › draft /   continued draft /   tab to queue message | 受理 | 保持 |
| 折りたたみと入力欄の字下げ: › Ask Codex /   100% context left | 受理 | 保持 |
| 折りたたみと入力欄の字下げ: › Ask Codex /   ⚠ 5 warnings | 受理 | 保持 |
| 折りたたみと入力欄の字下げ: › Ask Codex /   Plan mode (⇧tab to cycle) | 受理 | 保持 |
| 入力欄後の本文・引用終端: • Continuing | 拒否 | 解除 |
| 入力欄後の本文・引用終端: ◦ Working (1s • esc to interrupt) | 拒否 | 解除 |
| 入力欄後の本文・引用終端: ▸ resumed | 拒否 | 解除 |
| 入力欄後の本文・引用終端: ``` | 拒否 | 解除 |
| 入力欄後の本文・引用終端: ~~~ | 拒否 | 解除 |
| 入力欄後の本文・引用終端:   └ running details | 受理 | 保持 |
| 入力欄後の本文・引用終端:   • Continuing | 受理 | 保持 |
| 入力欄後の本文・引用終端:   ◦ Working (1s • esc to interrupt) | 受理 | 保持 |
| 入力欄後の本文・引用終端:   ▸ resumed | 受理 | 保持 |
| 入力欄後の本文・引用終端:   ``` | 受理 | 保持 |
| 入力欄後の本文・引用終端:   ~~~ | 受理 | 保持 |
| 入力欄後の本文・引用終端:  unindented continuation | 拒否 | 解除 |

既存表87件: 受理49件・拒否38件。状態表と追加回帰を含む全131件: 受理88件・拒否43件。受理88件の終了後の解除も確認。

## 前回（9448ad9）の公式記録の全件照合

両ディレクトリの `.snap` 全33ファイルを実際の `selectWaitingBuffer` に渡した。複合記録 `question_options_width_boundary` は full と clipped に分けたため34単位。request_user_input は17件中13件受理・4件拒否、async_questions は17単位中9件受理・8件拒否。合計22件受理・12件拒否。うち半角濁点の1件は画面ではなく切り詰め関数の診断出力を含む記録。必要な代表画面のみ fixture に転記し、全記録自体は複製しない。

| 系統 | 記録名（.snap） | 結果・理由 |
|---|---|---|
| request_user_input | request_user_input_halfwidth_sound_marks_truncation.snap  | 拒否: 切り詰め関数の診断記録、質問UIではない |
| request_user_input | request_user_input_auto_resolution_countdown.snap  | 受理 |
| request_user_input | request_user_input_footer_wrap.snap  | 受理 |
| request_user_input | request_user_input_freeform.snap  | 受理 |
| request_user_input | request_user_input_freeform_remapped_interrupt.snap  | 拒否: 任意キー設定は対象外 |
| request_user_input | request_user_input_freeform_remapped_submit.snap  | 拒否: 任意キー設定は対象外 |
| request_user_input | request_user_input_hidden_options_footer.snap  | 受理 |
| request_user_input | request_user_input_long_option_text.snap  | 受理 |
| request_user_input | request_user_input_multi_question_first.snap  | 受理 |
| request_user_input | request_user_input_multi_question_last.snap  | 受理 |
| request_user_input | request_user_input_options.snap  | 受理 |
| request_user_input | request_user_input_options_notes_visible.snap  | 受理 |
| request_user_input | request_user_input_scrolling_options.snap  | 受理 |
| request_user_input | request_user_input_tight_height.snap  | 受理 |
| request_user_input | request_user_input_unanswered_confirmation.snap  | 拒否: U8、記録のみの指摘 |
| request_user_input | request_user_input_wrapped_options.snap  | 受理 |
| request_user_input | request_user_input_wrapped_url.snap  | 受理 |
| async_questions | long_prompt_active_input.snap  | 拒否: 高さ不足／部分描画で質問本体・操作フッターの組が欠ける |
| async_questions | question_capped_other.snap  | 受理 |
| async_questions | question_clipped_choice_rejected.snap  | 拒否: 操作フッターが flash に置換 |
| async_questions | question_clipped_prompt.snap  | 拒否: 高さ不足／部分描画で質問本体・操作フッターの組が欠ける |
| async_questions | question_inline_history_search.snap  | 受理 |
| async_questions | question_multiline.snap  | 受理 |
| async_questions | question_named_other.snap  | 受理 |
| async_questions | question_narrow_other.snap  | 拒否: フッター部品が識別不能に省略 |
| async_questions | question_options_width_boundary.snap full | 受理 |
| async_questions | question_options_width_boundary.snap clipped | 拒否: 高さ不足／部分描画で質問本体・操作フッターの組が欠ける |
| async_questions | question_other_clipped_width_boundary.snap  | 拒否: 高さ不足／部分描画で質問本体・操作フッターの組が欠ける |
| async_questions | question_remapped_choice_footer.snap  | 拒否: 任意キー設定は対象外 |
| async_questions | question_wrapped_named_option.snap  | 受理 |
| async_questions | question_wrapped_other.snap  | 受理 |
| async_questions | question_wrapped_selected_option.snap  | 受理 |
| async_questions | question_wrapped_url.snap  | 受理 |
| async_questions | selected_other_placeholder.snap  | 拒否: 高さ不足／部分描画で質問本体・操作フッターの組が欠ける |

## 同じ原因の全件検索と対応

修正前にリポジトリ全体の JS を `CODEX_QUEUED_QUESTION|hasCodexQuestionUi|enter submit|⇧← to answer|submit answer|waitingOnsetMatch` でまとめて検索した。対象の実装は renderer/waitingState.js に集約され、renderer/app.js が根拠を保存・照合する。

- A8: 固定フッターの判定は2か所。現在画面の保持判定1か所を部品文法に変更。構造判定の汎用選択肢フッター1か所は既存の静止判定互換用として維持する（現在画面の保持は共通の新判定を先に通る）。
- A9: 質問UIの最終行を返すのは2か所（findWaitingMatchDetail と findStructuralWaitingMatch）。両方を共通の質問固有の根拠に変更。app.js の保存・静止時照合・backfill も辿り、常設案内だけを根拠にしないことを状態遷移テストで確認。
- A10/U7: 折りたたみの後続を文言で制限する判定は1か所。字下げに変更。付随する末尾15行制限1か所も長い下書きに対応。構造判定の汎用15行制限は質問以外にも使うため維持。
- 修正後に同じパターンと `legacy|lastIndexOf|at\(-1\)|GPT-` を再検索し、現在画面経路の固定フッター・文言許可リスト・最終行根拠は0件。汎用構造判定の固定フッター1件は上記理由で据え置き。LOW（A4〜A7、U2〜U5、U8）は変更なし。修正案への異論なし。
- 旧HEADを読み込ませた比較では新しい判定表の18件が失敗し、renderer テストでは折りたたみの静止解除を含む21件が失敗した。修正後は関連351テストが合格。
- 変更履歴は未リリースの質問保持修正の補正のため、changelog ルールの未リリース例外に従い追記しない。
- UIの描画・文言は変更していないため design-rules の画面照合は対象外。差分の文字列は判定用・テスト用・文書用のみ。

参照: https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/tui/src/bottom_pane/async_questions/render.rs 、https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/tui/src/bottom_pane/questions.rs

## 第4回の修正・再検索結果

- 受領一覧: A8残り（単問の自由入力中）、A10残り（記号を含む複数行下書き）、A11（上の引用案内が先に一致）。3件とも対応。修正案への異論なし。
- 原因の型は「編集時に消える本文を必須にする」「入力文の記号を処理再開の印と取り違える」「最初の引用を本物とみなす」。修正前後ともリポジトリ全体のJS（修正前64行・修正後69行）を同一の `CODEX_QUEUED_QUESTION|hasCodexQuestionUi|enter submit|⇧← to answer|submit answer|waitingOnsetMatch` で修正前後に検索。該当実装は waitingState.js の共通認識関数1か所に集約。原因箇所3か所を修正し、旧 .exec(tail)・記号拒否・移動案内の無い本文必須判定は0件。汎用の初回検出パターン・構造判定は静止時互換のため変更しない。
- 入力欄の別形という同原因を公式描画まで追い、`!`・`»`・補完候補が通常操作で出ることを確認して同関数内で対応。メイン入力欄で ! を入力、Ultra を選択、/app の補完を開く道筋を回帰に追加。補完後に字下げのない処理出力があれば拒否。
- 既存87画面を旧HEADと修正後の判定に通した差分は指定どおり8件のみ。変更名: 「選択肢のないフッター」「選択肢とフッターの間に本文」、および「入力欄後の本文・引用終端」の `  └ running details`、`  • Continuing`、`  ◦ Working (1s • esc to interrupt)`、`  ▸ resumed`、`  ``` `、`  ~~~`（コード区切りの末尾空白は表記上のもの）。A2の処理中本文5件はすべて拒否を維持。
- 全受理88画面で非静止の保持と、終了後の静止・1分後の解除を検証。E2Eは追加も変更もせず、組み合わせは単体で検証。LOW（A4〜A7、U2〜U5、U8）は据え置き。画面描画の変更はなく、design-rules照合は対象外。

追加した44画面のうち16画面が旧HEADで失敗し、修正後は関連486テストが合格。修正前後の全件再検索でも、原因3か所以外の重複実装は見つからなかった。

## 履歴に残る折りたたみ案内の照合（#784）

入口4種（一般の `findWaitingMatch`、管理ペインの構造判定、renderer の静止評価、非静止評価）と位置3種（現在画面の末尾、返答前の履歴、本文のコード引用）の12ますを `tests/residentWaitingPipeline.test.js` で検証する。末尾の4ますは保持、履歴と引用の8ますは解除。基準は `findCodexQuestionEvidence` を使う現在画面の選択結果とする。

一般パターンと構造判定での案内への直接一致を除き、質問専用の判定を共有する。静止評価では履歴に案内があっても現在画面で点灯根拠を確かめ、消えた質問を保持しない。既存の受理・拒否131件の画面文法は変更しない。履歴に案内を残したまま返答と通常入力欄が続く場合と、案内2行をコード引用した場合が、直接一致の待機から非待機に変わる。画面を丸ごと置き換える従来の解除テストも残す。組み合わせは単体テストで確認できるため、E2E は追加しない。
