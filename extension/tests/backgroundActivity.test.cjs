const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const { test } = require("node:test")
const ts = require("typescript")

// 只运行服务模块，浏览器、时钟、存储和桌面端均使用测试替身。
function service(name, chrome, imports, globals = {}) {
  const source = fs.readFileSync(path.join(__dirname, "../src/services", name + ".ts"), "utf8")
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const exports = {}
  new Function("exports", "require", "chrome", "navigator", ...Object.keys(globals), code)(
    exports, key => {
      assert.ok(key in imports, "未模拟依赖 " + key)
      return imports[key]
    }, chrome, { userAgent: "Chrome" }, ...Object.values(globals))
  return exports
}

const event = () => ({ addListener(fn) { this.emit = fn } })
const flush = () => new Promise(resolve => setImmediate(resolve))
const url = id => "https://example.test/" + id

function activity(initial = 1) {
  const f = {
    now: 1000, tab: initial, window: 1, allowed: true, offline: false,
    samples: 0, writes: 0, policies: 0, uploads: [], stored: {},
  }
  const tabs = {
    onActivated: event(), onRemoved: event(), onUpdated: event(), onAttached: event(), onDetached: event(),
    query: async () => {
      f.samples++
      return f.tab ? [{ id: f.tab, url: url(f.tab) }] : []
    },
  }
  const chrome = {
    tabs, runtime: { onStartup: event() },
    storage: { local: {
      get: async () => ({}),
      set: async value => { f.writes++; f.stored = structuredClone(value.tkForegroundActivity) },
    } },
    windows: {
      onRemoved: event(), onFocusChanged: event(),
      getLastFocused: async () => ({ id: f.window, focused: true }),
    },
    permissions: { contains: async () => f.allowed },
    idle: { onStateChanged: event(), setDetectionInterval() {}, queryState: (_, done) => done("active") },
    alarms: { get: async () => true, onAlarm: event() },
  }
  service("activity", chrome, {
    "./browserHistorySync": {
      getClientId: async () => "client", restoreBrowserHistorySyncAlarm() {},
      collectionPolicy: async offline => {
        f.policies++
        if (f.offline) { offline(); return }
        return { options: { enabled: true, idle: 5, media: true, merge: true }, blocked: [], barrier: 1 }
      },
    },
    "../config/api": { apiFetch: async (_, req) => {
      f.uploads.push(JSON.parse(req.body))
      return { ok: true }
    } },
  }, { Date: { now: () => f.now }, crypto: { randomUUID: () => String(f.now) } })
  return Object.assign(f, { chrome, tabs, tick: () => chrome.alarms.onAlarm.emit({ name: "tkActivityCheck" }) })
}

test("批量关闭后台页不重复采样、写存储或离线重试，关闭前台页保留连续时长", async () => {
  for (const offline of [false, true]) {
    const f = activity()
    await flush()
    f.offline = offline
    const writes = f.writes
    for (let id = 10; id < 110; id++) {
      f.now += 10
      f.tabs.onRemoved.emit(id, { windowId: 2 })
    }
    await flush()
    assert.equal(f.samples, 1)
    assert.equal(f.writes, writes)
    assert.equal(f.policies, 1)
    assert.equal(f.uploads.length, 1)
    f.tab = 2
    f.tabs.onRemoved.emit(1, { windowId: 1 })
    await flush()
    assert.equal(f.samples, 2)
    assert.equal(f.stored.last.url, url(2))
    assert.equal(f.stored.segments.length, 1)
    const [segment] = f.stored.segments
    assert.deepEqual([segment.url, segment.start, segment.end], [url(1), 1000, 2000])
    assert.ok(!("tabId" in segment) && !("tabId" in f.stored.last))
  }
})

test("切换标签的采样尚未结束时关闭新前台页，按队列内最新状态判断", async () => {
  const f = activity()
  await flush()
  let finish
  f.chrome.idle.queryState = (_, done) => { finish = done }
  f.now = 2000
  f.tab = 2
  f.tabs.onActivated.emit({ tabId: 2, windowId: 1 })
  await flush()
  f.now = 3000
  f.tab = 3
  f.tabs.onRemoved.emit(2, { windowId: 1 })
  f.chrome.idle.queryState = (_, done) => done("active")
  finish("active")
  await flush()
  assert.equal(f.stored.last.url, url(3))
  assert.deepEqual(f.stored.segments.map(s => [s.url, s.start, s.end]),
    [[url(1), 1000, 2000], [url(2), 2000, 3000]])
})

