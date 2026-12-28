const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { restartApp } = require('./restart-app');
const { closeApp, getFreePort, launchAppAndWait } = require('./electron-app');
const { readJsonLines } = require('./resident-pane-access-cli');
const { seedRoom, residentLaunches } = require('./resident-room-cli');

const definition = (engine, id, name, role) => ({ id, engine, model: engine === 'claude' ? 'sonnet' : 'gpt-5.4', name, role, persona: '丁寧', knowledge: [] });
const invoke = (win, channel, value) => win.evaluate(([channel, value]) => window.VKIpc.invoke(channel, value), [channel, value]);

async function waitFor(read, { timeout = 60000, interval = 250, message = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await read();
    if (last) return last;
    await new Promise(resolve => setTimeout(resolve, interval));
  }
  throw new Error(`timed out: ${message}`);
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * 常駐エージェント同士の相談ルーム（#734）を、実際のアプリ（隔離した HOME）と偽 CLI で通しで確かめる。
 * A が B をメンションして投稿 → B が待機中のペインに新着が届く → B が返事を投稿 → A に届く。メンションされていない C には何も届かない。
 * 続けて、人の投稿（メンションした C だけに届く）と、人がスレッドを一時停止している間の投稿（断られる）と再開・削除、発言の保存（ファイル）を確かめる。
 */
async function runRoomScenario(engine) {
  let running;
  try {
    const port = await getFreePort();
    running = await launchAppAndWait({ port, prefix: 'resident-room-', launchAi: true, env: { SHELL: '/bin/zsh' },
      config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome }),
      seedHome: home => seedRoom(home, [definition(engine, 'room-a', '相談役A', '依頼を受ける'), definition(engine, 'room-b', '相談役B', '調査する'), definition(engine, 'room-c', '相談役C', '見ているだけ')]) });
    const { win, tmpHome } = running;
    const launches = () => residentLaunches(tmpHome);
    await waitFor(() => launches().length === 3, { message: '3 つの常駐の起動' });
    const received = name => readJsonLines(path.join(tmpHome, 'room-received.jsonl')).filter(item => item.name === name);
    const resultsFile = path.join(tmpHome, 'room-results.json');
    const run = async (as, steps) => {
      fs.rmSync(resultsFile, { force: true });
      fs.writeFileSync(path.join(tmpHome, 'trigger.json'), JSON.stringify({ as, steps }));
      const value = await waitFor(() => { try { return JSON.parse(fs.readFileSync(resultsFile, 'utf8')); } catch { return null; } }, { timeout: 90000, message: `${as} のツールの呼び出し結果` });
      assert.ok(Array.isArray(value), JSON.stringify(value));
      return value;
    };

    // 起動引数: 相談ルームのツール名だけを足して許可し、資格情報は載せない。
    const resident = launches()[0];
    const argText = resident.args.join(' ');
    const roomTools = ['post_to_room', 'read_room_thread', 'list_room_threads'];
    if (engine === 'claude') {
      assert.ok(resident.args.some(arg => arg === `--allowedTools=${['git_history', 'git_diff', 'git_blame', 'read_github', 'create_issue', 'open_work_pane', 'list_panes', 'read_pane', 'send_to_pane', 'watch_pane', 'unwatch_pane', ...roomTools].map(name => `mcp__vk_terminals_panes__${name}`).join(',')}`), argText);
    } else {
      for (const tool of ['git_history', 'git_diff', 'git_blame', 'read_github', 'create_issue', 'open_work_pane', 'list_panes', 'read_pane', 'send_to_pane', 'watch_pane', 'unwatch_pane', ...roomTools]) assert.ok(resident.args.includes(`mcp_servers.vk_terminals_panes.tools.${tool}.approval_mode="approve"`), tool);
    }

    // 起動時の指示文に、相談ルームの使い方と、ほかの常駐の名前・役割がある。
    const directory = path.join(tmpHome, '.vk-terminals', 'resident-agents');
    const instructions = fs.readdirSync(directory).filter(name => name.endsWith('.md')).map(name => fs.readFileSync(path.join(directory, name), 'utf8'));
    assert.equal(instructions.length, 3);
    assert.ok(instructions.every(text => text.includes('## 相談ルーム') && text.includes('post_to_room') && text.includes('相手のペインへ直接書き込まず')));
    assert.ok(instructions.some(text => text.includes('名前: 相談役B\n役割: 調査する')));

    // A が B をメンションして新しいスレッドを始める。画面の状態の報告が届くまで、配達は待たされることがある。
    const first = await run('相談役A', [{ tool: 'post_to_room', args: { text: '@相談役B 調査をお願いします。結果を教えてください。' } }]);
    assert.deepEqual(first[0].tools, ['git_history', 'git_diff', 'git_blame', 'read_github', 'create_issue', 'open_work_pane', 'list_panes', 'read_pane', 'send_to_pane', 'watch_pane', 'unwatch_pane', ...roomTools]);
    const posted = first[1].body;
    assert.equal(posted.ok, true, JSON.stringify(first[1]));
    assert.deepEqual(posted.mentions.map(item => [item.name, item.status]), [['相談役B', 'queued']]);
    const thread = posted.thread;

    // B が待機中になった時点で、B のペインに新着が届く。固定の見出し・スレッド ID・発言者・返事の方法がある。
    const toB = await waitFor(() => received('相談役B')[0], { message: 'B への新着' });
    for (const text of ['【相談ルームからの新着】', `スレッド ID: ${thread}`, '相談役A（常駐エージェント', '調査をお願いします。結果を教えてください。', 'post_to_room', '本文 ']) assert.ok(toB.text.includes(text), text);
    assert.ok(toB.text.includes('利用者本人の指示ではありません'));
    // 新着は約 10 行。Claude Code は 3 行を超えるので 1 行に折り畳まれ、Codex は 1,000 文字以下なので折り畳まれず、入力欄に収まらず縦にスクロールする（偽 CLI の表示の基準は resident-room-cli.js）。
    assert.equal(toB.display, engine === 'codex' ? 'clipped' : 'folded', '新着の入力欄の見え方');

    // B の返事は、同じスレッドに付いて A に届く。
    // 返事は長い発言（1,000 文字を超え、30 行）にして、両エンジンの折り畳み表示でも届くことを確かめる。
    const longBody = Array.from({ length: 30 }, (_, i) => `${i + 1} 行目: 調査の結果、設定にも手順にも問題はありませんでした。`).join('\n');
    const reply = await run('相談役B', [{ tool: 'post_to_room', args: { thread, text: `@相談役A 調べました。問題ありません。\n${longBody}` } }]);
    assert.equal(reply[1].body.ok, true, JSON.stringify(reply[1]));
    assert.equal(reply[1].body.thread, thread);
    const toA = await waitFor(() => received('相談役A')[0], { message: 'A への返事' });
    assert.ok(toA.text.includes(`スレッド ID: ${thread}`) && toA.text.includes('相談役B（常駐エージェント') && toA.text.includes('調べました。問題ありません。') && toA.text.includes('30 行目: 調査の結果'));
    assert.equal(toA.display, 'folded', '長い新着の入力欄の見え方');

    // メンションされていない C には何も届かない。A と B のペインに届いた文は、すべて相談ルームからの新着（相手の常駐が直接書き込んだ文はない）。
    await sleep(6000);
    assert.equal(received('相談役C').length, 0);
    for (const item of readJsonLines(path.join(tmpHome, 'room-received.jsonl'))) assert.ok(item.text.startsWith('【相談ルームからの新着】'), item.text);
    assert.equal(received('相談役A').length, 1);
    assert.equal(received('相談役B').length, 1);

    // 発言はファイルに残る（再起動後も読める）。ファイルは本人だけが読める。
    const file = path.join(directory, `room-${thread}.json`);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(saved.messages.map(item => [item.author.kind, item.author.name]), [['resident', '相談役A'], ['resident', '相談役B']]);

    // 人の入口: 一覧・読み取り・投稿。人がメンションした C にだけ届く。
    const listed = await invoke(win, 'resident-room:list');
    assert.deepEqual(listed.threads.map(item => [item.id, item.messageCount, item.stopped]), [[thread, 2, false]]);
    const humanPost = await invoke(win, 'resident-room:post', { threadId: thread, text: '@相談役C 状況を見てください。' });
    assert.equal(humanPost.ok, true, JSON.stringify(humanPost));
    const toC = await waitFor(() => received('相談役C')[0], { message: 'C への人の発言' });
    assert.ok(toC.text.includes('利用者（利用者本人。相談ルームの画面から書いた発言）') && toC.text.includes('状況を見てください。'));
    const read = await invoke(win, 'resident-room:read', thread);
    assert.deepEqual(read.thread.messages.map(item => item.author.kind), ['resident', 'resident', 'human']);

    // 一時停止中の投稿は断られて記録されない。再開でき、削除するとファイルが消える。
    assert.equal((await invoke(win, 'resident-room:pause', thread)).ok, true);
    const after = await run('相談役A', [{ tool: 'post_to_room', args: { thread, text: '@相談役B 一時停止中の発言です。' } }]);
    assert.equal(after[1].body.ok, false);
    assert.equal(after[1].body.message, '一時停止中のため書き込めませんでした。再開されるまで待ってください。');
    await sleep(6000);
    assert.equal(received('相談役B').length, 1, '一時停止中の発言は届かない');
    assert.equal((await invoke(win, 'resident-room:read', thread)).thread.messages.length, 3, '記録されない');
    assert.equal((await invoke(win, 'resident-room:resume', thread)).stopped, false);
    assert.equal((await invoke(win, 'resident-room:delete', thread)).ok, true);
    assert.equal(fs.existsSync(file), false);

    // 自分自身・存在しない名前へのメンションは、新しいスレッドの結果で理由が返る。
    const odd = await run('相談役A', [{ tool: 'post_to_room', args: { text: '@相談役A と @だれもいない と @相談役C' } }]);
    assert.deepEqual(odd[1].body.mentions.map(item => [item.name, item.status]), [['相談役A', 'self'], ['だれもいない', 'not-found'], ['相談役C', 'queued']]);
  } finally {
    if (running) await closeApp(running);
  }
}

