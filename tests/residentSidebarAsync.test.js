const { test, describe } = require('node:test');
const { expect } = require('@playwright/test');
const { JSDOM } = require('jsdom');
const sidebar = require('../renderer/residentSidebar');

function fixture(t) {
  const { window } = new JSDOM();
  t.after(() => window.close());
  const { document } = window;
  function locator(selector, index = 0) {
    const all = () => document.querySelectorAll(selector);
    const node = () => all()[index];
    return {
      nth: i => locator(selector, i),
      count: () => all().length,
      click() { node().focus(); node().click(); },
      focus: () => node().focus(),
      focused: () => document.activeElement === node(),
      hidden: () => !node() || !!node().closest('[hidden]'),
      text: () => node()?.textContent,
      attr: name => node()?.getAttribute(name),
    };
  }
  return { document, MutationObserver: window.MutationObserver, locator };
}

async function mountFakeSidebar(win, { state, pane, agents = [{ id: 'f1', name: 'Fake', role: '' }], supported = true }) {
  const calls = { announced: [], confirmations: [], resolve: {}, reject: {}, status: state, agents };
  const root = win.document.createElement('div');
  root.id = 'fake-sidebar-root';
  const outside = win.document.createElement('input');
  outside.id = 'fake-outside';
  root.style.cssText = 'position:fixed;top:0;left:0;width:300px;z-index:99999;background:#fff';
  outside.style.cssText = 'position:fixed;bottom:0;left:0;z-index:99999';
  win.document.body.append(root, outside);
  const mount = sidebar.createResidentSidebar({
    document: win.document,
    ipc: {
      invoke: (channel, id) => {
        if (channel === 'resident-agents:read') {
          // 読み込みの応答を、テストが許すまで止められる（readGates に積んだ順に、読み込み1回ごとに1つ使う）。止めた読み込みの結果は、許したときの値で決まる。
          const produce = () => (calls.readFails ? Promise.reject(new Error('read failed')) : Promise.resolve(calls.readError ? { agents: [], error: calls.readError } : { agents: calls.agents }));
          const gate = calls.readGates?.shift();
          return gate ? gate.then(produce) : produce();
        }
        if (channel === 'resident-agents:availability') return Promise.resolve({ supported, reason: supported ? null : 'no-claude' });
        if (channel === 'resident-agents:states') return calls.statesFail ? Promise.reject(new Error('states failed')) : Promise.resolve(calls.states || [calls.status]);
        (calls.invoked ||= []).push(channel);
        return new Promise((resolve, reject) => {
          calls.resolve[channel] = value => resolve(value); calls.reject[channel] = value => reject(value);
          calls.resolve[`${channel}:${id}`] = value => resolve(value); calls.reject[`${channel}:${id}`] = value => reject(value); // 複数の常駐が同じ操作を待つとき用（常駐ごとに応答を返す）
        });
      },
    },
    getPane: termId => (calls.paneReady && (termId === 't9' || termId === 't8') ? pane : null),
    getShownPaneId: () => null, showPane: () => {}, focusPane: () => {}, hideShownPane: () => {},
    confirmStop: message => { calls.confirmations.push(message); if (calls.confirmQueue?.length) return Promise.resolve(calls.confirmQueue.shift()); return calls.confirmGate ? calls.confirmGate.then(() => true) : Promise.resolve(calls.confirmResult !== false); }, openEditor: () => {},
    createHeader: (section, { body }) => ({ header: win.document.createElement('div') }),
    backgroundReason: '',
  });
  root.append(mount.section);
  const log = [];
  const live = win.document.getElementById('resident-agents-live');
  new win.MutationObserver(() => { if (live.textContent) log.push(live.textContent); })
    .observe(live, { childList: true, characterData: true, subtree: true });
  win.fake = { mount, calls, log, pane, sentences: () => log.flatMap(text => text.split('。')).filter(Boolean) };
  await win.fake.mount.load();
}

