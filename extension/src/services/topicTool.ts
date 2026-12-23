// 仅接受固定平台和操作。账号信息保留在浏览器内，不读取或传输登录凭据。
const sites = {
  zhihu: "www.zhihu.com",
  douyin: "www.douyin.com",
  bilibili: "www.bilibili.com",
  kuaishou: "www.kuaishou.com",
}
type Site = keyof typeof sites
type Command = { provider: Site; mode: "start" | "poll" | "check" | "search" | "comments"; tabId?: number; query?: string; page?: number; videoId?: string }

function target({provider, mode, query, page, videoId}: Command): string {
  const home = "https://" + sites[provider]
  if (provider === "douyin" && (mode === "start" || mode === "check")) return home + "/user/self"
  if (mode === "comments") {
    if (!videoId || !/^[a-zA-Z0-9_-]{1,80}$/.test(videoId) || provider === "zhihu") throw Error()
    return home + (provider === "kuaishou" ? "/short-video/" : "/video/") + videoId
  }
  if (mode !== "search") return home + "/"
  if (!query?.trim() || query.length > 500) throw Error()
  const q = encodeURIComponent(query)
  const n = Number.isInteger(page) && Number(page) > 0 ? page : 1
  if (provider === "zhihu") return home + "/search?type=content&q=" + q + "&page=" + n
  if (provider === "bilibili") return "https://search.bilibili.com/video?keyword=" + q + "&page=" + n
  return home + "/search/" + q
}

// 此函数在扩展隔离环境执行，只读取页面中的公开结果字段和登录指示。
function inspectSite(site: Site, mode: Command["mode"], host: string, expectedUrl?: string) {
  if (expectedUrl && location.href !== expectedUrl) return {state:"unknown"}
  if (location.protocol !== "https:" || location.hostname !== host) return {state:"unknown"}
  const selectors = {
    zhihu: ".AppHeader-profileEntry .Avatar, .AppHeader-userInfo .Avatar, .AppHeader-profileEntry button img",
    bilibili: ".header-avatar-wrap a[href*='space.bilibili.com/'], .header-avatar-wrap .bili-avatar-img, .header-entry-mini .bili-avatar-img",
    douyin: "[data-e2e='nav-user'] img, [data-e2e='top-user-info'] img",
    kuaishou: ".header-user-info img, .header-user-avatar img, .user-avatar-wrapper img, .header-user img",
  }
  const visible = (e: Element) => Boolean(e.getClientRects().length) &&
    (!e.checkVisibility || e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}))
  const has = (selector: string) => Array.from(document.querySelectorAll(selector)).some(visible)
  if (has("iframe[src*='captcha'], .geetest_panel, #captcha_container") || /安全验证|访问验证/.test(document.title)) return {state:"verify"}
  if (/^\/(signin|login)/.test(location.pathname) || Array.from(document.querySelectorAll("header button,header a,.header-login-entry,.login-button,.login-btn,.AppHeader button,[data-e2e='login-button']")).some(e => visible(e) && /^(立即)?登录(\/注册)?$/.test(e.textContent?.trim() || ""))) return {state:"signedOut"}
  let confirmed = true
  if (site === "douyin") {
    // 精选页的作者头像和“我的”入口在未登录时也可能存在。
    const ownProfile = location.pathname.startsWith("/user/") &&
      Array.from(document.querySelectorAll("button, [role='button'], a, span, div")).some(e =>
        e.childElementCount === 0 && /^(编辑资料|编辑个人资料|编辑个人信息|修改资料)$/.test(e.textContent?.trim() || "") && visible(e))
    const toolbar = Array.from(document.querySelectorAll("header, [role='banner'], [data-e2e='top-nav'], #douyin-header"))
    const accountMenu = toolbar.some(bar => visible(bar) && /通知/.test(bar.textContent || "") &&
      /消息/.test(bar.textContent || "") && Array.from(bar.querySelectorAll("img")).some(img => {
        const rect = img.getBoundingClientRect()
        return visible(img) && rect.left > innerWidth * 0.75 && rect.top < 100 &&
          rect.width >= 24 && rect.width <= 72 && /avatar|avatr|头像/i.test(img.currentSrc + img.alt + img.className)
      }))
    confirmed = ownProfile || accountMenu || has(selectors.douyin)
    if (!confirmed && mode !== "search") return {state:"unknown"}
  } else if (!has(selectors[site])) return {state:"unknown"}
  if (mode === "comments") {
    const comments = Array.from(document.querySelectorAll("[data-e2e='comment-item'],.comment-item,.reply-item,.root-reply-container"))
      .filter(visible).slice(0,20).map(e => ({
        content: e.querySelector(".comment-content,.reply-content,[data-e2e='comment-level-1']")?.textContent?.trim().slice(0,2000),
        author: e.querySelector(".user-name,.name,a[href*='/user/']")?.textContent?.trim().slice(0,100)
      })).filter(e=>e.content)
    return {state:"connected",comments}
  }
  if (mode !== "search") return {state:"connected"}
  const pattern = {zhihu:/^\/(question\/\d+(?:\/answer\/\d+)?|p\/\d+)\/?$/,bilibili:/^\/video\/BV[\w]+\/?$/,douyin:/^\/video\/\d+\/?$/,kuaishou:/^\/short-video\/[\w-]+\/?$/}[site]
  const items = []
  const seen = new Set<string>()
  const links = site === "bilibili"
    ? ".bili-video-card a[href], .video-list .video-item a[href]"
    : "a[href]"
  for (const a of Array.from(document.querySelectorAll<HTMLAnchorElement>(links))) {
    if (!visible(a) || a.protocol !== "https:" || !pattern.test(a.pathname)) continue
    if (a.hostname !== (site === "bilibili" ? "www.bilibili.com" : host) && !(site === "zhihu" && a.hostname === "zhuanlan.zhihu.com")) continue
    const url = "https://" + a.hostname + (site === "bilibili" ? a.pathname.replace(/\/$/, "") : a.pathname)
    const root = a.closest("article,.List-item,.bili-video-card,[data-e2e='search-card-video'],.video-item") || a
    const title = (root.querySelector(".bili-video-card__info--tit")?.textContent || root.querySelector("h2,h3,[class*='title']")?.textContent || a.title || a.innerText || a.querySelector("img")?.alt || "").trim()
    if (!title || seen.has(url)) continue
    seen.add(url)
    let time = root.querySelector("time,.bili-video-card__info--date,[class*='publish-time']")?.textContent?.trim().slice(0,80)
    if (site === "bilibili" && time) {
      time = time.replace(/^·\s*/, "").replace(/^(\d{4})年(\d{1,2})月(\d{1,2})日$/, "$1-$2-$3")
    }
    items.push({title:title.slice(0,500),url,author:root.querySelector(".AuthorInfo-name,.bili-video-card__info--author,[class*='author']")?.textContent?.trim().slice(0,100),
      time,
      content:root.querySelector(".RichContent-inner,[class*='desc']")?.textContent?.trim().slice(0,1200)})
    if (items.length >= 20) break
  }
  return {state:confirmed ? "connected" : "unknown",items}
}

