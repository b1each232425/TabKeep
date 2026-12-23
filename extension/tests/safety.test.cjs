// 只运行真实服务模块的逻辑，浏览器、存储和本机服务均由测试隔离。
const { test } = require("node:test")
const assert = require("node:assert/strict")
const ts = require("typescript")
const fs = require("node:fs")
const path = require("node:path")
const scripts = new Map()

test("抖音后台搜索和评论使用登录态，不访问任何标签页", async t => {
  const calls = []
  const {topicTool} = service("topicTool",new Proxy({}, {get(_,key){calls.push(key);throw Error()}}))
  const cmd = {mode:"searchBackground",provider:"douyin",query:"blg",page:2}
  const f = t.mock.method(globalThis,"fetch",async () => new Response(
    '{"data":[{"aweme_info":{"aweme_id":7123456789123456789,"desc":"blg","create_time":1700000000}}],"has_more":1}'))
  const result = await topicTool(cmd)
  const [url,options] = f.mock.calls[0].arguments
  assert.equal(options.credentials,"include")
  assert.equal(new URL(url).searchParams.get("keyword"),"blg")
  assert.equal(new URL(url).searchParams.get("offset"),"10")
  assert.equal(result.items[0].url,"https://www.douyin.com/video/7123456789123456789")
  assert.equal(result.hasMore,true)
  for (const [body,state,failure] of [['{"data":[]}',"connected"],['',"unknown","empty_body"],
      ['{}',"unknown","format"],['{"status_code":8}',"verify","restricted"],
      ['{"status_code":0,"status_msg":"risk control"}',"verify","risk"],
      ['{"status_msg":"访问过于频繁"}',"verify","rate_limit"],
      ['{"verify_url":"https://example.org/"}',"verify","verification"],
      ['{"status_msg":"请登录"}',"signedOut"]]) {
    f.mock.mockImplementation(async()=>new Response(body))
    const r = await topicTool(cmd)
    assert.equal(r.state,state)
    assert.equal(r.failure,failure)
  }
  f.mock.mockImplementation(async()=>new Response('{"comments":[{"cid":91,"text":"回复"}]}'))
  const reply = await topicTool({mode:"comments",provider:"douyin",videoId:"123"})
  assert.equal(reply.comments[0].content,"回复")
  assert.deepEqual(calls,[])
})

test("抖音只复用同站同关键词搜索页，允许附加参数并在注入时核对完整网址", async () => {
  const url = "https://www.douyin.com/search/blg?type=general#top"
  const tabs = [{id:1,url:"https://example.org/search/blg"}, {id:2,url:url.replace("blg","blg2")},
    {id:3,url,incognito:true}, {id:4,url,discarded:true}]
  const {topicTool} = service("topicTool", {
    tabs:{query:async()=>tabs},
    scripting:{executeScript:async({target,args})=>[{result:{state:"connected",id:target.tabId,url:args[3]}}]}
  })
  const cmd = {mode:"searchExisting",provider:"douyin",query:"blg"}
  assert.equal((await topicTool(cmd)).state,"closed")
  tabs.push({id:5,url})
  assert.deepEqual(await topicTool(cmd),{state:"connected",id:5,url})
})

test("抖音登录识别区分本人主页、普通页面、登录入口和安全验证", async () => {
  const location = {protocol:"https:", hostname:"www.douyin.com", pathname:"/user/self"}
  let label = "编辑资料"
  const document = {
    title:"抖音精选",
    querySelectorAll(selector) {
      const node = {textContent:label, childElementCount:0, getClientRects:()=>[{}]}
      if (selector.startsWith("button,") || (selector.startsWith("header button") && label === "登录")) return [node]
      return []
    }
  }
  const chrome = {
    tabs:{get:async()=>({url:"https://www.douyin.com/user/self",status:"loading"})},
    scripting:{executeScript:async({func,args})=>[{
      result:new Function("document","location","args","return (" + func.toString() + ")(...args)")(document,location,args)
    }]}
  }
  const {topicTool} = service("topicTool",chrome)
  const poll = async () => (await topicTool({mode:"poll",provider:"douyin",tabId:12})).state
  assert.equal(await poll(),"connected")
  location.pathname = "/"
  assert.equal(await poll(),"unknown")
  label = "登录"
  assert.equal(await poll(),"signedOut")
  document.title = "安全验证"
  assert.equal(await poll(),"verify")
})

