const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../renderer/residentRoomModel');
test('起動可否と定義・読めない記録を含む履歴で行を決める', () => {
  assert.equal(M.roomVisible(true, [], { corrupt: ['bad'] }), true);
  assert.equal(M.roomVisible(true, [], { unavailable: ['busy'] }), true);
  assert.equal(M.roomVisible(false, [{}], { threads: [{}] }), false);
  assert.equal(M.roomVisible(true, [], { threads: [] }), false);
  assert.equal(M.blocked({ limitReached: true }), true);
  assert.equal(M.threadStatus({ stopped: true }), '停止済み');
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
  assert.equal(M.recordOnly(message), false);
  assert.deepEqual(M.deliveryNotes(message, [{ kind: 'message', seq: 20, to: 'a', state: 'unread' }]), []);
  assert.deepEqual(M.deliveryNotes(message, [{ kind: 'message', seq: 20, to: 'a', state: 'dropped' }]), ['@A は届いていません']);
  assert.deepEqual(M.deliveryNotes(message, [{ kind: 'message', seq: 20, to: 'a', state: 'unconfirmed' }]), ['@A は届いたか確認できませんでした']);
  assert.equal(M.recordOnly({ mentions: [{ status: 'limit-reached' }] }), false);
  assert.equal(M.recordOnly({ mentions: [{ status: 'thread-stopped' }] }), true);
});

test('A5: 受理後に届かなくなった4理由と未知の理由を区別する', () => {
  const message = { seq: 1, mentions: [{ id: 'a', name: 'A', status: 'queued' }] };
  for (const [reason, text] of Object.entries({ 'recipient-stopped': '停止されたため', 'recipient-removed': '削除されたため', 'thread-stopped': 'スレッドが止められたため', 'invalid-text': '本文を届けられない形式のため', unknown: '', toString: '' })) {
    assert.deepEqual(M.deliveryNotes(message, [{ kind: 'message', seq: 1, to: 'a', state: 'dropped', reason }]), [`@A は${text}届いていません`]);
  }
});

test('#785 U2: 上限で届かない相手だけを注記し、混在した返事を記録専用にしない', () => {
  const message = { seq: 1, author: { kind: 'human' }, mentions: [{ id: 'a', name: 'ハル', status: 'queued' }, { id: 'b', name: 'ハルカ', status: 'limit-reached' }] };
  assert.equal(M.recordOnly(message), false);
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
