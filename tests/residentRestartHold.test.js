'use strict';
// 起動し直しを終了の直前に止める値は、/api/set-status が本体で更新するものを使う（#827）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');

function main() {
  const start = source.indexOf("if (req.method === 'POST' && url.pathname === '/api/set-status')");
  const route = source.slice(start, source.indexOf("if (req.method === ", start + 20));
  const hold = source.match(/restartHold: (id => \([\s\S]*?\)),\n\s*canLaunch/)[1];
  const context = { url: { pathname: '/api/set-status' }, isForbiddenOrigin: () => false, readJsonBody: (req, res, max, done) => done(req.body),
    ptys: new Map([['5', {}]]), cachedStates: { a: { termId: '5' } }, externalWaitingByTermId: new Set(), writeStateFile() {}, getPublicPaneStates: () => [],
    win: { isDestroyed: () => false, webContents: { send() {} } }, backgroundWork: { isRunning: () => false } };
  vm.createContext(context);
  vm.runInContext(`function handle(req, res) { ${route} }\nvar hold = ${hold};`, context);
  const report = waiting => context.handle({ method: 'POST', headers: {}, body: JSON.stringify({ termId: '5', waiting }) }, { writeHead() {}, end() {} });
  return { context, report, hold: () => context.hold('5') };
}

test('入力待ちの受け付けのあとに古い画面の報告が届いても、起動し直しを止める', () => {
  const f = main();
  assert.equal(f.hold(), null);
  const old = JSON.parse(JSON.stringify(f.context.cachedStates));
  f.report(true);
  f.context.cachedStates = old; // 受け付けより前の画面の状態が、定期報告で届く。
  assert.equal(f.hold(), 'external');
  f.report(false);
  f.context.cachedStates = { a: { termId: '5', externalWaiting: true } };
  assert.equal(f.hold(), null);
});

test('外部指定の入力待ちは、保持役からの復元で引き継ぎ、ペインを外すと消す', () => {
  assert.equal(source.match(/externalWaitingByTermId\.delete\(id\)/g)?.length, source.match(/userInputRevisions\.delete\(id\)/g)?.length);
  assert.match(source, /if \(pane\.externalWaiting === true\) externalWaitingByTermId\.add\(pane\.id\);/);
});
