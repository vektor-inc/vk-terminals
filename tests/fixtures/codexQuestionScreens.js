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
  { name: '選択肢のないフッター', screen: '説明です\n  enter submit   ⌃] skip   ⇧→ main prompt', accept: false },
  { name: '選択肢とフッターの間に本文', screen: focused.replace('  enter submit', '説明です\n  enter submit'), accept: false },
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
];
