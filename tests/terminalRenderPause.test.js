const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const { installSelectionPauseGuard } = require('../renderer/terminalRenderPause')

// アプリと同じ配布ファイルをメモリ上だけで計装し、実物のサービスを生成する。
// 内部構造の変更はテストを失敗させ、xterm.js 更新時の再確認につなげる。
const source = fs.readFileSync(require.resolve('@xterm/xterm'), 'utf8')
const exportPattern = /t\.RenderService=(\w+),/
assert.match(source, exportPattern)
const context = { module: { exports: {} }, exports: {}, process, console, setTimeout, clearTimeout, queueMicrotask }
vm.runInNewContext(source.replace(exportPattern, 'globalThis.RenderService=$1,t.RenderService=$1,'), context, { filename: 'xterm-bundle.js' })

function createTerminal(t) {
  const event = () => ({ dispose() {} })
  const frames = new Map()
  let nextFrame = 0
  const service = new context.RenderService(5, {},
    { onOptionChange: event, onMultipleOptionChange: event },
    { onCharSizeChange: event, hasValidSize: true },
    { decPrivateModes: { synchronizedOutput: false } },
    { onDecorationRegistered: event, onDecorationRemoved: event },
    { onResize: event, buffers: { onBufferActivate: event } },
    {
      onDprChange: event, onWindowChange: event,
      window: {
        requestAnimationFrame(callback) {
          frames.set(++nextFrame, callback)
          return nextFrame
        },
        cancelAnimationFrame(id) { frames.delete(id) }
      }
    },
    { onChangeColors: event })
  const calls = []
  // DOM 境界だけを置き換え、描画まで届いたかを観測する。
  service._renderer.value = {
    dispose() {},
    renderRows(...args) { calls.push(['rows', ...args]) },
    handleSelectionChanged(...args) { calls.push(['selection', ...args]) }
  }
  t.after(() => service.dispose())
  return {
    term: { _core: { _renderService: service } }, service, calls,
    flush() {
      const callbacks = [...frames.values()]
      frames.clear()
      for (const callback of callbacks) callback()
    }
  }
}

test('実物の xterm.js: 一度も表示していない端末では選択更新を描画せず、再開時にまとめて反映する', t => {
  const { term, service, calls, flush } = createTerminal(t)
  installSelectionPauseGuard(term)
  service._handleIntersectionChange({ isIntersecting: false })
  Array.from({ length: 100 }, () => {
    service.handleSelectionChanged(undefined, undefined, false)
    service.refreshRows(0, 4)
  })
  assert.deepEqual(calls, [])
  service._handleIntersectionChange({ isIntersecting: true })
  flush()
  assert.deepEqual(calls, [['rows', 0, 4], ['selection', undefined, undefined, false]])
  assert.equal(service._needsFullRefresh, false)
  assert.equal(service._needsSelectionRefresh, false)
})

test('ブラウザで読み込め、通常・格納・常駐の全 open 経路の直後に適用する', () => {
  const path = require('node:path')
  const rendererPath = path.join(__dirname, '..', 'renderer')
  const browser = { self: {} }
  vm.runInNewContext(fs.readFileSync(path.join(rendererPath, 'terminalRenderPause.js'), 'utf8'), browser)
  assert.equal(typeof browser.self.VKTerminalRenderPause.installSelectionPauseGuard, 'function')
  const app = fs.readFileSync(path.join(rendererPath, 'app.js'), 'utf8')
  const opens = [...app.matchAll(/^\s+t\.term\.open\(t\.element\);\n([^\n]+)/gm)]
  assert.equal(opens.length, 2)
  for (const open of opens) assert.match(open[1], /window\.VKTerminalRenderPause\.installSelectionPauseGuard\(t\.term\)/)
  const html = fs.readFileSync(path.join(rendererPath, 'index.html'), 'utf8')
  assert.match(html, /src="terminalRenderPause.js"/)
  assert.ok(html.indexOf('src="terminalRenderPause.js"') < html.indexOf('src="bootstrap.js"'))
})

for (const clear of [false, true]) {
  test(`実物の xterm.js: 非表示中の選択${clear ? '解除' : '変更・矩形選択'}を、出力がなくても再開時に反映する`, t => {
    const { term, service, calls, flush } = createTerminal(t)
    installSelectionPauseGuard(term)
    service.handleSelectionChanged([0, 0], [3, 0], false)
    calls.length = 0
    service._handleIntersectionChange({ isIntersecting: false })
    service.handleSelectionChanged([1, 1], [4, 3], true)
    const start = clear ? undefined : [2, 1]
    const end = clear ? undefined : [5, 3]
    service.handleSelectionChanged(start, end, !clear)
    assert.deepEqual(calls, [])
    service._handleIntersectionChange({ isIntersecting: true })
    flush()
    assert.deepEqual(calls, [['rows', 0, 4], ['selection', start, end, !clear]])
  })
}

test('表示中は元の処理を呼び、二重適用せず端末間の状態を共有しない', t => {
  const first = createTerminal(t)
  const second = createTerminal(t)
  installSelectionPauseGuard(first.term)
  const handler = first.service.handleSelectionChanged
  installSelectionPauseGuard(first.term)
  assert.equal(first.service.handleSelectionChanged, handler)
  installSelectionPauseGuard(second.term)
  first.service._handleIntersectionChange({ isIntersecting: false })
  first.service.handleSelectionChanged(undefined, undefined, false)
  second.service.handleSelectionChanged([1, 0], [3, 0], false)
  assert.deepEqual(first.calls, [])
  assert.deepEqual(second.calls, [['selection', [1, 0], [3, 0], false]])
  assert.equal(second.service._needsFullRefresh, false)
})

