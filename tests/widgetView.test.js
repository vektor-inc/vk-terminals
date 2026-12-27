'use strict';

// 宣言的ウィジェットの共有 DOM レンダラ（renderer/widgetView.js）の単体テスト。
// jsdom を持たないため、renderer が使う DOM API の部分集合だけを実装した最小スタブで検証する。
// 重点: textContent のみで描画（innerHTML 禁止）・tone フォールバック・URL 二段防御・
//       担当者フィルタ適用・staleness による空文言抑止・コマンド発行と確認ダイアログ。

const test = require('node:test');
const assert = require('node:assert/strict');

const contract = require('../utils/widgetContract');
const { createTaskWidgetView, DEFAULT_STRINGS } = require('../renderer/widgetView');

// ── 最小 DOM スタブ ──────────────────────────────────────────────────────────
class FakeClassList {
  constructor() { this._set = new Set(); }
  add(c) { this._set.add(c); }
  remove(c) { this._set.delete(c); }
  toggle(c, on) { const v = on === undefined ? !this._set.has(c) : on; if (v) this._set.add(c); else this._set.delete(c); return v; }
  contains(c) { return this._set.has(c); }
}

class FakeElement {
  constructor(tag, ownerDocument) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = ownerDocument || null;
    this.children = [];
    this.dataset = {};
    this.attributes = {};
    this.listeners = {};
    this.classList = new FakeClassList();
    this.parentNode = null;
    this._text = '';
    this._className = '';
    this._id = '';
    this.value = undefined;
    this.disabled = false;
    this.selected = false;
    this.href = undefined;
    this.title = undefined;
    this.draggable = undefined;
  }

  // innerHTML は使ってはいけない契約。使われたら即失敗させる。
  set innerHTML(_v) { throw new Error('innerHTML must not be used (security contract violation)'); }
  get innerHTML() { return undefined; }

  // 実 DOM 同様、className と classList を同期させる（レンダラは className 代入で class を付ける）。
  set className(v) {
    this._className = String(v == null ? '' : v);
    this.classList._set = new Set(this._className.split(/\s+/).filter(Boolean));
  }
  get className() { return this._className; }

  set id(v) {
    this._id = String(v == null ? '' : v);
    if (this._id) this.attributes.id = this._id;
    else delete this.attributes.id;
  }
  get id() { return this._id; }

  get childNodes() { return this.children; }
  get firstChild() { return this.children[0] || null; }

  appendChild(node) { node.parentNode = this; this.children.push(node); return node; }
  removeChild(node) {
    const i = this.children.indexOf(node);
    if (i >= 0) { this.children.splice(i, 1); detachFocusIfRemoved(node); }
    return node;
  }
  replaceChildren() {
    const nodes = Array.prototype.slice.call(arguments);
    const removed = this.children;
    this.children = [];
    removed.forEach((n) => detachFocusIfRemoved(n));
    nodes.forEach((n) => this.appendChild(n));
  }

  setAttribute(k, v) { this.attributes[k] = String(v); if (k === 'id') this._id = String(v); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; }
  removeAttribute(k) { delete this.attributes[k]; }

  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  // 実ブラウザ同様、ネイティブ disabled な要素には focus() が効かない（aria-disabled は効く）。
  // これを無視すると、disabled な編集ボタンへのフォーカス復帰が「成功したように見えて実は
  // body へ落ちる」不具合（issue #406 差し戻し: 植草 FAIL／安藤 MEDIUM）をテストで検出できない。
  focus() { if (this.disabled) return; if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  // テスト用: イベントを発火する。extra で key 等の追加プロパティ（Escape 判定など）を渡せる。
  dispatch(type, extra) {
    const ev = Object.assign({ preventDefault() {}, stopPropagation() {} }, extra || {});
    (this.listeners[type] || []).forEach((fn) => fn(ev));
  }

  set textContent(v) {
    // 実 DOM 同様、既存子を消してテキストノード 1 個にする。
    this.children = [];
    if (v !== '' && v !== null && v !== undefined) {
      const tn = new FakeTextNode(String(v));
      tn.parentNode = this;
      this.children.push(tn);
    }
    this._text = String(v == null ? '' : v);
  }
  get textContent() {
    if (this.children.length) return this.children.map((c) => c.textContent).join('');
    return this._text;
  }

  get options() { return this.children.filter((c) => c.tagName === 'OPTION'); }

  // 深さ優先で条件に合う最初の要素を返す簡易 querySelector（tag/class/dataset のみ対応）。
  querySelectorAll(predicate) {
    const out = [];
    const walk = (node) => {
      node.children.forEach((c) => { if (c instanceof FakeElement) { if (predicate(c)) out.push(c); walk(c); } });
    };
    walk(this);
    return out;
  }

  // 実 DOM の Node.contains 相当（自分自身も含む）。widgetView.js の captureFocusKey が
  // 「フォーカス中の要素が groupsEl 配下か」を判定するのに使う（issue #406 差し戻し: 安藤 MEDIUM）。
  contains(node) {
    if (node === this) return true;
    return this.children.some((child) => child instanceof FakeElement && child.contains(node));
  }
}

// フォーカス中の要素（の祖先を含む）が DOM から外れたら、実ブラウザ同様 activeElement を
// 手放す（body が無ければ null）。これが無いと removeChild/replaceChildren で古い要素を
// 消しても doc.activeElement が古い（もう画面上に無い）要素を指したままになり、フォーカス
// 喪失の不具合（issue #406 差し戻し: 安藤 MEDIUM）をテストで検出できない。
function detachFocusIfRemoved(node) {
  const doc = node && node.ownerDocument;
  if (!doc || !doc.activeElement) return;
  if (node === doc.activeElement || (node instanceof FakeElement && node.contains(doc.activeElement))) {
    doc.activeElement = doc.body || null;
  }
}

class FakeTextNode {
  constructor(text) { this.tagName = '#text'; this._text = text; this.children = []; }
  get textContent() { return this._text; }
}

function makeDoc() {
  // body は持たない最小スタブ（この harness に body 概念は無い）。フォーカス中の要素が
  // DOM から外れたときは null へ落ちる（実ブラウザの「body が無ければ null」相当）。
  const doc = { activeElement: null, body: null };
  doc.createElement = (tag) => new FakeElement(tag, doc);
  doc.createTextNode = (text) => new FakeTextNode(text);
  // アイコン（svg / use）用。名前空間は記録だけして、通常の要素と同じスタブで扱う。
  doc.createElementNS = (ns, tag) => { const node = new FakeElement(tag, doc); node.namespaceURI = ns; return node; };
  return doc;
}

// テスト用のサニタイズ済みウィジェットを組む（contract.sanitizeWidget を通す）。
function sanitized(rawGroups, extra) {
  return contract.sanitizeWidget(Object.assign({
    schemaVersion: 1,
    kind: 'task-list',
    lang: 'ja',
    updatedAt: '2026-07-21T00:00:00.000Z',
    viewer: 'me',
    staleThresholdMs: 120000,
    emptyText: 'タスクはありません',
    groups: rawGroups,
  }, extra || {}));
}

function makeView(deps) {
  const doc = makeDoc();
  const groupsEl = doc.createElement('div');
  const view = createTaskWidgetView(Object.assign({
    doc,
    groupsEl,
    contract,
    isSafeExternalUrl: () => true,
    openUrl: () => {},
    sendCommand: async () => ({ ok: true }),
    confirm: () => true,
    getFilterMode: () => 'all',
    requestRerender: () => {},
    pendingTimeoutMs: 30000,
  }, deps || {}));
  return { doc, groupsEl, view };
}

// ── テスト ───────────────────────────────────────────────────────────────────

test('render: ステータスバッジを各カードの先頭へ prepend し、グループ見出しは描画しない', () => {
  const widget = sanitized([
    { id: 'in-progress', label: '実行中', tone: 'progress', items: [
      { id: '1', title: 'タスクA', editable: false, badges: [{ label: '高', tone: 'danger' }, { label: '直列', tone: 'zzz' }] },
    ] },
  ]);
  const { groupsEl, view } = makeView();
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  assert.equal(groupsEl.querySelectorAll((el) => el.classList.contains('task-list-group')).length, 1);
  assert.equal(groupsEl.querySelectorAll((el) => el.classList.contains('task-list-group-head')).length, 0);
  assert.equal(groupsEl.querySelectorAll((el) => el.classList.contains('widget-group-label')).length, 0);

  const badges = groupsEl.querySelectorAll((el) => el.classList.contains('widget-badge'));
  assert.deepEqual(badges.map((badge) => badge.textContent), ['実行中', '高', '直列']);
  assert.deepEqual(badges.map((badge) => badge.dataset.tone), ['progress', 'danger', 'neutral']);
  // 未知 tone は neutral へフォールバック。
  assert.equal(badges[2].dataset.tone, 'neutral');
});

test('render: 状態バッジはアイテムの statusTone があればその色、無ければグループの tone。見出しの色は変わらない', () => {
  const widget = sanitized([
    { id: 'ready', label: '実行待ち', tone: 'info', items: [
      { id: '1', title: 'A', editable: false, statusTone: 'danger' },
      { id: '2', title: 'B', editable: false, statusTone: 'zzz' },
      { id: '3', title: 'C', editable: false, statusTone: 7 },
      { id: '4', title: 'D', editable: false },
    ] },
  ]);
  const { groupsEl, view } = makeView();
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  const badges = groupsEl.querySelectorAll((el) => el.classList.contains('widget-badge'));
  assert.deepEqual(badges.map((badge) => badge.textContent), ['実行待ち', '実行待ち', '実行待ち', '実行待ち']);
  assert.deepEqual(badges.map((badge) => badge.dataset.tone), ['danger', 'info', 'info', 'info']);
  const sections = groupsEl.querySelectorAll((el) => el.classList.contains('task-list-group'));
  assert.equal(sections.length, 1);
  assert.equal(sections[0].dataset.tone, 'info');
});

test('render: 状態バッジの文言はアイテムの statusLabel があればそれ、無ければグループの見出し', () => {
  // statusLabel の上限（20 文字）に収まる長さの HTML 断片。
  const evil = '<img src=x onerror>';
  const widget = sanitized([
    { id: 'ready', label: '実行待ち', tone: 'info', items: [
      { id: '1', title: 'A', editable: false, statusLabel: '見守り中' },
      { id: '2', title: 'B', editable: false, statusLabel: '' },
      { id: '3', title: 'C', editable: false, statusLabel: 7 },
      { id: '4', title: 'D', editable: false },
      { id: '5', title: 'E', editable: false, statusLabel: evil },
    ] },
  ]);
  const { groupsEl, view } = makeView();
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  const badges = groupsEl.querySelectorAll((el) => el.classList.contains('widget-badge'));
  assert.deepEqual(badges.map((badge) => badge.textContent), ['見守り中', '実行待ち', '実行待ち', '実行待ち', evil]);
  // 文字列は textContent で入り、要素化されない。
  assert.equal(badges[4].children.length, 1);
  assert.equal(badges[4].children[0].tagName, '#text');
});

test('render: 文字列は textContent で描画され、HTML として解釈されない（XSS 防御）', () => {
  const evil = '<img src=x onerror=alert(1)>';
  const widget = sanitized([
    { id: 'g', label: 'G', tone: 'info', items: [{ id: '1', title: evil, editable: false }] },
  ]);
  const { groupsEl, view } = makeView();
  // innerHTML を使うと FakeElement が throw する。throw せず描画できることが契約遵守の証左。
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  const titleEl = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-title'))[0];
  // 生文字列がそのままテキストとして入る（要素化されない）。
  assert.equal(titleEl.textContent, evil);
  assert.equal(titleEl.children.length, 1);
  assert.equal(titleEl.children[0].tagName, '#text');
});

test('render: isSafeExternalUrl が false のリンクは描画しない（二段防御）', () => {
  const widget = sanitized([
    { id: 'g', label: 'G', tone: 'info', items: [{ id: '1', title: 't', editable: false, links: [
      { rel: 'queue', url: 'https://blocked.example/issues/1', label: 'queue' },
      { rel: 'pr', url: 'https://ok.example/pr/1', label: 'pr' },
    ] }] },
  ]);
  const { groupsEl, view } = makeView({
    isSafeExternalUrl: (url) => url.indexOf('blocked') === -1,
  });
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  const links = groupsEl.querySelectorAll((el) => el.classList.contains('widget-link'));
  assert.equal(links.length, 1);
  assert.equal(links[0].dataset.rel, 'pr');
});

test('render: rel="queue" のリンクチップは非表示にし、rel="pr" は描画する', () => {
  const widget = sanitized([
    { id: 'g', label: 'G', tone: 'info', items: [{ id: '1', title: 't', editable: false, links: [
      { rel: 'queue', url: 'https://example.com/issues/1', label: 'Issue' },
      { rel: 'pr', url: 'https://example.com/pull/1', label: 'PR' },
    ] }] },
  ]);
  const { groupsEl, view } = makeView();
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  const links = groupsEl.querySelectorAll((el) => el.classList.contains('widget-link'));
  assert.equal(links.length, 1);
  assert.equal(links[0].dataset.rel, 'pr');
  assert.equal(links[0].textContent, 'PR⁠↗');
});

test('render: queue URL があるタイトルは開き先選択へ渡し、PR リンクは外部ブラウザのまま', () => {
  const queueUrl = 'https://github.com/vektor-inc/vk-orchestrator/issues/301';
  const opened = [];
  const titleChoices = [];
  const safeChecked = [];
  const widget = sanitized([
    { id: 'in-progress', label: '実行中', tone: 'progress', items: [{ id: '301', title: '宣言ウィジェットの実行中タスク', editable: false, links: [
      { rel: 'queue', url: queueUrl, label: 'issue #301' },
      { rel: 'pr', url: 'https://github.com/vektor-inc/vk-orchestrator/pull/301', label: 'PR #301' },
    ] }] },
  ]);
  const { groupsEl, view } = makeView({
    isSafeExternalUrl: (url) => { safeChecked.push(url); return true; },
    openUrl: (url) => { opened.push(url); },
    openTitleUrl: (url, event, origin) => { titleChoices.push({ url, event, origin }); },
  });
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  const title = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-title'))[0];
  assert.equal(title.tagName, 'A');
  assert.equal(title.getAttribute('role'), 'link');
  assert.equal(title.getAttribute('aria-label'), '宣言ウィジェットの実行中タスク（開き先を選ぶ）');
  assert.equal(title.title, `宣言ウィジェットの実行中タスク\n${queueUrl}`);
  assert.equal(title.textContent, '宣言ウィジェットの実行中タスク⁠↗');

  const click = { clientX: 20, clientY: 30 };
  title.dispatch('click', click);
  const prLink = groupsEl.querySelectorAll((el) => el.classList.contains('widget-link'))[0];
  prLink.dispatch('click');
  assert.equal(opened.length, 1);
  assert.equal(opened[0], 'https://github.com/vektor-inc/vk-orchestrator/pull/301');
  assert.equal(titleChoices.length, 1);
  assert.equal(titleChoices[0].url, queueUrl);
  assert.equal(titleChoices[0].origin, title);
  assert.equal(titleChoices[0].event.clientX, 20);
  assert.ok(safeChecked.includes(queueUrl));
});

