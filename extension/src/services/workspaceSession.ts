import { apiFetch } from "../config/api"
import { captureWindows, restoredState, restoreWindows, type RestoredWindows, type WorkspaceWindow } from "./workspaces"
import { safeToClose } from "./browserClose"

type Version = { id: string; revision: number; name: string }
type Session = Version & { windowIds: number[]; warning?: string; conflicted?: boolean }
class WorkspaceConflict extends Error {}
export type WorkspaceCommand = {
  action: string
  workspaceId?: string
  revision?: number
  expectedRevision?: number
  windowIds?: number[]
  previous?: string
  windowId?: number
}
const key = "tk.workspace.active"
const last = "tk.workspace.last"
const browser = /Edg\//.test(navigator.userAgent) ? "edge" : "chrome"
const session = chrome.storage.session
let timer: ReturnType<typeof setTimeout> | undefined
let queue = Promise.resolve()
let unchanged = ""

async function request<T>(path: string, body?: unknown): Promise<T> {
  const response = await apiFetch("/workspaces" + path, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  }).catch(() => {
    throw new Error("无法连接桌面端，保留原窗口，稍后重试。")
  })
  if (response.status === 409)
    throw new WorkspaceConflict("快照已在其他位置更新。请另存当前窗口或停止自动保存后重新切换。")
  if (!response.ok) throw new Error("无法读写工作空间，请刷新后重试。")
  return response.json()
}

async function current(): Promise<Session | undefined> {
  return (await session.get(key))[key]
}

async function attach(state: Session) {
  unchanged = ""
  await chrome.storage.local.set({ [last]: state.id })
  await session.set({ [key]: state })
}

async function save(state: Session, manual = false, force = false) {
  const open = await chrome.windows.getAll({ windowTypes: ["normal"] })
  const live = state.windowIds.filter((id) => open.some((w) => !w.incognito && w.id === id))
  if (live.length !== state.windowIds.length) {
    state.windowIds = live
    if (!live.length) {
      await session.remove(key)
      return
    }
    await session.set({ [key]: state })
  }
  if (state.conflicted && !manual && !force) return
  const data = await captureWindows(live)
  if (!data.windows.length) {
    throw new Error("当前窗口没有可保存的普通网页，已保留上次快照。")
  }
  const body = { name: state.name, browser, windows: data.windows }
  const signature = JSON.stringify(body)
  if (!force && !manual && !state.warning && unchanged === signature) return data
  const result = await request<Version>("/" + state.id + "/" + state.revision + (manual ? "" : "/auto"), body)
  state.revision = result.revision
  delete state.conflicted
  delete state.warning
  await session.set({ [key]: state })
  unchanged = signature
  return data
}

// 仅允许收纳已保存、未编辑、未播放且未发生跳转的原标签。遇到风险时保留整套原窗口。
function signature(tabs: chrome.tabs.Tab[]) {
  return JSON.stringify(tabs.map((t) => [t.id, t.windowId, t.index, t.groupId, t.pinned, t.active, t.url]))
}

async function closePlan(state: Session) {
  const tabs = (await chrome.tabs.query({})).filter((t) => state.windowIds.includes(t.windowId))
  if (!(await safeToClose(tabs))) return
  return {
    ids: tabs.map((t) => t.id!),
    signature: signature(tabs),
  }
}

