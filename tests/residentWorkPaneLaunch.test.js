'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { withoutResidentCredentials } = require('../utils/residentWorkPaneLaunch');
const { writePromptArgument, discardPromptArgument } = require('../utils/addonWidgets');

test('依頼文をコマンドやオプションとして解釈せず、改行・引用・先頭の記号も一つの引数として渡す', () => {
  for (const text of ['-option', '/command', '!command', '引用 "\'\n$(echo injected) `echo injected`']) {
    const prompt = writePromptArgument(text);
    try {
      const output = execFileSync('/bin/sh', ['-c', `set ${prompt.argument}; printf '%s' "$1"`], { encoding: 'utf8' });
      assert.equal(output, text);
    } finally { discardPromptArgument(prompt.file); }
  }
});
test('通常の環境は保ち、常駐専用の資格情報・アクセス先を作業に継承しない', () => {
  assert.deepEqual(withoutResidentCredentials({ PATH: '/bin', HOME: '/tmp', VK_TERMINALS_RESIDENT_ID: 'secret', VK_RESIDENT_TOKEN: 'secret', RESIDENT_ACCESS: 'secret', VK_TERMINALS_MCP: 'secret' }), { PATH: '/bin', HOME: '/tmp' });
});