test("知乎评论仅请求对应原文，不创建或操作标签页", async t => {
  const {topicTool} = service("topicTool", {})
  const cmd = {mode:"comments", provider:"zhihu"}
  const fetchMock = t.mock.method(globalThis,"fetch",async (url,options)=>{
    assert.equal(options.credentials,"include")
    return new Response('{"data":[{"id":1234567890123456789,"content":"<p>反馈</p>","like_count":2}]}')
  })
  for (const kind of ["articles","answers","questions"]) {
    const r = await topicTool({...cmd,videoId:kind+"_123"})
    assert.equal(r.comments[0].content,"反馈")
    assert.equal(r.comments[0].id,"1234567890123456789")
    assert.ok(fetchMock.mock.calls.at(-1).arguments[0].includes("/"+kind+"/123/root_comment?"))
  }
  assert.equal((await topicTool({...cmd,videoId:"answers_123/other"})).state,"error")
  assert.equal(fetchMock.mock.callCount(),3)
  fetchMock.mock.mockImplementation(async()=>new Response("",{status:403}))
  assert.equal((await topicTool({...cmd,videoId:"answers_123"})).state,"verify")
})

function service(name, chrome, imports = {}) {
  if (!scripts.has(name)) {
    const file = path.join(__dirname, "../src/services", name + ".ts")
    const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    })
    scripts.set(name, new Function("exports", "require", "chrome", "navigator", outputText))
  }
  const exports = {}
  scripts.get(name)(exports, key => {
    assert.ok(key in imports, "未模拟依赖 " + key)
    return imports[key]
  }, chrome, { userAgent: "Chrome" })
  return exports
}

test("监控预览按出错字段提示，避免把选区错误误报为间隔不符", async () => {
  let receive, detail
  const event = { addListener() {} }
  service("watchWorker", {
    runtime: { onMessage: { addListener(fn) { receive = fn } } },
    alarms: { onAlarm: event, get: async () => ({}) },
    notifications: { onClicked: event }
  }, {
    "../config/api": { apiFetch: async () => Response.json({ detail }, { status: 422 }) },
    "./watchCapture": {},
    "./browserHistorySync": {},
    "./watchTabs": {}
  })
  async function preview(field) {
    detail = [{ loc: ["body", "config", field], input: "私有选区" }]
    const result = await new Promise(resolve => {
      receive({ type: "WATCH_PREVIEW", payload: {} }, { tab: {} }, resolve)
    })
    assert.doesNotMatch(result.error, /私有选区/)
    return result.error
  }
  assert.match(await preview("minutes"), /检查间隔/)
  assert.match(await preview("name"), /监控名称/)
  assert.doesNotMatch(await preview("rows"), /名称|关键词|间隔/)
})

test("指标截图仅允许当前普通网页，切换标签页时丢弃截图", async () => {
  let captures = 0, activated
  const tab = { id: 7, windowId: 1, active: true, url: "https://example.org/" }
  const sender = { tab, frameId: 0, url: tab.url }
  const request = { width: 800, height: 600, clips: [{ x: 5, y: 3, w: 50, h: 20 }] }
  const { captureMetrics } = service("watchCapture", { tabs: {
    get: async () => tab,
    onActivated: {
      addListener(fn) { activated = fn },
      removeListener(fn) { assert.equal(activated, fn); activated = undefined }
    },
    async captureVisibleTab() {
      captures++
      activated({ windowId: 1 })
      return "discard"
    }
  } })
  for (const override of [{ tab: { ...tab, active: false } }, { tab: { ...tab, incognito: true } },
                           { frameId: 2 }, { url: "https://other.example/" }]) {
    await assert.rejects(captureMetrics({ ...sender, ...override }, request))
  }
  await assert.rejects(captureMetrics(sender, { ...request, width: 40 }))
  assert.equal(captures, 0)
  await assert.rejects(captureMetrics(sender, request), /切换/)
  assert.equal(captures, 1)
  assert.equal(activated, undefined)
})

