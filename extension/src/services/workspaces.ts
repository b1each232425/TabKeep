import { originalTab, restoreOptions, restorePlan } from "./restore"
import { checking } from "./watchTabs"

type Group = { title: string; color: chrome.tabGroups.TabGroup["color"]; collapsed: boolean }
export const cleanupGraceKey = (id: number) => "tk.workspace.grace." + id
type Page = { title: string; url: string; active: boolean; pinned: boolean; group: number; lastVisitedAt?: number | null }
export const visitKey = (id: number) => "tk.page." + id
export const seenKey = (url: string) => "tk.seen." + url
export function browserVisit(tab: chrome.tabs.Tab & { lastAccessed?: number }) {
  return tab.lastAccessed
}

// 创建窗口会先触发首个标签的激活事件，不能把它当成用户访问。
const creating = new Set<Promise<chrome.windows.Window>>()
const restoring = new Set<number>()
export async function restoringWindow(id: number) {
  if (restoring.has(id)) return true
  const pending = await Promise.allSettled([...creating])
  return pending.some(result => result.status === "fulfilled" && result.value.id === id)
}
export type WorkspaceWindow = { focused: boolean; groups: Group[]; tabs: Page[] }

function safeUrl(value: string) {
  try {
    const url = new URL(value)
    return /^https?:$/.test(url.protocol) && !url.username && !url.password
  } catch {
    return false
  }
}

export async function captureWindows(only?: number[]) {
  const all = await chrome.windows.getAll({ populate: true, windowTypes: ["normal"] })
  const groups = new Map((await chrome.tabGroups.query({})).map((g) => [g.id, g]))
  const windows: WorkspaceWindow[] = []
  const tracked: { page: Page; id: number; lastAccessed?: number }[] = []
  const windowIds: number[] = []
  let skipped = 0
  for (const win of all) {
    if (win.incognito || win.id === undefined || (only && !only.includes(win.id))) continue
    const item: WorkspaceWindow = { focused: win.focused, groups: [], tabs: [] }
    const indexes = new Map<number, number>()
    for (const tab of (win.tabs || []).map(originalTab)) {
      if (tab.incognito || tab.id === undefined || checking.has(tab.id)) continue
      const url = tab.pendingUrl || tab.url || ""
      if (!safeUrl(url)) {
        skipped++
        continue
      }
      const g = groups.get(tab.groupId)
      if (g && !indexes.has(g.id)) {
        indexes.set(g.id, item.groups.length)
        item.groups.push({ title: g.title || "", color: g.color, collapsed: g.collapsed })
      }
      item.tabs.push({
        url,
        title: tab.pendingUrl && tab.pendingUrl !== tab.url ? url : tab.title || url,
        active: tab.active,
        pinned: tab.pinned,
        group: indexes.get(tab.groupId) ?? -1,
      })
      tracked.push({ page: item.tabs[item.tabs.length - 1], id: tab.id, lastAccessed: browserVisit(tab) })
    }
    if (item.tabs.length) {
      windows.push(item)
      windowIds.push(win.id)
    }
  }
  const visits = await chrome.storage.session.get(tracked.map(t => visitKey(t.id)))
  const seen = await chrome.storage.local.get(tracked.map(t => seenKey(t.page.url)))
  for (const { page, id, lastAccessed } of tracked) {
    const visit = visits[visitKey(id)]
    const time = visit?.url === page.url ? visit.time : seen[seenKey(page.url)] ?? lastAccessed
    if (time > 0) page.lastVisitedAt = Math.floor(time)
  }
  return { windows, skipped, windowIds }
}

// 仅在本次恢复内核对窗口、标签和分组的原生编号。网页正常重定向时标签编号不变。
export type RestoredWindows = Map<number, Map<number, number>>
export function restoredState(expected: RestoredWindows, tabs: chrome.tabs.Tab[]) {
  let remaining = 0
  let loading = false
  for (const members of expected.values()) remaining += members.size
  if (!remaining) return "changed"
  for (const tab of tabs) {
    const members = expected.get(tab.windowId)
    if (!members) continue
    if (tab.id === undefined || tab.incognito || checking.has(tab.id) ||
      !members.has(tab.id) || members.get(tab.id) !== tab.groupId)
      return "changed"
    const page = originalTab(tab)
    if (!safeUrl(page.pendingUrl || page.url || "")) loading = true
    remaining--
  }
  return remaining ? "changed" : loading ? "loading" : "ready"
}

