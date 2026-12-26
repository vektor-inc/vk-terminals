'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { inspectImage, imageName } = require('../utils/residentRoomImageHeader');
const { createRoomAttachments } = require('../utils/residentRoomAttachments');
const { createRoomFiles, validateThread } = require('../utils/residentRoomFiles');
const { createResidentRoom } = require('../utils/residentRoom');
const { composeNewMessages } = require('../utils/residentRoomText');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAUElEQVR4nO3PsQkAAAzDsPz/dHpFliLwbFCaTBvvu94DAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAPAAcuOzw4j9XSHcAAAAASUVORK5CYII=', 'base64');
const thread = '00000000-0000-4000-8000-000000000001';
const message = { seq: 1, at: 1000, author: { kind: 'human', name: '利用者' }, text: '画像です' };
async function fixture(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vkt-attachments-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const attachments = createRoomAttachments(directory, { decode: async bytes => ({ ...inspectImage(bytes), thumbnail: PNG.toString('base64') }), ...options });
  await attachments.initialize();
  const add = (name = 'screen.png', target = null, bytes = PNG) => attachments.import({ name, thread: target, existing: [], bytes });
  return { directory, attachments, add, folder: path.join(directory, 'resident-agents/room-attachments') };
}

test('画像の先頭・寸法・バイト数を検査し、拡張子では形式を決めない', () => {
  assert.deepEqual(inspectImage(PNG), { width: 64, height: 64, format: 'png' });
  for (const bytes of [Buffer.from('not an image'), PNG.subarray(0, 20), Buffer.alloc(10 * 1024 * 1024 + 1)]) assert.throws(() => inspectImage(bytes));
  const oversized = Buffer.from(PNG); oversized.writeUInt32BE(32000001, 16);
  assert.throws(() => inspectImage(oversized), /画素/);
  const jpeg = Buffer.from([255, 216, 255, 192, 0, 8, 8, 0, 2, 0, 3, 0]);
  assert.equal(inspectImage(jpeg).format, 'jpeg');
  assert.throws(() => inspectImage(jpeg.subarray(0, 8)));
  assert.equal(imageName('a\n\u202e\u200b<|/\\`b.png'), 'ab.png');
});

test('復号失敗した画像は保存しない。renderer のローカルパスを受け付けない', async t => {
  const f = await fixture(t, { decode: async () => { throw new Error('decode rejected'); } });
  await assert.rejects(f.add(), /decode rejected/);
  await assert.rejects(f.attachments.import({ thread: null, path: '/etc/passwd', existing: [] }));
  assert.deepEqual(await fs.readdir(f.folder), []);
});

test('4枚・20 MB・保存全体の上限は main 側の状態で決め、申告の枚数を信頼しない', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 4; i++) await f.add('ignored.pdf');
  await assert.rejects(f.add(), /4枚/);
  const large = Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024 - PNG.length)]);
  await f.add('one.png', thread, large); await f.add('two.png', thread, large);
  await assert.rejects(f.add('three.png', thread), /20 MB/);
  const limited = await fixture(t, { quota: 100 });
  await assert.rejects(limited.add(), /512 MB/);
});

test('画像の公開・撤回・再送、対応表の欠損と旧版の本文書き換えを安全に扱う', async t => {
  const f = await fixture(t), image = await f.add('a\n\u202eb.png');
  assert.equal(image.name, 'ab.png');
  assert.equal((await fs.stat(f.folder)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(path.join(f.folder, image.id + '.png'))).mode & 0o777, 0o600);
  const binding = await f.attachments.bind(thread, message, [image.id], null);
  await assert.rejects(f.attachments.cancel(image.id), /送信中/);
  assert.equal((await f.attachments.resident(thread, message))[0].path, path.join(f.folder, image.id + '.png'));
  await binding.rollback();
  assert.deepEqual(await f.attachments.list(thread, message), []);
  const retried = await f.attachments.bind(thread, message, [image.id], null); retried.commit();
  await f.attachments.cancel(image.id);
  assert.equal((await f.attachments.image(thread, message, image.id, false)).ok, true);
  assert.deepEqual(await f.attachments.list(thread, { ...message, text: '旧版で別の発言に変更' }), []);
  await fs.unlink(path.join(f.folder, image.id + '.png'));
  assert.equal((await f.attachments.image(thread, message, image.id, false)).missing, true);
  await fs.writeFile(path.join(f.folder, `${thread}-1.binding.json`), '{broken');
  assert.deepEqual(await f.attachments.list(thread, message), []);
});

test('画像のシンボリックリンク・緩い権限・別スレッドの下書きを拒否する', async t => {
  const f = await fixture(t), image = await f.add();
  await assert.rejects(f.attachments.bind(thread, message, [image.id], thread));
  const binding = await f.attachments.bind(thread, message, [image.id], null); binding.commit();
  const file = path.join(f.folder, image.id + '.png');
  await fs.chmod(file, 0o644);
  assert.equal((await f.attachments.image(thread, message, image.id, true)).ok, false);
  await fs.unlink(file); await fs.symlink('/etc/passwd', file);
  assert.equal((await f.attachments.image(thread, message, image.id, true)).ok, false);
});

