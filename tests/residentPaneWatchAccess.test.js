'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createResidentPaneAccess } = require('../utils/residentPaneAccess');
const { createResidentPaneWatch, createWatchFiles } = require('../utils/residentPaneWatch');
const mcp = require('../utils/residentPaneMcp');

test('MCP と認証済みソケットを通して見守りを登録・解除し、本人以外の登録を変更できない', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vkw-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const states = [{ termId: '6', status: 'running' }];
  const files = createWatchFiles(directory);
  const watch = createResidentPaneWatch({ files, getStates: () => states, isOpen: id => id === '6', isResident: id => id === '99',
    isStopped: () => false, stopMark: () => 0, canDeliver: async () => ({ ok: false }), deliver: async () => { throw Error('must not deliver'); } });
  const access = createResidentPaneAccess({ resolveSource: () => ({ termId: '99', name: '本人', epoch: 1, isCurrent: () => true, inHandoff: () => false }),
    getStates: () => states, isOpen: () => true, isResident: () => false, send: async () => {}, watch, socketDirectory: path.join(directory, 'socket') });
  t.after(() => access.close());
  await access.ready;
  const file = path.join(directory, 'access');
  access.issue({ residentId: 'one', ownerToken: 'token', file });
  const request = (name, args) => mcp.callTool(file, mcp.TOOLS.find(tool => tool.name === name), args);
  const registered = await request('watch_pane', { pane: '6' });
  assert.deepEqual(JSON.parse(registered.text), { ok: true, watching: true, pane: '6', state: 'running' });
  assert.equal(JSON.parse((await request('watch_pane', { pane: '99' })).text).reason, 'resident-target');
  watch.register('two', '6');
  assert.deepEqual(JSON.parse((await request('unwatch_pane', { pane: '6' })).text), { ok: true, watching: false, pane: '6' });
  assert.deepEqual(watch.panes('two'), ['6']);
  assert.equal(JSON.parse((await request('watch_pane', { pane: '6', residentId: 'two' })).text).reason, 'message-invalid');
  // 資格情報の無い呼び出しは、登録先の情報も変更も得られない。
  const status = await new Promise((resolve, reject) => {
    const req = http.request({ socketPath: access.socketPath(), method: 'POST', path: '/watch' }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject); req.end('{}');
  });
  assert.equal(status, 403);
});
