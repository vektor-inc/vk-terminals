'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseQuery, parseLines, readPage } = require('../utils/mobileChat');

test('query accepts pane and bounded cursor only', () => {
  assert.deepEqual(parseQuery(new URLSearchParams('termId=3&before=1024')), { termId: '3', before: 1024, after: null, view: null });
  assert.deepEqual(parseQuery(new URLSearchParams('termId=3&view=card')), { termId: '3', before: null, after: null, view: 'card' });
  assert.deepEqual(parseQuery(new URLSearchParams('termId=3&after=0')), { termId: '3', before: null, after: 0, view: null });
  for (const query of ['termId=3&view=all', 'termId=0', 'termId=3&session=x', 'termId=3&before=-1', 'termId=3&before=99999999999999', 'termId=3&after=1&before=2', 'termId=3&after=1&view=card']) {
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
    row('user', '[Request interrupted by user]'), row('user', '[Request interrupted by user for tool use]'), row('user', 'compact', { isCompactSummary: true }),
    row('assistant', 'hidden', { isApiErrorMessage: true }),
    row('assistant', 'hidden', { isVisibleInTranscriptOnly: true }),
    row('assistant', [{ type: 'text', text: '回答' }]),
    row('assistant', [{ type: 'tool_use', name: 'Read' }]),
    row('assistant', [{ type: 'tool_use', name: 'Bash' }]),
    row('assistant', '<?php echo 1;'), row('assistant', '<div>回答</div>'),
  ]);
  assert.deepEqual(messages, [
    { role: 'user', text: '質問', tools: [] },
    { role: 'assistant', text: '回答\n\n<?php echo 1;\n\n<div>回答</div>', tools: ['Read', 'Bash'] },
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

test('every complete row appears exactly once across all byte pages', () => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-chat-pages-')));
  try {
    const dir = path.join(homeDir, '.claude', 'projects', 'project'); fs.mkdirSync(dir, { recursive: true });
    const expected = Array.from({ length: 3500 }, (_, i) => `${i}:全角${'x'.repeat(i % 1000)}`);
    expected.splice(700, 0, `huge:${'漢'.repeat(400000)}`, `larger:${'漢'.repeat(800000)}`);
    const file = path.join(dir, 'new.jsonl');
    fs.writeFileSync(file, expected.map(text => JSON.stringify({ type: 'user', message: { content: text } }) + '\n').join(''));
    const actual = []; let before = null; let pages = 0;
    do {
      const page = readPage({ session: 'new', project: 'project', before }, { homeDir });
      actual.unshift(...page.messages.map(message => message.text));
      assert.ok(page.before === null || before === null || page.before < before);
      before = page.before;
      assert.ok(++pages < 20);
    } while (before !== null);
    assert.deepEqual(actual, expected);
  } finally { fs.rmSync(homeDir, { recursive: true, force: true }); }
});

test('after reads only complete appended rows and card expands past tool-heavy tail', () => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-chat-after-')));
  try {
    const dir = path.join(homeDir, '.claude', 'projects', 'project'); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'new.jsonl');
    const row = (type, content) => JSON.stringify({ type, message: { content } }) + '\n';
    fs.writeFileSync(file, row('user', '質問') + row('assistant', '回答') + Array.from({ length: 800 }, () => row('assistant', [{ type: 'tool_use', name: 'Read' }])).join(''));
    const card = readPage({ session: 'new', project: 'project', before: null, view: 'card' }, { homeDir });
    assert.deepEqual(card.messages.map(message => message.text), ['質問', '回答']);
    const first = readPage({ session: 'new', project: 'project', before: null }, { homeDir });
    fs.appendFileSync(file, row('assistant', '追記') + '{unfinished');
    const delta = readPage({ session: 'new', project: 'project', after: first.end }, { homeDir });
    assert.deepEqual(delta.messages.map(message => message.text), ['追記']);
    assert.equal(delta.end, fs.statSync(file).size - '{unfinished'.length);
    assert.equal(delta.more, false);
    const unfinished = readPage({ session: 'new', project: 'project', after: delta.end }, { homeDir });
    assert.deepEqual(unfinished.messages, []);
    assert.equal(unfinished.more, false);
  } finally { fs.rmSync(homeDir, { recursive: true, force: true }); }
});