test('掃除は24時間経過した未送信画像だけ。参照表が壊れていれば消さない', async t => {
  let clock = 1000;
  const f = await fixture(t, { now: () => clock });
  const sent = await f.add(), draft = await f.add();
  const binding = await f.attachments.bind(thread, message, [sent.id], null); binding.commit();
  clock += 86400001;
  await f.attachments.initialize();
  assert.ok(await fs.stat(path.join(f.folder, draft.id + '.png')), '編集中の下書きは稼働中の掃除でも残す');
  const restarted = createRoomAttachments(f.directory, { now: () => clock }); await restarted.initialize();
  await assert.rejects(fs.stat(path.join(f.folder, draft.id + '.png')), { code: 'ENOENT' });
  assert.ok(await fs.stat(path.join(f.folder, sent.id + '.png')));
  // 対応表だけを失っても、画像側の公開の印で送信済みを保護する。
  await fs.unlink(path.join(f.folder, `${thread}-1.binding.json`));
  await createRoomAttachments(f.directory, { now: () => clock }).initialize();
  assert.ok(await fs.stat(path.join(f.folder, sent.id + '.png')));
  const held = await f.add(); clock += 86400001;
  await fs.writeFile(path.join(f.folder, `${thread}-1.binding.json`), '{}');
  await createRoomAttachments(f.directory, { now: () => clock }).initialize();
  assert.ok(await fs.stat(path.join(f.folder, held.id + '.png')));
});

test('発言の保存に失敗したら画像の対応表を撤回し、下書きを再送できる', async t => {
  const f = await fixture(t), files = createRoomFiles(f.directory);
  const save = files.save;
  let rejectSave = true;
  files.save = (...args) => rejectSave ? Promise.reject(new Error('disk failure')) : save(...args);
  const room = createResidentRoom({ files, attachments: f.attachments, listDefinitions: () => ({ agents: [] }), isStopped: () => false, canDeliver: async () => ({ ok: false }), deliver: async () => ({}), maxRounds: () => 10, autoPump: false, warn() {} });
  t.after(async () => { await room.close(); files.releaseOwnership(); });
  const image = await f.add();
  const post = () => room.post({ author: { kind: 'human' }, text: '画像です', attachmentIds: [image.id] });
  assert.equal((await post()).ok, false);
  assert.equal((await fs.readdir(f.folder)).filter(name => name.endsWith('.binding.json')).length, 0);
  rejectSave = false;
  const response = await post(); assert.equal(response.ok, true);
  assert.equal((await room.readFull(response.thread)).thread.messages[0].attachments.length, 1);
});

test('投稿は既存の発言形式を保ち、画像だけの投稿は要返事がある場合に限る', async t => {
  const f = await fixture(t), files = createRoomFiles(f.directory);
  const room = createResidentRoom({ files, attachments: f.attachments, listDefinitions: () => ({ agents: [{ id: 'a', name: '担当' }] }), isStopped: () => false, canDeliver: async () => ({ ok: false }), deliver: async () => ({}), maxRounds: () => 10, autoPump: false });
  t.after(async () => { await room.close(); files.releaseOwnership(); });
  const image = await f.add();
  assert.equal((await room.post({ author: { kind: 'human' }, text: '', attachmentIds: [image.id] })).ok, false);
  const first = await room.post({ author: { kind: 'resident', id: 'a', name: '担当' }, text: '見せてください', awaitUserReply: true });
  // 新規入力の画像を取り消して、スレッドに属する画像を取り込む。
  await f.attachments.cancel(image.id);
  const replyImage = await f.add('reply.png', first.thread);
  const reply = await room.post({ author: { kind: 'human' }, threadId: first.thread, text: '', attachmentIds: [replyImage.id] });
  assert.equal(reply.ok, true);
  const disk = await files.read(first.thread); validateThread(disk, first.thread);
  assert.equal(disk.version, 1); assert.equal(disk.messages[1].text, '（画像添付）'); assert.equal(disk.messages[1].attachments, undefined);
  const resident = await room.readForResident(first.thread);
  assert.ok(resident.messages[1].attachments[0].path.endsWith('.png'));
  await fs.writeFile(path.join(f.folder, `${first.thread}-2.binding.json`), '{bad');
  assert.equal((await room.readFull(first.thread)).thread.messages[1].text, '（画像添付）');
});

test('配達文は本文を切っても画像の案内を4000文字以内に残す', () => {
  const output = composeNewMessages({ thread: { id: thread }, messages: [{ ...message, text: '長'.repeat(10000), attachments: [{ id: 'dummy' }] }] });
  assert.ok(Array.from(output.text).length <= 4000);
  assert.match(output.text, /画像が 1 枚あります/); assert.match(output.text, /attachments の path/);
});

