// ─── Waiting detection ────────────────────────────────────────────────────────
//
// Node（require）とブラウザ（<script>）の両方から使える UMD 形式（issue #268）。
// renderer は nodeIntegration 無効のため require が無く、index.html が <script> で読む。
// ※ 差分を追いやすいよう、factory の中身は元のインデントのままにしている。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.VKWaitingState = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {

// 「〜を（お）待ちしています / 〜を待っています」で待っている対象の許可リスト。
// ユーザーが差し出すもの（入力・選択・承認など）に限定し、第三者（サブエージェントや
// CI）の成果物を待つ進捗ナレーションと区別する（issue vektor-inc/vk-orchestrator#212）。
//
// なぜこれ以上絞り込まないか（レビューで「回答→ご回答」「返信→ご返信」への絞り込みが
// 提案されたが、意図的に採らなかった）:
//   - 「麗美の回答を待っています」「和田からの返信を待っています」のように、第三者宛ての
//     ナレーションが一部ヒットするのは事実。ただし本機能の判断基準は一貫して
//     「誤検知（うるさい）より見逃し（AI が止まったことに気づけない）のほうが実害が大きい」。
//     ご付きへの絞り込みは、コストを見逃し側へ寄せる変更になる。
//
// 誤検知したときの実害をどう抑えるか（上の判断基準そのものは変えず、解除経路を見直した）:
//   旧実装（vk-orchestrator#212）は「出力が流れている最中の非マッチでのみ解除する」
//   （上限間隔 WAITING_MAX_EVAL_INTERVAL_MS = 5 秒で頭打ち）の一本槍で、静止評価
//   （quiescent = true）では非マッチでも常に現状維持していた。これは「出力が完全に
//   止まっているときは相手も止まっているのだから、バッジが点いたままでも実害は
//   小さい」という前提に立っていた。
//
//   ところが vektor-inc/vk-terminals#352 で、この前提が崩れる実例が見つかった。
//   数秒おきに 1 行だけ出力し続ける無人ペイン（vk-orchestrator 自身の常駐ログ等）は、
//   出力が完全に止まっているわけではないのに、判定のたびに「最後の出力から静止時間
//   （1.5 秒）以上経っている」＝ quiescent = true と評価される。解除の評価
//   （quiescent = false のときだけ）が一度も回ってこないため、誤って点いた
//   「入力待ち」が人が打鍵するまで無期限に張り付いた。「実害は小さい」という前提が
//   成立しない典型例だった。
//
//   そこで、静止評価にも解除経路を追加した（nextWaitingState の onsetStillVisible /
//   findWaitingMatch / containsIgnoringWhitespace）。点灯の根拠になった実際の
//   マッチ文字列（前後に文脈を含めたもの。理由は findWaitingMatch 参照）を記録し、
//   静止評価で非マッチのときに「その文字列が判定バッファ（waitingLines）から消えているか」
//   を空白・改行を無視した包含比較で確かめる。消えていれば解除し、残っていれば
//   現状維持する。
//     - 「消えている」＝疎な出力で 80 行バッファから実際に押し出された（#352 のケース）
//     - 「残っている」＝画面サイズを変えて折り返し位置だけが変わった。文字自体は
//       バッファに残るので誤解除しない（vektor-inc/vk-terminals#91 の再発防止）
//   つまり今回の判断は「見逃しより誤検知の実害を軽くする」という優先順位そのものは
//   変えず、「一度点いた誤検知が自力で消えるまでの時間」を、出力の疎密に関わらず
//   有限にすることを優先した。
//
//   この解除経路の追加は音（ビープ）の鳴り方にも影響する（植草のレビュー）。旧実装は
//   一度点灯したら二度と状態が遷移しなかったため、同じ誤検知でもビープは初回 1 回
//   だけだった。新実装は解除→再点灯を繰り返すたびに waiting が false→true と遷移し
//   直すため、そのたびにビープ対象になる。無人ペインが数分おきに鳴り続けるのは音の
//   面では後退なので、shouldBeepForWaiting に「直前と同じ点灯根拠なら長め
//   （WAITING_BEEP_REPEAT_SUPPRESS_MS）の猶予を使う」判定を追加して緩和した
//   （詳細は shouldBeepForWaiting 周辺のコメント参照）。
//   将来この判断を見直すときは、上のトレードオフが変わったかどうかから検討すること。
const WAITING_TARGET_NOUNS = [
  '入力', '選択', '承認', '回答',
  'ご対応', 'ご確認', 'ご返信', '返信', 'ご連絡', 'ご指示', 'ご判断', 'ご返答', 'お返事',
];
// 前後の否定先読み・後読みは「タスクの状態名として書かれた文脈」を除外する（issue #444）。
//   「タスク #1325 を「承認待ち」から「実行待ち」に変えます」のように、AI が状態名を
//   説明しているだけの文言に反応して、AI が動作中でも「入力待ち」が点灯していた。
//   除外するのは次のいずれかのとき:
//     - 一致箇所の直後が「」」（「承認待ち」）
//     - 直後が「・」「、」+ 別の状態名（〇〇待ち）で、状態名が並んでいる（入力待ち・マージ待ち）
//     - 直前が「〇〇待ち・」「〇〇待ち、」（＋任意の接頭辞「ご」「お」）で、かつ一致箇所そのものが
//       状態名の形（〇〇待ち）のとき。並びの 2 番目以降の項目（入力待ち・承認待ち の「承認待ち」、
//       入力待ち・ご返信待ち の「ご返信待ち」および途中の「返信待ち」）を除外する。
//       「実行待ち、入力をお待ちしています。」のように直前が状態名でも、一致箇所が状態名の形
//       でなければ呼びかけなので除外しない
//     - 直後が「から」「へ」「に変え」「に切り替え」（承認待ちから実行待ちに）
//     - 直後が「の」+「タスク」（承認待ちのタスク）
//       「の状態」「のまま」は除外しない。AI 自身の待機報告（承認待ちの状態です。承認待ちのままです。
//       承認をお願いします）を見逃さないため。冒頭の「誤検知より見逃しのほうが実害が大きい」
//       判断基準に合わせた。状態名を鉤括弧で囲んだ「承認待ち」のままは「」」の除外が効く
//   「、」「・」は状態名が続くときだけ除外する。「回答待ち、よろしくお願いします。」
//   「承認待ち、承認後に進めます。」のようにユーザーへ呼びかける文言は一致のまま残す。
//   「承認をお待ちしています」「回答待ちです」「承認待ちです。」も従来どおり一致する。
//   状態名の候補（STATE_NAME。判定対象の名詞 + 実行・マージ）は 1 か所で定義する。
//   量指定子の入れ子は無く、後読み・先読みとも固定長の選択肢のみなので ReDoS にならない。
//   g / y フラグは付けない（findWaitingMatch が exec を回すため。LOW-1 の回帰防止）。
const WAITING_STATE_NAME = `(?:${[...WAITING_TARGET_NOUNS, '実行', 'マージ'].join('|')})待ち`;
const WAITING_TARGET_NOUNS_PATTERN = new RegExp(
  `(?!(?<=${WAITING_STATE_NAME}[・、][ごお]?)${WAITING_STATE_NAME})`
  + `(?:${WAITING_TARGET_NOUNS.join('|')})(?:を)?(?:お)?待(?:ち|って)`
  + `(?!」|[・、]${WAITING_STATE_NAME}|から|へ|に変え|に切り替え|のタスク)`,
);

const CODEX_QUEUED_QUESTION = /(?:^|\n)[ \t]*\?[ \t]+\d+[ \t]+questions?[^\n]*\n[ \t]*⇧←[ \t]+to[ \t]+answer[ \t]*(?=\n|$)/i;

const WAITING_PATTERNS = [
  /\[y\/N\]/i, /\[Y\/n\]/i, /\(y\/n\)/i,
  /Press Enter/i,
  /Continue\?/i,
  /Do you want to/i,
  /Would you like/i,
  /Proceed\?/i,
  /\? .{1,60}[›>❯]\s*$/m,  // inquirer / Claude Code prompts
  // Claude Code 承認待ちパターン
  /Yes,?\s+allow/i,
  /No,?\s+don['']t allow/i,
  /Allow\s+(once|always|this)/i,
  /\bAllow\b.{0,40}\?/i,
  /Deny\b/i,
  /Yes\s*\/\s*No/i,
  /❯\s*(Yes|No|Allow|Deny)/,
  /›\s*(Yes|No|Allow|Deny)/,
  /\[\s*A\s*\]llow/i,
  /\[\s*D\s*\]eny/i,
  /approve.*\(y\/n\)/i,
  // NOTE: /permission/i は削除 — Claude Code の UI フッター "bypass permissions on" に誤反応するため
  // 日本語の確認待ちパターン（vk-kore など、Claude が確認を求めて中断する場面で出る文言）
  /ご確認(?:を|ください|お願い)/,
  /続行しますか/,
  /進めて(?:よろしい|よい)/,
  /(?:よろしい|いかが)(?:でしょうか|ですか)[。？?]?\s*$/m,
  // マージ待ちパターン（vk-kore の PR 作成後・マージ判断委譲のタイミング）
  /マージ(?:判断|してください|してもよろしい)/,
  /マージ.{0,30}(?:ご判断|お願い|よろしい|お任せ)/,
  // recap / 追加の確認待ち文言（issue #32）。
  // Claude Code が "※ recap: …承認待ちです。…(disable recaps in /config)" のような
  // 振り返りメッセージを最後に挟むケースで、本文末尾が "承認待ち" や "委任します"
  // のような形になる。これらの「次アクションをユーザーに委ねている」言い回しを拾う。
  // 「〜を（お）待ちしています」系（issue vektor-inc/vk-orchestrator#212）。
  //   旧実装は宛先を問わない /(?:お待ち|待って)(?:しています|います|ます)/ を併置していたため、
  //   「和田の修正を待っています。」「CI の完了を待っています。」のような、第三者
  //   （サブエージェント・外部処理）の完了待ちを伝える進捗ナレーションにも反応し、
  //   AI が動作中でも「入力待ち」が点灯していた。
  //   そこで **待つ対象の名詞を許可リスト化** し、ユーザーが差し出すものを待っている
  //   ときだけ一致させる。「修正 / 完了 / 応答」のような第三者の成果物は列挙しない。
  //   接頭辞なしの「指示 / 判断 / 対応」も、他エージェント宛て（例:「司の指示を待っています」）
  //   になり得るため入れず、ご付きの形だけを許可する。
  WAITING_TARGET_NOUNS_PATTERN,
  /(?:いただけ|いただい)たら.{0,30}(?:委任|お願い|進め|実装)/,
  /(?:お任せ|ご判断)(?:します|ください|いただけ)/,
  // AskUserQuestion / 数字選択肢の UI 検知（issue #46）。
  // Claude Code の AskUserQuestion は「❯ 1. … / 2. …」の選択肢と
  // 「Enter to select / ↑/↓ to navigate / Esc to cancel」のフッターが固定で出る。
  // 既存パターンは ASCII `?` と `❯ Yes|No|Allow|Deny` しか拾えず取りこぼしていた。
  /Enter\s+to\s+select/i,
  /[↑↓]\/[↑↓]\s+to\s+navigate/,
  /Esc\s+to\s+cancel/i,
  /❯\s*\d+\.\s/,  // `❯ 1. ラベル` 形式（任意ラベルの数字選択肢）
  // Codex（issue #367。codex-cli 0.147.0 実機確認）の数字選択肢。矢印文字が Claude Code
  // （❯ U+276F）と異なり › （U+203A）で、矢印の直後に番号が続く（例:
  // "› 1. Yes, continue"。信頼確認画面の選択肢）。実機で idle 画面のプレースホルダ
  // （"› Improve documentation in @filename"）や MCP の警告行では誤検知しないことを
  // 確認済み（idle 画面のプレースホルダは番号 "N. " を伴わないため）。
  /›\s*\d+\.\s/,
  // 全角「？」で終わる質問文。AskUserQuestion 以外の TUI / 日本語プロンプト
  // でも全角？で末尾するケースを拾うための補助パターン。
  // Claude Code の AskUserQuestion 自体は上の `Enter to select` フッターで
  // 確定検知できるため、ここは網羅性ではなく **誤検知抑制** を優先して
  // `m` フラグ無しでバッファ全体の末尾にのみアンカーする。
  // `m` を付けると `waitingLines` バッファ（最大 80 行）に残る過去の質問行に
  // 反応して running 中も waiting に張り付くため、その挙動を避ける。
  /[？]\s*$/,
];