function groupingFixture() {
  const tabs = [1, 2, 3, 4, 5, 6, 7].map(id => ({
    id, windowId: id === 4 ? 20 : 10, url: `https://site${id}.example/`,
    pinned: id === 5, incognito: id === 6, groupId: 90
  }))
  const calls = []
  const marked = []
  const chrome = {
    tabs: {
      query: async ({ windowId, currentWindow }) =>
        tabs.filter(tab => tab.windowId === (currentWindow ? 20 : windowId)),
      get: async id => tabs.find(tab => tab.id === id),
      group: async options => calls.push(options)
    },
    tabGroups: { update: async () => {} }
  }
  const api = { apiFetch: async () => Response.json({ result: { 1: "A", 2: "B", 3: "C", 4: "D" } }) }
  const { organizeTabs, groupingTool } = service("tabGrouping", chrome, {
    "../config/api": api,
    "../utils/tabUtils": service("../utils/tabUtils", chrome),
    "./restore": { originalTab: tab => tab },
    "./watchTabs": { checking: new Set([7]) },
    "./tabGroupArchive": { markTabKeepManagedGroup: async id => marked.push(id) }
  })
  return { organizeTabs, groupingTool, chrome, tabs, api, calls, marked }
}

test("应用预览不重复分类，跳过跳转、固定和移走的标签", async () => {
  const { groupingTool, tabs, api, calls } = groupingFixture()
  api.apiFetch = async () => { throw new Error("不应调用模型") }
  for (const tab of tabs) tab.windowId = 20
  const snapshot = await groupingTool({ action: "group-preview" })
  assert.equal(calls.length, 0)
  assert.ok(snapshot.tabs.length)
  const result = Object.fromEntries(snapshot.tabs.map(t => [t.id, "预览组"]))
  const first = snapshot.tabs[0]
  tabs.find(t => t.id === first.id).url = "https://changed.example/"
  tabs[1].pinned = true
  tabs[2].windowId = 10
  const applied = await groupingTool({ ...snapshot, result, action: "group-apply" })
  assert.equal(applied.skipped, 3)
  assert.deepEqual(calls.flatMap(c => c.tabIds), snapshot.tabs.slice(3).map(t => t.id))
})

test("智能整理允许三个独立主题各建一组，只操作发起窗口", async () => {
  const { organizeTabs, calls, marked } = groupingFixture()
  const result = await organizeTabs("CLASSIFY_AND_GROUP_TABS", 10)
  assert.deepEqual(calls, [1, 2, 3].map(id => ({ tabIds: [id], createProperties: { windowId: 10 } })))
  assert.deepEqual(marked, [1, 2, 3])
  assert.equal(service("floatingActions", {}).groupingMessage(result), "已按主题分为 3 组")
})

test("跳过移走、监控和固定标签，未分类标签归入其他", async () => {
  const { organizeTabs, api, tabs, calls } = groupingFixture()
  api.apiFetch = async (_, request) => {
    assert.deepEqual(JSON.parse(request.body).tabs.map(tab => tab.id), [1, 2, 3])
    tabs[0].windowId = 20
    return Response.json({ result: { 1: "A", 2: "未分类", 3: "B", 5: "C", 7: "C" } })
  }
  const result = await organizeTabs("CLASSIFY_AND_GROUP_TABS", 10)
  assert.deepEqual(calls.map(c => c.tabIds), [[3], [2]])
  assert.equal(result.result[2], "其他")
  assert.equal(result.createdGroups, 2)
})

test("按域名整理仍只合并同一窗口内至少两个页面", async () => {
  const { organizeTabs, tabs, calls } = groupingFixture()
  tabs[3].url = tabs[0].url
  assert.equal((await organizeTabs("CREATE_TAB_GROUPS", 10)).createdGroups, 0)
  tabs[1].url = tabs[0].url
  await organizeTabs("CREATE_TAB_GROUPS", 10)
  assert.deepEqual(calls, [{ tabIds: [1, 2], createProperties: { windowId: 10 } }])
})

test("悬浮球按实际完成数提示，区分部分失败和全部失败", async () => {
  const { organizeTabs, chrome, marked } = groupingFixture()
  const { groupingMessage } = service("floatingActions", {})
  chrome.tabGroups.update = async (_, { title }) => {
    if (title === "B") throw new Error("update failed")
  }
  const result = await organizeTabs("CLASSIFY_AND_GROUP_TABS", 10)
  assert.deepEqual(marked, [1, 3])
  assert.equal(groupingMessage(result), "已按主题分为 2 组，另有 1 组未完成")
  chrome.tabs.group = async () => { throw new Error("group failed") }
  const failed = await organizeTabs("CLASSIFY_AND_GROUP_TABS", 10)
  assert.throws(() => groupingMessage(failed), /未能完成分组/)
  assert.throws(() => groupingMessage({ result: { 1: "旧响应" } }), /没有收到建组结果/)
})

