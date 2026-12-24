'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createResidentRoom } = require('../utils/residentRoom');
const { createRoomFiles } = require('../utils/residentRoomFiles');
const { createResidentIssueCreation, validate, ISSUE_TOOL } = require('../utils/residentIssueCreation');
const mcp = require('../utils/residentPaneMcp');
const { buildResidentInstructions } = require('../utils/residentAgentInstructions');
const { validateThread } = require('../utils/residentRoomCore');

async function fixture(t, mode = '') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-issue-'));
  const stateFile = path.join(directory, 'fake-state.json');
  const gh = path.join(directory, 'gh');
  const state = { maxRounds: 10, current: true, failSave: false, mode, posted: [] };
  fs.writeFileSync(stateFile, JSON.stringify({ mode, calls: [] }));
  // 実際の GitHub への通信は一切行わず、実行引数と標準入力を記録する。
  fs.writeFileSync(gh, `#!${process.execPath}
const fs = require('node:fs');
const file = ${JSON.stringify(stateFile)};
const state = JSON.parse(fs.readFileSync(file));
const args = process.argv.slice(2);
const post = args.includes('POST');
const endpoint = args[args.indexOf('Accept: application/vnd.github+json') + 1];
const input = post ? JSON.parse(fs.readFileSync(0, 'utf8')) : null;
state.calls.push({ args, endpoint, input }); fs.writeFileSync(file, JSON.stringify(state));
const fail = code => { console.error('gh: refused SECRET (HTTP ' + code + ')'); process.exit(1); };
if (state.mode === 'unreadable') fail(404);
if (endpoint.includes('/labels/')) { if (state.mode === 'label') fail(404); console.log(JSON.stringify({name: decodeURIComponent(endpoint.split('/').at(-1))})); }
else if (endpoint.includes('/assignees/')) { if (state.mode === 'assignee') fail(404); }
else if (!post) console.log(JSON.stringify({full_name: state.mode === 'renamed' ? 'other/repo' : 'owner/repo'}));
else if (state.mode === '4xx') fail(422);
else if (state.mode === '5xx') fail(503);
else if (state.mode === 'disconnect') process.exit(1);
else if (state.mode === 'timeout') setTimeout(() => {}, 10000);
else if (state.mode === 'invalid') console.log('{');
else { const send = () => console.log(JSON.stringify({ number: 42, html_url: 'https://github.com/owner/repo/issues/42', labels: state.mode === 'omitted' ? [] : input.labels.map(name => ({name})), assignees: state.mode === 'omitted' ? [] : input.assignees.map(login => ({login})) })); if (state.mode === 'slow') setTimeout(send, 120); else send(); }
`, { mode: 0o700 });
  let files; let room;
  const make = () => {
    files = createRoomFiles(directory, { worker: false });
    const save = files.save.bind(files);
    files.save = (...args) => state.failSave ? Promise.reject(new Error('disk full')) : save(...args);
    room = createResidentRoom({ files, listDefinitions: () => ({ agents: [{id: 'one', name: '常駐'}, {id: 'two', name: '別の常駐'}] }), isStopped: () => false, canDeliver: async () => ({ok: true}), deliver: async () => ({status: 'delivered'}), maxRounds: () => state.maxRounds, autoPump: false, warn: () => {} });
  };
  make();
  const first = await room.post({ author: {kind: 'human'}, text: '@常駐 起票の相談' });
  const input = { repo: 'owner/repo', thread: first.thread, title: '--title 日本語', body: '本文\n--method DELETE' };
  const source = { residentId: 'one', name: '常駐', isCurrent: () => state.current };
  const creator = () => createResidentIssueCreation({ room, executable: () => gh, timeoutMs: mode === 'timeout' ? 3000 : 20000 });
  const stored = () => JSON.parse(fs.readFileSync(path.join(directory, 'resident-agents', `room-${first.thread}.json`)));
  t.after(async () => { state.failSave = false; await room.close(); files.releaseOwnership(); fs.rmSync(directory, {recursive: true, force: true}); });
  return { state, source, input, stored, calls: () => JSON.parse(fs.readFileSync(stateFile)).calls,
    create: (extra = {}, who = source) => creator().create(who, {...input, ...extra}),
    get room() { return room; }, get files() { return files; }, directory,
    restart: async () => { await room.close(); files.releaseOwnership(); make(); },
  };
}

