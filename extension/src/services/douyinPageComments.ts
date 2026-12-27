type Source = "search" | "video"
type VideoPage = { id: number; url: string; source: Source; videoId: string; active: boolean }

// 仅读取现有标签。优先匹配同一话题的搜索弹层，不切换标签、不访问评论接口。
export async function readOpenedDouyinComments(query: string) {
  if (typeof query !== "string" || !query.trim() || query.length > 160) return {state:"closed", failure:"no_video"}
  const pages: VideoPage[] = []
  let different = false
  let loading = false
  const tabs = await chrome.tabs.query({url:"https://www.douyin.com/*"})
  for (const tab of tabs) {
    if (!tab.id || !tab.url || tab.incognito || tab.discarded || tab.pendingUrl) continue
    try {
      const url = new URL(tab.url)
      if (url.origin !== "https://www.douyin.com" || url.username || url.password) continue
      const path = url.pathname.replace(/\/$/, "")
      const direct = path.match(/^\/video\/([1-9]\d{0,23})$/)
      const modal = url.searchParams.getAll("modal_id")
      if (modal.length > 1 || (direct && modal.length && modal[0] !== direct[1])) continue
      const videoId = direct?.[1] ?? modal[0]
      if (!videoId || !/^[1-9]\d{0,23}$/.test(videoId)) continue
      if (!direct) {
        if (!path.startsWith("/search/") || !["general","video",""].includes(url.searchParams.get("type") ?? "")) continue
        if (decodeURIComponent(path.slice(8)) !== query.trim()) { different = true; continue }
      }
      if (tab.status === "loading") { loading = true; continue }
      pages.push({id:tab.id,url:tab.url,source:direct ? "video" : "search",videoId,active:!!tab.active})
    } catch { continue }
  }
  const matches = pages.filter(page=>page.source === "search")
  // 正在切换或搜索了其他词时，不能改读另一个后台视频。
  if (!matches.length && loading) return {state:"closed", failure:"loading"}
  const options = matches.length ? matches : different ? pages.filter(page=>page.active) : pages
  if (!options.length) return {state:"closed", failure:loading ? "loading" : different ? "different_query" : "no_video"}
  const active = options.filter(page=>page.active)
  if (options.length > 1 && active.length !== 1) return {state:"closed", failure:"multiple_videos"}
  const chosen = active[0] ?? options[0]
  const [result] = await chrome.scripting.executeScript({
    target:{tabId:chosen.id}, func:extractVisibleComments, args:[chosen.url,chosen.videoId,chosen.source]
  })
  return result?.result ?? {state:"unknown", failure:"read_failed"}
}

