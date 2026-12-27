// 只运行真实服务模块的逻辑，浏览器、存储和本机服务均由测试隔离。
const { test } = require("node:test")
const assert = require("node:assert/strict")
const ts = require("typescript")
const fs = require("node:fs")
const path = require("node:path")
const scripts = new Map()

test("重复标签快照只保存和发送一次，重连强制重发", async () => {
  const { createTabSync, affectsSnapshot } = service("tabSync", {})
  const rows = Array.from({length: 200}, (_, id) => ({
    id, title: "标签 " + id, url: "https://example.org/" + id, active: id === 0, pinned: false
  }))
  let reads = 0, writes = 0, posts = 0, bytes = 0, originalBytes = 0
  const sync = createTabSync(async () => { reads++; return rows },
    async () => { writes++ }, () => true, async body => {
      posts++; bytes += Buffer.byteLength(body)
    })
  for (let i = 0; i < 100; i++) {
    if (i && i % 10 === 0) rows[0].title = "更新 " + i
    originalBytes += Buffer.byteLength(JSON.stringify(rows))
    await sync()
  }
  assert.deepEqual([reads, writes, posts], [100, 10, 10])
  console.log("200 tabs, 100 batches:", { reads, writes, posts, bytes, originalBytes })
  await sync(true)
  assert.deepEqual([writes, posts], [10, 11])
  assert.equal(affectsSnapshot({status: "complete", audible: true}), false)
  for (const key of ["title", "url", "favIconUrl", "pinned", "groupId"]) {
    assert.equal(affectsSnapshot({[key]: 0}, true), true)
  }
})

test("快照上传中合并后续变动，写入失败只重试失败的一侧", async t => {
  t.mock.method(console, "warn", () => {})
  const { createTabSync } = service("tabSync", {})
  let value = 1, writes = 0, release
  const gate = new Promise(resolve => { release = resolve })
  const sent = []
  const sync = createTabSync(async () => [value], async () => { writes++ }, () => true, async body => {
    sent.push(body)
    if (sent.length === 1) await gate
    if (sent.length === 2) throw Error("offline")
  })
  const initial = sync()
  await Promise.resolve()
  value = 2
  void sync()
  value = 3
  void sync()
  release()
  await initial
  await sync()
  await sync()
  assert.deepEqual(sent, ["[1]", "[3]", "[3]"])
  assert.equal(writes, 2)
})

test("抖音只在点击允许时申请单站点权限，后台缺权不发请求或打开页面", async t => {
  let granted = false, requested = 0
  const values = {}
  const chrome = {
    storage:{session:{
      get:async()=>values, set:async update=>Object.assign(values,update), remove:async key=>{delete values[key]}
    }},
    permissions:{
      contains:async()=>granted,
      request:async permissions=>{
        assert.deepEqual(permissions,{origins:["https://www.douyin.com/*"]})
        requested++
        return granted
      }
    }
  }
  const api = service("douyinPermission",chrome)
  const {topicTool} = service("topicTool",chrome)
  const f = t.mock.method(globalThis,"fetch",async()=>new Response('{"data":[]}'))
  assert.equal(await api.needsDouyinAccessPrompt(),false)
  for (const mode of ["start","poll","comments","searchBackground","commentsExisting"]) {
    const result = await topicTool({provider:"douyin",mode,query:"blg",videoId:"123"})
    assert.equal(result.failure,"permission")
  }
  assert.equal(f.mock.calls.length,0)
  assert.equal(requested,0)
  assert.deepEqual(values,{douyinAccessNeeded:true})
  assert.equal(await api.needsDouyinAccessPrompt(),true)
  assert.equal(await api.requestDouyinAccess(),false)
  assert.equal(await api.needsDouyinAccessPrompt(),true)
  granted=true
  assert.equal(await api.requestDouyinAccess(),true)
  assert.equal(await api.needsDouyinAccessPrompt(),false)
  assert.equal((await topicTool({provider:"douyin",mode:"searchBackground",query:"blg"})).state,"connected")
  assert.equal(f.mock.calls.length,1)
  chrome.permissions.contains=async()=>{throw Error()}
  assert.equal((await topicTool({provider:"douyin",mode:"searchBackground",query:"blg"})).failure,"permission_check")
  assert.equal(f.mock.calls.length,1)
})

test("抖音后台请求区分跳转、权限、网络与读取中断", async t => {
  let allowed = false
  const {topicTool} = service("topicTool", {permissions:{contains:async options=>{
    assert.deepEqual(options.origins,["https://www.douyin.com/*"])
    return allowed
  }}})
  const cmd = {mode:"searchBackground",provider:"douyin",query:"blg",page:1,timeRange:"7d"}
  const f = t.mock.method(globalThis,"fetch",async()=>{throw new TypeError("fetch failed")})
  assert.equal((await topicTool(cmd)).failure,"permission")
  allowed = true
  assert.equal((await topicTool(cmd)).failure,"network")
  f.mock.mockImplementation(async()=>({type:"opaqueredirect",status:0}))
  assert.equal((await topicTool(cmd)).failure,"redirect")
  assert.equal(f.mock.calls[1].arguments[1].redirect,"manual")
  f.mock.mockImplementation(async()=>({status:200,ok:true,headers:new Headers(),text:async()=>{throw Error()}}))
  assert.equal((await topicTool(cmd)).failure,"body_read")
  assert.equal(f.mock.calls.length,3)
})

test("抖音后台搜索和评论使用登录态，不访问任何标签页", async t => {
  const calls = []
  const {topicTool} = service("topicTool",new Proxy({}, {get(_,key){
    if (key === "permissions") return {contains:async()=>true}
    calls.push(key);throw Error()
  }}))
  const cmd = {mode:"searchBackground",provider:"douyin",query:"blg",page:2,timeRange:"24h",searchId:"page_1"}
  const f = t.mock.method(globalThis,"fetch",async () => new Response(
    '{"data":[{"aweme_info":{"aweme_id":7123456789123456789,"desc":"blg","create_time":1700000000}}],"has_more":1}',{headers:{"x-tt-logid":"page_2"}}))
  const result = await topicTool(cmd)
  const [url,options] = f.mock.calls[0].arguments
  assert.equal(options.credentials,"include")
  assert.equal(new URL(url).searchParams.get("keyword"),"blg")
  assert.equal(new URL(url).searchParams.get("offset"),"10")
  assert.equal(new URL(url).pathname,"/aweme/v1/web/general/search/single/")
  assert.equal(new URL(url).searchParams.get("search_channel"),"aweme_general")
  assert.deepEqual(JSON.parse(new URL(url).searchParams.get("filter_selected")),{sort_type:"0",publish_time:"1"})
  assert.equal(new URL(url).searchParams.get("search_id"),"page_1")
  assert.equal(result.searchId,"page_2")
  assert.equal(result.items[0].url,"https://www.douyin.com/video/7123456789123456789")
  const first = await topicTool({...cmd,page:1,timeRange:"7d"})
  const firstUrl = new URL(f.mock.calls[1].arguments[0])
  assert.equal(firstUrl.searchParams.get("is_filter_search"),"1")
  assert.equal(JSON.parse(firstUrl.searchParams.get("filter_selected")).publish_time,"7")
  assert.equal(firstUrl.searchParams.has("search_id"),false)
  assert.equal(first.hasMore,true)
  assert.equal(result.hasMore,true)
  f.mock.mockImplementation(async()=>new Response(
    '{"extra":{"logid":"next_abc"},"has_more":1,"data":[{"aweme_mix_info":{"mix_items":[{"aweme_id":"123","desc":"合集"}]}},{"aweme_info":{"aweme_id":"123","desc":"重复"}}]}',
    {headers:{"x-tt-logid":"alternate"}}))
  const mix = await topicTool({...cmd,page:1,timeRange:"all"})
  assert.equal(mix.items.length,1)
  assert.equal(mix.searchId,"next_abc")
  const all = new URL(f.mock.calls.at(-1).arguments[0])
  assert.equal(all.searchParams.has("filter_selected"),false)
  assert.equal(all.searchParams.get("is_filter_search"),"0")
  for (const [body,state,failure] of [['{"data":[]}',"connected"],['',"unknown","empty_body"],
      ['{}',"unknown","format"],['{"status_code":8}',"unknown","check_login"],
      ['{"status_code":2483}',"unknown","check_login"],
      ['<html><title>安全验证</title></html>',"verify","verification"],
      ['<html>未知响应</html>',"unknown","format"],
      ['{"status_code":0,"status_msg":"blocked"}',"verify","restricted"],
      ['{"status_code":8,"msg":"请登录"}',"signedOut"],
      ['{"status_code":0,"status_msg":"risk control"}',"verify","risk"],
      ['{"status_msg":"访问过于频繁"}',"verify","rate_limit"],
      ['{"verify_url":"https://example.org/"}',"verify","verification"],
      ['{"status_msg":"请登录"}',"signedOut"]]) {
    f.mock.mockImplementation(async()=>new Response(body))
    const before = f.mock.calls.length
    const r = await topicTool(cmd)
    assert.equal(f.mock.calls.length, before + 1)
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
    permissions:{contains:async()=>true},
    tabs:{query:async()=>tabs},
    scripting:{executeScript:async({target,args})=>[{result:{state:"connected",id:target.tabId,url:args[0]}}]}
  })
  const cmd = {mode:"searchExisting",provider:"douyin",query:"blg"}
  assert.equal((await topicTool(cmd)).state,"closed")
  tabs.push({id:5,url})
  assert.deepEqual(await topicTool(cmd),{state:"connected",id:5,url})
})