async function failStop(win) {
  await mountFakeSidebar(win, { state: { id: 'f1', status: 'running', termId: 't9' }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
  win.fake.calls.paneReady = true;
  win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9' });
  await win.locator('#fake-sidebar-root .resident-card-toggle').click();
  await win.fake.mount.applyChanged({ id: 'f1', status: 'running', stopped: true, termId: 't9' }); // 停止の要求の保存の通知
  await win.fake.calls.reject['resident-agents:stop'](new Error('stop failed'));
  await expect.poll(() => win.locator('#fake-sidebar-root .resident-card').text()).toContain('停止できませんでした');
}
const stoppedCount = win => win.fake.sentences().filter(text => text === 'Fakeを停止しました').length;
const apply = (win, state) => win.fake.mount.applyChanged({ id: 'f1', ...state });

const settleTurn = () => new Promise(resolve => setTimeout(resolve, 0));
const fakeToggle = win => win.locator('#fake-sidebar-root .resident-card-toggle');

const RUNNING_FAKE = { id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: true, conversationId: 'c1' };
async function mountRunningFake(win) {
  await mountFakeSidebar(win, { state: RUNNING_FAKE, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
  win.fake.calls.paneReady = true;
  win.fake.mount.applyChanged(RUNNING_FAKE);
}
const renameFake = async (win, name) => {
  win.fake.calls.agents = [{ id: 'f1', name, role: '' }];
  await win.fake.mount.load();
};
const sentencesOf = win => win.fake.sentences();
const flushAnnounce = async (win, mark) => {
  await win.fake.mount.announce(mark);
  await expect.poll(() => win.fake.sentences().includes(mark)).toBe(true);
};

const STOP_FAILED_TEXT = '停止できませんでした。自動でやり直しています。しばらく待っても直らないときは、アプリを起動し直してください。';
// 読み上げ領域の文は「。」で区切って控えられる。応答の失敗の文の先頭（停止できませんでした）と、状態の理由の文の先頭（Fakeを停止できませんでした）を数える。
const stopFailedSentences = win => win.fake.sentences().filter(text => text === '停止できませんでした' || text === 'Fakeを停止できませんでした');

const failThenNotify = async (win, ids, notices) => {
  for (const id of ids) win.fake.calls.reject[`resident-agents:stop:${id}`](new Error('stop failed'));
  const rows = () => [...win.document.querySelectorAll('#fake-sidebar-root .resident-card-failure')].filter(node => !node.hidden).length;
  for (let i = 0; i < 200 && rows() < ids.length; i++) await Promise.resolve();
  const shown = rows();
  for (const notice of notices) win.fake.mount.applyChanged(notice);
  return shown;
};

async function failStopState(win) {
  await mountFakeSidebar(win, { state: { id: 'f1', status: 'running', termId: 't9' }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
  win.fake.calls.paneReady = true;
  win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9' });
  await fakeToggle(win).click();
  await apply(win, { status: 'running', stopped: true, termId: 't9' }); // 停止の要求の保存の通知
  await apply(win, { status: 'error', stopped: true, termId: 't9', reason: 'stop-failed', error: STOP_FAILED_TEXT }); // 最初の停止の失敗（応答より先に届く）
}

const changedHead = '確認している間に状態が変わりました。';
async function openConfirmFake(win, { pane = { displayStatus: 'idle', backgroundWorkRunning: false }, queue = [] } = {}) {
  await mountFakeSidebar(win, { state: RUNNING_FAKE, pane });
  win.fake.calls.paneReady = true;
  win.fake.calls.confirmQueue = queue;
  win.fake.mount.applyChanged(RUNNING_FAKE);
}
const stopRequests = win => (win.fake.calls.invoked || []).filter(channel => channel === 'resident-agents:stop').length;
const setPane = (win, patch) => Object.assign(win.fake.pane, patch);
const confirmations = win => win.fake.calls.confirmations.slice();

// ---- A117: 停止・再開の完了の読み上げは、進行中の定義の読み込みが終わるまで待つ ----
const gateReads = (win, count) => {
  const calls = win.fake.calls;
  calls.gateOpen = [];
  calls.readGates = Array.from({ length: count }, (_, index) => new Promise(resolve => { calls.gateOpen[index] = resolve; }));
};
const openGate = (win, index) => win.fake.calls.gateOpen[index]();
const startLoad = win => { win.fake.loads = [...(win.fake.loads || []), win.fake.mount.load()]; };
const finishLoads = win => Promise.all(win.fake.loads || []).then(() => undefined);
const completionSentences = win => win.fake.sentences().filter(text => /停止しました|再開しました/.test(text));
const stoppedState = { id: 'f1', status: 'stopped', termId: null };

const FAKE_LIVE = { id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: true };
async function mountStatusFake(win, state, pane = {}) {
  await mountFakeSidebar(win, { state, pane: { displayStatus: 'idle', backgroundWorkRunning: false, label: '', visible: true, ...pane } });
  win.fake.calls.paneReady = true;
  win.fake.mount.applyChanged(state);
}
const setFakePane = (win, patch) => { Object.assign(win.fake.pane, patch); win.fake.mount.sync(); };
const waitingCount = win => win.fake.sentences().filter(text => text === 'Fakeが入力待ちになりました').length;

const loadFails = async win => { win.fake.calls.readError = '定義を読み込めませんでした。'; await win.fake.mount.load(); };
const loadRecovers = async win => { win.fake.calls.readError = null; await win.fake.mount.load(); };
const sentenceCount = (win, text) => win.fake.sentences().filter(s => s === text).length;


describe('常駐サイドバー', { concurrency: 8 }, () => {
  test('7 再開の応答がペイン無しの起動中なら読み上げず、動き出してから一度だけ「再開しました」と読み上げる', async t => {
    const win = fixture(t);
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'stopped', termId: null, reason: null }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    await win.locator('#fake-sidebar-root .resident-card-toggle').click();
    // ペインの作成に失敗して自動で再試行している応答。例外ではなく起動中として返る。
    await win.fake.calls.resolve['resident-agents:resume']([{ id: 'f1', status: 'starting', termId: null, reason: 'launch-failed' }]);
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-status').text()).toBe('- 起動中 -');
    // 同じ読み上げ領域へ入る順序で、ここまでに読み上げが無かったことを確かめる。
    await win.fake.mount.announce('MARK-1');
    await expect.poll(() => win.fake.sentences().includes('MARK-1')).toBe(true);
    expect(win.fake.sentences().filter(text => text.includes('再開しました'))).toEqual([]);
    // ランナーだけが動いて CLI の生存を確かめていない間は、ペインがあっても読み上げない。
    win.fake.calls.paneReady = true;
    win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: false });
    await win.fake.mount.announce('MARK-0');
    await expect.poll(() => win.fake.sentences().includes('MARK-0')).toBe(true);
    expect(win.fake.sentences().filter(text => text.includes('再開しました'))).toEqual([]);
    // 生存を確かめたら、一度だけ読み上げる。
    await win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: true });
    await expect.poll(() => win.fake.sentences().filter(text => text === 'Fakeを再開しました').length).toBe(1);
    await win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: true });
    await win.fake.mount.announce('MARK-2');
    await expect.poll(() => win.fake.sentences().includes('MARK-2')).toBe(true);
    expect(win.fake.sentences().filter(text => text === 'Fakeを再開しました').length).toBe(1);
  });

  test('8 再開の応答が起動中のあと、再試行の末に異常になったら「再開しました」は読み上げない', async t => {
    const win = fixture(t);
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'stopped', termId: null, reason: null }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    await win.locator('#fake-sidebar-root .resident-card-toggle').click();
    await win.fake.calls.resolve['resident-agents:resume']([{ id: 'f1', status: 'starting', termId: null, reason: 'launch-failed' }]);
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    await win.fake.mount.applyChanged({ id: 'f1', status: 'error', termId: null, reason: 'launch-failed', error: '起動できません' });
    // 異常のあとで動き出した通知が来ても、前の再開の成功としては読み上げない。
    win.fake.calls.paneReady = true;
    win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: true });
    await win.fake.mount.announce('MARK-1');
    await expect.poll(() => win.fake.sentences().includes('MARK-1')).toBe(true);
    expect(win.fake.sentences().filter(text => text.includes('再開しました'))).toEqual([]);
  });

  test('9 停止の応答待ちの間に別の要素へ移ったら、応答が届いてもフォーカスを奪わない', async t => {
    const win = fixture(t);
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'running', termId: 't9' }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    win.fake.calls.paneReady = true;
    win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9' });
    const toggle = win.locator('#fake-sidebar-root .resident-card-toggle');
    await toggle.focus();
    await toggle.click();
    // 応答を待つ間に、別のペインの入力欄へ移る。
    await win.locator('#fake-outside').focus();
    await win.fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null }]);
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    await expect.poll(() => win.locator('#fake-outside').focused()).toBe(true);

    // フォーカスがボタンに残っている（または作り直しで失った）場合は、「再開」に残る。
    await toggle.focus();
    await toggle.click();
    await win.fake.calls.resolve['resident-agents:resume']([{ id: 'f1', status: 'running', termId: 't9' }]);
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    await expect.poll(() => toggle.focused()).toBe(true);
    await win.document.activeElement.blur();
    await toggle.click();
    await win.document.activeElement.blur();
    await win.fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null }]);
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    await expect.poll(() => toggle.focused()).toBe(true);
  });

  test('10 再開を待つ間に定義が読み直されても読み上げを失わず、削除された待ちは読み上げない', async t => {
    const win = fixture(t);
    const agents = [{ id: 'f1', name: 'Fake', role: '' }, { id: 'f2', name: 'Other', role: '' }];
    await mountFakeSidebar(win, { agents, pane: { displayStatus: 'idle', backgroundWorkRunning: false }, state: { id: 'f1', status: 'stopped', termId: null } });
    win.fake.calls.states = [{ id: 'f1', status: 'stopped', termId: null }, { id: 'f2', status: 'stopped', termId: null }];
    await win.fake.mount.load();
    await win.locator('#fake-sidebar-root .resident-card[data-id="f1"] .resident-card-toggle').click();
    await win.fake.calls.resolve['resident-agents:resume']([{ id: 'f1', status: 'starting', termId: null }, { id: 'f2', status: 'stopped', termId: null }]);
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    // 別の常駐の編集・保存で、定義と状態が読み直される（f1 はまだ起動中）。
    win.fake.calls.states = [{ id: 'f1', status: 'starting', termId: null }, { id: 'f2', status: 'stopped', termId: null }];
    await win.fake.mount.load();
    win.fake.calls.paneReady = true;
    win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: true });
    await expect.poll(() => win.fake.sentences().filter(text => text === 'Fakeを再開しました').length).toBe(1);

    // 削除された定義の待ちは、読み直しで終わり、あとから動き出しても読み上げない。
    win.fake.calls.states = [{ id: 'f2', status: 'stopped', termId: null }];
    await win.locator('#fake-sidebar-root .resident-card[data-id="f2"] .resident-card-toggle').click();
    await win.fake.calls.resolve['resident-agents:resume']([{ id: 'f2', status: 'starting', termId: null }]);
    await expect.poll(() => win.fake.mount.isOperating('f2')).toBe(false);
    win.fake.calls.agents = [win.fake.calls.agents[0]];
    win.fake.calls.states = [{ id: 'f1', status: 'running', termId: 't9', liveConfirmed: true }]; await win.fake.mount.load();
    await win.fake.mount.applyChanged({ id: 'f2', status: 'running', termId: 't9', liveConfirmed: true });
    await win.fake.mount.announce('MARK-1');
    await expect.poll(() => win.fake.sentences().includes('MARK-1')).toBe(true);
    expect(win.fake.sentences().filter(text => text === 'Otherを再開しました').length).toBe(0);
  });

  test('11 停止の応答に対象の行が無ければ、読み上げもカードの失敗表示も出さず、行があって stopped でなければ失敗にする', async t => {
    const win = fixture(t);
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'running', termId: 't9' }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    win.fake.calls.paneReady = true;
    win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9' });
    const toggle = win.locator('#fake-sidebar-root .resident-card-toggle');
    await toggle.click();
    await win.fake.calls.resolve['resident-agents:stop']([{ id: 'other', status: 'stopped', termId: null }]);
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    await win.fake.mount.announce('MARK-A');
    await expect.poll(() => win.fake.sentences().includes('MARK-A')).toBe(true);
    expect(win.fake.sentences().filter(text => text.includes('停止'))).toEqual([]);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card').text()).not.toContain('停止できませんでした');

    // 行があって stopped でなければ、失敗として読み上げ、カードにも出す。
    await toggle.click();
    await win.fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'running', termId: 't9' }]);
    await expect.poll(() => win.fake.sentences().includes('停止できませんでした')).toBe(true);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card').text()).toContain('停止できませんでした');
  });

  test('12 停止に失敗したあと、停止の完了の通知（停止中のまま、ペインが無くなる）が届くと、失敗の表示を消して一度だけ読み上げる', async t => {
    const win = fixture(t);
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'running', termId: 't9' }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    win.fake.calls.paneReady = true;
    win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9' });
    await win.locator('#fake-sidebar-root .resident-card-toggle').click();
    // 応答を待つ間に、停止中の印が付いてペインは残った状態の通知が届き、そのあと停止の応答が失敗で返る。
    await win.fake.mount.applyChanged({ id: 'f1', status: 'stopped', termId: 't9' });
    await win.fake.calls.reject['resident-agents:stop'](new Error('stop failed'));
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card').text()).toContain('停止できませんでした');
    // 周期の確認が停止をやり直して完了した。状態の値は前後とも stopped で、termId だけが空になる。
    await win.fake.mount.applyChanged({ id: 'f1', status: 'stopped', termId: null });
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card').text()).not.toContain('停止できませんでした');
    await win.fake.mount.announce('MARK-STOP');
    await expect.poll(() => win.fake.sentences().includes('MARK-STOP')).toBe(true);
    expect(win.fake.sentences().filter(text => text === 'Fakeを停止しました').length).toBe(1);
  });

  test('13 停止の応答が失敗でも、待つ間に停止が完了していたら、失敗の表示も読み上げも出さず、「停止しました」を一度だけ読み上げる', async t => {
    const win = fixture(t);
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'running', termId: 't9' }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    win.fake.calls.paneReady = true;
    win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9' });
    await win.locator('#fake-sidebar-root .resident-card-toggle').click();
    await win.fake.mount.applyChanged({ id: 'f1', status: 'stopped', termId: null });
    await win.fake.calls.reject['resident-agents:stop'](new Error('stop failed'));
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    await win.fake.mount.announce('MARK-DONE');
    await expect.poll(() => win.fake.sentences().includes('MARK-DONE')).toBe(true);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card').text()).not.toContain('停止できませんでした');
    expect(win.fake.sentences().filter(text => text === 'Fakeを停止しました').length).toBe(1);
    expect(win.fake.sentences().includes('停止できませんでした')).toBe(false);
  });

  test('14 停止の失敗のあと、自動のやり直しが失敗して異常になり失敗の表示が消えても、成功したら一度だけ「停止しました」と読み上げる', async t => {
    const win = fixture(t);
    await failStop(win);
    await apply(win, { status: 'running', stopped: true, termId: 't9' });
    await apply(win, { status: 'error', stopped: true, termId: 't9', reason: 'launch-failed' });
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card').text()).not.toContain('停止できませんでした');
    expect(await stoppedCount(win)).toBe(0);
    await apply(win, { status: 'stopped', stopped: true, termId: null });
    await apply(win, { status: 'stopped', stopped: true, termId: null });
    await win.fake.mount.announce('MARK-A');
    await expect.poll(() => win.fake.sentences().includes('MARK-A')).toBe(true);
    expect(await stoppedCount(win)).toBe(1);
  });

  test('15 停止の失敗のあとに再開された・削除されたときは、読み上げ待ちを外し、あとの停止の完了を読み上げない', async t => {
    const win = fixture(t);
    await failStop(win);
    await apply(win, { status: 'starting', stopped: false, termId: 't9' }); // 再開された
    await apply(win, { status: 'stopped', stopped: true, termId: null });
    await win.fake.mount.announce('MARK-B');
    await expect.poll(() => win.fake.sentences().includes('MARK-B')).toBe(true);
    expect(await stoppedCount(win)).toBe(0);
    const second = fixture(t);
    await failStop(second);
    await apply(second, { status: 'error', stopped: true, termId: 't9', deleted: true }); // 定義の削除の通知
    await apply(second, { status: 'stopped', stopped: true, termId: null });
    await flushAnnounce(second, 'MARK-C');
    expect(await stoppedCount(second)).toBe(0);
  });

  test('16 停止の失敗の異常（stop-failed）は、止まったとは読み上げず、理由の文で伝える。やり直しが続いても読み上げは増えない', async t => {
    const win = fixture(t);
    const text = '停止できませんでした。自動でやり直しています。しばらく待っても直らないときは、アプリを起動し直してください。';
    await failStop(win);
    await apply(win, { status: 'error', stopped: true, termId: 't9', reason: 'stop-failed', error: text });
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-status').text()).toBe('- 異常 -');
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-sub').text()).toBe(text);
    await expect.poll(() => fakeToggle(win).text()).toBe('再開');
    for (let i = 0; i < 3; i++) await apply(win, { status: 'error', stopped: true, termId: 't9', reason: 'stop-failed', error: text }); // 周期のやり直しの失敗
    await win.fake.mount.announce('MARK-D');
    await expect.poll(() => win.fake.sentences().includes('MARK-D')).toBe(true);
    const sentences = win.fake.sentences();
    expect(sentences.filter(sentence => sentence === 'Fakeを停止できませんでした')).toHaveLength(1);
    expect(sentences.filter(sentence => sentence === '自動でやり直しています')).toHaveLength(1);
    expect(sentences.some(sentence => sentence.includes('異常で止まりました'))).toBe(false);
  });

  test('17 停止の失敗のあとの「再開」は、ペインが残ったままの起動中から動き出したら、一度だけ「再開しました」と読み上げる', async t => {
    const win = fixture(t);
    const text = '停止できませんでした。自動でやり直しています。しばらく待っても直らないときは、アプリを起動し直してください。';
    await failStop(win);
    await apply(win, { status: 'error', stopped: true, termId: 't9', reason: 'stop-failed', error: text });
    await expect.poll(() => fakeToggle(win).text()).toBe('再開');
    await fakeToggle(win).click();
    // 応答: CLI を終了せず、停止の印と理由を外して起動中へ戻す（ペインは残る・生存は未確認）。
    await win.fake.calls.resolve['resident-agents:resume']([{ id: 'f1', status: 'starting', stopped: false, termId: 't9', reason: '', liveConfirmed: false }]);
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-status').text()).toBe('- 起動中 -');
    await win.fake.mount.announce('MARK-A');
    await expect.poll(() => win.fake.sentences().includes('MARK-A')).toBe(true);
    expect(win.fake.sentences().filter(sentence => sentence.includes('再開しました'))).toEqual([]);
    // 次の生存確認で CLI が生きていた（実行中・確認済み）。
    await apply(win, { status: 'running', stopped: false, termId: 't9', reason: '', liveConfirmed: true });
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-status').text()).toBe('- 待機中 -');
    await expect.poll(() => win.fake.sentences().filter(sentence => sentence === 'Fakeを再開しました').length).toBe(1);
    await apply(win, { status: 'running', stopped: false, termId: 't9', reason: '', liveConfirmed: true });
    await win.fake.mount.announce('MARK-B');
    await expect.poll(() => win.fake.sentences().includes('MARK-B')).toBe(true);
    expect(win.fake.sentences().filter(sentence => sentence === 'Fakeを再開しました').length).toBe(1);
  });

  test('34 再開を待つ間に定義の読み取り失敗や状態取得の失敗があっても、読み直したあとで一度だけ「再開しました」と読み上げる', async t => {
    const win = fixture(t);
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'stopped', termId: null }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    const fakeToggle = win.locator('#fake-sidebar-root .resident-card-toggle');
    const resumeAndWait = async () => {
      await fakeToggle.click();
      await win.fake.calls.resolve['resident-agents:resume']([{ id: 'f1', status: 'starting', termId: null }]);
      await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    };
    const confirmedCount = () => win.fake.sentences().filter(text => text === 'Fakeを再開しました').length;
    const markSeen = async mark => {
      win.fake.mount.announce(mark);
      await expect.poll(() => (text => win.fake.sentences().includes(text))(mark)).toBe(true);
    };

    // 1) 定義の読み取りが失敗（不正な JSON など）。画面はエラー文と「再読み込み」だけで、待ちは残る。
    await resumeAndWait();
    win.fake.calls.states = [{ id: 'f1', status: 'starting', termId: null }];
    win.fake.calls.readError = '定義を読み込めませんでした。'; await win.fake.mount.load();
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-agents-error').hidden()).toBe(false);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card').count()).toBe(0);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-agents-add').count()).toBe(0);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-agents-reload').hidden()).toBe(false);
    // ファイルを直して「再読み込み」。まだ動いていなければ読み上げない。
    win.fake.calls.readError = null;
    win.fake.calls.states = [{ id: 'f1', status: 'starting', termId: null }];
    await win.locator('#fake-sidebar-root .resident-agents-reload').click();
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card').count()).toBe(1);
    await markSeen('MARK-A');
    expect(await confirmedCount()).toBe(0);
    win.fake.calls.paneReady = true;
    win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: true });
    await expect.poll(confirmedCount).toBe(1);

    // 2) 状態の取得が失敗（定義の読み取りは成功）。状態を「空」にして待ちを消さない。
    win.fake.calls.paneReady = false;
    win.fake.calls.states = [{ id: 'f1', status: 'stopped', termId: null }]; await win.fake.mount.load();
    await resumeAndWait();
    win.fake.calls.statesFail = true;
    await win.fake.mount.load();
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card').count()).toBe(1);
    win.fake.calls.statesFail = false;
    win.fake.calls.paneReady = true; win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: true });
    await expect.poll(confirmedCount).toBe(2);
    await markSeen('MARK-B');
    expect(await confirmedCount()).toBe(2);
  });

  test('36 生存の確認前は起動中と表示し、処理中なら停止の確認を出す。確認後に入力待ちを一度だけ読み上げる', async t => {
    const win = fixture(t);
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'running', termId: 't9', liveConfirmed: false }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    win.fake.calls.paneReady = true;
    win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: false });
    const badge = win.locator('#fake-sidebar-root .resident-card-status');
    await expect.poll(() => badge.text()).toBe('- 起動中 -');
    // ペインが処理中に見える状態でも、確認前は起動中。ただし停止の確認は実際の状態で出る。
    win.fake.pane.displayStatus = 'running';
    win.fake.mount.sync();
    await expect.poll(() => badge.text()).toBe('- 起動中 -');
    await win.locator('#fake-sidebar-root .resident-card-toggle').click();
    await expect.poll(() => win.fake.calls.confirmations.length).toBe(1);
    expect(await win.fake.calls.confirmations[0]).toContain('処理中です');
    await win.fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null }]);
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    // 入力待ちのペインが、生存の確認で一度だけ入力待ちになる。
    win.fake.pane.displayStatus = 'waiting';
    win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: false });
    await expect.poll(() => badge.text()).toBe('- 起動中 -');
    await win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: true });
    await expect.poll(() => badge.text()).toBe('- 入力待ち -');
    win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: true });
    win.fake.mount.sync();
    await win.fake.mount.announce('MARK-W');
    await expect.poll(() => win.fake.sentences().includes('MARK-W')).toBe(true);
    expect(win.fake.sentences().filter(text => text === 'Fakeが入力待ちになりました').length).toBe(1);
  });

  test('38 同時に予約された読み上げは、漏れずに発生順で1回にまとめて入り、同じ文は1つで、直前の読み上げをすぐ消さない', async t => {
    const win = fixture(t);
    const agents = [{ id: 'f1', name: 'Fake', role: '' }, { id: 'f2', name: 'Other', role: '' }];
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'stopped', termId: null }, pane: { displayStatus: 'idle', backgroundWorkRunning: false }, agents });
    win.fake.calls.states = [{ id: 'f1', status: 'stopped', termId: null }, { id: 'f2', status: 'running', termId: 't9', liveConfirmed: true }];
    win.fake.mount.sync();
    // 再開の応答待ち（ペインが動き出すまで読み上げない）。
    await win.locator('#fake-sidebar-root .resident-card[data-id="f1"] .resident-card-toggle').click();
    await win.fake.calls.resolve['resident-agents:resume']([{ id: 'f1', status: 'starting', termId: 't8' }, { id: 'f2', status: 'running', termId: 't9', liveConfirmed: true }]);
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    // 1回の通知で、f1 の再開と f2 の入力待ちが同時に予約される。
    win.fake.calls.paneReady = true;
    win.fake.pane.displayStatus = 'waiting';
    win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', liveConfirmed: true });
    await expect.poll(() => win.fake.log.length).toBeGreaterThan(0);
    const first = win.fake.log.slice();
    expect(first).toHaveLength(1);
    expect(first[0]).toMatch(/^Fakeを再開しました。.+入力待ちになりました$/);
    // 同じ文は1つ。反映のあとに届いた文は、直前の読み上げを消さずに次の1回で入る。
    const { announce } = win.fake.mount; announce('A1'); announce('B1'); announce('A1');
    await expect.poll(() => win.fake.log.at(-1)).toBe('A1。B1');
    await win.fake.mount.announce('C1');
    await expect.poll(() => win.fake.log.at(-1)).toBe('C1');
    expect(await win.fake.log.filter(text => text.includes('A1')).length).toBe(1);
    // 画面上でも、領域が直前の読み上げを消すのは、新しい読み上げを入れる直前だけ（次の反映までの間は残る）。
    expect(await win.document.getElementById('resident-agents-live').textContent).toBe('C1');
  });

  test('45 復元が済むまでカードの「停止」は押せず、済むと押せて、処理中のペインなら停止に確認が出る', async t => {
    const win = fixture(t);
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'starting', termId: null, restoring: true, liveConfirmed: false }, pane: { displayStatus: 'running', backgroundWorkRunning: false } });
    const toggle = fakeToggle(win);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-status').text()).toBe('- 起動中 -');
    await expect.poll(() => toggle.text()).toBe('停止');
    await expect.poll(() => toggle.attr('aria-disabled')).toBe('true');
    await toggle.focus();
    await toggle.click({ force: true }); // aria-disabled のため、Playwright の操作可能の判定は外して押す
    await settleTurn();
    // 押しても何も起きない（確認も、停止の要求も出ない）。フォーカスはボタンに残る。
    expect(({ confirmations: win.fake.calls.confirmations.length, stop: 'resident-agents:stop' in win.fake.calls.resolve })).toEqual({ confirmations: 0, stop: false });
    await expect.poll(() => toggle.focused()).toBe(true);
    // 復元が済む。ペインは処理中で、生存の印はまだ無い。
    win.fake.calls.paneReady = true;
    win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: false });
    await expect.poll(() => toggle.attr('aria-disabled')).toBe('false');
    await expect.poll(() => toggle.focused()).toBe(true);
    await toggle.click();
    await expect.poll(() => win.fake.calls.confirmations.length).toBe(1);
    expect(await win.fake.calls.confirmations[0]).toContain('処理中です');
  });

  test('46 所有権の復元に失敗している常駐のカードは、異常と理由を出したまま再開を押せず、復元できると押せる', async t => {
    const win = fixture(t);
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'error', reason: 'restore-failed', error: '前回のペインを引き継げませんでした。', termId: null, restoring: false, ownershipPending: true, liveConfirmed: false }, pane: null });
    const toggle = fakeToggle(win);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-status').text()).toBe('- 異常 -');
    await expect.poll(() => toggle.text()).toBe('再開');
    await expect.poll(() => toggle.attr('aria-disabled')).toBe('true');
    await toggle.click({ force: true });
    await settleTurn();
    expect(({ resume: 'resident-agents:resume' in win.fake.calls.resolve, confirmations: win.fake.calls.confirmations.length })).toEqual({ resume: false, confirmations: 0 });
    await win.fake.mount.applyChanged({ id: 'f1', status: 'error', reason: 'restore-failed', error: '', termId: null, restoring: false, ownershipPending: false, liveConfirmed: false });
    await expect.poll(() => toggle.attr('aria-disabled')).toBe('false');
  });

  test('47 状態がまだ届いていない定義のカードは「停止」を押せず、失敗表示も出ない。状態が届くと停止できる', async t => {
    const win = fixture(t);
    await mountFakeSidebar(win, { state: null, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    const toggle = fakeToggle(win);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-status').text()).toBe('- 起動中 -');
    await expect.poll(() => toggle.attr('aria-disabled')).toBe('true');
    await toggle.click({ force: true });
    await settleTurn();
    expect(await 'resident-agents:stop' in win.fake.calls.resolve).toBe(false);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-failure').hidden()).toBe(true);
    win.fake.calls.paneReady = true;
    win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: true });
    await expect.poll(() => toggle.attr('aria-disabled')).toBe('false');
    await toggle.click();
    await expect.poll(() => 'resident-agents:stop' in win.fake.calls.resolve).toBe(true);
    await win.fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null, restoring: false }]);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-status').text()).toBe('- 停止中 -');
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-failure').hidden()).toBe(true);
  });

  test('48 停止の確認を開いている間に、停止済み・復元待ちへ変わったら、確認後に停止の要求を出さない', async t => {
    const win = fixture(t);
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: true }, pane: { displayStatus: 'running', backgroundWorkRunning: false } });
    win.fake.calls.paneReady = true;
    win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: true });
    const toggle = fakeToggle(win);
    for (const changed of [{ id: 'f1', status: 'stopped', termId: null, restoring: false }, { id: 'f1', status: 'starting', termId: null, restoring: true }]) {
      win.fake.calls.confirmations.length = 0;
      win.fake.calls.confirmGate = new Promise(resolve => { win.fake.calls.openConfirm = resolve; });
      await win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: true });
      await expect.poll(() => toggle.attr('aria-disabled')).toBe('false');
      await toggle.click();
      await expect.poll(() => win.fake.calls.confirmations.length).toBe(1);
      // 確認を開いている間に、状態が変わる。
      win.fake.mount.applyChanged(changed);
      await win.fake.calls.openConfirm();
      await settleTurn();
      expect(({ stop: 'resident-agents:stop' in win.fake.calls.resolve, resume: 'resident-agents:resume' in win.fake.calls.resolve, operating: win.fake.mount.isOperating('f1') })).toEqual({ stop: false, resume: false, operating: false });
    }
    // 状態が変わらなければ、確認のあとに停止の要求が出る。
    win.fake.calls.confirmGate = null;
    win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: true });
    await toggle.click();
    await expect.poll(() => 'resident-agents:stop' in win.fake.calls.resolve).toBe(true);
  });

  test('67 停止の応答を待つ間に名前を変えても、成功のあとのカード・ボタンのラベル・読み上げは新しい名前', async t => {
    const win = fixture(t);
    await mountRunningFake(win);
    await fakeToggle(win).click();
    await expect.poll(() => 'resident-agents:stop' in win.fake.calls.resolve).toBe(true);
    await renameFake(win, 'Renamed');
    await win.fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null }]);
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-name').text()).toBe('Renamed');
    await expect.poll(() => fakeToggle(win).attr('aria-label')).toBe('Renamedを再開');
    await flushAnnounce(win, 'MARK-R1');
    const sentences = await sentencesOf(win);
    expect(sentences.filter(text => text === 'Renamedを停止しました')).toHaveLength(1);
    expect(sentences.some(text => text.includes('Fake'))).toBe(false);
  });

  test('68 停止の応答を待つ間に名前を変えても、失敗のあとのカードとボタンのラベルは新しい名前のまま', async t => {
    const win = fixture(t);
    await mountRunningFake(win);
    await fakeToggle(win).click();
    await expect.poll(() => 'resident-agents:stop' in win.fake.calls.resolve).toBe(true);
    await renameFake(win, 'Renamed');
    await win.fake.calls.reject['resident-agents:stop'](new Error('stop failed'));
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-name').text()).toBe('Renamed');
    await expect.poll(() => fakeToggle(win).attr('aria-label')).toBe('Renamedを停止');
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card').text()).toContain('停止できませんでした');
  });

  test('69 再開の応答を待つ間に名前を変えても、応答のあとのカードとボタンのラベルは新しい名前のまま', async t => {
    const win = fixture(t);
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'stopped', termId: null }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    await fakeToggle(win).click();
    await expect.poll(() => 'resident-agents:resume' in win.fake.calls.resolve).toBe(true);
    await renameFake(win, 'Renamed');
    await win.fake.calls.resolve['resident-agents:resume']([{ id: 'f1', status: 'stopped', termId: null }]);
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-name').text()).toBe('Renamed');
    await expect.poll(() => fakeToggle(win).attr('aria-label')).toBe('Renamedを再開');
  });

  test('70 停止の確認を開いている間に名前を変えても、確認のあとの停止の読み上げは新しい名前', async t => {
    const win = fixture(t);
    await mountRunningFake(win);
    win.fake.calls.confirmGate = new Promise(resolve => { win.fake.calls.openConfirm = resolve; });
    await fakeToggle(win).click();
    await expect.poll(() => win.fake.calls.confirmations.length).toBe(1);
    await renameFake(win, 'Renamed');
    await win.fake.calls.openConfirm();
    await expect.poll(() => 'resident-agents:stop' in win.fake.calls.resolve).toBe(true);
    await win.fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null }]);
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-name').text()).toBe('Renamed');
    await flushAnnounce(win, 'MARK-R2');
    const sentences = await sentencesOf(win);
    expect(sentences.filter(text => text === 'Renamedを停止しました')).toHaveLength(1);
    expect(sentences.some(text => text.includes('Fake'))).toBe(false);
  });

  test('71 停止の応答を待つ間に定義が削除されたら、成功の応答でも失敗の応答でも何も出さない', async t => {
    const win = fixture(t);
    for (const outcome of ['resolve', 'reject']) {
      await mountRunningFake(win);
      await fakeToggle(win).click();
      await expect.poll(() => 'resident-agents:stop' in win.fake.calls.resolve).toBe(true);
      win.fake.calls.agents = [];
      win.fake.calls.states = []; await win.fake.mount.load();
      await expect.poll(() => win.locator('#fake-sidebar-root .resident-card').count()).toBe(0);
      if (outcome === 'resolve') win.fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null }]);
      else win.fake.calls.reject['resident-agents:stop'](new Error('stop failed'));
      await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
      await flushAnnounce(win, `MARK-DEL-${outcome}`);
      expect((await sentencesOf(win)).filter(text => text.includes('停止'))).toEqual([]);
      await expect.poll(() => win.locator('#fake-sidebar-root .resident-card').count()).toBe(0);
      win.fake.root?.remove(); win.document.getElementById('fake-sidebar-root')?.remove(); win.document.getElementById('fake-outside')?.remove();
    }
  });

  test('72 停止の失敗の通知が続いても案内は1回だけ。起動の失敗の異常から停止の失敗へ変わったら1回読み上げる', async t => {
    const win = fixture(t);
    const text = '停止できませんでした。自動でやり直しています。しばらく待っても直らないときは、アプリを起動し直してください。';
    await failStop(win);
    await apply(win, { status: 'error', stopped: true, termId: 't9', reason: 'stop-failed', error: text });
    // 定義の保存のあとも状態と理由が変わらない（ランタイムは通知しない）。同じ通知が来ても読み上げは増えない。
    for (let i = 0; i < 2; i++) await apply(win, { status: 'error', stopped: true, termId: 't9', reason: 'stop-failed', error: text });
    await flushAnnounce(win, 'MARK-ONCE');
    expect((await sentencesOf(win)).filter(sentence => sentence === 'Fakeを停止できませんでした')).toHaveLength(1);

    // 起動の失敗の異常から、理由だけが stop-failed へ変わる（表示キーは error のまま）。
    win.fake.log.length = 0;
    await apply(win, { status: 'running', stopped: false, termId: 't9', reason: '', error: '' });
    await apply(win, { status: 'error', stopped: false, termId: 't9', reason: 'launch-failed', error: '起動できませんでした。' });
    await apply(win, { status: 'error', stopped: true, termId: 't9', reason: 'stop-failed', error: text });
    await apply(win, { status: 'error', stopped: true, termId: 't9', reason: 'stop-failed', error: text });
    await flushAnnounce(win, 'MARK-CHANGED');
    const sentences = await sentencesOf(win);
    expect(sentences.filter(sentence => sentence === 'Fakeを停止できませんでした')).toHaveLength(1);
    expect(sentences.filter(sentence => sentence.includes('異常で止まりました'))).toHaveLength(1); // 起動の失敗は今までどおり
    // ほかの理由どうしの変化は読み上げない。
    win.fake.log.length = 0;
    await apply(win, { status: 'error', stopped: false, termId: 't9', reason: 'cli-missing', error: 'CLI が見つかりません。' });
    await apply(win, { status: 'error', stopped: false, termId: 't9', reason: 'launch-failed', error: '起動できませんでした。' });
    await flushAnnounce(win, 'MARK-OTHER');
    expect((await sentencesOf(win)).filter(sentence => sentence.includes('異常で止まりました') || sentence.includes('停止できませんでした'))).toEqual([]);
  });

  test('73 停止の失敗の直後の文は、要求が受け付けられていれば「自動でやり直します」、受け付けられていなければ「もう一度お試しください」', async t => {
    const win = fixture(t);
    await failStop(win); // 停止の要求の保存の通知（stopped: true）が届いたあとの失敗
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-failure').text()).toBe('停止できませんでした。自動でやり直します。');
    await flushAnnounce(win, 'MARK-U22A');
    const accepted = await sentencesOf(win);
    expect(accepted).toContain('自動でやり直します');
    expect(accepted).not.toContain('もう一度お試しください');
    win.fake.root?.remove(); win.document.getElementById('fake-sidebar-root')?.remove(); win.document.getElementById('fake-outside')?.remove();

    await mountRunningFake(win);
    await fakeToggle(win).click();
    await win.fake.calls.reject['resident-agents:stop'](new Error('rejected')); // 要求が受け付けられていない（stopped は false のまま）
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-failure').text()).toBe('停止できませんでした。もう一度お試しください。');
    await flushAnnounce(win, 'MARK-U22B');
    const rejected = await sentencesOf(win);
    expect(rejected).toContain('もう一度お試しください');
    expect(rejected).not.toContain('自動でやり直します');
  });

  test('74 停止の失敗の状態が応答より先に届いたら、理由の文だけで案内し、応答の失敗の文は出さず読み上げない。停止できたら1回読む', async t => {
    const win = fixture(t);
    await failStopState(win);
    await win.fake.calls.reject['resident-agents:stop'](new Error('stop failed'));
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-failure').hidden()).toBe(true);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-sub').text()).toBe(STOP_FAILED_TEXT);
    await flushAnnounce(win, 'MARK-A173A');
    const sentences = await stopFailedSentences(win);
    expect(sentences).toEqual(['Fakeを停止できませんでした']); // 名前つきの理由の文が1回だけ
    expect(await sentencesOf(win)).not.toContain('自動でやり直します');
    // 停止の完了を待つ登録は残り、あとで停止できたら1回読む。
    await apply(win, { status: 'stopped', stopped: true, termId: null });
    await flushAnnounce(win, 'MARK-A173A2');
    expect(await stoppedCount(win)).toBe(1);
  });

  test('75 停止の失敗の応答が先に届いても、あとから stop-failed の状態が届けば、応答の失敗の文を消し、未読なら取り下げる', async t => {
    const win = fixture(t);
    await mountFakeSidebar(win, { state: { id: 'f1', status: 'running', termId: 't9' }, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    win.fake.calls.paneReady = true;
    win.fake.mount.applyChanged({ id: 'f1', status: 'running', termId: 't9' });
    await fakeToggle(win).click();
    await apply(win, { status: 'running', stopped: true, termId: 't9' });
    // 応答の失敗と、停止の失敗の状態の通知を、待ちを挟まない同じ流れの中で続けて届ける（読み上げの1秒の待ちが実時間で進んでも、取り下げの前に読み上げられない）。
    const shown = await failThenNotify(win, ['f1'], [{ id: 'f1', status: 'error', stopped: true, termId: 't9', reason: 'stop-failed', error: STOP_FAILED_TEXT }]);
    expect(shown).toBe(1); // 応答の失敗の行が、状態の通知より先に出ていた（前提）
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-failure').hidden()).toBe(true);
    await flushAnnounce(win, 'MARK-A173B');
    expect(await sentencesOf(win)).not.toContain('自動でやり直します');
    expect(await stopFailedSentences(win)).toEqual(['Fakeを停止できませんでした']);
  });

  test('76 状態が stop-failed にならない停止の失敗は、応答の失敗の文を出して読み上げる', async t => {
    const win = fixture(t);
    await mountRunningFake(win);
    await fakeToggle(win).click();
    await win.fake.calls.reject['resident-agents:stop'](new Error('disk full'));
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-failure').text()).toBe('停止できませんでした。もう一度お試しください。');
    await flushAnnounce(win, 'MARK-A173C');
    expect(await sentencesOf(win)).toContain('もう一度お試しください');
  });

  test('77 2体の停止の失敗の文が同じ読み上げ待ちに重なっても、片方の取り下げでもう片方の読み上げは消えず、同じ文は1回だけ読む', async t => {
    const win = fixture(t);
    const f1 = { id: 'f1', status: 'running', termId: 't9', restoring: false, liveConfirmed: true };
    const f2 = { id: 'f2', status: 'running', termId: 't8', restoring: false, liveConfirmed: true };
    await mountFakeSidebar(win, { state: f1, pane: { displayStatus: 'idle', backgroundWorkRunning: false }, agents: [{ id: 'f1', name: 'Fake', role: '' }, { id: 'f2', name: 'Other', role: '' }] });
    win.fake.calls.states = [f1, f2];
    win.fake.calls.paneReady = true;
    for (const state of win.fake.calls.states) win.fake.mount.applyChanged(state);
    await fakeToggle(win).nth(0).click();
    await fakeToggle(win).nth(1).click();
    await expect.poll(() => ['f1', 'f2'].every(id => `resident-agents:stop:${id}` in win.fake.calls.reject)).toBe(true);
    await apply(win, { status: 'running', stopped: true, termId: 't9' });
    await win.fake.mount.applyChanged({ id: 'f2', status: 'running', stopped: true, termId: 't8' });
    // 2体とも応答の失敗が先に届き（同じ文が1件にまとまる）、そのあとで f1 だけ停止の失敗の状態が届く。
    const shown = await failThenNotify(win, ['f1', 'f2'], [{ id: 'f1', status: 'error', stopped: true, termId: 't9', reason: 'stop-failed', error: STOP_FAILED_TEXT }]);
    expect(shown).toBe(2);
    await flushAnnounce(win, 'MARK-A176');
    const failures = win.locator('#fake-sidebar-root .resident-card-failure');
    await expect.poll(() => failures.nth(0).hidden()).toBe(true); // f1: 状態の理由の文だけで案内する
    await expect.poll(() => failures.nth(1).text()).toBe('停止できませんでした。自動でやり直します。'); // f2: 応答の失敗の文のまま
    const retrying = (await sentencesOf(win)).filter(text => text === '自動でやり直します');
    expect(retrying).toHaveLength(1); // f2 の分は読み上げられ、同じ文を続けて2回は読まない
  });

  test('82 確認を開いている間に、待機中が処理中・入力待ちへ変わったら、最新の文で聞き直してから停止する', async t => {
    const win = fixture(t);
    for (const [patch, expected] of [
      [{ displayStatus: 'running' }, `${changedHead}「Fake」は処理中です。停止すると、実行中の応答が中断されます。会話は残り、「再開」で続きから始められます。停止しますか？`],
      [{ displayStatus: 'waiting' }, `${changedHead}「Fake」は入力待ちです。停止すると、待っている質問に答えられなくなります。会話は残り、「再開」で続きから始められます。停止しますか？`],
    ]) {
      await openConfirmFake(win);
      win.fake.calls.confirmQueue = [new Promise(resolve => { win.fake.calls.answerFirst = resolve; })];
      await fakeToggle(win).click();
      await expect.poll(async () => (await confirmations(win)).length).toBe(1);
      await setPane(win, patch);
      win.fake.calls.confirmQueue = [true];
      win.fake.calls.answerFirst(true);
      await expect.poll(async () => (await confirmations(win)).length).toBe(2);
      expect((await confirmations(win))[1]).toBe(expected);
      await expect.poll(() => stopRequests(win)).toBe(1); // 聞き直しに答えたあとの1回だけ
      win.document.getElementById('fake-sidebar-root')?.remove(); win.document.getElementById('fake-outside')?.remove();
    }
  });

  test('83 確認を開いている間に、処理中が待機中へ軽くなった・名前だけ変わったときは、聞き直さずに停止する', async t => {
    const win = fixture(t);
    for (const change of ['lighter', 'rename']) {
      await openConfirmFake(win, { pane: { displayStatus: 'running', backgroundWorkRunning: false } });
      win.fake.calls.confirmQueue = [new Promise(resolve => { win.fake.calls.answerFirst = resolve; })];
      await fakeToggle(win).click();
      await expect.poll(async () => (await confirmations(win)).length).toBe(1);
      if (change === 'lighter') await setPane(win, { displayStatus: 'idle' });
      else await renameFake(win, 'Renamed');
      await win.fake.calls.answerFirst(true);
      await expect.poll(() => stopRequests(win)).toBe(1);
      expect((await confirmations(win)).length).toBe(1);
      win.document.getElementById('fake-sidebar-root')?.remove(); win.document.getElementById('fake-outside')?.remove();
    }
  });

  test('84 聞き直している間にまた変わったら、さらに聞き直す。キャンセルすれば停止せず、フォーカスは停止ボタンのまま', async t => {
    const win = fixture(t);
    await openConfirmFake(win);
    win.fake.calls.confirmQueue = [new Promise(resolve => { win.fake.calls.answerFirst = resolve; })];
    await fakeToggle(win).click();
    await expect.poll(async () => (await confirmations(win)).length).toBe(1);
    await setPane(win, { displayStatus: 'running' });
    win.fake.calls.confirmQueue = [new Promise(resolve => { win.fake.calls.answerSecond = resolve; })];
    win.fake.calls.answerFirst(true);
    await expect.poll(async () => (await confirmations(win)).length).toBe(2);
    await setPane(win, { displayStatus: 'waiting' }); // 聞き直している間に、また変わる
    win.fake.calls.confirmQueue = [false];
    win.fake.calls.answerSecond(true);
    await expect.poll(async () => (await confirmations(win)).length).toBe(3);
    expect((await confirmations(win))[2].startsWith(`${changedHead}「Fake」は入力待ちです。`)).toBe(true);
    await settleTurn();
    expect(await stopRequests(win)).toBe(0);
    await expect.poll(() => fakeToggle(win).attr('aria-label')).toBe('Fakeを停止');
  });

  test('93 確認の間に裏作業が始まったときだけ聞き直し、裏作業が終わっただけなら聞き直さない', async t => {
    const win = fixture(t);
    for (const status of ['running', 'waiting']) {
      for (const started of [true, false]) {
        await openConfirmFake(win, { pane: { displayStatus: status, backgroundWorkRunning: !started } });
        win.fake.calls.confirmQueue = [new Promise(resolve => { win.fake.calls.answerFirst = resolve; }), new Promise(resolve => { win.fake.calls.answerSecond = resolve; })];
        await fakeToggle(win).click();
        await expect.poll(async () => (await confirmations(win)).length).toBe(1);
        await setPane(win, { backgroundWorkRunning: started });
        await win.fake.calls.answerFirst(true);
        if (started) {
          await expect.poll(async () => (await confirmations(win)).length).toBe(2);
          expect((await confirmations(win))[1].startsWith(changedHead)).toBe(true);
          await settleTurn();
          expect(await stopRequests(win)).toBe(0); // 聞き直しに答える前は、停止の要求を出さない
          await win.fake.calls.answerSecond(true);
        }
        await expect.poll(() => stopRequests(win)).toBe(1);
        await settleTurn();
        expect((await confirmations(win)).length).toBe(started ? 2 : 1);
        win.document.getElementById('fake-sidebar-root')?.remove(); win.document.getElementById('fake-outside')?.remove();
      }
    }
  });

  test('130 停止の応答が先で定義の読み込みがあとでも、「停止しました」は新しい名前で、読み込みの終わりまで待つ', async t => {
    const win = fixture(t);
    await mountRunningFake(win);
    await fakeToggle(win).click();
    await expect.poll(() => 'resident-agents:stop' in win.fake.calls.resolve).toBe(true);
    await gateReads(win, 1);
    win.fake.calls.agents = [{ id: 'f1', name: 'Renamed', role: '' }];
    win.fake.calls.states = [{ id: 'f1', status: 'stopped', termId: null }];
    await startLoad(win);
    await win.fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null }]);
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    await expect.poll(() => fakeToggle(win).attr('aria-label')).toBe('Fakeを再開'); // カードの表示は読み込みを待たず応答の時点で変わる
    await flushAnnounce(win, 'MARK-A117-1');
    expect(await completionSentences(win)).toEqual([]);
    await openGate(win, 0);
    await finishLoads(win);
    await flushAnnounce(win, 'MARK-A117-2');
    expect(await completionSentences(win)).toEqual(['Renamedを停止しました']);
  });

  test('131 再開の応答が先で定義の読み込みがあとでも、「再開しました」は新しい名前で、読み込みの終わりまで待つ', async t => {
    const win = fixture(t);
    await mountFakeSidebar(win, { state: stoppedState, pane: { displayStatus: 'idle', backgroundWorkRunning: false } });
    await fakeToggle(win).click();
    await expect.poll(() => 'resident-agents:resume' in win.fake.calls.resolve).toBe(true);
    await gateReads(win, 1);
    const resumed = { id: 'f1', status: 'running', termId: 't9', liveConfirmed: true, restoring: false };
    win.fake.calls.agents = [{ id: 'f1', name: 'Renamed', role: '' }];
    win.fake.calls.states = [resumed]; win.fake.calls.paneReady = true;
    await startLoad(win);
    await win.fake.calls.resolve['resident-agents:resume']([resumed]);
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    await flushAnnounce(win, 'MARK-A117-3');
    expect(await completionSentences(win)).toEqual([]);
    await openGate(win, 0);
    await finishLoads(win);
    await flushAnnounce(win, 'MARK-A117-4');
    expect(await completionSentences(win)).toEqual(['Renamedを再開しました']);
  });

  test('132 定義の読み込みが失敗したら手元の名前で停止の完了を読み上げ、削除されていたら読み上げない', async t => {
    const win = fixture(t);
    for (const outcome of ['failed', 'deleted']) {
      await mountRunningFake(win);
      await fakeToggle(win).click();
      await expect.poll(() => 'resident-agents:stop' in win.fake.calls.resolve).toBe(true);
      await gateReads(win, 1);
      if (outcome === 'failed') win.fake.calls.readFails = true;
      else { win.fake.calls.agents = []; win.fake.calls.states = []; }
      await startLoad(win);
      await win.fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null }]);
      await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
      await flushAnnounce(win, `MARK-A117-${outcome}-1`);
      expect(await completionSentences(win)).toEqual([]);
      await openGate(win, 0);
      await finishLoads(win);
      await flushAnnounce(win, `MARK-A117-${outcome}-2`);
      expect(await completionSentences(win)).toEqual(outcome === 'failed' ? ['Fakeを停止しました'] : []);
      win.document.getElementById('fake-sidebar-root')?.remove(); win.document.getElementById('fake-outside')?.remove();
    }
  });

  test('133 あとから始まった読み込みが終わるまで待ち、待つ間に次の操作が始まったら古い完了は読み上げない', async t => {
    const win = fixture(t);
    // 追い越し: 1つ目の読み込みが終わっても、あとの読み込みが終わるまで読み上げない。
    await mountRunningFake(win);
    await fakeToggle(win).click();
    await expect.poll(() => 'resident-agents:stop' in win.fake.calls.resolve).toBe(true);
    await gateReads(win, 2);
    win.fake.calls.states = [{ id: 'f1', status: 'stopped', termId: null }];
    await startLoad(win);
    await win.fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null }]);
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    await startLoad(win);
    win.fake.calls.agents = [{ id: 'f1', name: 'Latest', role: '' }];
    await openGate(win, 0);
    await flushAnnounce(win, 'MARK-A117-5');
    expect(await completionSentences(win)).toEqual([]);
    await openGate(win, 1);
    await finishLoads(win);
    await flushAnnounce(win, 'MARK-A117-6');
    expect(await completionSentences(win)).toEqual(['Latestを停止しました']);
    win.document.getElementById('fake-sidebar-root')?.remove(); win.document.getElementById('fake-outside')?.remove();
    // 次の操作: 待つ間に再開を押したら、古い停止の完了は読み上げない。
    await mountRunningFake(win);
    await fakeToggle(win).click();
    await expect.poll(() => 'resident-agents:stop' in win.fake.calls.resolve).toBe(true);
    await gateReads(win, 1);
    win.fake.calls.states = [{ id: 'f1', status: 'stopped', termId: null }];
    await startLoad(win);
    await win.fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null }]);
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    await expect.poll(() => fakeToggle(win).attr('aria-label')).toBe('Fakeを再開');
    delete win.fake.calls.resolve['resident-agents:resume'];
    await fakeToggle(win).click();
    await expect.poll(() => 'resident-agents:resume' in win.fake.calls.resolve).toBe(true);
    await openGate(win, 0);
    await finishLoads(win);
    await flushAnnounce(win, 'MARK-A117-7');
    expect(await completionSentences(win)).toEqual([]);
  });

  test('134 生存確認の前に見出しが入力待ちになったら見出しで1回読み、確認が届いてもカードで重ねて読まない', async t => {
    const win = fixture(t);
    await mountStatusFake(win, { ...FAKE_LIVE, liveConfirmed: false });
    await setFakePane(win, { displayStatus: 'waiting', label: '入力待ち' });
    await expect.poll(() => waitingCount(win)).toBe(1);
    await flushAnnounce(win, 'MARK-A119-1'); // 文が読み上げ領域へ反映されたあとで、生存確認が届く
    win.fake.mount.applyChanged(FAKE_LIVE);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-status').text()).toBe('- 入力待ち -');
    await flushAnnounce(win, 'MARK-A119-2');
    expect(await waitingCount(win)).toBe(1);
  });

  test('135 カードが先に読んだ入力待ちは見出しで重ねて読まず、入力待ち→処理中→入力待ちは2回読む', async t => {
    const win = fixture(t);
    await mountStatusFake(win, FAKE_LIVE, { visible: false });
    await setFakePane(win, { displayStatus: 'waiting', label: '入力待ち' }); // 隠れていても、カードの状態が入力待ちになったので読む
    await expect.poll(() => waitingCount(win)).toBe(1);
    await setFakePane(win, { visible: true }); // 見えるようになった瞬間は読まない
    await flushAnnounce(win, 'MARK-A119-3');
    expect(await waitingCount(win)).toBe(1);
    await setFakePane(win, { displayStatus: 'running', label: '実行中' });
    await expect.poll(() => win.fake.sentences().filter(text => text === 'Fakeが実行中になりました').length).toBe(1);
    await setFakePane(win, { displayStatus: 'waiting', label: '入力待ち' });
    await expect.poll(() => waitingCount(win)).toBe(2);
    await flushAnnounce(win, 'MARK-A119-4');
    expect(await waitingCount(win)).toBe(2);
  });

  test('136 見えていない間の表示文の変化は読まず、見えるようになったあとの変化から読む。読み直しでは読まない', async t => {
    const win = fixture(t);
    await mountStatusFake(win, FAKE_LIVE, { visible: false });
    await setFakePane(win, { displayStatus: 'running', label: '実行中' });
    await setFakePane(win, { visible: true });
    await flushAnnounce(win, 'MARK-A119-5');
    expect((await sentencesOf(win)).filter(text => text.includes('になりました'))).toEqual([]);
    await setFakePane(win, { displayStatus: 'idle', label: '完了' });
    await expect.poll(() => sentencesOf(win)).toContain('Fakeが完了になりました');
    win.fake.pane.label = '見守り中';
    await win.fake.mount.load(); // 読み直しでは読まない
    await flushAnnounce(win, 'MARK-A119-6');
    expect((await sentencesOf(win)).filter(text => text.includes('になりました'))).toEqual(['Fakeが完了になりました']);
  });

  test('143 完了の読み上げを待つ間に削除の通知が届いたら、読み込みが終わっても読み上げない', async t => {
    const win = fixture(t);
    await mountRunningFake(win);
    await fakeToggle(win).click();
    await expect.poll(() => 'resident-agents:stop' in win.fake.calls.resolve).toBe(true);
    await gateReads(win, 1);
    win.fake.calls.states = [{ id: 'f1', status: 'stopped', termId: null }];
    await startLoad(win);
    await win.fake.calls.resolve['resident-agents:stop']([{ id: 'f1', status: 'stopped', termId: null }]);
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
    await win.fake.mount.applyChanged({ id: 'f1', deleted: true }); // 読み込みの結果にはまだ定義が残っている
    await openGate(win, 0);
    await finishLoads(win);
    await flushAnnounce(win, 'MARK-A124');
    expect(await completionSentences(win)).toEqual([]);
  });

  test('144 読み込みの失敗でカードが無い間も、見出しの状態の変化は読み上げ、カードが戻っても重ねて読まない', async t => {
    const win = fixture(t);
    await mountStatusFake(win, FAKE_LIVE);
    await loadFails(win);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card').count()).toBe(0);
    await setFakePane(win, { displayStatus: 'running', label: '実行中' });
    await expect.poll(() => sentenceCount(win, 'Fakeが実行中になりました')).toBe(1);
    await setFakePane(win, { displayStatus: 'idle', label: '完了' });
    await expect.poll(() => sentenceCount(win, 'Fakeが完了になりました')).toBe(1);
    await loadRecovers(win);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card').count()).toBe(1);
    await setFakePane(win, {});
    await flushAnnounce(win, 'MARK-A125-1');
    expect([await sentenceCount(win, 'Fakeが実行中になりました'), await sentenceCount(win, 'Fakeが完了になりました')]).toEqual([1, 1]);
  });

  test('145 読み込みの失敗中に入力待ちになっても1回だけ読み、カードが戻っても重ねて読まない', async t => {
    const win = fixture(t);
    await mountStatusFake(win, FAKE_LIVE);
    await loadFails(win);
    await setFakePane(win, { displayStatus: 'waiting', label: '入力待ち' });
    await expect.poll(() => waitingCount(win)).toBe(1);
    await loadRecovers(win);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-status').text()).toBe('- 入力待ち -');
    await setFakePane(win, {});
    await flushAnnounce(win, 'MARK-A125-2');
    expect(await waitingCount(win)).toBe(1);
  });

  for (const [id, title, changes, expected] of [
    [88, '非表示中の入力待ちはカードだけで一度伝える', [
      { visible: false, displayStatus: 'waiting', label: '入力待ち' }, { visible: true },
    ], ['入力待ち']],
    [129, '見出しとカードの変化を順に伝え、再表示では繰り返さない', [
      { displayStatus: 'running', label: '実行中' }, { label: '完了' }, { label: '見守り中' },
      { displayStatus: 'idle', label: '' }, { displayStatus: 'waiting', label: '入力待ち' },
      { displayStatus: 'idle', label: '' }, { visible: false }, { visible: true },
    ], ['実行中', '完了', '見守り中', '入力待ち']],
    [137, 'ブラウザで覆われた間の変化は読まず、再表示後の変化だけ読む', [
      { visible: false }, { displayStatus: 'running', label: '実行中' }, { visible: true },
      { displayStatus: 'idle', label: '' }, { displayStatus: 'running', label: '実行中' },
    ], ['実行中']],
  ]) {
    test(`${id} ${title}`, async t => {
      const win = fixture(t);
      await mountStatusFake(win, FAKE_LIVE);
      for (const [index, patch] of changes.entries()) {
        await setFakePane(win, patch);
        await flushAnnounce(win, 'MARK-' + index);
        if (id === 137 && index < 4) expect(win.fake.sentences().filter(x => x.startsWith('Fake'))).toEqual([]);
      }
      expect(win.fake.sentences().filter(x => x.startsWith('Fake'))).toEqual(expected.map(label => `Fakeが${label}になりました`));
    });
  }
});