for (const atBottom of [true, false]) {
  test(`非表示中のリサイズは再開後に寸法を同期し、${atBottom ? '末尾への追従を戻す' : '履歴の閲覧位置を保持する'}`, t => {
    const { term, service, calls, flush } = createTerminal(t)
    let resize
    term.onResize = callback => { resize = callback }
    term.buffer = { active: { baseY: 100, viewportY: atBottom ? 100 : 30 } }
    term._core._viewport = {
      queueSync() { service.addRefreshCallback(() => calls.push(['sync'])) }
    }
    term.scrollToBottom = () => calls.push(['bottom'])
    installSelectionPauseGuard(term)

    // 表示中のサイズ変更には介入しない。
    resize()
    flush()
    assert.deepEqual(calls, [])
    service._handleIntersectionChange({ isIntersecting: false })
    resize()
    // 旧寸法で表示位置が補正されても、最初のリサイズ時の追従状態を失わない。
    term.buffer.active.viewportY = 20
    resize()
    flush()
    assert.deepEqual(calls, [])
    service._handleIntersectionChange({ isIntersecting: false })
    flush()
    assert.deepEqual(calls, [])

    // 再開を重ねても同期は1回で、寸法が反映されてからスクロールする。
    service._handleIntersectionChange({ isIntersecting: true })
    service._handleIntersectionChange({ isIntersecting: true })
    flush()
    assert.deepEqual(calls, atBottom ? [['sync'], ['bottom']] : [['sync']])
  })
}

// 再表示しても、次のフレームの前に格納し直されると反映できない。次に表示できるまで要求を残す（issue #800）。
for (const atBottom of [true, false]) {
  for (const resizeAgain of [false, true]) {
    test(`再表示の直後、描画前に再び格納しても${atBottom ? '末尾への追従を失わない' : '履歴の閲覧位置を保持する'}${resizeAgain ? '（再格納中にもう一度リサイズ）' : ''}`, t => {
      const { term, service, calls, flush } = createTerminal(t)
      let resize
      term.onResize = callback => { resize = callback }
      term.buffer = { active: { baseY: 100, viewportY: atBottom ? 100 : 30 } }
      term._core._viewport = {
        queueSync() { service.addRefreshCallback(() => calls.push(['sync'])) }
      }
      term.scrollToBottom = () => calls.push(['bottom'])
      installSelectionPauseGuard(term)
      service._handleIntersectionChange({ isIntersecting: false })
      resize()
      // 旧寸法のまま表示位置がずれても、最初のリサイズ時の追従状態を使う。
      term.buffer.active.viewportY = 20

      // 表示と再格納を繰り返し、どちらも停止中にフレームを迎える。
      for (let i = 0; i < 2; i++) {
        service._handleIntersectionChange({ isIntersecting: true })
        service._handleIntersectionChange({ isIntersecting: false })
        if (resizeAgain) resize()
        flush()
        assert.equal(calls.some(([name]) => name === 'bottom'), false)
      }
      calls.length = 0

      service._handleIntersectionChange({ isIntersecting: true })
      flush()
      assert.deepEqual(calls, atBottom ? [['sync'], ['bottom']] : [['sync']])

      // 反映できた要求は残さず、次の開閉で勝手にスクロールしない。
      service._handleIntersectionChange({ isIntersecting: false })
      service._handleIntersectionChange({ isIntersecting: true })
      flush()
      assert.equal(calls.length, atBottom ? 2 : 1)
    })
  }
}

test('表示・再格納・再表示が1フレームに収まっても、末尾への追従は1回だけ行う', t => {
  const { term, service, calls, flush } = createTerminal(t)
  let resize
  term.onResize = callback => { resize = callback }
  term.buffer = { active: { baseY: 100, viewportY: 100 } }
  term._core._viewport = { queueSync() {} }
  term.scrollToBottom = () => calls.push(['bottom'])
  installSelectionPauseGuard(term)
  service._handleIntersectionChange({ isIntersecting: false })
  resize()
  service._handleIntersectionChange({ isIntersecting: true })
  service._handleIntersectionChange({ isIntersecting: false })
  service._handleIntersectionChange({ isIntersecting: true })
  flush()
  assert.deepEqual(calls, [['bottom']])
})

test('実物の xterm.js: 再表示の直後、描画前に再び格納しても選択更新を失わない', t => {
  const { term, service, calls, flush } = createTerminal(t)
  installSelectionPauseGuard(term)
  service._handleIntersectionChange({ isIntersecting: false })
  service.handleSelectionChanged([1, 1], [4, 1], false)
  service._handleIntersectionChange({ isIntersecting: true })
  service._handleIntersectionChange({ isIntersecting: false })
  flush()
  service._handleIntersectionChange({ isIntersecting: true })
  flush()
  assert.deepEqual(calls, [['rows', 0, 4], ['selection', [1, 1], [4, 1], false]])
})

test('open 前や将来の内部構造では例外を出さず、元の処理を変更しない', t => {
  for (const term of [undefined, {}, { _core: {} }, { _core: { _renderService: {} } }]) {
    assert.equal(installSelectionPauseGuard(term), false)
  }
  for (const key of ['_isPaused', '_needsFullRefresh', '_needsSelectionRefresh', '_selectionState', 'handleSelectionChanged', '_handleIntersectionChange', '_renderRows']) {
    const { term, service } = createTerminal(t)
    const original = service.handleSelectionChanged
    service[key] = undefined
    assert.equal(installSelectionPauseGuard(term), false)
    if (key !== 'handleSelectionChanged') assert.equal(service.handleSelectionChanged, original)
  }
})