test('正常な作成: JSON 標準入力と固定 POST、担当者・既存ラベル、URL の同じスレッドへの記録', async t => {
  const f = await fixture(t);
  const result = await f.create({ labels: ['task-queue', '日本語'], assignees: ['someone'] });
  assert.equal(result.ok, true, JSON.stringify({result, calls: f.calls()}));
  assert.equal(result.url, 'https://github.com/owner/repo/issues/42');
  const post = f.calls().filter(c => c.input);
  assert.equal(post.length, 1);
  assert.deepEqual(post[0].input, {title: f.input.title, body: f.input.body, labels: ['task-queue', '日本語'], assignees: ['someone']});
  assert.deepEqual(post[0].args, ['api', '--hostname', 'github.com', '--method', 'POST', '-H', 'Accept: application/vnd.github+json', 'repos/owner/repo/issues', '--input', '-']);
  assert.match(f.stored().messages.at(-1).text, /https:\/\/github.com\/owner\/repo\/issues\/42/);
  assert.equal(f.stored().createdIssueCount, 1);
});

for (const [mode, reason, extra] of [['label', 'labels-not-found', {labels: ['missing']}], ['assignee', 'assignees-not-assignable', {assignees: ['someone']}], ['unreadable', 'not-found-or-forbidden', {}], ['renamed', 'repository-renamed', {}]]) {
  test(`事前検査: ${mode} は送信しない・件数を戻す`, async t => {
    const f = await fixture(t, mode);
    const result = await f.create(extra);
    assert.equal(result.reason, reason, JSON.stringify({result, calls: f.calls()}));
    assert.equal(f.calls().filter(c => c.input).length, 0);
    assert.equal(f.stored().createdIssueCount, 0);
    if (mode === 'label') assert.deepEqual(result.labels, ['missing']);
    if (mode === 'assignee') assert.deepEqual(result.assignees, ['someone']);
  });
}

for (const mode of ['4xx', '5xx', 'disconnect', 'timeout', 'invalid']) {
  test(`送信後の ${mode}: 確実な拒否だけ件数を戻し、不明な結果は再確認を案内する`, async t => {
    const f = await fixture(t, mode);
    const result = await f.create();
    assert.equal(result.ok, false);
    assert.equal(f.stored().createdIssueCount, mode === '4xx' ? 0 : 1);
    if (mode !== '4xx') { assert.equal(result.reason, 'issue-creation-unconfirmed'); assert.match(result.message, /再実行の前に read_github/); }
    assert.equal(f.calls().filter(c => c.input).length, 1);
    assert.doesNotMatch(JSON.stringify(result), /SECRET/);
  });
}

test('同時呼び出し: 10件目は成功、11件目は拒否。再起動後も枠は戻らない', async t => {
  const f = await fixture(t);
  const results = await Promise.all(Array.from({length: 11}, () => f.create()));
  assert.equal(results.filter(r => r.ok).length, 10);
  assert.equal(results[10].reason, 'issue-limit-reached');
  assert.match(results[10].message, /新しいスレッド/);
  assert.equal(f.calls().filter(c => c.input).length, 10);
  await f.restart();
  assert.equal((await f.create()).reason, 'issue-limit-reached');
  assert.equal(f.stored().createdIssueCount, 10);
});

