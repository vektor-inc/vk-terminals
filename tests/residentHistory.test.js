'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createResidentHistory, validate, environment } = require('../utils/residentHistory');
const git = '/usr/bin/git';
const source = { owner: 'one', isCurrent: () => true };
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-hist-test-'));
  const repo = path.join(root, 'registered'); fs.mkdirSync(repo);
  const run = (...args) => execFileSync(git, ['-C', repo, ...args], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
  run('init', '-q'); run('config', 'user.name', 'Test'); run('config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(repo, 'file.txt'), '最初の内容\n'); run('add', '.'); run('commit', '-qm', 'first');
  const first = run('rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(repo, 'file.txt'), '次の内容\n'); run('add', '.'); run('commit', '-qm', 'second');
  const history = createResidentHistory({ registration: () => ({ searchPaths: [repo] }), executable: () => git });
  t.after(() => { history.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, repo, run, first, history };
}

test('本物の Git: 履歴・コミット差分・blame は作業ツリーと index を読まず変更しない', async t => {
  const { repo, history, run, first } = fixture(t);
  fs.writeFileSync(path.join(repo, 'file.txt'), 'INDEX_SECRET\n'); run('add', '.');
  fs.writeFileSync(path.join(repo, 'file.txt'), 'WORKTREE_SECRET\n');
  const before = fs.readFileSync(path.join(repo, '.git', 'index'));
  for (const operation of ['history', 'diff', 'blame']) {
    const result = await history.read(operation, { cwd: repo, ...(operation === 'blame' ? { path: 'file.txt' } : {}) }, source);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(result.text, operation === 'history' ? /second/ : /次の内容/);
    assert.doesNotMatch(result.text, /INDEX_SECRET|WORKTREE_SECRET/);
    assert.match(result.revision, /^[a-f0-9]{40}$/);
  }
  const diff = await history.read('diff', { cwd: repo, base: first }, source);
  assert.match(diff.text, /-最初の内容/);
  assert.deepEqual(fs.readFileSync(path.join(repo, '.git', 'index')), before);
  assert.equal(run('rev-parse', 'HEAD').trim(), (await history.read('history', { cwd: repo }, source)).revision);
});

test('攻撃用 config: diff・textconv・署名検証・pager・fsmonitor・hooks と外部ファイル設定を隔離する', async t => {
  const { root, repo, history, run } = fixture(t);
  const marker = path.join(root, 'EXECUTED');
  const attack = path.join(root, 'attack');
  fs.writeFileSync(attack, `#!/bin/sh\ntouch '${marker}'\nprintf ATTACK_SECRET\n`, { mode: 0o755 });
  // 通常の Git に実際に実行させ、攻撃設定が有効なことも確認する。
  run('config', 'diff.external', attack);
  run('diff', 'HEAD~', 'HEAD'); assert.ok(fs.existsSync(marker)); fs.unlinkSync(marker);
  for (const [key, value] of [['diff.evil.command', attack], ['diff.evil.textconv', attack], ['gpg.program', attack], ['log.showSignature', 'true'], ['core.pager', attack], ['pager.log', attack], ['core.fsmonitor', attack], ['core.hooksPath', root], ['mailmap.file', attack], ['blame.ignoreRevsFile', attack], ['diff.orderFile', attack], ['remote.origin.promisor', 'true'], ['include.path', attack]]) run('config', key, value);
  fs.writeFileSync(path.join(repo, '.gitattributes'), '* diff=evil\n');
  fs.writeFileSync(path.join(repo, '.git', 'info', 'attributes'), '* diff=evil\n');
  for (const operation of ['history', 'diff', 'blame']) {
    const result = await history.read(operation, { cwd: repo, path: 'file.txt' }, source);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.doesNotMatch(result.text, /ATTACK_SECRET/);
  }
  assert.equal(fs.existsSync(marker), false);
});

test('値の検査と literal pathspec: オプション・リビジョン式・特殊パスを拒否する', async t => {
  const { repo, history, run } = fixture(t);
  for (const input of [{ revision: '--output=x' }, { revision: 'HEAD:file.txt' }, { revision: 'HEAD@{1}' }, { path: ':(top)*' }, { path: '-x' }, { path: '../x' }, { extra: true }]) assert.equal(validate('history', { cwd: repo, ...input }), null);
  fs.writeFileSync(path.join(repo, '[abc]'), 'literal\n'); run('add', '.'); run('commit', '-qm', 'literal');
  const result = await history.read('diff', { cwd: repo, path: '[abc]' }, source);
  assert.equal(result.ok, true); assert.match(result.text, /literal/);
  assert.equal(validate('github', { repo: 'owner/repo', action: 'issue', number: 1, endpoint: 'x' }), null);
  for (const repo of ['-a/b', 'a/../b', 'https://github.com/a/b', 'a/b?x', 'a/.']) assert.equal(validate('github', { repo, action: 'issues' }), null);
});

test('登録外・symlink・親リポジトリ・gitdir ファイルの外向きを拒否する', async t => {
  const { root, repo, history } = fixture(t);
  const outside = path.join(root, 'outside'); fs.mkdirSync(outside);
  assert.equal((await history.read('history', { cwd: outside }, source)).ok, false);
  const link = path.join(repo, 'link'); fs.symlinkSync(outside, link);
  assert.equal((await history.read('history', { cwd: link }, source)).ok, false);
  const nested = path.join(repo, 'nested'); fs.mkdirSync(nested);
  const onlyNested = createResidentHistory({ registration: () => ({ searchPaths: [nested] }), executable: () => git }); t.after(() => onlyNested.close());
  assert.equal((await onlyNested.read('history', { cwd: nested }, source)).ok, false);
  fs.renameSync(path.join(repo, '.git'), path.join(outside, 'metadata'));
  fs.writeFileSync(path.join(repo, '.git'), `gitdir: ${outside}/metadata\n`);
  assert.equal((await history.read('history', { cwd: repo }, source)).ok, false);
});

test('alternates の連鎖・objects 内の symlink・commondir の外向きを拒否する', async t => {
  const { root, repo, history } = fixture(t);
  const outside = path.join(root, 'outside'); fs.mkdirSync(outside);
  const objects = path.join(repo, '.git', 'objects');
  const alternate = path.join(repo, 'alternate'); fs.mkdirSync(path.join(alternate, 'info'), { recursive: true });
  fs.writeFileSync(path.join(objects, 'info', 'alternates'), alternate + '\n');
  fs.writeFileSync(path.join(alternate, 'info', 'alternates'), outside + '\n');
  assert.equal((await history.read('history', { cwd: repo }, source)).ok, false);
  fs.unlinkSync(path.join(objects, 'info', 'alternates'));
  fs.symlinkSync(outside, path.join(objects, 'outside'));
  assert.equal((await history.read('history', { cwd: repo }, source)).ok, false);
  fs.unlinkSync(path.join(objects, 'outside'));
  fs.writeFileSync(path.join(repo, '.git', 'commondir'), outside + '\n');
  assert.equal((await history.read('history', { cwd: repo }, source)).ok, false);
});

test('長い日本語の単一行は cursor で欠損なく続き、コミット更新後も同じ内容を返す', async t => {
  const { repo, history, run } = fixture(t);
  fs.writeFileSync(path.join(repo, 'file.txt'), '日本語😀'.repeat(9000)); run('add', '.'); run('commit', '-qm', 'long');
  let result = await history.read('diff', { cwd: repo }, source); assert.equal(result.ok, true); assert.ok(result.cursor);
  const revision = result.revision; let text = result.text;
  fs.writeFileSync(path.join(repo, 'file.txt'), 'changed'); run('add', '.'); run('commit', '-qm', 'changed');
  assert.equal((await history.read('diff', { cursor: result.cursor }, { ...source, owner: 'other' })).ok, false);
  while (result.cursor) { result = await history.read('diff', { cursor: result.cursor }, source); assert.equal(result.revision, revision); text += result.text; }
  assert.match(text, /日本語😀/); assert.doesNotMatch(text, /�|changed/);
  assert.equal((text.match(/日本語😀/g) || []).length, 9000);
});

function fakeGh(t, body, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-gh-test-'));
  const file = path.join(dir, 'gh');
  fs.writeFileSync(file, `#!${process.execPath}\n${body}`, { mode: 0o755 });
  const history = createResidentHistory({ executable: () => file, ...options });
  t.after(() => { history.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { history, dir };
}

test('偽 gh: 全操作は github.com の固定 GET。CI は必要な項目だけ返す', async t => {
  const { history } = fakeGh(t, `
    const a = process.argv.slice(2);
    if (a[0] !== 'api' || a[2] !== 'github.com' || a[4] !== 'GET') process.exit(3);
    if (Object.keys(process.env).some(k => /^(VK_|GIT_DIR|GH_HOST|GH_REPO|GH_PAGER)/.test(k) && k !== 'GH_PAGER')) process.exit(4);
    const endpoint = a.at(-1);
    if (endpoint.endsWith('/pulls/1')) console.log(JSON.stringify({head:{sha:'a'.repeat(40)}}));
    else if(endpoint.includes('check-runs')) console.log(JSON.stringify({check_runs:[{name:'test',status:'completed',conclusion:'success',html_url:'https://github.com/check',output:{text:'SECRET_LOG'}}]}));
    else if(endpoint.includes('/status?')) console.log(JSON.stringify({statuses:[{context:'legacy',state:'success',target_url:'https://github.com/status'}]}));
    else console.log(JSON.stringify({endpoint}));
  `);
  for (const action of ['issues','pulls','issue','pull','comments','review_comments','diff','checks']) {
    const result = await history.read('github', { repo: 'owner/repo', action, ...(['issues','pulls'].includes(action) ? { query: '日本語' } : { number: 1 }) }, source);
    assert.equal(result.ok, true, JSON.stringify(result)); assert.doesNotMatch(result.text, /SECRET_LOG/);
    if (action === 'checks') { assert.match(result.text, /success/); assert.deepEqual(JSON.parse(result.text).statuses.map(c => c.status), ['success']); }
  }
});

test('gh の標準エラーは固定の分類へ置換し、秘密を返さない', async t => {
  for (const [error, reason] of [['auth login (HTTP 401)', 'not-logged-in'], ['Not Found (HTTP 404)','not-found-or-forbidden'], ['rate limit (HTTP 429)', 'rate-limited'], ['connection failed', 'network-failed'], ['forbidden (HTTP 403)', 'not-found-or-forbidden'], ['rate limit (HTTP 403)', 'rate-limited'], ['invalid search (HTTP 422)', 'not-found-or-forbidden'], ['large (HTTP 406)', 'diff-too-large'], ['gone (HTTP 410)', 'deleted'], ['server 401 (HTTP 500)', 'github-read-failed'], ['server (HTTP 503)', 'github-read-failed']]) {
    const { history } = fakeGh(t, `process.stderr.write(${JSON.stringify(error + ' SECRET_TOKEN')});process.exit(1)`);
    const result = await history.read('github', { repo: 'owner/repo', action: 'issues' }, source);
    assert.equal(result.reason, reason); assert.doesNotMatch(JSON.stringify(result), /SECRET_TOKEN/);
    assert.ok(result.message); assert.doesNotMatch(result.message, /読み取りできませんでした/);
    if (reason === 'not-found-or-forbidden') assert.match(result.message, /検索条件/);
  }
});

test('時間切れ・切断・送信元失効・同時実行上限で子プロセスを終了する', async t => {
  const { history, dir } = fakeGh(t, `require('fs').writeFileSync(__filename+'.pid',String(process.pid));setInterval(()=>{},1000)`, { timeoutMs: 3000 });
  const args = { repo: 'owner/repo', action: 'issues' };
  const pending = [history.read('github', args, source), history.read('github', args, source), history.read('github', args, source)];
  assert.equal((await history.read('github', args, source)).reason, 'busy');
  const results = await Promise.all(pending); assert.ok(results.every(r => r.reason === 'timeout'));
  const pid = Number(fs.readFileSync(path.join(dir, 'gh.pid'), 'utf8')); assert.throws(() => process.kill(pid, 0));
  const controller = new AbortController(); const disconnected = history.read('github', args, { ...source, signal: controller.signal }); controller.abort();
  assert.equal((await disconnected).reason, 'cancelled');
  let current = true; const expired = history.read('github', args, { ...source, isCurrent: () => current }); current = false;
  assert.equal((await expired).reason, 'source-expired');
});

test('許可する環境変数だけを生成する', () => {
  assert.equal(environment().HOME, undefined); assert.equal(environment().GIT_DIR, undefined);
  assert.equal(environment().GIT_OPTIONAL_LOCKS, '0'); assert.equal(environment().GIT_NO_LAZY_FETCH, '1');
  assert.equal(environment(true).GH_HOST, undefined); assert.equal(environment(true).VK_TOKEN, undefined);
});

test('登録内 worktree と alternates は読める', async t => {
  const { repo, history, run } = fixture(t);
  const work = path.join(repo, 'work'); run('worktree', 'add', '-qb', 'work', work);
  const result = await history.read('history', { cwd: work }, source);
  assert.equal(result.ok, true, JSON.stringify(result)); assert.match(result.text, /second/);
  const alternate = path.join(repo, 'alternate'); fs.mkdirSync(alternate);
  fs.writeFileSync(path.join(repo, '.git', 'objects', 'info', 'alternates'), alternate + '\n');
  assert.equal((await history.read('history', { cwd: repo }, source)).ok, true);
});

test('署名検証・textconv の有効な攻撃設定でも外部プログラムを起動しない', async t => {
  const { root, repo, history, run } = fixture(t);
  const marker = path.join(root, 'executed'); const script = path.join(root, 'attack');
  fs.writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\ncat\n`, { mode: 0o755 });
  // 署名ヘッダー入りのコミットを作り、標準 Git では検証用プログラムが動くことを確かめる。
  const tree = run('rev-parse', 'HEAD^{tree}').trim();
  const signed = `tree ${tree}\nauthor Test <test@example.invalid> 1700000000 +0000\ncommitter Test <test@example.invalid> 1700000000 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n fake\n -----END PGP SIGNATURE-----\n\nsigned\n`;
  const oid = execFileSync(git, ['-C', repo, 'hash-object', '-t', 'commit', '-w', '--stdin'], { input: signed, encoding: 'utf8' }).trim();
  run('config', 'gpg.program', script); run('config', 'log.showSignature', 'true');
  run('log', '-1', oid); assert.ok(fs.existsSync(marker)); fs.unlinkSync(marker);
  assert.equal((await history.read('history', { cwd: repo, revision: oid }, source)).ok, true);
  assert.equal(fs.existsSync(marker), false);
  run('config', 'diff.evil.textconv', script);
  fs.writeFileSync(path.join(repo, '.git', 'info', 'attributes'), '* diff=evil\n');
  run('show', '--textconv', 'HEAD:file.txt'); assert.ok(fs.existsSync(marker)); fs.unlinkSync(marker);
  assert.equal((await history.read('diff', { cwd: repo }, source)).ok, true);
  assert.equal((await history.read('blame', { cwd: repo, path: 'file.txt' }, source)).ok, true);
  assert.equal(fs.existsSync(marker), false);
});

test('巨大な GitHub 差分は続きが返り、JSON出力上限・未導入 gh と資格情報も扱う', async t => {
  const large = fakeGh(t, `process.stdout.write('x'.repeat(3*1024*1024));`);
  const first = await large.history.read('github', { repo: 'owner/repo', action: 'diff', number: 1 }, source);
  assert.equal(first.ok, true); assert.ok(first.cursor);
  const next = await large.history.read('github', { cursor: first.cursor }, source);
  assert.equal(next.ok, true); assert.equal(next.text, first.text);
  assert.equal((await large.history.read('github', { repo: 'owner/repo', action: 'issues' }, source)).reason, 'output-limit');
  const missing = createResidentHistory({ executable: () => null }); t.after(() => missing.close());
  assert.equal((await missing.read('github', { repo: 'owner/repo', action: 'issues' }, source)).reason, 'gh-unavailable');
  const safe = fakeGh(t, `console.log(JSON.stringify({text:'ghp_secret123\\u202eevil'}))`);
  const result = await safe.history.read('github', { repo: 'owner/repo', action: 'issues' }, source);
  assert.equal(result.ok, true); assert.doesNotMatch(result.text, /secret123|\u202e/);
});

test('Git/gh の環境差し替えと常駐の資格情報を引き継がない', async t => {
  const { root, repo, history } = fixture(t);
  const keys = ['GIT_DIR', 'GIT_EXTERNAL_DIFF', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GH_HOST', 'GH_REPO', 'GH_PAGER', 'VK_RESIDENT_SECRET'];
  const previous = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  t.after(() => { for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; } });
  Object.assign(process.env, { GIT_DIR: root, GIT_EXTERNAL_DIFF: '/invalid/attack', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'include.path', GIT_CONFIG_VALUE_0: '/invalid/config', GH_HOST: 'evil.invalid', GH_REPO: 'evil/repo', GH_PAGER: '/invalid/pager', VK_RESIDENT_SECRET: 'private' });
  const result = await history.read('diff', { cwd: repo }, source);
  assert.equal(result.ok, true, JSON.stringify(result));
  const gh = fakeGh(t, `
    if (process.env.GH_HOST || process.env.GH_REPO || process.env.GIT_DIR || process.env.GIT_EXTERNAL_DIFF || process.env.VK_RESIDENT_SECRET || process.env.GIT_CONFIG_COUNT || process.env.GH_PAGER !== 'cat') process.exit(2);
    console.log('{}');
  `);
  assert.equal((await gh.history.read('github', { repo: 'owner/repo', action: 'issues' }, source)).ok, true);
});

// レビュー再現: 件数より出力サイズが大きい履歴でも先頭と続きを読める。
test('2MiB超の履歴は必要な分だけ取得し cursor の再試行でも同じ結果を返す', async t => {
  const { repo, run, history } = fixture(t);
  const message = path.join(repo, 'message');
  fs.writeFileSync(message, 'large-history\n' + '日本語😀'.repeat(190000));
  run('commit', '--allow-empty', '-q', '-F', message);
  const first = await history.read('history', { cwd: repo }, source);
  assert.equal(first.ok, true, JSON.stringify(first)); assert.ok(first.cursor);
  const next = await history.read('history', { cursor: first.cursor }, source);
  assert.equal(next.ok, true); assert.ok(next.cursor);
  assert.deepEqual(await history.read('history', { cursor: first.cursor }, source), next);
  assert.doesNotMatch(next.text, /�/);
});

test('登録の読込は objects のファイル数によらず1要求1回', async t => {
  const { repo } = fixture(t); let reads = 0;
  const history = createResidentHistory({ registration: () => { reads++; return { searchPaths: [repo] }; }, executable: () => git });
  t.after(() => history.close());
  assert.equal((await history.read('history', { cwd: repo }, source)).ok, true);
  assert.equal(reads, 1);
});

test('検索は空白区切りの全語を引用し修飾子を注入できない', async t => {
  const { history } = fakeGh(t, `
    const q = new URL('https://github.com/' + process.argv.at(-1)).searchParams.get('q');
    console.log(JSON.stringify({items:[{title:q}]}));
  `);
  for (const [query, expected] of [['alpha beta', '"alpha" "beta"'], [' alpha  beta ', '"alpha" "beta"'], ['repo:evil/other is:pr', '"repo:evil/other" "is:pr"']]) {
    const r = await history.read('github', { repo:'owner/repo', action:'issues', query }, source);
    assert.equal(JSON.parse(r.text).items[0].title, 'repo:owner/repo is:issue ' + expected);
  }
});

test('GitHub の本文は必要な項目に限定する', async t => {
  const { history } = fakeGh(t, `console.log(JSON.stringify({number:1,title:'Title',body:'Body',state:'open',user:{login:'author',avatar_url:'UNNEEDED'},html_url:'https://github.com/o/r/issues/1',repository_url:'UNNEEDED',labels:[{name:'bug',url:'UNNEEDED'}]}))`);
  const r = await history.read('github', {repo:'owner/repo',action:'issue',number:1}, source);
  assert.equal(r.ok,true); assert.match(r.text,/author/); assert.doesNotMatch(r.text,/UNNEEDED/);
});


test('小さい差分でも cursor は逐次・同時の再試行で同じ応答を返す', async t => {
  const { repo, run, history } = fixture(t);
  fs.writeFileSync(path.join(repo, 'file.txt'), '日本語😀'.repeat(9000)); run('add', '.'); run('commit', '-qm', 'long');
  const first = await history.read('diff', {cwd:repo}, source);
  const results = await Promise.all([history.read('diff',{cursor:first.cursor},source), history.read('diff',{cursor:first.cursor},source)]);
  assert.equal(results[0].ok,true); assert.deepEqual(results[1],results[0]);
  assert.deepEqual(await history.read('diff',{cursor:first.cursor},source),results[0]);
});

test('巨大なコミット差分と blame でも先頭と続きを取得できる', async t => {
  const { repo, run, history } = fixture(t);
  fs.writeFileSync(path.join(repo,'file.txt'), '日本語😀'.repeat(190000)); run('add','.'); run('commit','-qm','large');
  for (const operation of ['diff','blame']) {
    const first = await history.read(operation,{cwd:repo,path:'file.txt'},source);
    assert.equal(first.ok,true,JSON.stringify(first)); assert.ok(first.cursor);
    const next = await history.read(operation,{cursor:first.cursor},source);
    assert.equal(next.ok,true,JSON.stringify(next)); assert.doesNotMatch(next.text,/�/);
  }
});

test('通常の objects ファイルは個別 stat せず、ディレクトリとリンクは検査する', async t => {
  const { repo, history } = fixture(t);
  const directory = path.join(repo,'.git','objects','ab'); fs.mkdirSync(directory,{recursive:true});
  for (let n=0;n<300;n++) fs.writeFileSync(path.join(directory,String(n).padStart(38,'0')),'unused');
  const realDirectory = fs.realpathSync(directory);
  const original = fs.promises.lstat; let calls=0;
  fs.promises.lstat = async (...args) => { if (String(args[0]).startsWith(realDirectory)) calls++; return original(...args); };
  t.after(()=>{fs.promises.lstat=original;});
  assert.equal((await history.read('history',{cwd:repo},source)).ok,true);
  assert.ok(calls < 10, String(calls));
});

test('ストリームの境界をまたぐ資格情報を続きを含めて除く', async t => {
  const { history } = fakeGh(t, `
    process.stdout.write('a'.repeat(11995)+' ghp_'+'SECRET'.repeat(15000)+' end 日本語😀');
  `);
  let result = await history.read('github',{repo:'owner/repo',action:'diff',number:1},source); let text='';
  while (true) { assert.equal(result.ok,true); text+=result.text; if(!result.cursor)break; result=await history.read('github',{cursor:result.cursor},source); }
  assert.doesNotMatch(text,/SECRET|�/); assert.match(text,/end 日本語😀/);
});

// 入力の受理・拒否を表で固定し、Git が受け取る前に確認する。
test('revision と repo の入力表: 日本語・記号・ドット名と危険な式を区別する', () => {
  for (const revision of ['HEAD', 'HEAD^1', 'feature/日本語', 'fix/#12', 'release/v1+2', 'タグ１２', '#12', '+release']) {
    assert.ok(validate('history', { cwd: '/', revision }), revision);
  }
  for (const revision of ['-HEAD', ':HEAD', 'a:b', 'a..b', 'HEAD@{1}', 'a\nb', 'a\u200bb', 'a\u2066b', 'a b', 'a\u034fb', 'a\u3164b', 'a\u115fb']) {
    assert.equal(validate('history', { cwd: '/', revision }), null, revision);
  }
  for (const repo of ['owner/.github', 'owner/_repo', 'owner/-repo', 'owner/repo.name']) assert.ok(validate('github', { repo, action: 'issues' }), repo);
  for (const repo of ['owner/.', 'owner/..', 'owner/', 'owner/' + 'a'.repeat(101)]) assert.equal(validate('github', { repo, action: 'issues' }), null, repo);
});

test('浅いクローン: depth 1 と 2 で履歴・差分が読める', async t => {
  const { root, repo } = fixture(t);
  for (const depth of [1, 2]) {
    const clone = path.join(root, 'clone' + depth);
    execFileSync(git, ['clone', '-q', '--depth', String(depth), 'file://' + repo, clone]);
    const history = createResidentHistory({ registration: () => ({ searchPaths: [clone] }), executable: () => git }); t.after(() => history.close());
    for (const operation of ['history', 'diff']) {
      const result = await history.read(operation, { cwd: clone }, source);
      assert.equal(result.ok, true, JSON.stringify(result)); assert.match(result.text, /second/);
    }
  }
});

test('path はリポジトリ直下基準。空の履歴・差分には確認案内が付く', async t => {
  const { repo, history, first } = fixture(t);
  const sub = path.join(repo, 'sub'); fs.mkdirSync(sub);
  for (const operation of ['history', 'diff']) {
    assert.match((await history.read(operation, { cwd: sub, path: 'file.txt', ...(operation === 'diff' ? { base: first } : {}) }, source)).text, operation === 'history' ? /second/ : /次の内容/);
    const result = await history.read(operation, { cwd: sub, path: 'missing.txt', ...(operation === 'diff' ? { base: first } : {}) }, source);
    assert.equal(result.text, ''); assert.match(result.message, /リポジトリ直下/);
  }
});

test('検索は10ページで終了し11ページ目を送信しない', async t => {
  const { history } = fakeGh(t, `if (!process.argv.at(-1).endsWith('page=10')) process.exit(1);console.log('{"items":[]}');`);
  for (const action of ['issues', 'pulls']) {
    const last = await history.read('github', { repo: 'owner/repo', action, page: 10 }, source);
    assert.equal(last.ok, true); assert.equal(last.nextPage, null);
    const beyond = await history.read('github', { repo: 'owner/repo', action, page: 11 }, source);
    assert.equal(beyond.reason, 'search-page-limit'); assert.match(beyond.message, /query/);
  }
});

test('指定フォルダの拒否理由・案内を維持し、管理情報の登録外を区別する', async t => {
  const { root, repo } = fixture(t);
  const { resolveWorkPaneDirectory } = require('../utils/residentWorkPaneRequest');
  for (const settings of [{}, { searchPaths: [repo] }]) {
    const history = createResidentHistory({ registration: () => settings, executable: () => git }); t.after(() => history.close());
    for (const cwd of [root, path.join(repo, 'missing')]) {
      const decision = resolveWorkPaneDirectory(cwd, settings);
      const result = await history.read('history', { cwd }, source);
      assert.equal(result.reason, decision.reason); assert.equal(result.message, decision.message);
    }
  }
  const outside = path.join(root, 'metadata'); fs.renameSync(path.join(repo, '.git'), outside);
  fs.writeFileSync(path.join(repo, '.git'), 'gitdir: ' + outside + '\n');
  const history = createResidentHistory({ registration: () => ({ searchPaths: [repo] }), executable: () => git }); t.after(() => history.close());
  const result = await history.read('history', { cwd: repo }, source);
  assert.equal(result.reason, 'history-directory-not-registered'); assert.match(result.message, /履歴の保存場所/); assert.doesNotMatch(JSON.stringify(result), new RegExp(outside));
});

test('objects の参照名は大小文字をそろえて検査する', async t => {
  const { root, repo, history } = fixture(t);
  const outside = path.join(root, 'outside'); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(repo, '.git', 'objects', 'info', 'AlTeRnAtEs'), outside + '\n');
  const result = await history.read('history', { cwd: repo }, source);
  assert.equal(result.ok, false); assert.equal(result.reason, 'history-directory-not-registered');
});

test('Git 実行前後で objects 参照の有無と内容を照合する', async t => {
  for (const change of ['add', 'remove', 'change', 'chain']) {
    const { repo } = fixture(t);
    const file = path.join(repo, '.git', 'objects', 'info', 'alternates');
    const store = path.join(repo, 'store'); fs.mkdirSync(path.join(store, 'info'), { recursive: true });
    const chain = path.join(store, 'info', 'alternates');
    if (change !== 'add') fs.writeFileSync(file, store + '\n');
    let changed = false;
    const history = createResidentHistory({ registration: () => ({ searchPaths: [repo] }), executable: () => {
      if (!changed) {
        changed = true;
        if (change === 'remove') fs.unlinkSync(file);
        else fs.writeFileSync(change === 'chain' ? chain : file, change === 'add' ? store + '\n' : '\n');
      }
      return git;
    } }); t.after(() => history.close());
    const result = await history.read('history', { cwd: repo }, source);
    assert.equal(result.ok, false, change); assert.equal(result.reason, 'git-read-failed'); assert.equal(result.text, undefined);
  }
});

test('既定の CLI 探索: Homebrew のリポジトリ・Cellar と cwd / を許可する', async t => {
  const { history: unused, dir } = fakeGh(t, `console.log('{"items":[]}');`);
  unused.close();
  const originalLstat = fs.lstatSync; const originalStat = fs.statSync; const originalRealpath = fs.realpathSync; const originalExists = fs.existsSync;
  const stat = fs.statSync(dir); const fileStat = fs.statSync(path.join(dir, 'gh'));
  // 固定候補の配置だけを模擬し、既定探索と既存の信頼検査を通す。
  t.mock.method(fs, 'lstatSync', value => {
    if (value === '/opt' || value === '/opt/homebrew' || String(value).startsWith('/opt/homebrew/')) {
      if (value === '/opt/homebrew/bin/gh') return { ...fileStat, isSymbolicLink: () => true };
      return String(value).endsWith('/1/bin/gh') ? fileStat : stat;
    }
    return originalLstat(value);
  });
  t.mock.method(fs, 'readlinkSync', () => '/opt/homebrew/Cellar/gh/1/bin/gh');
  t.mock.method(fs, 'statSync', value => String(value).startsWith('/opt/homebrew/') ? fileStat : originalStat(value));
  t.mock.method(fs, 'realpathSync', value => String(value).startsWith('/opt/homebrew/') ? path.join(dir, 'gh') : originalRealpath(value));
  t.mock.method(fs, 'existsSync', value => value === '/opt/homebrew/.git' || originalExists(value));
  t.mock.method(process, 'cwd', () => '/');
  const history = createResidentHistory(); t.after(() => history.close());
  const result = await history.read('github', { repo: 'owner/repo', action: 'issues' }, source);
  assert.equal(result.ok, true, JSON.stringify(result));
});

test('既定の Git 探索: cwd / でもシステム Git を利用できる', async t => {
  const { repo } = fixture(t);
  t.mock.method(process, 'cwd', () => '/');
  const history = createResidentHistory({ registration: () => ({ searchPaths: [repo] }) }); t.after(() => history.close());
  assert.equal((await history.read('history', { cwd: repo }, source)).ok, true);
});


test('ツールの説明と invalid は修正すべき引数を示す', async t => {
  const { HISTORY_TOOLS, HISTORY_OPERATIONS } = require('../utils/residentHistory');
  for (const tool of HISTORY_TOOLS.filter(tool => tool.name.startsWith('git_'))) assert.match(tool.description, /リポジトリ直下.*utils\/foo.js/);
  assert.match(HISTORY_TOOLS.find(tool => tool.name === 'git_diff').description, /base に <revision>\^1/);
  assert.match(HISTORY_TOOLS.find(tool => tool.name === 'read_github').description, /number が必須/);
  assert.match(HISTORY_OPERATIONS.github.invalid, /query は issues \/ pulls だけ/);
  const { history } = fakeGh(t, "process.exit(99)");
  assert.match((await history.read('github', { repo: 'owner/repo', action: 'issue' }, source)).message, /number が必須/);
  assert.match((await history.read('history', { cwd: 'relative' }, source)).message, /cwd は絶対パス/);
});

test('日本語ファイル名は差分と blame に読みやすく出て path に再利用でき、安全化も通る', async t => {
  const { repo, history, run } = fixture(t);
  const filename = '日本語.txt';
  const unsafe = '制御\x1b不可視\u200b方向\u202e終わり';
  fs.writeFileSync(path.join(repo, filename), unsafe + '\n');
  run('add', '.'); run('commit', '-qm', unsafe);
  // 差分ヘッダーから取り出した名前を、履歴と blame の path として使う。
  const diff = await history.read('diff', { cwd: repo }, source);
  assert.equal(diff.ok, true, JSON.stringify(diff));
  assert.match(diff.text, /^diff --git a\/日本語\.txt b\/日本語\.txt$/m);
  const diffPath = /^\+\+\+ b\/(.+)$/m.exec(diff.text)?.[1];
  assert.equal(diffPath, filename);
  const log = await history.read('history', { cwd: repo, path: diffPath }, source);
  const blame = await history.read('blame', { cwd: repo, path: diffPath }, source);
  assert.equal(log.ok, true); assert.equal(blame.ok, true);
  assert.match(blame.text, /^filename 日本語\.txt$/m);
  for (const result of [diff, log, blame]) {
    assert.match(result.text, /制御不可視<U\+200B>方向<U\+202E>終わり/);
    assert.doesNotMatch(result.text, /[\x1b\u200b\u202e]/);
  }
});


// 文字種ごとの期待値を、逐次出力と JSON の共通処理で確かめる。
const outputCases = [
  ['日本語', '日本語', '日本語'], ['絵文字', '😀', '😀'], ['結合文字', 'e\u0301', 'e\u0301'],
  ['改行・タブ', '\n\t', '\n\t'], ['CR・ESC・C0・DEL', String.fromCharCode(...Array.from({length:32},(_,i)=>i).filter(i=>i!==9 && i!==10),127), ''],
  ...[[0x80,0x9f], [0xad,0xad], [0x61c,0x61c], [0x180e,0x180e], [0x200b,0x200f],
    [0x2028,0x202e], [0x2060,0x206f], [0xfe00,0xfe0f], [0xfeff,0xfeff],
    [0xe0000,0xe007f], [0xe0100,0xe01ef], [0x115f,0x1160], [0x34f,0x34f]]
    .map(([first,last]) => {
      const codes = Array.from({length:last-first+1}, (_,i) => first+i);
      return [`U+${first.toString(16)}..${last.toString(16)}`, String.fromCodePoint(...codes),
        codes.map(c => `<U+${c.toString(16).toUpperCase().padStart(4,'0')}>`).join('')];
    }),
];
for (const [name, input, expected] of outputCases) test(`A19 文字種表: ${name}`, async t => {
  const { history } = fakeGh(t, `process.stdout.write(process.argv.at(-1).includes('/issues/') ? JSON.stringify({title:${JSON.stringify(input)}}) : ${JSON.stringify(input)})`);
  const result = await history.read('github', {repo:'owner/repo',action:'diff',number:1}, source);
  assert.equal(result.ok,true); assert.equal(result.text, expected);
  const json = await history.read('github', {repo:'owner/repo',action:'issue',number:1}, source);
  assert.equal(json.ok,true); assert.equal(JSON.parse(json.text).title, expected);
});

test('A18 不可視文字のある名前は diff・blame で区別し表示名で別内容を返さない', async t => {
  const { repo, history, run } = fixture(t);
  for (const [name, content] of [['auth.js','NORMAL'], ['au\u200bth.js','VISIBLE'], ['au\u00adth.js','SOFT'], ['au<U+200B>th.js','MARKER']]) {
    fs.writeFileSync(path.join(repo,name), content+'\n');
  }
  run('add','.'); run('commit','-qm','names');
  const diff = await history.read('diff',{cwd:repo},source);
  assert.match(diff.text, /\+\+\+ b\/au<U\+200B>th.js/);
  const blame = await history.read('blame',{cwd:repo,path:'auth.js'},source);
  assert.match(blame.text,/filename auth.js/); assert.doesNotMatch(blame.text,/VISIBLE/);
  const shown = /\+\+\+ b\/(au<U\+200B>th.js)/.exec(diff.text)[1];
  assert.equal((await history.read('blame',{cwd:repo,path:shown},source)).ok,false);
  const soft = await history.read('blame',{cwd:repo,path:'au\u00adth.js'},source);
  assert.equal(soft.ok,true); assert.match(soft.text,/filename au<U\+00AD>th.js/);
  assert.doesNotMatch(soft.text,/NORMAL|MARKER/);
});


test('GitHub のファイル名・ブランチ名にも同じ可視表記を使う', async t => {
  const { history } = fakeGh(t, `console.log(JSON.stringify(process.argv.at(-1).includes('comments') ? [{path:'au\u200bth.js',body:'日本語',diff_hunk:'x\u00ady'}] : {head:{ref:'作業\u200d枝'},base:{ref:'基点\u{e0000}'}}))`);
  const review = await history.read('github',{repo:'o/r',action:'review_comments',number:1},source);
  assert.equal(JSON.parse(review.text)[0].path,'au<U+200B>th.js');
  const pull = await history.read('github',{repo:'o/r',action:'pull',number:1},source);
  assert.match(pull.text,/作業<U\+200D>枝/); assert.match(pull.text,/基点<U\+E0000>/);
});

test('不可視文字と C0 を含むダミー資格情報は全表記と分割出力で伏せる', async t => {
  const previous = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'dummy\u200bSec\x1bret';
  t.after(() => { if(previous === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN=previous; });
  const forms = ['dummy\u200bSec\x1bret','dummySecret','dummy<U+200B>Secret','gh\u00adp_ab\x1bcd\u{e0000}ef'];
  const content = forms.join(' / ');
  const { history } = fakeGh(t, `const b=Buffer.from(${JSON.stringify(content)}); let i=0; function next(){if(i<b.length){process.stdout.write(b.subarray(i,i+1));i++;setTimeout(next,1);}} next();`);
  const result = await history.read('github',{repo:'o/r',action:'diff',number:1},source);
  assert.equal(result.ok,true); assert.equal(result.text,'[redacted] / [redacted] / [redacted] / [redacted]');
  const json = fakeGh(t, `console.log(JSON.stringify({title:${JSON.stringify(content)}}))`);
  const response = await json.history.read('github',{repo:'o/r',action:'issue',number:1},source);
  assert.equal(JSON.parse(response.text).title,result.text);
});

test('補助平面文字の分割と可視表記の拡張を cursor で欠損・重複なく読む', async t => {
  const content = 'a'.repeat(11997)+'\u{e0000}'+'😀\u{e0100}日本語\u200d'.repeat(2000);
  const expected = 'a'.repeat(11997)+'<U+E0000>'+'😀<U+E0100>日本語<U+200D>'.repeat(2000);
  const { history } = fakeGh(t, `const b=Buffer.from(${JSON.stringify(content)});let i=0;function next(){if(i<b.length){const n=i===11997?1:101;process.stdout.write(b.subarray(i,i+n));i+=n;setImmediate(next);}}next();`);
  let result = await history.read('github',{repo:'o/r',action:'diff',number:1},source); let joined='';
  while (true) {
    assert.equal(result.ok,true); assert.ok(result.text.length<=12000);
    assert.ok(Buffer.byteLength(JSON.stringify(result))<256*1024);
    assert.doesNotMatch(result.text,/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]|<U\+[0-9A-F]*$/);
    joined+=result.text; if(!result.cursor) break;
    const next = await history.read('github',{cursor:result.cursor},source);
    assert.deepEqual(await history.read('github',{cursor:result.cursor},source),next);
    result=next;
  }
  assert.equal(joined,expected);
  const json = fakeGh(t, `console.log(JSON.stringify({title:${JSON.stringify(content)}}))`);
  let part = await json.history.read('github',{repo:'o/r',action:'issue',number:1},source); let document='';
  while (true) {
    assert.equal(part.ok,true); assert.ok(part.text.length<=12000);
    assert.ok(Buffer.byteLength(JSON.stringify(part))<256*1024);
    document+=part.text; if(!part.cursor) break;
    part=await json.history.read('github',{cursor:part.cursor},source);
  }
  assert.equal(JSON.parse(document).title,expected);
});

test('issue #783: 表記を含む path の拒否は理由と次の行動を案内する', async t => {
  const { history } = fakeGh(t, 'process.exit(99)');
  for (const operation of ['history', 'diff', 'blame']) {
    const result = await history.read(operation, { cwd: '/tmp', path: 'au<U+200B>th.js' }, source);
    assert.equal(result.reason, 'message-invalid');
    assert.match(result.message, /path に <U\+XXXX> の表記が含まれています/);
    assert.match(result.message, /git_diff や git_history は path を外して/);
    assert.match(result.message, /blame.*open_work_pane/);
  }
});

test('issue #783: 常駐向け指示は不可視文字の表記と絵文字の扱いを説明する', () => {
  const { buildResidentInstructions } = require('../utils/residentAgentInstructions');
  const text = buildResidentInstructions({ id: 'one', name: '役', role: '', persona: '', knowledge: [] }, [], {}, { paneAccess: true });
  assert.match(text, /<U\+XXXX> は見えない文字の位置を示す表示/);
  assert.match(text, /<U\+FE0F>.*<U\+200D>.*異常ではない/);
  assert.match(text, /名前の区別が必要な場合を除いて省いて構いません。path には指定できません/);
});
