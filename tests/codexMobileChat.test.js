'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseCodexLines, findCodexSessionFile, readPage } = require('../utils/mobileChat');

const fixture = fs.readFileSync(path.join(__dirname, 'fixtures', 'codex-rollout-0.172.0.jsonl'), 'utf8');

test('0.172.0 rollout adopts response_item once and hides injected context, reasoning and outputs', () => {
  assert.deepEqual(parseCodexLines(fixture.trim().split('\n')), [
    { role: 'user', text: '画像について', tools: [] },
    { role: 'user', text: '質問です', tools: [] },
    { role: 'assistant', text: '回答です', tools: ['shell_command', 'view_image'] },
  ]);
});

test('bounded discovery matches session_meta and rejects links and unrelated sessions', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-mobile-')));
  try {
    const sessions = path.join(root, 'sessions');
    const nested = path.join(sessions, 'arbitrary', 'layout');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, 'rollout.jsonl'), fixture);
    fs.symlinkSync(path.join(nested, 'rollout.jsonl'), path.join(sessions, 'linked.jsonl'));
    const found = await findCodexSessionFile('synthetic-session-001', [sessions]);
    assert.equal(found.filename, path.join(nested, 'rollout.jsonl'));
    assert.equal(await findCodexSessionFile('other', [sessions]), null);
    assert.equal(readPage({ session: 'synthetic-session-001', codexFile: found }).messages.at(-1).text, '回答です');
    fs.rmSync(path.join(nested, 'rollout.jsonl'));
    assert.equal(readPage({ session: 'synthetic-session-001', codexFile: found }), null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