test('旧形式を0件として読み、投稿・配達・停止・要約再構築でも件数を保つ', async t => {
  const f = await fixture(t);
  const old = f.stored(); delete old.createdIssueCount;
  assert.equal(validateThread(old, old.id).createdIssueCount, 0);
  assert.equal((await f.create()).ok, true);
  await f.room.post({author: {kind: 'human'}, threadId: f.input.thread, text: '@常駐 追加の相談'});
  await f.room.pump();
  assert.equal(f.stored().createdIssueCount, 1);
  await f.room.recordWorkPane(f.source, {key: '11111111-1111-4111-8111-111111111111', pane: '2', purpose: '実装'});
  assert.equal(f.stored().createdIssueCount, 1);
  await f.room.stop(f.input.thread);
  assert.equal(f.stored().createdIssueCount, 1);
  await f.restart();
  fs.unlinkSync(path.join(f.directory, 'resident-agents', `room-${f.input.thread}.index.json`));
  await f.files.loadIndex();
  assert.equal((await f.files.read(f.input.thread)).createdIssueCount, 1);
});

test('参加はメンション先も含み、未参加・停止・無いスレッドと保存失敗では送信しない', async t => {
  const f = await fixture(t);
  assert.equal((await f.create({}, {...f.source, residentId: 'other'})).reason, 'thread-not-participant');
  assert.equal((await f.create({thread: '00000000-0000-4000-8000-000000000000'})).reason, 'thread-not-found');
  f.state.failSave = true;
  assert.equal((await f.create()).reason, 'save-failed');
  f.state.failSave = false;
  await f.room.stop(f.input.thread);
  assert.equal((await f.create()).reason, 'thread-stopped');
  assert.equal(f.calls().length, 0);
});

test('送信元の失効は送信前に拒否し、送信開始後は終了まで処理して URL を保存する', async t => {
  const f = await fixture(t, 'slow');
  f.state.current = false;
  assert.equal((await f.create()).reason, 'source-expired');
  f.state.current = true;
  const creating = f.create();
  while (!f.calls().some(c => c.input)) await new Promise(resolve => setTimeout(resolve, 5));
  f.state.current = false;
  assert.equal((await creating).ok, true);
  assert.match(f.stored().messages.at(-1).text, /issues\/42/);
});

test('応答で付かなかったラベル・担当者は URL と一緒に返す', async t => {
  const f = await fixture(t, 'omitted');
  const result = await f.create({labels: ['task-queue'], assignees: ['someone']});
  assert.equal(result.ok, true, JSON.stringify({result, calls: f.calls()}));
  assert.deepEqual(result.missingLabels, ['task-queue']);
  assert.deepEqual(result.missingAssignees, ['someone']);
  assert.ok(result.url);
  assert.match(f.stored().messages.at(-1).text, /一部が付いていません/);
});

test('余分な鍵・編集・クローズ・コメント・PR・任意パスを入口で拒否する', () => {
  const input = {repo: 'owner/repo', thread: '00000000-0000-4000-8000-000000000000', title: 'a', body: 'b'};
  for (const key of ['number', 'state', 'milestone', 'method', 'endpoint', 'action', 'comment', 'pull', 'author']) assert.equal(validate({...input, [key]: 'anything'}), null, key);
  for (const extra of [{repo: '../x'}, {thread: undefined}, {body: '\0'}, {title: 'a\nb'}, {labels: 'task-queue'}, {assignees: ['--method']}]) assert.equal(validate({...input, ...extra}), null);
});

test('MCP の切断では再送せず、不受理と確定した拒否だけ再試行する', async () => {
  let calls = 0;
  const response = await mcp.callTool('unused', ISSUE_TOOL, {}, {read: () => ({}), request: async () => { calls++; throw Object.assign(new Error(), {connected: true}); }});
  assert.equal(calls, 1);
  assert.equal(JSON.parse(response.text).reason, 'issue-creation-unconfirmed');
  calls = 0;
  const retried = await mcp.callTool('unused', ISSUE_TOOL, {}, {read: () => ({}), request: async () => (++calls === 1 ? {status: 403, value: {}} : {status: 200, value: {ok: true}})});
  assert.equal(calls, 2); assert.equal(JSON.parse(retried.text).ok, true);
});

