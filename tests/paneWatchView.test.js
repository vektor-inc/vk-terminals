'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const labels = require('../renderer/paneWatchLabels');

test('ペインと格納一覧のバッジを通知で更新し、名前をテキストとして入れる', () => {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
  let writes = 0;
  class Element {
    get textContent() { return this.text; }
    set textContent(value) { this.text = value; writes++; }
    get hidden() { return this.isHidden; }
    set hidden(value) { this.isHidden = value; writes++; }
    get title() { return this.titleText; }
    set title(value) { this.titleText = value; writes++; }
    constructor() { this.children = []; this.attributes = {}; this.textContent = ''; }
    appendChild(child) { this.children.push(child); }
    setAttribute(name, value) { this.attributes[name] = value; }
  }
  const makeContainer = () => {
    const container = new Element();
    const status = { after: badge => { container.badge = badge; } };
    container.querySelector = selector => selector === '.pane-status' ? status : container.badge;
    return container;
  };
  const pane = makeContainer(); const stash = makeContainer();
  const context = { VKPaneWatchLabels: labels, terminals: { 'pane-1': { termId: '6' } }, document: {
    createElement: () => new Element(),
    querySelector: selector => ({ '.pane[data-id="pane-1"]': pane, '.stash-item[data-id="pane-1"]': stash })[selector],
  } };
  // 描画関数だけを実行し、アプリの起動・ターミナル操作は行わない。
  const start = source.indexOf('const paneWatchOwners = new Map();');
  const end = source.indexOf('function handleResidentAgentState(', start);
  vm.runInNewContext(source.slice(start, end), context);
  vm.runInNewContext('paneWatchOwners.set("one", {name: "<script>司</script>", panes: ["6"]}); refreshPaneWatchBadges();', context);
  for (const container of [pane, stash]) {
    assert.equal(container.badge.hidden, false);
    assert.equal(container.badge.children[2].textContent, '<script>司</script>が見守っています');
    assert.equal(container.badge.children[0].attributes['aria-hidden'], 'true');
    assert.equal(container.badge.attributes.role, undefined);
    assert.equal(container.badge.attributes['aria-live'], undefined);
  }
  // 同じ状態の通知で属性・子テキストを書き直し、並べ替え監視を起こさない。
  writes = 0;
  vm.runInNewContext('refreshPaneWatchBadges();', context);
  assert.equal(writes, 0);
  vm.runInNewContext('paneWatchOwners.clear(); refreshPaneWatchBadges();', context);
  assert.equal(pane.badge.hidden, true); assert.equal(stash.badge.hidden, true);
  writes = 0;
  vm.runInNewContext('refreshPaneWatchBadges();', context);
  assert.equal(writes, 0);
});
