const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const ts = require("typescript")

const code = new Map()
function service(name, chrome, dependencies = {}) {
  if (!code.has(name)) {
    const source = fs.readFileSync(path.join(__dirname, "../src/services", name + ".ts"), "utf8")
    const js = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText
    code.set(name, new Function("exports", "chrome", "require", js))
  }
  const exports = {}
  code.get(name)(exports, chrome, key => dependencies[key])
  return exports
}

function store(values = {}) {
  return {
    values,
    async get(keys) {
      return structuredClone(keys ? Object.fromEntries([keys].flat().map(k => [k, values[k]])) : values)
    },
    async set(data) { Object.assign(values, structuredClone(data)) },
    async remove(keys) { for (const key of [keys].flat()) delete values[key] }
  }
}

function fixture() {
  const local = store()
  const tabs = [1, 2, 3].map(id => ({
    id, url: "https://example.org/" + id, title: "网页 " + id, active: id === 1, windowId: 10, groupId: -1,
  }))
  let next = 10
  const event = () => ({ addListener(fn) { this.fire = fn } })
  const chrome = {
    runtime: { getURL: name => "chrome-extension://test/" + name, onInstalled: event(), onMessage: event() },
    storage: { local, session: store() },
    windows: { getLastFocused: async () => ({ id: 10 }), update: async () => {} },
    tabGroups: { query: async () => [] },
    tabs: {
      query: async () => structuredClone(tabs),
      get: async id => structuredClone(tabs.find(tab => tab.id === id)),
      create: async data => {
        const tab = { id: next++, groupId: -1, ...data }
        tabs.push(tab)
        return tab
      },
      update: async (id, data) => Object.assign(tabs.find(t => t.id === id), data),
      remove: async id => {
        const index = tabs.findIndex(tab => tab.id === id)
        if (index >= 0) tabs.splice(index, 1)
      },
      onUpdated: event(), onActivated: event(), onRemoved: event(),
    }
  }
  const restore = service("restore", chrome)
  const f = { chrome, tabs, local, restore }
  f.restart = () => {
    chrome.storage.session = store()
    const tools = service("tabTools", chrome, {
      "./restore": restore,
      "./watchTabs": { checking: new Set() },
      "./workspaceSession": { registerWorkspaceEvents() {} },
      "./workspaces": {
        visitKey: id => "visit-" + id, cleanupGraceKey: id => "grace-" + id,
        seenKey: url => "seen-" + url, browserVisit: () => 0, restoringWindow: async () => false,
      },
    })
    tools.registerTabTools()
    f.run = tools.runTabTool
    f.scan = () => f.run({ action: "scan" })
    f.undo = () => f.run({ action: "undo" })
  }
  f.restart()
  f.clean = async () => {
    await chrome.storage.session.set({ "tk.http.2": tabs[1].url, "tk.http.3": tabs[2].url })
    const { rows } = await f.scan()
    return f.run({ action: "clean", pages: rows })
  }
  return f
}

test("重载时只有尚未唤醒且已丢失的休眠标签可再次撤销", async () => {
  const f = fixture()
  assert.match((await f.clean()).message, /已关闭 2 页/)
  assert.match((await f.undo()).message, /2 \/ 2/)
  assert.equal(f.tabs[1].url, "https://example.org/2")
  const pending = f.tabs[2]
  assert.equal(f.restore.pendingPage(pending.url).url, "https://example.org/3")
  assert.equal((await f.scan()).undo, false)
  assert.ok((await f.undo()).error)
  assert.equal(f.tabs.length, 3)
  f.restart()
  assert.equal((await f.scan()).undo, false)
  await f.chrome.tabs.remove(pending.id)
  f.restart()
  assert.equal((await f.scan()).undo, true)
  assert.match((await f.undo()).message, /1 \/ 1/)
  assert.deepEqual(f.tabs.map(t => t.url), [1,2,3].map(id => "https://example.org/" + id))
  assert.equal((await f.scan()).undo, false)
})

test("撤销后主动关闭或唤醒占位页均不再保留可恢复地址", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  for (const wake of [true, false]) {
    const f = fixture()
    await f.clean()
    await f.undo()
    const pending = f.tabs[2]
    const source = f.restore.pendingPage(pending.url)
    if (wake) {
      await f.restore.bindWaiting(pending.id, source)
      pending.url = source.url
      f.chrome.tabs.onUpdated.fire(pending.id, { url: source.url }, pending)
    } else {
      await f.chrome.tabs.remove(pending.id)
      f.chrome.tabs.onRemoved.fire(pending.id, { isWindowClosing: false })
    }
    await new Promise(resolve => setImmediate(resolve))
    f.restart()
    assert.equal((await f.scan()).undo, false)
    assert.deepEqual(f.local.values["tk.lastCleanup"], [])
  }
})

test("撤销清单无法落盘时不执行关闭，旧版记录仍可恢复", async () => {
  const f = fixture()
  const original = f.local.set
  f.local.values["tk.lastCleanup"] = [{ id: 12, url: "https://previous.test/", title: "上一批" }]
  f.local.set = async data => {
    if (Object.keys(data).some(k => /cleanup/i.test(k))) throw Error("存储空间不足")
    await original(data)
  }
  const result = await f.clean()
  assert.ok(result.error)
  assert.equal(f.tabs.length, 3)
  f.local.set = original
  await f.undo()
  assert.equal(f.tabs.at(-1).url, "https://previous.test/")
})