// 浏览器负责携带本站登录状态，只向桌面端返回搜索卡片。
async function zhihuComments(targetId: string) {
  const target = /^(answers|questions|articles)_([1-9]\d{0,19})$/.exec(targetId)
  if (!target) return {state:"error"}
  const url = "https://www.zhihu.com/api/v4/comment_v5/" + target[1] + "/" + target[2] +
    "/root_comment?order_by=score&limit=10"
  const reply = await fetch(url, {credentials:"include", redirect:"error", signal:AbortSignal.timeout(8000)})
  if (reply.status === 401) return {state:"signedOut"}
  if ([403, 429].includes(reply.status)) return {state:"verify"}
  if (!reply.ok) return {state:"unknown", httpStatus:reply.status}
  const raw = await reply.text()
  const data = JSON.parse(raw.replace(/("id"\s*:\s*)(\d{16,})(?=\s*[,}])/g, '$1"$2"'))
  if (!Array.isArray(data?.data)) return {state:"unknown"}
  const comments = []
  for (const row of data.data.slice(0, 10)) {
    if (!row || row.is_delete || !/^\d+$/.test(String(row.id)) || typeof row.content !== "string") continue
    const content = row.content.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, "")
      .replace(/&nbsp;/g," ").replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&amp;/g,"&").trim()
    if (content) comments.push({id:String(row.id), content:content.slice(0,2000),
      author:String(row.author?.name || "").slice(0,100), time:row.created_time, likeCount:row.like_count})
  }
  return {state:"connected", comments}
}

