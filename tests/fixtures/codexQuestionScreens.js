'use strict';
// #784: 仕様書「質問待ちの保持」の受理・拒否表。実画面と既存の実画面記録を基準にする。
const { screen: live } = require('./pane-send/codex-question-live.json');
const queued = '◦ Working (35s • esc to interrupt)\n• Queued follow-up inputs\n  ? 1 question · 10s\n    ⇧← to answer';
const focused = '◦ Working (57s • esc to interrupt)\n続けますか\n  › 1. はい\n    2. いいえ\n    3. Other\n\n  enter submit   ⌃] skip   ⇧→ main prompt';
// 必要な画面のみ転記（行末空白を除去）。出典:
// https://github.com/openai/codex/tree/rust-v0.178.0/codex-rs/tui/src/bottom_pane/request_user_input/snapshots
const official = {
  "long_option_text": "  Question 1/1 (1 unanswered)\n  Choose one option.\n\n  › 1. Job: running/completed/failed/expired; Run/Experiment: succeeded/failed/    Keep async job statuses for\n       unknown (Recommended when triaging long-running background work and status  progress tracking and include\n       transitions)                                                                enough context for debugging\n                                                                                   retries, stale workers, and\n                                                                                   unexpected expiration paths.\n    2. Add a short status model                                                    Simpler labels with less detail for\n                                                                                   quick rollouts.\n\n  tab to add notes | enter to submit answer | esc to interrupt",
  "multi_question_first": "  Question 1/2 (2 unanswered)\n  Choose an option.\n\n  › 1. Option 1  First choice.\n    2. Option 2  Second choice.\n    3. Option 3  Third choice.\n\n  tab to add notes | enter to submit answer | ←/→ to navigate questions | esc to interrupt",
  "multi_question_last": "  Question 2/2 (2 unanswered)\n  Share details.\n\n  › Type your answer (optional)\n\n\n\n\n\n  enter to submit all | ⌃p / ⌃n change question | esc to interrupt",
  "options_notes_visible": "  Question 1/1 (1 unanswered)\n  Choose an option.\n\n  › 1. Option 1  First choice.\n    2. Option 2  Second choice.\n    3. Option 3  Third choice.\n\n  › Add notes\n\n\n\n\n\n  tab or esc to clear notes | enter to submit answer",
  "footer_wrap": "  Question 1/2 (2 unanswered)\n  Choose an option.\n\n    1. Option 1  First choice.\n  › 2. Option 2  Second choice.\n    3. Option 3  Third choice.\n\n  tab to add notes | enter to submit answer\n  ←/→ to navigate questions | esc to interrupt",
  "hidden_options_footer": "  Question 1/1 (1 unanswered)\n  What would you like to do next?\n\n    2. Run tests      Pick a crate and run its tests.\n    3. Review a diff  Summarize or review current changes.\n  › 4. Refactor       Tighten structure and remove dead code.\n\n  option 4/5 | tab to add notes | enter to submit answer | esc to interrupt",
  "auto_resolution_countdown": "  Question 1/3 (3 unanswered) · auto-resolves in 1m 00s\n  Choose an option.\n\n  › 1. Option 1  First choice.\n    2. Option 2  Second choice.\n    3. Option 3  Third choice.\n\n  tab to add notes | enter to submit answer | ←/→ to navigate questions | esc to interrupt",
  "freeform": "  Question 1/1 (1 unanswered)\n  Share details.\n\n  › Type your answer (optional)\n\n\n\n  enter to submit answer | esc to interrupt"
};
// 出典: openai/codex rust-v0.178.0、tui/src/bottom_pane/async_questions/snapshots。
// 回帰に必要な画面だけ転記。全記録の照合結果は docs/codex-question-ui-audit.md。
const asyncOfficial = {
  "question_inline_history_search": "\n  2 of 2\n  Second\n\n    11. Option 11\n    12. Option 12\n  › 13. earlier answer\n        reverse-i-search: e  enter accept · esc\n\n  enter submit   ⌃] skip   option 13/13\n  ⇧→ prev question",
  "question_multiline": "\n  1 of 2\n\n  Run this command:\n\n  printf '診 断 '\n\n  Then review the diagnostics\n  (https://example.com/diagnostics?view=full)?\n\n  Type your answer\n\n  enter submit   ⌃] skip   ⇧→ main prompt\n  ⇧← next question",
  "question_named_other": "\n  2 of 2\n  Second\n\n  › 1. Other\n    2. Other (write an answer)\n\n  enter submit   ⌃] skip   ⇧→ prev question",
  "question_wrapped_named_option": "\n  Second\n\n  › 1. A suggested answer that is\n       long enough to wrap across\n       multiple rows\n    2. Other\n\n  enter submit   ⌃] skip\n  ⇧→ main prompt",
  "question_wrapped_other": "\n  Second\n\n    1. A suggested answer that is\n       long enough to wrap across\n       multiple rows\n  › 2. An alternative answer that\n       wraps across several option\n       rows\n\n  enter submit   ⌃] skip\n  ⇧→ main prompt",
  "question_wrapped_selected_option": "\n  Second\n\n  › 2. A suggested answer that is\n       long enough to wrap across\n       multiple rows\n\n  enter submit   ⌃] skip\n  option 2/3   ⇧→ main prompt",
  "question_wrapped_url": "\n  2 of 2\n  Review this change\n  (https://github.com/openai/codex/\n  pull/12345?diff=split)?\n\n  › 1. Named\n    2. Other\n\n  enter submit   ⌃] skip\n  ⇧→ prev question",
  "question_capped_other": "\n  Second\n\n    1. A suggested answer that is long enough to\n       wrap across multiple rows\n  › 2. long draft\n       long draft\n       long draft\n       long draft\n       long draft\n       long draft\n       long draft\n\n\n  enter submit   ⌃] skip   ⇧→ main prompt"
};
// 保存済み画面の履歴を除き、最後のメイン入力欄とその下だけを組み合わせる。
function mainInputScreen(file) {
  const lines = require('./pane-send/' + file + '.json').lines.map(line => line.text);
  return lines.slice(lines.findLastIndex(line => /^[ \t]*›/.test(line))).join('\n');
}
const footer = 'tab to add notes | enter to submit answer | esc to interrupt';
const heading = '  Question 1/2 (2 unanswered)';
const wrapped = '  › 1. First choice\n       wrapped description\n\n    2. Second choice\n       wrapped again\n\n';
module.exports = [
  { name: '保存済み実画面', screen: live, accept: true },
  { name: '折りたたまれた質問', screen: queued, accept: true },
  { name: '質問とメイン入力欄', screen: queued + '\n \n› Ask Codex to do anything\n  GPT-6.3-Astra medium · ~/work\n  · CHECK784\n  ← for agents · ? for shortcuts', accept: true },
  { name: '回答欄の操作フッター', screen: focused, accept: true },
  { name: '回答欄の末尾空行', screen: focused + '\n \n\t', accept: true },
  ...['Continue? [y/N]', 'Press Enter to continue', 'Yes, allow', 'Allow once', 'Esc to cancel'].map(text => ({
    name: '処理中の本文: ' + text, screen: text + '\n◦ Working (1s • esc to interrupt)', accept: false,
  })),
  { name: '次の依頼の入力後に前の説明が残る', screen: 'Press Enter to continue\n› 次の調査をお願いします\n◦ Working (1s • esc to interrupt)', accept: false },
  { name: '引用された質問案内', screen: '> ? 1 question · 10s\n> ⇧← to answer', accept: false },
  { name: 'コード内の質問案内', screen: '```text\n' + queued + '\n```', accept: false },
  { name: '引用されたフッター', screen: '> › 1. はい\n> 2. いいえ\n> enter submit   ⌃] skip   ⇧→ main prompt', accept: false },
  { name: 'コード内の質問画面', screen: '```text\n' + focused + '\n```', accept: false },
  { name: 'フッター後に処理中の出力', screen: focused + '\n• Continuing work', accept: false },
  { name: '選択肢のないフッター', screen: '説明です\n  enter submit   ⌃] skip   ⇧→ main prompt', accept: true },
  { name: '選択肢とフッターの間に本文', screen: focused.replace('  enter submit', '説明です\n  enter submit'), accept: true },
  { name: '案内のない質問数だけ', screen: '? 1 question · 10s', accept: false },
  { name: '質問数のない操作案内だけ', screen: '⇧← to answer', accept: false },
  ...Object.entries(official).map(([name, screen]) => ({ name: '公式: ' + name, screen, accept: true })),
  { name: '画面上端にチルダ引用の終了行だけ残る', screen: '~~~\n' + live, accept: true },
  { name: '画面上端にコード引用の終了行だけ残る', screen: '```\n' + live, accept: true },
  { name: '見出しなしで説明が折り返す選択肢', screen: wrapped + footer, accept: true },
  { name: '旧フッターでも説明の折り返しを許す', screen: wrapped + 'enter submit   ⌃] skip   ⇧→ main prompt', accept: true },
  { name: '3行のフッター', screen: heading + '\n' + wrapped + 'tab to add notes\nenter to submit answer\nesc to interrupt', accept: true },
  { name: '5行のフッター', screen: heading + '\n' + wrapped + 'option 4/5\ntab to add notes\nenter to submit answer\n←/→ to navigate questions\nesc to interrupt', accept: true },
  { name: '案内部品の省略', screen: heading + '\n' + wrapped + 'tab to add notes\nenter to submit answer\n←/→ to navigate…\nesc to interrupt', accept: true },
  { name: '送信部品の省略は見出しを要求', screen: heading + '\nShare details.\nenter to submit…\nesc to interrupt', accept: true },
  { name: '作業継続宣言後の質問', screen: '状態：作業継続中\n' + official.multi_question_last, accept: true },
  { name: '回答後に残った選択肢', screen: wrapped + '• Answer submitted.\n› Ask Codex to do anything', accept: false },
  { name: '公式フッターの後で処理再開', screen: official.footer_wrap + '\n◦ Working (1s • esc to interrupt)', accept: false },
  { name: '折りたたみの後で処理再開', screen: queued + '\n• Continuing work', accept: false },
  { name: '折りたたみの後で回答済み', screen: queued + '\n• Answer submitted.\n› Ask Codex to do anything', accept: false },
  { name: '折りたたみをチルダで引用', screen: '~~~text\n' + queued + '\n~~~', accept: false },
  { name: '公式質問全体をコード引用', screen: '```text\n' + official.multi_question_last + '\n```', accept: false },
  { name: '公式質問全体を引用符で引用', screen: official.options_notes_visible.split('\n').map(l => '> ' + l).join('\n'), accept: false },
  { name: '選択肢だけを引用した本文', screen: '> 1. First\n> 2. Second\n' + footer, accept: false },
  { name: 'フッターだけを引用した本文', screen: wrapped + '> ' + footer, accept: false },
  { name: '送信なしのフッター', screen: heading + '\ntab to add notes | esc to interrupt', accept: false },
  { name: '未知のフッター部品', screen: heading + '\n' + footer + ' | continuing work', accept: false },
  { name: '既知部品と異なる省略', screen: heading + '\nenter to submit answer | esc to cancel…', accept: false },
  { name: '見出しなしの送信省略', screen: wrapped + 'enter to submit… | esc to interrupt', accept: false },
  { name: '省略で部品を識別不能', screen: heading + '\ne…', accept: false },
  { name: '選択肢より浅い本文行', screen: wrapped.replace('       wrapped again', '  narrative') + footer, accept: false },
  ...Object.entries(asyncOfficial).map(([name, screen]) => ({ name: '公式 async: ' + name, screen, accept: true })),
  ...['⇧← next question', '⇧← queued messages'].map(tip => ({
    name: '非同期の追加移動: ' + tip, screen: focused + '   ' + tip, accept: true,
  })),
  { name: '非同期の3行フッター', screen: '  1 of 2\n  Type your answer\n  enter submit\n  ⌃] skip\n  ⇧→ main prompt   ⇧← next question', accept: true },
  ...['enter submit', '⌃] skip', 'enter submit   ⌃] skip   unknown',
    'enter submit ⌃] skip ⇧→ main prompt'].map(tips => ({
    name: '非同期の不完全な文法: ' + tips, screen: '  1 of 2\n  Type your answer\n  ' + tips, accept: false,
  })),
  ...['codex-short-request-80', 'codex-784-hidden-hints', 'codex-short-request-plan'].map(file => ({
    name: '折りたたみと保存済み入力欄: ' + file,
    screen: queued + '\n' + mainInputScreen(file),
    accept: true,
  })),
  ...['› draft\n  continued draft\n  another line\n  custom-model medium\n  conversation name\n    wrapped name',
    '› draft\n  continued draft\n  tab to queue message',
    '› Ask Codex\n  100% context left', '› Ask Codex\n  ⚠ 5 warnings',
    '› Ask Codex\n  Plan mode (⇧tab to cycle)'].map(input => ({
    name: '折りたたみと入力欄の字下げ: ' + input, screen: queued + '\n' + input, accept: true,
  })),
  ...['• Continuing', '◦ Working (1s • esc to interrupt)', '▸ resumed', '```', '~~~',
    ' unindented continuation'].map(after => ({
    name: '入力欄後の本文・引用終端: ' + after, screen: queued + '\n› draft\n' + after, accept: false,
  })),
  ...['  └ running details', '  • Continuing', '  ◦ Working (1s • esc to interrupt)',
    '  ▸ resumed', '  ```', '  ~~~'].map(after => ({
    name: '入力欄後の本文・引用終端: ' + after, screen: queued + '\n› draft\n' + after, accept: true,
  })),
  ...require('./codexQuestionStates').filter(row => row.screen),
];
