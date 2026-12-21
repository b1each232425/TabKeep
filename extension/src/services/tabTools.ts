import { originalTab, pendingPage, pendingUrl, restoreOptions, restorePlan } from "./restore"
import { registerWorkspaceEvents, workspaceCommand } from "./workspaceSession"
import type { RestoreOptions } from "./restore"
import { checking } from "./watchTabs"
import { browserVisit, captureWindows, cleanupGraceKey, restoreWindows, restoringWindow, visitKey as key, seenKey as urlKey, type WorkspaceWindow } from "./workspaces"
import { apiFetch } from "../config/api"

type Tab = chrome.tabs.Tab & { id: number; url: string }
type Page = { id: number; url: string; title: string }
type Kind = "duplicate" | "similar" | "blank" | "dead" | "idle"
type Candidate = Page & { kind: Kind; idleHours: number; group?: string; sleeping?: boolean }
type Request = { action: string; titles?: Record<string,string>; options?: RestoreOptions; idleHours?: number; pages?: Candidate[]; ids?: number[]; saved?: string[]; group?: boolean; urls?: string[]; groupName?: string }
const idleThresholds = [1, 4, 24, 168] as const
const local = chrome.storage.local
const session = chrome.storage.session
const web = (url: string) => /^https?:\/\//i.test(url)
const blank = /^(about:blank|(chrome|edge):\/\/newtab\/?)$/
const page = (t: Tab): Page => ({ id: t.id, url: t.url, title: t.title || t.url })
const meta = (id: number) => "tk.dirty." + id
const status = (id: number) => "tk.http." + id
const failed = (id: number) => "tk.failed." + id
const undoKey = "tk.lastCleanup"

async function tabs(cleanup = false, placeholders?: Set<number>) {
  return (await chrome.tabs.query({ windowType: "normal" }))
    .filter(t => {
      if (!cleanup) return true
      const placeholder = pendingPage(t.url)
      if (pendingPage(t.pendingUrl)) return false
      if (!placeholder) return true
      if (!placeholders || t.id === undefined || placeholder.laterId) return false
      placeholders.add(t.id)
      return true
    })
    .map(originalTab).filter((t): t is Tab =>
    !t.incognito && t.id !== undefined && !checking.has(t.id) && !!t.url && (web(t.url) || blank.test(t.url)))
}

async function observe(id: number, active: boolean) {
  const raw = await chrome.tabs.get(id).catch(() => null)
  const t = raw && originalTab(raw)
  if (!t || t.incognito || !t.url || !web(t.url)) return
  const k = urlKey(t.url)
  const previous = (await local.get(k))[k]
  const time = active ? Date.now() : previous || Date.now()
  if (!previous || active) await local.set({ [k]: time })
  if (active || (await session.get(key(id)))[key(id)]?.url !== t.url) {
    await session.set({ [key(id)]: { url: t.url, time } })
  }
}

function normalized(value: string) {
  const url = new URL(value)
  for (const name of Array.from(url.searchParams.keys())) {
    if (/^(utm_(source|medium|campaign|term|content|id)|fbclid|gclid|spm_id_from|share_source)$/i.test(name)) url.searchParams.delete(name)
  }
  return url.href
}