test('card reaches the start after tool results and keeps the user question without truncation', () => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-chat-no-body-')));
  try {
    const dir = path.join(homeDir, '.claude', 'projects', 'project'); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'new.jsonl');
    const row = (type, content) => JSON.stringify({ type, message: { content } }) + '\n';
    for (const size of [30, 100, 500]) {
      fs.writeFileSync(file, row('user', '質問') + Array.from({ length: size }, () => row('user', [{ type: 'tool_result', content: 'x'.repeat(1024) }])).join(''));
      const card = readPage({ session: 'new', project: 'project', view: 'card' }, { homeDir });
      assert.deepEqual(card.messages.map(message => message.text), ['質問']);
      assert.equal(card.truncated, false);
    }
  } finally { fs.rmSync(homeDir, { recursive: true, force: true }); }
});

test('oversized row is skipped while the cursor keeps moving', () => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-chat-oversize-')));
  try {
    const dir = path.join(homeDir, '.claude', 'projects', 'project'); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'new.jsonl');
    const row = text => JSON.stringify({ type: 'user', message: { content: text } }) + '\n';
    fs.writeFileSync(file, row('first') + row('x'.repeat(9 * 1024 * 1024)) + row('last'));
    let before = null; let attempts = 0; const found = [];
    do {
      const page = readPage({ session: 'new', project: 'project', before }, { homeDir });
      found.push(...page.messages.map(message => message.text));
      if (before !== null && page.before !== null) assert.ok(page.before < before);
      before = page.before;
      assert.ok(++attempts < 20);
    } while (before !== null);
    assert.deepEqual(found.filter(text => text !== 'x'.repeat(9 * 1024 * 1024)).sort(), ['first', 'last']);
  } finally { fs.rmSync(homeDir, { recursive: true, force: true }); }
});

test('card and latest page report when long work records hide the last body', () => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-chat-tail-')));
  try {
    const dir = path.join(homeDir, '.claude', 'projects', 'project'); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'new.jsonl');
    const row = (type, content) => JSON.stringify({ type, message: { content } }) + '\n';
    for (const size of [1100 * 1024, 1500 * 1024]) {
      fs.writeFileSync(file, row('user', '質問') + row('assistant', '回答') + Array.from({ length: Math.ceil(size / 1024) }, () => row('user', [{ type: 'tool_result', content: 'x'.repeat(1024) }])).join(''));
      const card = readPage({ session: 'new', project: 'project', view: 'card' }, { homeDir });
      const latest = readPage({ session: 'new', project: 'project' }, { homeDir });
      assert.deepEqual(card.messages, []);
      assert.equal(card.truncated, true);
      assert.ok(latest.before);
      assert.equal(latest.truncated, true);
    }
    fs.writeFileSync(file, row('user', '質問') + row('assistant', '回答') + row('user', [{ type: 'tool_result', content: 'x'.repeat(1200 * 1024) }]));
    const longLine = readPage({ session: 'new', project: 'project', view: 'card' }, { homeDir });
    assert.deepEqual(longLine.messages.map(message => message.text), ['質問', '回答']);
  } finally { fs.rmSync(homeDir, { recursive: true, force: true }); }
});

test('after pages stop at the read bound and resume without losing rows', () => {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-chat-delta-')));
  try {
    const dir = path.join(homeDir, '.claude', 'projects', 'project'); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'new.jsonl');
    const expected = Array.from({ length: 3000 }, (_, i) => `${i}:${'x'.repeat(500)}`);
    expected.splice(2200, 0, `long:${'x'.repeat(1200 * 1024)}`);
    const row = text => JSON.stringify({ type: 'user', message: { content: text } }) + '\n';
    fs.writeFileSync(file, expected.map(row).join(''));
    let after = 0; const actual = []; let pages = 0;
    do {
      const page = readPage({ session: 'new', project: 'project', after }, { homeDir });
      assert.ok(page.end > after);
      assert.ok(page.end - after <= 8 * 1024 * 1024);
      actual.push(...page.messages.map(message => message.text));
      after = page.end;
      if (!page.more) break;
      assert.ok(++pages < 10);
    } while (true);
    assert.deepEqual(actual, expected);
  } finally { fs.rmSync(homeDir, { recursive: true, force: true }); }
});
