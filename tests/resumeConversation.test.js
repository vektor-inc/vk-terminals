'use strict';

// 会話の再開（issue #713）の事前確認と、Codex のタスク用ポリシー付き再開での会話の引き継ぎ。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  encodeClaudeProjectDirName,
  isSameClaudeProjectDirName,
  locateClaudeConversation,
  findCodexRollout,
  locateCodexConversation,
  copyRolloutIntoPolicyHome,
} = require('../utils/resumeConversation');

const ID = '0429d088-232a-4a61-8254-d12fb9a8f526';
const CODEX_ID = '01a22ac6-a5f0-7c53-b95e-eb8aa8b3fb6b';

function makeTmp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'resume-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeRollout(sessionsDir, id, day = ['2026', '11', '30']) {
  const dir = path.join(sessionsDir, ...day);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-11-30T13-46-31-${id}.jsonl`);
  fs.writeFileSync(file, '{"type":"session_meta"}\n');
  return file;
}

test('作業フォルダ名は英数字以外を - に置き換える', () => {
  assert.equal(encodeClaudeProjectDirName('/Users/me/.app/work space'), '-Users-me--app-work-space');
  assert.equal(isSameClaudeProjectDirName('-a-b', '-a-b'), true);
  assert.equal(isSameClaudeProjectDirName('-a-c', '-a-b'), false);
  const long = `/${'a'.repeat(300)}`;
  assert.equal(isSameClaudeProjectDirName(`${encodeClaudeProjectDirName(long).slice(0, 200)}-abc123`, encodeClaudeProjectDirName(long)), true);
});

test('Claude: 作業フォルダに対応するフォルダに会話があれば ok', async (t) => {
  const tmp = makeTmp(t);
  const cwd = path.join(tmp, 'work.dir');
  fs.mkdirSync(cwd);
  const projectDir = path.join(tmp, 'claude', 'projects', encodeClaudeProjectDirName(cwd));
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, `${ID}.jsonl`), '{}\n');
  assert.deepEqual(await locateClaudeConversation({ conversationId: ID, cwd, claudeConfigDir: path.join(tmp, 'claude') }), { ok: true });
});

test('Claude: 別の作業フォルダにだけ会話があるときは 409 で、黙って別の会話にしない', async (t) => {
  const tmp = makeTmp(t);
  const other = path.join(tmp, 'other');
  const cwd = path.join(tmp, 'work');
  fs.mkdirSync(other);
  fs.mkdirSync(cwd);
  const projectDir = path.join(tmp, 'claude', 'projects', encodeClaudeProjectDirName(other));
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, `${ID}.jsonl`), '{}\n');
  const result = await locateClaudeConversation({ conversationId: ID, cwd, claudeConfigDir: path.join(tmp, 'claude') });
  assert.deepEqual(result, { ok: false, status: 409, error: 'conversation belongs to a different working directory' });
  // cwd 省略時は所在だけを確かめる。
  assert.deepEqual(await locateClaudeConversation({ conversationId: ID, claudeConfigDir: path.join(tmp, 'claude') }), { ok: true });
});

test('Claude: 会話が無い・設定フォルダが無いときは 404', async (t) => {
  const tmp = makeTmp(t);
  assert.deepEqual(
    await locateClaudeConversation({ conversationId: ID, cwd: tmp, claudeConfigDir: path.join(tmp, 'none') }),
    { ok: false, status: 404, error: 'conversation not found' },
  );
  fs.mkdirSync(path.join(tmp, 'claude', 'projects', 'p'), { recursive: true });
  assert.equal((await locateClaudeConversation({ conversationId: ID, claudeConfigDir: path.join(tmp, 'claude') })).status, 404);
});

test('Claude: 会話ファイルがシンボリックリンクなら見つかったことにしない', async (t) => {
  const tmp = makeTmp(t);
  const projectDir = path.join(tmp, 'claude', 'projects', 'p');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(tmp, 'real.jsonl'), '{}\n');
  fs.symlinkSync(path.join(tmp, 'real.jsonl'), path.join(projectDir, `${ID}.jsonl`));
  assert.equal((await locateClaudeConversation({ conversationId: ID, claudeConfigDir: path.join(tmp, 'claude') })).status, 404);
});

test('Claude: 不正な会話 ID はファイル探索をせず 400', async () => {
  assert.equal((await locateClaudeConversation({ conversationId: '../x', claudeConfigDir: '/nonexistent' })).status, 400);
});

test('Codex: sessions/YYYY/MM/DD の rollout を会話 ID で見つける（新しい日付が先）', async (t) => {
  const tmp = makeTmp(t);
  const sessions = path.join(tmp, 'sessions');
  const file = writeRollout(sessions, CODEX_ID);
  writeRollout(sessions, '11111111-1111-4111-8111-111111111111', ['2026', '12', '01']);
  const found = await findCodexRollout([sessions], CODEX_ID);
  assert.equal(found.filePath, file);
  assert.deepEqual(found.relativeDir, ['2026', '11', '30']);
  assert.equal(await findCodexRollout([sessions], '22222222-2222-4222-8222-222222222222'), null);
});

test('Codex: ポリシー無しは個人の CODEX_HOME だけ、ポリシー付きはタスク専用 CODEX_HOME だけを探す', async (t) => {
  const tmp = makeTmp(t);
  const personal = path.join(tmp, 'personal');
  const taskSessions = path.join(tmp, 'task-home', 'sessions');
  const memberSessions = path.join(tmp, 'task-home', 'member', 'sessions');
  writeRollout(path.join(personal, 'sessions'), CODEX_ID);
  const taskId = '33333333-3333-4333-8333-333333333333';
  const memberId = '44444444-4444-4444-8444-444444444444';
  writeRollout(taskSessions, taskId);
  writeRollout(memberSessions, memberId);
  const listTaskSessionDirs = async () => [taskSessions, memberSessions];

  assert.equal((await locateCodexConversation({ conversationId: CODEX_ID, taskPolicy: false, personalCodexHome: personal, listTaskSessionDirs })).ok, true);
  assert.equal((await locateCodexConversation({ conversationId: taskId, taskPolicy: false, personalCodexHome: personal, listTaskSessionDirs })).status, 404);
  assert.equal((await locateCodexConversation({ conversationId: taskId, taskPolicy: true, personalCodexHome: personal, listTaskSessionDirs })).ok, true);
  // 個人の会話をタスク専用 CODEX_HOME へ持ち込まない。member 用の会話も対象外。
  assert.equal((await locateCodexConversation({ conversationId: CODEX_ID, taskPolicy: true, personalCodexHome: personal, listTaskSessionDirs })).status, 404);
  assert.equal((await locateCodexConversation({ conversationId: memberId, taskPolicy: true, personalCodexHome: personal, listTaskSessionDirs })).status, 404);
});

test('Codex: 列挙に失敗してもタスク用ポリシー付きの再開は 404 として返す', async () => {
  const result = await locateCodexConversation({
    conversationId: CODEX_ID, taskPolicy: true, personalCodexHome: '/nonexistent', listTaskSessionDirs: async () => { throw new Error('boom'); },
  });
  assert.equal(result.status, 404);
});

test('前の世代の会話を新しい専用 CODEX_HOME の sessions へ複製し、元は残す', async (t) => {
  const tmp = makeTmp(t);
  const oldSessions = path.join(tmp, 'old', 'sessions');
  const source = writeRollout(oldSessions, CODEX_ID);
  const newHome = path.join(tmp, 'new');
  fs.mkdirSync(newHome, { mode: 0o700 });
  const found = await findCodexRollout([oldSessions], CODEX_ID);
  assert.deepEqual(await copyRolloutIntoPolicyHome(found, newHome), { ok: true });
  const copied = path.join(newHome, 'sessions', '2026', '11', '30', path.basename(source));
  assert.equal(fs.readFileSync(copied, 'utf8'), fs.readFileSync(source, 'utf8'));
  assert.equal(fs.existsSync(source), true);
  assert.equal(fs.statSync(copied).mode & 0o777, 0o600);
  // 複製先を上書きしない。
  assert.equal((await copyRolloutIntoPolicyHome(found, newHome)).ok, false);
});

test('複製元がシンボリックリンク・複製先がリンクのときは引き継がない', async (t) => {
  const tmp = makeTmp(t);
  const oldSessions = path.join(tmp, 'old', 'sessions');
  const source = writeRollout(oldSessions, CODEX_ID);
  const found = await findCodexRollout([oldSessions], CODEX_ID);
  const realHome = path.join(tmp, 'real-home');
  fs.mkdirSync(realHome);
  const linkHome = path.join(tmp, 'link-home');
  fs.symlinkSync(realHome, linkHome);
  assert.equal((await copyRolloutIntoPolicyHome(found, linkHome)).ok, false);
  assert.equal(fs.existsSync(path.join(realHome, 'sessions')), false);

  fs.rmSync(source);
  fs.writeFileSync(path.join(tmp, 'elsewhere'), 'x');
  fs.symlinkSync(path.join(tmp, 'elsewhere'), source);
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  assert.deepEqual(await copyRolloutIntoPolicyHome(found, home), { ok: false, error: 'conversation could not be handed over' });
  assert.equal(fs.existsSync(path.join(home, 'sessions', '2026', '11', '30', found.fileName)), false);
});

test('途中のフォルダがリンクのときは引き継がない', async (t) => {
  const tmp = makeTmp(t);
  const sessions = path.join(tmp, 'old', 'sessions');
  const outsideSessions = path.join(tmp, 'elsewhere', 'sessions');
  writeRollout(outsideSessions, CODEX_ID);
  fs.mkdirSync(path.join(sessions, '2026'), { recursive: true });
  fs.symlinkSync(path.join(outsideSessions, '2026', '11'), path.join(sessions, '2026', '11'));
  const rollout = {
    sessionsDir: sessions,
    relativeDir: ['2026', '11', '30'],
    fileName: `rollout-2026-11-30T13-46-31-${CODEX_ID}.jsonl`,
    filePath: path.join(sessions, '2026', '11', '30', `rollout-2026-11-30T13-46-31-${CODEX_ID}.jsonl`),
  };
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  assert.deepEqual(await copyRolloutIntoPolicyHome(rollout, home), { ok: false, error: 'conversation could not be handed over' });
  assert.equal(fs.existsSync(path.join(home, 'sessions', '2026', '11', '30', rollout.fileName)), false);
});

test('複製先に同名のファイルがあるときは上書きせず、そのファイルを残す', async (t) => {
  const tmp = makeTmp(t);
  const sessions = path.join(tmp, 'old', 'sessions');
  writeRollout(sessions, CODEX_ID);
  const found = await findCodexRollout([sessions], CODEX_ID);
  const home = path.join(tmp, 'home');
  const targetDir = path.join(home, 'sessions', '2026', '11', '30');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, found.fileName), 'existing');
  assert.equal((await copyRolloutIntoPolicyHome(found, home)).ok, false);
  assert.equal(fs.readFileSync(path.join(targetDir, found.fileName), 'utf8'), 'existing');
});

test('元のパスが通常のファイルでないときは、止まらずすぐに失敗を返す', (t) => {
  const tmp = makeTmp(t);
  const sessions = path.join(tmp, 'old', 'sessions');
  const dayDir = path.join(sessions, '2026', '11', '30');
  fs.mkdirSync(dayDir, { recursive: true });
  const fileName = `rollout-2026-11-30T13-46-31-${CODEX_ID}.jsonl`;
  const filePath = path.join(dayDir, fileName);
  if (require('node:child_process').spawnSync('mkfifo', [filePath]).status !== 0) {
    t.skip('mkfifo が使えない環境');
    return;
  }
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const rollout = { sessionsDir: sessions, relativeDir: ['2026', '11', '30'], fileName, filePath };
  // 止まる実装でもテストが固まらないよう、別プロセスで時間制限つきに実行する。
  const script = `require(${JSON.stringify(path.join(__dirname, '../utils/resumeConversation'))}).copyRolloutIntoPolicyHome(${JSON.stringify(rollout)}, ${JSON.stringify(home)}).then((r) => process.stdout.write(JSON.stringify(r)));`;
  const result = require('node:child_process').spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.error, undefined, '時間内に終わる');
  assert.deepEqual(JSON.parse(result.stdout), { ok: false, error: 'conversation could not be handed over' });
  assert.equal(fs.existsSync(path.join(home, 'sessions')), false);
});

test('#839 A69: たどらないリンクがあって会話を確かめられないときは、呼び出し元へ知らせる（通常の再開の結果は変えない）', { skip: process.platform === 'win32' }, async (t) => {
  const tmp = makeTmp(t);
  const cwd = path.join(tmp, 'work');
  const elsewhere = path.join(tmp, 'elsewhere');
  fs.mkdirSync(cwd);
  const claudeConfigDir = path.join(tmp, 'claude');
  const name = encodeClaudeProjectDirName(cwd);
  const projectDir = path.join(claudeConfigDir, 'projects', name);
  const find = async () => {
    let unreadable = 0;
    const onUnreadable = () => { unreadable++; };
    const args = { conversationId: ID, cwd, claudeConfigDir };
    const result = await locateClaudeConversation({ ...args, onUnreadable });
    assert.deepEqual(result, await locateClaudeConversation(args), '知らせる先が無くても結果は同じ');
    return [result.status, unreadable > 0];
  };
  fs.mkdirSync(path.join(claudeConfigDir, 'projects'), { recursive: true });
  assert.deepEqual(await find(), [404, false]);
  // プロジェクトのフォルダがリンク。
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere, `${ID}.jsonl`), '{}\n');
  fs.symlinkSync(elsewhere, projectDir);
  assert.deepEqual(await find(), [404, true]);
  // 会話のファイルがリンク。
  fs.unlinkSync(projectDir);
  fs.mkdirSync(projectDir);
  fs.symlinkSync(path.join(elsewhere, `${ID}.jsonl`), path.join(projectDir, `${ID}.jsonl`));
  assert.deepEqual(await find(), [404, true]);
});

test('#839 A69: Codex の日付のフォルダか会話のファイルがリンクなら、見つからないだけにせず知らせる', { skip: process.platform === 'win32' }, async (t) => {
  const tmp = makeTmp(t);
  const sessions = path.join(tmp, 'sessions');
  const elsewhere = path.join(tmp, 'elsewhere');
  const fileName = `rollout-2026-11-30T00-00-00-${CODEX_ID}.jsonl`;
  fs.mkdirSync(path.join(sessions, '2026', '11'), { recursive: true });
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere, fileName), '{}\n');
  const find = async () => {
    let unreadable = 0;
    assert.equal(await findCodexRollout([sessions], CODEX_ID, () => { unreadable++; }), null);
    assert.equal(await findCodexRollout([sessions], CODEX_ID), null);
    return unreadable > 0;
  };
  assert.equal(await find(), false);
  const day = path.join(sessions, '2026', '11', '30');
  fs.symlinkSync(elsewhere, day);
  assert.equal(await find(), true);
  fs.unlinkSync(day);
  fs.mkdirSync(day);
  fs.symlinkSync(path.join(elsewhere, fileName), path.join(day, fileName));
  assert.equal(await find(), true);
});

test('#839 A69: 会話と関係の無いリンクと切れたリンクは無いものとし、確かめられないリンクは知らせる（Claude）', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const tmp = makeTmp(t);
  const claudeConfigDir = path.join(tmp, 'claude');
  const projects = path.join(claudeConfigDir, 'projects');
  const elsewhere = path.join(tmp, 'elsewhere');
  fs.mkdirSync(path.join(projects, 'real'), { recursive: true });
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere, '22222222-2222-4222-8222-222222222222.jsonl'), '{}\n');
  const find = async () => {
    let unreadable = false;
    await locateClaudeConversation({ conversationId: ID, claudeConfigDir, onUnreadable: () => { unreadable = true; } });
    return unreadable;
  };
  fs.symlinkSync(elsewhere, path.join(projects, 'unrelated'));
  fs.symlinkSync(path.join(tmp, 'gone'), path.join(projects, 'broken'));
  fs.symlinkSync(path.join(tmp, 'gone.jsonl'), path.join(projects, 'real', `${ID}.jsonl`));
  assert.equal(await find(), false);
  const closed = path.join(tmp, 'closed');
  fs.mkdirSync(path.join(closed, 'inner'), { recursive: true });
  fs.symlinkSync(path.join(closed, 'inner'), path.join(projects, 'denied'));
  fs.chmodSync(closed, 0o000);
  try { assert.equal(await find(), true); } finally { fs.chmodSync(closed, 0o700); }
});

test('#839 A69: 会話と関係の無いリンクと切れたリンクは無いものとし、年のフォルダのリンクの先の会話は知らせる（Codex）', { skip: process.platform === 'win32' }, async (t) => {
  const tmp = makeTmp(t);
  const sessions = path.join(tmp, 'sessions');
  const elsewhere = path.join(tmp, 'elsewhere');
  const day = path.join(elsewhere, '11', '30');
  fs.mkdirSync(path.join(sessions, '2026', '11'), { recursive: true });
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, 'rollout-2026-11-30T00-00-00-22222222-2222-4222-8222-222222222222.jsonl'), '{}\n');
  const find = async () => {
    let unreadable = false;
    assert.equal(await findCodexRollout([sessions], CODEX_ID, () => { unreadable = true; }), null);
    return unreadable;
  };
  fs.symlinkSync(elsewhere, path.join(sessions, '2025'));
  fs.symlinkSync(day, path.join(sessions, '2026', '11', '29'));
  fs.symlinkSync(path.join(tmp, 'gone'), path.join(sessions, '2026', '12'));
  assert.equal(await find(), false);
  fs.writeFileSync(path.join(day, `rollout-2026-11-30T00-00-00-${CODEX_ID}.jsonl`), '{}\n');
  assert.equal(await find(), true);
});

test('#839 A69: リンクの先がファイルでなければ、会話は無いものとする（Claude・Codex）', { skip: process.platform === 'win32' }, async (t) => {
  const tmp = makeTmp(t);
  const elsewhere = path.join(tmp, 'elsewhere');
  const cwd = path.join(tmp, 'work');
  const claudeConfigDir = path.join(tmp, 'claude');
  const projectDir = path.join(claudeConfigDir, 'projects', encodeClaudeProjectDirName(cwd));
  const sessions = path.join(tmp, 'sessions');
  const day = path.join(sessions, '2026', '11', '30');
  const fileName = `rollout-2026-11-30T00-00-00-${CODEX_ID}.jsonl`;
  for (const dir of [cwd, path.join(elsewhere, `${ID}.jsonl`), path.join(elsewhere, fileName), projectDir, day]) fs.mkdirSync(dir, { recursive: true });
  let unreadable = 0;
  const onUnreadable = () => { unreadable++; };
  const claude = () => locateClaudeConversation({ conversationId: ID, cwd, claudeConfigDir, onUnreadable });
  const link = path.join(projectDir, `${ID}.jsonl`);
  // 会話のファイル名のリンクがフォルダを指す。
  fs.symlinkSync(path.join(elsewhere, `${ID}.jsonl`), link);
  assert.equal((await claude()).status, 404);
  // 作業フォルダの置き場がリンクで、その中の会話の名前がフォルダ。
  fs.unlinkSync(link);
  fs.rmdirSync(projectDir);
  fs.symlinkSync(elsewhere, projectDir);
  assert.equal((await claude()).status, 404);
  fs.symlinkSync(path.join(elsewhere, fileName), path.join(day, fileName));
  assert.equal(await findCodexRollout([sessions], CODEX_ID, onUnreadable), null);
  fs.unlinkSync(path.join(day, fileName));
  fs.rmdirSync(day);
  fs.symlinkSync(elsewhere, day);
  assert.equal(await findCodexRollout([sessions], CODEX_ID, onUnreadable), null);
  assert.equal(unreadable, 0);
});

test('#839 A75: 作業フォルダの置き場の会話を確かめられない間は、別の置き場の会話があっても作業フォルダ違いとしない', { skip: process.platform === 'win32' }, async (t) => {
  const tmp = makeTmp(t);
  const cwd = path.join(tmp, 'work');
  const elsewhere = path.join(tmp, 'elsewhere');
  const claudeConfigDir = path.join(tmp, 'claude');
  const projects = path.join(claudeConfigDir, 'projects');
  const projectDir = path.join(projects, encodeClaudeProjectDirName(cwd));
  for (const dir of [cwd, elsewhere, path.join(projects, 'other')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(projects, 'other', `${ID}.jsonl`), '{}\n');
  fs.writeFileSync(path.join(elsewhere, `${ID}.jsonl`), '{}\n');
  const args = { conversationId: ID, cwd, claudeConfigDir };
  const find = async () => {
    let unreadable = 0;
    const { status } = await locateClaudeConversation({ ...args, onUnreadable: () => { unreadable++; } });
    assert.equal((await locateClaudeConversation(args)).status, 409, '知らせる先が無い呼び出しの結果は変えない');
    return [status, unreadable > 0];
  };
  assert.deepEqual(await find(), [409, false]);
  // 無関係なリンクの先に会話があっても、作業フォルダ違いは確定している。
  fs.symlinkSync(elsewhere, path.join(projects, 'linked'));
  assert.deepEqual(await find(), [409, true]);
  fs.symlinkSync(elsewhere, projectDir);
  assert.deepEqual(await find(), [404, true]);
  fs.unlinkSync(projectDir);
  fs.mkdirSync(projectDir);
  fs.symlinkSync(path.join(elsewhere, `${ID}.jsonl`), path.join(projectDir, `${ID}.jsonl`));
  assert.deepEqual(await find(), [404, true]);
});