test("未分类、空名称和遗漏的标签合并到一个其他组", async () => {
  const { organizeTabs, api, calls, chrome } = groupingFixture()
  api.apiFetch = async () => Response.json({ result: { 1: "未分类", 2: " " } })
  const titles = []
  chrome.tabGroups.update = async (_, { title }) => titles.push(title)
  await organizeTabs("CLASSIFY_AND_GROUP_TABS", 10)
  assert.deepEqual(titles, ["其他"])
  assert.deepEqual(calls.map(c => c.tabIds), [[1, 2, 3]])
})

test("一键连接只发送摘要，合并重复点击，并以本机服务的验证为准", async () => {
  let calls = 0
  let sent = null
  let connected = true
  const pair = service("desktopPair", { runtime: {
    async sendNativeMessage(host, data) {
      calls++
      sent = { host, data }
      return { ok: true }
    }
  } }, { "../config/api": {
    ensureApiToken: async () => "a".repeat(64),
    apiFetch: async () => Response.json(connected ? { connected } : { code: "012345" })
  } })
  assert.equal(calls, 0)
  const first = pair.connectDesktop()
  assert.equal(pair.connectDesktop(), first)
  assert.deepEqual(await first, { connected: true })
  assert.match(sent.host, /^com\.tabkeep\.desktop(\.dev)?$/)
  assert.deepEqual(sent.data, {
    browser: "chrome",
    digest: require("node:crypto").createHash("sha256").update("a".repeat(64)).digest("hex")
  })
  assert.equal(calls, 1)
  connected = false
  assert.deepEqual(await pair.connectDesktop(), { connected: false, code: "012345" })
})

test("本机通信不可用时保留配对码，服务离线时不假报成功", async () => {
  let online = true
  const pair = service("desktopPair", { runtime: {} }, { "../config/api": {
    ensureApiToken: async () => "b".repeat(64),
    apiFetch: async () => online ? Response.json({ code: "000001" }) : new Response(null, { status: 503 })
  } })
  assert.deepEqual(await pair.connectDesktop(), { connected: false, code: "000001" })
  online = false
  await assert.rejects(pair.connectDesktop())
})

test("自动保存遇到版本冲突后停止重复提交，保留窗口和原版本", async () => {
  const session = store()
  await session.set({ "tk.workspace.active": { id: "w", revision: 12, name: "测试", windowIds: [1] } })
  let requests = 0
  const { workspaceCommand } = service("workspaceSession", {
    storage: { session, local: store() }, windows: { getAll: async () => [{ id: 1 }] }
  }, {
    "../config/api": { apiFetch: async () => { requests++; return { ok: false, status: 409 } } },
    "./workspaces": { captureWindows: async () => ({ windows: [win(1)] }) },
    "./browserClose": {}
  })
  await workspaceCommand({ action: "workspace-sync" })
  await workspaceCommand({ action: "workspace-sync" })
  const { active } = await workspaceCommand({ action: "workspace-status" })
  assert.equal(requests, 1)
  assert.equal(active.revision, 12)
  assert.deepEqual(active.windowIds, [1])
  assert.match(active.warning, /另存/)
})

test("悬浮球订阅 NGA 只提交板块地址，跳过帖子页和无效编号", () => {
  const { siteTarget } = service("siteTarget", {})
  for (const [host, query, expected] of [
    ["bbs.nga.cn", "fid=-7&page=2", "fid=-7"],
    ["nga.178.com", "stid=123&order_by=postdatedesc", "stid=123"],
    ["ngabbs.com", "fid=489&stid=42", "fid=489"],
  ]) {
    const target = siteTarget(new URL(`https://${host}/thread.php?${query}#list`))
    const url = "https://bbs.nga.cn/thread.php?" + expected
    assert.equal(target.endpoint, "/news/sources")
    assert.equal(target.url, url)
    assert.deepEqual(target.body, { url })
  }
  for (const page of ["read.php?tid=42&fid=7", "thread.php", "thread.php?fid=abc", "thread.php?stid=1234567890123"]) {
    assert.equal(siteTarget(new URL("https://bbs.nga.cn/" + page)), null)
  }
  assert.equal(siteTarget(new URL("https://bbs.nga.cn.example.org/thread.php?fid=7")), undefined)
})

