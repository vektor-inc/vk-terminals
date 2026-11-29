'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseQuery, parseLines, readPage } = require('../utils/mobileChat');

test('query accepts pane and bounded cursor only', () => {
  assert.deepEqual(parseQuery(new URLSearchParams('termId=3&before=1024')), { termId: '3', before: 1024 });
  for (const query of ['termId=0', 'termId=3&session=x', 'termId=3&before=-1', 'termId=3&before=99999999999999']) {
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
