import { siteTarget } from "./siteTarget"
// 用户点击订阅后只探测本站公开页面，有多个来源时等待选择。
type Feed = { url: string; title: string }
const limit = 2 * 1024 * 1024

function links(root: ParentNode, base: string): string[] {
  const urls = new Set<string>()
  const add = (raw: string | null) => {
    if (!raw || urls.size >= 6) return
    try {
      const url = new URL(raw, base)
      if (url.origin !== location.origin || url.username || url.password || url.href.length > 2048) return
      url.hash = ""
      urls.add(url.href)
    } catch { /* 忽略无效链接 */ }
  }
  for (const link of root.querySelectorAll("link[rel~=alternate i][href]")) {
    if (/^application\/(rss|atom|rdf)\+xml\b/i.test(link.getAttribute("type") || "")) add(link.getAttribute("href"))
  }
  for (const anchor of root.querySelectorAll("a[href]")) {
    const href = anchor.getAttribute("href")
    if (/\/(?:feed|rss|atom)(?:\.xml|\.rss)?\/?(?:[?#]|$)|\.(rss|atom)(?:[?#]|$)/i.test(href || "") ||
        /^(?:RSS|Atom)(?: Feed|订阅)?$/i.test(anchor.textContent?.trim() || "")) add(href)
    if (urls.size >= 6) break
  }
  return [...urls]
}

async function read(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal, credentials: "omit", mode: "same-origin", referrerPolicy: "no-referrer" })
  if (!response.ok || !response.body || new URL(response.url).origin !== location.origin) return
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  let size = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.length
      if (size > limit) return
      text += decoder.decode(value, { stream: true })
    }
    return { text: text + decoder.decode(), url: response.url }
  } finally { await reader.cancel().catch(() => {}) }
}

async function discover(signal: AbortSignal) {
  const found = new Map<string, Feed>()
  const checked = new Set<string>()
  async function probe(candidates: string[]) {
    const fresh = candidates.filter(url => !checked.has(url))
    for (let i = 0; i < fresh.length && !signal.aborted; i += 3) {
      const results = await Promise.all(fresh.slice(i, i+3).map(async url => {
        checked.add(url)
        const result = await read(url, signal).catch(() => undefined)
        if (!result || !/<(?:rss|feed|rdf:RDF)[\s>]/i.test(result.text.slice(0, 4096))) return
        const xml = new DOMParser().parseFromString(result.text, "application/xml")
        const root = xml.documentElement
        const channel = root.localName === "feed" ? root :
          ["rss", "RDF"].includes(root.localName) ? root.querySelector("channel") : null
        if (!channel || xml.querySelector("parsererror")) return
        const title = channel.querySelector(":scope > title")?.textContent?.trim().slice(0, 140)
        return { url: result.url, title: title || location.hostname }
      }))
      for (const feed of results) if (feed) found.set(feed.url, feed)
    }
  }
  await probe(links(document, document.baseURI))
  if (!found.size && location.pathname !== "/" && !signal.aborted) {
    const home = await read(location.origin + "/", signal).catch(() => undefined)
    if (home) {
      const template = document.createElement("template")
      template.innerHTML = home.text
      await probe(links(template.content, home.url))
    }
  }
  if (!found.size) await probe(["/feed/", "/rss.xml", "/atom.xml", "/feed.xml", "/rss", "/index.xml"].map(path => location.origin + path))
  return [...found.values()]
}

export function bindRss(menu: HTMLElement, position: () => void) {
  const panel = menu.querySelector<HTMLElement>("#rss-panel")!
  const list = panel.querySelector<HTMLElement>("#rss-list")!
  const message = panel.querySelector<HTMLElement>("#rss-message")!
  const trigger = menu.querySelector<HTMLButtonElement>("#rss")!
  const back = panel.querySelector<HTMLButtonElement>("#rss-back")!
  let current: AbortController | undefined
  function reset() {
    current?.abort()
    current = undefined
    delete menu.dataset.rss
    panel.hidden = true
    list.replaceChildren()
  }
  back.onclick = () => { reset(); position(); trigger.focus() }
  trigger.onclick = async event => {
    if (!event.isTrusted) return
    reset()
    const run = current = new AbortController()
    const page = location.href
    menu.dataset.rss = "true"
    panel.hidden = false
    const target = siteTarget(new URL(page))
    message.textContent = target === undefined ? "正在查找本站的 RSS 和 Atom…" : ""
    back.focus()
    position()
    menu.scrollTop = 0
    const timeout = setTimeout(() => run.abort(), 10000)
    const feeds = target === undefined ? await discover(run.signal).catch(() => [])
      : target ? [target] : []
    clearTimeout(timeout)
    if (run !== current) return
    const direct = feeds.length === 1 && !run.signal.aborted
    message.textContent = direct ? "" : feeds.length ? "选择要订阅的来源" : run.signal.aborted
      ? "查找超时，请稍后重试。" : "未找到可用的公开订阅源。"
    if (!feeds.length) {
      if (target === null) {
        const host = location.hostname
        const kind = host.includes("tieba.") ? "要订阅的贴吧首页" :
          host.includes("nga") ? "要订阅的 NGA 板块首页" :
          host === "github.com" ? "具体仓库" :
          host === "steamcommunity.com" ? "游戏讨论区或子版块首页" :
          host === "store.steampowered.com" ? "游戏商店详情页" :
          host.includes("civitai.") ? "模型详情页" : "模型、数据集或作者主页"
        message.textContent = "请先打开" + kind + "，再点击订阅。"
      }
      const watch = document.createElement("button")
      watch.className = "action"
      watch.type = "button"
      watch.textContent = "监控网页变化"
      watch.onclick = event => {
        if (event.isTrusted && current === run) menu.querySelector<HTMLButtonElement>("#watch")?.click()
      }
      list.append(watch)
    }
    for (const feed of feeds) {
      const button = document.createElement("button")
      button.type = "button"
      button.className = "rss-feed"
      const title = document.createElement("strong")
      const url = document.createElement("small")
      const action = document.createElement("span")
      title.textContent = target && /^(Steam|Civitai)/.test(target.title) && document.title.trim()
        ? document.title.trim().slice(0, 120) : feed.title
      url.textContent = feed.url
      action.textContent = "订阅"
      button.append(title)
      if (!direct) button.append(url)
      button.append(action)
      const subscribe = async () => {
        if (run !== current || button.disabled) return
        if (location.href !== page) {
          message.textContent = "页面已变化，请返回重新查找。"
          return
        }
        button.disabled = true
        action.textContent = "正在订阅…"
        try {
          const result = await chrome.runtime.sendMessage({ type: target ? "SUBSCRIBE_SITE" : "SUBSCRIBE_RSS", url: feed.url })
          if (current !== run) return
          button.disabled = !!result?.ok
          action.textContent = result?.ok ? "已订阅" : "重试"
          message.textContent = result?.message || "请检查 TabKeep 桌面端连接。"
        } catch {
          button.disabled = false
          action.textContent = "重试"
          if (current === run) message.textContent = "请刷新网页并检查扩展连接。"
        }
        position()
      }
      button.onclick = click => {
        if (click.isTrusted) void subscribe()
      }
      list.append(button)
      if (direct) void subscribe()
    }
    position()
  }
  return reset
}