test('画像だけの投稿は、保存の準備中に宛先が止まった場合も公開せず下書きへ戻す', async t => {
  const f = await fixture(t), files = createRoomFiles(f.directory);
  let stopped = false;
  const room = createResidentRoom({ files, attachments: f.attachments, listDefinitions: () => ({ agents: [{ id: 'a', name: '担当' }] }), isStopped: () => stopped, canDeliver: async () => ({ ok: false }), deliver: async () => ({}), maxRounds: () => 10, autoPump: false });
  t.after(async () => { await room.close(); files.releaseOwnership(); });
  const first = await room.post({ author: { kind: 'resident', id: 'a', name: '担当' }, text: '画像を見せてください', awaitUserReply: true });
  const image = await f.add('screen.png', first.thread);
  const save = files.save;
  files.save = (...args) => { stopped = true; return save(...args); };
  const response = await room.post({ author: { kind: 'human' }, threadId: first.thread, text: '', attachmentIds: [image.id] });
  assert.equal(response.ok, false); assert.match(response.message, /画像だけでは誰にも届きません/);
  assert.equal((await room.readFull(first.thread)).thread.messages.length, 1);
  assert.equal((await fs.readdir(f.folder)).filter(name => name.endsWith('.binding.json')).length, 0);
  await f.attachments.cancel(image.id);
});

test('#813 A1: main の下書き一覧はスレッド・名前・縮小画像を返し、復元後も取り消せる', async t => {
  const f = await fixture(t);
  const images = [await f.add(), await f.add('reply.png', thread)];
  const restored = await f.attachments.draftList();
  assert.deepEqual(restored.map(m => m.thread), [null, thread]);
  assert.deepEqual(restored.map(m => m.id), images.map(m => m.id));
  assert.match(restored[1].thumbnail, /^data:image\/png;base64,/);
  await f.attachments.cancel(restored[0].id);
  assert.equal((await f.attachments.draftList()).length, 1);
});

test('#813 A3/A6: 壊れた管理ファイルでも掃除を1分に制限し、警告は名前ごとに1回', async t => {
  let clock = Date.now(); const warnings = [];
  const f = await fixture(t, { now: () => clock, warn: (...args) => warnings.push(args) });
  const bad = `${thread}-1.binding.json`;
  await fs.writeFile(path.join(f.folder, bad), '{}', { mode: 0o600 });
  const orphan = path.join(f.folder, thread + '.png'), temporary = path.join(f.folder, thread + '.tmp');
  for (const file of [orphan, temporary]) { await fs.writeFile(file, PNG, { mode: 0o600 }); await fs.utimes(file, 1, 1); }
  clock += 60000; await f.attachments.initialize();
  assert.equal(warnings.length, 1); assert.equal(warnings[0][1], bad);
  await fs.unlink(path.join(f.folder, bad));
  for (let i = 0; i < 29; i++) { clock += 2000; await f.attachments.initialize(); }
  assert.ok(await fs.stat(orphan));
  clock += 2000; await f.attachments.initialize();
  for (const file of [orphan, temporary]) await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  await fs.writeFile(path.join(f.folder, bad), '{}', { mode: 0o600 });
  clock += 60000; await f.attachments.initialize(); assert.equal(warnings.length, 1);
});

test('#813 A4: 保存と撤回が両方失敗しても save-failed を返し、再起動後に後始末を再試行する', async t => {
  let clock = Date.now();
  const f = await fixture(t, { now: () => clock, warn() {} }), files = createRoomFiles(f.directory);
  files.save = async () => { throw new Error('save failed'); };
  const room = createResidentRoom({ files, attachments: f.attachments, listDefinitions: () => ({ agents: [] }), isStopped: () => false, canDeliver: async () => ({ ok: false }), deliver: async () => ({}), maxRounds: () => 10, autoPump: false, warn() {} });
  t.after(async () => { await room.close(); files.releaseOwnership(); });
  const image = await f.add();
  const unlink = fs.unlink;
  const mock = t.mock.method(fs, 'unlink', async file => { if (file.endsWith('.binding.json')) throw new Error('rollback failed'); return unlink(file); });
  const result = await room.post({ author: { kind: 'human' }, text: '画像です', attachmentIds: [image.id] });
  assert.equal(result.ok, false); assert.equal(result.reason, 'save-failed');
  mock.mock.restore();
  // 別の起動では送信されなかった発言を照合して公開の印も戻す。
  const restarted = createRoomAttachments(f.directory, { now: () => clock });
  await restarted.initialize(async () => false);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.folder, image.id + '.json'))).state, 'draft');
  await f.attachments.cancel(image.id);
  assert.deepEqual(await f.attachments.draftList(), []);
});

