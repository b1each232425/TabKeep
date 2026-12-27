export type RestoreOptions = {
  mode: "lazy" | "immediate"
  loadPinned: boolean
  reuse: boolean
}

type Source = { url: string; title?: string; favIconUrl?: string; pinned?: boolean }
type Pending = Source & { laterId?: string; cleanupId?: string }
const key = "tk.restore.options"

export async function restoreOptions(value?: RestoreOptions): Promise<RestoreOptions> {
  const raw = value ?? (await chrome.storage.local.get(key))[key]
  const options: RestoreOptions = {
    mode: raw?.mode === "immediate" ? "immediate" : "lazy",
    loadPinned: raw?.loadPinned === true,
    reuse: raw?.reuse !== false,
  }
  if (value) await chrome.storage.local.set({ [key]: options })
  return options
}

const prefix = () => chrome.runtime.getURL("tabs/restore.html") + "#"

function web(value: string) {
  try {
    const url = new URL(value)
    return /^https?:$/.test(url.protocol) && !url.username && !url.password
  } catch {
    return false
  }
}

// 原始信息只保留在本地扩展页的片段中，浏览器重启后也可独立恢复。
export function pendingPage(value?: string): Pending | undefined {
  if (!value?.startsWith("chrome-extension://") || !value.startsWith(prefix())) return
  try {
    const data = JSON.parse(decodeURIComponent(value.slice(prefix().length)))
    if (typeof data.url === "string" && web(data.url) && typeof data.title === "string") return data
  } catch {
    return
  }
}

export function originalTab(tab: chrome.tabs.Tab): chrome.tabs.Tab {
  // 跳转未提交时保留原有保护，避免清理、收纳误关正在导航的标签。
  if (tab.pendingUrl && tab.url && tab.pendingUrl !== tab.url && !pendingPage(tab.pendingUrl)) return tab
  const page = pendingPage(tab.pendingUrl || tab.url)
  if (!page) return tab
  return {
    ...tab,
    url: page.url,
    title: page.title,
    favIconUrl: page.favIconUrl,
    pendingUrl: tab.pendingUrl ? page.url : undefined,
  }
}

export const cleanupBindingKey = (id: number) => "tk.cleanupTab." + id

// 待看与清理记录随占位页一起恢复。浏览器重启后标签编号会变化，唤醒前重新绑定。
export async function bindWaiting(id: number, page: Pending) {
  const bindings: Record<string, unknown> = {}
  if (typeof page.laterId === "string" && page.laterId) {
    bindings["tk.later." + id] = { id: page.laterId, url: page.url }
  }
  if (typeof page.cleanupId === "string" && page.cleanupId) {
    bindings[cleanupBindingKey(id)] = page.cleanupId
  }
  if (Object.keys(bindings).length) await chrome.storage.session.set(bindings)
}

export function pendingUrl(page: Pending) {
  return prefix() + encodeURIComponent(JSON.stringify(page))
}

export function restorePlan(options: RestoreOptions) {
  return (page: Source, active: boolean, laterId?: string, cleanupId?: string) => {
    if (active || options.mode === "immediate" || (page.pinned && options.loadPinned) || !web(page.url))
      return page.url
    const data: Pending = { url: page.url, title: page.title || page.url }
    if (page.favIconUrl && page.favIconUrl.length < 4096) data.favIconUrl = page.favIconUrl
    if (laterId) data.laterId = laterId
    if (cleanupId) data.cleanupId = cleanupId
    return pendingUrl(data)
  }
}