test("抖音已打开的搜索页仅提取可见卡片，不伪造链接、翻页或请求平台", async t => {
  const {parseHTML} = await import("linkedom/worker")
  const {document} = parseHTML(`<html><body><main>
    <aside><li data-aweme-id="111">推荐</li></aside>
    <li data-e2e="search-card-video"><h3>没有独立链接的卡片</h3><a href="/user/a">@甲</a><time datetime="2026-01-01"></time></li>
    <li data-aweme-id="222"><h3>视频</h3></li>
    <li data-aweme-id="333" hidden><h3>隐藏</h3></li>
    <li data-aweme-id="222"><h3>重复</h3></li>
  </main></body></html>`)
  for (const node of document.querySelectorAll("*")) node.getClientRects = () => node.hidden ? [] : [{}]
  const location = new URL("https://www.douyin.com/search/blg?type=general")
  const tab = {id:7,url:location.href}
  const chrome = {
    permissions:{contains:async()=>true},
    tabs:{query:async()=>[tab]},
    scripting:{executeScript:async({func,args})=>[{
      result:new Function("document","location","args","return ("+func.toString()+")(...args)")(document,location,args)
    }]}
  }
  const f = t.mock.method(globalThis,"fetch",async()=>{throw Error()})
  const {topicTool} = service("topicTool",chrome)
  const read = () => topicTool({mode:"searchExisting",provider:"douyin",query:"blg"})
  const page = await read()
  assert.deepEqual(page.items.map(row=>row.title),["没有独立链接的卡片","视频"])
  assert.equal(page.items[0].url,undefined)
  assert.equal(page.items[0].author,"甲")
  assert.equal(page.items[0].visibleCard,true)
  assert.equal(page.items[1].url,"https://www.douyin.com/video/222")
  document.title="安全验证"
  assert.equal((await read()).state,"verify")
  location.pathname="/search/other"
  assert.equal((await read()).state,"closed")
  assert.equal(f.mock.calls.length,0)
})

async function douyinPageReader(html, url = "https://www.douyin.com/search/blg?modal_id=7234567890123456789&type=general") {
  const {parseHTML} = await import("linkedom/worker")
  const {document} = parseHTML(`<html><body>${html}</body></html>`)
  const location = new URL(url)
  for (const el of document.querySelectorAll("*")) {
    el.getBoundingClientRect = () => {
      const left = el.closest("[data-outside]") ? 900 : 10
      return {left, right:left+200, top:30, bottom:120, width:200, height:90}
    }
    el.checkVisibility = () => !el.closest("[hidden]")
  }
  const tabs = [{id:3,url,status:"complete"}]
  const executions = []
  const {topicTool} = service("topicTool", {
    permissions:{contains:async()=>true},
    tabs:{query:async()=>tabs},
    scripting:{executeScript:async({func,args,target})=>{
      executions.push(target.tabId)
      const run = new Function("document","location","args","innerWidth","innerHeight","return ("+func.toString()+")(...args)")
      return [{result:run(document,location,args,800,600)}]
    }}
  })
  const read = (query="blg")=>topicTool({mode:"commentsExisting",provider:"douyin",query})
  return {tabs,read,executions,document,location}
}

test("抖音搜索弹层只读当前作品已展开的一级评论，保留长编号，不请求接口", async t=>{
  const f = t.mock.method(globalThis,"fetch",async()=>{throw Error()})
  const {read,executions} = await douyinPageReader(`
    <article data-e2e="search-card-video"><div data-e2e="comment-item"><p class="comment-content">背景</p></div></article>
    <div data-e2e="feed-active-video" data-aweme-id="7234567890123456789">
      <h2 data-e2e="video-desc">比赛</h2>
      <div data-e2e="comment-list"><div class="comment-mainContent">
        <div data-e2e="comment-item">
          <a href="/user/test">小明</a><p data-e2e="comment-level-1">今天打得好</p>
          <span data-e2e="comment-like-count">17</span><time>昨天</time>
          <div data-e2e="comment-item"><p data-e2e="comment-level-2">子回复</p></div>
        </div>
        <div data-e2e="comment-item"><a href="/user/test">小明</a><p class="comment-content">今天打得好</p></div>
        <div data-e2e="comment-item" hidden><p class="comment-content">隐藏</p></div>
        <div data-e2e="comment-item" data-outside><p class="comment-content">屏外</p></div>
        <div data-e2e="comment-item" aria-hidden="true"><p class="comment-content">已折叠</p></div>
        <div data-e2e="comment-item"><textarea>草稿</textarea><button>回复</button></div>
      </div></div>
    </div>`)
  const page = await read()
  assert.equal(page.state,"connected")
  assert.equal(page.source,"search")
  assert.equal(page.title,"比赛")
  assert.equal(page.videoId,"7234567890123456789")
  assert.deepEqual(page.comments.map(({author,content,time,likeCount})=>[author,content,time,likeCount]),[["小明","今天打得好","昨天",17]])
  assert.deepEqual(executions,[3])
  assert.equal(f.mock.calls.length,0)
})

test("抖音独立视频页识别普通文本评论，排除操作栏和草稿，最多 20 条", async ()=>{
  const {read} = await douyinPageReader(`
    <div class="comment-mainContent">
      <div data-e2e="comment-item"><a href="/user/abc"><span id="tooltip_123">甲</span></a>
        <div><span>很喜欢这场比赛</span></div><div>2天前 · 广东</div><div>回复</div></div>
      <div data-e2e="comment-item"><div contenteditable="true">敏感草稿</div></div>
      ${Array.from({length:30},(_,i)=>`<div class="comment-item"><p class="comment-content">公开评论 ${i}</p></div>`).join("")}
    </div>`,"https://www.douyin.com/video/7234567890123456789?from=test")
  const page = await read()
  assert.equal(page.source,"video")
  assert.equal(page.comments.length,20)
  assert.equal(page.comments[0].content,"很喜欢这场比赛")
  assert.equal(page.comments[0].author,"甲")
  assert.equal(page.comments[0].time,"2天前")
  assert.equal(page.comments[1].content,"公开评论 0")
})