// IPC 受信時の古い状態（idle）と新しい注記（done）の組を途中で描画しない。
test('138 terminal:title は状態を再計算してから一度だけ通知する', async t => {
  const win = fixture(t);
  await mountStatusFake(win, FAKE_LIVE);
  const source = require('node:fs').readFileSync(require.resolve('../renderer/app'), 'utf8');
  const handler = source.match(/^VKIpc.on\('terminal:title',[\s\S]*?^\}\);/m)[0];
  const { getStatusPresentation, resolvePaneNote } = require('../renderer/statusPresentation');
  const pane = { termId: 't9', displayStatus: 'idle', externalWaiting: true };
  const labels = [];
  const updatePaneStatus = () => {
    const { label } = getStatusPresentation(pane.displayStatus, pane.apiPaneNote);
    labels.push(label);
    setFakePane(win, { displayStatus: pane.displayStatus, label });
  };
  let onTitle;
  require('node:vm').runInNewContext(handler, {
    VKIpc: { on: (_, fn) => { onTitle = fn; } },
    terminals: { old: pane }, resolvePaneNote, updatePaneTitle() {}, updatePaneStatus,
    recomputeStatus() {
      if (!pane.externalWaiting) return false;
      pane.displayStatus = 'waiting';
      updatePaneStatus();
      return true;
    },
  });
  onTitle('t9', 'Alpha task', null, null, null, null, { provided: true, value: 'done' });
  await flushAnnounce(win, 'MARK');
  expect(pane.apiPaneNote).toBe('done');
  expect(labels).toEqual(['入力待ち']);
  expect(win.fake.sentences()).toEqual(['Fakeが入力待ちになりました', 'MARK']);
});