test('#813 S1: 復号用の環境変数はダミー入力の許可リストだけを返す', () => {
  const { decoderEnvironment } = require('../utils/residentRoomImageDecode');
  const source = { PATH: 'dummy-path', HOME: 'dummy-home', TMPDIR: 'dummy-tmp', DISPLAY: ':dummy', SystemRoot: 'dummy-root', ELECTRON_ENABLE_LOGGING: '1', ELECTRON_RUN_AS_NODE: '1', DUMMY_PRIVATE_VALUE: 'dummy-secret', NODE_OPTIONS: 'dummy-options' };
  assert.deepEqual(decoderEnvironment(source), { PATH: 'dummy-path', HOME: 'dummy-home', TMPDIR: 'dummy-tmp', DISPLAY: ':dummy', SystemRoot: 'dummy-root', ELECTRON_ENABLE_LOGGING: '1' });
  assert.equal(source.DUMMY_PRIVATE_VALUE, 'dummy-secret');
});

test('#813 A4: メタデータの巻き戻し書き込みが失敗しても再送でき、古い撤回記録を残さない', async t => {
  const f = await fixture(t, { warn() {} }), image = await f.add();
  const binding = await f.attachments.bind(thread, message, [image.id], null);
  const rename = fs.rename;
  const mock = t.mock.method(fs, 'rename', async (from, to) => { if (to === path.join(f.folder, image.id + '.json')) throw new Error('metadata unavailable'); return rename(from, to); });
  await assert.rejects(binding.rollback(), /metadata unavailable/);
  mock.mock.restore();
  const retried = await f.attachments.bind(thread, { ...message, at: 2000 }, [image.id], null);
  await retried.commit();
  assert.equal((await fs.readdir(f.folder)).filter(n => n.endsWith('.transaction.json')).length, 0);
  assert.equal((await f.attachments.list(thread, { ...message, at: 2000 })).length, 1);
});

// #813 根B: 再利用された発言番号と撤回記録の故障を、隔離した保存場所で確認する。
test('#813 A13: 古い画像の撤回で同じ発言番号の新しい画像を外さない', async t => {
  let clock = Date.now();
  const f = await fixture(t, { now: () => clock, warn() {} });
  const a = await f.add('a.png', thread);
  const first = await f.attachments.bind(thread, message, [a.id], thread);
  const unlink = fs.unlink;
  const broken = t.mock.method(fs, 'unlink', async file => {
    if (file.endsWith('.binding.json')) throw new Error('rollback failed');
    return unlink(file);
  });
  await assert.rejects(first.rollback()); broken.mock.restore();
  await f.attachments.cancel(a.id);
  const b = await f.add('b.png', thread), next = { ...message, at: 2000, text: '次の画像' };
  await (await f.attachments.bind(thread, next, [b.id], thread)).commit();
  clock += 60000;
  await f.attachments.initialize(async () => false);
  assert.equal((await f.attachments.list(thread, next))[0]?.id, b.id);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.folder, b.id + '.json'))).state, 'published');
  assert.equal((await f.attachments.image(thread, next, b.id, true)).ok, true);
});

for (const contents of ['', '{"images":', '{}', 'null', '{"images":[null]}']) {
  test(`#813 A14: 壊れた撤回記録 ${contents} は警告1回で飛ばし、無関係な送信を続ける`, async t => {
    const warnings = [], f = await fixture(t, { warn: (...args) => warnings.push(args) });
    const name = thread + '.transaction.json';
    await fs.writeFile(path.join(f.folder, name), contents, { mode: 0o600 });
    const image = await f.add();
    for (const at of [2000, 3000]) {
      const binding = await f.attachments.bind(thread, { ...message, at }, [image.id], null);
      await binding.rollback();
    }
    assert.equal(warnings.length, 1); assert.equal(warnings[0][1], name);
    // 掃除・再起動後も、壊れた記録が無関係な画像を消したり送信を止めたりしない。
    const restarted = createRoomAttachments(f.directory, { warn() {}, decode: async bytes => ({ ...inspectImage(bytes), thumbnail: PNG.toString('base64') }) });
    await restarted.initialize(async () => false);
    const other = await restarted.import({ name: 'other.png', thread: null, bytes: PNG });
    await (await restarted.bind(thread, message, [other.id], null)).commit();
    assert.equal((await restarted.list(thread, message))[0].id, other.id);
    assert.ok(await fs.stat(path.join(f.folder, image.id + '.png')));
  });
}

test('#813 A14: 重なる撤回記録を撤回できなければ文章と画像を保持して送信を止める', async t => {
  const f = await fixture(t, { warn() {} }), files = createRoomFiles(f.directory);
  const room = createResidentRoom({ files, attachments: f.attachments, listDefinitions: () => ({ agents: [] }), isStopped: () => false, canDeliver: async () => ({ ok: false }), deliver: async () => ({}), maxRounds: () => 10, autoPump: false, warn() {} });
  t.after(async () => { await room.close(); files.releaseOwnership(); });
  const image = await f.add();
  const binding = await f.attachments.bind(thread, message, [image.id], null);
  const unlink = fs.unlink;
  const broken = t.mock.method(fs, 'unlink', async file => { if (file.endsWith('.binding.json')) throw new Error('rollback failed'); return unlink(file); });
  await assert.rejects(binding.rollback());
  const result = await room.post({ author: { kind: 'human' }, text: '残す文章', attachmentIds: [image.id] });
  assert.equal(result.reason, 'save-failed');
  assert.equal((await f.attachments.draftList())[0].id, image.id);
  assert.ok(await fs.stat(path.join(f.folder, image.id + '.png')));
  broken.mock.restore();
  const retried = await room.post({ author: { kind: 'human' }, text: '残す文章', attachmentIds: [image.id] });
  assert.equal(retried.ok, true);
});