test("抖音页面评论拒绝串页、歧义、无痕、休眠及加载中页面，不创建或切换标签", async ()=>{
  const {read,tabs,executions,location} = await douyinPageReader("")
  const url = location.href
  assert.equal((await read("另一个词")).failure,"different_query")
  const invalid = [url.replace("www.douyin.com","www.douyin.com.example.org"),url.replace("https:","http:"),
    url+"&modal_id=44",url.replace("blg","%xx"),url.replace("type=general","type=user"),"https://www.douyin.com/search/blg"]
  tabs.splice(0,1,...invalid.map((url,id)=>({id,url})),{id:10,url,incognito:true},{id:11,url,discarded:true},
    {id:12,url,pendingUrl:"https://www.douyin.com/"},{id:13,url,status:"loading"})
  assert.notEqual((await read()).state,"connected")
  tabs.splice(0,tabs.length,{id:4,url},{id:5,url:url.replace("7234","8134")})
  assert.equal((await read()).failure,"multiple_videos")
  assert.equal(executions.length,0)
  tabs[0].active=true
  location.search="?modal_id=987"
  assert.equal((await read()).failure,"page_changed")
  assert.deepEqual(executions,[4])
})

test("抖音验证、登录、折叠、多个面板或作品切换时不返回评论",async()=>{
  const list = '<div data-e2e="comment-list"><div data-e2e="comment-item"><p class="comment-content">示例</p></div></div>'
  for (const [html,expected] of [
    ['<div id="captcha_container"></div>'+list,"verify"],
    ['<div data-e2e="login-button">登录</div>'+list,"signedOut"],
    [`<div data-e2e="feed-active-video" data-aweme-id="987">${list}</div>`,"page_changed"],
    ['<div data-outside>'+list+'</div>',"no_comments"],
    ['<div id="semiTabcomment" aria-selected="false"></div>'+list,"no_comments"],
    [list+list,"ambiguous"],
    ["<div>登录 后才可以评论</div>","no_comments"],
  ]) {
    const {read}=await douyinPageReader(html)
    const result=await read()
    assert.equal(result.failure||result.state,expected)
    assert.equal(result.comments,undefined)
  }
})

test("抖音评论仅归属当前详情或弹层，不能借用旁边的列表", async()=>{
  const list = `<div data-e2e="comment-list"><div data-e2e="comment-item">
    <div class="comment-item-info-wrap"><a href="/user/test"><span data-click-from="title">小明</span><span>作者</span></a></div>
    <div>作品评论</div><div>2小时前 · 上海</div>
  </div></div>`
  const player = '<div data-e2e="feed-active-video" data-e2e-vid="7234567890123456789"></div>'
  const url = "https://www.douyin.com/video/7234567890123456789"
  const detail = '<div data-e2e="detail-video-info" data-e2e-aweme-id="7234567890123456789"></div>'
  for (const [html,link] of [
    [list],[player+list],
    ['<div data-e2e="video-detail">'+detail+'</div><div data-e2e="video-detail">'+list+'</div>',url],
    ['<div data-e2e="video-detail">'+detail.replace("7234","8134")+list+'</div>',url],
    ['<div data-e2e="feed-item" data-e2e-vid="321">'+player.replace(/ data-e2e-vid="\d+"/,"")+list+'</div>'],
  ]) {
    const {read}=await douyinPageReader(html,link)
    assert.equal((await read()).comments,undefined)
  }
  for (const [html,link] of [
    ['<div data-e2e="feed-item">'+player+list+'</div>'],
    ['<div data-e2e="video-detail">'+detail+list+'</div>',url],
  ]) {
    const {read}=await douyinPageReader(html,link)
    const page=await read()
    assert.equal(page.comments[0].content,"作品评论")
    assert.equal(page.comments[0].author,"小明")
  }
})

async function readDouyinFixture(html, firstVisible = 0) {
  const {parseHTML} = await import("linkedom/worker")
  const {document} = parseHTML(`<html><body><main>${html}</main></body></html>`)
  for (const node of document.querySelectorAll("*")) node.getClientRects = () => node.closest("[hidden]") ? [] : [{}]
  Array.from(document.querySelectorAll("li")).forEach((node,i)=>{
    const top = (i-firstVisible)*200
    node.getBoundingClientRect = () => ({top, bottom:top+192})
  })
  const location = new URL("https://www.douyin.com/search/blg?type=general")
  const {topicTool} = service("topicTool", {
    permissions:{contains:async()=>true},
    tabs:{query:async()=>[{id:7,url:location.href}]},
    scripting:{executeScript:async({func,args})=>[{
      result:new Function("document","location","args","innerHeight","return ("+func.toString()+")(...args)")(document,location,args,780)
    }]}
  })
  return (await topicTool({mode:"searchExisting",provider:"douyin",query:"blg"})).items
}

test("抖音长列表每次最多读 20 张，手动滚动后优先读取新视口", async () => {
  const html = Array.from({length:32}, (_,i)=>
    `<li data-aweme-id="${i+1}"><h3>作品${i+1}</h3></li>`
  ).join("")
  const first = await readDouyinFixture(html, 0)
  const last = await readDouyinFixture(html, 28)
  assert.equal(first.length,20)
  assert.equal(last.length,20)
  assert.equal(new Set([...first,...last].map(item=>item.url)).size,32)
  assert.ok(last.slice(0,4).some(item=>item.title==="作品32"))
})

test("抖音综合页按作品提取长编号，不将版面序号、图文或推荐区当作视频", async () => {
  const rows = await readDouyinFixture(`<div id="waterFallScrollContainer">
    <div id="waterfall_item_7524681357913579123"><div class="search-result-card">
      <video></video><h3>比赛集锦</h3><div>@甲</div><div>3天前</div>
    </div></div>
    <div id="waterfall_item_7524681357913579124"><div data-e2e="search-card-note">
      <h3>图文复盘</h3><img><div>@乙</div><div>1天前</div>
    </div></div>
    <div id="waterfall_item_3"><div data-e2e="search-card-video">
      <h3>只有短序号</h3><div>@丙</div><div>昨天</div>
    </div></div>
    <div id="waterfall_item_7524681357913579125"><div>相关用户</div></div>
    <aside><div id="waterfall_item_7524681357913579126"><video></video><h3>推荐</h3></div></aside>
  </div>`)
  assert.deepEqual(rows.map(row=>[row.title,row.url]),[
    ["比赛集锦","https://www.douyin.com/video/7524681357913579123"],
    ["图文复盘","https://www.douyin.com/note/7524681357913579124"],
    ["只有短序号",undefined],
  ])
})

test("抖音瀑布流把封面、时长和作者归到同一张卡片，不把外层编号分给多个子作品", async () => {
  const rows = await readDouyinFixture(`
    <div id="waterfall_item_7123456789012345678">
      <div><img><div>00:55</div></div>
      <div class="search-result-card"><h3>封面和描述并列</h3><div>@甲</div><div>2天前</div></div>
    </div>
    <div id="waterfall_item_7123456789012345679">
      <div data-e2e="search-card-video"><h3>合集甲</h3><div>@乙</div><div>2天前</div></div>
      <div data-e2e="search-card-video"><h3>合集乙</h3><div>@丙</div><div>2天前</div></div>
    </div>`)
  assert.deepEqual(rows.map(row=>[row.title,row.url]),[
    ["封面和描述并列","https://www.douyin.com/video/7123456789012345678"],
    ["合集甲",undefined],["合集乙",undefined],
  ])
})

