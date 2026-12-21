import { badgeSetting, pageKnowledge } from "./pageKnowledge"

// 只在扩展图标显示数量，笔记内容不注入网页。
const scheduled = new Map<number, ReturnType<typeof setTimeout>>()

function refresh(tabId: number) {
  clearTimeout(scheduled.get(tabId))
  const timer = setTimeout(async () => {
    try {
      const tab = await chrome.tabs.get(tabId)
      if (!tab.active || tab.incognito || tab.status !== "complete") return
      if ((await chrome.storage.local.get(badgeSetting))[badgeSetting] === false) return
      const result = await pageKnowledge(tab)
      if (scheduled.get(tabId) !== timer) return
      const current = await chrome.tabs.get(tabId)
      if (current.url !== tab.url || current.title !== tab.title || !current.active) return
      await chrome.action.setBadgeText({ tabId, text: result.matches.length ? String(result.matches.length) : "" })
    } catch {
      // 本机服务离线时清除上一次的提示。
      if (scheduled.get(tabId) === timer) clear(tabId)
    } finally {
      if (scheduled.get(tabId) === timer) scheduled.delete(tabId)
    }
  }, 650)
  scheduled.set(tabId, timer)
}

function clear(tabId: number) {
  clearTimeout(scheduled.get(tabId))
  scheduled.delete(tabId)
  void chrome.action.setBadgeText({ tabId, text: "" }).catch(() => undefined)
}

chrome.tabs.onActivated.addListener(({ tabId }) => refresh(tabId))
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  if (change.url || change.title || change.status === "loading") clear(id)
  if (tab.active && (change.status === "complete" || change.url || change.title)) refresh(id)
})
chrome.tabs.onRemoved.addListener(id => {
  clearTimeout(scheduled.get(id))
  scheduled.delete(id)
})
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes[badgeSetting]) return
  void chrome.tabs.query({}).then(tabs => tabs.forEach(tab => {
    if (tab.id === undefined) return
    clear(tab.id)
    if (tab.active && changes[badgeSetting].newValue !== false) refresh(tab.id)
  }))
})
void chrome.tabs.query({ active: true }).then(tabs => {
  for (const tab of tabs) if (tab.id !== undefined) refresh(tab.id)
})