// vk-orchestrator 管理ペインでは、AI の地の文にも現れる依頼表現を表示・通知へ使わない。
// TUI 固有の選択記号や定型フッターだけを構造的な待ちとして残す（issue #489）。
// 従来の WAITING_PATTERNS / findWaitingMatch は GET /api/states の互換性のため変更しない。
// 本文中の引用（例: 許可画面（Yes, allow once））で点灯しないよう、許可文言は行頭を確認する。
const STRUCTURAL_WAITING_PATTERNS = [
  /\[y\/N\]/i, /\[Y\/n\]/i, /\(y\/n\)/i,
  /^[ \t]*(?:│[ \t]*)?Press Enter\b/im,
  /\? .{1,60}[›>❯]\s*$/m,
  /^[ \t]*(?:│[ \t]*)?Yes,?[ \t]+allow/im,
  /^[ \t]*(?:│[ \t]*)?No,?[ \t]+don['']t allow/im,
  /^[ \t]*(?:│[ \t]*)?Allow[ \t]+(once|always|this)/im,
  /❯\s*(Yes|No|Allow|Deny)\b/,
  /›\s*(Yes|No|Allow|Deny)\b/,
  /\[\s*A\s*\]llow/i,
  /\[\s*D\s*\]eny/i,
  /approve.*\(y\/n\)/i,
  /Enter\s+to\s+select/i,
  /enter\s+to\s+submit\s+answer/i,
  /[↑↓]\/[↑↓]\s+to\s+navigate/,
  /Esc\s+to\s+cancel/i,
];

// 作業継続中は、本文途中に引用された確認記号で点灯しないよう行末に限定する。
const STRICT_STRUCTURAL_WAITING_PATTERNS = [
  /\[y\/N\][ \t]*$/im, /\[Y\/n\][ \t]*$/im, /\(y\/n\)[ \t]*$/im,
];

// ダイアログは画面下端へ描画される。80 行の履歴全体を探すと、すでに流れた選択肢を
// 現在の待ちと誤認するため、構造的待ちだけは末尾の表示相当範囲へ限定する。
const STRUCTURAL_WAITING_TAIL_LINES = 15;

// 点灯根拠として記録する文字列に含める、一致箇所前後の文脈の文字数（issue #352）。
//
// WAITING_PATTERNS の一致範囲（m[0]）だけを記録すると、パターンによっては
// 極端に短い文字列しか取れない（例: 全角「？」で終わる文への補助パターン
// /[？]\s*$/ は m[0] が「？」1 文字になる）。1 文字だと、後続の無関係な出力に
// 同じ文字が 1 つでも含まれるだけで containsIgnoringWhitespace が「まだ画面にある」
// と判定してしまい、疎な出力ペインでの自動解除（#352 の本題）が実質的に効かなく
// なる。そこで一致箇所の前後に固定文字数の文脈を含めて記録する。
//
// 文脈を広げても vektor-inc/vk-terminals#91（リサイズ再描画）への耐性は失われない。
// リサイズは文字自体を書き換えず折り返し位置だけを変えるため、文脈を含めた文字列も
// 空白・改行を無視した比較なら変わらず一致し続ける。
const WAITING_ONSET_CONTEXT_CHARS = 24;

// WAITING_PATTERNS のいずれかに一致した箇所の詳細を返す（一致しなければ null）。
// findWaitingMatch（文脈込みの文字列）が使う探索ロジック。
//
// 配列順で最初に当たったパターンの最初の一致ではなく、**バッファ内で最も後ろ
// （index が最大）の一致**を採る（安藤の指摘・再レビュー HIGH）。
//   判定バッファ（waitingLines）は 80 行のスクロールバックなので、先頭側には
//   すでに画面から流れ去った古い一致（例: 何行も前に流れた "Press Enter to
//   continue" というログ）が残っていることがある。配列順で最初に見つかった
//   ものを採ると、画面下端の本物のダイアログより先にそちらを返してしまう。
//   古い一致の方が先に押し出されるため、それを点灯根拠として記録すると、
//   本物のダイアログがまだ画面にあるのに押し出しだけで「消えた」と誤判定し、
//   誤って解除してしまう（vektor-inc/vk-terminals#91 の再発。安藤の実測で確認）。
//   最も後ろの一致はバッファの中でライブな画面に最も近く、押し出されるのも
//   最後になるため、この誤解除が起きない。
//   コスト: 全パターンを走査するようになる（短絡できない）が、実測
//   （8000 字の敵対的入力 x50）でも計測誤差の範囲だった（支配項の
//   /approve.*\(y\/n\)/i がどちらの実装でも走るため）。
function findWaitingMatchDetail(cleanBuffer) {
  if (typeof cleanBuffer !== 'string' || cleanBuffer === '') return null;
  const question = findCodexQuestionEvidence(cleanBuffer);
  if (question) return { raw: question, index: cleanBuffer.lastIndexOf(question), buffer: cleanBuffer };
  let best = null;
  for (const pattern of WAITING_PATTERNS) {
    const m = pattern.exec(cleanBuffer);
    if (m && m[0] !== '' && (best === null || m.index > best.index)) {
      best = { raw: m[0], index: m.index, buffer: cleanBuffer };
    }
  }
  return best;
}

function findStructuralWaitingMatch(cleanBuffer, { strict = false } = {}) {
  if (typeof cleanBuffer !== 'string' || cleanBuffer === '') return null;
  const question = findCodexQuestionEvidence(cleanBuffer);
  if (question) return question;
  const tailBuffer = cleanBuffer.split('\n').slice(-STRUCTURAL_WAITING_TAIL_LINES).join('\n');
  let best = null;
  // 作業継続中の本文では文言・記号単独を根拠にせず、確認入力か選択UIの構造を要求する。
  const patterns = strict ? STRICT_STRUCTURAL_WAITING_PATTERNS : STRUCTURAL_WAITING_PATTERNS;
  for (const pattern of patterns) {
    const match = pattern.exec(tailBuffer);
    if (match && match[0] !== '' && (best === null || match.index > best.index)) {
      best = { raw: match[0], index: match.index };
    }
  }
  // Claude Code 固有の `❯` 付き選択肢は、折り返しや枠線が間に入っても検出する。
  // Codex は `›` のためこの経路には入らず、下端の選択肢の塊で厳密に判定する。
  const tailLines = tailBuffer.split('\n');
  const numberedOptionPattern = /^\s*(?:│\s*)?(?:[›❯]\s*)?\d+\.\s+\S/;
  const frameLinePattern = /^[\s╭╮╰╯─│]+$/;
  const footerPartPattern = /^(?:enter\s+to\s+(?:select|confirm|submit\s+answer)|press\s+enter\s+to\s+confirm(?:\s+or\s+esc\s+to\s+cancel)?|esc\s+to\s+(?:cancel|exit|interrupt)|tab\s+to\s+(?:queue|amend)\b|[↑↓](?:\/[↑↓])?\s+to\s+navigate)$/i;
  const isOptionFooter = (line) => {
    const content = line.trim().replace(/^│\s*/, '').replace(/\s*│$/, '').trim();
    if (/^enter[ \t]+submit[ \t]+⌃\][ \t]+skip[ \t]+⇧→[ \t]+main[ \t]+prompt$/i.test(content)) return tailBuffer.trimEnd().endsWith(content);
    return content !== '' && content.split('·').every((part) => footerPartPattern.test(part.trim()));
  };
  if (strict) {
    for (let index = 0; index < tailLines.length; index += 1) {
      const line = tailLines[index];
      if (!isOptionFooter(line) || !/enter|navigate|esc\s+to\s+(?:exit|cancel)/i.test(line)) continue;
      const offset = tailLines.slice(0, index).join('\n').length + (index > 0 ? 1 : 0);
      if (best === null || offset > best.index) best = { raw: line, index: offset };
    }
  }
  const numberedOptions = tailLines.filter((line) => numberedOptionPattern.test(line));
  const selectedClaudeOption = numberedOptions.length >= 2
    ? tailBuffer.match(/^[ \t]*(?:│[ \t]*)?❯[ \t]*\d+\.[ \t]+\S.*$/m)
    : null;
  if (selectedClaudeOption && (best === null || selectedClaudeOption.index > best.index)) {
    best = { raw: selectedClaudeOption[0], index: selectedClaudeOption.index };
  }

  // 下端の塊は、複合フッター・空行・枠線だけを選択肢の後ろに許可する。
  let optionBlockStart = -1;
  let optionBlockCount = 0;
  for (let index = tailLines.length - 1; index >= 0; index -= 1) {
    const line = tailLines[index];
    if (line.trim() === '' || frameLinePattern.test(line) || isOptionFooter(line)) continue;
    let firstOption = index;
    while (firstOption >= 0 && numberedOptionPattern.test(tailLines[firstOption])) firstOption -= 1;
    optionBlockStart = firstOption + 1;
    optionBlockCount = index - firstOption;
    break;
  }
  // 番号だけでは本文の箇条書きと区別できない。選択カーソルか操作フッターを必須にする。
  const hasOptionUi = tailLines.some((line) => /enter|confirm|select|submit|navigate|esc\s+to\s+(?:exit|cancel)/i.test(line) && isOptionFooter(line));
  const hasSelectedOption = tailLines.some((line) => /^[ \t]*(?:│[ \t]*)?[›❯][ \t]*\d+\.[ \t]+\S/.test(line));
  if (optionBlockCount >= 2 && (hasOptionUi || hasSelectedOption)) {
    const raw = tailLines[optionBlockStart];
    const index = tailLines.slice(0, optionBlockStart).join('\n').length + (optionBlockStart > 0 ? 1 : 0);
    if (best === null || index > best.index) best = { raw, index };
  }
  if (!best) return null;
  const start = Math.max(0, best.index - WAITING_ONSET_CONTEXT_CHARS);
  const end = Math.min(tailBuffer.length, best.index + best.raw.length + WAITING_ONSET_CONTEXT_CHARS);
  return tailBuffer.slice(start, end);
}