test("抖音链接可位于卡片、外层或作品元数据，返回去掉参数的同站链接", async () => {
  const rows = await readDouyinFixture(`
    <a href="/video/101?x=private" data-e2e="search-card-video"><h3>卡片自身</h3></a>
    <a href="/video/102/"><article><h3>外层</h3></article></a>
    <li><meta itemprop="url" content="https://www.douyin.com/note/103"><h3>图文</h3></li>
    <li data-e2e="search-card-note" data-aweme-id="104"><h3>图文卡片</h3></li>
    <li data-e2e="search-card-video"><a href="/search/blg?modal_id=105"><h3>弹层</h3></a></li>
    <li data-e2e="search-card-video"><div data-href="/video/106#p"><h3>封面</h3></div></li>
    <li><a href="/video/106"><h3>重复</h3></a></li>
    <article><h2>列表标题</h2><li data-e2e="search-card-video"><a href="/video/107"><h3>真实标题</h3></a></li></article>
  `)
  assert.deepEqual(rows.map(row=>[row.title,row.url?.replace("https://www.douyin.com","")]),[
    ["卡片自身","/video/101"],["外层","/video/102"],["图文","/note/103"],["图文卡片","/note/104"],
    ["弹层","/video/105"],["封面","/video/106"],["真实标题","/video/107"],
  ])
})