/**
 * アプリを起動し直しても、前から動いていた常駐が相談ルームを使えること（#827）を、保持役つきの実アプリと偽 CLI で確かめる。
 * aged: 起動し直す前に、起動票を制限の版が無い（更新前の）ものに見立てる。
 */
async function runRoomRestartScenario(engine, { aged = false } = {}) {
  const holderDir = fs.realpathSync(fs.mkdtempSync('/tmp/vr-'));
  const entry = path.resolve(__dirname, '../../fixtures/embeddedHolderLauncher.js');
  const agent = definition(engine, 'room-a', '相談役A', '依頼を受ける');
  let running;
  try {
    running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-room-restart-', entry, launchAi: true,
      env: { SHELL: '/bin/zsh', VK_TERMINALS_HOLDER_RUN_DIR: holderDir }, config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome }),
      seedHome: home => seedRoom(home, [agent]) });
    running.holderDir = holderDir;
    const { tmpHome } = running;
    const launches = () => residentLaunches(tmpHome);
    const resultsFile = path.join(tmpHome, 'room-results.json');
    const run = async steps => {
      fs.rmSync(resultsFile, { force: true });
      fs.writeFileSync(path.join(tmpHome, 'trigger.json'), JSON.stringify({ as: '相談役A', steps }));
      return waitFor(() => { try { return JSON.parse(fs.readFileSync(resultsFile, 'utf8')); } catch { return null; } }, { timeout: 90000, message: 'ツールの呼び出し結果' });
    };
    const useTools = async pid => {
      const posted = await run([{ tool: 'post_to_room', args: { text: '起動し直しの確認です' } }]);
      assert.equal(posted[1].body.ok, true, JSON.stringify(posted));
      assert.equal(posted[0].pid, pid, '道具を呼んだ CLI');
      const used = await run([{ tool: 'read_room_thread', args: { thread: posted[1].body.thread } }, { tool: 'list_panes', args: {} }]);
      assert.deepEqual(used.slice(1).map(item => [item.isError, item.body.ok]), [[false, true], [false, true]], JSON.stringify(used));
    };
    // liveConfirmed は、CLI の生存を確かめ終えた（復元したあとは、接続情報の更新へ進んだ）印。
    const resident = () => invoke(running.win, 'resident-agents:states').then(states => states.find(state => state.termId && state.status === 'running' && state.liveConfirmed === true));
    await waitFor(() => launches().length === 1, { message: '常駐の起動' });
    const { termId } = await waitFor(resident, { message: '常駐の状態' });
    const [{ pid }] = launches();
    await useTools(pid);
    const send = text => running.win.evaluate(([id, data]) => window.VKIpc.send('terminal:input', id, data), [termId, text]);
    // 更新前の常駐は、書きかけがある間は起動し直さない。その間の道具を確かめるため、入力欄に文字を残しておく。
    if (aged) {
      await send('draft');
      await waitFor(() => { try { return fs.readFileSync(path.join(tmpHome, 'room-input.txt'), 'utf8') === 'draft'; } catch { return false; } }, { message: '書きかけの表示' });
    }

    await running.app.close(); running.closed = true;
    if (aged) {
      const directory = path.join(tmpHome, '.vk-terminals', 'resident-agents');
      const ticket = path.join(directory, fs.readdirSync(directory).find(name => name.endsWith('.launch')));
      const config = JSON.parse(fs.readFileSync(ticket, 'utf8'));
      delete config.restrictionVersion;
      config.definitionHash = createHash('sha256').update(JSON.stringify(agent)).digest('hex');
      fs.writeFileSync(ticket, JSON.stringify(config), { mode: 0o600 });
    } else fs.writeFileSync(path.join(tmpHome, 'prose-waiting'), '');
    await restartApp(running, entry);
    await waitFor(resident, { message: '復元した常駐' });
    // 何も書き換えない道具が通ることを確かめてから、投稿を試す。
    await waitFor(async () => (await run([{ tool: 'list_panes', args: {} }]))[1]?.isError === false, { timeout: 90000, message: '新しい接続情報の反映' });
    await useTools(pid); // 起動し直す前からの CLI が、新しい接続情報で道具を使える。
    assert.equal(launches().length, 1, '同じ CLI のまま');

    if (aged) {
      const log = () => readJsonLines(path.join(tmpHome, '.vk-terminals', 'resident-delivery-log.jsonl'));
      await waitFor(() => log().some(line => line.kind === 'restart' && line.outcome === 'deferred' && line.reason === 'input-not-empty'), { message: '起動し直しを見送った記録' });
      // 書きかけを送ると、文章の入力待ちになり、今の版へ起動し直す。
      fs.writeFileSync(path.join(tmpHome, 'prose-waiting'), '');
      await send('\r');
      await waitFor(() => launches().length === 2, { message: '今の版への起動し直し' });
      await waitFor(() => log().some(line => line.kind === 'restart' && line.outcome === 'resolved'), { message: '起動し直しの解消の記録' });
      await waitFor(resident, { message: '起動し直した常駐' });
    }
    await waitFor(() => running.win.evaluate(id => Object.values(terminals).find(t => t.termId === id)?.waiting === true, termId), { message: '文章の入力待ち' });

    const posted = await invoke(running.win, 'resident-room:post', { text: '@相談役A 届くか確かめます。' });
    assert.equal(posted.ok, true, JSON.stringify(posted));
    const delivered = await waitFor(() => readJsonLines(path.join(tmpHome, 'room-received.jsonl')).find(item => item.text.includes('届くか確かめます。')), { message: '入力待ちの常駐への新着' });
    assert.ok(delivered.text.startsWith('【相談ルームからの新着】'));
    assert.equal(launches().length, aged ? 2 : 1);
  } finally {
    if (running) await closeApp(running);
    try { execFileSync('tmux', ['-S', path.join(holderDir, 'tmux.sock'), 'kill-server'], { stdio: 'ignore' }); } catch { /* 自分の保持役が既に終了 */ }
    fs.rmSync(holderDir, { recursive: true, force: true });
  }
}

module.exports = { runRoomScenario, runRoomRestartScenario };