// 管理ペインでは最新の作業継続宣言より前の確認画面を表示根拠にしない（issue #690）。
// 宣言より後のダイアログは有効にし、外部フラグと API 互換のローカル判定は呼び出し側に残す。
function findManagedStructuralWaitingMatch(cleanBuffer) {
  if (typeof cleanBuffer !== 'string') return null;
  const lines = cleanBuffer.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const status = lines[index].match(/^[ \t]*(?:[●⏺•][ \t]*)?状態[:：][ \t]*(作業継続中|あなたの対応待ち|完了)[ \t]*$/);
    if (!status) continue;
    if (status[1] === '作業継続中') return findStructuralWaitingMatch(lines.slice(index + 1).join('\n'), { strict: true });
    break;
  }
  return findStructuralWaitingMatch(cleanBuffer);
}

// WAITING_PATTERNS のいずれかに一致した箇所を、前後の文脈込みの文字列として返す
// （一致しなければ null）。この関数はどのパターンが一致したかを区別しない
// （呼び出し側が知る必要が無いため）。
//
// 返り値は「正規表現の一致範囲そのもの」ではなく、前後 WAITING_ONSET_CONTEXT_CHARS
// 文字を加えた範囲であることに注意（理由は WAITING_ONSET_CONTEXT_CHARS のコメント
// 参照）。真偽値だけが要る呼び出し（matchesWaiting）はこの差を意識しなくてよい。
//
// バッファ内で最も後ろの一致を返す（findWaitingMatchDetail 参照）ため、通常は
// 画面下端に最も近い最新の根拠になる。ビープ抑制の鍵に使う場合は、この文脈込みの
// 文字列に含まれる可変部分（時刻・ID・カウンタ等の数字）をそのまま比較しないこと
// （app.js 側で数字を潰してから比較する。詳細は checkWaiting のコメント参照）。
function findWaitingMatch(cleanBuffer) {
  const detail = findWaitingMatchDetail(cleanBuffer);
  if (!detail) return null;
  const start = Math.max(0, detail.index - WAITING_ONSET_CONTEXT_CHARS);
  const end = Math.min(detail.buffer.length, detail.index + detail.raw.length + WAITING_ONSET_CONTEXT_CHARS);
  return detail.buffer.slice(start, end);
}

// findWaitingMatch が返す文脈込みの文字列から、可変部分（時刻・termId・カウンタ
// 等の数字）を潰した文字列を返す（issue #352 の再レビュー）。ビープの長期抑制の
// 鍵（shouldBeepForWaiting の onsetMatch）専用。null / 非文字列は null を返す。
//
// なぜ文脈込みの文字列をそのまま鍵にできないか（司の実測で発覚）:
//   vk-orchestrator の常駐ログのように、同じ言い回し（例:「入力待ち」）の前後の
//   文脈（時刻・termId・カウンタ・隣接行）が毎回変わる出力では、文脈込みの文字列は
//   再点灯のたびに毎回違う値になり、shouldBeepForWaiting の「直前と同じ点灯根拠
//   なら長期抑制する」判定が一度も成立しない（実測: termId=5 と termId=9 の 2 行で
//   sameIgnoringWhitespace が false になり、WAITING_BEEP_REPEAT_SUPPRESS_MS が
//   実質無効化されていた）。
//
// なぜ「正規表現の一致範囲そのもの（m[0]）」に丸めるのでもいけないか（安藤の
// 指摘・再レビュー MEDIUM。当初はそちらを採っていたが後退させた）:
//   m[0] は定義上「パターンのリテラルそのもの」なので、判別力が低すぎる。
//   例えば Claude Code の許可プロンプトはどれも /Do you want to/i にしか当たらず、
//   「編集の許可」も「コマンド実行の許可」も m[0] = "Do you want to" という同じ
//   鍵になってしまい、**内容の異なる本物の確認どうしが同一視される**
//   （安藤の実測: 2 種類の本物の確認プロンプトが誤って同一キーになった）。
//   これは日本語の AskUserQuestion だけの問題として承知していたはずが、
//   実際には英語の通常の許可プロンプト全般にまで広がっており、合意していた
//   トレードオフの範囲を超えていた。
//
// 数字だけを潰す（`\d+` → `#`）のはこの両方を満たす折衷案:
//   vk-orchestrator の可変部分（termId 等）は数字なので、潰せば同じ鍵になり
//   長期抑制が効く（安藤の実測で確認）。
//
// ⚠ 判別力には限界がある（安藤の実測・再々レビュー MEDIUM）。1 行の平文サンプル
//   （"Do you want to make this edit..." 等）なら数字を潰すだけで問いの本文が
//   残り区別できるが、これは実機の画面形を反映していない。実機の Claude Code は
//   枠付きの複数行ボックスで、選択肢（"❯ 1. Yes"）が最下部にある。findWaitingMatch
//   は最も後ろの一致を返す（#91 対策。findWaitingMatch のコメント参照）ため、
//   鍵は問いの本文ではなく選択肢の定型文になり、**内容の異なる許可プロンプト
//   どうしが同一の鍵になる**（安藤の実測: 枠付きボックスの P1/P2 が同一キーに
//   なった。1 行の平文サンプルでは区別できたのに実機の形では区別できない、という
//   テストの見かけと実データの食い違いがここでも起きた）。
//   数字を潰す方式で確実に救えるのは vk-orchestrator の常駐ログのように可変部分が
//   数字であるケースまでで、「問いの内容で区別できる」とまでは言えない。この限界
//   があるため、WAITING_BEEP_REPEAT_SUPPRESS_MS の上限（120 秒）が見逃しの最終的な
//   歯止めになる。
function stripVolatileForKey(text) {
  return typeof text === 'string' ? text.replace(/\d+/g, '#') : null;
}

function matchesWaiting(cleanBuffer) {
  return findWaitingMatchDetail(cleanBuffer) !== null;
}

// 空白・改行（全角スペース含む。JS の \s は Unicode の空白分離子を含むため対応済み）に加え、
// TUI の枠線・罫線（Unicode Box Drawing ブロック: U+2500–U+257F。─ │ ╭ ╮ ╰ ╯ ═ ║ ┌ 等を
// すべて含む）も取り除いた文字列を返す純粋関数。containsIgnoringWhitespace の下請け。
//
// 罫線を無視する理由（安藤の指摘 HIGH-2・issue #352 のレビュー）:
//   空白だけを無視する比較は、折り返しで改行の位置が変わるだけなら安全（文字の総数は
//   変わらない）。しかし Claude Code のプロンプト枠のように **文字自体が枠線で囲まれた**
//   レイアウトでは、リサイズで枠の横幅（╭──────╮ の「─」の本数）自体が変わり、罫線の
//   文字数が増減する。空白だけを無視する比較のままだと、この本数の変化を「消えた」と
//   誤判定し、本物の確認待ちを誤解除してしまう（vektor-inc/vk-terminals#91 の再発）。
//   罫線ごと比較対象から除外すれば、本数がいくつ変わっても影響しない。
//
// 比較が緩くなる方向の変更であることに注意（罫線を除いた分だけ「一致しやすく」なる）。
// これは「見逃しより誤検知の実害を軽くする」という本ファイルの優先順位（冒頭コメント
// 参照）とも整合する。誤って解除しない方向にしか働かないため、#352 の解除性能
//（点灯根拠がバッファから実際に押し出されたら解除する）を弱めることはない。
//
// ⚠ replace 専用（安藤の指摘・再レビュー LOW）。g フラグ付き正規表現は lastIndex と
//   いう可変状態を持つオブジェクトで、String.prototype.replace は仕様上 g 付き
//   正規表現の lastIndex を呼び出し前に 0 へリセットするため stripNoiseForCompare の
//   現在の使い方（replace 専用）では安全。しかし同じオブジェクトを .test() /
//   .exec() で呼ぶと lastIndex が呼び出しをまたいで持ち越され、1 回おきに取りこぼす
//   （LOW-1 で WAITING_PATTERNS に同じ問題を回帰テストで固定した、その隣にこの
//   定数を増やした形になっているので明記しておく）。この定数を test/exec で使わない
//   こと。
const COMPARE_NOISE_PATTERN = /[\s─-╿]+/g;

function stripNoiseForCompare(str) {
  return typeof str === 'string' ? str.replace(COMPARE_NOISE_PATTERN, '') : '';
}

// haystack に needle が「空白・改行・TUI 枠線を無視して」含まれているかを判定する
// （issue #352）。リサイズ再描画で確認文の折り返し位置や、それを囲む枠線の本数だけが
// 変わったケース（vektor-inc/vk-terminals#91）では、確認文の文字自体はまだ画面に残って
// いるため、この比較なら「まだ見える」と判定できる。
// needle が空・非文字列なら false を返す（空文字列は素朴な includes だと常に true に
// なってしまい、「根拠が無いのに常に見える」という誤った結果を招くため明示的に弾く）。
function containsIgnoringWhitespace(haystack, needle) {
  if (typeof needle !== 'string' || needle === '') return false;
  const strippedNeedle = stripNoiseForCompare(needle);
  if (strippedNeedle === '') return false;
  return stripNoiseForCompare(haystack).includes(strippedNeedle);
}

function normalizeWaitingExcludeCwdPatterns(patterns) {
  if (!Array.isArray(patterns)) return [];
  return patterns
    .filter((pattern) => typeof pattern === 'string')
    .map((pattern) => pattern.trim())
    .filter((pattern) => pattern !== '');
}

function isWaitingCwdExcluded(cwdFull, patterns) {
  if (typeof cwdFull !== 'string' || cwdFull === '') return false;
  const normalized = normalizeWaitingExcludeCwdPatterns(patterns);
  return normalized.some((pattern) => cwdFull.includes(pattern));
}

