const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const { test } = require("node:test")
const ts = require("typescript")

// 在内存里运行工作线程，所有浏览器调用和本机服务响应均为测试替身。
const code = ts.transpileModule(fs.readFileSync(path.join(__dirname, "../src/services/watchWorker.ts"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const receipt = {client:"edge", batch:"a".repeat(32), token:"b".repeat(32)}
const first = {id:"one", title:"名言", notice:"更新"}
const other = {id:"two", title:"帖子", notice:"新增"}
const flush = () => new Promise(resolve => setImmediate(resolve))

function worker(notices, reliable = true) {
  let alarm, click, confirm
  const sent = [], displayed = [], urls = [], active = {}
  const listeners = { addListener(){} }
  const chrome = {
    runtime: {onMessage:listeners, getURL:value=>value},
    alarms: {onAlarm:{addListener(fn){alarm=fn}}, get:async()=>({})},
    notifications: {
      onClicked:{addListener(fn){click=fn}},
      getAll:fn=>fn(active),
      create(id, options, cb) {
        displayed.push({id, options})
        confirm = success => {
          if (success) active[id] = true
          else chrome.runtime.lastError = {message:"not available"}
          cb(id)
          delete chrome.runtime.lastError
        }
      }
    },
    tabs:{create:async({url})=>urls.push(url)}
  }
  async function apiFetch(url, options) {
    if (url.startsWith("/news/monitor-worker/poll?")) {
      assert.match(url,/reliable=true/)
      return Response.json({jobs:[], notices, receipt:reliable ? receipt : undefined})
    }
    if (url.endsWith("/ack")) sent.push(JSON.parse(options.body))
    return Response.json({ok:true,ticket:"ticket"})
  }
  const imports = {
    "../config/api":{apiFetch,NEWS_READER_URL:"http://localhost/news-reader/"},
    "./browserHistorySync":{ getClientId:async()=>"edge" }, "./watchCapture":{}, "./watchTabs":{}
  }
  new Function("exports","require","chrome",code)({}, key=>imports[key], chrome)
  return {
    sent,displayed,urls,
    async tick(){alarm({name:"web-monitor"});await flush()},
    async confirm(value){confirm(value);await flush()},
    async click(id){click(id);await flush()}
  }
}

test("成功回调才确认，失败重试；回执重发时不重复弹窗",async()=>{
  const w = worker([first])
  await w.tick()
  assert.equal(w.sent.length,0)
  await w.confirm(false)
  assert.equal(w.sent.length,0)
  await w.tick()
  await w.confirm(true)
  assert.deepEqual(w.sent,[receipt])
  await w.tick()
  assert.equal(w.displayed.length,2)
  assert.deepEqual(w.sent,[receipt,receipt])
  await w.click(w.displayed[0].id)
  assert.equal(new URL(w.urls[0]).searchParams.get("monitor"),"one")
})

test("多条点击打开这一批提醒，来源去重但保留提醒数",async()=>{
  const w=worker([first,other,first])
  await w.tick()
  await w.confirm(true)
  assert.match(w.displayed[0].options.title,/2 个来源，3 条提醒/)
  await w.click(w.displayed[0].id)
  const url=new URL(w.urls[0])
  assert.equal(url.searchParams.get("collection"),"web_monitor")
  assert.equal(url.searchParams.get("watchBatch"),receipt.batch)
  assert.equal(url.searchParams.has("monitor"),false)
  assert.equal(url.hash,"#ticket=ticket")
})

test("旧后端多来源退回全部网页监控，原有通知仍能打开对应来源",async()=>{
  const w=worker([first,other],false)
  await w.tick()
  await w.confirm(true)
  assert.equal(w.sent.length,0)
  await w.click(w.displayed[0].id)
  await w.click("watch-legacy")
  assert.equal(new URL(w.urls[0]).search,"?collection=web_monitor")
  assert.equal(new URL(w.urls[1]).search,"?monitor=legacy")
})