export async function restoreWindows(
  windows?: WorkspaceWindow[],
  createdIds: number[] = [],
  expected: RestoredWindows = new Map(),
) {
  if (
    !Array.isArray(windows) ||
    !windows.length ||
    windows.some((w) => !w.tabs.length || w.tabs.some((t) => !safeUrl(t.url)))
  )
    throw new Error("工作空间包含无效网页")
  const resolve = restorePlan(await restoreOptions())
  const groupWindows = new Map<number, number>()
  let focus: number | undefined
  let opened = 0
  let incomplete = 0
  for (const win of windows) {
    let restoringId: number | undefined
    try {
      // 新窗口总会激活首个标签。先把当前页放到最前面，创建后移回原位。
      const active = Math.max(
        0,
        win.tabs.findIndex((t) => t.active),
      )
      const urls = win.tabs.map((t, i) => resolve(t, i === active))
      if (active) urls.unshift(...urls.splice(active, 1))
      const creation = chrome.windows.create({
        type: "normal",
        focused: false,
        url: urls,
      })
      creating.add(creation)
      const created = await creation.finally(() => creating.delete(creation))
      const windowId = created.id
      if (windowId === undefined || created.incognito) throw new Error()
      restoringId = windowId
      restoring.add(windowId)
      createdIds.push(windowId)
      opened++
      if (win.focused || focus === undefined) focus = windowId
      const tabs = (await chrome.tabs.query({ windowId })).sort((a, b) => a.index - b.index)
      if (tabs.length !== win.tabs.length || tabs.some((t, i) => t.id === undefined || t.windowId !== windowId ||
        (created.tabs?.length && created.tabs[i]?.id !== t.id))) throw new Error()
      const ids = tabs.map((t) => t.id!)
      const membersById = new Map(ids.map(id => [id, -1]))
      expected.set(windowId, membersById)
      const until = Date.now() + 10 * 60_000
      if (active) {
        await chrome.tabs.move(ids[0], { index: active })
        ids.splice(active, 0, ids.shift()!)
      }
      const seen = await chrome.storage.local.get(win.tabs.map(t => seenKey(t.url)))
      const state: Record<string, unknown> = {}
      const initial: Record<string, number> = {}
      for (const [i, t] of win.tabs.entries()) {
        state[cleanupGraceKey(ids[i])] = until
        const time = Math.min(Date.now(), t.lastVisitedAt || seen[seenKey(t.url)] || Date.now())
        state[visitKey(ids[i])] = { url: t.url, time }
        if (!seen[seenKey(t.url)]) initial[seenKey(t.url)] = time
      }
      await chrome.storage.session.set(state)
      if (Object.keys(initial).length) await chrome.storage.local.set(initial)
      for (const [i, t] of win.tabs.entries()) {
        if (t.pinned) await chrome.tabs.update(ids[i], { pinned: true })
      }
      await chrome.tabs.update(ids[active], { active: true })
      for (const [i, group] of win.groups.entries()) {
        const members = ids.filter((_, j) => win.tabs[j].group === i)
        if (!members.length) throw new Error()
        const id = await chrome.tabs.group({
          tabIds: members as [number, ...number[]],
          createProperties: { windowId },
        })
        await chrome.tabGroups.update(id, { title: group.title, color: group.color, collapsed: group.collapsed })
        groupWindows.set(id, windowId)
        for (const member of members) membersById.set(member, id)
      }
    } catch {
      incomplete++
    } finally {
      if (restoringId !== undefined) restoring.delete(restoringId)
    }
  }
  if (focus !== undefined) await chrome.windows.update(focus, { focused: true }).catch(() => undefined)
  // 新窗口刚返回时，部分标签尚未报告网址。确认整套可读后才允许切换收纳原窗口。
  if (!incomplete) {
    for (let attempt = 0; attempt < 25; attempt++) {
      const status = restoredState(expected, await chrome.tabs.query({ windowType: "normal" }))
      if (status === "ready") {
        if (!groupWindows.size) return { opened, incomplete }
        const groups = await chrome.tabGroups.query({})
        if (groups.filter(g => groupWindows.get(g.id) === g.windowId).length === groupWindows.size)
          return { opened, incomplete }
      }
      if (status === "changed") break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    incomplete = 1
  }
  return { opened, incomplete }
}