test('render: queue URL が無いタイトルはプレーンテキストのまま描画する', () => {
  const widget = sanitized([
    { id: 'ready', label: '実行待ち', tone: 'info', items: [{ id: '401', title: 'ローカルモードのタスク', editable: false, links: [
      { rel: 'pr', url: 'https://example.com/pull/401', label: 'PR #401' },
    ] }] },
  ], { viewer: null });
  const { groupsEl, view } = makeView();
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  const title = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-title'))[0];
  assert.equal(title.tagName, 'DIV');
  assert.equal(title.getAttribute('role'), null);
  assert.equal(title.textContent, 'ローカルモードのタスク');
});

test('render: 担当者フィルタ（self）は viewer のアイテムだけを描画する', () => {
  const widget = sanitized([
    { id: 'g', label: 'G', tone: 'info', items: [
      { id: '1', title: 'mine', editable: false, assignee: 'me', links: [{ rel: 'queue', url: 'https://x/issues/1', label: 'q' }] },
      { id: '2', title: 'theirs', editable: false, assignee: 'you', links: [{ rel: 'queue', url: 'https://x/issues/2', label: 'q' }] },
    ] },
  ]);
  const { groupsEl, view } = makeView({ getFilterMode: () => 'self' });
  const info = view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  assert.equal(info.githubMode, true);
  assert.equal(info.filterEnabled, true);
  assert.equal(info.filterMode, 'self');
  assert.equal(info.visibleItems, 1);
  const titles = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-title-text')).map((el) => el.textContent);
  assert.deepEqual(titles, ['mine']);
});

test('render: 表示 0 件かつ非 stale は空文言、stale のときは空文言を出さない', () => {
  const widget = sanitized([]);
  // 非 stale。
  const a = makeView();
  const infoFresh = a.view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  assert.equal(infoFresh.stale, false);
  const emptyFresh = a.groupsEl.querySelectorAll((el) => el.classList.contains('task-list-empty'));
  assert.equal(emptyFresh.length, 1);
  assert.equal(emptyFresh[0].textContent, 'タスクはありません');

  // stale（updatedAt から閾値超過）。
  const b = makeView();
  const infoStale = b.view.render(widget, { now: Date.parse('2026-07-21T01:00:00.000Z') });
  assert.equal(infoStale.stale, true);
  assert.equal(b.groupsEl.querySelectorAll((el) => el.classList.contains('task-list-empty')).length, 0);
});

function editableWidgetWithControls(overrides) {
  const item = Object.assign({
    id: '10',
    title: 'T',
    editable: true,
    badges: [{ label: '中', tone: 'neutral' }, { label: '並列', tone: 'info' }],
    controls: [
      { type: 'select', field: 'status', label: 'ステータス', ariaLabel: 'ステータス', current: 'ready', options: [
        { value: 'ready', label: '実行待ち' },
        { value: 'in-progress', label: '実行中', command: { action: 'set-status', taskId: '10', to: 'in-progress', expected: 'ready' } },
        { value: 'awaiting-approval', label: '承認待ち', command: { action: 'set-status', taskId: '10', to: 'awaiting-approval', expected: 'ready' },
          confirm: { title: '承認待ちにしますか？', body: '確認が必要です' } },
      ] },
      { type: 'select', field: 'priority', label: '優先度', current: 'medium', options: [
        { value: 'medium', label: '中' },
        { value: 'high', label: '高', command: { action: 'set-priority', taskId: '10', to: 'high', expected: 'medium' } },
      ] },
      { type: 'select', field: 'sequential', label: '実行方式', current: 'parallel', options: [
        { value: 'parallel', label: '並列' },
        { value: 'sequential', label: '直列', command: { action: 'set-sequential', taskId: '10', to: 'sequential', expected: 'parallel' } },
      ] },
    ],
  }, overrides || {});
  return sanitized([{ id: 'ready', label: '実行待ち', tone: 'info', items: [item] }]);
}

test('render: editable アイテムは既定で select を畳み、編集ボタンだけを描画する', () => {
  const widget = editableWidgetWithControls();
  const { groupsEl, view } = makeView();
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  assert.equal(groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').length, 0);
  assert.equal(groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-panel')).length, 0);
  const editButton = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0];
  assert.equal(editButton.tagName, 'BUTTON');
  // 編集ボタンは歯車アイコンだけ（文字は持たない）。移行の手がかりにツールチップへ「編集」を出す（issue #622）。
  assert.equal(editButton.textContent, '');
  assert.equal(editButton.title, '編集');
  const icon = editButton.children[0];
  assert.equal(icon.tagName, 'SVG');
  assert.equal(icon.getAttribute('aria-hidden'), 'true');
  assert.equal(icon.children[0].getAttribute('href'), 'icons/ui.svg#settings');
  assert.equal(editButton.getAttribute('aria-expanded'), 'false');
  assert.equal(editButton.getAttribute('aria-label'), '「T」を編集');
});

test('render: 編集ボタン click 後の再描画でパネル・キャンセル・保存が現れ、hasOpenEditor が true', () => {
  const widget = editableWidgetWithControls();
  const { groupsEl, view } = makeView();
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0].dispatch('click');
  assert.equal(view.hasOpenEditor(), true);
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  assert.equal(groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').length, 3);
  const panel = groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-panel'))[0];
  const editButton = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0];
  assert.equal(editButton.getAttribute('aria-expanded'), 'true');
  assert.equal(editButton.getAttribute('aria-controls'), panel.getAttribute('id'));
  assert.equal(groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-cancel'))[0].textContent, 'キャンセル');
  assert.equal(groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-save'))[0].textContent, '保存');
});

test('render: 編集ボタンの aria-label は、保存中だけ「保存中のため操作できません」を付記する', async () => {
  const widget = editableWidgetWithControls({ title: 'サンプルタスク' });
  const { groupsEl, view } = makeView({ sendCommand: async () => ({ ok: true }) });
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  // 保存前: 通常のラベルのまま。
  let editButton = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0];
  assert.equal(editButton.getAttribute('aria-label'), '「サンプルタスク」を編集');

  editButton.dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  const status = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'status');
  status.value = 'in-progress';
  status.dispatch('change');
  groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-save'))[0].dispatch('click');
  await Promise.resolve();
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  // 保存中: 操作できないことを aria-label にも明記する（issue #406 差し戻し: 植草 低）。
  editButton = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0];
  assert.equal(editButton.getAttribute('aria-label'), '「サンプルタスク」を編集（保存中のため操作できません）');
  assert.equal(editButton.getAttribute('aria-disabled'), 'true');

  // 反映が確認され保存が終わると、通常のラベルへ戻る。
  const updatedWidget = editableWidgetWithControls({
    title: 'サンプルタスク',
    controls: [
      { type: 'select', field: 'status', label: 'ステータス', current: 'in-progress', options: [
        { value: 'ready', label: '実行待ち', command: { action: 'set-status', taskId: '10', to: 'ready', expected: 'in-progress' } },
        { value: 'in-progress', label: '実行中' },
      ] },
    ],
  });
  view.render(updatedWidget, { now: Date.parse('2026-07-21T00:00:11.000Z') });
  editButton = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0];
  assert.equal(editButton.getAttribute('aria-label'), '「サンプルタスク」を編集');
  assert.equal(editButton.getAttribute('aria-disabled'), null);
});

test('render: select 変更は下書きだけ更新し、保存時に apply-batch を 1 回だけ送る', async () => {
  const widget = sanitized([
    { id: 'ready', label: '実行待ち', tone: 'info', items: [{
      id: '10', title: 'T', editable: true,
      controls: [
        { type: 'select', field: 'status', label: 'ステータス', ariaLabel: 'ステータス', current: 'ready', options: [
          { value: 'ready', label: '実行待ち' },
          { value: 'in-progress', label: '実行中', command: { action: 'set-status', taskId: '10', to: 'in-progress', expected: 'ready' } },
        ] },
        { type: 'select', field: 'priority', label: '優先度', current: 'medium', options: [
          { value: 'medium', label: '中' },
          { value: 'high', label: '高', command: { action: 'set-priority', taskId: '10', to: 'high', expected: 'medium' } },
        ] },
      ],
    }] },
  ]);
  const sent = [];
  let rerenders = 0;
  const { groupsEl, view } = makeView({
    sendCommand: async (cmd) => { sent.push(cmd); return { ok: true }; },
    requestRerender: () => { rerenders += 1; },
    // 反映待ちタイマー（1段目・2段目とも）がテストプロセスを長く生かさないよう短くする。
    pendingTimeoutMs: 40,
    pendingErrorTimeoutMs: 40,
  });
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  const save = groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-save'))[0];
  assert.equal(save.disabled, true);

  const selects = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT');
  selects.find((el) => el.dataset.field === 'status').value = 'in-progress';
  selects.find((el) => el.dataset.field === 'status').dispatch('change');
  assert.equal(sent.length, 0);
  assert.equal(save.disabled, false);

  save.dispatch('click');
  await Promise.resolve();

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    action: 'apply-batch',
    taskId: '10',
    ops: [{ action: 'set-status', to: 'in-progress', expected: 'ready' }],
  });
  assert.equal(view.hasPending(), true);
  assert.ok(rerenders >= 1);

  // 反映待ちのタイムアウトを発火させてタイマーを片付ける（プロセスを 30 秒生かさない）。
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(view.hasPending(), false);
});

test('render: 保存後の widget 更新で current が追いつくと pending を消してパネルを畳む', async () => {
  const widget = editableWidgetWithControls();
  const updatedWidget = editableWidgetWithControls({
    controls: [
      { type: 'select', field: 'status', label: 'ステータス', current: 'in-progress', options: [
        { value: 'ready', label: '実行待ち', command: { action: 'set-status', taskId: '10', to: 'ready', expected: 'in-progress' } },
        { value: 'in-progress', label: '実行中' },
      ] },
    ],
  });
  const { doc, groupsEl, view } = makeView({
    sendCommand: async () => ({ ok: true }),
    pendingTimeoutMs: 30000,
  });
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  const status = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'status');
  status.value = 'in-progress';
  status.dispatch('change');
  groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-save'))[0].dispatch('click');
  await Promise.resolve();
  assert.equal(view.hasPending(), true);

  view.render(updatedWidget, { now: Date.parse('2026-07-21T00:00:11.000Z') });
  assert.equal(view.hasPending(), false);
  assert.equal(view.hasOpenEditor(), false);
  assert.equal(groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-panel')).length, 0);
  const editButton = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0];
  assert.equal(doc.activeElement, editButton);
});

// ── 反映待ちの2段階タイムアウト（issue #406）───────────────────────────────
// vk-orchestrator 側の反映は 30〜55 秒かかることがあり、旧実装は 1 段のタイムアウト
// （既定 30 秒）で pending・savingTasks を消して timeoutError を出していたため、再試行で
// apply-batch が二重送信されていた。1段目は表示切り替えのみに留め、2段目（既定 5 分）で
// 初めて pending・savingTasks を消してエラーにする。

test('render: 1段目のタイムアウトを過ぎてから widget の current が追いついた場合、エラーにならず保存完了になる', async () => {
  const widget = editableWidgetWithControls();
  const updatedWidget = editableWidgetWithControls({
    controls: [
      { type: 'select', field: 'status', label: 'ステータス', current: 'in-progress', options: [
        { value: 'ready', label: '実行待ち', command: { action: 'set-status', taskId: '10', to: 'ready', expected: 'in-progress' } },
        { value: 'in-progress', label: '実行中' },
      ] },
    ],
  });
  const { doc, groupsEl, view } = makeView({
    sendCommand: async () => ({ ok: true }),
    // 1段目（警告）だけ短くし、2段目（エラー）は既定のまま長く保つ。反映が追いつく前に
    // 2段目が誤って発火しないことを確認する意図。
    pendingTimeoutMs: 40,
  });
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  const status = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'status');
  status.value = 'in-progress';
  status.dispatch('change');
  groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-save'))[0].dispatch('click');
  await Promise.resolve();
  assert.equal(view.hasPending(), true);

  // 1段目のタイムアウト（pendingTimeoutMs）を過ぎるまで待つ。
  await new Promise((resolve) => setTimeout(resolve, 60));

  // widget の current が追いついた状態で再描画する。従来はここまでに timeoutError が出て
  // pending・savingTasks が消え、再試行できる状態になっていた（issue #406 の不具合）。
  view.render(updatedWidget, { now: Date.parse('2026-07-21T00:00:11.000Z') });
  assert.equal(view.hasPending(), false);
  assert.equal(view.hasOpenEditor(), false);
  assert.equal(groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-panel')).length, 0);
  assert.equal(groupsEl.querySelectorAll((el) => el.classList.contains('task-item-action-error')).length, 0);
  const editButton = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0];
  assert.equal(doc.activeElement, editButton);
});

test('render: 1段目のタイムアウトを過ぎると「時間がかかっています」表示に切り替わり、エラーは出ず、保存・編集ボタンは無効のまま（二重送信されない）', async () => {
  const widget = editableWidgetWithControls();
  const sent = [];
  const { groupsEl, view } = makeView({
    sendCommand: async (cmd) => { sent.push(cmd); return { ok: true }; },
    pendingTimeoutMs: 40,
  });
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  const status = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'status');
  status.value = 'in-progress';
  status.dispatch('change');
  groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-save'))[0].dispatch('click');
  await Promise.resolve();
  assert.equal(sent.length, 1);

  // 1段目のタイムアウトを過ぎるまで待つ。
  await new Promise((resolve) => setTimeout(resolve, 60));
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  assert.equal(view.hasPending(), true);
  assert.equal(groupsEl.querySelectorAll((el) => el.classList.contains('task-item-action-error')).length, 0);
  const pendingEl = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-pending'))[0];
  assert.equal(pendingEl.textContent, DEFAULT_STRINGS.savingPendingSlow);
  assert.equal(pendingEl.dataset.state, 'slow');

  const save = groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-save'))[0];
  assert.equal(save.disabled, true);
  const editButton = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0];
  // ネイティブ disabled ではなく aria-disabled にする（フォーカス復帰を効かせるため。
  // issue #406 差し戻し: 植草 FAIL／安藤 MEDIUM）。見た目は無効のまま、操作はクリック
  // ハンドラ側の savingTasks チェックで止める。
  assert.equal(editButton.disabled, false);
  assert.equal(editButton.getAttribute('aria-disabled'), 'true');

  // 保存ボタンを再度押しても savingTasks による無効化で二重送信されない。
  save.dispatch('click');
  await Promise.resolve();
  assert.equal(sent.length, 1);

  // 編集ボタンは aria-disabled のみで実際にはクリックできてしまうが、クリックハンドラと
  // openEditor 側の savingTasks ガードで無視される（issue #406 差し戻し: 安藤 LOW）。
  editButton.dispatch('click');
  assert.equal(view.hasOpenEditor(), true);

  // widget の current を追いつかせて後始末する（2段目タイマーを残したままにしない）。
  const updatedWidget = editableWidgetWithControls({
    controls: [
      { type: 'select', field: 'status', label: 'ステータス', current: 'in-progress', options: [
        { value: 'ready', label: '実行待ち', command: { action: 'set-status', taskId: '10', to: 'ready', expected: 'in-progress' } },
        { value: 'in-progress', label: '実行中' },
      ] },
    ],
  });
  view.render(updatedWidget, { now: Date.parse('2026-07-21T00:00:11.000Z') });
  assert.equal(view.hasPending(), false);
});

