'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { createHeldKeyGuard, installHeldKeyGuard, isTextEntry } = require('../renderer/heldKeyGuard');

const el = (tagName, extra = {}) => ({ tagName, isConnected: true, ...extra });
const down = (key, target, extra = {}) => ({ key, target, repeat: false, ...extra });
const repeat = (key, target, extra = {}) => ({ key, target, repeat: true, ...extra });

test('isTextEntry は textarea・input・contenteditable だけを入力欄とする', () => {
  assert.equal(isTextEntry(el('TEXTAREA')), true);
  assert.equal(isTextEntry(el('INPUT')), true);
  assert.equal(isTextEntry(el('DIV', { isContentEditable: true })), true);
  assert.equal(isTextEntry(el('BUTTON')), false);
  assert.equal(isTextEntry(el('BODY')), false);
  assert.equal(isTextEntry(null), false);
});

test('入力欄以外で押し始め、いまの対象が別の要素なら、Enter と Space の繰り返しを遮る', () => {
  for (const key of ['Enter', ' ']) {
    const guard = createHeldKeyGuard();
    const start = el('BUTTON');
    assert.equal(guard.shouldBlock(down(key, start)), false);
    assert.equal(guard.shouldBlock(repeat(key, el('TEXTAREA'))), true);
    assert.equal(guard.shouldBlock(repeat(key, el('BUTTON'))), true);
    assert.equal(guard.shouldBlock(repeat(key, el('BODY'))), true);
  }
});

test('同じ要素の上での繰り返しは通す。押し始めた要素が DOM から消えていたら別の要素として遮る', () => {
  const guard = createHeldKeyGuard();
  const start = el('BUTTON');
  guard.shouldBlock(down('Enter', start));
  assert.equal(guard.shouldBlock(repeat('Enter', start)), false);
  start.isConnected = false;
  assert.equal(guard.shouldBlock(repeat('Enter', start)), true);
  assert.equal(guard.shouldBlock(repeat('Enter', el('TEXTAREA'))), true);
});

test('入力欄で押し始めた繰り返しは、対象が変わっても通す', () => {
  const guard = createHeldKeyGuard();
  guard.shouldBlock(down('Enter', el('TEXTAREA')));
  assert.equal(guard.shouldBlock(repeat('Enter', el('TEXTAREA'))), false);
  assert.equal(guard.shouldBlock(repeat('Enter', el('BUTTON'))), false);
});

test('ほかのキー・IME の変換中・最初の keydown は遮らない', () => {
  const guard = createHeldKeyGuard();
  guard.shouldBlock(down('Enter', el('BUTTON')));
  assert.equal(guard.shouldBlock(repeat('a', el('TEXTAREA'))), false);
  assert.equal(guard.shouldBlock(repeat('Escape', el('TEXTAREA'))), false);
  assert.equal(guard.shouldBlock(repeat('Enter', el('TEXTAREA'), { isComposing: true })), false);
  assert.equal(guard.shouldBlock(repeat('Enter', el('TEXTAREA'), { keyCode: 229 })), false);
  assert.equal(guard.shouldBlock(down('Enter', el('TEXTAREA'))), false);
});

test('キーは別々に記録し、離す・リセットで記録を消す（記録が無い繰り返しは今までどおり通す）', () => {
  const guard = createHeldKeyGuard();
  guard.shouldBlock(down('Enter', el('BUTTON')));
  assert.equal(guard.shouldBlock(repeat(' ', el('TEXTAREA'))), false);
  guard.release('Enter');
  assert.equal(guard.shouldBlock(repeat('Enter', el('TEXTAREA'))), false);
  guard.shouldBlock(down('Enter', el('BUTTON')));
  guard.reset();
  assert.equal(guard.shouldBlock(repeat('Enter', el('TEXTAREA'))), false);
});

test('installHeldKeyGuard は keydown を capture で受け、遮るときだけ既定動作と伝播を止め、解除で外れる', () => {
  const calls = [];
  const target = { addEventListener: (...a) => calls.push(['add', ...a]), removeEventListener: (...a) => calls.push(['remove', ...a]) };
  const win = { addEventListener: (...a) => calls.push(['addWin', ...a]), removeEventListener: (...a) => calls.push(['removeWin', ...a]) };
  const uninstall = installHeldKeyGuard(target, win);
  const onKeyDown = calls.find(c => c[0] === 'add' && c[1] === 'keydown');
  assert.equal(onKeyDown[3], true);
  assert.ok(calls.some(c => c[0] === 'add' && c[1] === 'keyup' && c[3] === true));
  assert.ok(calls.some(c => c[0] === 'addWin' && c[1] === 'blur'));
  const fire = event => {
    const log = [];
    onKeyDown[2]({ ...event, preventDefault: () => log.push('prevent'), stopPropagation: () => log.push('stop'), stopImmediatePropagation: () => log.push('immediate') });
    return log;
  };
  assert.deepEqual(fire(down('Enter', el('BUTTON'))), []);
  assert.deepEqual(fire(repeat('Enter', el('TEXTAREA'))), ['prevent', 'stop', 'immediate']);
  const onBlur = calls.find(c => c[0] === 'addWin')[2];
  onBlur();
  assert.deepEqual(fire(repeat('Enter', el('TEXTAREA'))), []);
  uninstall();
  assert.equal(calls.filter(c => c[0] === 'remove').length, 2);
  assert.equal(calls.filter(c => c[0] === 'removeWin').length, 1);
});
