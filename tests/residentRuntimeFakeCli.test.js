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
const { seedRoom } = require('./e2e/helpers/resident-room-cli');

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
  const placed = place({ tmpHome: home, configDir });
  if (placed.slow) fs.writeFileSync(path.join(home, 'slow'), '');
  const children = [];
  t.after(() => { for (const child of children) child.kill('SIGKILL'); fs.rmSync(home, { recursive: true, force: true }); });
  // 起動し直しは、同じ HOME で偽 CLI をもう一度起動する。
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
    return { home, child, output: () => output, run };
  };
  return run();
}

// 1 回分の書き込みが 1 回の data イベントになるように、読み取ったことを確かめてから次を書く。
// 読み取りの確認には、stdin へ別に付けた読み手（probe）を使う。偽 CLI の処理が終わってから記録するため、setImmediate で後へ回す。
// 画面の描き直し（端末の大きさの変更）は、SIGUSR2 を受けて resize を起こす。
const PROBE = `const fs = require('node:fs');
process.stdin.prependListener('data', data => { setImmediate(() => fs.appendFileSync(process.env.PROBE_LOG, data)); });
process.on('SIGUSR2', () => { process.stdout.emit('resize'); });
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
  {
    name: '相談ルームの偽 CLI（resident-room）',
    file: 'room-received.jsonl',
    place: ({ tmpHome, configDir }) => {
      seedRoom({ tmpHome, configDir }, []);
      const instructions = path.join(tmpHome, 'instructions.md');
      fs.writeFileSync(instructions, '名前: Room\n');
      return { command: path.join(tmpHome, 'bin', 'claude'), args: ['--append-system-prompt-file', instructions], ready: withProbe(tmpHome) };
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

// ここから、読み取りの状態 × 起きることの表。
// 画面の入力欄は、最後に描いた画面の「❯」の後ろを読む（空の欄は、何も無いか薄字の案内文なので '' になる）。
const field = cli => /❯[ \u00a0]([^\x1b\r]*)/.exec(cli.output().split('\x1b[2J').pop())?.[1];
const frames = cli => cli.output().split('\x1b[2J').length - 1;
const [RUNTIME, PANE, HANDOFF, ROOM] = FAKES;

// 読み取りの状態を作る入力と、その状態から本文 'abcd' の貼り付けを終える続き。
const STATES = [
  { state: '通常', before: [], rest: [`${START}abcd${END}`] },
  { state: '開始の印の途中', before: ['\x1b[20'], rest: [`0~abcd${END}`] },
  { state: '貼り付けの途中', before: [`${START}ab`], rest: [`cd${END}`] },
  { state: '終了の印の途中', before: [`${START}abcd\x1b[20`], rest: ['1~'] },
];

// 手順は、文字列かバイト列なら 1 回分の入力。そうでなければ、起きることか期待する画面。偽 CLI が記録した本文を返す。
async function play(t, fake, steps, { slow = false } = {}) {
  let cli = await start(t, slow ? home => ({ ...fake.place(home), slow }) : fake.place);
  for (const step of steps) {
    if (typeof step === 'string' || Buffer.isBuffer(step)) await feed(cli, [step]);
    else if (step.put) fs.writeFileSync(path.join(cli.home, step.put), '');
    else if (step.remove) fs.rmSync(path.join(cli.home, step.remove));
    else if (step.redraw) {
      const before = frames(cli);
      cli.child.kill('SIGUSR2');
      await until(() => frames(cli) > before, '描き直さない');
    } else if (step.restart) {
      const exited = new Promise(resolve => cli.child.once('exit', resolve));
      cli.child.kill('SIGKILL');
      await exited;
      cli = await cli.run();
    } else if (step.hidden) assert.equal(frames(cli), 0, '画面を出さないはず');
    else await until(() => field(cli) === step.field, `入力欄が ${JSON.stringify(step.field)} にならない`);
  }
  return records(path.join(cli.home, fake.file));
}

for (const fake of FAKES) {
  for (const { state, before, rest } of STATES) {
    test(`${fake.name}: ${state} × 続きのチャンク`, async t => {
      assert.deepEqual(await play(t, fake, [...before, ...rest, { field: 'abcd' }, '\r', { field: '' }]), ['abcd']);
    });
    test(`${fake.name}: ${state} × 画面の描き直し（受け取り途中の本文は出さず、続きは読める）`, async t => {
      assert.deepEqual(await play(t, fake, [...before, { redraw: true }, { field: '' }, ...rest, { field: 'abcd' }, '\r', { field: '' }]), ['abcd']);
    });
    test(`${fake.name}: ${state} × プロセスの起動し直し（前の状態を持ち越さない）`, async t => {
      assert.deepEqual(await play(t, fake, [...before, { restart: true }, `${START}z${END}`, { field: 'z' }, '\r', { field: '' }]), ['z']);
    });
  }
}

// 模擬停止があるのは、引き継ぎの偽 CLI だけ。停止が始まった data イベントの分までを映し、停止中の入力は捨て、解除の後は通常の状態から読む。
const FREEZE = { put: 'freeze-handoff' };
const THAW = { remove: 'freeze-handoff' };
const FREEZE_ROWS = [
  { name: '開始の印と本文で停止し、終了の印が別のチャンクで届く', steps: [FREEZE, `${START}ab`, { field: 'ab' }, END, THAW, 'z', { field: 'abz' }], expected: [] },
  { name: '開始の印の途中で停止の合図が置かれる', steps: ['\x1b[20', FREEZE, '0~ab', { field: 'ab' }, END, THAW, 'z', { field: 'abz' }], expected: [] },
  { name: '終了の印の途中で停止する', steps: [FREEZE, `${START}ab\x1b[20`, { field: 'ab' }, '1~', THAW, 'z', { field: 'abz' }], expected: [] },
  { name: '貼り付けが 1 回で届いて停止する', steps: [FREEZE, `${START}ab${END}`, { field: 'ab' }, THAW, '\r', { field: '' }], expected: ['ab'] },
  { name: '貼り付けの途中で停止の合図が置かれても、その貼り付けは止まらない', steps: [`${START}ab`, FREEZE, `cd${END}`, { field: 'abcd' }, '\r', { field: '' }], expected: ['abcd'] },
  { name: '停止中に届いた Enter・Ctrl+U・別の貼り付けは捨てる', steps: [FREEZE, `${START}ab`, '\r', '\x15', `${START}cd${END}`, THAW, 'z', { field: 'abz' }], expected: [] },
  { name: '停止中に届いた印の一部は、解除の後に持ち越さない', steps: [FREEZE, `${START}ab${END}`, '\x1b[20', THAW, 'z', { field: 'abz' }], expected: [] },
  { name: '文字の途中で停止しても、解除の後の文字は壊れない', steps: [FREEZE, Buffer.concat([Buffer.from(`${START}ab`), Buffer.from('あ').subarray(0, 1)]), THAW, 'z', { field: 'abz' }], expected: [] },
  { name: '解除の後の Ctrl+U と打鍵は欄に反映し、次の貼り付けは確定できる', steps: [FREEZE, `${START}ab`, END, THAW, '\x15abc', { field: 'abc' }, '\x15', { field: '' }, `${START}next${END}`, { field: 'next' }, '\r'], expected: ['next'] },
  { name: '解除の後の貼り付けは、分かれていても読める', steps: [FREEZE, `${START}ab`, THAW, '\x15', '\x1b[20', '0~cd', END, { field: 'cd' }, '\r'], expected: ['cd'] },
];
for (const row of FREEZE_ROWS) {
  test(`${HANDOFF.name}: 模擬停止: ${row.name}`, async t => {
    assert.deepEqual(await play(t, HANDOFF, row.steps), row.expected);
  });
}

// draft / clear の合図と、画面を出さない間（slow）があるのは、起動し直しの偽 CLI だけ。
const RUNTIME_ROWS = [
  { name: 'draft の書きかけは描き直しても残り、clear で消える', steps: ['draft', { field: 'draft' }, { redraw: true }, { field: 'draft' }, 'clear', { field: '' }], expected: [] },
  { name: 'clear は貼り付けた本文も消す', steps: [`${START}ab${END}`, { field: 'ab' }, 'clear', { field: '' }, `${START}cd${END}`, { field: 'cd' }, '\r'], expected: ['cd'] },
  { name: '開始の印の途中の後でも、合図は効く', steps: ['\x1b[20', 'draft', { field: 'draft' }], expected: [] },
  { name: '貼り付けた本文の中の語は、合図にしない', steps: [`${START}draft `, 'clear kill-shell', END, { field: 'draft clear kill-shell' }, '\r'], expected: ['draft clear kill-shell'] },
  { name: '画面を出さない間の貼り付けと合図は描かず、出した後の欄に映る', slow: true, steps: [`${START}ab`, 'x', END, 'clear', `${START}cd${END}`, { hidden: true }, { remove: 'slow' }, { field: 'cd' }, '\r'], expected: ['cd'] },
];
for (const row of RUNTIME_ROWS) {
  test(`${RUNTIME.name}: ${row.name}`, async t => {
    assert.deepEqual(await play(t, RUNTIME, row.steps, { slow: row.slow }), row.expected);
  });
}

// ほかの偽 CLI には draft / clear の合図が無く、打った文字はそのまま欄に入る。
for (const fake of [PANE, HANDOFF, ROOM]) {
  test(`${fake.name}: draft・clear はふつうの文字として欄に入る`, async t => {
    assert.deepEqual(await play(t, fake, ['draft', { field: 'draft' }, 'clear', { field: 'draftclear' }, '\r']), ['draftclear']);
  });
}
