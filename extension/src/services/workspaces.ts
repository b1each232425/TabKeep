import { originalTab, restoreOptions, restorePlan } from "./restore"
import { checking } from "./watchTabs"

type Group = { title: string; color: chrome.tabGroups.TabGroup["color"]; collapsed: boolean }
export const cleanupGraceKey = (id: number) => "tk.workspace.grace." + id
type Page = { title: string; url: string; active: boolean; pinned: boolean; group: number }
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
    }
    if (item.tabs.length) {
      windows.push(item)
      windowIds.push(win.id)
    }
  }
  return { windows, skipped, windowIds }
}

export async function restoreWindows(windows?: WorkspaceWindow[], createdIds: number[] = []) {
  if (
    !Array.isArray(windows) ||
    !windows.length ||
    windows.some((w) => !w.tabs.length || w.tabs.some((t) => !safeUrl(t.url)))
  )
    throw new Error("工作空间包含无效网页")
  const resolve = restorePlan(await restoreOptions())
  let focus: number | undefined
  let opened = 0
  let incomplete = 0
  for (const win of windows) {
    try {
      // 新窗口总会激活首个标签。先把当前页放到最前面，创建后移回原位。
      const active = Math.max(
        0,
        win.tabs.findIndex((t) => t.active),
      )
      const urls = win.tabs.map((t, i) => resolve(t, i === active))
      if (active) urls.unshift(...urls.splice(active, 1))
      const created = await chrome.windows.create({
        type: "normal",
        focused: false,
        url: urls,
      })
      const windowId = created.id
      if (windowId === undefined) throw new Error()
      createdIds.push(windowId)
      opened++
      if (win.focused || focus === undefined) focus = windowId
      const tabs = (await chrome.tabs.query({ windowId })).sort((a, b) => a.index - b.index)
      if (tabs.length !== win.tabs.length || tabs.some((t) => t.id === undefined)) throw new Error()
      const ids = tabs.map((t) => t.id!)
      const until = Date.now() + 10 * 60_000
      await chrome.storage.session.set(Object.fromEntries(ids.map(id => [cleanupGraceKey(id), until])))
      if (active) {
        await chrome.tabs.move(ids[0], { index: active })
        ids.splice(active, 0, ids.shift()!)
      }
      for (const [i, t] of win.tabs.entries()) {
        if (t.pinned) await chrome.tabs.update(ids[i], { pinned: true })
      }
      await chrome.tabs.update(ids[active], { active: true })
      for (const [i, group] of win.groups.entries()) {
        const members = ids.filter((_, j) => win.tabs[j].group === i)
        if (!members.length) continue
        const id = await chrome.tabs.group({
          tabIds: members as [number, ...number[]],
          createProperties: { windowId },
        })
        await chrome.tabGroups.update(id, { title: group.title, color: group.color, collapsed: group.collapsed })
      }
    } catch {
      incomplete++
    }
  }
  if (focus !== undefined) await chrome.windows.update(focus, { focused: true }).catch(() => undefined)
  // 新窗口刚返回时，部分标签尚未报告网址。确认整套可读后才允许切换收纳原窗口。
  if (!incomplete) {
    for (let attempt = 0; attempt < 25; attempt++) {
      const snapshot = await captureWindows(createdIds)
      if (
        createdIds.every((id, i) => {
          const win = snapshot.windows[snapshot.windowIds.indexOf(id)]
          return win?.tabs.length === windows[i].tabs.length && win.groups.length === windows[i].groups.length
        })
      )
        return { opened, incomplete }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    incomplete = 1
  }
  return { opened, incomplete }
}
