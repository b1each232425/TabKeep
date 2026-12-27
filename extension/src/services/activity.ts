import { apiFetch } from "../config/api"
import { getClientId, collectionPolicy, restoreBrowserHistorySyncAlarm } from "./browserHistorySync"

type Point = { url: string; media: boolean; start: number }
type Segment = Point & { id: string; end: number }
type Options = { enabled: boolean; idle: number; media: boolean; merge: boolean }
type State = {
  verifiedAt?: number
  options: Options
  barrier?: number
  blocked: string[]
  segments: Segment[]
  checks: number[]
  last?: Point
}

const key = "tkForegroundActivity"
const alarm = "tkActivityCheck"
let state: State
let verified = false
// 标签编号只在本次后台进程有效，不写入历史或上传。
let foregroundTabId: number | undefined
const offlineLimit = 15 * 60_000
let chain = Promise.resolve()

async function sample(at: number, available: boolean): Promise<{ tabId: number; point: Point } | undefined> {
  if (!available || !state.options.enabled) return
  const win = await chrome.windows.getLastFocused()
  if (!win.focused || win.incognito || win.state === "minimized" || win.id == null) return
  const [tab] = await chrome.tabs.query({ windowId: win.id, active: true })
  if (!tab?.id || tab.incognito || !tab.url || tab.url.length > 32768 || !/^https?:\/\//i.test(tab.url)) return
  const page = new URL(tab.url)
  if (page.username || page.password || state.blocked.some(d => page.hostname === d || page.hostname.endsWith("." + d))) return
  const idle = await new Promise<string>(resolve =>
    chrome.idle.queryState(state.options.idle * 60, resolve))
  if (idle === "locked") return
  if (idle === "idle") {
    if (!state.options.media) return
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => !document.hidden && Array.from(document.querySelectorAll<HTMLMediaElement>("video,audio"))
        .some(el => !el.paused && !el.ended && el.readyState >= 3)
    })
    if (!result?.result) return
  }
  return { tabId: tab.id, point: { url: tab.url, media: idle === "idle", start: at } }
}

function enqueue(work: () => Promise<void>) {
  chain = chain.then(work).catch(() => console.warn("TabKeep 未能保存本次活跃时间"))
}

async function upload(available: boolean) {
  const segments = state.segments.slice(0, 500)
  const checks = state.checks.slice(0, 500)
  try {
    const res = await apiFetch("/history/activity", {
      method: "POST",
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ segments, checks, available, client: await getClientId(),
        browser: /Edg\//.test(navigator.userAgent) ? "edge" : "chrome" })
    })
    if (!res.ok) return
    state.segments.splice(0, segments.length)
    state.checks.splice(0, checks.length)
    await chrome.storage.local.set({ [key]: state })
  } catch {
    // 服务离线时保留队列，下一次检查重试。
  }
}

function check(sync = false, reset = false, departedTabId?: number) {
  const at = Date.now()
  enqueue(async () => {
    if (!state) {
      state = (await chrome.storage.local.get(key))[key] ?? {
        options: { enabled: false, idle: 5, media: true, merge: true }, blocked: [], segments: [], checks: []
      }
    }
    if (!verified && !sync) return
    // 等先到的激活、换窗事件处理完再判断。只有明确离开的是后台页才跳过采样。
    if (departedTabId !== undefined && state.last && foregroundTabId !== undefined &&
        departedTabId !== foregroundTabId && chrome.idle) return
    const refresh = sync || !verified || (state.segments.length >= 50 && at - (state.verifiedAt ?? 0) < 60000)
    let online = false
    if (refresh) {
      let offline = false
      const policy = await collectionPolicy(() => { offline = true })
      if (!policy) {
        if (!offline) {
          verified = false
          delete state.verifiedAt
          delete state.last
          if (state.options.enabled) await chrome.storage.local.set({ [key]: state })
          return
        }
      } else {
      online = true
      state.verifiedAt = at
      verified = true
      void restoreBrowserHistorySyncAlarm(policy)
      if (!policy.options.enabled || state.barrier !== policy.barrier) {
        delete state.last
        state.segments = []
        state.checks = []
      } else if (JSON.stringify(state.blocked) !== JSON.stringify(policy.blocked)) {
        delete state.last
        state.segments = state.segments.filter(({ url }) => {
          const host = new URL(url).hostname.replace(/\.$/, "")
          return !policy.blocked.some(d => host === d || host.endsWith("." + d))
        })
      }
      state.options = policy.options
      state.blocked = policy.blocked
      state.barrier = policy.barrier
      if (!state.options.enabled) await chrome.storage.local.remove(key)
      }
    }
    if (!state.options.enabled) return
    if (!state.verifiedAt || at < state.verifiedAt || at - state.verifiedAt >= offlineLimit) {
      verified = false
      delete state.last
      delete state.verifiedAt
      await chrome.storage.local.set({ [key]: state })
      return
    }
    verified = true
    const available = !!chrome.idle && await chrome.permissions.contains({ permissions: ["idle"] }).catch(() => false)
    if (available) chrome.idle.setDetectionInterval(state.options.idle * 60)
    const last = state.last
    if (available && !reset && last && at > last.start && at - last.start <= 120000) {
      state.segments.push({ ...last, end: at, id: crypto.randomUUID() })
    }
    const sampled = await sample(at, available).catch(() => undefined)
    foregroundTabId = sampled?.tabId
    state.last = sampled?.point
    if (available && state.options.enabled && (sync || state.last)) state.checks.push(at)
    // 限制离线缓存体积，优先保留最近的片段。
    state.checks = state.checks.slice(-4320)
    let bytes = 0
    for (let i = state.segments.length - 1; i >= 0; i--) {
      bytes += state.segments[i].url.length * 4 + 180
      if (bytes > 2000000) {
        state.segments.splice(0, i + 1)
        break
      }
    }
    await chrome.storage.local.set({ [key]: state })
    if (online) await upload(available)
  })
}

chrome.tabs.onActivated.addListener(() => check())
chrome.tabs.onUpdated.addListener((_, change, tab) => {
  if (tab.active && (change.url || change.audible !== undefined)) check()
})
chrome.tabs.onRemoved.addListener(id => check(false, false, id))
chrome.tabs.onDetached?.addListener(id => check(false, false, id))
chrome.tabs.onAttached?.addListener(() => check())
chrome.windows.onFocusChanged.addListener(() => check())
chrome.windows.onRemoved.addListener(() => check())
chrome.idle?.onStateChanged.addListener(() => check())
chrome.runtime.onStartup.addListener(() => check(true, true))
chrome.alarms.onAlarm.addListener(a => { if (a.name === alarm) check(true) })
void chrome.alarms.get(alarm).then(existing => {
  if (!existing) chrome.alarms.create(alarm, { periodInMinutes: 1 })
  check(true)
})