test('render: 2段目のタイムアウトを過ぎると timeoutError が表示され、保存ボタンが再び押せる', async () => {
  const widget = editableWidgetWithControls();
  const sent = [];
  const { groupsEl, view } = makeView({
    sendCommand: async (cmd) => { sent.push(cmd); return { ok: true }; },
    pendingTimeoutMs: 20,
    pendingErrorTimeoutMs: 50,
  });
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  const status = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'status');
  status.value = 'in-progress';
  status.dispatch('change');
  groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-save'))[0].dispatch('click');
  await Promise.resolve();
  assert.equal(sent.length, 1);

  // 2段目のタイムアウト（pendingErrorTimeoutMs）を過ぎるまで待つ。
  await new Promise((resolve) => setTimeout(resolve, 90));
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  assert.equal(view.hasPending(), false);
  assert.equal(groupsEl.querySelectorAll((el) => el.classList.contains('task-item-pending')).length, 0);
  const error = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-action-error'))[0];
  assert.equal(error.getAttribute('role'), 'alert');
  assert.equal(error.textContent, DEFAULT_STRINGS.timeoutError);
  assert.equal(view.hasOpenEditor(), true);

  const save = groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-save'))[0];
  assert.equal(save.disabled, false);

  // 保存ボタンが再び押せる（再試行できる）ことを確認する。
  save.dispatch('click');
  await Promise.resolve();
  assert.equal(sent.length, 2);

  // 再試行分の反映待ちタイマーを片付ける（widget の current を追いつかせて自然に消す）。
  const updatedWidget = editableWidgetWithControls({
    controls: [
      { type: 'select', field: 'status', label: 'ステータス', current: 'in-progress', options: [
        { value: 'ready', label: '実行待ち', command: { action: 'set-status', taskId: '10', to: 'ready', expected: 'in-progress' } },
        { value: 'in-progress', label: '実行中' },
      ] },
    ],
  });
  view.render(updatedWidget, { now: Date.parse('2026-07-21T00:00:11.000Z') });
  assert.equal(view.hasPending(), false);
});

// ── 保存中にパネルを閉じられる（issue #406 植草 UX レビュー指摘）─────────────
// 送信成功後も savingTasks が反映確認（または2段目のエラー）まで残り続けるため、旧実装は
// パネルを閉じられず、キャンセルも他タスクの編集ボタンも押せず「アプリが固まったように見える」
// 状態が最大5分続いた。保存中はキャンセルボタンを「閉じる」として働かせ、確認なしでパネルだけ
// 閉じられるようにする。pending・savingTasks・タイマーは維持し、自タスクの編集ボタンだけ無効の
// ままにして二重送信を防ぐ。他タスクの編集ボタンは押せるようにする。

function twoEditableTasksWidget(overrides) {
  const aCurrent = (overrides && overrides.a && overrides.a.current) || 'ready';
  const aOptions = aCurrent === 'ready'
    ? [
      { value: 'ready', label: '実行待ち' },
      { value: 'in-progress', label: '実行中', command: { action: 'set-status', taskId: '10', to: 'in-progress', expected: 'ready' } },
    ]
    : [
      { value: 'ready', label: '実行待ち', command: { action: 'set-status', taskId: '10', to: 'ready', expected: 'in-progress' } },
      { value: 'in-progress', label: '実行中' },
    ];
  return sanitized([
    { id: 'ready', label: '実行待ち', tone: 'info', items: [
      { id: '10', title: 'タスクA', editable: true,
        controls: [{ type: 'select', field: 'status', label: 'ステータス', current: aCurrent, options: aOptions }] },
      { id: '20', title: 'タスクB', editable: true,
        controls: [{ type: 'select', field: 'status', label: 'ステータス', current: 'ready', options: [
          { value: 'ready', label: '実行待ち' },
          { value: 'in-progress', label: '実行中', command: { action: 'set-status', taskId: '20', to: 'in-progress', expected: 'ready' } },
        ] }] },
    ] },
  ]);
}

// タスクA（id '10'）の編集を開き、status を in-progress にして保存する（送信のみ。await は呼び出し側）。
function openAndSaveTaskA(groupsEl, view, widget) {
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  const status = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'status');
  status.value = 'in-progress';
  status.dispatch('change');
  groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-save'))[0].dispatch('click');
}

test('render: 保存中はキャンセルが「閉じる」として働き、確認なしでパネルだけ閉じる。pending・savingTasks は維持し、他タスクの編集ボタンは押せる', async () => {
  const widget = twoEditableTasksWidget();
  const sent = [];
  const confirms = [];
  const { doc, groupsEl, view } = makeView({
    sendCommand: async (cmd) => { sent.push(cmd); return { ok: true }; },
    confirm: (text) => { confirms.push(text); return true; },
  });
  openAndSaveTaskA(groupsEl, view, widget);
  await Promise.resolve();
  assert.equal(sent.length, 1);
  assert.equal(view.hasPending(), true);
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  const cancel = groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-cancel'))[0];
  assert.equal(cancel.textContent, '閉じる');
  assert.equal(cancel.disabled, false);
  cancel.dispatch('click');

  // 下書き破棄の確認ダイアログは出ない（変更は送信済みのため）。
  assert.equal(confirms.length, 0);
  assert.equal(view.hasOpenEditor(), false);
  // pending・savingTasks は維持されている（表示はパネル外のカード下に出続ける）。
  assert.equal(view.hasPending(), true);

  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  assert.equal(groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-panel')).length, 0);
  const pendingEl = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-pending'))[0];
  assert.equal(pendingEl.textContent, DEFAULT_STRINGS.savingPending);

  const editButtons = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'));
  // タスクA（保存中）自身は見た目のみ無効（aria-disabled）。ネイティブ disabled にすると
  // pendingFocus によるフォーカス復帰が実ブラウザでは効かず body へ落ちる
  // （issue #406 差し戻し: 植草 FAIL／安藤 MEDIUM）。
  assert.equal(editButtons[0].disabled, false);
  assert.equal(editButtons[0].getAttribute('aria-disabled'), 'true');
  assert.equal(editButtons[1].disabled, false); // タスクB は押せる。
  assert.equal(editButtons[1].getAttribute('aria-disabled'), null);

  // 「閉じる」で閉じたあと、フォーカスはタスクA の編集ボタンに戻る（body へ落ちない）。
  assert.equal(doc.activeElement, editButtons[0]);

  // タスクA の編集ボタンは見た目こそクリックできるが、クリックハンドラと openEditor 側の
  // savingTasks ガードで無視され、二重送信・二重オープンにはならない（安藤 LOW）。
  editButtons[0].dispatch('click');
  assert.equal(view.hasOpenEditor(), false);
  assert.equal(sent.length, 1);

  // 後始末: widget の current を追いつかせて pending を解消する。
  const updatedWidget = twoEditableTasksWidget({ a: { current: 'in-progress' } });
  view.render(updatedWidget, { now: Date.parse('2026-07-21T00:00:11.000Z') });
  assert.equal(view.hasPending(), false);
});

test('render: 保存中のパネルを開いたまま他タスクの編集ボタンを押すと、保存中パネルを閉じてから新しいパネルを開く', async () => {
  const widget = twoEditableTasksWidget();
  const sent = [];
  const { groupsEl, view } = makeView({
    sendCommand: async (cmd) => { sent.push(cmd); return { ok: true }; },
  });
  openAndSaveTaskA(groupsEl, view, widget);
  await Promise.resolve();
  assert.equal(view.hasPending(), true);
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  // タスクB の編集ボタンを押す（タスクA は保存中のまま）。
  const editButtons = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'));
  editButtons[1].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  // タスクA のパネルは畳まれ、タスクB のパネルだけが開いている。
  const panels = groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-panel'));
  assert.equal(panels.length, 1);
  assert.equal(panels[0].getAttribute('id'), 'task-edit-panel-20');
  assert.equal(view.hasOpenEditor(), true);

  // タスクA の pending・savingTasks は維持されたまま（二重送信されない）。
  assert.equal(view.hasPending(), true);
  assert.equal(sent.length, 1);

  const updatedWidget = twoEditableTasksWidget({ a: { current: 'in-progress' } });
  view.render(updatedWidget, { now: Date.parse('2026-07-21T00:00:11.000Z') });
  assert.equal(view.hasPending(), false);
});

test('render: 保存中に Escape を押しても確認なしでパネルだけ閉じ、フォーカスは編集ボタンに戻る（body へ落ちない）', async () => {
  const widget = twoEditableTasksWidget();
  const { doc, groupsEl, view } = makeView({
    sendCommand: async () => ({ ok: true }),
    confirm: () => { throw new Error('保存中の Escape で confirm は呼ばれないはず'); },
  });
  openAndSaveTaskA(groupsEl, view, widget);
  await Promise.resolve();
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  const panel = groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-panel'))[0];
  panel.dispatch('keydown', { key: 'Escape' });

  assert.equal(view.hasOpenEditor(), false);
  assert.equal(view.hasPending(), true);

  // 保存中のまま（編集ボタンが aria-disabled の状態のまま）再描画し、フォーカスが
  // タスクA の編集ボタンへ戻ることを確認する。ネイティブ disabled のままだと実ブラウザでは
  // focus() が効かず body へ落ちる（issue #406 差し戻し: 植草 FAIL／安藤 MEDIUM）。
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  const editButtons = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'));
  assert.equal(doc.activeElement, editButtons[0]);

  const updatedWidget = twoEditableTasksWidget({ a: { current: 'in-progress' } });
  view.render(updatedWidget, { now: Date.parse('2026-07-21T00:00:11.000Z') });
  assert.equal(view.hasPending(), false);
});

test('render: 保存中に閉じたタスクの反映が確認されても、別タスクを編集中ならそのパネル・フォーカスを奪わない', async () => {
  const widget = twoEditableTasksWidget();
  const { groupsEl, view } = makeView({
    sendCommand: async () => ({ ok: true }),
  });
  openAndSaveTaskA(groupsEl, view, widget);
  await Promise.resolve();
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  // タスクA を保存中のまま閉じる。
  groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-cancel'))[0].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  // タスクB の編集を開く。
  const editButtons = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'));
  editButtons[1].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  assert.equal(view.hasOpenEditor(), true);
  const panelBBefore = groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-panel'))[0];
  assert.equal(panelBBefore.getAttribute('id'), 'task-edit-panel-20');

  // タスクA の反映が確認された状態で再描画する。
  const updatedWidget = twoEditableTasksWidget({ a: { current: 'in-progress' } });
  view.render(updatedWidget, { now: Date.parse('2026-07-21T00:00:11.000Z') });

  assert.equal(view.hasPending(), false);
  // タスクB のパネルはそのまま開いたまま（フォーカス・パネルを奪われていない）。
  assert.equal(view.hasOpenEditor(), true);
  const panels = groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-panel'));
  assert.equal(panels.length, 1);
  assert.equal(panels[0].getAttribute('id'), 'task-edit-panel-20');
});

// ── 安藤レビュー指摘（MEDIUM）: 反映待ち中に別タスクを編集していると、
//    背景の再描画（groupsEl.replaceChildren() での作り直し）でフォーカスが失われる ──────
//
// render() は毎回 groupsEl を作り直すため、フォーカス中の要素が消えると実ブラウザでは
// フォーカスが body へ落ちる。反映待ちのタスクがあっても別タスクの編集を開始できる
// （issue #406）ようになったことで、1段目タイマー（scheduleWarnTimeout）の requestRerender、
// および widgets:update 起因の再描画のたびに、別タスクの編集パネル内で操作中の要素
// （select・保存ボタン等）からフォーカスが外れていた。

test('render: 1段目タイマー（scheduleWarnTimeout）の requestRerender による再描画でも、別タスクの編集パネルの select フォーカスを保持する', async () => {
  const widget = twoEditableTasksWidget();
  let viewRef;
  const { doc, groupsEl, view } = makeView({
    sendCommand: async () => ({ ok: true }),
    pendingTimeoutMs: 30,
    pendingErrorTimeoutMs: 5000,
    // アプリ側（app.js／mobile.js）と同じく、requestRerender は実際に再描画を行う。
    requestRerender: () => viewRef.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') }),
  });
  viewRef = view;

  // タスクA（'10'）を編集して保存する（反映待ちになる。1段目タイマーが pendingTimeoutMs 後に発火）。
  openAndSaveTaskA(groupsEl, view, widget);
  await Promise.resolve();
  assert.equal(view.hasPending(), true);

  // タスクB（'20'）の編集を開く。openEditor の pendingFocus によりパネルの最初の control
  // （B の select）へ自動でフォーカスが移る。
  const editButtons = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'));
  editButtons[1].dispatch('click');
  const selectBBefore = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT')
    .find((el) => el.dataset.taskId === '20' && el.dataset.field === 'status');
  assert.equal(doc.activeElement, selectBBefore);

  // 1段目タイマー（pendingTimeoutMs=30ms）が発火し、内部の requestRerender() 経由で
  // render() が呼ばれる（テストコードから明示的に render() を呼ばない点が本来のバグ経路）。
  await new Promise((resolve) => setTimeout(resolve, 60));

  // タスクA は「時間がかかっています」表示へ切り替わっている（1段目通過の確認）。
  const pendingEl = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-pending'))[0];
  assert.equal(pendingEl.dataset.state, 'slow');

  // タスクB のパネルは開いたままで、同じ select（作り直された新しい DOM ノード）へ
  // フォーカスが戻っている（body へ落ちていない）。
  assert.equal(view.hasOpenEditor(), true);
  const selectBAfter = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT')
    .find((el) => el.dataset.taskId === '20' && el.dataset.field === 'status');
  assert.ok(selectBAfter);
  assert.notEqual(selectBAfter, selectBBefore); // DOM は作り直されている。
  assert.equal(doc.activeElement, selectBAfter);

  // 後始末: 2段目タイムアウトでプロセスを生かし続けない。
  const updatedWidget = twoEditableTasksWidget({ a: { current: 'in-progress' } });
  viewRef.render(updatedWidget, { now: Date.parse('2026-07-21T00:00:11.000Z') });
  assert.equal(view.hasPending(), false);
});

test('render: widgets:update 起因の再描画でも、別タスクの編集パネルの保存ボタンのフォーカスを保持する', async () => {
  const widget = twoEditableTasksWidget();
  const { doc, groupsEl, view } = makeView({
    sendCommand: async () => ({ ok: true }),
  });

  // タスクA（'10'）を編集して保存する（反映待ちになる）。
  openAndSaveTaskA(groupsEl, view, widget);
  await Promise.resolve();
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  assert.equal(view.hasPending(), true);

  // タスクB（'20'）の編集を開く。
  const editButtons = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'));
  editButtons[1].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  // B の select を変更して dirty にし、保存ボタンを有効化してからフォーカスする
  // （disabled な要素は実ブラウザ同様 focus() が効かないため）。
  const selectB = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT')
    .find((el) => el.dataset.taskId === '20' && el.dataset.field === 'status');
  selectB.value = 'in-progress';
  selectB.dispatch('change');
  const saveBBefore = groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-save'))[0];
  assert.equal(saveBBefore.disabled, false);
  saveBBefore.focus();
  assert.equal(doc.activeElement, saveBBefore);

  // widgets:update 起因の再描画を模す（orchestrator からの新しいペイロードで再描画。
  // タスクA の反映内容は変わっていない＝ pending は継続）。
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.500Z') });

  // B のパネルは開いたままで、同じ保存ボタン（作り直された新しい DOM ノード）へ
  // フォーカスが戻っている。
  assert.equal(view.hasOpenEditor(), true);
  const saveBAfter = groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-save'))[0];
  assert.ok(saveBAfter);
  assert.notEqual(saveBAfter, saveBBefore);
  assert.equal(doc.activeElement, saveBAfter);

  // 後始末。
  const updatedWidget = twoEditableTasksWidget({ a: { current: 'in-progress' } });
  view.render(updatedWidget, { now: Date.parse('2026-07-21T00:00:11.000Z') });
  assert.equal(view.hasPending(), false);
});

test('render: pendingFocus が設定されている場合は、直前にキャプチャしたフォーカスより優先される（保存中パネルを閉じると編集ボタンへ戻る）', async () => {
  const widget = twoEditableTasksWidget();
  let viewRef;
  const { doc, groupsEl, view } = makeView({
    sendCommand: async () => ({ ok: true }),
    // ぶら下がったタイマーでプロセスを長く生かさない（後始末を待たずアサーションで
    // 失敗してもテストプロセスが 30 秒／5 分の実タイマーで止まらないようにする）。
    pendingTimeoutMs: 30,
    pendingErrorTimeoutMs: 60,
    // アプリ側と同じく requestRerender は実際に再描画を行う（pendingFocus は openEditor /
    // closeEditorWhileSaving が requestRerender 経由の render() 内で適用される）。
    requestRerender: () => viewRef.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') }),
  });
  viewRef = view;

  // タスクA を編集して保存する（反映待ちになる。select は保存中は disabled になりフォーカス
  // できないため、閉じるボタン（常に disabled にならない）へ明示的にフォーカスしてから押す）。
  openAndSaveTaskA(groupsEl, view, widget);
  await Promise.resolve();
  const cancelBeforeClose = groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-cancel'))[0];
  cancelBeforeClose.focus();
  assert.equal(doc.activeElement, cancelBeforeClose);

  // 保存中のまま「閉じる」を押す。closeEditorWhileSaving が pendingFocus を
  // { type: 'edit-button', taskId: '10' } に設定してから requestRerender() を呼ぶ。
  // その時点の capturedFocusKey（A の閉じるボタン）はパネルが畳まれたことで再構築後に
  // 存在しなくなるが、それ以前に pendingFocus が優先され編集ボタンへ戻る。
  cancelBeforeClose.dispatch('click');

  assert.equal(view.hasOpenEditor(), false);
  const editButtonA = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0];
  assert.equal(doc.activeElement, editButtonA);

  // 後始末。
  const updatedWidget = twoEditableTasksWidget({ a: { current: 'in-progress' } });
  viewRef.render(updatedWidget, { now: Date.parse('2026-07-21T00:00:11.000Z') });
  assert.equal(view.hasPending(), false);
});

