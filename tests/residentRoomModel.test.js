const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../renderer/residentRoomModel');
test('起動可否と定義・読めない記録を含む履歴で行を決める', () => {
  assert.equal(M.roomVisible(true, [], { corrupt: ['bad'] }), true);
  assert.equal(M.roomVisible(true, [], { unavailable: ['busy'] }), true);
  assert.equal(M.roomVisible(false, [{}], { threads: [{}] }), false);
  assert.equal(M.roomVisible(true, [], { threads: [] }), false);
  assert.equal(M.blocked({ limitReached: true }), true);
  assert.equal(M.threadStatus({ stopped: true }), '一時停止中');
  assert.equal(M.threadStatus({ stopped: true, limitReached: true }), '一時停止中');
});
test('初回既読・後から追加・壊れた値・削除の掃除と件数の縮小', () => {
  const threads = [{ id: 'a', messageCount: 3 }, { id: 'b', messageCount: 2 }];
  assert.deepEqual(M.reconcileRead(threads, null), { a: 3, b: 2 });
  const read = M.reconcileRead(threads, { a: 1, missing: 9, b: '2' });
  assert.deepEqual(read, { a: 1, b: 0 });
  assert.equal(M.unreadCount(threads, read), 4);
  assert.deepEqual(M.reconcileRead(threads, { a: 99, b: -1 }), { a: 3, b: 0 });
});
test('名前の空白・大文字小文字・メール境界・停止候補の循環', () => {
  assert.equal(M.mentionQuery('a@b', 3), null);
  assert.equal(M.mentionQuery('@a\nb', 4), null);
  assert.deepEqual(M.mentionQuery('（@Foo B', 7), { start: 1, end: 7, query: 'Foo B' });
  const items = M.candidates([{ name: 'Foo Bar' }, { name: 'foo baz', stopped: true }], 'FOO B');
  assert.equal(items.length, 2);
  assert.equal(M.nextCandidate(items, 0, 1), 0);
  assert.equal(M.nextCandidate([{ stopped: true }], -1, 1), -1);
});
test('メンションは最長一致し HTML は文字列として残す', () => {
  const parts = M.splitMentions('<img> @Foo Bar a@Foo @Foo2', [{ name: 'Foo' }, { name: 'Foo Bar' }]);
  assert.deepEqual(parts.filter(p => p.mention).map(p => p.text), ['@Foo Bar']);
  assert.equal(parts.map(p => p.text).join(''), '<img> @Foo Bar a@Foo @Foo2');
});
test('投稿時の状態と宛先ごとの取り下げ・不明を区別し、到達発言は配達対象', () => {
  const message = { seq: 20, mentions: [{ id: 'a', name: 'A', status: 'queued' }] };
  assert.deepEqual(M.deliveryNotes(message, [{ kind: 'message', seq: 20, to: 'a', state: 'unread' }]), []);
  assert.deepEqual(M.deliveryNotes(message, [{ kind: 'message', seq: 20, to: 'a', state: 'dropped' }]), ['@A は届いていません']);
  assert.deepEqual(M.deliveryNotes(message, [{ kind: 'message', seq: 20, to: 'a', state: 'unconfirmed' }]), ['@A は届いたか確認できませんでした']);
  assert.deepEqual(M.deliveryNotes({ seq: 1, author: { kind: 'human' }, mentions: [{ id: 'a', name: '担当', status: 'thread-stopped' }] }), ['@担当 はスレッドを一時停止していたため届いていません']);
});

test('A5: 受理後に届かなくなった4理由と未知の理由を区別する', () => {
  const message = { seq: 1, mentions: [{ id: 'a', name: 'A', status: 'queued' }] };
  for (const [reason, text] of Object.entries({ 'recipient-stopped': '停止の指示を出したため', 'recipient-removed': '削除されたため', 'thread-stopped': 'スレッドを一時停止したため', 'invalid-text': '本文を届けられない形式のため', unknown: '', toString: '' })) {
    assert.deepEqual(M.deliveryNotes(message, [{ kind: 'message', seq: 1, to: 'a', state: 'dropped', reason }]), [`@A は${text}届いていません`]);
  }
});

test('#785 U2: 上限で届かない相手だけを注記し、混在した返事を記録専用にしない', () => {
  const message = { seq: 1, author: { kind: 'human' }, mentions: [{ id: 'a', name: 'ハル', status: 'queued' }, { id: 'b', name: 'ハルカ', status: 'limit-reached' }] };
  assert.deepEqual(M.deliveryNotes(message), ['@ハルカ は常駐同士の会話が終了し、要返事もないため届いていません']);
  assert.deepEqual(M.deliveryNotes({ ...message, author: { kind: 'resident' } }), ['@ハルカ は常駐同士の会話が終了したため届いていません']);
});