test("批量关闭后记录写入中断，重启仅找回确实关闭的网页", async () => {
  const f = fixture()
  const original = f.local.set
  f.local.set = async data => {
    if ("tk.lastCleanup" in data) throw Error("写入中断")
    await original(data)
  }
  const remove = f.chrome.tabs.remove
  f.chrome.tabs.remove = async id => {
    if (id === 2) throw Error("用户已移动网页")
    await remove(id)
  }
  await f.clean()
  assert.deepEqual(f.tabs.map(tab => tab.id), [1, 2])
  f.local.set = original
  f.restart()
  assert.equal((await f.scan()).undo, true)
  assert.match((await f.undo()).message, /1 \/ 1/)
  assert.deepEqual(f.tabs.map(t => t.url), [1,2,3].map(id => "https://example.org/" + id))
})

const settled = () => new Promise(resolve => setImmediate(resolve))

test("普通标签批量关闭不逐个读取撤销状态，清理访问时间只读取键名", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const f = fixture()
  await settled()
  let reads = 0, names = 0, all = 0
  const session = f.chrome.storage.session
  const get = session.get
  session.get = keys => { reads++; return get(keys) }
  const original = f.local.get
  f.local.get = keys => { if (!keys) all++; return original(keys) }
  f.local.getKeys = async () => { names++; return Object.keys(f.local.values) }
  await f.local.set({ "tk.seen.closed": 1, "other": "ignored" })
  for (let id = 110; id < 210; id++) f.chrome.tabs.onRemoved.fire(id, { isWindowClosing: false })
  t.mock.timers.tick(2001)
  await settled()
  assert.deepEqual([reads, names, all], [0, 1, 0])
  assert.equal(f.local.values["tk.seen.closed"], undefined)
  assert.equal(f.local.values.other, "ignored")
})

test("重启后标签编号复用到不同网页，仍可找回清理中断的原链接", async () => {
  const f = fixture()
  f.local.values["tk.preparingCleanup"] = [
    { id: 2, title: "旧页面", url: "https://old.example/" },
    { id: 3, title: "仍在", url: f.tabs[2].url }
  ]
  assert.match((await f.undo()).message, /1 \/ 1/)
  assert.equal(f.tabs.at(-1).url, "https://old.example/")
})

test("存在撤销占位页时，连续扫描每次只取一次标签列表且不重复写绑定", async () => {
  const f = fixture()
  await f.clean()
  await f.undo()
  await settled()
  let queries = 0, writes = 0
  const query = f.chrome.tabs.query
  f.chrome.tabs.query = args => { queries++; return query(args) }
  const set = f.chrome.storage.session.set
  f.chrome.storage.session.set = data => { writes++; return set(data) }
  for (let n = 0; n < 10; n++) assert.equal((await f.scan()).undo, false)
  assert.deepEqual([queries, writes], [10, 0])
})

test("清理 150 个重复标签只枚举一次窗口，逐一复查保留页", async () => {
  const f = fixture()
  const keeper = f.tabs[0]
  f.tabs.splice(1, 2, ...Array.from({ length: 150 }, (_, i) => ({ ...keeper, active: false, id: 2 + i })))
  const { rows } = await f.scan()
  assert.equal(rows.length, 150)
  const before = f.chrome.tabs.query
  const get = f.chrome.tabs.get
  let queries = 0, verified = 0
  f.chrome.tabs.query = args => { queries++; return before(args) }
  f.chrome.tabs.get = id => { if (id === keeper.id) verified++; return get(id) }
  const result = await f.run({ action: "clean", pages: rows })
  assert.equal(f.tabs.length, 1)
  assert.match(result.message, /已关闭 150 页/)
  assert.deepEqual([queries, verified], [1, 150])
})

test("批量清理中保留页改地址、进入导航或移出窗口时，不再关闭剩余副本", async () => {
  for (const change of [{ url: "https://other.test" }, { pendingUrl: "https://other.test" }, { windowId: 22 }]) {
    const f = fixture()
    f.tabs[1].url = f.tabs[0].url
    f.tabs[2].url = f.tabs[0].url
    const { rows } = await f.scan()
    const remove = f.chrome.tabs.remove
    f.chrome.tabs.remove = async id => { await remove(id); Object.assign(f.tabs[0], change) }
    const result = await f.run({ action: "clean", pages: rows })
    assert.match(result.message, /已关闭 1 页/)
    assert.equal(f.tabs.length, 2)
    assert.equal(f.tabs[1].url, "https://example.org/1")
  }
})

test("最后复核时被移往另一窗口的重复页不会关闭", async () => {
  const f = fixture()
  f.tabs[1].url = f.tabs[0].url
  const { rows } = await f.scan()
  const get = f.chrome.tabs.get
  const session = f.chrome.storage.session
  const read = session.get
  session.get = async keys => {
    if (Array.isArray(keys) && keys.length === 5) f.tabs[1].windowId = 33
    return read(keys)
  }
  const result = await f.run({ action: "clean", pages: rows })
  assert.match(result.message, /已关闭 0 页/)
  assert.equal((await get(2)).windowId, 33)
})
