'use strict';
// #784: 仕様書「質問待ちの保持」の受理・拒否表。実画面と既存の実画面記録を基準にする。
const { screen: live } = require('./pane-send/codex-question-live.json');
const queued = '◦ Working (35s • esc to interrupt)\n• Queued follow-up inputs\n  ? 1 question · 10s\n    ⇧← to answer';
const focused = '◦ Working (57s • esc to interrupt)\n続けますか\n  › 1. はい\n    2. いいえ\n    3. Other\n\n  enter submit   ⌃] skip   ⇧→ main prompt';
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
];