test('#787 カードの宛先は空欄と自動挿入だけを差し替え、手入力を守る', () => {
  const { cardDraft } = require('../renderer/residentRoomModel');
  assert.deepEqual(cardDraft('', 'ナツ', ''), { text: '@ナツ ', add: false });
  assert.deepEqual(cardDraft('@ハル ', 'ナツ', '@ハル '), { text: '@ナツ ', add: false });
  assert.deepEqual(cardDraft('@ハル 相談', 'ナツ', '@ハル '), { text: '@ハル 相談', add: true });
  assert.deepEqual(cardDraft('@ナツ 相談', 'ナツ', ''), { text: '@ナツ 相談', add: false });
  assert.deepEqual(cardDraft('@ハル ', 'ナツ', ''), { text: '@ハル ', add: true });
});
test('#787 続きは参加者で絞り要返事優先・新しい順で最大3件', () => {
  const { recentThreads } = require('../renderer/residentRoomModel');
  const threads = [1, 2, 3, 4, 5].map(id => ({ id, updatedAt: id, replyCount: id === 1 ? 1 : 0, participants: [{ id: id === 5 ? 'b' : 'a' }] }));
  assert.deepEqual(recentThreads(threads, 'a').map(t => t.id), [1, 4, 3]);
  assert.deepEqual(recentThreads(threads, 'none'), []);
});

// 短い名前を長い名前の一部として扱わない。
test('#787 宛先は全定義で最長一致した名前を比較する', () => {
  const agents = [{ name: 'ハル' }, { name: 'ハルカ' }, { name: 'アキ' }, { name: 'アキラ' }];
  for (const [text, name, expected] of [
    ['@ハルカ 相談', 'ハル', false], ['@ハル 相談', 'ハル', true],
    ['@アキラ', 'アキ', false], ['@アキ', 'アキ', true],
    ['本文\n@ハル', 'ハル', true], ['', 'ハル', false],
  ]) {
    assert.equal(M.hasRecipient(text, name, agents), expected, text);
    assert.equal(M.cardDraft(text, name, '', agents).add, !!text && !expected, text);
  }
});

test('#814 宛先の付け外しは最長一致で判定し、先頭の宛先の後ろへ並べる', () => {
  const agents = [{ name: '和田' }, { name: '和田2' }, { name: '植草' }, { name: 'wada' }, { name: 'wada2' }];
  for (const [text, name, expected] of [
    ['', '和田', '@和田 '],
    ['相談です', '和田', '@和田 相談です'],
    ['@和田 相談です', '植草', '@和田 @植草 相談です'],
    ['@和田 ', '植草', '@和田 @植草 '],
    ['@和田', '植草', '@和田 @植草 '],
    ['@和田\n本文', '植草', '@和田 @植草\n本文'],
    ['@和田さん', '植草', '@植草 @和田さん'],
    ['@和田2 確認', '和田', '@和田2 @和田 確認'],
    ['@wada2 確認', 'wada', '@wada2 @wada 確認'],
    ['@和田 @植草 相談', '和田', '@植草 相談'],
    ['@植草 @和田', '和田', '@植草'],
    ['@和田 @和田2', '和田', '@和田2'],
    ['@和田 ', '和田', ''],
    ['@和田\n本文', '和田', '本文'],
    ['本文 @和田 続き @和田', '和田', '本文 続き'],
    ['mail@wada 宛', 'wada', '@wada mail@wada 宛'],
  ]) {
    const result = M.toggleMention(text, name, agents);
    assert.equal(result.text, expected, JSON.stringify([text, name]));
  }
});

test('#814 宛先の付け外しは入力位置を保ち、空白を含む別の名前につなげない', () => {
  assert.deepEqual(M.toggleMention('相談', '和田', [{ name: '和田' }], 2), { text: '@和田 相談', caret: 6 });
  assert.deepEqual(M.toggleMention('@和田 相談', '和田', [{ name: '和田' }], 6), { text: '相談', caret: 2 });
  const agents = [{ name: '和田' }, { name: '和田 花子' }];
  const result = M.toggleMention('花子の件', '和田', agents);
  assert.equal(M.hasRecipient(result.text, '和田', agents), true);
  assert.equal(M.hasRecipient(result.text, '和田 花子', agents), false);
});