async function searchZhihu(query: string, page: number) {
  if (!query?.trim() || query.length > 500 || !Number.isSafeInteger(page) || page < 1) return {state:"error"}
  const params = new URLSearchParams({
    t: "general", q: query, offset: String((page - 1) * 20), limit: "20",
    search_source: "Normal", include: "data[*].highlight,object,type",
  })
  const signal = AbortSignal.timeout(7000)
  let reply: Response
  try {
    reply = await fetch("https://www.zhihu.com/api/v4/search_v3?" + params, {
      credentials: "include", redirect: "error", signal,
    })
  } catch {
    return {state:"unknown", failure:signal.aborted ? "timeout" : "network"}
  }
  if (reply.status === 401) return {state:"signedOut"}
  if (!reply.ok) return {state:"unknown", httpStatus:reply.status}
  // 知乎部分编号超过 JS 安全整数，解析前先保留原始数字串。
  const raw = await reply.text()
  const data = JSON.parse(raw.replace(/("id"\s*:\s*)(\d{16,})(?=\s*[,}])/g, '$1"$2"'))
  if (!Array.isArray(data?.data)) return {state:"unknown", httpStatus:reply.status, failure:"format"}
  const text = (v: unknown) => typeof v === "string" ? v.replace(/<[^>]*>/g, "").replace(/&nbsp;/g," ").replace(/&amp;/g,"&").trim() : ""
  const items = []
  const seen = new Set<string>()
  for (const row of data.data) {
    const obj = row?.object
    if (!obj || !/^\d+$/.test(String(obj.id))) continue
    let url: string
    if (obj.type === "answer" && /^\d+$/.test(String(obj.question?.id))) {
      url = `https://www.zhihu.com/question/${obj.question.id}/answer/${obj.id}`
    } else if (obj.type === "article") url = "https://zhuanlan.zhihu.com/p/" + obj.id
    else if (obj.type === "question") url = "https://www.zhihu.com/question/" + obj.id
    else continue
    const title = text(obj.question?.title || obj.title || row.highlight?.title)
    if (!title || seen.has(url)) continue
    seen.add(url)
    const seconds = Number(obj.created_time || obj.created)
    items.push({url, title:title.slice(0,500), author:text(obj.author?.name).slice(0,100),
      content:text(obj.excerpt || obj.excerpt_new || row.highlight?.description).slice(0,1200),
      time:seconds > 0 && seconds < 1e11 ? new Date(seconds * 1000).toISOString() : undefined})
    if (items.length === 20) break
  }
  return {state:"connected", items, hasMore:data.paging?.is_end === false}
}

// 只读取公开一级评论，避免为每个搜索结果打开并播放视频。
async function bilibiliComments(videoId: string) {
  if (!/^BV[a-zA-Z0-9]{10}$/.test(videoId)) return {state:"unknown"}
  const signal = AbortSignal.timeout(15000)
  async function read(path: string, endpoint: "view" | "reply") {
    let httpStatus: number | undefined
    try {
      const response = await fetch("https://api.bilibili.com" + path, {
        credentials: "include", redirect: "error", signal
      })
      httpStatus = response.status
      if (!response.ok) return {endpoint, httpStatus, failure:"http"}
      const payload = await response.json()
      return {endpoint, httpStatus, code:payload?.code, data:payload?.data}
    } catch {
      return {endpoint, httpStatus, failure:signal.aborted ? "timeout" : httpStatus ? "json" : "network"}
    }
  }
  function failure(result: Awaited<ReturnType<typeof read>>) {
    const {endpoint, httpStatus, code, failure} = result
    const status = httpStatus ?? 0
    const state = status === 401 || code === -101 ? "signedOut"
      : [403,412,429].includes(status) || [-352,-412,-403,-429,-509].includes(code) ? "verify" : "unknown"
    return {state, endpoint, httpStatus, code:Number.isSafeInteger(code) ? code : undefined, failure}
  }
  const view = await read("/x/web-interface/view?bvid=" + videoId, "view")
  if (view.code !== 0 || !Number.isSafeInteger(view.data?.aid)) return failure(view)
  const comments = []
  const result = await read("/x/v2/reply?type=1&sort=2&ps=20&pn=1&oid=" + view.data.aid, "reply")
  if (result.code !== 0) return failure(result)
  const data = result.data
  if (!Array.isArray(data?.replies) && data?.page?.count !== 0) return failure(result)
  for (const row of (data.replies || []).slice(0,20)) {
    if (!row || Number(row.root || 0) || typeof row.content?.message !== "string") continue
    comments.push({
      id: String(row.rpid_str || row.rpid), content: row.content.message.slice(0,2000),
      author: String(row.member?.uname || "").slice(0,100),
      likeCount: row.like, time: row.ctime
    })
  }
  return {state:"connected",comments}
}