async function scan(idleHours = 168) {
  if (!idleThresholds.includes(idleHours as typeof idleThresholds[number])) throw new Error("请选择有效的闲置时长")
  const placeholders = new Set<number>()
  const candidates = await tabs(true, placeholders)
  const skipped: Record<string, number> = {}
  const skip = (reason: string) => { skipped[reason] = (skipped[reason] || 0) + 1 }
  const info = await session.get(candidates.flatMap(t => [key(t.id), meta(t.id), status(t.id), failed(t.id), cleanupGraceKey(t.id)]))
  const all = candidates.filter(t => {
    const grace = info[cleanupGraceKey(t.id)]
    if (grace > Date.now()) skip("恢复保护中")
    else if (placeholders.has(t.id) && !grace) skip("待加载")
    else return true
    return false
  })
  const groups = new Map((await chrome.tabGroups.query({})).map(g => [g.id, g.title || "未命名分组"]))
  const seen = await local.get(all.map(t => urlKey(t.url)))
  const first: Record<string, number> = {}
  const now = Date.now()
  const age = (t: Tab) => {
    const k = urlKey(t.url)
    const hit = info[key(t.id)]
    if (hit?.url === t.url) return now - hit.time
    const time = seen[k] || browserVisit(t) || now
    if (!seen[k]) first[k] = time
    return Math.max(0, now - time)
  }
  const protectedTab = (t: Tab) => t.active || t.audible || t.pinned || (!t.discarded && t.status === "loading") ||
    !!t.pendingUrl || !!info[meta(t.id)] || info[failed(t.id)] === t.url.split("#")[0]
  const priority = (t: Tab) => protectedTab(t) ? 2 : t.groupId >= 0 ? 1 : 0
  all.sort((a,b) => priority(b) - priority(a) || age(a) - age(b))
  const exact = new Set<string>()
  const similar = new Set<string>()
  const rows: Candidate[] = []
  for (const t of all) {
    const elapsedHours = Math.floor(age(t) / 3600000)
    const canonical = t.windowId + "|" + normalized(t.url)
    const identity = t.windowId + "|" + t.url
    let kind: Kind | undefined
    if (placeholders.has(t.id)) {
      // 延迟加载的工作空间网页仅按闲置处理，不能作为重复页直接关闭。
      if (elapsedHours >= idleHours) kind = "idle"
    } else if (blank.test(t.url)) kind = "blank"
    else if (exact.has(identity)) kind = "duplicate"
    else if (similar.has(canonical)) kind = "similar"
    else if (info[status(t.id)] === t.url.split("#")[0]) kind = "dead"
    else if (elapsedHours >= idleHours) kind = "idle"
    if (protectedTab(t)) {
      skip(t.active ? "当前页" : t.pinned ? "已固定" : t.audible ? "播放中" :
        info[meta(t.id)] ? "有未保存的编辑" : t.pendingUrl || t.status === "loading" ? "加载中" : "加载异常")
    } else if (!kind) skip("未满闲置时长")
    else rows.push({ ...page(t), kind, idleHours: elapsedHours,
      group: groups.get(t.groupId), sleeping: t.discarded || placeholders.has(t.id) })
    if (placeholders.has(t.id)) continue
    if (kind !== "similar" && kind !== "duplicate" && kind !== "idle") {
      exact.add(identity)
      similar.add(canonical)
    }
  }
  if (Object.keys(first).length) await local.set(first)
  return { rows, skipped, undo: !!(await local.get(undoKey))[undoKey]?.length }
}

async function save(pages: Page[], source: "manual" | "idle") {
  if (!pages.length) return
  const res = await apiFetch("/read-later", { method: "POST", body: JSON.stringify(pages.map(t => ({ ...t, source }))) })
  if (!res.ok || (await res.json()).saved !== pages.length) throw new Error("稍后再看保存失败，未关闭标签页")
}

async function closeSelected(req: Request) {
  const manual = req.action === "later"
  if (!manual && !idleThresholds.includes((req.idleHours ?? 168) as typeof idleThresholds[number])) throw new Error("请选择有效的闲置时长")
  const selected = new Map(req.pages?.map(t => [t.id,t]))
  const rows = manual
    ? (await tabs()).filter(t => req.ids?.includes(t.id) && web(t.url) &&
      (!req.pages || selected.get(t.id)?.url === t.url)).map(t => ({ ...page(t), kind: "manual" }))
    : (await scan(req.idleHours)).rows.filter(t => selected.get(t.id)?.url === t.url && selected.get(t.id)?.kind === t.kind)
  if (!rows.length) throw new Error("没有符合条件的页面，请重新扫描")
  await save(rows.filter(t => manual || t.kind === "idle"), manual ? "manual" : "idle")
  const closed: Page[] = []
  const removing = new Set(rows.map(t => t.id))
  for (const t of rows) {
    if (t.kind === "duplicate" || t.kind === "similar") {
      const owner = await chrome.tabs.get(t.id).catch(() => null)
      const copy = (await tabs(true)).some(other => other.windowId === owner?.windowId && !removing.has(other.id) && !other.pendingUrl &&
        (t.kind === "duplicate" ? other.url === t.url : normalized(other.url) === normalized(t.url)))
      if (!copy) continue
    }
    const state = await session.get([meta(t.id), failed(t.id), status(t.id), key(t.id), cleanupGraceKey(t.id)])
    const grace = state[cleanupGraceKey(t.id)]
    const visit = state[key(t.id)]
    const lastVisit = t.kind === "idle" && visit?.url !== t.url
      ? (await local.get(urlKey(t.url)))[urlKey(t.url)] : visit?.time
    const raw = await chrome.tabs.get(t.id).catch(() => null)
    if (!raw || checking.has(t.id)) continue
    const placeholder = pendingPage(raw.url)
    if (!manual && (grace > Date.now() || pendingPage(raw.pendingUrl) ||
        (placeholder && (!grace || placeholder.laterId || t.kind !== "idle")))) continue
    const live = originalTab(raw)
    if (!live || live.url !== t.url || live.pendingUrl || live.incognito || live.pinned || live.audible ||
        (!manual && (live.active || (!live.discarded && live.status === "loading"))) ||
        state[meta(t.id)] || (!manual && state[failed(t.id)] === t.url.split("#")[0]) ||
        (t.kind === "dead" && state[status(t.id)] !== t.url.split("#")[0]) ||
        (t.kind === "idle" && (!lastVisit || Date.now() - lastVisit < (req.idleHours ?? 168)*3600000))) continue
    try {
      await chrome.tabs.remove(t.id)
      closed.push(t)
    } catch { continue }
  }
  if (!manual && closed.length) await local.set({ [undoKey]: closed })
  return { message: (manual ? "已加入稍后再看 " + rows.length + " 页，" : "") + "已关闭 " + closed.length + " 页" +
    (closed.length < (manual ? req.ids!.length : selected.size) ? "，其余页面已跳过" : "") }
}