test("启动时无法确定前台页仍会核对，移出和接入窗口后重新取样", async () => {
  const f = activity(null)
  await flush()
  f.tab = 2
  f.tabs.onRemoved.emit(7, { windowId: 1 })
  await flush()
  assert.equal(f.stored.last.url, url(2))
  f.tab = 3
  f.tabs.onDetached.emit(2, { oldWindowId: 1 })
  await flush()
  assert.equal(f.stored.last.url, url(3))
  f.tab = 2
  f.window = 2
  f.tabs.onAttached.emit(2, { newWindowId: 2 })
  await flush()
  assert.equal(f.stored.last.url, url(2))
})

test("失去空闲检测权限后不补记未经核实的时长，恢复后重新计时", async () => {
  for (const mode of ["denied", "unavailable", "error"]) {
    const f = activity()
    await flush()
    const { idle, permissions } = f.chrome
    f.now = 2000
    if (mode === "denied") f.allowed = false
    if (mode === "unavailable") delete f.chrome.idle
    if (mode === "error") f.chrome.permissions = { contains: async () => { throw Error("权限检查失败") } }
    f.tick()
    await flush()
    assert.equal(f.stored.last, undefined)
    assert.equal(f.uploads.at(-1).available, false)
    assert.deepEqual(f.uploads.at(-1).segments, [])
    f.now = 3000
    f.allowed = true
    Object.assign(f.chrome, { idle, permissions })
    f.tick()
    await flush()
    assert.equal(f.stored.last.start, 3000)
    assert.deepEqual(f.uploads.at(-1).segments, [])
  }
})

test("工作空间忽略纯播放和图标变化，混合事件及窗口变化仍会保存", async () => {
  let timer, captures = 0, uploads = 0
  const session = { "tk.workspace.active": { id: "example", name: "测试", windowIds: [1], revision: 1 } }
  const chrome = {
    storage: { session: { get: async () => session, set: async data => Object.assign(session, data) } },
    windows: { onRemoved: event(), onFocusChanged: event(), getAll: async () => [{ id: 1 }] },
    tabs: {
      onCreated: event(), onUpdated: event(), onRemoved: event(), onActivated: event(),
      onAttached: event(), onDetached: event(), onMoved: event(),
    },
    tabGroups: { onUpdated: event() }, alarms: { create() {}, onAlarm: event() },
  }
  const { registerWorkspaceEvents } = service("workspaceSession", chrome, {
    "./workspaces": { captureWindows: async () => {
      captures++
      return { windows: [{ tabs: [{ title: String(captures) }] }] }
    } },
    "./browserClose": {},
    "../config/api": { apiFetch: async () => ({ ok: true, json: async () => ({ revision: ++uploads }) }) },
  }, {
    setTimeout(fn) { timer = fn; return fn },
    clearTimeout(fn) { if (fn === timer) timer = null },
  })
  async function runTimer() {
    const pending = timer
    timer = null
    pending?.()
    await flush()
  }
  registerWorkspaceEvents()
  await runTimer()
  for (let i = 0; i < 20; i++) {
    chrome.tabs.onUpdated.emit(1, { audible: i % 2 === 0 })
    await runTimer()
  }
  assert.equal(captures, 1)
  chrome.tabs.onUpdated.emit(1, { title: "新的页面", audible: true })
  const scheduled = timer
  chrome.tabs.onUpdated.emit(1, { mutedInfo: { muted: false }, favIconUrl: url(5) })
  assert.equal(timer, scheduled)
  await runTimer()
  assert.equal(uploads, 2)
  chrome.tabs.onDetached.emit(1, { oldWindowId: 1 })
  chrome.tabs.onAttached.emit(1, { newWindowId: 2 })
  await runTimer()
  assert.equal(uploads, 3)
})