async function readDouyin(query: string, page: number, videoId?: string) {
  const comments = videoId !== undefined
  if (comments ? !/^\d{1,24}$/.test(videoId) :
      !query?.trim() || query.length > 160 || !Number.isSafeInteger(page) || page < 1 || page > 100)
    return {state:"error"}
  const params = new URLSearchParams(comments ? {
    device_platform:"webapp", aid:"6383", channel:"channel_pc_web", aweme_id:videoId, cursor:"0", count:"10",
  } : {
    device_platform:"webapp", aid:"6383", channel:"channel_pc_web",
    search_channel:"aweme_general", search_source:"normal_search", keyword:query.trim(),
    offset:String((page-1)*10), count:"10",
  })
  const signal = AbortSignal.timeout(8000)
  let raw: string
  let httpStatus: number
  try {
    const path = comments ? "comment/list/" : "general/search/single/"
    const reply = await fetch("https://www.douyin.com/aweme/v1/web/"+path+"?"+params, {
      credentials:"include", redirect:"error", signal,
    })
    httpStatus = reply.status
    if (reply.status === 401) return {state:"signedOut",httpStatus}
    if ([403,412,429].includes(reply.status)) return {state:"verify",httpStatus:reply.status}
    if (!reply.ok) return {state:"unknown",failure:"http",httpStatus:reply.status}
    raw = await reply.text()
  } catch {
    return {state:"unknown",failure:signal.aborted ? "timeout" : "network"}
  }
  if (!raw.trim()) return {state:"unknown",failure:"empty_body",httpStatus}
  // 保留超过 JS 安全整数范围的视频编号。
  const data = JSON.parse(raw.replace(/("(?:aweme_id|cid)"\s*:\s*)(\d{16,})(?=\s*[,}])/g,'$1"$2"'))
  const code = String(data?.status_code ?? 0)
  // 只返回固定类别和数字，不传递平台提示原文、验证链接或账号信息。
  const diagnostics = {httpStatus,code:data?.status_code != null && /^\d{1,6}$/.test(code) ? Number(code) : undefined}
  const message = String(data?.status_msg ?? "")
  const verification = data?.verify_url || (data?.verify_info && Object.keys(data.verify_info).length > 0)
  if (verification || /验证|captcha/i.test(message)) return {state:"verify",failure:"verification",...diagnostics}
  if (/频繁|too many|rate limit/i.test(message)) return {state:"verify",failure:"rate_limit",...diagnostics}
  if (/登录|login/i.test(message)) return {state:"signedOut",...diagnostics}
  if (/risk|风控/i.test(message)) return {state:"verify",failure:"risk",...diagnostics}
  if (/blocked/i.test(message) || ["8","9","10001"].includes(code))
    return {state:"verify",failure:"restricted",...diagnostics}
  if (code!=="0") return {state:"unknown",failure:"platform",...diagnostics}
  if (comments) {
    if (!Array.isArray(data?.comments)) return {state:"unknown",failure:"format"}
    const rows = []
    for (const row of data.comments.slice(0,10)) {
      if (row?.aweme_id && String(row.aweme_id)!==videoId) continue
      if (!/^\d+$/.test(String(row?.cid)) || typeof row.text!=="string" || !row.text.trim()) continue
      rows.push({id:String(row.cid), content:row.text.trim().slice(0,2000), author:String(row.user?.nickname ?? "").slice(0,100),
        time:row.create_time, likeCount:row.digg_count})
    }
    if (data.comments.length && !rows.length) return {state:"unknown",failure:"format"}
    return {state:"connected",comments:rows}
  }
  if (!Array.isArray(data?.data)) return {state:"unknown",failure:"format"}
  const items = []
  const seen = new Set<string>()
  for (const row of data.data) {
    const item = row?.aweme_info ?? row?.aweme_mix_info?.mix_items?.[0] ?? row
    const id = String(item?.aweme_id ?? "")
    const title = typeof item?.desc==="string" ? item.desc.trim().slice(0,500) : ""
    if (!/^\d{1,24}$/.test(id) || !title || seen.has(id)) continue
    seen.add(id)
    const seconds = Number(item.create_time)
    items.push({url:"https://www.douyin.com/video/"+id, title,
      author:String(item.author?.nickname ?? "").slice(0,100),
      time:seconds>0 && seconds<1e11 ? new Date(seconds*1000).toISOString() : undefined})
    if (items.length === 10) break
  }
  if (data.data.length && !items.length) return {state:"unknown",failure:"format"}
  return {state:"connected",items,hasMore:items.length>0 && Number(data.has_more)===1}
}

