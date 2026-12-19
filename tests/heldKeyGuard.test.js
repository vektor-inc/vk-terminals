'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { createHeldKeyGuard, installHeldKeyGuard, isTerminalInput } = require('../renderer/heldKeyGuard');

const el = (tagName, extra = {}) => ({ tagName, isConnected: true, classList: { contains: () => false }, ...extra });
const term = () => el('TEXTAREA', { classList: { contains: name => name === 'xterm-helper-textarea' } });
const CODES = { Enter: 'Enter', ' ': 'Space', Escape: 'Escape' };
const down = (key, target, extra = {}) => ({ key, code: CODES[key], target, repeat: false, ...extra });
const repeat = (key, target, extra = {}) => ({ key, code: CODES[key], target, repeat: true, ...extra });
const up = (key, extra = {}) => ({ key, code: CODES[key], ...extra });

test('isTerminalInput は xterm の textarea だけをターミナルの入力欄とする', () => {
  assert.equal(isTerminalInput(term()), true);
  assert.equal(isTerminalInput(el('TEXTAREA')), false);
  assert.equal(isTerminalInput(el('INPUT')), false);
  assert.equal(isTerminalInput(el('DIV', { isContentEditable: true })), false);
  assert.equal(isTerminalInput(el('BUTTON')), false);
  assert.equal(isTerminalInput(null), false);
});