async function execute(cmd: WorkspaceCommand) {
  const active = await current()
  if (cmd.action === "workspace-status") {
    const previous = (await chrome.storage.local.get(last))[last]
    return { active, previous }
  }
  if (cmd.action === "workspace-sync") {
    if (active) {
      try {
        await save(active)
      } catch (error) {
        active.warning = error instanceof Error ? error.message : "自动保存失败"
        if (error instanceof WorkspaceConflict) active.conflicted = true
        await session.set({ [key]: active })
      }
    }
    return {}
  }
  if ((active?.id || "") !== (cmd.previous || "")) throw new Error("当前工作空间已变化，请刷新。")
  if (cmd.action === "workspace-stop") {
    await session.remove(key)
    await chrome.storage.local.remove(last)
    return { message: "已停止自动保存，窗口保持打开。" }
  }
  if (cmd.action === "workspace-checkpoint" && active) {
    if (!(await save(active, true))) throw new Error("原窗口已关闭，请刷新。")
    return { message: "已保存手动快照。" }
  }
  if (cmd.action === "workspace-window" && active && cmd.windowId !== undefined) {
    const win = await chrome.windows.get(cmd.windowId)
    if (win.type !== "normal" || win.incognito) throw new Error("仅支持普通窗口。")
    const attached = active.windowIds.includes(cmd.windowId)
    const ids = attached
      ? active.windowIds.filter((id) => id !== cmd.windowId)
      : [...active.windowIds, cmd.windowId]
    if (!ids.length) throw new Error("请先加入另一个窗口，或在桌面端停止自动保存。")
    if (!(await captureWindows(ids)).windows.length) throw new Error("至少需要保留一个有网页的窗口。")
    active.windowIds = ids
    await attach(active)
    schedule()
    return { message: attached ? "此窗口已独立，切换时会保留。" : "此窗口已加入工作空间。" }
  }
  if (!cmd.workspaceId || !/^[a-f0-9]{32}$/.test(cmd.workspaceId)) throw new Error("请选择工作空间")
  const head = (await request<Version[]>("")).find((v) => v.id === cmd.workspaceId)
  if (!head) throw new Error("找不到工作空间，请刷新。")
  if (cmd.action === "workspace-bind" && !active) {
    const ids = cmd.windowIds || []
    const captured = await captureWindows(ids)
    if (!ids.length || captured.windowIds.length !== ids.length || cmd.revision !== head.revision)
      throw new Error("已保存快照，但窗口或版本已改变，请重新切换。")
    await attach({ ...head, windowIds: ids })
    schedule()
    return { message: "已开启自动保存。" }
  }
  if (
    cmd.action !== "workspace-switch" ||
    (cmd.expectedRevision !== undefined && cmd.expectedRevision !== head.revision)
  )
    throw new Error("工作空间已有更新，请刷新后再切换。")
  if (active?.id === head.id && (!cmd.revision || cmd.revision === head.revision))
    throw new Error("当前已在使用此版本。")
  const revision = cmd.revision || head.revision
  const target = await request<{ windows: WorkspaceWindow[] }>("/" + head.id + "/" + revision)
  const before = active && (await closePlan(active))
  const saved = active && (await save(active, false, true))
  const ids: number[] = []
  const expected: RestoredWindows = new Map()
  const result = await restoreWindows(target.windows, ids, expected)
  const incomplete = "目标未完整恢复，原窗口已保留。请检查新开的窗口。"
  if (result.incomplete || expected.size !== target.windows.length) throw new Error(incomplete)
  if (revision !== head.revision) {
    // 回退创建新版本，仍保留回退前的进度。若同时有其他写入，不覆盖也不收纳。
    const base = active?.id === head.id ? active.revision : head.revision
    const restored = await request<Version>("/" + head.id + "/" + base + "/auto", {
      browser,
      name: head.name,
      windows: target.windows,
    })
    head.revision = restored.revision
  }
  let closing: typeof before
  if (active && saved && before && !saved.skipped) {
    const latest = await captureWindows(active.windowIds)
    const comparable = (windows: WorkspaceWindow[]) =>
      JSON.stringify(windows.map(({ groups, tabs }) => ({ groups, tabs })))
    if (!latest.skipped && comparable(saved.windows) === comparable(latest.windows)) {
      const after = await closePlan(active)
      if (after?.signature === before.signature) closing = after
    }
  }
  // 检查原窗口及写回历史版本期间，新窗口可能已缺页。确认完整后再接管自动保存。
  if (restoredState(expected, await chrome.tabs.query({})) !== "ready") throw new Error(incomplete)
  await attach({ ...head, windowIds: ids })
  schedule()
  if (active && saved) {
    const tabs = await chrome.tabs.query({}).catch(() => undefined)
    if (!tabs || restoredState(expected, tabs) !== "ready") {
      await attach(active)
      throw new Error(incomplete)
    }
    try {
      const original = tabs.filter(t => active.windowIds.includes(t.windowId))
      if (!closing || signature(original) !== closing.signature || original.some(t => t.audible || t.pendingUrl))
        throw new Error()
      await chrome.tabs.remove(closing.ids)
      if ((await chrome.tabs.query({})).some((t) => closing.ids.includes(t.id!))) throw new Error()
    } catch {
      return { message: "已切换。原窗口有编辑、播放、特殊页面或状态变化，未全部收纳，请检查。" }
    }
  }
  return { message: "已切换到「" + head.name + "」，自动保存已开启。" }
}

export function workspaceCommand(cmd: WorkspaceCommand) {
  const work = queue.then(() => execute(cmd))
  queue = work.then(
    () => undefined,
    () => undefined,
  )
  return work
}

function schedule() {
  clearTimeout(timer)
  timer = setTimeout(() => void workspaceCommand({ action: "workspace-sync" }), 1800)
}

export function registerWorkspaceEvents() {
  chrome.windows.onRemoved.addListener(schedule)
  chrome.tabs.onCreated.addListener(schedule)
  chrome.tabs.onRemoved.addListener(schedule)
  chrome.tabs.onUpdated.addListener((_, change) => {
    // 工作空间不存播放、静音和图标状态。混合更新或新增字段仍交给原来的快照检查。
    const fields = Object.keys(change)
    if (fields.length && fields.every(key => key === "audible" || key === "mutedInfo" || key === "favIconUrl")) return
    schedule()
  })
  chrome.tabs.onMoved.addListener(schedule)
  chrome.tabs.onActivated.addListener(schedule)
  chrome.tabs.onAttached.addListener(schedule)
  chrome.tabs.onDetached.addListener(schedule)
  chrome.tabGroups.onUpdated.addListener(schedule)
  chrome.windows.onFocusChanged.addListener(schedule)
  chrome.alarms.create("workspace-sync", { periodInMinutes: 1 })
  chrome.alarms.onAlarm.addListener((a) => {
    if (a.name === "workspace-sync") void workspaceCommand({ action: "workspace-sync" })
  })
  schedule()
}
