const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

// Electron の起動処理を避け、設定モーダル本体と依存する純粋関数を読み込む。
module.exports = function settingsRenderer(t, descriptor) {
  const dom = new JSDOM('<button id="settings-btn"></button>', { pretendToBeVisual: true });
  const { window } = dom;
  const { document } = window;
  const style = document.createElement('style');
  const emptyErrorRule = fs.readFileSync(require.resolve('../../renderer/style.css'), 'utf8').match(/\.settings-error:empty\s*\{[^}]*\}/);
  assert.ok(emptyErrorRule, '空の検証エラーを隠すルール');
  style.textContent = emptyErrorRule[0];
  document.head.appendChild(style);
  let now = 0;
  let nextId = 0;
  const timers = new Map();
  const schedule = (fn, delay, interval = false) => {
    const id = ++nextId;
    timers.set(id, { fn, at: now + delay, delay, interval });
    return id;
  };
  const flush = async () => { for (let n = 0; n < 30; n++) await Promise.resolve(); };
  const tick = async ms => {
    const end = now + ms;
    while (true) {
      const entry = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!entry) break;
      const [id, timer] = entry;
      now = timer.at;
      if (timer.interval) timer.at += timer.delay;
      else timers.delete(id);
      await timer.fn();
      await flush();
    }
    now = end;
  };
  const noop = () => {};
  const saved = [];
  const copied = [];
  const ctx = {
    window, document, console, URL, Map, Set, CSS: { escape: String },
    setTimeout: (fn, delay) => schedule(fn, delay), clearTimeout: id => timers.delete(id),
    setInterval: (fn, delay) => schedule(fn, delay, true), clearInterval: id => timers.delete(id),
    requestAnimationFrame: fn => fn(),
    internalBrowserOpen: false, helpEntryEnabled: false, INTERNAL_BROWSER_HOME_KEY: 'internalBrowserHomeUrl',
    VKHelpEntry: { TAB_ID: '__help' }, VKSettingsSections: require('../../renderer/settingsSections'),
    VKSettingsVisibility: require('../../renderer/settingsVisibility'),
    ...require('../../renderer/settingsVisibility'), ...require('../../renderer/settingsTabs'),
    ...require('../../renderer/settingsValidation'), ...require('../../renderer/settingsComboField'),
    ...require('../../renderer/settingsLinesField'), ...require('../../renderer/settingsVersionLabel'),
    ...require('../../renderer/urlSafety'), ...require('../../utils/loopbackHost'),
    ...require('../../renderer/apiServerStatus'), ...require('../../renderer/settingsModalGuard'),
    ...require('../../renderer/autoClose'),
    restartRequiredState: { tabs: [] }, configFailedFiles: [], sidebarOpen: false,
    updateConfigReadErrorNotices: noop, updatePartialConfigReflectionNotices: noop,
    refreshRestartRequired: noop, hideTermLinkTooltip: noop, refreshConfigReflection: noop,
    escapeLayers: { register: () => noop }, focusTraps: { activate: () => noop },
    canRestoreModalFocus: element => !!element?.isConnected,
    VKClipboard: { writeText: async text => { copied.push(text); return true; } },
    VKIpc: { invoke: async (channel, payload) => {
      if (channel === 'settings:describe') return descriptor;
      if (channel === 'settings:api-server-status') return descriptor.apiServerStatus;
      if (channel === 'settings:save') { saved.push(payload); return { ok: true, writtenKeys: Object.keys(payload) }; }
      return null;
    } },
  };
  window.VKIpc = ctx.VKIpc;
  window.HTMLElement.prototype.scrollIntoView = noop;
  window.HTMLElement.prototype.getClientRects = () => [{}];
  window.HTMLElement.prototype.scrollTo = noop;
  const source = fs.readFileSync(require.resolve('../../renderer/app'), 'utf8');
  const escaped = ['escText', 'escAttr'].map(name => {
    const match = source.match(new RegExp('^function ' + name + '\\([\\s\\S]*?^}', 'm'));
    assert.ok(match, '描画関数: ' + name);
    return match[0];
  }).join('\n');
  const settings = source.slice(source.indexOf('function getApiHostAuthNotice('), source.indexOf('// ─── セットアップ状況の一覧'));
  vm.createContext(ctx);
  vm.runInContext(escaped + '\n' + settings, ctx);
  window.openSettingsModal = ctx.openSettingsModal;
  t.after(() => { timers.clear(); window.close(); });
  const evaluate = async (fn, arg) => {
    ctx.__arg = arg;
    return vm.runInContext('(' + fn.toString() + ')(__arg)', ctx);
  };
  const visible = element => !!element && !element.closest('[hidden]') && window.getComputedStyle(element).display !== 'none';
  class Locator {
    constructor(find) { this.find = find; }
    nodes() { return this.find(); }
    one() { const nodes = this.nodes(); assert.equal(nodes.length, 1, '対象要素は一つ: ' + nodes.map(n => n.outerHTML).join('')); return nodes[0]; }
    locator(selector) { return new Locator(() => this.nodes().flatMap(node => selector.startsWith('xpath=ancestor::') ? [node.closest('.settings-row')].filter(Boolean) : [...node.querySelectorAll(selector)])); }
    nth(n) { return new Locator(() => this.nodes().slice(n, n + 1)); }
    first() { return this.nth(0); }
    async count() { return this.nodes().length; }
    async getAttribute(name) { return this.one().getAttribute(name); }
    async textContent() { return this.one().textContent; }
    async innerText() { return this.one().textContent; }
    async inputValue() { return this.one().value; }
    async allTextContents() { return this.nodes().map(node => node.textContent); }
    async isVisible() { return visible(this.nodes()[0]); }
    async evaluate(fn, arg) { ctx.__node = this.one(); ctx.__arg = arg; return vm.runInContext('(' + fn.toString() + ')(__node, __arg)', ctx); }
    async evaluateAll(fn, arg) { ctx.__nodes = this.nodes(); ctx.__arg = arg; return vm.runInContext('(' + fn.toString() + ')(__nodes, __arg)', ctx); }
    async click() { this.one().click(); await flush(); }
    async fill(value) { const node = this.one(); node.value = value; node.dispatchEvent(new window.Event('input', { bubbles: true })); await flush(); }
    async selectOption(value) { const node = this.one(); node.value = value; node.dispatchEvent(new window.Event('change', { bubbles: true })); await flush(); }
    async blur() { this.one().dispatchEvent(new window.Event('blur')); await flush(); }
    async focus() { this.one().focus(); }
  }
  const locator = (selector, options = {}) => new Locator(() => [...document.querySelectorAll(selector)]
    .filter(node => !options.has || options.has.nodes().some(child => node.contains(child))));
  const win = {
    evaluate, locator,
    getByLabel: label => new Locator(() => [...document.querySelectorAll('input, textarea, select')].filter(node => [...node.labels].some(item => item.textContent.trim() === label))),
    getByRole: (role, options = {}) => new Locator(() => [...document.querySelectorAll(role === 'button' ? 'button' : `[role="${role}"]`)].filter(node => !options.name || node.textContent.trim() === options.name || node.getAttribute('aria-label') === options.name)),
    waitForSelector: async (selector, options = {}) => {
      const node = document.querySelector(selector);
      const found = options.state === 'detached' ? !node : options.state === 'visible' ? visible(node) : !!node;
      assert.equal(found, true, selector);
    },
    waitForTimeout: tick,
  };
  // DOM 条件だけを判定する。実寸・CSS・実キー入力は代表 E2E が受け持つ。
  function expect(value, message, negate = false) {
    const check = result => assert.equal(result, !negate, message);
    const match = (actual, wanted) => wanted instanceof RegExp ? wanted.test(actual || '') : actual === wanted;
    const api = {
      toBe: wanted => check(Object.is(value, wanted)),
      toEqual: wanted => check(JSON.stringify(value) === JSON.stringify(wanted)),
      toContain: wanted => check(value.includes(wanted)),
      toBeGreaterThan: wanted => check(value > wanted),
      toBeLessThan: wanted => check(value < wanted),
      toBeGreaterThanOrEqual: wanted => check(value >= wanted),
      toHaveCount: wanted => check(value.nodes().length === wanted),
      toHaveText: wanted => check(match(value.one().textContent.trim().replace(/\s+/g, ' '), wanted)),
      toContainText: wanted => check(value.one().textContent.includes(wanted)),
      toHaveValue: wanted => check(match(value.one().value, wanted)),
      toHaveAttribute: (name, wanted) => check(wanted === undefined ? value.one().hasAttribute(name) : match(value.one().getAttribute(name), wanted)),
      toBeVisible: () => check(visible(value.nodes()[0])),
      toBeHidden: () => check(!visible(value.nodes()[0])),
      toHaveClass: wanted => check(match(value.one().className, wanted)),
      toBeFocused: () => check(document.activeElement === value.one()),
    };
    Object.defineProperty(api, 'not', { get: () => expect(value, message, !negate) });
    return api;
  }
  return { ctx, document, window, win, expect, tick, flush, copied, saved, open: () => ctx.openSettingsModal() };
};


module.exports.withDefaults = function withDefaults(schema) {
  return {
    ...schema, available: true,
    values: Object.fromEntries(schema.groups.flatMap(group => group.fields.map(field => [field.key, field.default ?? (field.type === 'boolean' ? false : '')]))),
  };
};