const waitingKey = (id: number) => "tk.later." + id
type Waiting = { id: string; url: string }

async function markOpened(ids: string[]) {
  if (!ids.length) return
  const res = await apiFetch("/read-later/change", {
    method: "POST", body: JSON.stringify({ action: "opened", ids }),
  })
  if (!res.ok) throw new Error("网页已打开，待看列表更新失败")
}

// 同一标签的地址变化和加载完成可能同时到达，串行核对，避免重复提交。
const waitingTasks = new Map<number, Promise<void>>()
function checkWaiting(tabId: number) {
  const previous = waitingTasks.get(tabId) ?? Promise.resolve()
  const task = previous.catch(() => undefined).then(() => syncWaiting(tabId)).finally(() => {
    if (waitingTasks.get(tabId) === task) waitingTasks.delete(tabId)
  })
  waitingTasks.set(tabId, task)
  return task
}

// 绑定本次保存的记录 ID，同网址再次加入待看时，旧标签不能移除新记录。
async function syncWaiting(tabId: number) {
  const key = waitingKey(tabId)
  const item: Waiting | undefined = (await session.get(key))[key]
  if (!item) return
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  if (tab && !tab.incognito) {
    if (pendingPage(tab.pendingUrl || tab.url)?.url === item.url || tab.pendingUrl === item.url) return
    if (tab.url === item.url && !tab.pendingUrl) await markOpened([item.id])
  }
  if ((await session.get(key))[key]?.id === item.id) await session.remove(key)
}

async function reopen(req: Request) {
  const undo = req.action === "undo"
  const history = req.action === "history-open"
  let items: {id: string; url: string; title?: string}[]
  if (history) items = Array.from(new Set(req.urls)).filter(web).map(url => ({id:url,url,title:req.titles?.[url]}))
  else if (undo) items = (await local.get(undoKey))[undoKey] || []
  else {
    const response = await apiFetch("/read-later")
    if (!response.ok) throw new Error("无法读取稍后再看")
    items = (await response.json()).filter((p: {id:string}) => req.saved?.includes(p.id))
  }
  if (!items.length) throw new Error("没有可打开的页面")
  const options = await restoreOptions()
  const resolve = restorePlan(options)
  const existing = options.reuse ? await tabs() : []
  const target = await chrome.windows.getLastFocused({windowTypes:["normal"]})
  if (target.incognito || target.id === undefined) throw new Error("请先打开普通浏览器窗口")
  const opened: number[] = []
  const done: string[] = []
  const immediate: string[] = []
  for (const item of items) {
    if (!web(item.url) && !(undo && blank.test(item.url))) continue
    const match = !undo && existing.find(t => t.windowId === target.id && t.url === item.url &&
      (!req.group || (t.groupId < 0 && !t.pinned)))
    const destination = match || blank.test(item.url) ? undefined : resolve(item, !opened.length, history || undo ? undefined : item.id)
    const tab = match ? await chrome.tabs.get(match.id).catch(() => null)
      : await chrome.tabs.create({ windowId: target.id, active:false, url: destination }).catch(() => null)
    if (tab?.id === undefined || tab.windowId !== target.id || (match && originalTab(tab).url !== item.url)) continue
    opened.push(tab.id)
    done.push(item.id)
    if (undo || history) continue
    const pending = pendingPage(destination ?? tab.pendingUrl ?? tab.url)
    if (pending) {
      if (match && pending.laterId !== item.id && !tab.pendingUrl) {
        await chrome.tabs.update(tab.id, { url: pendingUrl({ ...pending, laterId: item.id }) })
      }
      await session.set({ [waitingKey(tab.id)]: { id: item.id, url: item.url } })
      // 快速点击可能早于写入完成。
      await checkWaiting(tab.id)
    } else {
      immediate.push(item.id)
    }
  }
  if (!opened.length) throw new Error("打开失败，请重试")
  if (req.group) {
    const id = await chrome.tabs.group({ tabIds: opened })
    await chrome.tabGroups.update(id, { title: history ? req.groupName?.trim() || "浏览记录" : "稍后再看" })
  }
  const active = await chrome.tabs.update(opened[0], { active:true })
  if (active) await chrome.windows.update(active.windowId,{ focused:true })
  if (undo) await local.set({ [undoKey]: items.filter(t => !done.includes(t.id)) })
  else if (!history) await markOpened(immediate)
  return { message: "已打开 " + done.length + " / " + items.length + " 页" }
}

