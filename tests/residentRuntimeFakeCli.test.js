'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { seed } = require('./e2e/helpers/resident-runtime-cli');

// 起動し直しの E2E の偽 CLI（resident-runtime）を子プロセスで動かし、入力の読み取りを確かめる。
// 分け方は data イベント 1 回ごとに指定する。
const START = '\x1b[200~';
const END = '\x1b[201~';
const readText = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
const records = file => readText(file).split('\n').filter(Boolean).map(line => JSON.parse(line).text);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label) {
  for (let i = 0; i < 1000; i += 1) { if (check()) return; await sleep(5); }
  assert.fail(label);
}

// 1 回の分割で 2 つに分ける組と、1 文字ずつの組。期待する記録と一緒に返す。
function table(body) {
  const single = `${START}${body}${END}\r`;
  const rows = [];
  for (let at = 1; at < single.length; at += 1) rows.push({ name: `${at} 文字目で分割`, chunks: [single.slice(0, at), single.slice(at)], expected: [body] });
  rows.push({ name: '1 文字ずつ', chunks: [...single], expected: [body] });
  rows.push({ name: '分割なし', chunks: [single], expected: [body] });
  rows.push({ name: '開始の印・本文・終了の印・Enter が別々', chunks: [START, body, END, '\r'], expected: [body] });
  rows.push({ name: '複数の文（境目が印の途中）', chunks: [`${START}one${END}\r\x1b[20`, `0~two${END.slice(0, 3)}`, `${END.slice(3)}\r`], expected: ['one', 'two'] });
  rows.push({ name: '2 回の貼り付けを 1 回の Enter で確定', chunks: [`${START}a${END}${START}`, `b${END}\r`], expected: ['ab'] });
  return rows;
}

async function start(t, place) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-fake-cli-'));
  const configDir = path.join(home, 'config');
  fs.mkdirSync(configDir);
  const placed = place({ tmpHome: home, configDir });
  if (placed.slow) fs.writeFileSync(path.join(home, 'slow'), '');
  const children = [];
  t.after(() => { for (const child of children) child.kill('SIGKILL'); fs.rmSync(home, { recursive: true, force: true }); });
  const run = async () => {
    const child = spawn(process.execPath, [placed.command, ...placed.args], { cwd: home, env: { ...process.env, HOME: home, ...(placed.ready.env || {}) }, stdio: ['pipe', 'pipe', 'pipe'] });
    children.push(child);
    let output = '';
    let errors = '';
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { errors += data; });
    // 画面を出さない指定のときは、起動の記録で待つ。
    const started = placed.slow ? () => fs.existsSync(path.join(home, 'launches.jsonl')) : () => output.includes('\x1b[?2004h');
    await until(started, `偽 CLI が起動しない: ${errors}`);
    return { home, child, output: () => output };
  };
  return run();
}

// 1 回分の書き込みが 1 回の data イベントになるように、読み取ったことを確かめてから次を書く。
// 読み取りの確認には、stdin へ別に付けた読み手（probe）を使う。偽 CLI の処理が終わってから記録するため、setImmediate で後へ回す。
// 画面の描き直し（端末の大きさの変更）は、SIGUSR2 を受けて resize を起こす。
// 合図の \x1e は祖父プロセスを終了させるため、process.kill は呼ばれた内容を記録するだけに差し替える。
const PROBE = `const fs = require('node:fs');
process.stdin.prependListener('data', data => { setImmediate(() => fs.appendFileSync(process.env.PROBE_LOG, data)); });
process.on('SIGUSR2', () => { process.stdout.emit('resize'); });
process.kill = (pid, signal) => { fs.appendFileSync(process.env.PROBE_LOG + '.kill', signal + '\\n'); };
`;

async function feed(cli, chunks) {
  const log = path.join(cli.home, 'probe.log');
  for (const chunk of chunks) {
    const before = Buffer.byteLength(readText(log));
    cli.child.stdin.write(chunk);
    await until(() => Buffer.byteLength(readText(log)) >= before + Buffer.byteLength(chunk), '偽 CLI が入力を読まない');
  }
}

function withProbe(home, ready = {}) {
  const probe = path.join(home, 'probe.js');
  fs.writeFileSync(probe, PROBE);
  return { ...ready, env: { ...(ready.env || {}), NODE_OPTIONS: `--require ${probe}`, PROBE_LOG: path.join(home, 'probe.log') } };
}

const place = ({ tmpHome, configDir }) => {
  seed({ tmpHome, configDir }, 'claude');
  return { command: path.join(tmpHome, 'bin', 'claude'), args: ['--append-system-prompt-file', 'x', '--tools=Read,Glob,Grep,WebFetch,WebSearch,AskUserQuestion,ToolSearch'], ready: withProbe(tmpHome) };
};
const submitted = cli => records(path.join(cli.home, 'submitted.jsonl'));
const kills = cli => readText(path.join(cli.home, 'probe.log.kill')).split('\n').filter(Boolean);
// 画面の入力欄は、最後に描いた画面の「❯」の後ろを読む（空の欄は薄字の案内文なので '' になる）。
const field = cli => /❯ ([^\x1b\r]*)/.exec(cli.output().split('\x1b[2J').pop())?.[1];
const frames = cli => cli.output().split('\x1b[2J').length - 1;