function store() {
  const data = {}
  return {
    get: async () => structuredClone(data),
    remove: async key => { delete data[key] },
    set: async fields => Object.assign(data, structuredClone(fields)),
  }
}

function win(id, grouped = false) {
  return { id, tabs: [{ id: id * 10, windowId: id, groupId: grouped ? id : -1,
    index: 0, url: "https://example.org/" + id, pinned: false }] }
}

function fixture() {
  const windows = [win(1, true), win(2)]
  const all = () => windows.flatMap(w => w.tabs)
  const f = { windows, removed: [], statuses: [], snapshots: 0, searches: [], checking: new Set() }
  const chrome = {
    runtime: { getURL: name => "chrome-extension://test/" + name },
    storage: { local: store(), session: store() },
    scripting: { executeScript: async () => f.frames ?? [{ result: false }] },
    extension: { isAllowedFileSchemeAccess: async () => false },
    windows: {
      getAll: async () => structuredClone(windows),
      get: async id => structuredClone(windows.find(w => w.id === id)),
    },
    tabGroups: { query: async () => all().filter(t => t.groupId >= 0)
      .map(t => ({ id: t.groupId, windowId: t.windowId, title: "测试", color: "blue" })) },
    tabs: {
      get: async id => structuredClone(all().find(t => t.id === id)),
      query: async ({ groupId }) => structuredClone(all().filter(t => groupId == null || groupId === t.groupId)),
      ungroup: async ids => { for (const t of all()) if (ids.includes(t.id)) t.groupId = -1 },
      remove: async ids => {
        if (!Array.isArray(ids)) ids = [ids]
        if (ids.includes(f.failTab)) throw Error("关闭被取消")
        f.removed.push(...ids)
        for (const w of windows) w.tabs = w.tabs.filter(t => !ids.includes(t.id))
      },
    },
    alarms: { clear: async () => true },
    permissions: { contains: async () => !!f.permission },
    history: { search: async filter => { f.searches.push(filter); return [] } },
  }
  const response = data => ({ ok: true, json: async () => data })
  const apiFetch = async (url, opts) => {
    if (url === "/connections/verify") return { ok: !f.revoked }
    if (url === "/history/collection") return f.policy ? response(f.policy) : { ok: false }
    const body = JSON.parse(opts.body)
    if (url === "/news/interests/history-visits") {
      f.sent = body.visits
      return response({ accepted: body.visits.length })
    }
    if (url === "/read-later") {
      f.onSave?.()
      return response({ saved: f.saved ?? 0 })
    }
    if (url === "/connections/close-result") {
      f.statuses.push(body)
      return response({})
    }
    assert.equal(url, "/tab-groups/snapshot")
    f.snapshots++
    await f.onSnapshot?.(f.snapshots)
    return response({ assignments: f.missing ? [] : body.groups.map(g => ({
      nativeGroupId: g.nativeGroupId, archiveId: "saved-" + g.nativeGroupId,
    })) })
  }
  f.chrome = chrome
  f.restart = () => {
    const deps = { "../config/api": { apiFetch }, "./watchTabs": { checking: f.checking },
      "./browserClose": service("browserClose", chrome, {
        "./watchTabs": { checking: f.checking }, "./restore": service("restore", chrome),
      }), "./workspaces": {}, "./workspaceSession": {},
      "./restore": service("restore", chrome) }
    deps["./workspaces"] = f.workspace = service("workspaces", chrome, deps)
    const tools = service("tabTools", chrome, deps)
    f.scan = () => tools.runTabTool({ action: "scan", idleHours: 1 })
    f.clean = pages => tools.runTabTool({ action: "clean", idleHours: 1, pages })
    f.later = () => tools.runTabTool({ action: "later", ids: [20] })
    f.close = service("tabGroupArchive", chrome, { ...deps, "./tabTools": tools, "./topicTool": {}, "./steamForum": {}, "./tabGrouping": {} }).archiveGroupsForBrowserClose
    f.history = service("browserHistorySync", chrome, deps)
  }
  f.restart()
  return f
}