test("抖音卡片仅接受唯一、可靠的作品编号，跳过隐藏、冲突、跨站和非作品链接", async () => {
  const fragments = [
    '<a href="/video/1" hidden>隐藏</a>',
    '<a href="/video/1"></a><a href="/video/2"></a>',
    '<a href="https://example.org/video/3"></a>',
    '<a href="https://x@www.douyin.com/video/4"></a>',
    '<a href="/user/author?modal_id=5"></a>',
    '<a href="/search/blg?modal_id=6&modal_id=7"></a>',
    '<a href="/note/10"></a><a href="/video/10"></a>',
    '<a href="javascript:void(0)"></a><a href="http://["></a>',
    '<div data-aweme-id="8"><a href="/video/9"></a></div>',
    '<a href="/search/other?modal_id=11"></a>',
  ]
  const rows = await readDouyinFixture(fragments.map((fragment,i)=>
    `<li data-e2e="search-card-video"><h3>比赛${i}</h3><div>@作者</div><div>1天前</div>${fragment}</li>`
  ).join(""))
  assert.equal(rows.length,fragments.length)
  assert.ok(rows.every(row=>!row.url))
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
    permissions:{contains:async()=>true},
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
    // 只在内存里暴露恢复入口，避免测试启动扩展或连接真实浏览器。
    const extra = name === "tabGroupArchive"
      ? "\nexport { recoverInterruptedRestores, executeCommandOnce, collectGroups, synchronizeSnapshot }" : ""
    const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8") + extra, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    })
    scripts.set(name, new Function("exports", "require", "chrome", "navigator", outputText))
  }
  const exports = {}
  if (name === "topicTool") imports = {
    "./douyinPermission": service("douyinPermission", chrome),
    "./douyinPageComments": service("douyinPageComments", chrome),
    ...imports,
  }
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

function groupingFixture(currentWindowId = 20) {
  const tabs = [1, 2, 3, 4, 5, 6, 7].map(id => ({
    id, windowId: id === 4 ? 20 : 10, url: `https://site${id}.example/`,
    pinned: id === 5, incognito: id === 6, groupId: 90
  }))
  const calls = []
  const marked = []
  const chrome = {
    runtime: { getURL: name => "chrome-extension://test/" + name },
    tabs: {
      query: async ({ windowId, currentWindow }) =>
        tabs.filter(tab => tab.windowId === (currentWindow ? currentWindowId : windowId)),
      get: async id => tabs.find(tab => tab.id === id),
      group: async options => calls.push(options)
    },
    tabGroups: { update: async () => {} }
  }
  const api = { apiFetch: async () => Response.json({ result: { 1: "A", 2: "B", 3: "C", 4: "D" } }) }
  const { organizeTabs, groupingTool } = service("tabGrouping", chrome, {
    "../config/api": api,
    "../utils/tabUtils": service("../utils/tabUtils", chrome),
    "./restore": service("restore", chrome),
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

test("未配置模型或主题时，悬浮球和预览用同一份域名分组，仅合并同站多页", async () => {
  const { organizeTabs, groupingTool, api, tabs, calls } = groupingFixture(10)
  tabs[0].url = "https://docs.example.org/a"
  tabs[1].url = "https://example.org/b"
  const { groupingMessage } = service("floatingActions", {})
  const snapshot = await groupingTool({ action: "group-preview" })
  assert.deepEqual(snapshot.domainGroups, { 1: "example.org", 2: "example.org" })
  api.apiFetch = async (_, { body }) => {
    assert.equal(JSON.parse(body).domainFallback, true)
    return Response.json({ mode: "domain", result: {} })
  }
  const run = () => organizeTabs("CLASSIFY_AND_GROUP_TABS", 10)
  const result = await run()
  assert.equal(groupingMessage(result), "已按域名分为 1 组")
  assert.deepEqual(result.result, snapshot.domainGroups)
  assert.deepEqual(calls.map(c => c.tabIds), [[1, 2]])
  tabs[1].url = "https://different.example.com"
  assert.equal(groupingMessage(await run()), "当前窗口没有同一网站的多个标签页")
  const applied = await groupingTool({ action: "group-apply", windowId: 10, mode: "domain",
    tabs: snapshot.tabs.slice(0, 2), result: snapshot.domainGroups })
  assert.equal(applied.createdGroups, 0)
  assert.equal(calls.length, 1)
})

test("模型失败和意外空响应都不会把窗口塞进同一组", async () => {
  const { organizeTabs, api, calls } = groupingFixture(10)
  for (const reply of [{ error: "连接超时" }, { result: {} }]) {
    api.apiFetch = async () => Response.json(reply)
    assert.ok((await organizeTabs("CLASSIFY_AND_GROUP_TABS", 10)).error)
    assert.equal(calls.length, 0)
  }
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

test("按域名整理与概览一致，保留完整 IP、本地主机和多级域名", () => {
  const { groupTabsByDomain } = service("../utils/tabUtils", {})
  const domains = ["example.com.cn", "example.co.uk", "example.com.au", "example.edu.cn",
    "example.gov.cn", "example.net.cn", "example.org.cn", "example.ac.uk", "app.github.io", "app.site.gov"]
  const urls = [
    "http://127.0.0.1:38471/", "http://192.168.0.1/", "https://192.168.0.1:9000/",
    "http://localhost:3000", "http://localhost:8000/", "http://[::1]/", "http://[::1]:80/",
    "https://private:secret@DOCS.Example.test./", "http://example.test/",
    "https://one.com.cn/", "https://two.com.cn/", "https://different.github.io/",
    ...domains.flatMap(host => ["https://" + host, "https://docs." + host]),
  ]
  const groups = groupTabsByDomain(urls.map((url, id) => ({ url, id })))
  const shared = groups.filter(group => !group.isOther)
  assert.deepEqual(shared.map(group => group.domain).sort(),
    ["192.168.0.1", "localhost", "::1", "example.test", ...domains].sort())
  assert.ok(shared.every(group => group.count === 2))
  assert.deepEqual(groups.find(group => group.isOther).tabs.map(t => t.id), [0, 9, 10, 11])
})

test("同一无效地址、本地文件和浏览器内部页重复出现也不生成域名分组", () => {
  const { groupTabsByDomain } = service("../utils/tabUtils", {})
  const urls = ["file:///a", "file:///b", "edge://settings/", "chrome://settings/",
    "chrome-extension://test/tab.html", "about:blank", "data:text/plain,test", "invalid", "",
    "https://[bad", "https://.", "https:host", "https://a..example.com"]
  assert.deepEqual(groupTabsByDomain([...urls, ...urls].map((url, id) => ({ id, url }))), [])
})

test("分组预览和分类排除受保护页、凭据、待跳转和异常占位页，保留正常延迟加载页", async () => {
  const { groupingTool, organizeTabs, tabs, chrome, api, calls } = groupingFixture(10)
  const { pendingUrl } = service("restore", chrome)
  const page = { url: "https://first.example.org/", title: "已保存" }
  tabs[0].url = pendingUrl(page)
  tabs[1].url = "https://second.example.org/"
  tabs[1].favIconUrl = "https://first.example.org/favicon?token=secret"
  tabs[2].pendingUrl = "https://different.test/"
  const urls = ["edge://settings/", "file:///private-data", "invalid", "data:text/plain,secret",
    "https://user:secret@first.example.org/", pendingUrl({ ...page, url: "https://user:secret@first.example.org/" }),
    pendingUrl({ ...page, url: "https:host" }), "chrome-extension://test/tabs/restore.html#%bad", undefined]
  urls.forEach((url, i) => tabs.push({ ...tabs[1], id: i + 20, url }))
  tabs.push({ ...tabs[1], id: -1 })
  const preview = await groupingTool({ action: "group-preview" })
  assert.deepEqual(preview.tabs.map(t => t.url), [page.url, tabs[1].url])
  assert.equal(preview.tabs[0].title, page.title)
  let sent
  api.apiFetch = async (_, { body }) => {
    sent = JSON.parse(body).tabs
    return Response.json({ result: { 1: "测试", 2: "测试" } })
  }
  await organizeTabs("CLASSIFY_TABS", 10)
  assert.deepEqual(sent.map(t => t.id), [1, 2])
  assert.doesNotMatch(JSON.stringify(sent), /secret/)
  await organizeTabs("CREATE_TAB_GROUPS", 10)
  assert.deepEqual(calls.map(call => call.tabIds), [[1, 2]])
})

test("应用预览前用户手动换组或取消分组时，只整理仍在原组的标签", async () => {
  const { groupingTool, tabs, calls } = groupingFixture(10)
  tabs[0].groupId = -1
  const snapshot = await groupingTool({ action: "group-preview" })
  tabs[0].groupId = 26
  tabs[1].groupId = -1
  const result = Object.fromEntries(snapshot.tabs.map(tab => [tab.id, "测试"]))
  const applied = await groupingTool({ ...snapshot, result, action: "group-apply" })
  assert.equal(applied.skipped, 2)
  assert.deepEqual(calls.map(call => call.tabIds), [[3]])
})

test("旧预览无组号时不移动已分组页面，智能分类等待中的换组同样受保护", async () => {
  const { groupingTool, organizeTabs, tabs, api, calls } = groupingFixture(10)
  tabs[0].groupId = -1
  const preview = await groupingTool({ action: "group-preview" })
  for (const tab of preview.tabs) delete tab.groupId
  const result = { 1: "测试", 2: "测试", 3: "测试" }
  await groupingTool({ ...preview, result, action: "group-apply" })
  api.apiFetch = async () => {
    tabs[0].groupId = 11
    return Response.json({ result })
  }
  const applied = await organizeTabs("CLASSIFY_AND_GROUP_TABS", 10)
  assert.equal(applied.skipped, 1)
  assert.deepEqual(calls.map(call => call.tabIds), [[1], [2, 3]])
})

test("按域名整理时复核分组与未提交跳转，剩一页也不新建组", async () => {
  for (const changed of [{ groupId: 0 }, { pendingUrl: "https://different.test" }]) {
    const { organizeTabs, tabs, calls, chrome } = groupingFixture()
    tabs[1].url = tabs[0].url
    const get = chrome.tabs.get
    chrome.tabs.get = async id => id === 1 ? { ...await get(id), ...changed } : get(id)
    const result = await organizeTabs("CREATE_TAB_GROUPS", 10)
    assert.equal(result.skipped, 1)
    assert.deepEqual(calls, [])
  }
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

test("20 个标签组只读取一次标签，忽略无痕及未分组页面", async () => {
  let queries = 0
  const tabs = Array.from({length: 200}, (_, id) => ({id, groupId: id % 20}))
  const { groupedTabs } = service("tabSync", {tabs: {query: async () => {
    queries++
    return [...tabs, {groupId: -1}, {groupId: 0, incognito: true}]
  }}})
  const groups = await groupedTabs()
  assert.equal(groups.size, 20)
  for (const list of groups.values()) assert.equal(list.length, 10)
  assert.equal(queries, 1)
})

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
    if (f.snapshotResponse) return f.snapshotResponse
    return response({ assignments: f.missing ? [] : body.groups.map(g => ({
      nativeGroupId: g.nativeGroupId, archiveId: g.archiveId || "saved-" + g.nativeGroupId,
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
    f.archive = service("tabGroupArchive", chrome, { ...deps, "./tabSync": service("tabSync", chrome), "./tabTools": tools, "./topicTool": {}, "./steamForum": {}, "./tabGrouping": {} })
    f.close = f.archive.archiveGroupsForBrowserClose
    f.history = service("browserHistorySync", chrome, deps)
  }
  f.restart()
  return f
}

async function switchFixture() {
  const f = fixture()
  const { chrome, windows } = f
  windows.shift()
  const active = { id: "1".repeat(32), name: "原窗口", revision: 1, windowIds: [2] }
  const head = { id: "2".repeat(32), name: "新窗口", revision: 1 }
  const target = { focused: true, groups: [], tabs: [1, 2].map(n => ({
    title: "页面" + n, url: "https://example.org/page/" + n, active: n === 1, pinned: false, group: -1,
  })) }
  await chrome.storage.session.set({ "tk.workspace.active": active })
  chrome.windows.create = async ({ url }) => {
    const w = { id: 3, tabs: url.map((url, i) => ({
      id: 30 + i, index: i, windowId: 3, url, active: !i, groupId: -1, pinned: false,
    })) }
    windows.push(w)
    const created = structuredClone(w)
    f.onCreate?.(w.tabs)
    return created
  }
  chrome.windows.update = chrome.tabs.update = async () => {}
  chrome.tabs.query = async ({windowId}) =>
    structuredClone(windows.filter(w => windowId == null || w.id === windowId).flatMap(w => w.tabs))
  let inspections = 0
  chrome.scripting.executeScript = async () => {
    if (++inspections === 2) f.onRecheck?.(windows[1].tabs)
    return [{ result: false }]
  }
  f.savedTargets = []
  const { workspaceCommand } = service("workspaceSession", chrome, {
    "./workspaces": f.workspace,
    "./browserClose": service("browserClose", chrome, {
      "./watchTabs": { checking: f.checking }, "./restore": service("restore", chrome),
    }),
    "../config/api": { apiFetch: async (path, options) => {
      if (options.body && path.includes(head.id)) f.savedTargets.push(JSON.parse(options.body).windows)
      const result = options.body ? { revision: 2 } : path === "/workspaces" ? [active, head] : { windows: [target] }
      return { ok: true, json: async () => structuredClone(result) }
    } },
  })
  f.switch = () => workspaceCommand({ action: "workspace-switch", workspaceId: head.id, previous: active.id })
  f.sync = () => workspaceCommand({ action: "workspace-sync" })
  f.current = async () => (await workspaceCommand({ action: "workspace-status" })).active.windowIds
  return f
}

test("工作空间切换时目标页被替换或收纳前丢失，不关闭原窗也不自动保存残缺窗口", async () => {
  for (const [when, change] of [
    ["onCreate", tabs => { tabs[1].id = 99 }],
    ["onRecheck", tabs => { tabs.pop() }],
    ["onRecheck", tabs => { tabs[1].id = 99 }],
    ["onRecheck", tabs => { tabs[1].groupId = 55 }],
  ]) {
    const f = await switchFixture()
    f[when] = change
    await assert.rejects(f.switch(), /未完整恢复/)
    await f.sync()
    assert.deepEqual(f.removed, [])
    assert.deepEqual(await f.current(), [2])
    assert.deepEqual(f.savedTargets, [])
  }
})

test("工作空间切换允许同一标签正常重定向和未提交的占位页", async () => {
  const f = await switchFixture()
  f.onCreate = tabs => {
    tabs[0].url += "/redirect"
    tabs[1].pendingUrl = tabs[1].url
    tabs[1].url = ""
  }
  assert.match((await f.switch()).message, /自动保存已开启/)
  assert.deepEqual(f.removed, [20])
  assert.deepEqual(await f.current(), [3])
})

test("工作空间恢复等待标签组可读，保留已创建窗口的编号", async () => {
  const f = await switchFixture()
  const ids = []
  let queries = 0
  f.chrome.tabs.group = async ({ tabIds }) => {
    for (const t of f.windows[1].tabs) if (tabIds.includes(t.id)) t.groupId = 9
    return 9
  }
  f.chrome.tabGroups.update = async () => {}
  f.chrome.tabGroups.query = async () => ++queries === 1 ? [] : [{ id: 9, windowId: 3 }]
  const result = await f.workspace.restoreWindows([{
    focused: true, groups: [{ title: "测试", color: "blue", collapsed: false }],
    tabs: [true, false].map(active => ({ url: "https://example.org/same", active, pinned: false, group: 0 })),
  }], ids)
  assert.deepEqual(result, { opened: 1, incomplete: 0 })
  assert.deepEqual(ids, [3])
  assert.equal(queries, 2)
})

test("工作空间挂接期间目标缺页或标签查询失败时仍回到原来的自动保存", async () => {
  for (const failure of ["missing", "query"]) {
    const f = await switchFixture()
    const { session } = f.chrome.storage
    const set = session.set
    session.set = async fields => {
      await set(fields)
      if (fields["tk.workspace.active"]?.windowIds[0] !== 3) return
      if (failure === "missing") f.windows[1].tabs.pop()
      else f.chrome.tabs.query = async () => { throw Error("标签暂不可读") }
    }
    await assert.rejects(f.switch(), /未完整恢复/)
    await f.sync()
    assert.deepEqual(f.removed, [])
    assert.deepEqual(await f.current(), [2])
    assert.deepEqual(f.savedTargets, [])
  }
})

function archiveFixture() {
  const f = fixture()
  f.windows.shift()
  const { chrome } = f
  const { local } = chrome.storage
  const target = f.windows[0]
  const all = () => f.windows.flatMap(w => w.tabs)
  const byId = id => all().find(t => t.id === id)
  const metadata = new Map()
  const group = id => {
    const member = all().find(t => t.groupId === id)
    if (!member) throw Error("组不存在")
    return { id, windowId: member.windowId, color: "grey", ...metadata.get(id) }
  }
  const payload = { title: "原始归档", color: "blue", tabs: [3, 6].map(index => ({
    index, active: index === 3, url: "https://example.org/" + index, title: "页面" + index
  })) }
  const progressKey = "tabkeep.archive.restoreProgress"
  const assignmentsKey = "tabkeep.archive.assignments"
  const resultsKey = "tabkeep.archive.commandResults"
  f.command = { id: "cmd", archiveId: "saved", kind: "restore", target: "current", payload }
  f.grouped = []
  f.created = []
  f.changed = []
  f.tab = byId
  f.interrupt = async (extra = {}) => {
    const createdTabs = payload.tabs.map(({index, active}, i) => ({index, active, id: 22 + i}))
    target.tabs.push({ ...target.tabs[0], id: 21, url: "about:blank", index: 1 })
    payload.tabs.forEach(({url}, i) => {
      target.tabs.push({ ...target.tabs[0], id: 22 + i, url, index: i + 2 })
    })
    await local.set({ [progressKey]: { cmd: { archiveId: "saved", browserSessionId: "session",
      target: "current", targetWindowId: 2, blankTabId: 21, payload, createdTabs, ...extra } } })
    if (extra.existingGroupId !== undefined) {
      byId(22).groupId = byId(23).groupId = extra.existingGroupId
      await local.set({ [assignmentsKey]: { ["session:" + extra.existingGroupId]: "saved" } })
    }
  }
  f.state = async () => {
    const data = await local.get()
    return { progress: data[progressKey], done: data[resultsKey], assigned: data[assignmentsKey] }
  }
  f.resume = () => f.archive.recoverInterruptedRestores("session")
  f.run = (command = f.command) => f.archive.executeCommandOnce(command, "session")
  chrome.windows.getLastFocused = async () => ({ id: target.id })
  chrome.windows.create = async ({url}) => {
    const w = win(3)
    w.tabs[0].url = url
    f.windows.push(w)
    return structuredClone(w)
  }
  chrome.tabGroups = {
    TAB_GROUP_ID_NONE: -1,
    query: async () => [...new Set(all().map(t => t.groupId).filter(id => id >= 0))].map(group),
    get: async id => group(id),
    update: async (id, fields) => { f.changed.push(id); metadata.set(id, { ...metadata.get(id), ...fields }) },
  }
  let nextId = 40
  Object.assign(chrome.tabs, {
    get: async id => {
      if (!byId(id)) throw Error("标签已关闭")
      return structuredClone(byId(id))
    },
    query: async (filter = {}) => structuredClone(all().filter(t =>
      (filter.groupId == null || t.groupId === filter.groupId) &&
      (filter.windowId == null || t.windowId === filter.windowId))),
    create: async ({url, windowId}) => {
      const tabs = f.windows.find(w => w.id === windowId).tabs
      const tab = { id: nextId++, windowId, index: tabs.length, groupId: -1, url: "", pendingUrl: url }
      tabs.push(tab)
      f.created.push(tab.id)
      await f.onCreate?.(tab)
      return structuredClone(tab)
    },
    update: async (id, fields) => { Object.assign(byId(id), fields) },
    group: async ({groupId = 90 + f.grouped.length, tabIds}) => {
      f.grouped.push(tabIds)
      tabIds.forEach(id => { byId(id).groupId = groupId })
      return groupId
    },
  })
  return f
}

test("归档恢复隔离损坏进度，不影响正常任务和快照，也不重放原命令", async () => {
  const f = archiveFixture()
  await f.interrupt()
  const { cmd } = (await f.state()).progress
  const key = "tabkeep.archive.restoreProgress"
  await f.chrome.storage.local.set({ [key]: {
    bad: null, broken: { ...cmd, createdTabs: undefined }, invalid: { ...cmd, payload: { ...cmd.payload, tabs: [null] } },
    cmd,
  } })
  await f.resume()
  assert.ok((await f.state()).done.cmd)
  assert.deepEqual(f.grouped, [[22, 23]])
  assert.deepEqual((await f.archive.collectGroups("session")).map(group => group.tabs.length), [2])
  for (const id of ["bad", "broken", "invalid"]) {
    await assert.rejects(f.run({ ...f.command, id }), /进度/)
  }
  assert.deepEqual(f.created, [])
  assert.deepEqual(f.removed, [21])
  assert.deepEqual(f.grouped, [[22, 23]])
})

test("归档恢复损坏进度保留已知残组的归档，禁止同号任务重新建组", async () => {
  const f = archiveFixture()
  await f.interrupt({ existingGroupId: 17, createdTabs: null })
  await f.resume()
  const [group] = await f.archive.collectGroups("session")
  assert.deepEqual(group.tabs, [])
  await assert.rejects(f.run(), /进度/)
  assert.deepEqual([f.created, f.removed, f.grouped, f.changed], [[], [], [], []])
})

test("归档恢复原命令号与保存的网页不一致时不接管已有标签", async () => {
  const f = archiveFixture()
  await f.interrupt()
  const changed = structuredClone(f.command)
  changed.payload.tabs[1].url += "/changed"
  await assert.rejects(f.run(changed), /进度/)
  assert.deepEqual([f.created, f.removed, f.grouped, f.changed], [[], [], [], []])
  await f.run()
  assert.deepEqual(f.grouped, [[22, 23]])
})

test("归档恢复重连时旧会话的进度不会反复读取命令完成表", async () => {
  const f = archiveFixture()
  await f.interrupt({ browserSessionId: "old" })
  const { cmd } = (await f.state()).progress
  const local = f.chrome.storage.local
  await local.set({ "tabkeep.archive.restoreProgress": Object.fromEntries(
    Array.from({ length: 50 }, (_, i) => ["old-" + i, { ...cmd, archiveId: "archive-" + i }])) })
  const get = local.get
  let reads = 0
  local.get = async key => {
    if (key === "tabkeep.archive.commandResults") reads++
    return get(key)
  }
  await f.resume()
  assert.ok(reads <= 1, "完成表读取了 " + reads + " 次")
  assert.equal(Object.keys((await f.state()).progress).length, 50)
  assert.deepEqual([f.created, f.removed, f.grouped], [[], [], []])
})

test("归档恢复和同步失败时日志不带页面网址、组名或响应片段", async t => {
  const logs = []
  t.mock.method(console, "warn", (...args) => logs.push(require("node:util").format(...args)))
  const f = archiveFixture()
  f.command.payload.title = "private-group"
  f.command.payload.tabs[0].url = "https://example.org/private-page?token=private-token"
  f.onCreate = page => {
    if (page.id === 40) throw Error("Invalid URL: " + page.pendingUrl)
  }
  await assert.rejects(f.run(), /private-group/)
  f.snapshotResponse = new Response("private-response")
  assert.equal(await f.archive.synchronizeSnapshot(true), false)
  assert.match(logs.at(-1), /解析回执/)
  f.snapshotResponse = new Response("private-response", { status: 503 })
  assert.equal(await f.archive.synchronizeSnapshot(true), false)
  assert.match(logs.at(-1), /503/)
  const recovery = archiveFixture()
  await recovery.interrupt()
  recovery.chrome.tabGroups.update = async () => { throw Error("Invalid title: private-group") }
  await recovery.resume()
  assert.equal(logs.length, 4)
  assert.doesNotMatch(logs.join("\n"), /private/)
})

test("归档恢复只清理仍为空白且未被接管的占位页", async () => {
  for (const changed of [{ url: "https://changed.test/" }, { pendingUrl: "https://changed.test/" },
    { pinned: true }, { groupId: 17 }, { windowId: 99 }, {}]) {
    const f = archiveFixture()
    await f.interrupt()
    Object.assign(f.tab(21), changed)
    await f.resume()
    assert.deepEqual(f.removed, Object.keys(changed).length ? [] : [21])
    assert.ok((await f.state()).done.cmd)
    assert.deepEqual(f.grouped, [[22, 23]])
  }
})

test("归档恢复缺页时不提交残组，重试只补缺页且不重复创建", async () => {
  const f = archiveFixture()
  await f.interrupt()
  f.windows[0].tabs.pop()
  await f.resume()
  assert.deepEqual(f.grouped, [])
  assert.deepEqual(f.removed, [])
  assert.ok((await f.state()).progress.cmd)
  assert.equal((await f.state()).done?.cmd, undefined)
  await f.run()
  await f.run()
  assert.deepEqual(f.grouped, [[22, 40]])
  assert.deepEqual(f.created, [40])
  assert.deepEqual(f.removed, [21])
})

test("归档恢复同一空缺只补开一次，页面反复关闭时保留原归档", async () => {
  const f = archiveFixture()
  await f.interrupt()
  f.windows[0].tabs.pop()
  f.onCreate = () => { f.windows[0].tabs.pop() }
  for (let i = 0; i < 3; i++) {
    await f.resume()
    await assert.rejects(f.run())
    f.restart()
  }
  assert.deepEqual(f.created, [40])
  assert.deepEqual(f.grouped, [])
  assert.deepEqual(f.removed, [])
  assert.ok((await f.state()).progress.cmd)
})

test("归档恢复不接管跳转、移动、固定、监控或已加入其他组的页面", async () => {
  for (const change of [
    f => { f.tab(23).url = "https://changed.test/" },
    f => { f.tab(23).pendingUrl = "https://changed.test/" },
    f => { f.tab(23).windowId = 99 },
    f => { f.tab(23).pinned = true },
    f => { f.checking.add(23) },
    f => { f.tab(23).groupId = 17 },
    f => { f.tab(20).groupId = f.tab(22).groupId = f.tab(23).groupId = 17 },
  ]) {
    const f = archiveFixture()
    await f.interrupt()
    change(f)
    await f.resume()
    assert.deepEqual(f.grouped, [])
    assert.deepEqual(f.changed, [])
    await assert.rejects(f.run())
    await assert.rejects(f.run())
    assert.deepEqual(f.created, [])
    assert.deepEqual(f.grouped, [])
    assert.deepEqual(f.removed, [])
    assert.equal((await f.state()).done?.cmd, undefined)
  }
})

test("归档恢复已记录分组也要核验全部成员，缺页时快照保留原归档", async () => {
  const f = archiveFixture()
  await f.interrupt({ existingGroupId: 17 })
  f.windows[0].tabs.pop()
  await f.resume()
  await assert.rejects(f.run())
  const groups = await f.archive.collectGroups("session")
  assert.deepEqual(groups.find(g => g.nativeGroupId === 17).tabs, [])
  assert.deepEqual(f.changed, [])
  assert.deepEqual(f.created, [])
  assert.equal((await f.state()).done?.cmd, undefined)
  assert.ok((await f.state()).progress.cmd)
  await f.chrome.storage.session.set({ "tabkeep.archive.browserSessionId": "session" })
  await assert.rejects(f.close(), /恢复/)
  assert.deepEqual(f.removed, [])
})

test("归档恢复支持待提交网址、延迟加载和重复网址，保留同窗其他页面", async () => {
  const f = archiveFixture()
  const tabs = f.command.payload.tabs
  tabs[1].url = tabs[0].url
  await f.interrupt()
  Object.assign(f.tab(22), { url: "", pendingUrl: tabs[0].url })
  Object.assign(f.tab(23), { url: "about:blank", pendingUrl: service("restore", f.chrome).pendingUrl(tabs[1]) })
  await f.resume()
  await f.run()
  assert.deepEqual(f.grouped, [[22, 23]])
  assert.deepEqual(f.created, [])
  assert.equal(f.tab(20).groupId, -1)
  assert.equal(f.tab(22).active, true)
  assert.equal((await f.state()).assigned["session:90"], "saved")
  const [group] = await f.archive.collectGroups("session")
  assert.deepEqual(group.tabs.map(tab => tab.url), tabs.map(tab => tab.url))
})

test("归档恢复新窗口在分组前复核已创建标签，保留用户的新页面", async () => {
  const f = archiveFixture()
  f.command.target = "new"
  f.onCreate = tab => {
    f.tab(30).url = "https://user.test/"
    if (tab.id === 41) f.tab(40).pendingUrl = "https://changed.test/"
  }
  await assert.rejects(f.run())
  await assert.rejects(f.run())
  assert.deepEqual(f.removed, [])
  assert.deepEqual(f.created, [40, 41])
  assert.deepEqual(f.grouped, [])
  f.tab(40).pendingUrl = f.command.payload.tabs[0].url
  await f.run()
  assert.deepEqual(f.grouped, [[40, 41]])
  assert.deepEqual(f.removed, [])
})

test("归档恢复在浏览器新会话中不沿用旧编号，完整分组重连不重复创建", async () => {
  const f = archiveFixture()
  await f.interrupt({ browserSessionId: "before" })
  await f.resume()
  assert.deepEqual(f.grouped, [])
  f.command.target = "current"
  await f.run()
  assert.deepEqual(f.removed, [])
  assert.deepEqual(f.grouped, [[22, 23]])
  const g = archiveFixture()
  await g.interrupt({ existingGroupId: 17 })
  await g.resume()
  await g.run()
  assert.deepEqual(g.created, [])
  assert.deepEqual(g.grouped, [])
  assert.deepEqual(g.removed, [21])
  assert.ok((await g.state()).done.cmd)
})

test("归档恢复只接续正在执行的分组，不改动被整体移入的其他分组", async () => {
  for (const grouping of [false, true]) {
    const f = archiveFixture()
    await f.interrupt({ grouping })
    f.tab(22).groupId = f.tab(23).groupId = 17
    await f.resume()
    if (grouping) {
      await f.run()
      assert.ok((await f.state()).done.cmd)
      assert.deepEqual(f.changed, [17, 17])
    } else {
      await assert.rejects(f.run())
      assert.deepEqual(f.changed, [])
      assert.deepEqual(f.removed, [])
    }
    assert.deepEqual(f.grouped, [])
  }
})

test("归档恢复创建期间被用户整体分组，不把新组误认成恢复结果", async () => {
  const f = archiveFixture()
  f.onCreate = tab => {
    if (tab.id === 41) f.tab(40).groupId = f.tab(41).groupId = 17
  }
  await assert.rejects(f.run())
  await f.resume()
  await assert.rejects(f.run())
  assert.deepEqual(f.changed, [])
  assert.deepEqual(f.created, [40, 41])
  assert.deepEqual(f.grouped, [])
})

test("归档恢复浏览器拒绝建组后，不会接管用户后来创建的组", async () => {
  const f = archiveFixture()
  f.chrome.tabs.group = async () => { throw Error("拒绝建组") }
  await assert.rejects(f.run(), /拒绝建组/)
  f.tab(40).groupId = f.tab(41).groupId = 17
  f.restart()
  await f.resume()
  await assert.rejects(f.run())
  assert.deepEqual(f.changed, [])
  assert.deepEqual(f.created, [40, 41])
})

test("归档恢复建组时成员被移动，不修改残组或标记成功", async () => {
  const f = archiveFixture()
  const group = f.chrome.tabs.group
  f.chrome.tabs.group = async options => {
    const id = await group(options)
    f.tab(41).groupId = -1
    return id
  }
  await assert.rejects(f.run())
  await f.resume()
  await assert.rejects(f.run())
  assert.deepEqual(f.changed, [])
  assert.deepEqual(f.created, [40, 41])
  assert.equal((await f.state()).done?.cmd, undefined)
  assert.ok((await f.state()).progress.cmd)
})

test("归档恢复旧任务中断不阻止之后重新恢复的分组保存内容", async () => {
  const f = archiveFixture()
  await f.interrupt()
  f.tab(22).url += "/changed"
  await assert.rejects(f.run())
  await f.run({ ...f.command, id: "new" })
  const [group] = await f.archive.collectGroups("session")
  assert.deepEqual(f.grouped, [[40, 23]])
  assert.equal(group.archiveId, "saved")
  assert.deepEqual(group.tabs.map(tab => tab.url).sort(), f.command.payload.tabs.map(tab => tab.url).sort())
  assert.deepEqual((await f.state()).progress, {})
})

test("归档恢复不同任务并发执行，互不覆盖进度、分组关联和完成记录", async () => {
  const f = archiveFixture()
  const other = { ...f.command, id: "second", archiveId: "another", payload: {
    ...f.command.payload, tabs: f.command.payload.tabs.map(tab => ({ ...tab, url: tab.url + "/other" })),
  } }
  const snapshots = []
  const local = f.chrome.storage.local
  const save = local.set
  local.set = async fields => {
    const progress = fields["tabkeep.archive.restoreProgress"]
    if (progress) snapshots.push(structuredClone(progress))
    await save(fields)
  }
  await Promise.all([f.run(), f.run(other)])
  assert.ok(snapshots.some(s => s.cmd?.createdTabs.length === 2 && s.second?.createdTabs.length === 2))
  const { progress, done, assigned } = await f.state()
  assert.deepEqual(progress, {})
  assert.deepEqual(Object.keys(done).sort(), ["cmd", "second"])
  assert.deepEqual(Object.values(assigned).sort(), ["another", "saved"])
  assert.equal(f.created.length, 4)
  assert.equal(f.grouped.length, 2)
})

test("归档恢复首次并发读取时使用同一浏览器身份和会话", async () => {
  const f = archiveFixture()
  const identities = await Promise.all(Array.from({length: 5}, () => f.archive.getBrowserIdentity()))
  for (const identity of identities) assert.deepEqual(identity, await f.archive.getBrowserIdentity())
})

test("归档恢复批量保存分组关联，连续同步相同回执不重复写入", async () => {
  const f = archiveFixture()
  const w = f.windows[0]
  w.tabs = Array.from({ length: 20 }, (_, i) => ({ ...w.tabs[0], id: i, index: i, groupId: i }))
  const local = f.chrome.storage.local
  const save = local.set
  let writes = 0
  local.set = async fields => {
    if (fields["tabkeep.archive.assignments"]) writes++
    await save(fields)
  }
  for (let i = 0; i < 2; i++) assert.equal(await f.archive.synchronizeSnapshot(true), true)
  assert.equal(Object.keys((await f.state()).assigned).length, 20)
  assert.equal(writes, 1)
})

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

test("价格提醒只确认成功或已显示的通知，不自动打开网页", async () => {
  const shown = [], receipts = [], tabs = []
  let onClick
  const chrome = {
    runtime: {getURL: name => name},
    alarms: {onAlarm: {addListener() {}}},
    notifications: {
      onClicked: {addListener(fn) {onClick = fn}},
      getAll(cb) {cb({"steam-price:a:existing": true})},
      create(id, options, cb) {
        shown.push(id)
        cb(id.endsWith("failed") ? "" : id)
      },
    },
    tabs: {create({url}) {tabs.push(url)}},
  }
  const apiFetch = async (path, init) => {
    if (path.endsWith("claim")) return {ok:true, json: async () => ["existing", "fresh", "failed"]
      .map(itemId => ({sourceId: "a", itemId, title:"游戏已降价"}))}
    if (path.endsWith("ack")) receipts.push(JSON.parse(init.body))
    if (path.endsWith("browser-session")) return {ok:true, json:async () => ({ticket:"test"})}
    return {ok:true}
  }
  const {sendPriceAlerts} = service("priceAlerts",chrome,{"../config/api":{apiFetch,NEWS_READER_URL:"http://localhost/reader/"}})
  await sendPriceAlerts()
  assert.deepEqual(shown,["steam-price:a:fresh","steam-price:a:failed"])
  assert.deepEqual(receipts,[{itemIds:["existing","fresh"]}])
  assert.deepEqual(tabs,[])
  onClick("watch-other")
  onClick("steam-price:a:fresh")
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(tabs,["http://localhost/reader/?collection=steam&source=a#ticket=test"])
})