// ── 安藤レビュー指摘（LOW）: slow 表示の固定と2段目タイマーの再検証 ──────────

test('render: 1段目通過後に一部の項目だけ反映されても「時間がかかっています」表示のままで、2段目のタイムアウトだけが延長される', async () => {
  const widget = editableWidgetWithControls();
  const { groupsEl, view } = makeView({
    sendCommand: async () => ({ ok: true }),
    pendingTimeoutMs: 30,
    pendingErrorTimeoutMs: 80,
  });
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  const status = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'status');
  status.value = 'in-progress';
  status.dispatch('change');
  const priority = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'priority');
  priority.value = 'high';
  priority.dispatch('change');
  groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-save'))[0].dispatch('click');
  await Promise.resolve();

  // 1段目（30ms）を過ぎるまで待ち、slow 表示になることを確認する。
  await new Promise((resolve) => setTimeout(resolve, 50));
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  let pendingEl = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-pending'))[0];
  assert.equal(pendingEl.dataset.state, 'slow');

  // status だけ反映された状態（priority は未反映）で再描画する＝部分反映。
  const partialWidget = editableWidgetWithControls({
    controls: [
      { type: 'select', field: 'status', label: 'ステータス', current: 'in-progress', options: [
        { value: 'ready', label: '実行待ち', command: { action: 'set-status', taskId: '10', to: 'ready', expected: 'in-progress' } },
        { value: 'in-progress', label: '実行中' },
      ] },
      { type: 'select', field: 'priority', label: '優先度', current: 'medium', options: [
        { value: 'medium', label: '中' },
        { value: 'high', label: '高', command: { action: 'set-priority', taskId: '10', to: 'high', expected: 'medium' } },
      ] },
    ],
  });
  view.render(partialWidget, { now: Date.parse('2026-07-21T00:00:10.500Z') });

  // 部分反映のあとも slow 表示のままで、pending は継続している（priority が残っている）。
  assert.equal(view.hasPending(), true);
  pendingEl = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-pending'))[0];
  assert.equal(pendingEl.dataset.state, 'slow');
  assert.equal(pendingEl.textContent, DEFAULT_STRINGS.savingPendingSlow);
  assert.equal(groupsEl.querySelectorAll((el) => el.classList.contains('task-item-action-error')).length, 0);

  // 元の2段目タイムアウト（保存から80ms後）を過ぎても、部分反映で延長されているためまだエラーにならない。
  await new Promise((resolve) => setTimeout(resolve, 50));
  view.render(partialWidget, { now: Date.parse('2026-07-21T00:00:10.500Z') });
  assert.equal(view.hasPending(), true);
  assert.equal(groupsEl.querySelectorAll((el) => el.classList.contains('task-item-action-error')).length, 0);

  // 延長後の2段目タイムアウトを過ぎるとエラーになる。
  await new Promise((resolve) => setTimeout(resolve, 60));
  view.render(partialWidget, { now: Date.parse('2026-07-21T00:00:10.500Z') });
  assert.equal(view.hasPending(), false);
  const error = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-action-error'))[0];
  assert.equal(error.textContent, DEFAULT_STRINGS.timeoutError);
});

test('render: 保存中に閉じたタスクが完全に消えても savingTasks・drafts を後片付けし、古いタイマーで誤って timeoutError を出さない', async () => {
  const widget = editableWidgetWithControls();
  const { groupsEl, view } = makeView({
    sendCommand: async () => ({ ok: true }),
    pendingTimeoutMs: 20,
    pendingErrorTimeoutMs: 40,
  });
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  const status = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'status');
  status.value = 'in-progress';
  status.dispatch('change');
  groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-save'))[0].dispatch('click');
  await Promise.resolve();
  assert.equal(view.hasPending(), true);

  // 保存中のまま閉じる（editingTaskId が null になり、cleanupEditorForWidget の対象外になる）。
  groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-cancel'))[0].dispatch('click');
  assert.equal(view.hasOpenEditor(), false);

  // 閉じたタスクが、反映確認を待たずにウィジェットから完全に消える（完了・削除等）。
  const emptyWidget = sanitized([]);
  view.render(emptyWidget, { now: Date.parse('2026-07-21T00:00:10.010Z') });
  assert.equal(view.hasPending(), false);

  // 同じ id で、まったく別の（保存していない）タスクが再度現れる。
  const freshWidget = editableWidgetWithControls();
  view.render(freshWidget, { now: Date.parse('2026-07-21T00:00:10.020Z') });

  // 元のタイマー（20ms・40ms）が過ぎても、後片付け済みのため誤って timeoutError にならない。
  await new Promise((resolve) => setTimeout(resolve, 60));
  view.render(freshWidget, { now: Date.parse('2026-07-21T00:00:10.020Z') });
  assert.equal(groupsEl.querySelectorAll((el) => el.classList.contains('task-item-action-error')).length, 0);
  assert.equal(groupsEl.querySelectorAll((el) => el.classList.contains('task-item-pending')).length, 0);
  assert.equal(view.hasPending(), false);

  // savingTasks が引き継がれておらず、編集ボタンが無効なまま固まっていないことも確認する。
  const editButton = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0];
  assert.equal(editButton.disabled, false);
  assert.equal(editButton.getAttribute('aria-disabled'), null);
});

test('render: 保存中に閉じたあと2段目のタイムアウトでエラーになっても、再度開くと下書きの値が残っている（反映前の値に戻らない）', async () => {
  const widget = editableWidgetWithControls();
  const { groupsEl, view } = makeView({
    sendCommand: async () => ({ ok: true }),
    pendingTimeoutMs: 20,
    pendingErrorTimeoutMs: 40,
  });
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  const status = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'status');
  status.value = 'in-progress';
  status.dispatch('change');
  groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-save'))[0].dispatch('click');
  await Promise.resolve();
  assert.equal(view.hasPending(), true);

  // 保存中のまま「閉じる」で閉じる（下書き・pending・savingTasks は維持される）。
  groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-cancel'))[0].dispatch('click');
  assert.equal(view.hasOpenEditor(), false);

  // 2段目のタイムアウトを過ぎ、timeoutError が表示される（「内容は保持しています。
  // 再試行できます」という文言）。
  await new Promise((resolve) => setTimeout(resolve, 60));
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.010Z') });
  assert.equal(view.hasPending(), false);
  const error = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-action-error'))[0];
  assert.equal(error.textContent, DEFAULT_STRINGS.timeoutError);

  // 再試行のため編集を開き直す。旧実装は openEditor が buildDraftFromItem で下書きを
  // 反映前の値へ作り直しており、「内容は保持しています」という文言と食い違っていた
  // （issue #406 差し戻し: 安藤 MEDIUM）。
  groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.010Z') });

  const reopenedStatus = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'status');
  assert.equal(reopenedStatus.value, 'in-progress');
});

test('render: エラー後に開き直すと、保存した項目だけ古い値を残し、外部で変わった項目は最新値になる（触っていない項目まで古い値で送らない）', async () => {
  const widget = editableWidgetWithControls();
  const sent = [];
  const { groupsEl, view } = makeView({
    sendCommand: async (cmd) => { sent.push(cmd); return { ok: true }; },
    pendingTimeoutMs: 20,
    pendingErrorTimeoutMs: 40,
  });
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  // status だけ変更して保存する（savedFields には 'status' だけが記録される）。
  const status = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'status');
  status.value = 'in-progress';
  status.dispatch('change');
  groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-save'))[0].dispatch('click');
  await Promise.resolve();
  assert.equal(sent.length, 1);
  assert.equal(view.hasPending(), true);

  // 保存中のまま「閉じる」で閉じる。
  groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-cancel'))[0].dispatch('click');
  assert.equal(view.hasOpenEditor(), false);

  // 保存待ちの間に、priority が外部（vk-orchestrator 等の別操作）で medium → high へ変わる。
  // status はまだ反映されていない（旧仕様どおり ready のまま）。
  const externalChangeWidget = editableWidgetWithControls({
    controls: [
      { type: 'select', field: 'status', label: 'ステータス', current: 'ready', options: [
        { value: 'ready', label: '実行待ち' },
        { value: 'in-progress', label: '実行中', command: { action: 'set-status', taskId: '10', to: 'in-progress', expected: 'ready' } },
      ] },
      { type: 'select', field: 'priority', label: '優先度', current: 'high', options: [
        { value: 'medium', label: '中', command: { action: 'set-priority', taskId: '10', to: 'medium', expected: 'high' } },
        { value: 'high', label: '高' },
      ] },
      { type: 'select', field: 'sequential', label: '実行方式', current: 'parallel', options: [
        { value: 'parallel', label: '並列' },
        { value: 'sequential', label: '直列', command: { action: 'set-sequential', taskId: '10', to: 'sequential', expected: 'parallel' } },
      ] },
    ],
  });
  view.render(externalChangeWidget, { now: Date.parse('2026-07-21T00:00:10.005Z') });
  assert.equal(view.hasPending(), true); // status はまだ反映されていないので pending は継続。

  // 2段目のタイムアウトを過ぎ、timeoutError になる。
  await new Promise((resolve) => setTimeout(resolve, 60));
  view.render(externalChangeWidget, { now: Date.parse('2026-07-21T00:00:10.010Z') });
  assert.equal(view.hasPending(), false);
  const error = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-action-error'))[0];
  assert.equal(error.textContent, DEFAULT_STRINGS.timeoutError);

  // 再試行のため開き直す。status（保存した項目）は古い値のまま、priority（触っていない項目）は
  // 外部で変わった最新値になる（旧実装は全項目を buildDraftFromItem で作り直すため priority が
  // 古い medium のまま残り、再保存で priority まで送ってしまっていた。issue #406 差し戻し: 安藤 LOW）。
  groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0].dispatch('click');
  view.render(externalChangeWidget, { now: Date.parse('2026-07-21T00:00:10.010Z') });

  const reopenedStatus = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'status');
  const reopenedPriority = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'priority');
  assert.equal(reopenedStatus.value, 'in-progress'); // 保存した項目は古い値のまま残る。
  assert.equal(reopenedPriority.value, 'high'); // 触っていない項目は最新値になる（medium に戻らない）。

  // 再保存しても、送る ops に priority は含まれない（priority の下書きは既に最新値と一致するため）。
  groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-save'))[0].dispatch('click');
  await Promise.resolve();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].ops, [{ action: 'set-status', to: 'in-progress', expected: 'ready' }]);

  // 後始末: widget の current を追いつかせて pending を解消する。
  const updatedWidget = editableWidgetWithControls({
    controls: [
      { type: 'select', field: 'status', label: 'ステータス', current: 'in-progress', options: [
        { value: 'ready', label: '実行待ち', command: { action: 'set-status', taskId: '10', to: 'ready', expected: 'in-progress' } },
        { value: 'in-progress', label: '実行中' },
      ] },
      { type: 'select', field: 'priority', label: '優先度', current: 'high', options: [
        { value: 'medium', label: '中', command: { action: 'set-priority', taskId: '10', to: 'medium', expected: 'high' } },
        { value: 'high', label: '高' },
      ] },
      { type: 'select', field: 'sequential', label: '実行方式', current: 'parallel', options: [
        { value: 'parallel', label: '並列' },
        { value: 'sequential', label: '直列', command: { action: 'set-sequential', taskId: '10', to: 'sequential', expected: 'parallel' } },
      ] },
    ],
  });
  view.render(updatedWidget, { now: Date.parse('2026-07-21T00:00:11.000Z') });
  assert.equal(view.hasPending(), false);
});

