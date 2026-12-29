'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isInputAccepted, checkInputAccepted } = require('../utils/residentInputReady');

const claude = { engine: 'claude', bracketedPaste: true, cursorX: 2, cursorY: 1,
  lines: [{ text: '────' }, { text: '❯ ' }, { text: '────' }, { text: '? for shortcuts' }] };
const codex = text => ({ engine: 'codex', bracketedPaste: true, cursorX: 2, cursorY: 0,
  lines: [{ text: `› ${text}` }, { text: '' }, { text: '  ? for shortcuts' }] });

test('起動したエンジンの入力欄が出ていれば、受け付けたと確かめる', () => {
  assert.equal(isInputAccepted(claude, 'claude'), true);
  assert.equal(isInputAccepted(codex(''), 'codex'), true);
});

test('画面が無い・別のエンジン・貼り付けモードが無効・確認待ち・選択肢・入力欄なしは、確かめられない', () => {
  assert.equal(isInputAccepted(null, 'claude'), false);
  assert.equal(isInputAccepted(claude, 'codex'), false);
  assert.equal(isInputAccepted({ ...claude, bracketedPaste: false }, 'claude'), false);
  assert.equal(isInputAccepted({ ...claude, structuralWaiting: true }, 'claude'), false);
  assert.equal(isInputAccepted({ ...claude, externalWaiting: true }, 'claude'), false);
  assert.equal(isInputAccepted({ ...claude, lines: [{ text: 'Sign in' }] }, 'claude'), false);
  assert.equal(isInputAccepted(codex('1. Sign in with ChatGPT'), 'codex'), false);
});

test('画面を取れないときは false', async () => {
  assert.equal(await checkInputAccepted({ screen: async () => { throw new Error('gone'); }, termId: '1', engine: 'claude' }), false);
  assert.equal(await checkInputAccepted({ screen: async () => claude, termId: '1', engine: 'claude' }), true);
});