// ─── 判定タイミング（静止ゲート / issue vektor-inc/vk-orchestrator#212）──────
// PTY 出力のたびに判定すると、作業中スピナー（経過秒数付き）の再描画途中の
// バッファに対して評価してしまい、進捗ナレーションや描画途中の断片で誤検知しやすい。
// 逆に本物の確認待ちでは相手が止まるため出力が途絶える。この差を判定条件に使い、
// 「最後の出力から一定時間静止したら判定する」形にする。
//
// ⚠ renderer/app.js の RUNNING_IDLE_TIMEOUT_MS（1500ms）と同値であることに意味がある。
//   「出力が流れている最中の解除（quiescent = false）では status が idle を経由せず
//   running へ移る」保証は、静止時間 <= RUNNING_IDLE_TIMEOUT_MS が前提。
//   ここだけ伸ばすと deriveStatus の recentOutput が偽になり、解除の瞬間に中間 idle が
//   無言で復活する。変更するときは必ず両方を見ること。
const WAITING_QUIESCENCE_MS = 1500;
// 判定間隔の上限（ms）。出力が静止しないまま流れ続けても、必ずこの間隔ごとに 1 回は
// 評価する。これが無いと、
//   - waiting=false のペインで出力が途切れないまま本物のプロンプトが出た場合に
//     一度も評価されず、検知もビープもされない（取りこぼし）
//   - 誤検知で waiting=true になったまま出力が流れ続けると解除の機会が来ない（張り付き）
// の両方が起きる。状態によらず常時適用する。
const WAITING_MAX_EVAL_INTERVAL_MS = 5000;

// 次に waiting 判定を行うまでの待ち時間（ms）を返す。
//   - lastOutputTime: 最後に PTY 出力を受け取った時刻（静止判定の起点）
//   - pendingSince:   前回の判定以降、最初に出力を受け取った時刻（上限判定の起点）
// 「静止するまで」と「上限間隔」の早い方を採る。
function waitingCheckDelayMs({
  now,
  lastOutputTime,
  pendingSince,
  quiescenceMs = WAITING_QUIESCENCE_MS,
  maxEvalIntervalMs = WAITING_MAX_EVAL_INTERVAL_MS,
}) {
  let target = (lastOutputTime || 0) + quiescenceMs;
  if (pendingSince) target = Math.min(target, pendingSince + maxEvalIntervalMs);
  return Math.max(0, target - now);
}

// 判定時点で出力が静止しているか（＝相手が止まっているか）。
// 静止していれば「入力待ちかもしれない」、流れていれば「相手は動いている」の強い根拠になる。
function isOutputQuiescent({ now, lastOutputTime, quiescenceMs = WAITING_QUIESCENCE_MS }) {
  return now - (lastOutputTime || 0) >= quiescenceMs;
}

// 現在画面の最下段を起点に、質問本体と専用フッターの組を認識する（#784）。
function hasCodexQuestionUi(screen) {
  return findCodexQuestionEvidence(screen) !== null;
}

// 常設の入力案内を点灯根拠に含めず、質問が消えた静止画面で解除できるようにする。
function findCodexQuestionEvidence(screen) {
  if (typeof screen !== 'string' || !screen.trim()) return null;
  const lines = screen.trimEnd().split('\n');
  // 長い下書き・会話名で案内が15行より上へ移動しても、後続の構造で判定する。
  const tail = lines.join('\n');
  const queued = [...tail.matchAll(new RegExp(CODEX_QUEUED_QUESTION.source, 'gi'))].at(-1);
  if (queued) {
    // 最後の案内から入力欄を読む。補完候補と下書きは字下げで判定する。
    const after = tail.slice(queued.index + queued[0].length).replace(/^\n/, '').split('\n');
    while (after.length && !after[0].trim()) after.shift();
    const hasInput = after.some(line => /^[ \t]*[›!»]/.test(line));
    if (!after.length || (hasInput && after.every(line =>
      !line.trim() || /^[ \t]{2,}\S/.test(line)
      || /^[ \t]*[›!»]/.test(line)))) {
      return queued[0].trim();
    }
  }

  const tips = [
    'tab to add notes', 'tab or esc to clear notes',
    'enter to submit answer', 'enter to submit all',
    '←/→ to navigate questions', '⌃p / ⌃n change question', 'esc to interrupt',
  ];
  const asyncTips = ['enter submit', '⌃] skip', '⇧→ main prompt', '⇧→ prev question',
    '⇧← next question', '⇧← queued messages'];
  const normalize = line => line.trim().replace(/[ \t]+/g, ' ').toLowerCase();
  const isPart = part => /^option \d+\/\d+$/.test(part) || tips.includes(part)
    || (part.endsWith('…') && part.length > 1 && tips.some(tip => tip.startsWith(part.slice(0, -1))));

  // 公式は案内部品の間で改行する。幅による3行以上の折り返しも同じ文法で読む。
  let start = lines.length;
  const asyncParts = [];
  while (start > 0) {
    const row = lines[start - 1].trim().toLowerCase().split(/[ \t]{3,}/);
    if (!row.every(part => asyncTips.includes(part) || /^option \d+\/\d+$/.test(part))) break;
    asyncParts.unshift(...row);
    start--;
  }
  const asyncQuestion = asyncParts.length > 0;
  if (!asyncQuestion) start = lines.length;
  const parts = [...asyncParts];
  while (!asyncQuestion && start > 0) {
    const line = normalize(lines[start - 1]);
    const row = line.split('|').map(part => part.trim());
    if (!row.every(isPart)) break;
    parts.unshift(...row);
    start--;
  }
  if (start === lines.length) return null;
  const body = lines.slice(0, start);
  const heading = body.some(line => /^[ \t]*Question \d+\/\d+ \(\d+ unanswered\)(?: · auto-resolves in .+)?[ \t]*$/.test(line));
  const evidence = lines.slice(start).join('\n');
  const submitted = asyncQuestion
    ? parts.includes('enter submit') && parts.includes('⌃] skip')
    : parts.some(part => /^enter to submit (?:answer|all)$/.test(part));
  const truncatedSubmit = heading && parts.some(part => part.endsWith('…') && part.startsWith('enter to'));
  if (!submitted && !truncatedSubmit) return null;
  if (asyncQuestion) {
    // 単問の自由入力は、書き始めると見出しもプレースホルダーも無い。
    if (parts.includes('⇧→ main prompt') || parts.includes('⇧→ prev question')) return evidence;
    if (body.some(line => /^[ \t]*\d+ of \d+[ \t]*$/.test(line)
      || /^[ \t]*(?:›[ \t]*)?Type your answer[ \t]*$/.test(line))) return evidence;
  } else if (heading) return evidence;

  // 見出しがない場合は、空行・深い字下げの続き行を含む選択肢の塊を要求する。
  let count = 0;
  let continuationIndent = Infinity;
  for (let index = body.length - 1; index >= 0; index--) {
    const line = body[index];
    if (!line.trim()) continue;
    const option = line.match(/^([ \t]*(?:›[ \t]*)?)\d+\.[ \t]+\S/);
    if (option) {
      if (continuationIndent <= option[1].length) return null;
      count++;
      continuationIndent = Infinity;
    } else {
      const indent = line.match(/^[ \t]*/)[0].length;
      if (count >= 2 && indent === 0) break;
      continuationIndent = Math.min(continuationIndent, indent);
    }
  }
  const minimum = asyncQuestion && parts.some(part => /^option \d+\/\d+$/.test(part)) ? 1 : 2;
  return count >= minimum ? evidence : null;
}

// 判定に使うバッファを、判定の種類で使い分ける（issue vektor-inc/vk-orchestrator#212）。
//   - 静止評価（quiescent = true / 出力が止まっている）
//       画面に残っているダイアログを拾う必要があるため、直近ウィンドウ全体
//       （fullBuffer = waitingLines / 80 行）で判定する。
//   - 上限評価（quiescent = false / 出力が流れている）
//       前回の評価以降に届いた出力だけ（recentBuffer）で判定する。
//       ウィンドウ全体を見ると、点灯のもとになった文言が 80 行バッファから押し出される
//       まで一致し続けるため、解除までの時間が「経過時間」ではなく「出力の行数レート」に
//       依存してしまう（実測: 1 行 0.2 秒だと解除まで 20 秒 / 解除されない）。
//       直近の数秒に届いた出力だけを見れば、解除は上限間隔で頭打ちになる。
//
// 揺り戻しの自己修復:
//   本物のダイアログが出ている最中に別プロセスが出力を流し続けると、上限評価で
//   いったん解除され得る。その場合も出力が止まった時点の静止評価で waitingLines 全体を
//   見直して再点灯するため、状態は自己修復する（ビープはクールダウンで抑止される）。
function selectWaitingBuffer({ quiescent, fullBuffer, recentBuffer, liveScreen = null }) {
  // 質問の保持と、履歴に案内が残る静止時の解除は、現在画面で判定する。
  if (liveScreen && (hasCodexQuestionUi(liveScreen)
    || (quiescent && CODEX_QUEUED_QUESTION.test(fullBuffer || '')))) return liveScreen;
  return (quiescent ? fullBuffer : recentBuffer) || '';
}

// 入力欄の開始・続き行・閉じ罫線を、構造判定とフッター判定で共有する。
function findPaneInputBounds(lines, engine) {
  const prompt = engine === 'claude' ? /^❯(?:[ \t\u00a0]|$)/ : /^›(?:[ \t\u00a0]|$)/;
  const option = engine === 'claude' ? /^❯[ \t]*(?:\d+\.[ \t]|(?:Yes|No|Allow|Deny)\b)/ : /^›[ \t]*\d+\.[ \t]/;
  const border = /^[─━]{3,}[ \t]*$/;
  // Codex の番号付きの行は、下に案内行があり、確定・取消の案内が無ければ下書き。
  let paragraph = lines.length;
  while (paragraph > 0 && lines[paragraph - 1].trim()) paragraph--;
  const hasStatusLine = engine === 'codex' && paragraph > 0 && paragraph < lines.length
    && !/(?:^|[|·])[ \t]*(?:(?:press[ \t]+)?enter|esc)[ \t]/im.test(lines.slice(-15).join('\n'));
  let closing = -1;
  let inputIndex = -1;
  let framed = false;
  let promptIndex = -1;
  let promptClosing = -1;
  // 後ろから一度だけ調べ、選択行と罫線内の下書きを分ける。
  for (let index = lines.length - 1; index >= 0; index--) {
    if (border.test(lines[index])) closing = index;
    if (!prompt.test(lines[index])) continue;
    if (promptIndex < 0) { promptIndex = index; promptClosing = closing; }
    // 上罫線の右端には会話の名前が入ることがある。
    const boxed = engine === 'claude' && closing > index && /[─━][ \t]*$/.test(lines[index - 1] || '');
    if (boxed || (hasStatusLine && index < paragraph) || !option.test(lines[index])) {
      inputIndex = index;
      framed = boxed;
      break;
    }
  }
  // フッターは、選択行も含む最後の入力記号の行より下から求める。
  const promptBlank = lines.findLastIndex((line, index) => index > promptIndex && !line.trim());
  const footerStart = promptIndex < 0 ? 0 : promptClosing > promptIndex ? promptClosing + 1
    : promptBlank >= 0 ? promptBlank + 1 : lines.length;
  if (inputIndex < 0) return { inputIndex, dialogStart: 0, footerStart };
  if (framed) return { inputIndex, dialogStart: closing + 1, footerStart };

  // 罫線がない入力欄の字下げと空行をまとめて読む。
  let dialogStart = inputIndex + 1;
  while (dialogStart < lines.length && /^[ \t]+\S/.test(lines[dialogStart])
    && !/^[ \t]*[›❯]/.test(lines[dialogStart])) dialogStart++;
  let lastBlank = inputIndex;
  let onlyContinuation = true;
  for (let index = inputIndex + 1; index < lines.length; index++) {
    if (!lines[index].trim()) lastBlank = index;
    else if (!/^[ \t]+[^\s›]/.test(lines[index])) onlyContinuation = false;
  }
  if (engine === 'codex' && onlyContinuation) dialogStart = Math.max(dialogStart, lastBlank + 1);
  return { inputIndex, dialogStart, footerStart };
}