test('render: キャンセルで下書きを破棄し畳みに戻る', () => {
  const widget = editableWidgetWithControls();
  const { groupsEl, view } = makeView();
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  const status = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'status');
  status.value = 'in-progress';
  status.dispatch('change');

  groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-cancel'))[0].dispatch('click');
  assert.equal(view.hasOpenEditor(), false);
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  assert.equal(groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').length, 0);
});

test('render: confirm 付き option は保存前に確認し、拒否なら送信しない', async () => {
  const widget = editableWidgetWithControls();
  const sent = [];
  const confirms = [];
  const { groupsEl, view } = makeView({
    sendCommand: async (cmd) => { sent.push(cmd); return { ok: true }; },
    confirm: (text) => { confirms.push(text); return false; },
  });
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  const select = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'status');
  select.value = 'awaiting-approval';
  select.dispatch('change');
  groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-save'))[0].dispatch('click');
  await Promise.resolve();

  assert.equal(confirms.length, 1);
  assert.match(confirms[0], /承認待ちにしますか？/);
  assert.equal(sent.length, 0);
  assert.equal(view.hasPending(), false);
  assert.equal(view.hasOpenEditor(), true);
  assert.equal(select.value, 'awaiting-approval');
});

test('render: 送信失敗時は下書きを保持し、パネルを開いたまま error を表示する', async () => {
  const widget = editableWidgetWithControls();
  const { groupsEl, view } = makeView({
    sendCommand: async () => ({ ok: false, error: 'boom' }),
  });
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  const status = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'status');
  status.value = 'in-progress';
  status.dispatch('change');
  groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-save'))[0].dispatch('click');
  await Promise.resolve();
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  assert.equal(view.hasOpenEditor(), true);
  const kept = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'status');
  assert.equal(kept.value, 'in-progress');
  const error = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-action-error'))[0];
  assert.equal(error.getAttribute('role'), 'alert');
  assert.equal(error.textContent, DEFAULT_STRINGS.sendError);
});

test('render: 無効な選択肢は disabledReason を末尾ラベルと title に反映する', () => {
  const widget = sanitized([
    { id: 'ready', label: '実行待ち', tone: 'info', items: [{
      id: '12', title: 'T', editable: true,
      controls: [{ type: 'select', field: 'status', label: 'ステータス', current: 'ready', options: [
        { value: 'ready', label: '実行待ち' },
        { value: 'done', label: '完了', disabled: true, disabledReason: '直接完了にはできません' },
      ] }],
    }] },
  ]);
  const { groupsEl, view } = makeView();
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  const options = groupsEl.querySelectorAll((el) => el.tagName === 'OPTION');
  const doneOption = options.find((o) => o.value === 'done');
  assert.equal(doneOption.disabled, true);
  assert.equal(doneOption.textContent, '完了（直接完了にはできません）');
  assert.equal(doneOption.title, '直接完了にはできません');
  // 無効理由の無い選択肢はラベルそのまま。
  const readyOption = options.find((o) => o.value === 'ready');
  assert.equal(readyOption.textContent, '実行待ち');
});

// ── section によるグループ化（issue #389）─────────────────────────────────

function openEditPanel(widget) {
  const { doc, groupsEl, view } = makeView();
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  return { doc, groupsEl, view };
}

test('render: 連続する同じ section.id は 1 つの <fieldset> にまとまり、見出しは 1 回だけ描かれる', () => {
  const widget = sanitized([
    { id: 'ready', label: '実行待ち', tone: 'info', items: [{
      id: '10', title: 'T', editable: true,
      controls: [
        { type: 'select', field: 'reviewCoderabbit', label: 'CodeRabbit', current: 'disabled',
          section: { id: 'review', label: 'レビュー' },
          options: [{ value: 'disabled', label: 'しない' }] },
        { type: 'select', field: 'reviewCodeReview', label: 'コードレビュー', current: 'disabled',
          section: { id: 'review', label: 'レビュー' },
          options: [{ value: 'disabled', label: 'しない' }] },
      ],
    }] },
  ]);
  const { groupsEl } = openEditPanel(widget);

  const fieldsets = groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-section'));
  assert.equal(fieldsets.length, 1);
  assert.equal(fieldsets[0].tagName, 'FIELDSET');
  assert.equal(fieldsets[0].getAttribute('disabled'), null);
  const legends = groupsEl.querySelectorAll((el) => el.tagName === 'LEGEND');
  assert.equal(legends.length, 1);
  assert.equal(legends[0].textContent, 'レビュー');
  // 2 個の select が同じ fieldset の配下に入っている。
  const selectsInFieldset = fieldsets[0].querySelectorAll((el) => el.tagName === 'SELECT');
  assert.equal(selectsInFieldset.length, 2);
});

test('render: specModel の宣言は編集パネルに select として描画される', () => {
  const widget = sanitized([
    { id: 'ready', label: '実行待ち', tone: 'info', items: [{
      id: '10', title: 'T', editable: true,
      controls: [
        { type: 'select', field: 'specModel', label: '仕様検討モデル', ariaLabel: '仕様検討モデルを選択', current: 'inherit',
          options: [
            { value: 'inherit', label: '継承' },
            { value: 'high', label: '高', command: { action: 'set-spec-model', taskId: '10', to: 'high', expected: 'inherit' } },
          ] },
      ],
    }] },
  ]);
  const { groupsEl } = openEditPanel(widget);

  const select = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'specModel');
  assert.ok(select);
  assert.equal(select.value, 'inherit');
  assert.equal(select.options.length, 2);
});

test('render: specModel の変更は保存時に set-spec-model のコマンドを送る', async () => {
  const widget = sanitized([
    { id: 'ready', label: '実行待ち', tone: 'info', items: [{
      id: '10', title: 'T', editable: true,
      controls: [
        { type: 'select', field: 'specModel', label: '仕様検討モデル', current: 'inherit',
          options: [
            { value: 'inherit', label: '継承' },
            { value: 'high', label: '高', command: { action: 'set-spec-model', taskId: '10', to: 'high', expected: 'inherit' } },
          ] },
      ],
    }] },
  ]);
  const sent = [];
  const { groupsEl, view } = makeView({
    sendCommand: async (cmd) => { sent.push(cmd); return { ok: true }; },
    // 反映待ちタイマー（1段目・2段目とも）がテストプロセスを長く生かさないよう短くする。
    pendingTimeoutMs: 40,
    pendingErrorTimeoutMs: 40,
  });
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  const select = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'specModel');
  select.value = 'high';
  select.dispatch('change');
  groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-save'))[0].dispatch('click');
  await Promise.resolve();

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    action: 'apply-batch',
    taskId: '10',
    ops: [{ action: 'set-spec-model', to: 'high', expected: 'inherit' }],
  });

  // 反映待ちのタイムアウトを発火させてタイマーを片付ける（プロセスを 30 秒生かさない）。
  await new Promise((resolve) => setTimeout(resolve, 60));
});

test('render: mainEngine の宣言は編集パネルに select として描画され、disabled の選択肢は理由付きで無効になる', () => {
  const widget = sanitized([
    { id: 'ready', label: '実行待ち', tone: 'info', items: [{
      id: '10', title: 'T', editable: true,
      controls: [
        { type: 'select', field: 'mainEngine', label: 'メイン', ariaLabel: 'エージェントエンジン（メイン）を選択', current: 'inherit',
          options: [
            { value: 'inherit', label: '継承' },
            { value: 'claude', label: 'Claude Code', command: { action: 'set-main-engine', taskId: '10', to: 'claude', expected: 'inherit' } },
            { value: 'codex', label: 'Codex', disabled: true, disabledReason: 'Codex は使えません' },
          ] },
      ],
    }] },
  ]);
  const { groupsEl } = openEditPanel(widget);

  const select = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'mainEngine');
  assert.ok(select);
  assert.equal(select.value, 'inherit');
  assert.equal(select.options.length, 3);
  const codex = groupsEl.querySelectorAll((el) => el.tagName === 'OPTION').find((o) => o.value === 'codex');
  assert.equal(codex.disabled, true);
  assert.equal(codex.textContent, 'Codex（Codex は使えません）');
  assert.equal(codex.title, 'Codex は使えません');
});

test('render: mainEngine の変更は保存時に set-main-engine のコマンドを送る', async () => {
  const widget = sanitized([
    { id: 'ready', label: '実行待ち', tone: 'info', items: [{
      id: '10', title: 'T', editable: true,
      controls: [
        { type: 'select', field: 'mainEngine', label: 'メイン', current: 'inherit',
          options: [
            { value: 'inherit', label: '継承' },
            { value: 'claude', label: 'Claude Code', command: { action: 'set-main-engine', taskId: '10', to: 'claude', expected: 'inherit' } },
          ] },
      ],
    }] },
  ]);
  const sent = [];
  const { groupsEl, view } = makeView({
    sendCommand: async (cmd) => { sent.push(cmd); return { ok: true }; },
    // 反映待ちタイマー（1段目・2段目とも）がテストプロセスを長く生かさないよう短くする。
    pendingTimeoutMs: 40,
    pendingErrorTimeoutMs: 40,
  });
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  const select = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'mainEngine');
  select.value = 'claude';
  select.dispatch('change');
  groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-save'))[0].dispatch('click');
  await Promise.resolve();

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    action: 'apply-batch',
    taskId: '10',
    ops: [{ action: 'set-main-engine', to: 'claude', expected: 'inherit' }],
  });

  // 反映待ちのタイムアウトを発火させてタイマーを片付ける（プロセスを 30 秒生かさない）。
  await new Promise((resolve) => setTimeout(resolve, 60));
});

// レビュー欄に UI テスト（reviewE2e）と、渡された場合のみ全件 E2E を持つタスクを開き、skip を選んで保存する。
async function saveReviewE2eSkip({ uiLabel, withFull, field }) {
  const reviewControl = (name, label, action) => ({
    type: 'select', field: name, label, current: 'auto',
    section: { id: 'review', label: 'レビュー' },
    options: [
      { value: 'auto', label: '自動' },
      { value: 'skip', label: 'スキップする', command: { action, taskId: '10', to: 'skip', expected: 'auto' } },
    ],
  });
  const widget = sanitized([{ id: 'ready', label: '実行待ち', tone: 'info', items: [{
    id: '10', title: 'T', editable: true,
    controls: [
      reviewControl('reviewE2e', uiLabel, 'set-review-e2e'),
      ...(withFull ? [reviewControl('reviewE2eFull', '全件 E2E', 'set-review-e2e-full')] : []),
    ],
  }] }]);
  const sent = [];
  const { groupsEl, view } = makeView({
    sendCommand: async (cmd) => { sent.push(cmd); return { ok: true }; },
    pendingTimeoutMs: 40,
    pendingErrorTimeoutMs: 40,
  });
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0].dispatch('click');
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });

  const labels = groupsEl.querySelectorAll((el) => el.classList.contains('widget-control-label')).map((el) => el.textContent);
  const select = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === field);
  select.value = 'skip';
  select.dispatch('change');
  groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-save'))[0].dispatch('click');
  await Promise.resolve();

  // 反映待ちのタイムアウトを発火させてタイマーを片付ける。
  await new Promise((resolve) => setTimeout(resolve, 60));
  return { labels, sent };
}

test('render: 全件 E2E を表示し、選んだ値を set-review-e2e-full の操作として保存する', async () => {
  const { labels, sent } = await saveReviewE2eSkip({ uiLabel: 'UI テスト（麗美）', withFull: true, field: 'reviewE2eFull' });
  assert.deepEqual(labels, ['UI テスト（麗美）', '全件 E2E']);
  assert.deepEqual(sent, [{
    action: 'apply-batch',
    taskId: '10',
    ops: [{ action: 'set-review-e2e-full', to: 'skip', expected: 'auto' }],
  }]);
});

test('render: 全件 E2E を渡さない古い宣言でも従来どおり表示・保存できる', async () => {
  const { labels, sent } = await saveReviewE2eSkip({ uiLabel: 'e2e', withFull: false, field: 'reviewE2e' });
  assert.deepEqual(labels, ['e2e']);
  assert.deepEqual(sent, [{
    action: 'apply-batch',
    taskId: '10',
    ops: [{ action: 'set-review-e2e', to: 'skip', expected: 'auto' }],
  }]);
});

test('render: 同じ section.id でも間に別項目を挟んで再登場した場合は別グループになる', () => {
  const widget = sanitized([
    { id: 'ready', label: '実行待ち', tone: 'info', items: [{
      id: '10', title: 'T', editable: true,
      controls: [
        { type: 'select', field: 'reviewCoderabbit', label: 'CodeRabbit', current: 'disabled',
          section: { id: 'review', label: 'レビュー' },
          options: [{ value: 'disabled', label: 'しない' }] },
        { type: 'select', field: 'automerge', label: '自動マージ', current: 'disabled',
          section: { id: 'automerge', label: '自動マージ' },
          options: [{ value: 'disabled', label: 'しない' }] },
        { type: 'select', field: 'reviewCodeReview', label: 'コードレビュー', current: 'disabled',
          section: { id: 'review', label: 'レビュー' },
          options: [{ value: 'disabled', label: 'しない' }] },
      ],
    }] },
  ]);
  const { groupsEl } = openEditPanel(widget);

  const fieldsets = groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-section'));
  // review → automerge → review は 3 グループ（id が同じでも連続していないため統合しない）。
  assert.equal(fieldsets.length, 3);
  const legends = groupsEl.querySelectorAll((el) => el.tagName === 'LEGEND');
  assert.deepEqual(legends.map((l) => l.textContent), ['レビュー', '自動マージ', 'レビュー']);
  assert.equal(fieldsets[0].querySelectorAll((el) => el.tagName === 'SELECT').length, 1);
  assert.equal(fieldsets[2].querySelectorAll((el) => el.tagName === 'SELECT').length, 1);
});

