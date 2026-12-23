'use strict';
// #784: 系統×利用者状態。plain_text で無効な操作は screen を持たせない。
const drafts = [
  ['何も書いていない', ''],
  ['1行の書きかけ', 'draft'],
  ['複数行の書きかけ', 'first\n  second\n  third'],
  ['箇条書き', 'list\n  • item\n  ◦ item\n  ▸ item\n  └ item'],
  ['コード引用', 'code\n  ```js\n  const answer = 1;\n  ```\n  ~~~'],
  ['番号付きの行', 'list\n  1. first\n  2. second'],
  ['フッターに似た文', 'instructions\n  enter submit   ⌃] skip   ⇧→ main prompt\n  enter to submit answer | esc to interrupt'],
  ['折りたたみ案内に似た文', 'example\n  > ? 1 question\n  > ⇧← to answer'],
  ['選択肢を選択', null],
  ['メモ・Otherを書きかけ', 'notes draft\n  continued'],
  ['シェル入力 !', 'echo hello'],
  ['Vimモード', 'draft\n  -- NORMAL --'],
  ['履歴検索', 'earlier answer\n  reverse-i-search: e  enter accept · esc'],
  ['補完一覧', '/app'],
  ['回答完了して通常入力欄', null],
];
const summary = '  ? 1 question\n    ⇧← to answer';
const footer = '  enter submit   ⌃] skip   ⇧→ main prompt';
const rows = [];
for (const system of ['request_user_input', 'async_questions', '折りたたみ']) {
  for (const [state, draft] of drafts) {
    const name = `状態表: ${system} / ${state}`;
    if ((system !== '折りたたみ' && ['シェル入力 !', '補完一覧'].includes(state))
      || (system === '折りたたみ' && ['選択肢を選択', 'メモ・Otherを書きかけ'].includes(state))) {
      rows.push({ name, reason: system === '折りたたみ' ? '選択肢・メモ欄なし' : 'plain_textで無効' });
      continue;
    }
    if (state === '回答完了して通常入力欄') {
      rows.push({ name, screen: '› Ask Codex to do anything\n  custom-model · ~/work', accept: false });
      continue;
    }
    let screen;
    if (system === '折りたたみ') {
      const prompt = state === 'シェル入力 !' ? '!' : '›';
      const completion = state === '補完一覧' ? '› /app  continue this session\n  /approve  approve retry\n' : '';
      screen = summary + '\n' + completion + prompt + ' ' + draft;
    } else {
      const options = state === '選択肢を選択' || state === 'メモ・Otherを書きかけ'
        ? '  › 1. First\n    2. Other\n' : '';
      const input = state === '選択肢を選択' ? '' : '  ' + (draft || 'Type your answer');
      screen = system === 'request_user_input'
        ? '  Question 1/1 (1 unanswered)\n  Share details\n' + options + input
          + '\n  enter to submit answer | esc to interrupt'
        : '  Share details\n' + options + input + '\n' + footer;
    }
    rows.push({ name, screen, accept: true });
  }
}
// 上の引用を表示したあと新しい質問が届く／Ultra でメイン入力欄へ戻る操作。
rows.push(
  { name: '上の引用案内より下の本物の案内を採用', screen: '```text\n' + summary + '\n```\n' + summary + '\n› draft', accept: true },
  { name: '折りたたみとUltra入力記号', screen: summary + '\n» draft\n  continued', accept: true },
  { name: '非同期のprev questionで自由入力中', screen: '  draft\n' + footer.replace('main prompt', 'prev question'), accept: true },
  { name: '非同期の移動だけでは送信操作が不足', screen: '  draft\n  ⇧→ main prompt', accept: false },
  { name: '折りたたみの補完後に処理再開', screen: summary + '\n› /app\n  /approve\n› /ap\n• Continuing', accept: false },
);
module.exports = rows;