test('貼り付けの印がどこで分かれても、本文は 1 回だけ記録する', async t => {
  const cli = await start(t, place);
  const failed = [];
  for (const row of table('draft-body')) {
    const before = submitted(cli).length;
    await feed(cli, row.chunks);
    const added = submitted(cli).slice(before);
    if (JSON.stringify(added) !== JSON.stringify(row.expected)) failed.push(`${row.name}: ${JSON.stringify(added)}`);
  }
  assert.deepEqual(failed, []);
});

// 手順は、文字列なら 1 回分の入力。そうでなければ、起きることか期待する画面。
const paste = text => `${START}${text}${END}`;
const KILL = '\x1e';
const ROWS = [
  { name: '打鍵は届いた順に欄へ入り、Enter で記録する', steps: ['ab', 'c', { field: 'abc' }, '\r', { field: '' }, '\r'], expected: ['abc'] },
  { name: 'Ctrl+U で欄を空にする（打鍵・貼り付けのどちらも）', steps: ['ab', paste('cd'), { field: 'abcd' }, '\x15', { field: '' }, '\r'], expected: [] },
  { name: 'Ctrl+U と Enter が同じ回に届くと、何も記録しない', steps: ['abc\x15\r', { field: '' }], expected: [] },
  { name: 'Ctrl+U の後の打鍵と Enter が同じ回に届くと、後の分だけ記録する', steps: ['ab\x15cd\r', { field: '' }], expected: ['cd'] },
  { name: 'Ctrl+U と貼り付けが同じ回に届くと、後から届いた本文は残る', steps: ['ab', `\x15${paste('cd')}`, { field: 'cd' }, '\r'], expected: ['cd'] },
  { name: '貼り付けと Ctrl+U が同じ回に届くと、欄は空になる', steps: [`${paste('cd')}\x15`, { field: '' }, '\r'], expected: [] },
  { name: 'Ctrl+U・貼り付け・Enter が分かれて届いても同じ', steps: ['ab', '\x15', { field: '' }, paste('cd'), '\r', { field: '' }], expected: ['cd'] },
  { name: 'draft は打った文字として欄へ入る（分かれても同じ）', steps: ['dr', 'aft', { field: 'draft' }], expected: [] },
  { name: '打鍵・貼り付け・打鍵が同じ回に届くと、届いた順に並ぶ', steps: [`dr${paste('X')}aft`, { field: 'drXaft' }, '\r'], expected: ['drXaft'] },
  { name: '合図の語は、打鍵でも貼り付けでもただの文字', steps: ['clear ', paste('kill-shell'), '\r'], expected: ['clear kill-shell'], kills: 0 },
  { name: '合図と Enter が同じ回に届く', steps: [`ab${KILL}\r`], expected: ['ab'], kills: 1 },
  { name: '合図と貼り付けが同じ回に届く', steps: [`${KILL}${paste('cd')}`, { field: 'cd' }], expected: [], kills: 1 },
  { name: '合図・貼り付け・Enter が分かれて届く', steps: [KILL, paste('cd'), '\r'], expected: ['cd'], kills: 1 },
  { name: '貼り付けた本文の中の制御文字は、合図にしない', steps: [paste(`a${KILL}b`), '\r'], expected: [`a${KILL}b`], kills: 0 },
  { name: '開始の印の途中で描き直しても、続きを読める', steps: ['\x1b[20', { redraw: true }, { field: '' }, `0~ab${END}`, { field: 'ab' }, '\r'], expected: ['ab'] },
  { name: '欄の内容は描き直しても残る', steps: ['ab', { field: 'ab' }, { redraw: true }, { field: 'ab' }], expected: [] },
  { name: '画面を出さない間の入力は描かず、出した後の欄に映る', slow: true, steps: ['ab', '\x15', paste('cd'), { hidden: true }, { remove: 'slow' }, { field: 'cd' }, '\r'], expected: ['cd'] },
];
for (const row of ROWS) {
  test(row.name, async t => {
    const cli = await start(t, row.slow ? home => ({ ...place(home), slow: true }) : place);
    for (const step of row.steps) {
      if (typeof step === 'string') await feed(cli, [step]);
      else if (step.remove) fs.rmSync(path.join(cli.home, step.remove));
      else if (step.redraw) {
        const before = frames(cli);
        cli.child.kill('SIGUSR2');
        await until(() => frames(cli) > before, '描き直さない');
      } else if (step.hidden) assert.equal(frames(cli), 0, '画面を出さないはず');
      else await until(() => field(cli) === step.field, `入力欄が ${JSON.stringify(step.field)} にならない`);
    }
    assert.deepEqual(submitted(cli), row.expected);
    assert.deepEqual(kills(cli), Array(row.kills || 0).fill('SIGKILL'));
  });
}
