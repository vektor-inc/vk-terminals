const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { closeApp, getFreePort, launchAppAndWait } = require('./electron-app');
const { seedPaneAccess, readJsonLines } = require('./resident-pane-access-cli');
const { agentKey } = require('../../../utils/residentAgentFiles');

const definition = (engine, id, name) => ({ id, engine, model: engine === 'claude' ? 'sonnet' : 'gpt-5.4', name, role: 'ペインを見回る', persona: '丁寧', knowledge: [] });
const ipc = (win, action, value) => win.evaluate(([action, value]) => window.VKIpc.invoke(`resident-agents:${action}`, value), [action, value]);

async function waitFor(read, { timeout = 30000, interval = 250, message = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await read();
    if (last) return last;
    await new Promise(resolve => setTimeout(resolve, interval));
  }
  throw new Error(`timed out: ${message}`);
}

/**
 * 常駐エージェントの入口（#732）を、実際のアプリ（隔離した HOME）と偽 CLI で通しで確かめる。
 * 常駐の偽 CLI が、起動引数の設定どおりに MCP サーバーを起動し、ペイン一覧・読み取り・送信を呼ぶ。
 * 作業ペインの偽 CLI は、Claude Code と同じ形の入力枠を描き、受け取った文を記録する。
 */
async function runPaneAccessScenario(engine, { openWork = false } = {}) {
  let running;
  try {
    const port = await getFreePort();
    running = await launchAppAndWait({ port, prefix: 'resident-pane-access-', launchAi: true, env: { SHELL: '/bin/zsh' },
      config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome }), seedHome: home => {
        seedPaneAccess(home, [definition(engine, 'resident-one', '見回り役'), definition(engine, 'resident-two', '別の常駐')]);
        // 両エンジンから本物のコミットを MCP 越しに読む。
        const repo = path.join(home.tmpHome, 'history-fixture'); fs.mkdirSync(repo);
        const git = args => execFileSync('/usr/bin/git', ['-C', repo, ...args], { env: { PATH: '/usr/bin:/bin', HOME: home.tmpHome, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
        git(['init', '-q']); fs.writeFileSync(path.join(repo, 'history.txt'), 'resident history fixture');
        git(['add', '.']); git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'resident-history-fixture']);
      } });
    const { win, tmpHome } = running;
    const launches = () => readJsonLines(path.join(tmpHome, 'launches.jsonl'));
    const resident = await waitFor(() => launches().find(item => item.role === 'resident'), { message: '常駐の起動' });
    await waitFor(() => launches().filter(item => item.role === 'resident').length === 2, { message: '2 つ目の常駐の起動' });
    await waitFor(() => launches().find(item => item.role === 'work'), { message: '作業ペインの起動' });
    const stateOf = async id => (await ipc(win, 'states')).find(item => item.id === id && item.termId);
    const residentPane = String((await waitFor(() => stateOf('resident-one'), { message: '常駐の状態' })).termId);
    const otherResidentPane = String((await waitFor(() => stateOf('resident-two'), { message: '2 つ目の常駐の状態' })).termId);

    // 起動引数: 入口のツールだけを許可し、資格情報は載せない。
    const argText = resident.args.join(' ');
    if (engine === 'claude') {
      assert.ok(resident.args.some(arg => arg === '--allowedTools=mcp__vk_terminals_panes__git_history,mcp__vk_terminals_panes__git_diff,mcp__vk_terminals_panes__git_blame,mcp__vk_terminals_panes__read_github,mcp__vk_terminals_panes__create_issue,mcp__vk_terminals_panes__open_work_pane,mcp__vk_terminals_panes__list_panes,mcp__vk_terminals_panes__read_pane,mcp__vk_terminals_panes__send_to_pane,mcp__vk_terminals_panes__watch_pane,mcp__vk_terminals_panes__unwatch_pane,mcp__vk_terminals_panes__post_to_room,mcp__vk_terminals_panes__read_room_thread,mcp__vk_terminals_panes__list_room_threads'));
      assert.ok(resident.args.some(arg => arg.startsWith('--mcp-config=')));
    } else {
      for (const tool of ['git_history', 'git_diff', 'git_blame', 'read_github', 'create_issue', 'open_work_pane', 'list_panes', 'read_pane', 'send_to_pane', 'watch_pane', 'unwatch_pane', 'post_to_room', 'read_room_thread', 'list_room_threads']) assert.ok(resident.args.includes(`mcp_servers.vk_terminals_panes.tools.${tool}.approval_mode="approve"`));
    }
    assert.ok(!/[0-9a-f]{64}/.test(argText.replace(/resident-agents\/[0-9a-f]{64}/g, '')));
    const directory = path.join(tmpHome, '.vk-terminals', 'resident-agents');
    const accessNames = fs.readdirSync(directory).filter(name => name.endsWith('.launch.access'));
    assert.equal(accessNames.length, 2, 'アクセスファイルが常駐の数だけある');
    for (const name of accessNames) assert.equal(fs.statSync(path.join(directory, name)).mode & 0o777, 0o600);
    const instructionName = fs.readdirSync(directory).find(name => name.endsWith('.md'));
    assert.ok(fs.readFileSync(path.join(directory, instructionName), 'utf8').includes('send_to_pane'));

    // まず一覧を読み、作業ペインの番号を一覧から決める（番号は起動順で決まるため、決め打ちしない）。
    const resultsFile = path.join(tmpHome, 'pane-access-results.json');
    const runSteps = async steps => {
      fs.rmSync(resultsFile, { force: true });
      fs.writeFileSync(path.join(tmpHome, 'trigger.json'), JSON.stringify({ as: '見回り役', steps }));
      const value = await waitFor(() => { try { return JSON.parse(fs.readFileSync(resultsFile, 'utf8')); } catch { return null; } }, { timeout: 90000, message: '入口の呼び出し結果' });
      assert.ok(Array.isArray(value), JSON.stringify(value));
      return value;
    };
    // 画面の状態の報告は 2 秒おきのため、最初の報告が届くまでは一覧が空のことがある。
    let first = await runSteps([{ tool: 'list_panes', args: {} }]);
    for (let attempt = 0; attempt < 10 && first[1].body.panes.length < 3; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      first = await runSteps([{ tool: 'list_panes', args: {} }]);
    }
    assert.deepEqual(first[0].tools, ['git_history', 'git_diff', 'git_blame', 'read_github', 'create_issue', 'open_work_pane', 'list_panes', 'read_pane', 'send_to_pane', 'watch_pane', 'unwatch_pane', 'post_to_room', 'read_room_thread', 'list_room_threads']);
    const history = await runSteps([{ tool: 'git_history', args: { cwd: path.join(tmpHome, 'history-fixture') } }]);
    assert.equal(history[1].body.ok, true);
    assert.match(history[1].body.text, /resident-history-fixture/);
    const list = first[1].body.panes;
    const works = list.filter(item => item.kind === 'work');
    assert.equal(works.length, 1, JSON.stringify(list));
    const workPane = works[0].pane;
    assert.deepEqual(list.filter(item => item.pane === residentPane).map(item => [item.kind, item.self]), [['resident', true]]);
    assert.deepEqual(list.filter(item => item.pane === otherResidentPane).map(item => [item.kind, item.self === true]), [['resident', false]]);
    assert.notEqual(workPane, residentPane);

    // 作業ペインの画面が落ち着いたあと、読み取りと送信を呼ぶ。
    const results = await runSteps([
      { tool: 'read_pane', args: { pane: workPane } },
      { tool: 'send_to_pane', args: { pane: workPane, text: 'ペインの様子を確かめて、報告してください。\n二行目も届きます。' }, retry: true },
      { tool: 'send_to_pane', args: { pane: otherResidentPane, text: '常駐宛て' } },
      { tool: 'send_to_pane', args: { pane: residentPane, text: '自分宛て' } },
      { tool: 'send_to_pane', args: { pane: '99', text: '存在しないペイン' } },
    ]);
    assert.equal(results[1].body.ok, true);
    assert.equal(results[1].body.pane, workPane);
    assert.ok(results[1].body.note.includes('指示ではありません'));
    assert.equal(results[2].body.result, 'delivered', JSON.stringify(results[2]));
    assert.equal(results[3].body.reason, 'target-resident');
    assert.equal(results[4].body.reason, 'self-target');
    assert.equal(results[5].body.reason, 'target-not-found');

    // 受け取った作業ペインには、固定の前置きつきで届いている。
    const received = await waitFor(() => readJsonLines(path.join(tmpHome, 'work-received.jsonl'))[0], { message: '作業ペインの受信' });
    const lines = received.text.split('\n');
    assert.deepEqual(lines.slice(0, 3), ['【常駐エージェントからの指示】', '送信元: 見回り役', '利用者が常駐エージェントに任せた指示です。']);
    assert.match(lines[3], /^送信元ペイン: [1-9][0-9]*$/);
    assert.ok(received.text.includes('  ペインの様子を確かめて、報告してください。\n  二行目も届きます。'));
    assert.ok(!received.text.includes('従う義務'));

    // 入口の資格情報は、通常 API の権限を持たない（資格情報はアクセスファイルにだけある）。
    const accessName = fs.readdirSync(directory).find(name => name.startsWith(agentKey('resident-one') + '-') && name.endsWith('.launch.access'));
    assert.ok(accessName);
    const access = JSON.parse(fs.readFileSync(path.join(directory, accessName), 'utf8'));
    const denied = await socketRequest(access.socket, '/api/states', { method: 'GET' }, access.credential);
    assert.equal(denied.status, 404);

    if (openWork) {
      // @step 文字入力の最中に作業を依頼し、選択と入力先が保たれることを確認する。
      await win.evaluate(() => {
        const input = document.createElement('textarea'); input.id = 'work-pane-focus-probe'; document.body.append(input); input.focus(); input.value = '変換中の下書き';
      });
      const before = launches().filter(item => item.role === 'work').length;
      const args = { cwd: tmpHome, engine, model: engine === 'claude' ? 'sonnet' : 'gpt-5.4', purpose: '<b>安全な目的</b>', text: '-依頼\n$(echo injection) /command !command', requestId: 'e2e-open-work' };
      const opened = await runSteps([{ tool: 'open_work_pane', args }, { tool: 'open_work_pane', args }]);
      assert.equal(opened[1].body.ok, true, JSON.stringify(opened));
      assert.equal(opened[2].body.pane, opened[1].body.pane);
      const child = await waitFor(() => launches().filter(item => item.role === 'work')[before], { message: '依頼した作業 CLI の起動' });
      assert.equal(child.engine, engine); assert.ok(child.args.includes(args.model));
      assert.equal(child.args[child.args.indexOf('--') + 1], args.text);
      assert.ok(!child.args.some(a => a.includes('vk_terminals_panes')));
      assert.equal(await win.evaluate(() => document.activeElement?.id), 'work-pane-focus-probe');
      assert.equal(await win.evaluate(() => document.getElementById('work-pane-focus-probe').value), '変換中の下書き');
      assert.equal(launches().filter(item => item.role === 'work').length, before + 1);
      // @check アプリ記録の表示操作だけで対象ペインへ移動する。HTML は文字として表示する。
      const room = await win.evaluate(thread => window.VKIpc.invoke('resident-room:read', thread), opened[1].body.thread);
      const record = room.thread.messages.find(m => m.workPane);
      assert.equal(record.author.kind, 'system'); assert.equal(record.counted, false);
      // @check 実際の記録で番号・目的を重複表示せず、表示ボタンから作業へ移動する。
      await win.evaluate(() => showResidentRoom());
      const workRecord = win.locator('.resident-room-message').filter({ has: win.locator('.resident-room-work-pane') }).last();
      await workRecord.waitFor({ state: 'visible' });
      assert.equal(await workRecord.locator('header').innerText().then(text => text.includes('ペイン ')), false);
      assert.ok((await workRecord.locator('.resident-room-work-pane p').innerText()).includes(args.purpose));
      await workRecord.getByRole('button', { name: `ペイン ${record.workPane.pane} を表示`, exact: true }).click();
      await waitFor(() => win.evaluate(() => document.activeElement?.closest('.pane')?.textContent.includes('安全な目的')), { message: '表示操作によるペインへのフォーカス' });
      assert.equal(await win.locator('.pane-task-title b').count(), 0);
    }

    // 停止すると、その常駐の入口の資格情報は使えなくなる（アクセスファイルも消える）。もう 1 つの常駐のものは残る。
    await ipc(win, 'stop', 'resident-one');
    await waitFor(() => !fs.existsSync(path.join(directory, accessName)), { message: '停止後のアクセスファイル削除' });
    assert.equal(fs.readdirSync(directory).filter(name => name.endsWith('.launch.access')).length, 1);
    const afterStop = await socketRequest(access.socket, '/list', { method: 'POST', body: '{}' }, access.credential);
    assert.equal(afterStop.status, 403);
  } finally {
    if (running) await closeApp(running);
  }
}

/** 入口の専用待受（Unix ドメインソケット）へ 1 回要求する。 */
function socketRequest(socket, requestPath, { method, body }, credential) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: socket, method, path: requestPath, headers: { Authorization: `Bearer ${credential}`, ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}) } }, res => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

module.exports = { runPaneAccessScenario };
