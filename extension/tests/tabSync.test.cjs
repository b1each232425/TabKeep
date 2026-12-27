// 只执行后台事件分发和标签同步代码，浏览器、存储、计时与网络均由测试模拟。
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const ts = require("typescript")

function compile(name) {
  const source = fs.readFileSync(path.join(__dirname, "../src", name + ".ts"), "utf8")
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  })
  return new Function("exports", "require", "chrome", "console", outputText)
}

const service = {}
compile("services/tabSync")(service, undefined, undefined, console)
const background = compile("background")
const settle = () => new Promise(resolve => setImmediate(resolve))

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

async function browser(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const listeners = {}
  const event = name => ({ addListener(fn) { listeners[name] = fn } })
  const reads = [], saves = [], posts = []
  const tab = { id: 1, title: "初始", url: "https://example.org/", active: true, pinned: false }
  const extra = []
  const tabs = {
    query: async () => {
      reads.push(tab.title)
      return [{ ...tab }, { ...tab, id: 2, incognito: true }, { ...tab, id: 3 }, ...extra]
    }
  }
  for (const name of ["onCreated", "onRemoved", "onMoved", "onAttached", "onUpdated", "onActivated", "onReplaced"])
    tabs[name] = event(name)
  const chrome = {
    tabs,
    alarms: { create() {}, onAlarm: event("alarm") },
    runtime: { onMessage: event("message"), onInstalled: event("install"), onStartup: event("start") }
  }
  const modules = {
    "./services/tabSync": service,
    "./services/restore": { originalTab: tab => tab },
    "./services/watchTabs": { checking: new Set([3]) },
    "./services/tabTools": { registerTabTools() {} },
    "./services/browserHistorySync": { restoreBrowserHistorySyncAlarm() {} },
    "./services/tabGroupArchive": {
      registerTabGroupArchiveBridge() {},
      activateTabGroupArchiveBridge(fn) { listeners.connect = fn },
      bridgeConnected: () => true,
      getBrowserIdentity: async () => ({ instanceId: "test", sessionId: "session" })
    },
    "./utils/indexedDB": { saveToIDB: async rows => { saves.push(rows) } },
    "./config/api": {
      ensureApiToken: async () => {},
      apiFetch: async (_, options) => { posts.push(JSON.parse(options.body)); return { ok: true } }
    }
  }
  background({}, name => modules[name] || {}, chrome, { log() {} })
  await settle()
  assert.deepEqual(posts, [[tab]])
  return { tab, extra, listeners, reads, saves, posts, async tick(ms) { t.mock.timers.tick(ms); await settle() } }
}

test("连续标题变化期间定期上报，停止后保留最后一次变化", async t => {
  const { tab, listeners, reads, posts, tick } = await browser(t)
  for (let i = 1; i <= 50; i++) {
    tab.title = String(i)
    listeners.onUpdated(1, { title: tab.title })
    await tick(100)
  }
  assert.deepEqual(posts.slice(1).map(rows => rows[0].title), ["20", "40"])
  await tick(300)
  assert.deepEqual(posts.at(-1), [tab])
  assert.equal(reads.length, 4)
})

test("批量事件合并读取，定时同步或重连后不补做多余的全量查询", async t => {
  const { tab, listeners, reads, saves, posts, tick } = await browser(t)
  for (let i = 0; i < 100; i++) listeners.onCreated(tab)
  await tick(300)
  assert.deepEqual([reads.length, saves.length, posts.length], [2, 1, 1])
  listeners.onMoved(1, {})
  listeners.connect()
  await settle()
  await tick(2000)
  assert.deepEqual([reads.length, saves.length, posts.length], [3, 1, 2])
  tab.active = false
  listeners.onActivated({ tabId: 2 })
  listeners.alarm({ name: "syncTabs" })
  await settle()
  await tick(2000)
  assert.deepEqual([reads.length, saves.length, posts.length], [4, 2, 3])
  assert.deepEqual(posts.at(-1), [tab])
})

test("预渲染替换标签后及时更新编号，不等待下一次定时同步", async t => {
  const { tab, listeners, posts, tick } = await browser(t)
  tab.id = 4
  listeners.onReplaced?.(4, 1)
  await tick(300)
  assert.deepEqual(posts.at(-1), [tab])
})