// 役割は通常起動でも操作できない起動でもカードに出さない。
for (const supported of [true, false]) {
  test(`役割を非表示にする（起動・停止可能: ${supported}）`, async t => {
    const win = fixture(t);
    await mountFakeSidebar(win, { supported, agents: [{ id: 'f1', name: 'Fake', role: '担当役割' }], state: { id: 'f1', status: 'stopped' }, pane: {} });
    expect(win.locator('.resident-card-sub').hidden()).toBe(true);
    expect(win.locator('.resident-card').text()).not.toContain('担当役割');
  });
}

// #744（A174）: 停止を待つ間に定義を保存し、最初の停止の失敗がやり直しへ引き継がれた（応答の行に stopSuperseded）ときは、状態の通知だけで案内する。
describe('A174: やり直しへ引き継がれた停止', () => {
  const superseded = state => [{ id: 'f1', stopped: true, ...state, stopSuperseded: true }];
  async function pendingStop(win) {
    await mountRunningFake(win);
    await fakeToggle(win).click();
    await apply(win, { status: 'running', stopped: true, termId: 't9' });
  }
  const respond = async (win, state) => {
    win.fake.calls.resolve['resident-agents:stop'](superseded(state));
    await expect.poll(() => win.fake.mount.isOperating('f1')).toBe(false);
  };
  const failureHidden = win => win.locator('#fake-sidebar-root .resident-card-failure').hidden();
  const failed = { status: 'error', stopped: true, termId: 't9', reason: 'stop-failed', error: STOP_FAILED_TEXT };
  const done = { status: 'stopped', stopped: true, termId: null };

  test('応答が先: 失敗を表示も読み上げもせず、やり直しで止まったら一度だけ「停止しました」', async t => {
    const win = fixture(t);
    await pendingStop(win);
    await respond(win, { status: 'running', termId: 't9' });
    expect(failureHidden(win)).toBe(true);
    await flushAnnounce(win, 'MARK-S1');
    expect(await stopFailedSentences(win)).toEqual([]);
    expect(stoppedCount(win)).toBe(0);
    await apply(win, done);
    await apply(win, done);
    await flushAnnounce(win, 'MARK-S1B');
    expect(stoppedCount(win)).toBe(1);
  });

  test('応答が先: やり直しも失敗したら、状態の理由の文だけで案内する', async t => {
    const win = fixture(t);
    await pendingStop(win);
    await respond(win, { status: 'running', termId: 't9' });
    await apply(win, failed);
    await expect.poll(() => win.locator('#fake-sidebar-root .resident-card-sub').text()).toBe(STOP_FAILED_TEXT);
    expect(failureHidden(win)).toBe(true);
    await flushAnnounce(win, 'MARK-S2');
    expect(await stopFailedSentences(win)).toEqual(['Fakeを停止できませんでした']);
  });

  test('応答の行が停止中でペインが残る形（内容を変えた保存）でも、失敗を出さず、止まったら一度だけ「停止しました」', async t => {
    const win = fixture(t);
    await pendingStop(win);
    await respond(win, { status: 'stopped', termId: 't9' });
    expect(failureHidden(win)).toBe(true);
    await flushAnnounce(win, 'MARK-S1C');
    expect(await stopFailedSentences(win)).toEqual([]);
    expect(stoppedCount(win)).toBe(0);
    await apply(win, done);
    await flushAnnounce(win, 'MARK-S1D');
    expect(stoppedCount(win)).toBe(1);
  });

  test('やり直しの成功の通知が応答より先でも、「停止しました」は一度だけ', async t => {
    const win = fixture(t);
    await pendingStop(win);
    await apply(win, done);
    await respond(win, done);
    await apply(win, done);
    await flushAnnounce(win, 'MARK-S3');
    expect(stoppedCount(win)).toBe(1);
    expect(await stopFailedSentences(win)).toEqual([]);
    expect(failureHidden(win)).toBe(true);
  });

  test('やり直しの失敗の通知が応答より先でも、案内は状態の理由の文の1回だけ', async t => {
    const win = fixture(t);
    await pendingStop(win);
    await apply(win, failed);
    await respond(win, failed);
    expect(failureHidden(win)).toBe(true);
    await flushAnnounce(win, 'MARK-S4');
    expect(await stopFailedSentences(win)).toEqual(['Fakeを停止できませんでした']);
  });

  test('応答のあとに再開・削除されたら、あとの停止の完了を読み上げない', async t => {
    const win = fixture(t);
    await pendingStop(win);
    await respond(win, { status: 'running', termId: 't9' });
    await apply(win, { status: 'starting', stopped: false, termId: 't9' });
    await apply(win, done);
    await flushAnnounce(win, 'MARK-S5');
    expect(stoppedCount(win)).toBe(0);
    const second = fixture(t);
    await pendingStop(second);
    await respond(second, { status: 'running', termId: 't9' });
    await apply(second, { ...done, deleted: true });
    await apply(second, done);
    await flushAnnounce(second, 'MARK-S6');
    expect(stoppedCount(second)).toBe(0);
  });

  test('応答より先に再開・削除が届いていたら、失敗も「停止しました」も出さない', async t => {
    const win = fixture(t);
    await pendingStop(win);
    const resumed = { status: 'starting', stopped: false, termId: 't9' };
    await apply(win, resumed);
    await respond(win, resumed);
    expect(failureHidden(win)).toBe(true);
    await apply(win, done);
    await flushAnnounce(win, 'MARK-S7');
    expect(stoppedCount(win)).toBe(0);
    expect(await stopFailedSentences(win)).toEqual([]);
    const second = fixture(t);
    await pendingStop(second);
    await apply(second, { ...done, deleted: true });
    second.fake.calls.resolve['resident-agents:stop']([]);
    await expect.poll(() => second.fake.mount.isOperating('f1')).toBe(false);
    await flushAnnounce(second, 'MARK-S8');
    expect(stoppedCount(second)).toBe(0);
    expect(await stopFailedSentences(second)).toEqual([]);
  });
});