for (const stage of ['transaction-write', 'image-write', 'binding-write', 'rollback-delete', 'commit-delete', 'interrupted-before-save', 'interrupted-after-save']) {
  test(`#813 根B: ${stage} の後も送信済み画像と再送用の画像を保持する`, async t => {
    const f = await fixture(t, { warn() {} }), image = await f.add();
    const rename = fs.rename, unlink = fs.unlink;
    const brokenWrite = t.mock.method(fs, 'rename', async (from, to) => {
      if ((stage === 'transaction-write' && to.endsWith('.transaction.json')) ||
          (stage === 'image-write' && to === path.join(f.folder, image.id + '.json')) ||
          (stage === 'binding-write' && to.endsWith('.binding.json'))) throw new Error('write failed');
      return rename(from, to);
    });
    const brokenDelete = t.mock.method(fs, 'unlink', async file => {
      if (['rollback-delete', 'commit-delete'].includes(stage) && file.endsWith('.transaction.json')) throw new Error('delete failed');
      return unlink(file);
    });
    const saved = ['commit-delete', 'interrupted-after-save'].includes(stage);
    if (stage.endsWith('-write')) await assert.rejects(f.attachments.bind(thread, message, [image.id], null));
    else {
      const binding = await f.attachments.bind(thread, message, [image.id], null);
      if (stage === 'rollback-delete') await assert.rejects(binding.rollback());
      if (stage === 'commit-delete') await binding.commit();
    }
    brokenWrite.mock.restore(); brokenDelete.mock.restore();
    // 新しいインスタンスで、中断前に保存された発言だけを確定する。
    const restarted = createRoomAttachments(f.directory, { warn() {} });
    await restarted.initialize(async () => saved);
    assert.ok(await fs.stat(path.join(f.folder, image.id + '.png')));
    assert.equal(JSON.parse(await fs.readFile(path.join(f.folder, image.id + '.json'))).state, saved ? 'published' : 'draft');
    assert.equal((await restarted.list(thread, message)).length, saved ? 1 : 0);
    if (!saved && stage !== 'interrupted-before-save') {
      assert.equal((await f.attachments.draftList())[0].id, image.id);
      await (await f.attachments.bind(thread, { ...message, at: 2000 }, [image.id], null)).commit();
      assert.equal((await f.attachments.list(thread, { ...message, at: 2000 })).length, 1);
    }
  });
}

for (const contents of ['', '{', 'null', '{}']) {
  test(`#813 根B: 対応表を確かめられないときは撤回で消さない ${contents}`, async t => {
    const f = await fixture(t, { warn() {} }), image = await f.add();
    const binding = await f.attachments.bind(thread, message, [image.id], null);
    const file = path.join(f.folder, thread + '-1.binding.json');
    await fs.writeFile(file, contents);
    await assert.rejects(binding.rollback());
    assert.equal(await fs.readFile(file, 'utf8'), contents);
    assert.equal(JSON.parse(await fs.readFile(path.join(f.folder, image.id + '.json'))).state, 'published');
    assert.equal((await f.attachments.draftList())[0].id, image.id);
  });
}

test('#813 根B: 別発言の対応表が同じ画像を参照していれば公開の印も保持する', async t => {
  const f = await fixture(t, { warn() {} }), image = await f.add();
  const binding = await f.attachments.bind(thread, message, [image.id], null);
  const file = path.join(f.folder, thread + '-1.binding.json');
  const next = { ...message, at: 2000 };
  const value = JSON.parse(await fs.readFile(file));
  value.fingerprint = require('../utils/residentRoomAttachments').fingerprint(next);
  await fs.writeFile(file, JSON.stringify(value));
  await binding.rollback();
  assert.equal((await f.attachments.list(thread, next))[0].id, image.id);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.folder, image.id + '.json'))).state, 'published');
});