// 表示判定だけを現在の AI 画面で補正する。公開の文章パターンは変更しない（#789）。
function selectPaneWaitingBuffer({ engine, agentGeneration, agentLifecycleState, liveScreen, ...buffers }) {
  const selected = selectWaitingBuffer({ ...buffers, liveScreen });
  if (agentLifecycleState === 'exited' || agentGeneration === 0 || agentGeneration === null || !['claude', 'codex'].includes(engine) || !liveScreen) return selected;

  // 質問 UI にも中断案内があるため、構造的な待ちを先に通す。
  if (hasCodexQuestionUi(liveScreen)) return liveScreen;
  const trimmedLiveScreen = liveScreen.trimEnd();
  let live = trimmedLiveScreen;
  // 画面内でも、新しい返答より前のスピナーは過去の作業表示。
  const assistant = engine === 'claude' ? /^[●⏺][ \t]+/gm
    : /^•[ \t]+(?![ \t])(?!(?:Messages\s+to\s+be\s+submitted\s+(?:after\s+next\s+tool\s+call|at\s+end\s+of\s+turn)|Queued\s+follow-up\s+inputs)(?=\s|$))/gm;
  let lastResponse = null;
  for (const match of live.matchAll(assistant)) lastResponse = match;
  if (lastResponse) live = live.slice(lastResponse.index);
  // 作業行は最新の返答以降、中断案内は入力欄の下のフッターから読む。
  const prompt = engine === 'claude' ? /^❯(?:[ \t\u00a0]|$)/ : /^›(?:[ \t\u00a0]|$)/;
  // 現在の入力欄全体を除いて確認画面を探す。
  const findDialog = (text) => {
    const lines = text.trimEnd().split('\n');
    const { dialogStart } = findPaneInputBounds(lines, engine);
    return findStructuralWaitingMatch(lines.slice(dialogStart).join('\n'));
  };
  // 新着分は入力記号の無い断片になりうるため、現在画面でも確認画面が見えることを条件にする。
  const liveDialog = findDialog(trimmedLiveScreen);
  const dialog = buffers.quiescent || liveDialog === null ? liveDialog : findDialog(selected);
  const liveLines = live.split('\n');
  const { footerStart } = findPaneInputBounds(liveLines, engine);
  const tail = liveLines.slice(Math.max(liveLines.length - 12, footerStart)).join('\n');
  const interrupt = /^[ \t]*(?:(?:⏵⏵|⏸|bypass permissions on|accept edits on|plan mode)[^\n]*?)?esc\s*to\s*(?:interrupt|[a-z]*…)/im;
  const spinner = /^(?:[✢✳✶✻✽✺][ \t]+[^\s….][^\n]*?(?:…|\.\.\.)|[·*][ \t]+[^\s….][^\n]*?(?:…|\.\.\.)[ \t]*(?:\((?:\d+[hms]\b|esc\b|running\b)|$))/m;
  const codexWorking = /^[◦•][ \t]+[^\n(]*\([^\n]*esc\s*to\s*(?:interrupt|[a-z]*…)/im;
  if (interrupt.test(tail) || spinner.test(live) || (engine === 'codex' && codexWorking.test(live))) {
    return dialog || '';
  }

  // 発言者による補正は、生存を確認できた世代だけに適用する。
  if (agentLifecycleState !== 'running') return selected;
  if (dialog !== null) return dialog;

  // 下端の入力欄とフッターを除いてから、会話の範囲を読む。
  const full = buffers.fullBuffer || '';
  const lines = full.split('\n');
  let end = lines.length;
  while (end > 0 && (!lines[end - 1].trim() || /^[ \t]/.test(lines[end - 1])
    || /^[─━]{3,}$/.test(lines[end - 1].trim())
    || /^(?:⏵⏵|⏸)(?:[ \t]|$)/.test(lines[end - 1])
    || /^\? for shortcuts(?:$| ·)/.test(lines[end - 1]))) end--;
  const conversation = end > 0 && prompt.test(lines[end - 1])
    ? lines.slice(0, end - 1).join('\n') : full;

  // 最新の返答は、最後の利用者発言の後にある AI の出力全体。
  const user = engine === 'claude' ? /^❯[ \t\u00a0]+\S/gm : /^›[ \t\u00a0]+\S/gm;
  let lastUser = null;
  for (const match of conversation.matchAll(user)) lastUser = match;
  let response = conversation;
  if (lastUser) {
    // 利用者発言の続き行は、最初の AI 出力まで除く。
    assistant.lastIndex = lastUser.index + lastUser[0].length;
    const firstResponse = assistant.exec(conversation);
    response = firstResponse ? conversation.slice(firstResponse.index) : '';
  }
  if (buffers.quiescent) return response;
  // 出力中は返答範囲に属する新着分を使う。
  if (!selected || !response) return '';
  if (containsIgnoringWhitespace(selected, response)) return response;
  return containsIgnoringWhitespace(response, selected) ? selected : '';
}

// 入力待ちへの入力で表示用 lastLines を空にしたあと、/api/states に返す画面を決める（issue #623）。
//   表示用 lastLines と判定用 waitingLines は入力時に空にする（古い確認画面で入力待ちが再点灯しないように）。
//   一方、入力を受けたアプリが画面を描き直さないと、画面には確認画面が残ったまま lastLines は
//   空のままになり、外部から確認画面が見えなくなる。そのため、新しい出力で lastLines に文字が
//   入るまでは、入力の直前に保持しておいた内容（linesBeforeInput）を返す。
//   保持した内容を返す間は条件付き入力の識別値を返さない。識別値は入力後の出力に対応する値で、
//   古い画面と組にすると、古い確認画面を見て送る条件付き Enter が照合を通ってしまうため。
function selectReportedScreen({ lastLines, linesBeforeInput, screenIdentifier = null, screenIdentifierGeneration = null }) {
  if (hasVisibleText(lastLines) || !linesBeforeInput) {
    return { lastLines: lastLines || '', screenIdentifier, screenIdentifierGeneration };
  }
  return { lastLines: linesBeforeInput, screenIdentifier: null, screenIdentifierGeneration: null };
}

// 画面の文字を消す制御列。行・画面の消去（ESC[nK / ESC[nJ / ESC[nX）、端末の初期化（ESC c）、
// 代替画面の切り替え（ESC[?1049h 等）。カーソルの表示切り替え（ESC[?25l）や移動は含めない。
const SCREEN_ERASE_PATTERN = /\x1b\[\??[0-9;]*[JKX]|\x1bc|\x1b\[\?(?:1049|1047|47)[hl]/;
// チャンク境界で消去の制御列が分かれても拾えるよう、前のチャンクの末尾をこの文字数だけつなげて調べる。
const SCREEN_ERASE_TAIL_CHARS = 16;

// 出力が届いたとき、入力前に保持した内容（linesBeforeInput）を返し続けてよいかを決める（issue #623）。
//   次のいずれかで画面が入力前と変わったとみなし、保持をやめる（空文字を返す）。
//   - アプリが新しい文字を描いた（lastLines に空白以外の文字が入った）
//   - 画面の文字を消す制御列が届いた（output は前のチャンクの末尾をつなげたもの）
//   - 同じペインでエージェントが起動し直した（generationChanged）
//   カーソルの表示切り替えなど、画面の文字を変えない出力では保持を続ける。
function nextLinesBeforeInput({ linesBeforeInput, lastLines, output, generationChanged = false }) {
  if (!linesBeforeInput) return '';
  if (generationChanged || hasVisibleText(lastLines) || SCREEN_ERASE_PATTERN.test(output || '')) return '';
  return linesBeforeInput;
}

// 空白以外の文字を含むか。lastLines はエスケープ列を処理済みの文字列なので、そのまま調べる。
function hasVisibleText(text) {
  return /\S/.test(text || '');
}

// waiting 判定（issue vektor-inc/vk-orchestrator#212 / vektor-inc/vk-terminals#352）。
//
//   静止して呼ばれた評価（quiescent = true / 相手は止まっている）
//     - マッチ   → 入力待ち ON
//     - 非マッチ → 原則現状維持。ウィンドウリサイズ等の再描画で確認文が別位置に
//                  折り返されると本物の確認待ちでも一時的に非マッチになるため（tests の
//                  「リサイズ再描画で確認文が折り返された非マッチ例」参照）、ここで
//                  無条件に解除すると本物を取りこぼす。
//                  ただし onsetStillVisible（点灯根拠の文字列が判定バッファから
//                  空白無視の包含比較で見えるか。findWaitingMatch /
//                  containsIgnoringWhitespace 参照）が明示的に false のときは解除する
//                  （issue #352: 数秒おきに 1 行だけ出力し続けるペインは quiescent = true
//                  の評価しか回ってこないため、この経路が無いと永久に張り付く）。
//                  onsetStillVisible を渡さない呼び出し（undefined）は現状維持のみ。
//                  これは互換維持のためではなく（onsetStillVisible は本 issue で新規
//                  追加した引数で、守るべき既存の互換は無い）、「点灯根拠を追跡できて
//                  いない・確かめられない」という状況そのものに対する fail-safe の
//                  本番セマンティクスである。根拠不明のまま解除すると、本物の確認待ちを
//                  誤って消してしまうリスクの方が「疎な出力での張り付き」より実害が
//                  大きいため、判断できないときは常に解除しない側に倒す
//                  （安藤の指摘 LOW-2）。
//   上限で強制的に呼ばれた評価（quiescent = false / 出力が流れ続けている）
//     - マッチ   → 入力待ち ON のまま
//     - 非マッチ → 解除。出力が流れている＝相手は入力を待たずに動いている、が根拠。
function nextWaitingState({ prev, matches, excluded = false, quiescent, onsetStillVisible }) {
  if (excluded) return false;
  if (matches) return true;
  if (!quiescent) return false;
  if (prev !== true) return false;
  if (onsetStillVisible === false) return false;
  return true;
}

// waiting=true が続く間、点灯根拠（onsetMatch は解除判定用の文脈込み文字列、
// onsetKey はビープ抑制用の m[0]）をどう更新するかを決める（issue #352 の再レビュー）。
// nextWaitingState が決めた waiting の値をそのまま受け取り、判定はしない。
//
//   - waiting が false → 根拠は無意味なので両方 null に戻す（除外・解除のいずれでも）。
//   - matches && quiescent（今回、判定に使ったバッファ = waitingLines で新たにマッチ
//     した） → 最新のマッチ文字列・キーに更新する。
//   - それ以外で、根拠がまだ無い（prevOnsetMatch が無い） → backfill（呼び出し側が
//     t.waitingLines へ直接再探索した結果）が取れていれば、それで埋める。
//     このケースが必要になった経緯: 上限評価（quiescent = false）で末尾アンカー系
//     パターン（例: /[？]\s*$/）がマッチして waiting = true になった直後、出力が
//     止まると次の静止評価は t.waitingLines を見るが、recentLines との CR 上書きの
//     食い違いで非マッチになることがある（安藤の指摘 MEDIUM と同根）。すると根拠が
//     null のまま onsetStillVisible が undefined（fail-safe で現状維持）に固定され、
//     以降ペインが疎な出力になると #352 の症状がこの経路をすり抜けて残る
//     （司の指摘・再レビュー）。backfill は「解除判定の照合先そのものである
//     waitingLines に対して直接再探索し、拾えたら記録する」ことでこれを塞ぐ。
//     取れなければ null のまま（fail-safe。#91 への影響は無い — 「その時点で実際に
//     waitingLines に存在する文字列」しか記録しないため、#91 が守る「本物の確認待ちを
//     誤解除しない」という性質をそのまま引き継ぐ）。
//   - それ以外（根拠は既にある、または backfill も無い） → 前回の値をそのまま保つ。
function nextWaitingOnset({
  waiting,
  prevOnsetMatch,
  prevOnsetKey,
  matches,
  quiescent,
  matchText,
  matchKey,
  backfillText,
  backfillKey,
}) {
  if (!waiting) return { onsetMatch: null, onsetKey: null };
  if (matches && quiescent) return { onsetMatch: matchText, onsetKey: matchKey };
  if (!prevOnsetMatch && backfillText != null) return { onsetMatch: backfillText, onsetKey: backfillKey };
  return { onsetMatch: prevOnsetMatch ?? null, onsetKey: prevOnsetKey ?? null };
}

// 入力待ち検知時のビープを鳴らしてよいか。
// 解除と再検知が短時間で往復すると鳴り続けてうるさいため、クールダウンを設ける。
// ユーザーが応答したとき（markPaneInput）は起点をリセットするので、
// 「応答したら次の確認でまた鳴る」という本来の通知は抑止しない。
const WAITING_BEEP_COOLDOWN_MS = 15000;

// 「同じ点灯根拠」でのビープを長めに抑制する猶予（issue #352・植草のレビュー）。
//
// 背景: #352 の修正で解除経路（静止評価での自動解除）を追加した結果、疎な出力
// ペイン（vk-orchestrator の常駐ログ等）では「点灯 → 押し出されて解除 → 同じ文言で
// 再点灯」の点滅が起きる（issue 本文で許容と明記した挙動）。旧実装は一度点灯したら
// 二度と状態が遷移しなかったため、この種の誤検知でもビープは初回 1 回だけだった。
// 新実装は解除→再点灯のたびに waiting が false→true と遷移し直すため、そのたびに
// ビープ対象になる。しかも 80 行 / 8000 文字バッファが押し出されるまでの時間
// （疎な出力では数十秒〜数分）は WAITING_BEEP_COOLDOWN_MS（15 秒）より長いのが
// 通常なので、クールダウンをほぼ毎回やり過ごして鳴ってしまう。無人の常駐ペインが
// 数分おきに鳴り続けるのは、音の面では旧実装より後退になる。
//
// 対応: 直前にビープを鳴らしたときの点灯根拠（lastBeepedOnsetMatch）を覚えておき、
// 今回の点灯根拠（onsetMatch）が空白・罫線を無視した比較で「同じ」なら、通常の
// クールダウンではなくこちらの長い猶予を使う。「別の新しい確認」なら根拠の文字列も
// 変わるはずなので、通常どおり短いクールダウンで鳴らせる。
//
// ⚠ ここで渡す onsetMatch / lastBeepedOnsetMatch は stripVolatileForKey(findWaitingMatch(...))
//   の値であること（詳細は stripVolatileForKey のコメント参照）。
//
//   findWaitingMatch（前後の文脈込み）をそのまま渡してはいけない（司の実測で発覚
//   した不具合・#352 の再レビュー）。vk-orchestrator の常駐ログのように、同じ
//   言い回し（例:「入力待ち」）の前後の文脈（時刻・termId・カウンタ・隣接行）が
//   毎回変わる出力では、文脈込みの文字列は再点灯のたびに毎回違う値になり、この
//   長期抑制が一度も適用されなくなる（実測: termId=5 / termId=9 の 2 行で
//   sameIgnoringWhitespace が false になり、結局 15 秒クールダウンしか効いて
//   いなかった）。
//
//   正規表現の一致範囲そのもの（m[0]）に丸めるのでもいけない（安藤の指摘・
//   再レビュー MEDIUM。当初はそちらを採っていたが後退させた）。m[0] は
//   パターンのリテラルそのものなので判別力が低すぎる。例えば Claude Code の
//   許可プロンプトはどれも /Do you want to/i にしか当たらないため、「編集の許可」
//   も「コマンド実行の許可」も m[0] = "Do you want to" という同じ鍵になり、
//   **内容の異なる本物の確認どうしが同一視される**（安藤の実測で確認済み。
//   当初「AskUserQuestion の定型フッターに限った話」として許容したつもりの
//   トレードオフが、実際には英語の通常の許可プロンフト全般にまで広がっていた）。
//
//   stripVolatileForKey は文脈込みの文字列から数字だけを潰すことで、
//   vk-orchestrator の常駐ログ（可変部分が termId 等の数字）のケースを救う
//   折衷案（安藤の実測で確認）。
//
// ⚠ 判別力には限界がある（安藤の実測・再々レビュー MEDIUM）。実機の Claude Code
//   は枠付きの複数行ボックスで、選択肢（"❯ 1. Yes"）が最下部にある。
//   findWaitingMatch は最も後ろの一致を返すため（#91 対策）、鍵は問いの本文では
//   なく選択肢の定型文になり、内容の異なる許可プロンプトどうしが同一の鍵になる
//   （1 行の平文サンプルでは区別できるように見えたが、実機の画面形では区別
//   できない。詳細は stripVolatileForKey のコメント参照）。数字を潰す方式で
//   確実に救えるのは可変部分が数字であるケースまでで、「問いの内容で区別できる」
//   とまでは言えない。
//
// 値の根拠: この判別力の限界があるからこそ、この値は「同じ点灯根拠と誤判定された
// ビープを、人が最大どれだけ聞き逃す可能性があるか」の実質的な上限そのものになる
// （安藤の指摘・再レビュー MEDIUM）。長くするほど誤検知の点滅は静かになるが、
// 見逃しの窓も同じだけ広がる。
//
// 15 秒（WAITING_BEEP_COOLDOWN_MS）のままだと疎な出力ペインでは毎回の再点灯で
// 鳴ってしまう一方、10 分（600000ms）まで伸ばすと見逃しの窓が実用上大きすぎる
// （安藤の指摘で再検討）。2 分（120000ms）であれば、疎な出力の誤検知
// （vk-orchestrator の常駐ログ等、押し出しに数十秒〜数分かかる）はほぼ抑制できる
// 一方、見逃しの上限も「気付くまで最大 2 分」程度に留まる。
// 「見逃しより誤検知の実害を軽くする」という優先順位（冒頭コメント参照）を、
// 恒久的な無音化ではなく有限の抑制に留める形で保っている。main に対する退行では
// ない点にも注意（main は 2 問目で waiting の状態遷移そのものが起きないため
// ビープが鳴らず、この上限は main には無い改善分）。
const WAITING_BEEP_REPEAT_SUPPRESS_MS = 120000;

// a と b が、空白・改行・TUI 罫線を無視すると同一とみなせるか（issue #352）。
// containsIgnoringWhitespace の下請け（stripNoiseForCompare）を再利用し、双方向の
// 包含で等価性を判定する。
function sameIgnoringWhitespace(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const strippedA = stripNoiseForCompare(a);
  const strippedB = stripNoiseForCompare(b);
  if (strippedA === '' || strippedB === '') return false;
  return strippedA === strippedB;
}

function shouldBeepForWaiting({
  now,
  lastBeepAt,
  cooldownMs = WAITING_BEEP_COOLDOWN_MS,
  onsetMatch,
  lastBeepedOnsetMatch,
  repeatCooldownMs = WAITING_BEEP_REPEAT_SUPPRESS_MS,
}) {
  if (!lastBeepAt) return true;
  // onsetMatch / lastBeepedOnsetMatch のどちらか一方でも無い（呼び出し側が点灯根拠を
  // 追跡していない・追跡できていない）場合は、従来どおり短いクールダウンだけで判定する。
  const effectiveCooldownMs = sameIgnoringWhitespace(onsetMatch, lastBeepedOnsetMatch)
    ? repeatCooldownMs
    : cooldownMs;
  return now - lastBeepAt >= effectiveCooldownMs;
}

// ─── バックグラウンドサブエージェント数の検知（issue vektor-inc/vk-terminals#340）──
//
// 背景: 司令塔（vk-orchestrator）はペインの稼働判定を lastOutputTime（最後の画面出力
// 時刻）の新しさだけで行っている。Claude Code のメイン応答が終わり、サブエージェント
// だけがバックグラウンドで走っている間は画面の再描画が止まり出力が流れなくなるため、
// 司令塔が「作業終了」と誤認してしまう（2026-08-06 に実際発生）。この誤認を防ぐため、
// 画面末尾に出るフッター表示からバックグラウンドで動くサブエージェント数を読み取る。
//
// このフッター行は **ペイン幅に応じて末尾が "…" で截断される。** 実機
// （~/.vk-terminals/states.json に記録された実際の画面出力）で以下を確認済み。
//
//   ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents · ↓ to mana…
//   ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents…
//   ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agent…
//   ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agen…
//   ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 age…
//   ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 ag…
//   ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 a…
//   ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 …
//   ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2…
//   ⏵⏵ bypass permissions on (shift+tab to cycle) · ← …        （数字自体が截断）
//   ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to inte…（agents セグメント自体が截断で消滅）
//
// フッターの目印（bypass permissions on 等）は行の**先頭側**にあるので必ず一致するが、
// agents セグメントは行の**末尾側**なので真っ先に切られる。「目印が読めた＝フッターの
// 全容が読めた」ではないため、目印が読めたことだけを根拠に「agents 表示が無い→0」と
// 断定すると、上記のように数字が読めているのに 0 を返す・数字自体が見えないのに 0 を
// 返す、という false 0（動いているのに止まっていると誤認させる、この issue が最も
// 避けたい失敗）を量産してしまう。そこで判定順序を次のようにする。
//
//   1. 正の証拠（フッターの目印の有無に関わらず、走査窓の**全行**から先に集める）
//        - 「✻ Waiting for N background agent(s) to finish」ナレーション
//        - 「← N」+ agents の断片（"agents"〜"a" のどこまで截断されていても）
//      数字が読めている以上、それを信じる。誤って Claude Code 以外の画面から
//      拾ってしまっても、司令塔側は「動いている」と保守的に見えるだけで実害は小さい
//      （見逃し＝false 0 のほうが「未検証PRをマージする」実害が大きい）。
//      ⚠ 安藤（セキュリティレビュー）の指摘（HIGH-1）: 走査窓は複数行あるため、
//      先頭に一致した1件だけを採ると、画面上部にたまたま流れた「← 0 agents」や
//      「Waiting for 0 background agents to finish」（このコードのコメント・
//      この PR の diff 自体を Claude Code ペインに表示しただけで出現し得る）が、
//      画面下端にある本物の「← 2 agents」を **打ち消して 0 を返してしまう。**
//      これを避けるため、走査窓の全行から候補を集めて **最大値** を採る
//      （collectAgentCounts）。0 という「無い」証拠が非0の「ある」証拠を
//      上書きしないようにする。
//   1b. 「← 0 agents」のように、実機の Claude Code が描画しないはずの値（0・
//      桁数上限超え・先頭ゼロ埋め等）にしか一致しなかった場合は、それを 0 の
//      根拠にせず null（不明）にする。⚠ 安藤の指摘（MEDIUM-2）: 「証拠が無い」
//      （目印すら無い）と「証拠はあったが信用できなかった」はどちらも「確定できない」
//      という点で同じであり、後者だけを 0 として扱う理由が無い。
//   2. フッターの目印が無ければ null（不明）
//   3. 目印の行、**および画面上でそれより下にある行**が "…" で截断されている場合は
//      null（不明）。截断された先に agents セグメントがあったかどうか分からないため。
//      ⚠ 安藤の指摘（HIGH-2）: 目印行だけを截断チェックしていると、agents ヒントが
//      目印と別の行に出るレイアウト（本ファイルのテスト自体がそうだった）で、
//      ヒント行だけが截断されていても目印行が無傷なら 0 を返してしまう。目印より
//      下の行を丸ごと対象にすることで、単一行・複数行どちらのレイアウトでも塞ぐ。
//   4. フッターが最後まで読めていて agents セグメントが無ければ、そこで初めて 0。

// 拾ってよい上限値（無効な巨大数値が JSON にそのまま載るのを防ぐ、安藤の指摘 LOW）。
// Claude Code の実際のサブエージェント数がこの値を超えることは想定していない。
const MAX_BACKGROUND_AGENTS = 999;

// 「✻ Waiting for N background agent(s) to finish」ナレーション（実機で単数・複数とも確認済み）。
// メイン応答がサブエージェントの完了待ちで停止しているときに出る、← N agents とは別の表示。
// (?!\d) で数字の直後にさらに数字が続かないことを要求し、\d{1,4} を桁数無制限にしない
// （安藤の指摘 LOW: 20 桁の数値でも Number.isInteger は通過するため、上限チェックだけでは
// 不十分。桁数自体をここで絞ることで巨大な数値そのものを取り込まないようにする）。
// g フラグは collectAgentCounts で matchAll に渡すために必要（後述のコメント参照）。
const WAITING_FOR_BACKGROUND_AGENTS_PATTERN = /Waiting for (\d{1,4})(?!\d) background agents? to finish/gi;

// 「← N agents · ↓ to manage」ヒント。末尾側の agents の綴りがどこまで截断されていても
// （"agents" 〜 "a" の1文字、または省略記号 "…"/"..." が直後に来る場合も）拾えるように、
// 長い候補から順に alternation を並べる（find -regex の注意と同じ理由）。
// "←" という左矢印はこの用途以外での使用が確認できていないため、"↓ 75.4k tokens" のような
// 別表示（下矢印・別記号）と混同する心配はない。
//
// 一方、安藤の指摘（MEDIUM-3）で「← 3 apples remaining」「← 5 and counting」のような
// 無関係な文字列まで拾ってしまうことが分かった。截断は必ず行末で起きるため、断片は
// 「行末（$）」または「省略記号の直前」のどちらかに限定し、単語の途中に出てくる
// "a" 等を誤って拾わないようにする。
//   - `agents?\b` … 截断されていない完全な語（単数・複数、語境界必須）
//   - `(?:agents?|agen|age|ag|a)?[ \t]*(?:…|\.\.\.)` … 断片（空でもよい）＋省略記号
//   - `(?:agent|agen|age|ag|a)$` … 省略記号を伴わずに行末そのものが断片で切れている場合
const BACKGROUND_AGENTS_ARROW_PATTERN =
  /←[ \t]*(\d{1,4})(?!\d)[ \t]*(?:agents?\b|(?:agents?|agen|age|ag|a)?[ \t]*(?:…|\.\.\.)|(?:agent|agen|age|ag|a)$)/gi;

// BACKGROUND_AGENTS_ARROW_PATTERN と同じ形だが、\d{1,4}(?!\d) の桁数上限を外した
// 「緩い」版。値の抽出には使わず（キャプチャは無視する）、collectAgentCounts が
// 「厳格パターンでは一致しなかった行に、agents ヒントらしきものが実在したか」を
// 判定するためだけに使う。安藤の指摘（MEDIUM-2）: 桁数上限超え（例: 5 桁以上）や
// 先頭ゼロ埋め（例: 0000000002）だと厳格パターンはそもそも 1 件もマッチしない
// （\d{1,4} は同じ開始位置から縮めるだけで、次の文字が常にまだ数字のままなので
// 全長どこを取っても (?!\d) を満たせない）。マッチが 0 件だと「agents 表示が無い」
// のと区別が付かず、素通りしてそのまま 0 になってしまう。この緩い版で「digit + agent
// の断片/省略記号」という形自体は実在したことを検知し、0 と断定しない根拠にする。
// g フラグを持たないため matchAll 専用の lastIndex 汚染の心配は無く、.test() で
// 十分（安藤の指摘 MEDIUM-1 と同じ理由で、この用途には g を付けない）。
const BACKGROUND_AGENTS_ARROW_AMBIGUOUS_PATTERN =
  /←[ \t]*\d+[ \t]*(?:agents?\b|(?:agents?|agen|age|ag|a)?[ \t]*(?:…|\.\.\.)|(?:agent|agen|age|ag|a)$)/i;

// Claude Code の画面であることの常時表示の目印（フッター行）。
// このいずれかが検知できて初めて「フッターが読み取れる状態」とみなす。
//   - "? for shortcuts"                        : 既定モードのフッター
//   - "bypass permissions on (shift+tab ...)"   : 権限確認バイパスモードのフッター
//   - "accept edits on (shift+tab ...)"         : 編集自動承認モードのフッター
// 後者 2 つは "(shift+tab to cycle)" を伴うため、まとめて拾えるようにしている。
// 実機の vk-terminals 稼働ペイン（~/.vk-terminals/states.json に記録された実際の
// 画面出力）で "bypass permissions on (shift+tab to cycle)" を確認済み。
const CLAUDE_CODE_FOOTER_PATTERN = /\?\s*for\s+shortcuts|shift\+tab\s+to\s+cycle|bypass permissions on|accept edits on/i;

// 省略記号（全角三点リーダー … / 半角3連ドット ...）で終わっているかを判定する。
// フッター行がペイン幅で截断されているかどうかの目印。
//
// 安藤の指摘（LOW: ReDoS）: 旧実装は `line.replace(/[ \t]+$/, '')` で末尾空白を
// 削ってから判定していたが、`+` の末尾アンカー付き量指定子は入力次第で二次の
// バックトラッキングを起こし、実測で 5 万文字の入力に 1.5 秒かかった。
// `translateToString(true)` は末尾空白を落とすため通常は到達しないが、
// この関数自体は export された汎用の純粋関数であり、判定用 waitingLines（最大 8000 字）
// のような長い文字列を渡されても安全なように、末尾の空白・CR ごと省略記号にまとめて
// 一度でマッチさせる形に変更した（実測 1.5s → 0.035ms）。
function isTruncatedLine(line) {
  return /(?:…|\.\.\.)[ \t\r]*$/.test(line);
}

// parseInt した数値が「バックグラウンドエージェント数」として妥当かを検証する。
// 安藤の指摘（LOW）: Number.isInteger だけでは巨大な数値（例: 20 桁）も通過してしまい、
// そのまま JSON に載る。Number.isSafeInteger と値域チェックの両方で防ぐ。
function parseSafeAgentCount(rawDigits) {
  const n = parseInt(rawDigits, 10);
  if (!Number.isSafeInteger(n) || n < 0 || n > MAX_BACKGROUND_AGENTS) return null;
  return n;
}

// 走査窓（screenText を分割した各行）の**全行**から正の証拠（Waiting for N.../← N...）
// を集め、最大値を採る。安藤の指摘（HIGH-1）への対応の中核: 1 件でも先頭一致させると
// 画面上部のノイズ（「← 0 agents」等）が下端の本物を打ち消してしまうため、必ず全件
// 集めてから最大値を選ぶ。
//
// 正規表現に g フラグを付けているのは String.prototype.matchAll に渡すために必要
// なため。matchAll は渡された正規表現の複製（内部で新しく作られる別オブジェクト）
// の lastIndex は書き換えないが、**その複製を作る際に元の正規表現オブジェクトの
// lastIndex を読み取って引き継ぐ**（安藤の指摘 MEDIUM-1）。つまり守られるのは
// 「書き込みされない」ことだけで、「外部から汚染されない」ことは守られない。
// この 2 定数は module 内に閉じている（export していない）とはいえ、念のため
// 呼び出しのたびに明示的に 0 へリセットし、外部汚染や呼び出し順に依存しない形にする。
function collectAgentCounts(lines) {
  let best = null;
  // 「証拠らしきものは見えたが、値として信用できなかった」ことを覚えておく。
  // 実機の Claude Code は「← 0 agents」を描画しない（サブエージェントが無ければ
  // セグメント自体を出さない）ため、0 にマッチした・桁数上限を超えた・先頭ゼロ埋め
  // だったなどの理由で「0」として扱われた場合、それは確定した 0 の根拠にはならず
  // ノイズでしかない。0 と断定せず不明（null）側へ倒す判断材料として記録する
  // （安藤の指摘 MEDIUM-2）。
  let sawUnreadableEvidence = false;
  for (const line of lines) {
    // 「← N agents」の厳格パターンがこの行で 1 件でも一致したか。一致していれば、
    // 桁数上限超え・先頭ゼロ埋めの心配は無い（その場合はそもそも一致しないため）ので、
    // 後段の緩いパターンでの二重検知はしない。
    let arrowMatchedOnLine = false;
    for (const pattern of [WAITING_FOR_BACKGROUND_AGENTS_PATTERN, BACKGROUND_AGENTS_ARROW_PATTERN]) {
      pattern.lastIndex = 0;
      for (const m of line.matchAll(pattern)) {
        if (pattern === BACKGROUND_AGENTS_ARROW_PATTERN) arrowMatchedOnLine = true;
        const n = parseSafeAgentCount(m[1]);
        if (n === null || n === 0) {
          sawUnreadableEvidence = true;
          continue;
        }
        if (best === null || n > best) best = n;
      }
    }
    // 厳格パターンが 1 件も一致しなかった行でも、桁数上限を外した緩いパターンで
    // 「agents ヒントらしきもの」を検知できた場合（安藤の指摘 MEDIUM-2: 範囲外の
    // 桁数「← 99999 agents」・先頭ゼロ埋め「← 0000000002 agents」等）は、
    // 「何も無かった」と区別できないまま 0 の根拠にしないよう記録する。
    if (!arrowMatchedOnLine && BACKGROUND_AGENTS_ARROW_AMBIGUOUS_PATTERN.test(line)) {
      sawUnreadableEvidence = true;
    }
  }
  return { best, sawUnreadableEvidence };
}

// バックグラウンドで動いている Claude Code サブエージェントの数を判定する。
//
// 引数 screenText には、累積バッファ（lastLines）ではなく **現在画面に表示されている
// 内容のスナップショット**（xterm の term.buffer.active から読んだ末尾数行）を渡すこと。
// 累積バッファをそのまま渡すと、サブエージェント終了後も過去に流れた
// 「← N agents」の描画がバッファに残り続け、いつまでも古い数を返してしまう
// （完了条件「サブエージェントが終わると 0 に戻る」を満たせなくなる）。
// xterm のバッファは元々 ANSI エスケープを含まないため通常は無加工で渡せるが、
// ANSI が混ざる入力（テスト等）を渡す場合は matchesWaiting と同様に
// stripAnsiForDisplay を通してから渡すこと（エスケープシーケンスが判定対象の
// 文字列の途中に挟まると一致しなくなるため）。
//
// 返り値:
//   - 整数（0 以上）: 値が確定した（agents 表示が読めた、またはフッターが最後まで
//     読めていて agents 表示が無かった）
//   - null: 不明。バッファが空・Claude Code の画面ではない・agents ヒントらしきものは
//     見えたが値を確定できない（0・桁数上限超え・先頭ゼロ埋め）・フッターが截断されて
//     いて agents 表示の有無を確認できない、のいずれか。呼び出し側は 0 と区別して扱う
//     こと。
function detectBackgroundAgents(screenText) {
  if (typeof screenText !== 'string' || screenText === '') return null;
  const lines = screenText.split('\n');

  // 1. 正の証拠を走査窓の全行から集め、最大値を採る（best は必ず 1 以上。0 に
  //    打ち消されない）。
  const { best, sawUnreadableEvidence } = collectAgentCounts(lines);
  if (best !== null) return best;

  // 1b. 「← 0 agents」のような、実機では出現しないはずの信用できない証拠
  //     （0・桁数上限超え・先頭ゼロ埋め等）を見た場合は、0 と断定せず不明側へ倒す
  //     （安藤の指摘 MEDIUM-2: 規則2「目印が無ければ null」より、確定できない
  //     証拠を 0 と断定してしまうほうが誤りが大きい）。
  if (sawUnreadableEvidence) return null;

  // 2. フッターの目印が無ければ Claude Code の画面と確証が持てないため不明。
  const footerIndex = lines.findIndex((line) => CLAUDE_CODE_FOOTER_PATTERN.test(line));
  if (footerIndex === -1) return null;

  // 3. 目印行、**およびそれより画面下側の全行**が截断されていれば 0 と断定しない
  //    （HIGH-2: agents ヒントが目印と別行に出るレイアウトも塞ぐ）。
  //
  //    既知の残存リスク（対応不要・記録のみ、安藤・司と合意済み）: 「✻ Waiting for
  //    N background agents to finish」ナレーションは入力ボックスより**上**（＝
  //    footerIndex より前）に出るため、この截断チェックの対象外になる。ナレーション
  //    行だけが截断され、目印行以降が無傷だと 0 を返す経路が残る。ただし Claude Code
  //    はツール結果の行を日常的に "…" で切り詰めるため、チェック範囲を画面全体へ
  //    広げると大半の画面が null に落ち、この機能自体が実用にならない。見逃しの
  //    実害（稀）と可用性の低下（大半が null 化）を比較し、あえて塞がない判断とした。
  for (let i = footerIndex; i < lines.length; i++) {
    if (isTruncatedLine(lines[i])) return null;
  }

  // 4. フッターが最後まで読めていて agents セグメントが見当たらないので 0。
  return 0;
}

// xterm の画面バッファ（term.buffer.active 相当のダック型オブジェクト）から、
// detectBackgroundAgents に渡す「現在画面の末尾 N 行」を切り出す純粋関数（issue #340）。
//
// renderer/app.js から xterm 依存のロジックをここへ移し、Node（require）から
// テスト可能にしている。引数 buffer は次の形を想定する（xterm の IBuffer が実際に
// この形を持つ。テストでは同じ形のスタブを渡せばよい）:
//   - length:  number             総行数（スクロールバック込み）
//   - baseY:   number             現在の画面（最下端までスクロールしたときの
//                                 viewport 先頭行）の絶対行番号
//   - getLine: (i: number) => { translateToString(trimRight: boolean): string,
//                                isWrapped?: boolean } | undefined
//
// 安藤の指摘（MEDIUM-1）: 末尾 maxLines 行を無条件に読むと、ペインが maxLines より
// 少ない行数（グリッド分割で縦に小さいペインは常態）のとき、その差分だけ baseY より
// 前（＝スクロールバック側の古い描画）まで読んでしまう。「buffer.active だから古い
// 描画は残らない」という前提が崩れ、サブエージェント終了後も古い「← 2 agents」を
// 拾い続ける退行につながるため、読み出し開始位置を baseY でクランプする。
//
// 安藤の指摘（LOW: 折り返し行）: xterm の IBufferLine.translateToString は行の
// 折り返し（isWrapped）を考慮しない。フッターが截断ではなく折り返しで複数行に
// 分かれた場合、素朴に改行で連結すると「← 2」と「agents」が行境界で分断され、
// 截断の目印（省略記号）も無いまま 0 と誤判定される恐れがある。isWrapped が真の
// 行は改行を挟まず直前の行へ連結する。
//
// 安藤の指摘（LOW-2）: 境界値が緩く、契約（「buffer が不正な形なら null」）と
// 食い違うケースがあった。
//   - baseY が buffer.length を超える（あるいは負の）値だと、素朴には空配列や
//     負インデックス読み出しにつながる → baseY は 0 未満に倒さずクランプする
//   - maxLines が数値でない・0 以下だと NaN 経由で意図せず空配列になる
//     → 事前に検証し、不正なら null にする
//   - 結果として読める行が 1 行も無かった場合も、呼び出し側からは「バッファが
//     不正だった」場合と区別が付かない空配列ではなく null を返す
//
// 返り値: 行文字列の配列（1 行以上）。buffer / maxLines が不正な形、または
// 読める行が 1 行も無かった場合は null。
function extractScreenLines(buffer, maxLines) {
  if (!buffer || typeof buffer.length !== 'number' || typeof buffer.getLine !== 'function') return null;
  if (typeof maxLines !== 'number' || !Number.isFinite(maxLines) || maxLines <= 0) return null;
  const total = buffer.length;
  if (!Number.isFinite(total) || total <= 0) return null;
  const rawBaseY = Number.isFinite(buffer.baseY) ? buffer.baseY : 0;
  const baseY = Math.max(0, rawBaseY);
  const start = Math.max(baseY, total - maxLines);
  const lines = [];
  for (let i = start; i < total; i++) {
    const bufLine = buffer.getLine(i);
    if (!bufLine) continue;
    const text = typeof bufLine.translateToString === 'function' ? bufLine.translateToString(true) : '';
    if (bufLine.isWrapped && lines.length > 0) {
      lines[lines.length - 1] += text;
    } else {
      lines.push(text);
    }
  }
  return lines.length > 0 ? lines : null;
}

return {
  // BACKGROUND_AGENTS_ARROW_PATTERN / WAITING_FOR_BACKGROUND_AGENTS_PATTERN は
  // あえて export しない（安藤の指摘 MEDIUM-1）。g フラグ付き正規表現は lastIndex
  // という可変状態を持つオブジェクトのため、外部から .test()/.exec() を一度でも
  // 呼ばれると、次の matchAll 呼び出し（collectAgentCounts 側で毎回 lastIndex を
  // 0 にリセットしているので実害は無いが）に依存しない設計であっても、export した
  // 時点で「外部から触ってよいもの」という誤解を招く。この 2 定数は
  // collectAgentCounts の内部実装詳細として module 内に閉じ、他モジュール・
  // テストからは detectBackgroundAgents 経由でのみ振る舞いを検証する。
  CLAUDE_CODE_FOOTER_PATTERN,
  MAX_BACKGROUND_AGENTS,
  SCREEN_ERASE_TAIL_CHARS,
  WAITING_BEEP_COOLDOWN_MS,
  WAITING_BEEP_REPEAT_SUPPRESS_MS,
  WAITING_MAX_EVAL_INTERVAL_MS,
  WAITING_PATTERNS,
  STRUCTURAL_WAITING_PATTERNS,
  STRUCTURAL_WAITING_TAIL_LINES,
  WAITING_QUIESCENCE_MS,
  containsIgnoringWhitespace,
  detectBackgroundAgents,
  extractScreenLines,
  findWaitingMatch,
  findStructuralWaitingMatch,
  findManagedStructuralWaitingMatch,
  isOutputQuiescent,
  isWaitingCwdExcluded,
  matchesWaiting,
  nextLinesBeforeInput,
  nextWaitingOnset,
  nextWaitingState,
  normalizeWaitingExcludeCwdPatterns,
  sameIgnoringWhitespace,
  selectReportedScreen,
  selectWaitingBuffer,
  selectPaneWaitingBuffer,
  shouldBeepForWaiting,
  stripVolatileForKey,
  waitingCheckDelayMs,
};
});