test('render: 実際の並び（ステータス/優先度/実行方式/自動マージ → 仕様検討 → レビュー）で、レビュー 6 項目の見出しは保たれる（issue #404）', () => {
  const widget = sanitized([
    { id: 'ready', label: '実行待ち', tone: 'info', items: [{
      id: '10', title: 'T', editable: true,
      controls: [
        { type: 'select', field: 'status', label: 'ステータス', current: 'ready',
          options: [{ value: 'ready', label: '実行待ち' }] },
        { type: 'select', field: 'priority', label: '優先度', current: 'medium',
          options: [{ value: 'medium', label: '中' }] },
        { type: 'select', field: 'sequential', label: '実行方式', current: 'parallel',
          options: [{ value: 'parallel', label: '並列' }] },
        { type: 'select', field: 'automerge', label: '自動マージ', current: 'disabled',
          options: [{ value: 'disabled', label: 'しない' }] },
        { type: 'select', field: 'specModel', label: 'モデル', current: 'inherit',
          section: { id: 'spec-model', label: '仕様検討' },
          options: [{ value: 'inherit', label: '継承' }] },
        { type: 'select', field: 'reviewUx', label: 'UX', current: 'auto',
          section: { id: 'review', label: 'レビュー' },
          options: [{ value: 'auto', label: '自動' }] },
        { type: 'select', field: 'reviewSecurity', label: 'セキュリティー', current: 'auto',
          section: { id: 'review', label: 'レビュー' },
          options: [{ value: 'auto', label: '自動' }] },
        { type: 'select', field: 'reviewE2e', label: 'UI テスト（麗美）', current: 'auto',
          section: { id: 'review', label: 'レビュー' },
          options: [{ value: 'auto', label: '自動' }] },
        { type: 'select', field: 'reviewE2eFull', label: '全件 E2E', current: 'auto',
          section: { id: 'review', label: 'レビュー' },
          options: [{ value: 'auto', label: '自動' }] },
        { type: 'select', field: 'reviewCodeReview', label: 'コードレビュー', current: 'disabled',
          section: { id: 'review', label: 'レビュー' },
          options: [{ value: 'disabled', label: 'しない' }] },
        { type: 'select', field: 'reviewCoderabbit', label: 'CodeRabbit', current: 'disabled',
          section: { id: 'review', label: 'レビュー' },
          options: [{ value: 'disabled', label: 'しない' }] },
      ],
    }] },
  ]);
  const { groupsEl } = openEditPanel(widget);

  const fieldsets = groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-section'));
  // 仕様検討・レビューの 2 グループ（section 無しの 4 項目は fieldset を作らない）。
  assert.equal(fieldsets.length, 2);
  const legends = groupsEl.querySelectorAll((el) => el.tagName === 'LEGEND');
  assert.deepEqual(legends.map((l) => l.textContent), ['仕様検討', 'レビュー']);

  // 仕様検討の fieldset には specModel の select が 1 個入る。
  assert.equal(fieldsets[0].querySelectorAll((el) => el.tagName === 'SELECT').length, 1);
  // レビューの fieldset には UX → セキュリティー → UI テスト → 全件 E2E → /code-review → CodeRabbit の 6 個が入る。
  const reviewSelects = fieldsets[1].querySelectorAll((el) => el.tagName === 'SELECT');
  assert.deepEqual(reviewSelects.map((select) => select.dataset.field), [
    'reviewUx', 'reviewSecurity', 'reviewE2e', 'reviewE2eFull', 'reviewCodeReview', 'reviewCoderabbit',
  ]);

  // section 無しの 4 項目（ステータス/優先度/実行方式/自動マージ）は fieldset の外に平坦に並ぶ。
  const controlsContainer = groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-controls'))[0];
  assert.deepEqual(
    controlsContainer.children.map((c) => c.tagName),
    ['LABEL', 'LABEL', 'LABEL', 'LABEL', 'FIELDSET', 'FIELDSET'],
  );
  assert.equal(groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').length, 11);
});

test('render: section 付きと section 無しの項目が混在する場合、無し項目を挟むと前後の同じ section.id は別グループになる', () => {
  const widget = sanitized([
    { id: 'ready', label: '実行待ち', tone: 'info', items: [{
      id: '10', title: 'T', editable: true,
      controls: [
        { type: 'select', field: 'reviewCoderabbit', label: 'CodeRabbit', current: 'disabled',
          section: { id: 'A', label: 'Aラベル' },
          options: [{ value: 'disabled', label: 'しない' }] },
        { type: 'select', field: 'automerge', label: '自動マージ', current: 'disabled',
          options: [{ value: 'disabled', label: 'しない' }] },
        { type: 'select', field: 'reviewCodeReview', label: 'コードレビュー', current: 'disabled',
          section: { id: 'A', label: 'Aラベル' },
          options: [{ value: 'disabled', label: 'しない' }] },
      ],
    }] },
  ]);
  const { groupsEl } = openEditPanel(widget);

  const fieldsets = groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-section'));
  // A → 無し → A は 2 グループ（同じ section.id でも間に無し項目を挟むと統合しない）。
  assert.equal(fieldsets.length, 2);

  const controlsContainer = groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-controls'))[0];
  // DOM 上の並び順は宣言順（A → 無し → A）のまま保たれる。無し項目は <fieldset> の外に平坦なまま置かれる。
  assert.deepEqual(controlsContainer.children.map((c) => c.tagName), ['FIELDSET', 'LABEL', 'FIELDSET']);
  assert.equal(controlsContainer.children[1].classList.contains('widget-control'), true);
  assert.equal(controlsContainer.children[1].parentNode, controlsContainer);

  assert.equal(fieldsets[0].querySelectorAll((el) => el.tagName === 'SELECT').length, 1);
  assert.equal(fieldsets[1].querySelectorAll((el) => el.tagName === 'SELECT').length, 1);
  assert.equal(groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').length, 3);
});

test('render: section を 1 つも持たない宣言では <fieldset> を作らず従来どおり平坦に並ぶ', () => {
  const widget = editableWidgetWithControls();
  const { groupsEl } = openEditPanel(widget);

  const fieldsets = groupsEl.querySelectorAll((el) => el.tagName === 'FIELDSET');
  assert.equal(fieldsets.length, 0);
  assert.equal(groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').length, 3);
});

test('render: section.label が空文字のときは <fieldset> だけ作り <legend> は描かない', () => {
  const widget = sanitized([
    { id: 'ready', label: '実行待ち', tone: 'info', items: [{
      id: '10', title: 'T', editable: true,
      controls: [
        { type: 'select', field: 'status', label: 'ステータス', current: 'ready',
          section: { id: 'grp', label: '' },
          options: [{ value: 'ready', label: '実行待ち' }] },
      ],
    }] },
  ]);
  const { groupsEl } = openEditPanel(widget);

  const fieldsets = groupsEl.querySelectorAll((el) => el.classList.contains('task-edit-section'));
  assert.equal(fieldsets.length, 1);
  const legends = groupsEl.querySelectorAll((el) => el.tagName === 'LEGEND');
  assert.equal(legends.length, 0);
});

test('render: firstControl はグループ化しても、パネル全体で最初の 1 個のまま', () => {
  const widget = sanitized([
    { id: 'ready', label: '実行待ち', tone: 'info', items: [{
      id: '10', title: 'T', editable: true,
      controls: [
        { type: 'select', field: 'status', label: 'ステータス', current: 'ready',
          section: { id: 'a', label: 'A' },
          options: [{ value: 'ready', label: '実行待ち' }] },
        { type: 'select', field: 'priority', label: '優先度', current: 'medium',
          section: { id: 'b', label: 'B' },
          options: [{ value: 'medium', label: '中' }] },
      ],
    }] },
  ]);
  const { doc, groupsEl } = openEditPanel(widget);
  // 開いた直後のフォーカスは「パネル全体で最初の 1 個」（= status の select）でなければならない。
  // グループごとにループを組み直すと各グループ先頭で毎回上書きしてしまうため、
  // 2 つ目のグループ（priority）が最終的に残っていないことを確認する。
  const statusSelect = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'status');
  assert.equal(doc.activeElement, statusSelect);
});

// ── PR リンクの state 別表示（issue #415）────────────────────────────────────
const prBadge = require('../renderer/prBadge');

function renderPrLink(rel, extra) {
  const widget = sanitized([
    { id: 'g', label: 'G', tone: 'info', items: [{ id: '1', title: 't', editable: false, links: [
      Object.assign({ rel, url: 'https://example.com/pull/1', label: 'PR #1' }, extra || {}),
    ] }] },
  ]);
  const { groupsEl, view } = makeView();
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  const link = groupsEl.querySelectorAll((el) => el.classList.contains('widget-link'))[0];
  const icon = link.querySelectorAll((el) => el.classList.contains('widget-link-icon'))[0];
  return { link, icon };
}

const PR_STATE_CASES = [
  { state: 'open', cls: 'is-pr-open', merged: false, opts: { prWaitingMerge: false } },
  { state: 'waiting-merge', cls: 'is-pr-waiting-merge', merged: false, opts: { prWaitingMerge: true } },
  { state: 'merged', cls: 'is-pr-merged', merged: true, opts: {} },
];

for (const c of PR_STATE_CASES) {
  test(`render: rel="pr" の state="${c.state}" は getPrBadgePresentation に合わせた属性になる`, () => {
    const expected = prBadge.getPrBadgePresentation(c.merged, c.opts);
    const { link, icon } = renderPrLink('pr', { state: c.state });
    assert.ok(link.classList.contains('widget-link'));
    assert.ok(link.classList.contains(c.cls));
    // ペイン用のクラス（pane-badge 等）は混ぜない。
    assert.equal(link.classList.contains('pane-badge'), false);
    assert.equal(link.classList.contains('pane-task-title-pr'), false);
    // 可視ラベル「PR #1」を aria-label / title の両方に含める（WCAG 2.5.3 Label in Name）。
    const bare = prBadge.getPrBadgePresentation(c.merged, Object.assign({ external: false }, c.opts)).ariaLabel;
    assert.equal(link.attributes['aria-label'], `${bare}: PR #1（外部ブラウザ）`);
    assert.equal(link.title, `${expected.titleLabel}: PR #1\nhttps://example.com/pull/1`);
    assert.equal(icon.textContent, '⁠' + expected.icon);
    // 可視ラベルは固定（状態で変えない）。
    assert.equal(link.textContent, 'PR #1⁠' + expected.icon);
  });
}

for (const [name, extra] of [['state 無し', {}], ['未知の state', { state: 'closed' }], ['文字列でない state', { state: 1 }]]) {
  test(`render: rel="pr" で ${name} は従来どおりの表示`, () => {
    const { link, icon } = renderPrLink('pr', extra);
    assert.equal(link.className, 'widget-link');
    assert.equal(link.title, 'PR #1\nhttps://example.com/pull/1');
    assert.equal(link.attributes['aria-label'], 'PR #1' + DEFAULT_STRINGS.openExternal);
    assert.equal(icon.textContent, '⁠↗');
  });
}

test('render: PR 以外の rel（queue / target）は state が付いても PR 用の見た目にならない', () => {
  const widget = sanitized([
    { id: 'g', label: 'G', tone: 'info', items: [{ id: '1', title: 't', editable: false, links: [
      { rel: 'queue', url: 'https://example.com/issues/1', label: 'Issue', state: 'merged' },
      { rel: 'target', url: 'https://example.com/t/1', label: 'T', state: 'merged' },
    ] }] },
  ]);
  const { groupsEl, view } = makeView();
  view.render(widget, { now: Date.parse('2026-07-21T00:00:10.000Z') });
  // target は契約上の未知 rel なので描画されず、queue はタイトルリンクになる（チップは出ない）。
  assert.equal(groupsEl.querySelectorAll((el) => el.classList.contains('widget-link')).length, 0);
  const title = groupsEl.querySelectorAll((el) => el.classList.contains('task-item-title'))[0];
  assert.equal(title.className, 'task-item-title task-item-title-link');
  assert.equal(title.title, 't\nhttps://example.com/issues/1');
  assert.equal(groupsEl.querySelectorAll((el) => /is-pr-/.test(el.className)).length, 0);
});

test('render: フィルタ後に親直下へ移し、状態・親バッジ・兄弟順・孫の深さを保つ', () => {
  const widget = sanitized([
    { id: 'ready', label: '実行待ち', tone: 'info', items: [
      { id: 'c2', parentId: 'p', title: '子2', assignee: 'me', links: [{ rel: 'queue', url: 'https://github.com/org/repo/issues/2' }], badges: [{ label: '親 #1' }] },
      { id: 'p', title: '#1 親', assignee: 'me', links: [{ rel: 'queue', url: 'https://github.com/org/repo/issues/1' }] },
      { id: 'other', title: '別', assignee: 'me' },
    ] },
    { id: 'run', label: '実行中', tone: 'progress', items: [
      { id: 'c1', parentId: 'p', title: '子1', assignee: 'me', links: [{ rel: 'queue', url: 'https://github.com/org/repo/issues/3' }], statusLabel: '見守り中', badges: [{ label: '親 #1' }] },
      { id: 'grand', parentId: 'c1', title: '孫', assignee: 'me' },
      { id: 'great', parentId: 'grand', title: '曾孫', assignee: 'me' },
    ] },
  ]);
  const { groupsEl, view } = makeView();
  view.render(widget);
  const cards = groupsEl.querySelectorAll((el) => el.classList.contains('task-item'));
  assert.deepEqual(cards.map((card) => card.dataset.id), ['p', 'c2', 'c1', 'grand', 'great', 'other']);
  assert.deepEqual(cards.map((card) => card.dataset.depth || '0'), ['0', '1', '1', '2', '2', '0']);
  assert.deepEqual(cards[2].querySelectorAll((el) => el.classList.contains('widget-badge')).map((el) => [el.textContent, el.dataset.tone]), [['見守り中', 'progress']]);
  assert.equal(cards[1].textContent.includes('親 #1'), false);
  assert.match(cards[2].textContent, /「#1 親」のサブタスク。状態: 見守り中/);
  assert.equal(cards[3].children[0].textContent, '「子1」のサブタスク。状態: 実行中');
  assert.equal(cards[3].children[1].tagName, 'DIV');
});

test('render: 親不在・不一致・循環・フィルタで消えた親は元のグループに通常表示する', () => {
  const widget = sanitized([
    { id: 'ready', label: '実行待ち', items: [
      { id: 'missing', parentId: 'none', badges: [{ label: '親 #99' }], assignee: 'me', links: [{ rel: 'queue', url: 'https://example.com/issues/1', label: '開く' }] },
      { id: 'a', parentId: 'b', badges: [{ label: '親 #2' }], assignee: 'me' },
      { id: 'b', parentId: 'a', badges: [{ label: '親 #1' }], assignee: 'me' },
      { id: 'hidden-parent', assignee: 'other' },
      { id: 'child', parentId: 'hidden-parent', badges: [{ label: '親 #3' }], assignee: 'me' },
    ] },
  ]);
  const { groupsEl, view } = makeView({ getFilterMode: () => 'self' });
  view.render(widget);
  const cards = groupsEl.querySelectorAll((el) => el.classList.contains('task-item'));
  assert.deepEqual(cards.map((card) => card.dataset.id), ['missing', 'a', 'b', 'child']);
  for (const card of cards) {
    assert.equal(card.dataset.depth, undefined);
    assert.match(card.textContent, /親 #/);
  }
});

test('render: parentId が無い宣言のカード順と DOM 構造は従来どおり', () => {
  const { groupsEl, view } = makeView();
  view.render(sanitized([{ id: 'g', label: '待機', items: [{ id: '1' }, { id: '2' }] }]));
  const list = groupsEl.children[0].children[0];
  assert.equal(list.tagName, 'UL');
  assert.deepEqual(list.children.map((card) => card.dataset.id), ['1', '2']);
  assert.equal(list.children[0].children[0].classList.contains('task-item-title'), true);
});


test('render: 5000件の一直線の親子を全件描画し、集計を保つ', () => {
  // 宣言の一グループ1000件の制限を守って深い連鎖を作る。
  const groups = Array.from({ length: 5 }, (_, g) => ({ id: String(g), label: '待機',
    items: Array.from({ length: 1000 }, (_, i) => {
      const id = g * 1000 + i;
      return { id, parentId: id ? id - 1 : undefined, title: String(id) };
    }),
  }));
  const { groupsEl, view } = makeView();
  const result = view.render(sanitized(groups));
  const cards = groupsEl.querySelectorAll((el) => el.classList.contains('task-item'));
  assert.equal(cards.length, 5000);
  assert.equal(cards[4999].dataset.id, '4999');
  assert.equal(cards[4999].dataset.depth, '2');
  assert.equal(result.visibleItems, 5000);
  assert.equal(result.totalItems, 5000);
});

test('render: 循環へ到達する枝も元の位置に通常表示する', () => {
  const { groupsEl, view } = makeView();
  view.render(sanitized([{ id: 'g', label: '待機', items: [
    { id: 'branch', parentId: 'a' }, { id: 'a', parentId: 'b' }, { id: 'b', parentId: 'a' },
  ] }]));
  const cards = groupsEl.children[0].children[0].children;
  assert.deepEqual(cards.map((card) => card.dataset.id), ['branch', 'a', 'b']);
  assert.ok(cards.every((card) => card.dataset.depth === undefined));
});

test('render: 親タイトルが空なら親名の括弧を含めずサブタスクと状態を説明する', () => {
  for (const title of ['', '  \t\n　', '\u202e\n']) {
    const { groupsEl, view } = makeView();
    view.render(sanitized([{ id: 'g', label: '待機', items: [
      { id: 'parent', title },
      { id: 'child', parentId: 'parent', title: '子', statusLabel: '見守り中' },
    ] }]));
    const child = groupsEl.children[0].children[0].children[1];
    assert.equal(child.children[0].textContent, 'サブタスク。状態: 見守り中');
  }
});

test('render: 子の各操作に安全な親タイトルと状態を関連付け、編集フォーカスと集計を保つ', () => {
  const widget = sanitized([{ id: 'g', label: '待機', items: [
    { id: 12, title: '親\u202e\nタイトル', assignee: 'me' },
    { id: 13, parentId: 12, title: '子', assignee: 'me', editable: true,
      links: [{ rel: 'queue', url: 'https://github.com/org/repo/issues/13' }, { rel: 'pr', url: 'https://example.com' }],
      controls: [{ type: 'select', field: 'status', current: 'ready', options: [{ value: 'ready', label: '待機' }] }] },
    { id: 'hidden', assignee: 'other' },
  ] }]);
  const { groupsEl, view, doc } = makeView({ getFilterMode: () => 'self' });
  const first = view.render(widget);
  const child = () => groupsEl.children[0].children[0].children[1];
  const description = child().children[0];
  assert.equal(description.textContent, '「親タイトル」のサブタスク。状態: 待機');
  const operations = child().querySelectorAll((el) => ['A', 'BUTTON'].includes(el.tagName));
  assert.ok(operations.length >= 3);
  for (const operation of operations) assert.equal(operation.getAttribute('aria-describedby'), description.id);
  const edit = operations.find((el) => el.classList.contains('task-item-edit'));
  edit.focus();
  const second = view.render(widget);
  const restored = child().querySelectorAll((el) => el.classList.contains('task-item-edit'))[0];
  assert.notEqual(restored, edit);
  assert.equal(doc.activeElement, restored);
  assert.notEqual(child().children[0].id, description.id);
  assert.equal(first.visibleItems, 2);
  assert.equal(first.totalItems, 3);
  assert.equal(second.visibleItems, first.visibleItems);
  assert.equal(second.totalItems, first.totalItems);
  // 別ウィジェットにも説明IDを使い回さない。
  const other = makeView();
  other.view.render(widget);
  assert.notEqual(other.groupsEl.children[0].children[0].children[1].children[0].id, child().children[0].id);
});

test('render: 対象issue番号と一致する親バッジだけ除き、照合不能・別番号・別リポジトリを残す', () => {
  const { groupsEl, view } = makeView();
  view.render(sanitized([{ id: 'g', label: '待機', items: [
    { id: 'p', title: '#1 親', links: [{ rel: 'queue', url: 'https://github.com/org/repo/issues/1' }] },
    { id: 'c', parentId: 'p', links: [{ rel: 'queue', url: 'https://github.com/org/repo/issues/2' }], badges: [{ label: '親 #1' }, { label: '親 #99' }] },
    { id: 'other', parentId: 'p', links: [{ rel: 'queue', url: 'https://github.com/org/other/issues/2' }], badges: [{ label: '親 other#1' }] },
    { id: 'unknown-parent', title: '番号不明' },
    { id: 'unknown', parentId: 'unknown-parent', badges: [{ label: '親 #1' }] },
  ] }]));
  const cards = groupsEl.children[0].children[0].children;
  assert.equal(cards[1].textContent.includes('親 #1'), false);
  assert.ok(cards[1].textContent.includes('親 #99'));
  assert.ok(cards[2].textContent.includes('親 other#1'));
  assert.ok(cards[4].textContent.includes('親 #1'));
});

// ── 開始ボタン（startCommand。issue #622）──────────────────────────────────────

const START_NOW = { now: Date.parse('2026-07-21T00:00:10.000Z') };

function startCommandFor(taskId, extra) {
  return Object.assign({
    label: '開始',
    ariaLabel: '「T」を開始',
    title: '承認して、すぐに実行を始めます',
    command: { action: 'start-task', taskId, expected: 'awaiting-approval' },
  }, extra || {});
}

function startableWidget(extra) {
  return editableWidgetWithControls(Object.assign({ startCommand: startCommandFor('10') }, extra || {}));
}

function findByClass(groupsEl, cls) {
  return groupsEl.querySelectorAll((el) => el.classList.contains(cls))[0] || null;
}

test('開始ボタン: startCommand があるときだけ、歯車の左に宣言の文言で描き、2 つを 1 つのまとまりに入れる', () => {
  const { groupsEl, view } = makeView();
  view.render(startableWidget(), START_NOW);

  const actions = findByClass(groupsEl, 'task-item-actions');
  assert.ok(actions);
  assert.deepEqual(actions.children.map((child) => child.className), ['task-item-start', 'task-item-edit']);
  const start = actions.children[0];
  assert.equal(start.tagName, 'BUTTON');
  assert.equal(start.type, 'button');
  assert.equal(start.textContent, '開始');
  assert.equal(start.getAttribute('aria-label'), '「T」を開始');
  assert.equal(start.title, '承認して、すぐに実行を始めます');
  assert.equal(start.getAttribute('aria-disabled'), null);
  assert.equal(start.getAttribute('aria-busy'), 'false');
  assert.equal(start.children[0].children[0].getAttribute('href'), 'icons/ui.svg#play');

  // 宣言が無いタスクには出さない（歯車だけ）。
  const plain = makeView();
  plain.view.render(editableWidgetWithControls(), START_NOW);
  assert.equal(findByClass(plain.groupsEl, 'task-item-start'), null);
  assert.ok(findByClass(plain.groupsEl, 'task-item-edit'));
});

test('開始ボタン: 依頼ファイルが未設定（canSendCommands が false）なら出さない', () => {
  const { groupsEl, view } = makeView({ canSendCommands: () => false });
  view.render(startableWidget(), START_NOW);
  assert.equal(findByClass(groupsEl, 'task-item-start'), null);
  assert.ok(findByClass(groupsEl, 'task-item-edit'));
});

test('開始ボタン: 宣言の文言は textContent で描き、HTML として解釈しない', () => {
  const evil = '<img src=x onerror=alert(1)>';
  const { groupsEl, view } = makeView();
  view.render(startableWidget({ startCommand: startCommandFor('10', { label: evil }) }), START_NOW);
  const label = findByClass(groupsEl, 'task-item-start-label');
  assert.equal(label.textContent, evil);
  assert.equal(label.children[0].tagName, '#text');
});

test('開始ボタン: confirm が無ければ押した時点で start-task を送り、開始中…にして開始と歯車を押せなくする', async () => {
  const sent = [];
  const confirmCalls = [];
  const { groupsEl, view } = makeView({
    sendCommand: async (cmd) => { sent.push(cmd); return { ok: true }; },
    confirmStart: (c) => { confirmCalls.push(c); return true; },
    startTimeoutMs: 1000,
  });
  view.render(startableWidget(), START_NOW);
  findByClass(groupsEl, 'task-item-start').dispatch('click');
  await Promise.resolve();

  assert.equal(confirmCalls.length, 0);
  assert.deepEqual(sent, [{ action: 'start-task', taskId: '10', expected: 'awaiting-approval' }]);
  assert.equal(view.hasStarting(), true);

  // 次の一覧でもまだ startCommand が残っていれば開始中のまま。
  view.render(startableWidget(), START_NOW);
  const start = findByClass(groupsEl, 'task-item-start');
  assert.equal(start.textContent, '開始中…');
  assert.equal(start.getAttribute('aria-busy'), 'true');
  assert.equal(start.getAttribute('aria-disabled'), 'true');
  assert.equal(start.dataset.state, 'starting');
  assert.equal(start.getAttribute('aria-label'), '「T」を開始（開始中…）');
  const edit = findByClass(groupsEl, 'task-item-edit');
  assert.equal(edit.getAttribute('aria-disabled'), 'true');
  assert.equal(edit.getAttribute('aria-label'), '「T」を編集（開始中のため操作できません）');
  assert.equal(edit.title, '編集（開始中のため操作できません）');

  // 開始中は押し直しても二重に送らず、歯車も開かない。
  start.dispatch('click');
  edit.dispatch('click');
  await Promise.resolve();
  assert.equal(sent.length, 1);
  assert.equal(view.hasOpenEditor(), false);

  // startCommand が消えた一覧で開始中を終える（タイマーも片付く）。
  view.render(startableWidget({ startCommand: undefined }), START_NOW);
  assert.equal(view.hasStarting(), false);
  assert.equal(findByClass(groupsEl, 'task-item-start'), null);
  assert.equal(findByClass(groupsEl, 'task-item-edit').getAttribute('aria-disabled'), null);
});

test('開始ボタン: 開始ボタンにフォーカスがあったまま成功したら、同じカードの歯車へフォーカスを移す', async () => {
  const { groupsEl, view, doc } = makeView({ startTimeoutMs: 1000 });
  view.render(startableWidget(), START_NOW);
  const start = findByClass(groupsEl, 'task-item-start');
  start.focus();
  start.dispatch('click');
  await Promise.resolve();
  view.render(startableWidget(), START_NOW);
  // 開始中の描き直しでも、フォーカスは開始ボタンに残る。
  assert.equal(doc.activeElement, findByClass(groupsEl, 'task-item-start'));

  view.render(startableWidget({ startCommand: undefined }), START_NOW);
  assert.equal(doc.activeElement, findByClass(groupsEl, 'task-item-edit'));
});

test('開始ボタン: 状態の名前ではなく startCommand の有無で終える（タスクが一覧から消えても終える）', async () => {
  const { groupsEl, view } = makeView({ startTimeoutMs: 1000 });
  view.render(startableWidget(), START_NOW);
  findByClass(groupsEl, 'task-item-start').dispatch('click');
  await Promise.resolve();
  // 状態コントロールの current が変わっても、startCommand が残る間は開始中のまま。
  const changedStatus = startableWidget();
  changedStatus.groups[0].items[0].controls[0].current = 'in-progress';
  view.render(changedStatus, START_NOW);
  assert.equal(view.hasStarting(), true);
  // タスクごと消えたら終える。
  view.render(sanitized([{ id: 'ready', label: '実行待ち', tone: 'info', items: [] }]), START_NOW);
  assert.equal(view.hasStarting(), false);
});

test('開始ボタン: confirm があるときだけ確認し、キャンセルなら送らない。確定なら送る', async () => {
  const sent = [];
  const confirmCalls = [];
  let answer = false;
  const confirm = { title: 'このタスクを開始しますか？', body: '自動マージがオンです。', confirmLabel: '開始する' };
  const { groupsEl, view } = makeView({
    sendCommand: async (cmd) => { sent.push(cmd); return { ok: true }; },
    confirmStart: async (c) => { confirmCalls.push(c); return answer; },
    startTimeoutMs: 1000,
  });
  const widget = startableWidget({ startCommand: startCommandFor('10', { confirm }) });
  view.render(widget, START_NOW);

  findByClass(groupsEl, 'task-item-start').dispatch('click');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(confirmCalls, [confirm]);
  assert.equal(sent.length, 0);
  assert.equal(view.hasStarting(), false);

  answer = true;
  findByClass(groupsEl, 'task-item-start').dispatch('click');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(confirmCalls.length, 2);
  assert.equal(sent.length, 1);
  assert.equal(view.hasStarting(), true);
  view.render(startableWidget({ startCommand: undefined }), START_NOW);
});

test('開始ボタン: confirmStart を渡さなければ confirm（window.confirm 相当）へ見出しと本文だけを渡す', async () => {
  const texts = [];
  const sent = [];
  const { groupsEl, view } = makeView({
    confirm: (text) => { texts.push(text); return false; },
    sendCommand: async (cmd) => { sent.push(cmd); return { ok: true }; },
  });
  const confirm = { title: 'このタスクを開始しますか？', body: '自動マージがオンです。', confirmLabel: '開始する' };
  view.render(startableWidget({ startCommand: startCommandFor('10', { confirm }) }), START_NOW);
  findByClass(groupsEl, 'task-item-start').dispatch('click');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(texts, ['このタスクを開始しますか？\n\n自動マージがオンです。']);
  assert.equal(sent.length, 0);
});

test('開始ボタン: 追記に失敗したら即座に元に戻し、カードの下に role=alert で知らせる', async () => {
  let rerenders = 0;
  const { groupsEl, view } = makeView({
    sendCommand: async () => ({ ok: false, error: 'commands-file-not-configured' }),
    requestRerender: () => { rerenders += 1; },
    startTimeoutMs: 1000,
  });
  view.render(startableWidget(), START_NOW);
  findByClass(groupsEl, 'task-item-start').dispatch('click');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(view.hasStarting(), false);
  assert.ok(rerenders >= 2);
  view.render(startableWidget(), START_NOW);
  const start = findByClass(groupsEl, 'task-item-start');
  assert.equal(start.textContent, '開始');
  assert.equal(start.getAttribute('aria-disabled'), null);
  const alert = groupsEl.querySelectorAll((el) => el.getAttribute('role') === 'alert')[0];
  assert.equal(alert.textContent, DEFAULT_STRINGS.startSendError);

  // 押し直したら失敗表示を消す。
  findByClass(groupsEl, 'task-item-start').dispatch('click');
  view.render(startableWidget(), START_NOW);
  assert.equal(groupsEl.querySelectorAll((el) => el.getAttribute('role') === 'alert').length, 0);
  await new Promise((resolve) => setImmediate(resolve));
});

test('開始ボタン: 期限までに startCommand が消えなければ元に戻し、オーケストレーターの確認を促す', async () => {
  const { groupsEl, view } = makeView({ startTimeoutMs: 20 });
  view.render(startableWidget(), START_NOW);
  findByClass(groupsEl, 'task-item-start').dispatch('click');
  await Promise.resolve();
  assert.equal(view.hasStarting(), true);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(view.hasStarting(), false);
  view.render(startableWidget(), START_NOW);
  assert.equal(findByClass(groupsEl, 'task-item-start').textContent, '開始');
  const alert = groupsEl.querySelectorAll((el) => el.getAttribute('role') === 'alert')[0];
  assert.equal(alert.textContent, DEFAULT_STRINGS.startTimeoutError);
  // その後 startCommand が消えたら（別経路で開始された等）失敗表示も片付ける。
  view.render(startableWidget({ startCommand: undefined }), START_NOW);
  assert.equal(groupsEl.querySelectorAll((el) => el.getAttribute('role') === 'alert').length, 0);
});

test('開始ボタン: 保存中は押せなくし、読み上げ名に理由を添える', async () => {
  const sent = [];
  const { groupsEl, view } = makeView({
    sendCommand: async (cmd) => { sent.push(cmd); return { ok: true }; },
    pendingTimeoutMs: 1000,
    pendingErrorTimeoutMs: 1000,
  });
  const widget = startableWidget();
  view.render(widget, START_NOW);
  findByClass(groupsEl, 'task-item-edit').dispatch('click');
  view.render(widget, START_NOW);
  const status = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'priority');
  status.value = 'high';
  status.dispatch('change');
  findByClass(groupsEl, 'task-edit-save').dispatch('click');
  await Promise.resolve();
  view.render(widget, START_NOW);

  const start = findByClass(groupsEl, 'task-item-start');
  assert.equal(start.getAttribute('aria-disabled'), 'true');
  assert.equal(start.getAttribute('aria-label'), '「T」を開始（保存中のため開始できません）');
  assert.equal(start.title, '承認して、すぐに実行を始めます（保存中のため開始できません）');
  start.dispatch('click');
  await Promise.resolve();
  assert.equal(sent.length, 1); // 保存の apply-batch だけ
  assert.equal(view.hasStarting(), false);

  // 反映を確認して保存中を終わらせ、タイマーを片付ける。
  const reflected = startableWidget();
  reflected.groups[0].items[0].controls[1].current = 'high';
  view.render(reflected, START_NOW);
  assert.equal(view.hasPending(), false);
});

test('開始ボタン: 編集パネルに未保存の変更がある間は押せなくし、変更が無ければ押したときにパネルを閉じる', async () => {
  const sent = [];
  const { groupsEl, view } = makeView({
    sendCommand: async (cmd) => { sent.push(cmd); return { ok: true }; },
    startTimeoutMs: 1000,
  });
  const widget = startableWidget();
  view.render(widget, START_NOW);
  findByClass(groupsEl, 'task-item-edit').dispatch('click');
  view.render(widget, START_NOW);
  const start = findByClass(groupsEl, 'task-item-start');
  assert.equal(start.getAttribute('aria-disabled'), null);

  // 下書きを変えると、描き直さなくても押せない状態に切り替わる。
  const priority = groupsEl.querySelectorAll((el) => el.tagName === 'SELECT').find((el) => el.dataset.field === 'priority');
  priority.value = 'high';
  priority.dispatch('change');
  assert.equal(start.getAttribute('aria-disabled'), 'true');
  assert.equal(start.getAttribute('aria-label'), '「T」を開始（編集中の変更を保存してから開始できます）');
  assert.equal(start.title, '承認して、すぐに実行を始めます（編集中の変更を保存してから開始できます）');
  start.dispatch('click');
  await Promise.resolve();
  assert.equal(sent.length, 0);

  // 元の値に戻すと押せる。押すとパネルを閉じて送る。
  priority.value = 'medium';
  priority.dispatch('change');
  assert.equal(start.getAttribute('aria-disabled'), null);
  assert.equal(start.title, '承認して、すぐに実行を始めます');
  start.dispatch('click');
  await Promise.resolve();
  assert.equal(view.hasOpenEditor(), false);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, 'start-task');
  view.render(startableWidget({ startCommand: undefined }), START_NOW);
});

test('開始ボタン: isStartingSettledBy は、渡した一覧で開始中のタスクが終わるときだけ true（書き直しを見送る前の判定）', async () => {
  const { groupsEl, view } = makeView({ startTimeoutMs: 1000 });
  view.render(startableWidget(), START_NOW);
  // 開始中が無ければ常に false。
  assert.equal(view.isStartingSettledBy(startableWidget({ startCommand: undefined })), false);
  findByClass(groupsEl, 'task-item-start').dispatch('click');
  await Promise.resolve();
  assert.equal(view.isStartingSettledBy(startableWidget()), false);
  assert.equal(view.isStartingSettledBy(startableWidget({ startCommand: undefined })), true);
  assert.equal(view.isStartingSettledBy(sanitized([{ id: 'ready', label: '実行待ち', tone: 'info', items: [] }])), true);
  assert.equal(view.isStartingSettledBy(null), true);
  // 判定だけで状態は変えない。
  assert.equal(view.hasStarting(), true);
  view.render(startableWidget({ startCommand: undefined }), START_NOW);
  assert.equal(view.hasStarting(), false);
});

test('キーワード: 担当者との AND、子だけ一致、0件の案内と target 非表示', () => {
  const widget = sanitized([{ id: 'g', label: 'G', items: [
    { id: '1', title: '#1 親', assignee: 'me', links: [{ rel: 'queue', url: 'https://github.com/meta/queue/issues/1' }] },
    { id: '2', parentId: '1', title: '#2 子', assignee: 'other', links: [{ rel: 'target', url: 'https://github.com/team/repo/issues/2' }] },
  ] }]);
  let keyword = '子';
  let mode = 'all';
  const { groupsEl, view } = makeView({ getKeyword: () => keyword, getFilterMode: () => mode });
  let info = view.render(widget, { now: Date.parse('2026-07-21T00:00:10Z') });
  assert.equal(info.visibleItems, 1);
  assert.equal(groupsEl.textContent.includes('親'), false);
  assert.equal(groupsEl.querySelectorAll((el) => el.dataset.rel === 'target').length, 0);
  mode = 'self';
  info = view.render(widget, { now: Date.parse('2026-07-21T00:00:10Z') });
  assert.equal(info.visibleItems, 0);
  assert.match(info.emptyReason, /「子」に一致するタスクはありません/);
  const emptyMessage = findByClass(groupsEl, 'task-list-empty-keyword');
  assert.equal(emptyMessage.title, '「子」に一致するタスクはありません');
  assert.equal(emptyMessage.textContent, '「子」に一致するタスクはありません');
  assert.equal(emptyMessage.children[0].className, 'task-list-empty-keyword-group');
  assert.equal(emptyMessage.children[0].children[1].className, 'task-list-empty-keyword-value');
  assert.equal(emptyMessage.children[0].children[1].textContent, '子');
  assert.equal(emptyMessage.children.filter((node) => node.tagName === 'WBR').length, 3);
  assert.match(groupsEl.textContent, /担当者を「全員」にすると 1 件あります/);
  keyword = '親';
  info = view.render(widget, { now: Date.parse('2026-07-21T00:00:10Z') });
  assert.equal(info.visibleItems, 1);
});

test('note: 選択・巻き戻し・再描画と親子説明、HTML の文字表示を保つ', () => {
  const widget = editableWidgetWithControls({ parentId: 'parent' });
  widget.groups[0].items.unshift({ id: 'parent', title: '親', controls: [], links: [], badges: [] });
  const control = widget.groups[0].items[1].controls[0];
  control.options[0].note = '初期';
  control.options[1].note = '<b>注意</b>';
  control.options.push({ value: 'bad', disabled: true, note: '無効' }, { value: 'missing', note: '送れない' });
  const { groupsEl, view } = makeView();
  const find = (cls) => groupsEl.querySelectorAll((el) => el.classList.contains(cls))[0];
  view.render(widget);
  find('task-item-edit').dispatch('click');
  view.render(widget);
  let select = find('widget-control-select');
  let note = find('widget-control-note');
  const relationship = select.getAttribute('aria-describedby').split(' ')[1];
  assert.ok(relationship.startsWith('task-relationship-'));
  assert.equal(note.textContent, '初期');
  assert.equal(note.parentNode.tagName, 'DIV');
  assert.equal(select.parentNode.childNodes[1], select);
  select.value = 'in-progress'; select.dispatch('change');
  assert.equal(note.textContent, '<b>注意</b>');
  assert.equal(note.children.some((el) => el.tagName === 'B'), false);
  assert.ok(select.getAttribute('aria-describedby').includes(relationship));
  view.render(widget);
  select = find('widget-control-select'); note = find('widget-control-note');
  assert.equal(select.value, 'in-progress');
  assert.equal(note.textContent, '<b>注意</b>');
  select.value = 'missing'; select.dispatch('change');
  assert.equal(select.value, 'in-progress');
  assert.equal(note.textContent, '<b>注意</b>');
  select.value = 'bad'; select.dispatch('change');
  assert.equal(note.textContent, '初期');
  select.value = 'awaiting-approval'; select.dispatch('change');
  assert.equal(note.hidden, true);
  assert.equal(note.textContent, '');
  assert.ok(!select.getAttribute('aria-describedby').includes(note.id));
  assert.ok(select.getAttribute('aria-describedby').includes('task-relationship-'));
});

for (const ariaLabel of ['「タスク T」の run-ci を選択', undefined]) {
  test(`note: ariaLabel ${ariaLabel ? 'あり' : 'なし'}で項目名とラベルの関連付けを保つ`, () => {
    // 注意文のある項目を、読み上げ名の指定有無それぞれで開く。
    const widget = editableWidgetWithControls();
    const control = widget.groups[0].items[0].controls[0];
    control.ariaLabel = ariaLabel;
    control.options[0].note = '注意';
    const { groupsEl, view } = makeView();
    const find = (cls) => groupsEl.querySelectorAll((el) => el.classList.contains(cls))[0];
    view.render(widget);
    find('task-item-edit').dispatch('click');
    view.render(widget);

    // aria-labelledby が指定された読み上げ名を打ち消さないことを確かめる。
    const select = find('widget-control-select');
    const label = find('widget-control-label');
    assert.equal(select.getAttribute('aria-label'), ariaLabel || null);
    assert.equal(select.getAttribute('aria-labelledby'), null);
    assert.equal(label.tagName, 'LABEL');
    assert.ok(select.id);
    assert.equal(label.getAttribute('for'), select.id);
    assert.equal(label.textContent, control.label);
  });
}

test('note なし: label と span/select の既存構造に説明を足さない', () => {
  const { groupsEl, view } = makeView();
  const widget = editableWidgetWithControls();
  view.render(widget);
  groupsEl.querySelectorAll((el) => el.classList.contains('task-item-edit'))[0].dispatch('click');
  view.render(widget);
  for (const field of groupsEl.querySelectorAll((el) => el.classList.contains('widget-control'))) {
    assert.equal(field.tagName, 'LABEL');
    assert.deepEqual(field.children.map((el) => el.tagName), ['SPAN', 'SELECT']);
    assert.equal(field.children[1].getAttribute('aria-describedby'), null);
  }
});

// app.js の関数も本体を変更せず読み込み、フィルタと見出しの描画を一緒に検証する。
function sidebarWidget(t, local) {
  const { JSDOM } = require('jsdom');
  const fs = require('node:fs');
  const path = require('node:path');
  const dom = new JSDOM(`<section><div class="task-list-title-text"></div><div class="task-list-filter-row"><div class="task-list-keyword-box"></div><button class="task-list-keyword-clear"></button><select class="task-list-assignee-filter"></select></div><div class="task-list-live"></div><div id="groups"></div></section>`, { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
  const start = source.indexOf('function deriveWidgetIssuesListUrl(');
  const end = source.indexOf('\n}', source.indexOf('function updateWidgetFilter(', start)) + 2;
  dom.window.eval(`let taskKeyword = ''; let taskCountTimer = null; const ASSIGNEE_OPTION_FIELD_SEP = '|'; const ASSIGNEE_OPTION_ITEM_SEP = ';'; ${source.slice(start, end)}`);
  dom.window.widgetContract = contract;
  dom.window.resolveQueueIssuesListUrl = require('../renderer/taskQueueLink').resolveQueueIssuesListUrl;
  const document = dom.window.document;
  const section = document.querySelector('section');
  const groupsEl = document.querySelector('#groups');
  const widget = sanitized([{ id: 'g', label: '待機', items: [{ id: local ? '401' : '301', title: local ? 'ローカルモードのタスク' : '他人のタスク', assignee: 'wada', links: local ? [] : [{ rel: 'queue', url: 'https://example.com/issues/301', label: '開く' }] }] }], { viewer: local ? null : 'me' });
  const view = createTaskWidgetView({ doc: document, groupsEl, contract, getFilterMode: () => 'self', isSafeExternalUrl: () => true });
  const info = view.render(widget, { now: Date.parse('2026-07-21T00:00:10Z') });
  dom.window.updateWidgetTitleLink(section, dom.window.deriveWidgetIssuesListUrl(widget));
  dom.window.updateWidgetFilter(section, info);
  return section;
}

test('サイドバー: ローカルモード（queue リンク無し／viewer 不明）では担当者フィルタを出さず見出しもリンク化しない', t => {
  const section = sidebarWidget(t, true);
  assert.equal(section.querySelector('.task-item[data-id="401"] .task-item-title').textContent, 'ローカルモードのタスク');
  assert.equal(section.querySelectorAll('.task-item[data-id="401"] a.task-item-title').length, 0);
  assert.equal(section.querySelector('.task-list-assignee-filter').hidden, true);
  assert.equal(section.querySelectorAll('.task-list-title-text a').length, 0);
  assert.equal(section.querySelector('.task-list-title-text').textContent, 'タスク');
});

test('サイドバー: GitHub モードで自分に割り当てが無い場合は self 用の空文言を表示する', t => {
  const section = sidebarWidget(t, false);
  const filter = section.querySelector('.task-list-assignee-filter');
  assert.equal(filter.hidden, false);
  assert.equal(filter.value, 'self');
  assert.equal(section.querySelector('.task-list-empty').textContent, '自分に割り当てられたタスクはありません');
  assert.equal(section.querySelectorAll('.task-item[data-id="301"]').length, 0);
});