test('#817 スレッドの削除で、送信済みと下書きの画像・対応表を消し、ほかのスレッドの画像は残す', async t => {
  const f = await fixture(t);
  const other = '00000000-0000-4000-8000-000000000002';
  const sent = await f.add('sent.png'); (await f.attachments.bind(thread, message, [sent.id], null)).commit();
  const draft = await f.add('draft.png', thread);
  const kept = await f.add('kept.png'); await (await f.attachments.bind(other, message, [kept.id], null)).commit();
  await (await f.attachments.prepareRemoval(thread)).commit();
  const names = await fs.readdir(f.folder);
  for (const id of [sent.id, draft.id, thread]) assert.equal(names.some(name => name.includes(id)), false, id);
  assert.equal((await f.attachments.image(other, message, kept.id, false)).ok, true);
  assert.deepEqual((await f.attachments.draftList()).map(item => item.id), []);
  await assert.rejects(f.attachments.prepareRemoval('../x'), /invalid/);
});

test('#817 削除したスレッドは、画像を含めて再起動後も戻らない。画像を消せないときは削除に失敗する', async t => {
  const f = await fixture(t);
  const build = () => {
    const files = createRoomFiles(f.directory, { worker: false });
    const attachments = createRoomAttachments(f.directory, { decode: async bytes => ({ ...inspectImage(bytes), thumbnail: PNG.toString('base64') }) });
    const room = createResidentRoom({ files, attachments, listDefinitions: () => ({ agents: [{ id: 'a', name: '担当' }] }), isStopped: () => false, canDeliver: async () => ({ ok: false }), deliver: async () => ({ status: 'not-sent' }), maxRounds: () => 10, autoPump: false, warn: () => {} });
    return { files, attachments, room };
  };
  let app = build();
  t.after(async () => { app.files.releaseOwnership(); });
  await app.room.list();
  const uploaded = await app.room.importAttachment({ thread: null, name: 'a.png', bytes: PNG });
  const posted = await app.room.post({ author: { kind: 'human' }, text: '@担当 画像', attachmentIds: [uploaded.attachment.id] });
  const binding = path.join(f.folder, `${posted.thread}-1.binding.json`);
  const original = await fs.readFile(binding);
  const draft = await app.room.importAttachment({ thread: posted.thread, name: 'b.png', bytes: PNG });
  await fs.writeFile(binding, '{broken');
  assert.equal((await app.room.remove(posted.thread)).reason, 'delete-failed');
  assert.equal((await app.room.list()).threads.length, 1);
  assert.deepEqual((await app.room.list()).draftAttachments.map(item => item.id), [draft.attachment.id]);
  await fs.writeFile(binding, original);
  assert.equal((await app.room.remove(posted.thread)).ok, true);
  assert.equal((await fs.readdir(f.folder)).some(name => name.includes(posted.thread) || name.includes(uploaded.attachment.id)), false);
  app.files.releaseOwnership(); app = build();
  assert.deepEqual((await app.room.list()).threads, []);
});

// 相談ルームと添付を、実際の保存先で組み合わせる。
async function roomWithAttachments(t, f, { decode, now, beforeLoad } = {}) {
  const files = createRoomFiles(f.directory, { worker: false });
  const attachments = createRoomAttachments(f.directory, { decode: decode || (async bytes => ({ ...inspectImage(bytes), thumbnail: PNG.toString('base64') })), ...(now ? { now } : {}), warn: () => {} });
  const room = createResidentRoom({ files, attachments, listDefinitions: () => ({ agents: [{ id: 'a', name: '担当' }] }), isStopped: () => false, canDeliver: async () => ({ ok: false }), deliver: async () => ({ status: 'not-sent' }), maxRounds: () => 10, autoPump: false, warn: () => {} });
  t.after(() => files.releaseOwnership());
  beforeLoad?.(files);
  await room.list();
  return { files, attachments, room };
}
// 送信済みの画像 1 枚と下書き 1 枚を持つスレッドを作る。
async function threadWithImages(app) {
  const uploaded = await app.room.importAttachment({ thread: null, name: 'sent.png', bytes: PNG });
  const posted = await app.room.post({ author: { kind: 'human' }, text: '@担当 画像', attachmentIds: [uploaded.attachment.id] });
  const draft = await app.room.importAttachment({ thread: posted.thread, name: 'draft.png', bytes: PNG });
  return { thread: posted.thread, sent: uploaded.attachment.id, draft: draft.attachment.id };
}
const namesWith = async (f, ...ids) => (await fs.readdir(f.folder)).filter(name => ids.some(id => name.includes(id)));

test('#817 本文を消せないときは、添付と下書きを残し、削除の記録も残さない', async t => {
  const f = await fixture(t), app = await roomWithAttachments(t, f);
  const made = await threadWithImages(app);
  const blocker = path.join(f.directory, 'resident-agents', `room-${made.thread}.json.blocked.tmp`);
  await fs.mkdir(blocker, { mode: 0o700 });
  assert.equal((await app.room.remove(made.thread)).reason, 'delete-failed');
  assert.equal((await app.room.attachmentImage({ thread: made.thread, seq: 1, id: made.sent, full: true })).ok, true);
  assert.deepEqual((await app.room.list()).draftAttachments.map(item => item.id), [made.draft]);
  assert.equal((await fs.readdir(f.folder)).some(name => name.endsWith('.removal.json')), false);
});