test("已分组和休眠页可清理，保存失败或保存期间刚访问则不关闭", async () => {
  const f = fixture()
  const old = Date.now() - 3 * 3600000
  for (const w of f.windows) w.tabs[0].lastAccessed = old
  Object.assign(f.windows[1].tabs[0], { discarded: true, status: "loading" })
  const { rows } = await f.scan()
  assert.equal(rows.length, 2)
  assert.equal(rows[0].group, "测试")
  assert.equal(rows[1].sleeping, true)
  assert.match((await f.clean(rows)).error, /保存失败/)
  assert.deepEqual(f.removed, [])
  f.saved = 2
  f.onSave = () => f.chrome.storage.session.set({ "tk.page.10": { url: rows[0].url, time: Date.now() } })
  await f.clean(rows)
  assert.deepEqual(f.removed, [20])
  f.onSave = undefined
  f.saved = 1
  await f.chrome.storage.session.set({ "tk.page.10": { url: rows[0].url, time: old } })
  await f.clean(rows)
  assert.deepEqual(f.removed, [20, 10])
})

test("工作空间跨窗口恢复后保留访问时间，保护期结束后按原时间清理延迟加载页", async () => {
  const f = fixture()
  const { chrome, workspace } = f
  const old = Date.now() - 5 * 3600000
  f.windows.splice(0, 1)
  const tabs = f.windows[0].tabs
  tabs[0].active = true
  tabs.push({ ...tabs[0], id: 21, index: 1, active: false, url: "https://example.org/lazy" })
  await chrome.storage.session.set({ "tk.page.21": { url: tabs[1].url, time: old } })
  const saved = await workspace.captureWindows()
  assert.equal(saved.windows[0].tabs[1].lastVisitedAt, old)
  chrome.windows.create = async ({url}) => {
    f.windows[0] = { id: 3, tabs: url.map((url, i) => ({
      id: 30 + i, index: i, windowId: 3, url, active: !i, groupId: -1,
    })) }
    return { id: 3 }
  }
  chrome.windows.update = chrome.tabs.update = async () => {}
  assert.equal((await workspace.restoreWindows(saved.windows)).incomplete, 0)
  assert.deepEqual((await f.scan()).skipped, { "恢复保护中": 2 })
  await chrome.storage.session.set({ [workspace.cleanupGraceKey(31)]: Date.now() - 1 })
  const { rows } = await f.scan()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].idleHours, 5)
  assert.equal(rows[0].url, tabs[1].url)
  f.saved = 1
  await f.clean(rows)
  assert.deepEqual(f.removed, [31])
})

test("Steam 仅请求指定讨论区，过滤外链和账号信息，遇到确认页停止", async t => {
  const { steamForum } = service("steamForum", {}, { "linkedom/worker": await import("linkedom/worker") })
  const url = "https://steamcommunity.com/app/620/discussions/0/"
  const fetch = t.mock.method(globalThis, "fetch", async (address, options) => {
    assert.equal(address, url + "?l=schinese")
    assert.equal(options.credentials, "include")
    return new Response(`<html><head><title>Portal 2 :: Steam Community</title></head><body>
      <script>privateSession</script><div class="forum_topic"><a class="forum_topic_overlay" href="${url}42/"></a>
      <div class="forum_topic_name">Demo</div></div>
      <div class="forum_topic"><a class="forum_topic_overlay" href="https://example.org/"></a>
      <div class="forum_topic_name">External</div></div></body></html>`)
  })
  assert.equal((await steamForum(url + "?other")).state, "invalid")
  assert.equal(fetch.mock.callCount(), 0)
  const result = await steamForum(url)
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].title, "Demo")
  assert.ok(!JSON.stringify(result).includes("privateSession"))
  fetch.mock.mockImplementation(async () => new Response("<html><body>agegate</body></html>"))
  assert.equal((await steamForum(url)).state, "verify")
})

test("只关闭发起时已归档的分组成员，保留同窗和其他窗口的未分组页", async () => {
  const f = fixture()
  f.windows[0].tabs.push({ ...win(4).tabs[0], windowId: 1, index: 1 })
  f.windows[1].tabs[0].audible = true
  f.onSnapshot = n => { if (n === 1) f.windows.push(win(3)) }
  await f.close(1)
  assert.deepEqual(f.removed, [10])
  assert.equal(f.statuses.at(-1).total, 1)
  assert.deepEqual(f.statuses.map(s => s.status), ["saved", "closed"])
  assert.equal(f.windows[2].tabs.length, 1)
})