test('#814 改行で区切る場合も別の名前につなげず、押し直すと元の本文に戻る', () => {
  // 続く文の先頭の区切りと、その区切りを含む長い名前の組を掛け合わせる。
  for (const gap of [' ', '  ', '\u3000', '\t', '\n', ' \n']) {
    // 名前は改行を含まないため、改行の場合は半角空白の名前で確かめる。
    const agents = [{ name: '植草' }, { name: '和田' }, { name: `和田${gap[0] === '\n' ? ' ' : gap[0]}花子` }, { name: '和田 花子' }];
    for (const [head, separator] of [['', ''], ['', gap], ['@植草', gap]]) {
      const text = `${head}${separator}花子の件`;
      const added = M.toggleMention(text, '和田', agents);
      const label = JSON.stringify([text, added.text]);
      assert.equal(M.hasRecipient(added.text, '和田', agents), true, label);
      for (const { name } of agents.slice(2)) assert.equal(M.hasRecipient(added.text, name, agents), false, label);
      assert.equal(M.toggleMention(added.text, '和田', agents).text, text, label);
    }
  }
  const agents = [{ name: '植草' }, { name: '和田' }, { name: '和田 花子' }];
  assert.deepEqual(M.toggleMention('@植草 花子の件', '和田', agents, 8), { text: '@植草 @和田\n 花子の件', caret: 13 });
  assert.deepEqual(M.toggleMention('@植草 @和田\n 花子の件', '和田', agents, 13), { text: '@植草 花子の件', caret: 8 });
  // 続く文が無い場合は改行を足さない。
  for (const [text, expected] of [['', '@和田 '], ['@植草', '@植草 @和田 '], ['@植草 ', '@植草 @和田 ']]) {
    assert.equal(M.toggleMention(text, '和田', agents).text, expected, JSON.stringify(text));
  }
  // 手入力の字下げは、区切り用の改行とみなさない。
  assert.equal(M.toggleMention('@植草 @和田\n\u3000本文', '和田', agents).text, '@植草\n\u3000本文');
  assert.equal(M.toggleMention('@植草 @和田\n花子', '和田', [...agents, { name: '和田花子' }]).text, '@植草\n花子');
});

test('#814 間の宛先を外しても、直前の宛先を別の名前につなげない', () => {
  const agents = [{ name: '植草' }, { name: '和田' }, { name: '和田 花子' }];
  const result = M.toggleMention('@和田 @植草 花子の件', '植草', agents);
  assert.equal(result.text, '@和田\n 花子の件');
  assert.equal(M.hasRecipient(result.text, '和田', agents), true);
  assert.equal(M.hasRecipient(result.text, '和田 花子', agents), false);
});

test('#814 空行を段落の境目にし、段落内の改行は残す', () => {
  assert.deepEqual(M.paragraphs('a\nb\n\nc\r\n \u3000\r\n\nd\n'), ['a\nb', 'c', 'd']);
  assert.deepEqual(M.paragraphs('  字下げ'), ['  字下げ']);
  assert.deepEqual(M.paragraphs('\n\n'), []);
});

test('#814 同じ人の同じ日の発言だけを連続とし、アプリの記録は含めない', () => {
  const at = new Date(2026, 11, 26, 10).getTime();
  const human = { at, author: { kind: 'human' } };
  const wada = { at, author: { kind: 'resident', id: 'w', name: '和田' } };
  assert.equal(M.sameSpeaker(human, human), true);
  assert.equal(M.sameSpeaker(wada, wada), true);
  assert.equal(M.sameSpeaker(wada, human), false);
  assert.equal(M.sameSpeaker(wada, { at, author: { kind: 'resident', id: 'u', name: '和田' } }), false);
  assert.equal(M.sameSpeaker(human, { ...human, at: at + 86400000 }), false);
  assert.equal(M.sameSpeaker({ ...wada, workPane: {} }, wada), false);
  assert.equal(M.sameSpeaker({ at, author: { kind: 'system' } }, { at, author: { kind: 'system' } }), false);
  assert.equal(M.sameSpeaker(null, wada), false);
});

test('#814 アイコンの色は常駐ごとに安定し、白文字と 4.5:1 以上の差がある', () => {
  const author = { id: 'w', name: '和田' };
  assert.deepEqual(M.avatar(author), M.avatar({ ...author }));
  assert.equal(M.avatar(author).initial, '和');
  assert.equal(M.avatar({ name: '𠮷田' }).initial, '𠮷');
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '../renderer/residentRoom.css'), 'utf8');
  const colors = [...css.matchAll(/data-tone="(\d)"\] \{ background: #([0-9a-f]{6})/g)];
  assert.equal(colors.length, 8);
  for (const [, , hex] of colors) {
    const [r, g, b] = hex.match(/../g).map(v => parseInt(v, 16) / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    assert.ok(1.05 / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05) >= 4.5, hex);
  }
});

test('会話の題は文節で折り返す', () => {
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '../renderer/residentRoom.css'), 'utf8');
  const block = css.match(/\n\.resident-room-thread strong,\n\.resident-room-title-text \{([^}]*)\}/)?.[1];
  assert.match(block, /overflow-wrap: anywhere;/);
  assert.match(block, /word-break: auto-phrase;/);
  assert.match(block, /line-break: strict;/);
  // 後ろの指定で打ち消さない。
  for (const rule of css.matchAll(/\n\.resident-room-title-text \{([^}]*)\}/g)) assert.doesNotMatch(rule[1], /word-break: normal/);
});
