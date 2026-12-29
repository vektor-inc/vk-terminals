'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { seed } = require('./e2e/helpers/resident-runtime-cli');
const { seedPaneAccess } = require('./e2e/helpers/resident-pane-access-cli');
const { seedHandoffResident } = require('./e2e/helpers/resident-handoff-fake-cli');

// E2E の偽 CLI を子プロセスで動かし、貼り付けの印が標準入力の複数の data イベントに分かれても、
// 確定した本文が 1 回だけ記録されることを確かめる。分け方は data イベント 1 回ごとに指定する。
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
  const { command, args, ready } = place({ tmpHome: home, configDir });
  const child = spawn(process.execPath, [command, ...args], { cwd: home, env: { ...process.env, HOME: home, ...(ready.env || {}) }, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  let errors = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { errors += data; });
  t.after(() => { child.kill('SIGKILL'); fs.rmSync(home, { recursive: true, force: true }); });
  await until(() => output.includes('\x1b[?2004h'), `偽 CLI が画面を出さない: ${errors}`);
  return { home, child, output: () => output };
}

// 1 回分の書き込みが 1 回の data イベントになるように、読み取ったことを確かめてから次を書く。
// 読み取りの確認には、stdin へ別に付けた読み手（probe）を使う。
const PROBE = `const fs = require('node:fs');
process.stdin.prependListener('data', data => { fs.appendFileSync(process.env.PROBE_LOG, data); });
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

const FAKES = [
  {
    name: '起動し直しの偽 CLI（resident-runtime）',
    file: 'submitted.jsonl',
    place: ({ tmpHome, configDir }) => {
      seed({ tmpHome, configDir }, 'claude');
      return { command: path.join(tmpHome, 'bin', 'claude'), args: ['--append-system-prompt-file', 'x', '--tools=Read,Glob,Grep,WebFetch,WebSearch,AskUserQuestion,ToolSearch'], ready: withProbe(tmpHome) };
    },
  },
  {
    name: '作業ペインの偽 CLI（resident-pane-access）',
    file: 'work-received.jsonl',
    place: ({ tmpHome, configDir }) => {
      seedPaneAccess({ tmpHome, configDir }, []);
      return { command: path.join(tmpHome, 'bin', 'claude'), args: [], ready: withProbe(tmpHome) };
    },
  },
  {
    name: '引き継ぎの偽 CLI（resident-handoff）',
    file: 'submitted.jsonl',
    place: ({ tmpHome, configDir }) => {
      seedHandoffResident({ tmpHome, configDir }, { id: 'one', engine: 'claude' });
      return { command: path.join(tmpHome, 'bin', 'claude'), args: ['--append-system-prompt-file', 'x'], ready: withProbe(tmpHome) };
    },
  },
];

for (const fake of FAKES) {
  test(`${fake.name}: 貼り付けの印がどこで分かれても、本文は 1 回だけ記録する`, async t => {
    const cli = await start(t, fake.place);
    const file = path.join(cli.home, fake.file);
    const failed = [];
    for (const row of table('draft-body')) {
      const before = records(file).length;
      await feed(cli, row.chunks);
      await feed(cli, ['\x01']); // どの偽 CLI も無視する 1 バイトを読めば、前の書き込みの処理は終わっている。
      const added = records(file).slice(before);
      if (JSON.stringify(added) !== JSON.stringify(row.expected)) failed.push(`${row.name}: ${JSON.stringify(added)}`);
    }
    assert.deepEqual(failed, []);
  });
}

test('起動し直しの偽 CLI: 貼り付けの印が無い文字と Enter は、記録しない', async t => {
  const cli = await start(t, FAKES[0].place);
  await feed(cli, ['abc', '\r', 'def\r', '\x1b', '\x1b[A', '\r']);
  await feed(cli, ['\x01']);
  assert.deepEqual(records(path.join(cli.home, 'submitted.jsonl')), []);
});
