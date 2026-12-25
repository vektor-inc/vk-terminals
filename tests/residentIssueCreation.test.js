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
fs.appendFileSync(file + '.calls', JSON.stringify({ args, endpoint, input }) + '\\n');
const fail = code => { console.error('gh: refused SECRET (HTTP ' + code + ')'); process.exit(1); };
if (state.mode === 'unreadable') fail(404);
if (endpoint.includes('/labels/')) { if (state.mode === 'label') fail(404); console.log(JSON.stringify({name: decodeURIComponent(endpoint.split('/').at(-1))})); }
else if (endpoint.includes('/assignees/')) { if (state.mode === 'assignee') fail(404); }
else if (!post) console.log(JSON.stringify({full_name: state.mode === 'renamed' ? 'other/repo' : 'owner/repo'}));
else if (state.mode === '4xx') fail(422);
else if (['403', '410', '422', '404'].includes(state.mode)) fail(Number(state.mode));
else if (state.mode === '5xx') fail(503);
else if (state.mode === 'disconnect') process.exit(1);
else if (state.mode === 'timeout') setTimeout(() => {}, 10000);
else if (state.mode === 'invalid') console.log('{');
else { const send = () => console.log(JSON.stringify({ number: 42, html_url: 'https://github.com/owner/repo/issues/42', labels: state.mode === 'omitted' ? [] : input.labels.map(name => ({name})), assignees: state.mode === 'omitted' ? [] : input.assignees.map(login => ({login})) })); if (state.mode === 'slow') setTimeout(send, 400); else send(); }
`, { mode: 0o700 });
  let files; let room;
  const make = () => {
    files = createRoomFiles(directory, { worker: false });
    const save = files.save.bind(files);
    files.save = (...args) => state.failSave ? Promise.reject(new Error('disk full')) : save(...args);
    room = createResidentRoom({ files, listDefinitions: () => ({ agents: [{id: 'one', name: '常駐'}, {id: 'two', name: '別の常駐'}] }), isStopped: () => false, canDeliver: async () => ({ok: true}), deliver: async () => ({status: 'delivered'}), maxRounds: () => state.maxRounds, autoPump: false, notify: change => state.notify?.(change), warn: () => {} });
  };
  make();
  const first = await room.post({ author: {kind: 'human'}, text: '@常駐 起票の相談' });
  const input = { repo: 'owner/repo', thread: first.thread, title: '--title 日本語', body: '本文\n--method DELETE' };
  const source = { residentId: 'one', name: '常駐', isCurrent: () => state.current };
  const creator = () => createResidentIssueCreation({ room, executable: () => gh, timeoutMs: mode === 'timeout' ? 3000 : 20000 });
  const stored = () => JSON.parse(fs.readFileSync(path.join(directory, 'resident-agents', `room-${first.thread}.json`)));
  t.after(async () => { state.failSave = false; await room.close(); files.releaseOwnership(); fs.rmSync(directory, {recursive: true, force: true}); });
  return { state, source, input, stored, calls: () => fs.existsSync(stateFile + '.calls') ? fs.readFileSync(stateFile + '.calls', 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [],
    create: (extra = {}, who = source, options) => creator().create(who, {...input, ...extra}, options),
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
  await f.room.pause(f.input.thread);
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
  await f.room.pause(f.input.thread);
  const before = f.stored().messages.length;
  assert.deepEqual(await f.create(), { ok: false, reason: 'thread-paused', message: '一時停止中のため書き込めませんでした。再開されるまで待ってください。' });
  assert.equal(f.stored().messages.length, before);
  assert.equal(f.calls().filter(c => c.input).length, 0);
});

test('#817 一時停止中に受け付けた起票は、順番を待つ間に再開されても送らない', async t => {
  const f = await fixture(t, 'slow');
  const first = f.create();
  await waitForPost(f);
  await f.room.pause(f.input.thread);
  let firstDone = false; first.then(() => { firstDone = true; });
  const second = f.create();
  await f.room.resume(f.input.thread);
  assert.equal((await second).reason, 'thread-paused');
  assert.equal(firstDone, false, '先の起票の通信を待たずに断る');
  assert.equal((await first).ok, true);
  assert.equal(f.calls().filter(c => c.input).length, 1);
  assert.equal(f.stored().createdIssueCount, 1);
});

test('#817 順番を待つ間に一時停止し、期限も過ぎた起票には、一時停止の案内を返す', async t => {
  const f = await fixture(t, 'slow');
  const first = f.create();
  await waitForPost(f);
  let connected = true;
  const second = f.create({}, f.source, { isConnected: () => connected });
  await f.room.pause(f.input.thread);
  connected = false;
  assert.equal((await first).ok, true);
  assert.equal((await second).reason, 'thread-paused');
});

test('#817 事前確認の間に一時停止と再開が済んだ起票は送らず、何も記録しない', async t => {
  const f = await fixture(t);
  const before = f.stored().messages.length;
  const running = f.create();
  while (!f.calls().length) await new Promise(resolve => setTimeout(resolve, 2));
  await f.room.pause(f.input.thread);
  await f.room.resume(f.input.thread);
  assert.equal((await running).reason, 'thread-paused');
  assert.equal(f.calls().filter(c => c.input).length, 0);
  assert.equal(f.stored().messages.length, before);
});

test('#817 起票の送信後に削除されても、作成済みの URL を返し、スレッドは復活しない', async t => {
  const f = await fixture(t, 'slow');
  const first = f.create();
  await waitForPost(f);
  assert.equal((await f.room.remove(f.input.thread)).ok, true);
  const result = await first;
  assert.equal(result.ok, true);
  assert.match(result.url, /issues\/42/);
  assert.equal(result.recordWarning, 'スレッドが削除されたため、結果は記録していません。結果は人に直接伝えてください。');
  assert.equal(fs.existsSync(path.join(f.directory, 'resident-agents', `room-${f.input.thread}.json`)), false);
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
    issueCreation: {create: (source, input, options) => f.create(input, source, options)}, socketDirectory,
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
  assert.equal(f.calls().filter(c => c.input).length, 0);
});


test('往復上限の引き下げで投稿が記録だけになるスレッドでは起票しない', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 6; i++) await f.room.post({author: {kind: 'resident', id: 'one', name: '常駐'}, threadId: f.input.thread, text: '@別の常駐 相談です'});
  assert.equal(f.stored().limitReached, false);
  f.state.maxRounds = 3;
  assert.equal((await f.create()).reason, 'limit-reached');
  assert.equal(f.calls().filter(c => c.input).length, 0);
});

// docs の入力表と対応する、受理・拒否と原因別の案内。
for (const [name, extra, expected] of [
  ['絵文字・結合文字', {title: '⚠️ 1️⃣ 👨‍💻 e\u0301', body: '⚠️\r\n1️⃣\t👨‍💻', labels: ['⚠️ bug']}, null],
  ['日本語12000文字', {body: '日'.repeat(12000)}, null],
  ['本文12001文字', {body: '日'.repeat(12001)}, /文字数/],
  ['タイトル257文字', {title: 'a'.repeat(257)}, /文字数/],
  ['ラベル101文字', {labels: ['a'.repeat(101)]}, /文字数/],
  ...['\0', '\x1b', '\x85', '\u061c', '\u200b', '\u2028', '\u2029', '\u202e', '\u2066', '\ufeff'].map(c => ['禁止文字' + c.codePointAt(0), {body: 'a' + c}, /使えない文字/]),
  ['タイトル改行', {title: 'a\nb'}, /使えない文字/],
  ['ラベルタブ', {labels: ['a\tb']}, /使えない文字/],
  ['空白のみ', {body: ' \n'}, /形/],
  ['配列以外', {labels: 'bug'}, /形/],
  ['未知の鍵', {state: 'closed'}, /形/],
]) test(`A4 入力表: ${name}`, () => {
  const { invalidInput } = require('../utils/residentIssueCreation');
  const v = {repo: 'owner/repo', thread: '00000000-0000-4000-8000-000000000000', title: '題', body: '本文', ...extra};
  if (expected) { assert.equal(validate(v), null); assert.match(invalidInput(v), expected); }
  else { assert.ok(validate(v)); assert.equal(invalidInput(v), null); }
});

for (const code of ['403', '410', '422']) test(`A5 ${code} は作成専用の案内を新しい発言へ残す`, async t => {
  const f = await fixture(t, code);
  const result = await f.create();
  assert.match(result.message, /^issue は作成していません。/);
  assert.match(result.message, {403: /作成する権限/, 410: /機能が無効/, 422: /内容に不備/}[code]);
  assert.doesNotMatch(result.message, /number|検索条件|読む権限/);
  assert.equal(f.stored().messages.length, 3);
  assert.equal(f.stored().createdIssueCount, 0);
});

for (const [mode, extra, name] of [['label', {labels: ['missing']}, 'missing'], ['assignee', {assignees: ['someone']}, 'someone']]) test(`A5/A6 ${mode} は名前と選び直しを案内し、発言を残さない`, async t => {
  const f = await fixture(t, mode);
  const result = await f.create(extra);
  assert.match(result.message, /^issue は作成していません。/);
  assert.ok(result.message.includes(name)); assert.match(result.message, /選び直/);
  assert.equal(f.stored().messages.length, 1);
});

for (const mode of ['', '5xx']) test(`A1/UX-002 ${mode || '成功'} の結果は開始と異なる発言番号で、ツール名を表示しない`, async t => {
  const f = await fixture(t, mode);
  const before = f.stored();
  const result = await f.create();
  const after = f.stored();
  assert.deepEqual(after.messages.map(m => m.seq), [1, 2, 3]);
  assert.match(after.messages[1].text, /作成を開始/);
  assert.doesNotMatch(after.messages.slice(1).map(m => m.text).join('\n'), /read_github/);
  assert.equal(after.countedMessages, before.countedMessages);
  assert.deepEqual(after.deliveries, before.deliveries);
  assert.deepEqual(after.participants, before.participants);
  if (mode) { assert.match(result.message, /read_github/); assert.match(after.messages[2].text, /常駐エージェントに「作成済みか確認して」/); }
  else assert.ok(after.messages[2].text.includes(result.url));
});

const waitForPost = async f => {
  for (let i = 0; i < 1000; i++) {
    if (f.calls().some(c => c.input)) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('偽 gh の POST が始まらなかった');
};

test('#785/#797: 起票の開始・結果と並行する要返事の変更を保存し、再起動で通知を繰り返さない', async t => {
  const f = await fixture(t, 'slow');
  const ask = text => f.room.post({ author: { kind: 'resident', id: 'one', name: '常駐' }, threadId: f.input.thread, text, awaitUserReply: true });
  const first = await ask('確認1');
  assert.equal((await f.room.claimNotifications()).length, 1);
  const pending = f.create();
  await waitForPost(f);
  // 通信中にも質問を追加し、通知済みの質問を件数から外す。
  const second = await ask('確認2');
  await f.room.dismiss({ threadId: f.input.thread, seq: first.seq, dismissed: true });
  assert.equal((await pending).ok, true);
  await f.restart();
  const stored = validateThread(f.stored(), f.input.thread);
  assert.equal(stored.createdIssueCount, 1);
  assert.equal(stored.messages[first.seq - 1].replyState, 'dismissed');
  assert.equal(stored.messages[first.seq - 1].replyNotified, true);
  assert.equal(stored.messages[second.seq - 1].replyState, 'waiting');
  assert.equal((await f.room.list()).threads[0].replyCount, 1);
  assert.deepEqual((await f.room.claimNotifications()).map(n => n.seq), [second.seq]);
  await f.room.dismiss({ threadId: f.input.thread, seq: first.seq, dismissed: false });
  assert.deepEqual(await f.room.claimNotifications(), []);
  assert.equal((await f.room.post({ author: { kind: 'human' }, threadId: f.input.thread, text: '回答' })).ok, true);
  assert.equal((await f.room.list()).threads[0].replyCount, 0);
  assert.equal(f.stored().createdIssueCount, 1);
});

test('#785/#797: 往復上限後は要返事への返事だけ受け付け、起票は送信しない', async t => {
  const f = await fixture(t);
  f.state.maxRounds = 3;
  for (let i = 0; i < 6; i++) await f.room.post({ author: { kind: 'resident', id: 'one', name: '常駐' }, threadId: f.input.thread, text: '@別の常駐 相談' });
  await f.room.post({ author: { kind: 'resident', id: 'one', name: '常駐' }, threadId: f.input.thread, text: '確認', awaitUserReply: true });
  assert.equal((await f.create()).reason, 'limit-reached');
  assert.equal(f.calls().length, 0);
  const reply = await f.room.post({ author: { kind: 'human' }, threadId: f.input.thread, text: '@常駐 @別の常駐 回答' });
  assert.deepEqual(reply.mentions.map(m => m.status), ['queued', 'limit-reached']);
  assert.equal(reply.limit.countedMessages, 6);
  assert.equal((await f.room.list()).threads[0].replyCount, 0);
  assert.equal(f.stored().createdIssueCount ?? 0, 0);
});

test('A3 通信中の投稿と停止が先に完了し、待機中の起票を送信しない。URL と投稿を保つ', async t => {
  const f = await fixture(t, 'slow');
  const first = f.create(); const second = f.create();
  await waitForPost(f);
  let finished = false; first.then(() => { finished = true; });
  assert.equal((await f.room.post({author: {kind: 'human'}, threadId: f.input.thread, text: '待つ間の投稿'})).ok, true);
  await f.room.pause(f.input.thread);
  assert.equal(finished, false);
  assert.equal((await first).ok, true);
  assert.equal((await second).reason, 'thread-paused');
  const stored = f.stored();
  assert.equal(stored.stopped, true); assert.equal(stored.createdIssueCount, 1);
  assert.ok(stored.messages.some(m => m.text === '待つ間の投稿'));
  assert.match(stored.messages.at(-1).text, /issues\/42/);
  assert.equal(f.calls().filter(c => c.input).length, 1);
});

test('A2 受付の全体期限は中継より短く、切断・時間不足なら送信しない', async t => {
  const { ISSUE_DEADLINE_MS } = require('../utils/residentIssueCreation');
  assert.equal(ISSUE_DEADLINE_MS, 25000);
  const relay = fs.readFileSync(require.resolve('../utils/residentPaneMcp'), 'utf8');
  assert.match(relay, /30000/);
  const f = await fixture(t);
  for (const options of [{deadline: Date.now() - 1}, {deadline: Date.now() + 100}, {isConnected: () => false}]) {
    const result = await f.create({}, f.source, options);
    assert.equal(result.reason, 'issue-not-sent'); assert.match(result.message, /作成していません/);
  }
  assert.equal(f.calls().length, 0); assert.equal(f.stored().createdIssueCount, 0);
});

test('A2 順番待ちで期限切れした起票を送信しない', async t => {
  const f = await fixture(t, 'slow');
  const first = f.create();
  await waitForPost(f);
  const second = f.create({}, f.source, {deadline: Date.now() + 1100});
  assert.equal((await first).ok, true);
  assert.equal((await second).reason, 'issue-not-sent');
  assert.equal(f.calls().filter(c => c.input).length, 1);
});

test('A2 事前確認中の切断と送信前保存中の切断では POST せず、枠を戻す', async t => {
  const f = await fixture(t);
  let connected = true;
  const options = {isConnected: () => connected};
  const save = f.files.save.bind(f.files);
  f.files.save = async (value, opts) => {
    const result = await save(value, opts);
    if (value.createdIssueCount === 1) connected = false;
    return result;
  };
  assert.equal((await f.create({}, f.source, options)).reason, 'issue-not-sent');
  assert.equal(f.stored().createdIssueCount, 0);
  assert.equal(f.calls().filter(c => c.input).length, 0);
  connected = true;
  const calls = f.calls().length;
  assert.equal((await f.create({}, f.source, {isConnected: () => f.calls().length <= calls})).reason, 'issue-not-sent');
  assert.equal(f.stored().createdIssueCount, 0);
  assert.equal(f.calls().filter(c => c.input).length, 0);
});

test('A2/A4 専用待受の期限・切断検査と、日本語 Unicode エスケープ・大きさ・形の案内', async t => {
  const http = require('node:http');
  const { createResidentPaneAccess } = require('../utils/residentPaneAccess');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vi-'));
  const file = path.join(directory, 'access');
  const received = [];
  const access = createResidentPaneAccess({resolveSource: () => ({termId: '1', name: '常駐', epoch: 1, isCurrent: () => true}), getStates: () => [], isOpen: () => true, isResident: () => true, send: async () => ({}), socketDirectory: directory,
    issueCreation: {create: async (source, input, options) => { received.push({input, options, connected: options.isConnected()}); return {ok: true}; }},
  });
  t.after(async () => { await access.close(); fs.rmSync(directory, {recursive: true, force: true}); });
  await access.ready;
  access.issue({residentId: 'one', ownerToken: '11111111-1111-4111-8111-111111111111', file});
  const credentials = JSON.parse(fs.readFileSync(file));
  const raw = (body, operation = 'createissue') => new Promise((resolve, reject) => {
    const req = http.request({socketPath: credentials.socket, method: 'POST', path: '/' + operation, headers: {Authorization: 'Bearer ' + credentials.credential, 'Content-Length': Buffer.byteLength(body)}}, res => {
      let text = ''; res.on('data', c => { text += c; }); res.on('end', () => resolve({status: res.statusCode, ...JSON.parse(text)}));
    }); req.on('error', reject); req.end(body);
  });
  const v = {repo: 'owner/repo', thread: '00000000-0000-4000-8000-000000000000', title: '⚠️', body: '日'.repeat(12000)};
  for (const body of [JSON.stringify(v), JSON.stringify(v).replace(/[^\x00-\x7f]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))]) assert.equal((await raw(body)).ok, true);
  assert.equal(received.length, 2);
  assert.equal(received[0].input.body.length, 12000);
  assert.equal(received[0].connected, true);
  assert.ok(received[0].options.deadline <= Date.now() + 25000);
  assert.match((await raw(JSON.stringify({...v, body: '日'.repeat(12001)}))).message, /文字数/);
  assert.match((await raw('{')).message, /形/);
  const huge = JSON.stringify({...v, body: 'a'.repeat(129 * 1024)});
  assert.match((await raw(huge)).message, /大きさ/);
  assert.equal((await raw(JSON.stringify(v), 'send')).status, 413);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(received[0].options.isConnected(), false);
});

test('A3 確実な拒否では最新の本文の件数だけ戻し、待つ間の投稿・停止を保つ', async t => {
  const f = await fixture(t);
  let release; let started;
  const sending = new Promise(resolve => { started = resolve; });
  const result = f.room.createIssue({threadId: f.input.thread, author: {kind: 'resident', id: 'one', name: '常駐'}, isCurrent: () => true, canSend: () => true, notSent: () => ({ok: false}),
    prepare: async () => ({ok: true, run: () => { started(); return new Promise(resolve => { release = resolve; }); }}),
  });
  await sending;
  await f.room.post({author: {kind: 'human'}, threadId: f.input.thread, text: '失敗を待つ間の投稿'});
  await f.room.pause(f.input.thread);
  release({ok: false, message: 'issue は作成していません。作成する権限がありません。'});
  await result;
  const stored = f.stored();
  assert.equal(stored.createdIssueCount, 0); assert.equal(stored.stopped, true);
  assert.ok(stored.messages.some(m => m.text === '失敗を待つ間の投稿'));
});

test('tracked はアプリ終了時に送信済みの起票結果が保存されるまで待つ', async t => {
  const f = await fixture(t, 'slow');
  const result = f.create(); await waitForPost(f);
  await f.room.close();
  assert.equal((await result).ok, true);
  assert.match(f.stored().messages.at(-1).text, /issues\/42/);
});

test('A1 発言の上限近くでは2件分の空きを確かめ、結果を追加できなければ URL と警告を返す', async t => {
  const f = await fixture(t);
  const file = path.join(f.directory, 'resident-agents', `room-${f.input.thread}.json`);
  const base = f.stored();
  const fill = count => ({...base, messages: Array.from({length: count}, (_, i) => ({...base.messages[0], seq: i + 1, text: '相談', mentions: []})), deliveries: []});
  await f.room.close(); f.files.releaseOwnership();
  fs.writeFileSync(file, JSON.stringify(fill(999)), {mode: 0o600}); await f.restart();
  assert.equal((await f.create()).reason, 'thread-full'); assert.equal(f.calls().length, 0);
  await f.room.close(); f.files.releaseOwnership();
  fs.writeFileSync(file, JSON.stringify(fill(998)), {mode: 0o600}); await f.restart();
  const pending = f.room.createIssue({threadId: f.input.thread, author: {kind: 'resident', id: 'one', name: '常駐'}, isCurrent: () => true, canSend: () => true, notSent: () => ({ok: false}),
    prepare: async () => ({ok: true, run: async () => {
      await f.room.post({author: {kind: 'human'}, threadId: f.input.thread, text: '最後の空きへの投稿'});
      return {ok: true, url: 'https://github.com/owner/repo/issues/42'};
    }}),
  });
  const result = await pending;
  assert.equal(result.ok, true); assert.match(result.url, /issues\/42/); assert.ok(result.recordWarning);
  assert.equal(f.stored().messages.length, 1000); assert.equal(f.stored().createdIssueCount, 1);
});


// #797 C1: 開始の記録が残った後でも、未送信を結果から判別できるようにする。
test('C1 開始保存後の送信元失効は未作成を記録し、枠を戻す', async t => {
  const f = await fixture(t);
  f.state.notify = () => { f.state.current = false; };
  const result = await f.create();
  assert.equal(result.reason, 'source-expired');
  assert.match(result.message, /^issue は作成していません。/);
  assert.match(result.message, /失効.*人に伝えてください/);
  const stored = f.stored();
  assert.equal(stored.messages.length, 3);
  assert.match(stored.messages[1].text, /作成を開始/);
  assert.equal(stored.messages.at(-1).text, 'issue は作成していません。常駐エージェントの停止・再起動または設定変更により、作成を取りやめました。利用する常駐エージェントが起動していることを確認し、もう一度起票を依頼してください。');
  assert.doesNotMatch(stored.messages.at(-1).text, /人に伝えて|投稿の入口/);
  assert.equal(stored.createdIssueCount, 0);
  assert.equal(f.calls().filter(c => c.input).length, 0);
});

async function failReadAfterStart(t, kind) {
  const f = await fixture(t);
  const others = [];
  for (let i = 0; i < 8; i++) others.push((await f.room.post({author: {kind: 'human'}, text: `別の相談 ${i}`})).thread);
  await f.restart();
  const read = f.files.read.bind(f.files);
  const waiting = [];
  let failed = false;
  f.files.read = id => {
    if (others.includes(id)) {
      const snapshot = JSON.parse(fs.readFileSync(path.join(f.directory, 'resident-agents', `room-${id}.json`)));
      return new Promise(resolve => waiting.push(() => resolve(snapshot)));
    }
    if (id === f.input.thread && f.stored().createdIssueCount === 1 && !failed) {
      failed = true;
      return Promise.reject(Object.assign(new Error('read failure'), {kind}));
    }
    return read(id);
  };
  // 別スレッドの読み取りを準備し、開始の通知直後にキャッシュから対象を外す。
  const evicting = Promise.all(others.map(id => f.room.readFull(id)));
  while (waiting.length < others.length) await new Promise(resolve => setImmediate(resolve));
  f.state.notify = () => {
    f.state.notify = null;
    waiting.forEach(release => release());
  };
  const result = await f.create();
  await evicting;
  assert.equal(failed, true);
  return { f, result };
}

for (const [kind, reason, guidance, hint] of [
  ['temporary', 'thread-unavailable', /少し待って、もう一度起票を依頼/, /人に伝えて/],
  ['corrupt', 'thread-corrupt', /新しいスレッドで相談内容を伝え/, /人に伝えて/],
  ['missing', 'thread-not-found', /相談ルームの一覧でスレッドを確認/, /list_room_threads/],
]) test(`UX-004 開始保存後の本文読み取り失敗 ${kind} は利用者と常駐に別の案内を返す`, async t => {
  const { f, result } = await failReadAfterStart(t, kind);
  assert.equal(result.reason, reason);
  assert.match(result.message, /^issue は作成していません。/);
  assert.match(result.message, hint);
  const stored = f.stored();
  assert.equal(stored.messages.length, 3);
  assert.match(stored.messages[1].text, /作成を開始/);
  assert.match(stored.messages.at(-1).text, guidance);
  assertUserIssueMessages(stored.messages.slice(1));
  assert.equal(stored.createdIssueCount, 0);
  assert.equal(f.calls().filter(c => c.input).length, 0);
});


test('C1 開始前の拒否も未作成から始まり、発言と件数を残さない', async t => {
  const f = await fixture(t);
  const requests = [
    [{title: ''}, f.source, 'message-invalid'],
    [{}, {...f.source, isCurrent: () => false}, 'source-expired'],
    [{}, {...f.source, residentId: 'other'}, 'thread-not-participant'],
    [{thread: '00000000-0000-4000-8000-000000000000'}, f.source, 'thread-not-found'],
    // 事前確認の gh 呼び出し後に失効する場合も、開始は保存しない。
    [{}, {...f.source, isCurrent: () => !f.calls().length}, 'source-expired'],
  ];
  for (const [extra, source, reason] of requests) {
    const result = await f.create(extra, source);
    assert.equal(result.reason, reason);
    assert.match(result.message, /^issue は作成していません。/);
    assert.equal(f.stored().messages.length, 1);
    assert.equal(f.stored().createdIssueCount, 0);
  }
  await f.room.pause(f.input.thread);
  assert.equal((await f.create()).message, '一時停止中のため書き込めませんでした。再開されるまで待ってください。');
  assert.equal(f.calls().filter(c => c.input).length, 0);
});


function assertUserIssueMessages(messages) {
  for (const { text } of messages) {
    assert.equal(typeof text, 'string');
    assert.doesNotMatch(text, /人に伝えて|人へ報告|投稿の入口|呼び出し元|(?:read|list|post|stop|create)_[a-z_]+/);
  }
}

// #797 UX-004: 開始保存後に残りうる全種類を、実際の保存結果でまとめて点検する。
test('UX-004 開始・成功・拒否・結果不明の全案内にツール名や常駐向けの指示を残さない', async t => {
  for (const mode of ['', 'omitted', '403', '410', '422', '404', '5xx', 'disconnect', 'invalid']) {
    await t.test(`GitHub ${mode || '成功'}`, async t => {
      const f = await fixture(t, mode);
      const result = await f.create(mode === 'omitted' ? {labels: ['task-queue'], assignees: ['someone']} : {});
      const messages = f.stored().messages;
      assert.equal(messages.length, 3);
      assertUserIssueMessages(messages.slice(1));
      if (['403', '410', '422', '404'].includes(mode)) assert.equal(messages.at(-1).text, result.message);
      if (result.unconfirmed) { assert.match(result.message, /read_github/); assert.match(messages.at(-1).text, /常駐エージェントに「作成済みか確認して」/); }
    });
  }
  for (const mode of ['expired', 'disconnected', 'deadline', 'stopped', 'resumed', 'limit']) {
    await t.test(`送信直前 ${mode}`, async t => {
      const f = await fixture(t);
      let connected = true;
      const options = {isConnected: () => connected, deadline: Date.now() + 25000};
      if (mode === 'limit') {
        for (let i = 0; i < 6; i++) await f.room.post({author: {kind: 'resident', id: 'one', name: '常駐'}, threadId: f.input.thread, text: '@別の常駐 相談'});
      }
      // 開始が保存された通知で状態を変え、送信直前の検査を通す。
      f.state.notify = () => {
        f.state.notify = null;
        if (mode === 'expired') f.state.current = false;
        if (mode === 'disconnected') connected = false;
        if (mode === 'deadline') t.mock.method(Date, 'now', () => options.deadline + 1);
        if (mode === 'stopped') void f.room.pause(f.input.thread);
        if (mode === 'resumed') { void f.room.pause(f.input.thread); void f.room.resume(f.input.thread); }
        if (mode === 'limit') f.state.maxRounds = 3;
      };
      const result = await f.create({}, f.source, options);
      const messages = f.stored().messages;
      assertUserIssueMessages(messages.filter(m => m.author.kind === 'resident' && !m.counted));
      assert.equal(result.reason, {expired: 'source-expired', disconnected: 'issue-not-sent', deadline: 'issue-not-sent', stopped: 'thread-paused', resumed: 'thread-paused', limit: 'limit-reached'}[mode]);
      assert.match(messages.at(-1).text, /^issue は作成していません。/);
      assert.equal(f.stored().createdIssueCount, 0);
      assert.equal(f.calls().filter(c => c.input).length, 0);
      if (mode === 'expired') assert.match(result.message, /人に伝えて/);
      if (['disconnected', 'deadline'].includes(mode)) {
        assert.match(result.message, /呼び出し元/);
        assert.match(messages.at(-1).text, /常駐エージェントとの接続.*もう一度起票を依頼/);
      }
    });
  }
  for (const kind of ['temporary', 'corrupt', 'missing']) {
    await t.test(`本文読み取り ${kind}`, async t => {
      const { f } = await failReadAfterStart(t, kind);
      assert.equal(f.stored().messages.length, 3);
      assertUserIssueMessages(f.stored().messages.slice(1));
    });
  }
});
