'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseQuery, parseLines, readPage } = require('../utils/mobileChat');

test('query accepts pane and bounded cursor only', () => {
  assert.deepEqual(parseQuery(new URLSearchParams('termId=3&before=1024')), { termId: '3', before: 1024, view: null });
  assert.deepEqual(parseQuery(new URLSearchParams('termId=3&view=card')), { termId: '3', before: null, view: 'card' });
  for (const query of ['termId=3&view=all', 'termId=0', 'termId=3&session=x', 'termId=3&before=-1', 'termId=3&before=99999999999999']) {
    assert.equal(parseQuery(new URLSearchParams(query)), null);
  }
});

test('excludes tool result, sidechain, meta and duplicate rows', () => {
  const rows = [
    { type: 'user', uuid: 'a', message: { content: 'hello' } },
    { type: 'user', uuid: 'a', message: { content: 'duplicate' } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'secret' }] } },
    { type: 'assistant', isSidechain: true, message: { content: 'hidden' } },
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'tool_use', name: 'Read' }, { type: 'text', text: 'answer /tmp/a' }] } },
  ];
  assert.deepEqual(parseLines([...rows.map(row => JSON.stringify(row)), '{bad']), [
    { role: 'user', text: 'hello', tools: [] },
    { role: 'assistant', text: 'answer /tmp/a', tools: ['Read'] },
  ]);
});

test('pages a resumed or cleared session by explicit owner without reading unfinished tail', () => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-chat-')));
  try {
    const dir = path.join(homeDir, '.claude', 'projects', 'project'); fs.mkdirSync(dir, { recursive: true });
    const line = (text) => JSON.stringify({ type: 'user', message: { content: text } }) + '\n';
    fs.writeFileSync(path.join(dir, 'new.jsonl'), line('first') + ' '.repeat(1024 * 1024) + '\n' + line('last') + '{unfinished');
    const first = readPage({ session: 'new', project: 'project', before: null }, { homeDir });
    assert.equal(first.messages.at(-1).text, 'last');
    assert.ok(first.before > 0);
    assert.equal(readPage({ session: '../old', project: 'project', before: null }, { homeDir }), null);
    assert.equal(readPage({ session: 'old', project: 'project', before: null }, { homeDir }), null);
  } finally { fs.rmSync(homeDir, { recursive: true, force: true }); }
});

test('combines consecutive assistant content blocks and hides internal notifications', () => {
  const row = (type, content, extra = {}) => JSON.stringify({ type, message: { content }, ...extra });
  const messages = parseLines([
    row('user', '質問'), row('user', '<command-message>内部'),
    row('user', '<local-command-stdout>内部'), row('user', '<bash-input>内部'),
    row('user', '[Request interrupted by user]'), row('user', 'compact', { isCompactSummary: true }),
    row('assistant', 'hidden', { isApiErrorMessage: true }),
    row('assistant', 'hidden', { isVisibleInTranscriptOnly: true }),
    row('assistant', [{ type: 'text', text: '回答' }]),
    row('assistant', [{ type: 'tool_use', name: 'Read' }]),
    row('assistant', [{ type: 'tool_use', name: 'Bash' }]),
  ]);
  assert.deepEqual(messages, [
    { role: 'user', text: '質問', tools: [] },
    { role: 'assistant', text: '回答', tools: ['Read', 'Bash'] },
  ]);
});

test('advances byte cursor over large rows and accepts a linked config root', () => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-chat-large-')));
  try {
    const actual = path.join(homeDir, 'actual', 'projects', 'project'); fs.mkdirSync(actual, { recursive: true });
    fs.symlinkSync(path.join(homeDir, 'actual'), path.join(homeDir, '.claude'));
    const file = path.join(actual, 'new.jsonl');
    const line = text => JSON.stringify({ type: 'user', message: { content: text } }) + '\n';
    fs.writeFileSync(file, line('先頭') + line('x'.repeat(2 * 1024 * 1024)) + line('末尾'));
    const first = readPage({ session: 'new', project: 'project', before: null }, { homeDir });
    assert.equal(first.messages.at(-1).text, '末尾');
    assert.ok(first.before > 0);
    const second = readPage({ session: 'new', project: 'project', before: first.before }, { homeDir });
    assert.equal(second.messages[0].text, '先頭');
    assert.equal(readPage({ session: 'new', project: '..', before: null }, { homeDir }), null);
  } finally { fs.rmSync(homeDir, { recursive: true, force: true }); }
});