test('#817 本文を消したあとで消せなかった画像は、記録から周期の確認で消し直す', async t => {
  let time = 1000;
  const f = await fixture(t), app = await roomWithAttachments(t, f, { now: () => time });
  const made = await threadWithImages(app);
  const blocker = path.join(f.folder, made.sent + '.thumb');
  await fs.unlink(blocker); await fs.mkdir(blocker, { mode: 0o700 });
  assert.equal((await app.room.remove(made.thread)).ok, true);
  assert.ok((await fs.readdir(f.folder)).includes(made.thread + '.removal.json'));
  // 1 件が消せなくても、残りの画像と対応表は消す。
  assert.deepEqual(await namesWith(f, made.draft, made.thread + '-1.binding'), []);
  await fs.rmdir(blocker);
  time += 60000; await app.room.pump();
  assert.deepEqual(await namesWith(f, made.thread, made.sent, made.draft), []);
});

for (const exists of [true, false]) test(`#817 中断した削除の記録は、起動時に本文が${exists ? '残っていれば捨てる' : '無ければ消し直す'}`, async t => {
  const f = await fixture(t), app = await roomWithAttachments(t, f);
  const made = await threadWithImages(app);
  await app.attachments.prepareRemoval(made.thread);
  if (!exists) await app.files.remove(made.thread);
  app.files.releaseOwnership();
  const next = await roomWithAttachments(t, f);
  assert.equal((await fs.readdir(f.folder)).some(name => name.endsWith('.removal.json')), false);
  if (exists) assert.equal((await next.room.attachmentImage({ thread: made.thread, seq: 1, id: made.sent, full: true })).ok, true);
  else assert.deepEqual(await namesWith(f, made.thread, made.sent), []);
});

test('#817 公開済みの画像は、管理情報のスレッド ID で削除の対象にする', async t => {
  const f = await fixture(t), app = await roomWithAttachments(t, f);
  const made = await threadWithImages(app);
  const meta = JSON.parse(await fs.readFile(path.join(f.folder, made.sent + '.json')));
  assert.deepEqual([meta.thread, meta.seq], [made.thread, 1]);
  await fs.unlink(path.join(f.folder, `${made.thread}-1.binding.json`));
  assert.equal((await app.room.remove(made.thread)).ok, true);
  assert.deepEqual(await namesWith(f, made.sent), []);
});

test('#817 所属を持たない以前の管理情報は読め、起動時に対応表から補って削除の対象にする', async t => {
  const f = await fixture(t), app = await roomWithAttachments(t, f);
  const made = await threadWithImages(app);
  const file = path.join(f.folder, made.sent + '.json');
  const { thread: _thread, seq: _seq, ...legacy } = JSON.parse(await fs.readFile(file));
  await fs.writeFile(file, JSON.stringify(legacy));
  app.files.releaseOwnership();
  const next = await roomWithAttachments(t, f);
  assert.equal((await next.room.attachmentImage({ thread: made.thread, seq: 1, id: made.sent, full: true })).ok, true);
  assert.equal(JSON.parse(await fs.readFile(file)).thread, made.thread);
  await fs.unlink(path.join(f.folder, `${made.thread}-1.binding.json`));
  assert.equal((await next.room.remove(made.thread)).ok, true);
  assert.deepEqual(await namesWith(f, made.sent), []);
});

// 復号を止めておける相談ルーム。
async function roomWithHeldDecode(t) {
  const held = { on: false, started: false };
  held.gate = new Promise(resolve => { held.release = resolve; });
  const f = await fixture(t), app = await roomWithAttachments(t, f, { decode: async bytes => {
    if (held.on) { held.started = true; await held.gate; }
    return { ...inspectImage(bytes), thumbnail: PNG.toString('base64') };
  } });
  const { thread: id } = await app.room.post({ author: { kind: 'human' }, text: '相談' });
  const load = () => app.room.importAttachment({ thread: id, name: 'a.png', bytes: PNG });
  return { f, app, id, load, held, startHeld: async () => { held.on = true; const importing = load(); while (!held.started) await new Promise(resolve => setTimeout(resolve, 2)); return { importing }; } };
}

test('#817 画像の復号を待つ間も、一時停止と投稿と再開は進み、下書きは確定する', async t => {
  const r = await roomWithHeldDecode(t);
  const { importing } = await r.startHeld();
  const paused = await r.app.room.pause(r.id);
  assert.equal(paused.ok, true);
  // 応答は添付の読み取りを待たないため、添付の欄を持たない。
  assert.ok(paused.snapshot.thread.messages.every(message => message.attachments === undefined || message.attachments.length === 0));
  assert.equal((await r.app.room.resume(r.id)).ok, true);
  assert.equal((await r.app.room.post({ author: { kind: 'human' }, threadId: r.id, text: '追記' })).ok, true);
  r.held.release();
  assert.equal((await importing).ok, true);
});