test('起動指示に起票前後・起票可否・スレッド外・外部文章の扱いがある', () => {
  const instructions = buildResidentInstructions({id: 'one', name: '常駐', role: '', persona: '', knowledge: []}, [], {}, {paneAccess: true});
  for (const pattern of [/create_issue/, /read_github で同じ内容/, /起票のルールやスキル/, /同じスレッド/, /利用者が起票を頼んだ/, /同士だけで決めた場合も利用者に確認せず/, /先に post_to_room/, /それを理由に起票しない/]) assert.match(instructions, pattern);
});

test('事前検査中に送信元が失効したら GitHub の POST は行わない', async t => {
  const f = await fixture(t);
  const result = await f.create({}, {...f.source, isCurrent: () => !f.calls().length});
  assert.equal(result.reason, 'source-expired');
  assert.equal(f.calls().filter(c => c.input).length, 0);
  assert.equal(f.stored().createdIssueCount, 0);
});

test('旧形式のファイルで起動しても作成でき、壊れたスレッドでは送信しない', async t => {
  const f = await fixture(t);
  const file = path.join(f.directory, 'resident-agents', `room-${f.input.thread}.json`);
  const old = f.stored(); delete old.createdIssueCount;
  await f.room.close(); f.files.releaseOwnership();
  fs.writeFileSync(file, JSON.stringify(old), {mode: 0o600});
  await f.restart();
  assert.equal((await f.create()).ok, true);
  assert.equal(f.stored().createdIssueCount, 1);
  await f.room.close(); f.files.releaseOwnership();
  fs.writeFileSync(file, '{', {mode: 0o600});
  await f.restart();
  assert.equal((await f.create()).reason, 'thread-corrupt');
  assert.equal(f.calls().filter(c => c.input).length, 1);
});

test('専用待受と MCP を通じて起票し、不正な操作・未知の鍵と失効を拒否する', async t => {
  const { createResidentPaneAccess } = require('../utils/residentPaneAccess');
  const f = await fixture(t);
  const socketDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'vi-'));
  const file = path.join(socketDirectory, 'access');
  const access = createResidentPaneAccess({
    resolveSource: () => f.state.current ? {termId: '1', name: '常駐', epoch: 1, isCurrent: () => f.state.current} : null,
    getStates: () => [], isOpen: () => true, isResident: () => true, send: async () => ({}), room: f.room,
    issueCreation: {create: (source, input) => f.create(input, source)}, socketDirectory,
  });
  t.after(async () => { await access.close(); fs.rmSync(socketDirectory, {recursive: true, force: true}); });
  await access.ready;
  access.issue({residentId: 'one', ownerToken: '11111111-1111-4111-8111-111111111111', file});
  const call = input => mcp.callTool(file, ISSUE_TOOL, input);
  const result = JSON.parse((await call(f.input)).text);
  assert.equal(result.ok, true);
  assert.equal(result.url, 'https://github.com/owner/repo/issues/42');
  assert.equal(JSON.parse((await call({...f.input, state: 'closed'})).text).reason, 'message-invalid');
  const credentials = JSON.parse(fs.readFileSync(file));
  for (const operation of ['editissue', 'closeissue', 'comment', 'pull']) assert.equal((await mcp.post(credentials, operation, f.input)).status, 404);
  f.state.current = false;
  assert.equal((await mcp.post(credentials, ISSUE_TOOL.operation, f.input)).status, 403);
  assert.equal(f.calls().filter(c => c.input).length, 1);
});


test('スレッドの一時的な読み取り失敗では起票しない', async t => {
  const f = await fixture(t);
  await f.restart();
  f.files.read = async () => { throw Object.assign(new Error('unreadable'), {kind: 'temporary'}); };
  assert.equal((await f.create()).reason, 'thread-unavailable');
  assert.equal(f.calls().length, 0);
});


test('往復上限の引き下げで投稿が記録だけになるスレッドでは起票しない', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 6; i++) await f.room.post({author: {kind: 'resident', id: 'one', name: '常駐'}, threadId: f.input.thread, text: '@別の常駐 相談です'});
  assert.equal(f.stored().limitReached, false);
  f.state.maxRounds = 3;
  assert.equal((await f.create()).reason, 'limit-reached');
  assert.equal(f.calls().length, 0);
});