export async function topicTool(input: Command | (Omit<Command, "mode"> & { mode: "searchExisting" }) |
  (Omit<Command, "mode"> & { mode: "searchBackground" })) {
  if (input.mode === "searchBackground") {
    if (input.provider !== "douyin") return {state:"error"}
    return readDouyin(input.query ?? "",input.page ?? 1).catch(()=>({state:"unknown",failure:"format"}))
  }
  const cmd: Command = input.mode === "searchExisting" ? {...input, mode: "search"} : input
  if (!Object.prototype.hasOwnProperty.call(sites, cmd.provider) || !["start","poll","check","search","comments"].includes(cmd.mode)) return {state:"error"}
  let id: number | undefined
  const temporary = cmd.mode === "check"
  try {
    if (cmd.provider === "douyin" && cmd.mode === "comments") {
      return await readDouyin("",1,cmd.videoId ?? "").catch(()=>({state:"unknown",failure:"format"}))
    }
    if (cmd.provider === "zhihu" && cmd.mode === "search") {
      return await searchZhihu(cmd.query ?? "", cmd.page ?? 1).catch(() => ({state:"unknown", failure:"format"}))
    }
    if (cmd.provider === "zhihu" && cmd.mode === "comments") {
      return await zhihuComments(cmd.videoId ?? "").catch(() => ({state:"unknown"}))
    }
    const url = target(cmd)
    if (cmd.provider === "bilibili" && cmd.mode === "comments") {
      return await bilibiliComments(cmd.videoId || "").catch(() => ({state:"unknown"}))
    }
    const host = new URL(url).hostname
    if (cmd.mode === "search" || cmd.mode === "comments") {
      // 优先复用匹配页，用户已有的标签不进入临时页清理流程。
      const tabs = (await chrome.tabs.query({status:"complete"})).filter(
        entry => !entry.incognito && !entry.discarded && !entry.pendingUrl
      )
      const tab = tabs.find(entry => entry.url === url) ?? (
        cmd.provider === "douyin" && cmd.mode === "search" ? tabs.find(entry => {
          if (!entry.url) return false
          try {
            const current = new URL(entry.url)
            return current.origin === "https://www.douyin.com" &&
              decodeURIComponent(current.pathname.replace(/\/$/, "")) === "/search/" + cmd.query
          } catch { return false }
        }) : undefined
      )
      if (tab?.id) {
        const [result] = await chrome.scripting.executeScript({
          target:{tabId:tab.id}, func:inspectSite, args:[cmd.provider,cmd.mode,host,tab.url!]
        })
        if (!result?.result) return {state:"unknown"}
        return cmd.provider === "bilibili" ? {...result.result, videoCardsVersion:1} : result.result
      }
      return {state:"closed"}
    }
    if (cmd.mode === "start" && cmd.provider === "douyin") {
      const page = (await chrome.tabs.query({currentWindow:true})).find(
        tab => !tab.incognito && !tab.pendingUrl && tab.url === url
      )
      if (page?.id) {
        await chrome.tabs.update(page.id, {active:true})
        return {state:"pending", tabId:page.id}
      }
    }
    id = cmd.mode === "poll" ? cmd.tabId : (await chrome.tabs.create({url,active:!temporary})).id
    if (!id) return {state:"closed"}
    if (cmd.mode === "start") return {state:"pending",tabId:id}
    let last: ReturnType<typeof inspectSite> = {state:"unknown"}
    for (let i=0;i<(temporary ? 36 : 1);i++) {
      if (temporary) await new Promise(resolve=>setTimeout(resolve,350))
      const tab = await chrome.tabs.get(id)
      if (tab.incognito) return {state:"closed"}
      if (temporary && tab.url && !tab.pendingUrl && tab.url !== url) {
        const current = new URL(tab.url)
        const expected = new URL(url)
        if (current.origin !== expected.origin || current.pathname !== expected.pathname) return {state:"unknown"}
      }
      if ((tab.status !== "complete" && !(cmd.mode === "poll" && cmd.provider === "douyin")) || !tab.url?.startsWith("https://" + host + "/")) continue
      const [result] = await chrome.scripting.executeScript({target:{tabId:id},func:inspectSite,args:[cmd.provider,cmd.mode,host]})
      if (!result?.result) continue
      last = result.result
      if (last.state === "verify" || (last.state === "signedOut" && i >= 5)) break
      if (last.state === "connected" && (cmd.mode === "check" || last.items?.length || last.comments?.length)) break
    }
    return cmd.provider === "douyin" ? {...last, loginProbeVersion:2} : last
  } catch {
    return {state:cmd.mode === "poll" ? "closed" : "error"}
  } finally {
    if (temporary && id) {
      const tab = await chrome.tabs.get(id).catch(()=>null)
      const current = tab?.pendingUrl || tab?.url
      if (tab && !tab.active && current === target(cmd)) {
        await chrome.tabs.remove(id).catch(()=>undefined)
      }
    }
  }
}