test('#817 画像の復号を待つ間に削除したスレッドへは、下書きを書かない', async t => {
  const r = await roomWithHeldDecode(t);
  const { importing } = await r.startHeld();
  assert.equal((await r.app.room.remove(r.id)).ok, true);
  r.held.release();
  assert.equal((await importing).reason, 'thread-not-found');
  assert.deepEqual(await fs.readdir(r.f.folder), []);
  assert.deepEqual((await r.app.room.list()).draftAttachments, []);
});

test('#817 削除の受け付け中に始めた添付の取り込みは断る', async t => {
  const r = await roomWithHeldDecode(t);
  const removing = r.app.room.remove(r.id), importing = r.load();
  assert.equal((await removing).ok, true);
  assert.equal((await importing).reason, 'thread-not-found');
  assert.deepEqual(await fs.readdir(r.f.folder), []);
});

test('#817 本文の有無を確かめられない間は、削除の記録を残し、確かめられてから消し直す', async t => {
  let time = 1000;
  const f = await fixture(t), app = await roomWithAttachments(t, f);
  const made = await threadWithImages(app);
  await app.attachments.prepareRemoval(made.thread);
  await app.files.remove(made.thread);
  app.files.releaseOwnership();
  let read;
  const next = await roomWithAttachments(t, f, { now: () => time, beforeLoad: files => {
    read = files.read;
    files.read = () => Promise.reject(Object.assign(new Error('EIO'), { kind: 'temporary' }));
  } });
  assert.ok((await fs.readdir(f.folder)).includes(made.thread + '.removal.json'));
  assert.ok((await namesWith(f, made.sent)).length > 0);
  next.files.read = read;
  time += 60000; await next.room.pump();
  assert.deepEqual(await namesWith(f, made.thread, made.sent), []);
});

// 指定したファイルへの操作だけを、一時的な入出力の失敗にする。
function breakFile(t, method, file) {
  const original = fs[method];
  return t.mock.method(fs, method, async (target, ...rest) => { if (target === file) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return original(target, ...rest); });
}

test('#817 添付の取り消しで原画像を消せないときは、縮小画像と管理情報を残して下書きを保つ', async t => {
  const f = await fixture(t), image = await f.add();
  const mock = breakFile(t, 'unlink', path.join(f.folder, image.id + '.png'));
  await assert.rejects(f.attachments.cancel(image.id), /EIO/);
  mock.mock.restore();
  const [draft] = await f.attachments.draftList();
  assert.equal(draft.id, image.id);
  assert.match(draft.thumbnail, /^data:image\/png;base64,./);
  assert.equal((await namesWith(f, image.id)).length, 3);
});

test('#817 添付の取り消しで原画像を消せたら、ほかのファイルが残っても下書き一覧から外す', async t => {
  let time = Date.now();
  const f = await fixture(t, { now: () => time, warn() {} }), image = await f.add();
  const mock = breakFile(t, 'unlink', path.join(f.folder, image.id + '.thumb'));
  await f.attachments.cancel(image.id);
  mock.mock.restore();
  assert.deepEqual(await f.attachments.draftList(), []);
  assert.ok(!(await namesWith(f, image.id)).includes(image.id + '.png'));
  time += 2 * 86400000; await f.attachments.initialize();
  assert.deepEqual(await namesWith(f, image.id), []);
});

for (const kind of ['管理情報', '取引記録']) test(`#817 ${kind}を一時的に読めないときは、削除を失敗にしてスレッドを残す`, async t => {
  const f = await fixture(t), app = await roomWithAttachments(t, f);
  const made = await threadWithImages(app);
  let file = path.join(f.folder, made.sent + '.json');
  if (kind === '取引記録') {
    // 中断した公開が残した取引記録（どのスレッドのものかは、読むまで分からない）。
    file = path.join(f.folder, '00000000-0000-4000-8000-0000000000aa.transaction.json');
    await fs.writeFile(file, '{}', { mode: 0o600 });
  }
  const mock = breakFile(t, 'open', file);
  assert.equal((await app.room.remove(made.thread)).reason, 'delete-failed');
  mock.mock.restore();
  assert.equal((await app.room.list()).threads.length, 1);
  assert.equal((await app.room.remove(made.thread)).ok, true);
  assert.deepEqual(await namesWith(f, made.sent, made.draft, made.thread), []);
});

test('#817 画像の検査を待つ間に削除され、検査も失敗した取り込みには、見つからないと返す', async t => {
  let during = null;
  const f = await fixture(t);
  const app = await roomWithAttachments(t, f, { decode: async bytes => { if (during) { await during(); throw new Error('decode rejected'); } return { ...inspectImage(bytes), thumbnail: PNG.toString('base64') }; } });
  const made = await app.room.post({ author: { kind: 'human' }, text: '相談' });
  during = () => app.room.remove(made.thread);
  assert.match((await app.room.importAttachment({ thread: made.thread, name: 'a.png', bytes: PNG })).message, /指定したスレッドが見つかりません/);
});