let busy = false
export async function runTabTool(req: Request & { windows?: WorkspaceWindow[] }) {
  if (busy) return { error: "正在操作标签页，请稍后重试" }
  busy = true
  try {
    if (req.action === "restore-options") return await restoreOptions(req.options)
    if (req.action === "focus-tab") {
      const tab = (await tabs()).find(t => t.id === req.ids?.[0] && t.url === req.urls?.[0])
      if (!tab) throw new Error("标签已关闭或地址已变化，请重新搜索。")
      await chrome.tabs.update(tab.id, { active: true })
      await chrome.windows.update(tab.windowId, { focused: true })
      return { ok: true }
    }
    if (req.action === "workspace-capture") return await captureWindows()
    if (req.action === "workspace-restore") return await restoreWindows(req.windows)
    if (req.action.startsWith("workspace-")) return await workspaceCommand(req)
    if (req.action === "scan") return await scan(req.idleHours)
    if (req.action === "clean" || req.action === "later") return await closeSelected(req)
    if (req.action === "undo" || req.action === "open" || req.action === "history-open") return await reopen(req)
    throw new Error("未知操作")
  } catch (e) {
    return { error: e instanceof Error ? e.message : "操作失败" }
  } finally { busy = false }
}

export function registerTabTools() {
  registerWorkspaceEvents()
  chrome.tabs.onActivated.addListener(async ({tabId, windowId}) => {
    if (!await restoringWindow(windowId)) await observe(tabId, true)
  })
  chrome.tabs.onUpdated.addListener((id, change,t) => {
    if (change.url) void restoringWindow(t.windowId).then(restoring => {
      if (!restoring) return observe(id, false)
    })
    if (change.url || change.status === "complete") {
      void checkWaiting(id).catch(() => console.warn("暂时无法更新待看列表，已保留记录"))
    }
    if (change.status === "loading") void session.remove(meta(id))
  })
  chrome.tabs.onRemoved.addListener((id, removal) => {
    void session.remove([key(id),meta(id),status(id),failed(id),waitingKey(id),cleanupGraceKey(id)])
    if (!removal.isWindowClosing) void pruneClosedUrls()
  })
  chrome.webRequest?.onCompleted.addListener(d => {
    const dead = [404,410].includes(d.statusCode)
    if (d.tabId >= 0) void session.set({ [status(d.tabId)]: dead ? d.url : null,
      [failed(d.tabId)]: !dead && d.statusCode >= 400 ? d.url : null })
  }, {urls:["http://*/*","https://*/*"], types:["main_frame"]})
  chrome.webRequest?.onErrorOccurred.addListener(d => {
    if (d.tabId >= 0) void session.set({[failed(d.tabId)]:d.url, [status(d.tabId)]:null})
  }, {urls:["http://*/*","https://*/*"], types:["main_frame"]})
  chrome.runtime.onInstalled.addListener(() => {
    chrome.contextMenus?.create({id:"tk-later",title:"添加到稍后再看",contexts:["page"],documentUrlPatterns:["http://*/*","https://*/*"]})
  })
  chrome.contextMenus?.onClicked.addListener((item,t) => {
    if (item.menuItemId === "tk-later" && t?.id) void runTabTool({action:"later",ids:[t.id]}).then(result => {
      if ("error" in result) void chrome.notifications.create({ type:"basic", iconUrl:chrome.runtime.getURL("assets/icon.png"), title:"稍后再看", message:result.error || "保存失败" })
    })
  })
  chrome.runtime.onMessage.addListener((msg,sender,reply) => {
    if (msg.type !== "TAB_TOOL") return
    if (msg.action?.startsWith("workspace-") && !sender.url?.startsWith(chrome.runtime.getURL(""))) return
    if (msg.action === "dirty") {
      if (sender.tab?.id) void session.set({ [meta(sender.tab.id)]:true })
      return
    }
    void runTabTool(sender.tab && msg.action === "later" ? {...msg,ids:[sender.tab.id]} : msg).then(reply)
    return true
  })
  void scan().catch(() => undefined)
}

let pruneTimer: ReturnType<typeof setTimeout> | undefined
function pruneClosedUrls() {
  clearTimeout(pruneTimer)
  pruneTimer = setTimeout(async () => {
    const keys = Object.keys(await local.get()).filter(k => k.startsWith("tk.seen."))
    const open = new Set((await tabs()).map(t => urlKey(t.url)))
    await local.remove(keys.filter(k => !open.has(k)))
  }, 2000)
}