for (const [name, change] of [
  ["新增", w => w.tabs.push(win(4).tabs[0])],
  ["导航", w => { w.tabs[0].url += "/changed" }],
  ["移动", w => { w.tabs[0].index++ }],
  ["固定", w => { w.tabs[0].pinned = true }],
]) test("保存期间页面" + name + "时停止关闭", async () => {
  const f = fixture()
  f.onSnapshot = () => change(f.windows[1])
  await assert.rejects(f.close(), /变化/)
  assert.deepEqual(f.removed, [])
})

test("失败、超时和缺失回执都不解组，重启后不自动续关", async () => {
  for (const error of ["断线", "超时", ""]) {
    const f = fixture()
    f.missing = !error
    f.onSnapshot = () => { if (error) throw Error(error) }
    await assert.rejects(f.close(), /未能同步/)
    f.restart()
    assert.equal(f.windows[0].tabs[0].groupId, 1)
    assert.deepEqual(f.removed, [])
  }
})

test("解组后同步失败保留全部标签", async () => {
  const f = fixture()
  f.onSnapshot = n => { if (n === 2) throw Error("断线") }
  await assert.rejects(f.close(), /保持打开/)
  assert.equal(f.statuses.at(-1).status, "incomplete")
  assert.deepEqual(f.removed, [])
})

test("授权已撤销或组内包含检查页时不得用不完整快照关窗", async () => {
  const f = fixture()
  f.revoked = true
  await assert.rejects(f.close(), /连接桌面端/)
  f.revoked = false
  f.checking.add(10)
  await assert.rejects(f.close(), /完整归档/)
  assert.equal(f.snapshots, 0)
  assert.deepEqual(f.removed, [])
})

test("阻止重复点击，报告部分关闭", async () => {
  const f = fixture()
  f.windows[1] = win(2, true)
  f.failTab = 10
  const first = f.close(1)
  await assert.rejects(f.close(1), /正在处理/)
  await assert.rejects(first, /1\/2/)
  assert.equal(f.statuses.at(-1).status, "incomplete")
  assert.equal(f.statuses.at(-1).closed, 1)
  assert.deepEqual(f.removed, [20])
})

test("无痕、受限页面和未获权限的本地文件不关闭", async () => {
  for (const fields of [{ incognito: true }, { url: "chrome://flags/" }, { url: "file:///test.pdf" }]) {
    const f = fixture()
    Object.assign(f.windows[0].tabs[0], fields)
    await assert.rejects(f.close())
    assert.deepEqual(f.removed, [])
  }
})

test("稍后再看未保存或保存期间切换网址时不关页", async () => {
  const f = fixture()
  assert.match((await f.later()).error, /保存失败/)
  f.saved = 1
  f.onSave = () => { f.windows[1].tabs[0].url += "/changed" }
  assert.match((await f.later()).message, /已关闭 0/)
  assert.deepEqual(f.removed, [])
})

test("只有明确选择并授权后才读取历史，离线重启保留同步位置", async () => {
  const f = fixture()
  f.policy = { history: "now", since: Date.now() - 10000, blocked: [] }
  await f.history.runBrowserHistorySync()
  f.permission = true
  f.policy.history = "off"
  await f.history.runBrowserHistorySync()
  assert.equal(f.searches.length, 0)
  f.policy.history = "now"
  await f.history.runBrowserHistorySync()
  assert.equal(f.searches[0].startTime, f.policy.since)
  const last = (await f.history.getBrowserHistorySyncStatus()).lastSyncedAt
  assert.ok(last)
  f.restart()
  f.policy = null
  await f.history.restoreBrowserHistorySyncAlarm()
  await f.history.runBrowserHistorySync()
  assert.equal(f.searches.length, 1)
  assert.equal((await f.history.getBrowserHistorySyncStatus()).lastSyncedAt, last)
})

test("编辑、播放和脚本无法核验时不解组，关闭前再次检查", async () => {
  for (const change of [
    f => { f.windows[0].tabs[0].audible = true },
    f => { f.frames = [{ result: true }] },
    f => { f.frames = [] },
    f => f.chrome.storage.session.set({ "tk.dirty.10": true }),
  ]) {
    const f = fixture()
    await change(f)
    await assert.rejects(f.close(), /已停止关闭/)
    assert.equal(f.windows[0].tabs[0].groupId, 1)
    assert.deepEqual(f.removed, [])
  }
  const f = fixture()
  f.onSnapshot = n => { if (n === 2) f.windows[0].tabs[0].audible = true }
  await assert.rejects(f.close(), /已停止关闭/)
  assert.deepEqual(f.removed, [])
})