// 在扩展隔离环境中执行，只读取公开可见的一级评论，不访问站点内部状态。
function extractVisibleComments(expectedUrl: string, videoId: string, source: Source) {
  const changed = {state:"closed", failure:"page_changed"}
  if (location.href !== expectedUrl || location.origin !== "https://www.douyin.com") return changed
  const nodes = (root:ParentNode, css:string) => Array.from(root.querySelectorAll<HTMLElement>(css))
  const excluded = "[hidden],[aria-hidden=true],[contenteditable]:not([contenteditable=false]),textarea,input,form,nav"
  function visible(node:HTMLElement, clip?:DOMRect) {
    if (node.closest(excluded) || node.checkVisibility && !node.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})) return false
    const rect = node.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0 && rect.left < Math.min(innerWidth,clip?.right ?? innerWidth) &&
      rect.right > Math.max(0,clip?.left ?? 0) && rect.top < Math.min(innerHeight,clip?.bottom ?? innerHeight) &&
      rect.bottom > Math.max(0,clip?.top ?? 0)
  }
  const shown = (root:ParentNode, css:string) => nodes(root,css).filter(node=>visible(node))
  if (/安全验证|访问验证/.test(document.title) || shown(document,"iframe[src*='captcha'],.geetest_panel,#captcha_container").length)
    return {state:"verify"}
  if (shown(document,"[data-e2e='login-button'],.login-btn,.login-button").length)
    return {state:"signedOut"}
  const stats = {players:0, panels:0, rows:0}
  const empty = {state:"unknown", failure:"no_comments", stats}
  const ambiguous = {state:"unknown", failure:"ambiguous", stats}
  if (shown(document,"[data-e2e='note-detail']").length) return ambiguous
  const activeSelector = "[data-e2e='feed-active-video']"
  const groupSelector = "[data-e2e='feed-item'],[data-e2e-vid],[data-aweme-id]"
  const ownsVideo = (el:HTMLElement) => ["data-e2e-vid","data-aweme-id","data-e2e-aweme-id"].every(name=>{
    const id = el.closest("[" + name + "]")?.getAttribute(name)
    return !id || id === videoId
  })
  const details = shown(document,"[data-e2e='detail-video-info']")
  if (source === "video" && details.some(el=>!ownsVideo(el))) return changed
  const players = shown(document,activeSelector)
  stats.players = players.length
  const matched = players.filter(ownsVideo)
  if (players.length && !matched.length) return changed
  if (matched.length > 1) return ambiguous
  const player = matched[0]
  const panelCss = ".comment-mainContent,[data-e2e='comment-list'],.comment-list,.CommentList"
  const rowCss = "[data-e2e='comment-item'],.comment-item,.CommentItem"
  const skip = "[data-e2e='feed-video'],[data-e2e='search-card-video'],[data-e2e='search-card-note'],[id^='waterfall_item_'],.comment-input-container,[data-e2e='comment-level-2'],.sub-comment,.reply-list"
  const panels = new Map<HTMLElement,HTMLElement[]>()
  for (const row of nodes(document,rowCss)) {
    if (row.closest(skip) || row.parentElement?.closest(rowCss) || !visible(row)) continue
    stats.rows++
    const panel = row.closest<HTMLElement>(panelCss) ?? row.closest<HTMLElement>(activeSelector)
    if (!panel || !visible(panel) || !visible(row,panel.getBoundingClientRect())) continue
    const owner = panel.closest(activeSelector)
    if (owner && owner !== player) continue
    if (!ownsVideo(panel)) return changed
    if (!panels.has(panel)) panels.set(panel,[])
    panels.get(panel)!.push(row)
  }
  stats.panels = panels.size
  if (panels.size > 1) return ambiguous
  if (!panels.size || shown(document,"#semiTabcomment[aria-selected='false']").length) return empty
  const [panel, rows] = Array.from(panels.entries())[0]
  // 搜索弹层背后可能还有一个播放器，不能把页面上的任意列表关联到地址栏里的作品。
  const detailCss = "[data-e2e='video-detail']"
  const modalCss = "[data-e2e='feed-item'],[role='dialog'],[aria-modal='true'],[data-e2e='video-modal']," + detailCss
  if (source === "search") {
    const samePlayer = player?.contains(panel) || player?.closest(modalCss)?.contains(panel)
    const explicit = panel.closest("[data-e2e-vid],[data-aweme-id],[data-e2e-aweme-id]")
    if (!samePlayer && !explicit && !panel.closest("[role='dialog'],[aria-modal='true'],[data-e2e='video-modal']")) return ambiguous
  } else {
    const detail = details[0]?.closest(detailCss)
    if (details.length > 1 || detail && !detail.contains(panel)) return ambiguous
  }
  const clip = panel.getBoundingClientRect()
  const comments = []
  const seen = new Set<string>()
  const datePattern = /^(刚刚|\d+\s*(?:秒|分钟|小时|天)前|(?:今天|昨天|前天)(?:\s*\d{1,2}:\d{2})?|(?:20\d\d[-年./])?\d{1,2}[-月./]\d{1,2}日?)(?:\s*[·•]|$)/
  for (const row of rows) {
    const own = (el: HTMLElement) => el.closest(rowCss) === row && !el.closest(skip) && visible(el,clip)
    const first = (css:string) => nodes(row,css).find(el=>own(el) && el.innerText?.trim())
    const user = first("[data-click-from='title'],[data-e2e^='comment-username']") ??
      first(".comment-item-info-wrap a,.user-name,.comment-author,a[href*='/user/']")
    const author = user?.innerText.trim().slice(0,100) ?? ""
    const stamp = first("time,[data-e2e='comment-time'],.comment-time") ??
      nodes(row,"span,div,p").find(el=>!el.childElementCount && own(el) && datePattern.test(el.innerText.trim()))
    const time = stamp?.getAttribute("datetime") || stamp?.innerText.trim().match(datePattern)?.[1]
    let body = first("[data-e2e='comment-item-content'],[data-e2e='comment-content'],[data-e2e='comment-level-1'],.comment-item-content,.comment-content")
    // 部分页面只保留作者区和时间的语义标识。只在二者之间找正文，不读取整条卡片。
    if (!body) body = first(".comment-item-info-wrap + div")
    if (!body && user && stamp) {
      const parts = nodes(row,"*")
      const between = parts.slice(parts.indexOf(user)+1,parts.indexOf(stamp))
      const suitable = (el:HTMLElement) => own(el) && !user.contains(el) && !el.contains(stamp) &&
        !el.closest("button,[role='button']") && !el.querySelector("button,textarea,input,[contenteditable]") &&
        !!el.innerText?.trim() && !/^(作者|置顶|关注|回复|展开|分享|举报|IP属地.*)$/.test(el.innerText.trim())
      body = between.find(suitable)
    }
    if (!body || body === stamp || body.querySelector(rowCss+",textarea,input,[contenteditable],[data-e2e='comment-level-2']")) continue
    const content = body.innerText.trim().slice(0,2000)
    const key = JSON.stringify([author,content])
    if (!content || seen.has(key)) continue
    seen.add(key)
    const like = first("[data-e2e='comment-like-count'],.comment-like-count")?.innerText.trim().replace(/,/g,"")
    const likeCount = like && /^\d{1,12}$/.test(like) ? Number(like) : undefined
    comments.push({content,author,time,likeCount})
    if (comments.length === 20) break
  }
  if (location.href !== expectedUrl) return changed
  if (!comments.length) return empty
  const scope = player?.closest(groupSelector) ?? player ?? panel.closest("[role='dialog']") ?? (source === "video" ? document : null)
  const detail = (css:string) => scope ? shown(scope,css).find(el=>!el.closest(panelCss+","+rowCss))?.innerText.trim() : undefined
  const title = detail("[data-e2e='video-desc'],[data-e2e='feed-video-desc'],[data-e2e='video-title']")?.slice(0,500)
  const author = detail("[data-e2e='video-author'],[data-e2e='feed-video-author']")?.slice(0,100)
  return {state:"connected",source,videoId,title,author,comments}
}
