const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app');
const { seedHandoffResident, readJsonLines } = require('./helpers/resident-handoff-fake-cli');

const definition = { id: 'resident-one', engine: 'claude', model: '', name: 'Resident', role: '役割', persona: '丁寧', knowledge: [] };
const ipc = (win, action, ...values) => win.evaluate(([action, values]) => window.VKIpc.invoke(`resident-agents:${action}`, ...values), [action, values]);
const states = win => ipc(win, 'states');
const launches = home => readJsonLines(path.join(home, 'launches.jsonl'));
const submitted = home => readJsonLines(path.join(home, 'submitted.jsonl'));

async function start(env = {}) {
  const running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-handoff-', launchAi: true,
    env: { SHELL: '/bin/zsh', ...env }, config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome }), seedHome: home => seedHandoffResident(home, definition) });
  await expect.poll(() => launches(running.tmpHome).length, { timeout: 30000 }).toBe(1);
  await expect.poll(async () => (await states(running.win))[0]?.conversationId, { timeout: 15000 }).toBe(launches(running.tmpHome)[0].id);
  return running;
}
// 会話が長くなった状態にする（偽の CLI が使用量の大きい応答を会話の記録へ書く）。
const makeLong = async ({ win }) => win.evaluate(id => window.VKIpc.send('terminal:input', id, 'bigturn\r'), (await states(win))[0].termId);

test.describe.configure({ timeout: 120000 });

// @title 常駐エージェントの会話の引き継ぎ（成功）
// @check 会話が基準を超えると要点を作り、同じペインで新しい会話へ切り替わり、最初の発言は固定文と要点のファイルの場所だけになる。
test('会話が長くなると要点を渡して新しい会話へ切り替わる', async () => {
  let running;
  try {
    running = await start();
    const { win, tmpHome } = running;
    const originalId = (await states(win))[0].conversationId;
    const termId = (await states(win))[0].termId;
    await makeLong(running);
    // 要点の依頼が、固定文で元の会話へ届く。
    await expect.poll(() => submitted(tmpHome).filter(item => item.text.includes('VK_HANDOFF_BEGIN')).length, { timeout: 60000 }).toBe(1);
    // 新しい会話が同じペインで始まり、最初の発言は要点のファイルの場所を指す。
    await expect.poll(() => launches(tmpHome).length, { timeout: 60000 }).toBe(2);
    const next = launches(tmpHome)[1];
    expect(next.id).not.toBe(originalId);
    expect(next.first).toMatch(/\.handoff /);
    expect(next.first).not.toContain('テスト用の要点');
    const summaryFile = /(\/\S+\.handoff)/.exec(next.first)[1];
    expect(fs.readFileSync(summaryFile, 'utf8')).toContain('テスト用の要点');
    expect(fs.statSync(summaryFile).mode & 0o777).toBe(0o600);
    await expect.poll(async () => { const [state] = await states(win); return [state.conversationId, state.handoff, state.handoffNotice]; }, { timeout: 30000 }).toEqual([next.id, null, 'done']);
    expect((await states(win))[0].termId).toBe(termId);
    // 閉じる操作で案内が消える。
    await ipc(win, 'handoff-dismiss', 'resident-one');
    await expect.poll(async () => (await states(win))[0].handoffNotice).toBeNull();
  } finally { if (running) await closeApp(running); }
});

// @title 常駐エージェントの会話の引き継ぎ（要点が作られない）
// @check 要点が作られなければ元の会話を続け、起動の失敗の回数には数えない。
test('要点が返ってこないときは元の会話を続ける', async () => {
  let running;
  try {
    running = await start({ HANDOFF_MODE: 'silent' });
    const { win, tmpHome } = running;
    const originalId = (await states(win))[0].conversationId;
    await makeLong(running);
    await expect.poll(() => submitted(tmpHome).filter(item => item.text.includes('VK_HANDOFF_BEGIN')).length, { timeout: 60000 }).toBe(1);
    // 180 秒の待ちは待たず、この確認では依頼が届き、元の会話が残っていることまでを見る。
    expect(launches(tmpHome)).toHaveLength(1);
    const [state] = await states(win);
    expect(state.conversationId).toBe(originalId);
    expect(state.failures).toBe(0);
    expect(state.status).toBe('running');
  } finally { if (running) await closeApp(running); }
});

// @title 常駐エージェントの会話の引き継ぎ（利用者の入力で取りやめ）
// @check 要点をまとめている間に利用者が文字を入力すると、引き継ぎを取りやめて元の会話を続け、取りやめの案内を出す。
test('要点をまとめている間に入力すると取りやめて元の会話を続ける', async () => {
  let running;
  try {
    running = await start({ HANDOFF_MODE: 'silent' });
    const { win, tmpHome } = running;
    const originalId = (await states(win))[0].conversationId;
    const termId = (await states(win))[0].termId;
    await makeLong(running);
    await expect.poll(async () => (await states(win))[0].handoff?.phase, { timeout: 60000 }).toBe('summarizing');
    // ペインを表示すると、見出しに青い「引き継ぎ中」、上部に案内の帯が出る（しまってある間は、始めるのを待たずに始めるため、始まってから表示する）。
    await win.locator('.resident-card-main').click();
    await expect(win.locator('.pane-status[data-status="handoff"]')).toHaveText('引き継ぎ中');
    await expect(win.locator('.resident-handoff-band:not([hidden]) .resident-handoff-title')).toContainText('1/2 要点をまとめています');
    await win.evaluate(id => window.VKIpc.send('terminal:input', id, 'a'), termId);
    await expect.poll(async () => { const [state] = await states(win); return [state.handoff, state.handoffNotice]; }, { timeout: 30000 }).toEqual([null, 'cancelled']);
    expect(launches(tmpHome)).toHaveLength(1);
    expect((await states(win))[0].conversationId).toBe(originalId);
    await expect(win.locator('.resident-handoff-band:not([hidden]) .resident-handoff-title')).toHaveText('引き継ぎを取りやめました。今の会話を続けられます。');
    // 取りやめの案内は、次に文を送ると消える。
    await win.evaluate(id => window.VKIpc.send('terminal:input', id, '\r'), termId);
    await expect.poll(async () => (await states(win))[0].handoffNotice, { timeout: 10000 }).toBeNull();
    await expect(win.locator('.resident-handoff-band:not([hidden])')).toHaveCount(0);
  } finally { if (running) await closeApp(running); }
});