test("监控只去掉最近的一次自动导航，保留同网址主动访问", async () => {
  const f = fixture()
  const time = Date.now() - 90000
  const url = "https://example.org/"
  f.permission = true
  f.policy = { history: "now", since: time - 1000, blocked: [] }
  await f.chrome.storage.local.set({ watchVisits: { [url + "|" + time]: time } })
  f.chrome.history.search = async () => [{ url }]
  f.chrome.history.getVisits = async () => [
    ["link", 10], ["typed", 0], ["link", 800], ["typed", 30000], ["link", 61000],
  ].map(([transition, delta], i) => ({ transition, visitId: String(i), visitTime: time + delta }))
  await f.history.runBrowserHistorySync()
  assert.deepEqual(f.sent.map(v => v.visitId), ["1", "2", "3", "4"])
})

test("离线暂停采集，重连后只补传仍有授权的片段，清空与关闭不回流", async () => {
  for (const mode of ["retry", "blocked", "clear", "disable"]) {
    const local = store()
    const options = { enabled: true, idle: 5, media: true, merge: true }
    const key = "tkForegroundActivity"
    const read = async () => (await local.get())[key]
    const segments = ["a", "b"].map(id => ({ id, start: 1, end: 2, url: "https://" + id + ".test/" }))
    await local.set({ [key]: { options, barrier: 1, blocked: [], segments, checks: [1], last: segments[0] } })
    let policy, alarm
    const event = { addListener() {} }
    const sent = []
    service("activity", {
      storage: { local }, tabs: { onActivated: event, onUpdated: event, onRemoved: event },
      windows: { onFocusChanged: event, onRemoved: event }, runtime: { onStartup: event },
      alarms: { get: async () => true, onAlarm: { addListener: fn => { alarm = fn } } },
    }, {
      "./browserHistorySync": { getClientId: async () => "client", collectionPolicy: async () => policy,
        restoreBrowserHistorySyncAlarm() {} },
      "../config/api": { apiFetch: async (_, req) => {
        sent.push(...JSON.parse(req.body).segments.map(s => s.id))
        return { ok: true }
      } },
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual((await read()).segments, segments)
    assert.equal((await read()).last, undefined)
    assert.deepEqual(sent, [])
    policy = { options: { ...options, enabled: mode !== "disable" }, barrier: mode === "clear" ? 2 : 1,
      blocked: mode === "blocked" ? ["a.test"] : [] }
    alarm({ name: "tkActivityCheck" })
    alarm({ name: "tkActivityCheck" })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(sent, mode === "retry" ? ["a", "b"] : mode === "blocked" ? ["b"] : [])
    if (mode === "disable") assert.equal(await read(), undefined)
    else assert.deepEqual((await read()).segments, [])
  }
})

test("页面缓存按站点与语言隔离，混合批次只请求缺失项，忽略失败和隐私窗口", async () => {
  const data = {}
  const session = {
    get: async keys => Object.fromEntries((keys ?? Object.keys(data)).map(k => [k, data[k]])),
    set: async entries => Object.assign(data, entries),
    remove: async keys => keys.forEach(k => delete data[k]),
  }
  const { translatePageBatch } = service("pageTranslationCache", { storage: { session } })
  const calls = []
  const send = async ({ items }) => {
    calls.push(items.map(t => t.text))
    return { ok: true, results: items.map(({ id, text }) =>
      text === "bad" ? { id, error: "failed" } : { id, translatedText: text + "译" }) }
  }
  const run = (texts, origin = "https://example.org", incognito = false, targetLang = "zh") =>
    translatePageBatch({ targetLang, items: texts.map((text, i) => ({ id: String(i), text })) },
      { origin, tab: { incognito } }, send)
  await run(["A", "bad"])
  const mixed = await run(["bad", "A", "B"])
  assert.deepEqual(calls[1], ["bad", "B"])
  assert.deepEqual(mixed.results[1], { id: "1", translatedText: "A译" })
  await run(["B", "A"])
  assert.equal(calls.length, 2)
  await run(["A"], "https://other.example.org")
  await run(["A"], undefined, true)
  await run(["A"], undefined, false, "fr")
  for (const v of Object.values(data)) v.time = 0
  await run(["A"])
  assert.equal(calls.length, 6)
  session.get = async () => { throw Error("unavailable") }
  await run(["A"])
  assert.equal(calls.length, 7)
})