test('ターミナルの入力欄以外で押し始め、いまの対象が別の要素なら、Enter・Space・Escape の繰り返しを遮る', () => {
  for (const key of ['Enter', ' ', 'Escape']) {
    const guard = createHeldKeyGuard();
    const start = el('BUTTON');
    assert.equal(guard.shouldBlock(down(key, start)), false);
    assert.equal(guard.shouldBlock(repeat(key, term())), true);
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
  assert.equal(guard.shouldBlock(repeat('Enter', term())), true);
});

test('ターミナルの入力欄で押し始めた繰り返しは、対象が変わっても通す（Enter・Space・Escape）', () => {
  for (const key of ['Enter', ' ', 'Escape']) {
    const guard = createHeldKeyGuard();
    guard.shouldBlock(down(key, term()));
    assert.equal(guard.shouldBlock(repeat(key, term())), false);
    assert.equal(guard.shouldBlock(repeat(key, el('BUTTON'))), false);
  }
});

test('ターミナル以外の入力欄（input・textarea・contenteditable・チェックボックス）で押し始めて、対象がターミナルへ移っても遮る。同じ要素の上なら通す', () => {
  for (const start of [el('INPUT'), el('TEXTAREA'), el('DIV', { isContentEditable: true }), el('INPUT', { type: 'checkbox' })]) {
    const guard = createHeldKeyGuard();
    assert.equal(guard.shouldBlock(down('Enter', start)), false);
    assert.equal(guard.shouldBlock(repeat('Enter', start)), false);
    assert.equal(guard.shouldBlock(repeat('Enter', term())), true);
  }
});

test('ほかのキー・最初の keydown は遮らない', () => {
  const guard = createHeldKeyGuard();
  guard.shouldBlock(down('Enter', el('BUTTON')));
  assert.equal(guard.shouldBlock({ key: 'a', code: 'KeyA', repeat: true, target: el('TEXTAREA') }), false);
  assert.equal(guard.shouldBlock({ key: 'Tab', code: 'Tab', repeat: true, target: el('TEXTAREA') }), false);
  assert.equal(guard.shouldBlock(down('Enter', el('TEXTAREA'))), false);
});

test('押し始めの記録が無い繰り返しは遮る（別の WebContents で押し始めたものや、ウィンドウのフォーカスが外れて記録を消したあとの繰り返し）。離して押し直せば届く', () => {
  for (const key of ['Enter', ' ', 'Escape']) {
    const guard = createHeldKeyGuard();
    assert.equal(guard.shouldBlock(repeat(key, term())), true, `${key}: 記録が無い繰り返し`);
    assert.equal(guard.shouldBlock(repeat(key, el('BUTTON'))), true);
    // 離して押し直せば届く（押し始めはターミナルなので、そのあとの繰り返しも通る）。
    assert.equal(guard.shouldBlock(down(key, term())), false);
    assert.equal(guard.shouldBlock(repeat(key, term())), false);
    // ウィンドウがフォーカスを失って記録を消したあと、押したまま戻ってきた繰り返し。
    guard.reset();
    assert.equal(guard.shouldBlock(repeat(key, term())), true);
  }
});

test('キーは別々に記録し、離す・リセットで記録を消す', () => {
  const guard = createHeldKeyGuard();
  guard.shouldBlock(down('Enter', term()));
  assert.equal(guard.shouldBlock(repeat(' ', term())), true);
  assert.equal(guard.shouldBlock(repeat('Enter', term())), false);
  guard.release(up('Enter'));
  assert.equal(guard.shouldBlock(repeat('Enter', term())), true);
  guard.shouldBlock(down('Enter', term()));
  guard.reset();
  assert.equal(guard.shouldBlock(repeat('Enter', term())), true);
});

test('IME の変換中の keydown は遮らないが、押し始めとして記録する（変換の確定の Enter を押し続けたときの動きを変えない）', () => {
  // 変換中の keydown は event.key が 'Process'、keyCode が 229、code が物理キー。
  const composing = (target, extra = {}) => ({ key: 'Process', code: 'Enter', keyCode: 229, isComposing: true, target, repeat: false, ...extra });
  // ターミナルで変換を確定し、そのまま押し続ける: 繰り返しは今までどおり届く。
  const inTerminal = createHeldKeyGuard();
  assert.equal(inTerminal.shouldBlock(composing(term())), false);
  assert.equal(inTerminal.shouldBlock(composing(term(), { repeat: true })), false);
  assert.equal(inTerminal.shouldBlock(repeat('Enter', term())), false);
  assert.equal(inTerminal.shouldBlock(repeat('Enter', el('BUTTON'))), false);
  // ターミナル以外の入力欄で確定して押し続け、別の要素へ移ったら遮る。
  const input = el('INPUT');
  const inInput = createHeldKeyGuard();
  assert.equal(inInput.shouldBlock(composing(input)), false);
  assert.equal(inInput.shouldBlock(repeat('Enter', input)), false);
  assert.equal(inInput.shouldBlock(repeat('Enter', term())), true);
  // isComposing だけ・keyCode 229 だけの変換中の繰り返しも遮らない（記録が無くても）。
  const bare = createHeldKeyGuard();
  assert.equal(bare.shouldBlock(repeat('Enter', el('TEXTAREA'), { isComposing: true })), false);
  assert.equal(bare.shouldBlock(repeat('Enter', el('TEXTAREA'), { keyCode: 229 })), false);
});

test('通常の Enter とテンキーの Enter は別のキーとして記録する。後から押したほうだけを離しても、先に押したほうの記録は残る', () => {
  const guard = createHeldKeyGuard();
  const button = el('BUTTON');
  // 通常の Enter でボタンを押し、フォーカスがターミナルへ移った。
  assert.equal(guard.shouldBlock({ key: 'Enter', code: 'Enter', target: button, repeat: false }), false);
  // 押したままテンキーの Enter を押して離す。
  assert.equal(guard.shouldBlock({ key: 'Enter', code: 'NumpadEnter', target: term(), repeat: false }), false);
  guard.release({ key: 'Enter', code: 'NumpadEnter' });
  // 通常の Enter の繰り返しは、押し始めの要素と違うので遮る。
  assert.equal(guard.shouldBlock({ key: 'Enter', code: 'Enter', target: term(), repeat: true }), true);
  // テンキーの Enter を押したまま続けた場合は、テンキー側の押し始め（ターミナル）で通す。
  guard.shouldBlock({ key: 'Enter', code: 'NumpadEnter', target: term(), repeat: false });
  assert.equal(guard.shouldBlock({ key: 'Enter', code: 'NumpadEnter', target: term(), repeat: true }), false);
});

test('通常の Enter をカードで、テンキーの Enter を端末で押している間（どちらも離す前）は、通常の Enter の繰り返しを遮り、テンキー側の繰り返しは通す', () => {
  const guard = createHeldKeyGuard();
  assert.equal(guard.shouldBlock({ key: 'Enter', code: 'Enter', target: el('BUTTON'), repeat: false }), false);
  assert.equal(guard.shouldBlock({ key: 'Enter', code: 'NumpadEnter', target: term(), repeat: false }), false);
  // どちらも離していない。通常の Enter の繰り返し（端末へ届く先）は押し始めの要素と違うので遮る。
  assert.equal(guard.shouldBlock({ key: 'Enter', code: 'Enter', target: term(), repeat: true }), true);
  // テンキーの Enter は端末で押し始めたので、繰り返しは通す。
  assert.equal(guard.shouldBlock({ key: 'Enter', code: 'NumpadEnter', target: term(), repeat: true }), false);
});

test('keydown と keyup で event.key が食い違っても（修飾キーの途中の押し離しなど）、同じ物理キーの記録は消え、残ったままにならない', () => {
  const guard = createHeldKeyGuard();
  guard.shouldBlock({ key: ' ', code: 'Space', target: term(), repeat: false });
  assert.equal(guard.shouldBlock({ key: ' ', code: 'Space', target: el('BUTTON'), repeat: true }), false);
  // keyup は event.key が 'Unidentified'・'Process' などで届く。
  guard.release({ key: 'Unidentified', code: 'Space' });
  assert.equal(guard.shouldBlock({ key: ' ', code: 'Space', target: el('BUTTON'), repeat: true }), true);
  // code が無い環境では event.key を単位にする。
  const noCode = createHeldKeyGuard();
  noCode.shouldBlock({ key: 'Enter', target: term(), repeat: false });
  noCode.release({ key: 'Enter' });
  assert.equal(noCode.shouldBlock({ key: 'Enter', target: term(), repeat: true }), true);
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
  const onKeyUp = calls.find(c => c[0] === 'add' && c[1] === 'keyup')[2];
  const onBlur = calls.find(c => c[0] === 'addWin')[2];
  // 押し直して記録を作り、keyup（event.code が同じ）で消えること、blur で消えることを確かめる。
  assert.deepEqual(fire(down('Enter', term())), []);
  assert.deepEqual(fire(repeat('Enter', term())), []);
  onKeyUp({ key: 'Unidentified', code: 'Enter' });
  assert.deepEqual(fire(repeat('Enter', term())), ['prevent', 'stop', 'immediate']);
  assert.deepEqual(fire(down('Enter', term())), []);
  onBlur();
  assert.deepEqual(fire(repeat('Enter', term())), ['prevent', 'stop', 'immediate']);
  uninstall();
  assert.equal(calls.filter(c => c[0] === 'remove').length, 2);
  assert.equal(calls.filter(c => c[0] === 'removeWin').length, 1);
});