test("缺少有效编号的记录不写入，未提交的地址不影响整批格式或提前上传", async t => {
  const { tab, extra, listeners, posts, saves, tick } = await browser(t)
  extra.push({ ...tab, id: undefined }, { ...tab, id: -1 }, {
    id: 4, pendingUrl: "https://pending.example/", active: false, pinned: false
  })
  listeners.onCreated(extra.at(-1))
  await tick(300)
  assert.deepEqual(posts.at(-1), [tab, { id: 4, title: "", url: "", active: false, pinned: false }])
  assert.deepEqual(saves.at(-1).map(row => row.id), [1, 4])
})

for (const slow of ["上传", "保存"]) {
  test(slow + "阻塞期间，另一路继续同步，慢的一路只补写最新版本", async () => {
    const gate = deferred()
    const saves = [], posts = []
    let value = 1
    const sync = service.createTabSync(async () => [value], async rows => {
      saves.push(rows[0])
      if (slow === "保存" && saves.length === 1) await gate.promise
    }, () => true, async body => {
      posts.push(JSON.parse(body)[0])
      if (slow === "上传" && posts.length === 1) await gate.promise
    })
    const initial = sync()
    await settle()
    for (const next of [2, 3, 4]) {
      value = next
      void sync()
      await settle()
    }
    const [fastLog, slowLog] = slow === "上传" ? [saves, posts] : [posts, saves]
    assert.deepEqual(fastLog, [1, 2, 3, 4])
    assert.deepEqual(slowLog, [1])
    gate.resolve()
    await initial
    assert.deepEqual(slowLog, [1, 4])
    await sync()
    assert.deepEqual(slowLog, [1, 4])
  })
}

test("旧连接返回成功时，同一份快照仍需在新连接重新上报", async () => {
  const gate = deferred()
  const saves = [], posts = []
  const sync = service.createTabSync(async () => [1], async rows => { saves.push(rows) },
    () => true, async body => {
      posts.push(body)
      if (posts.length === 1) await gate.promise
    })
  const initial = sync()
  await settle()
  const forced = sync(true)
  await settle()
  assert.deepEqual(posts, ["[1]"])
  gate.resolve()
  await Promise.all([initial, forced])
  await sync()
  assert.deepEqual(saves, [[1]])
  assert.deepEqual(posts, ["[1]", "[1]"])
})

test("查询期间重连时只补查一次，旧查询结果不得发往新连接", async () => {
  const gate = deferred()
  const posts = []
  let queries = 0
  const sync = service.createTabSync(async () => {
    if (++queries === 1) await gate.promise
    return [queries]
  }, async () => {}, () => true, async body => { posts.push(body) })
  const initial = sync()
  await settle()
  for (let i = 0; i < 100; i++) void sync(i === 50)
  assert.equal(queries, 1)
  gate.resolve()
  await initial
  assert.equal(queries, 2)
  assert.deepEqual(posts, ["[2]"])
})

test("队列等待时断开连接，跳过尚未发送的快照，恢复后全量补发", async () => {
  const gate = deferred()
  const saves = [], posts = []
  let connected = true, value = 1
  const sync = service.createTabSync(async () => [value], async rows => { saves.push(rows) },
    () => connected, async body => {
      posts.push(body)
      if (posts.length === 1) await gate.promise
    })
  const initial = sync()
  await settle()
  value = 2
  void sync()
  await settle()
  connected = false
  gate.resolve()
  await initial
  assert.deepEqual(posts, ["[1]"])
  connected = true
  await sync(true)
  assert.deepEqual(saves, [[1], [2]])
  assert.deepEqual(posts, ["[1]", "[2]"])
})

test("响应丢失后即使回到上次成功状态也要补写，同轮触发只读取一次", async t => {
  t.mock.method(console, "warn", () => {})
  const posts = []
  let queries = 0, value = 1
  const sync = service.createTabSync(async () => { queries++; return [value] },
    async () => {}, () => true, async body => {
      posts.push(body)
      if (posts.length === 2) throw Error("响应丢失")
    })
  await Promise.all(Array.from({ length: 100 }, () => sync()))
  assert.equal(queries, 1)
  value = 2
  await sync()
  value = 1
  await sync()
  await sync()
  assert.deepEqual(posts, ["[1]", "[2]", "[1]"])
})
