import { affectsSnapshot, groupedTabs } from "./tabSync"
import { originalTab, restoreOptions, restorePlan } from "./restore"
import { target as closeTarget, closeTargets, requireSafeClose, verifyTarget, type CloseTarget } from "./browserClose"
import { checking } from "./watchTabs"
import { apiFetch, ensureApiToken, FASTAPI_URL, upgradeLegacyToken } from "../config/api"
import { topicTool } from "./topicTool"
import { steamForum } from "./steamForum"
import { groupingTool } from "./tabGrouping"
import { runTabTool } from "./tabTools"

type BrowserName = "chrome" | "edge"
type GroupColor = chrome.tabGroups.ColorEnum
type RestoreTarget = "current" | "new"

interface ArchiveTab {
  url: string
  title: string
  favIconUrl?: string
  index: number
  active: boolean
}

interface ArchiveGroup {
  nativeGroupId: number
  archiveId?: string
  title: string
  color: GroupColor
  collapsed: boolean
  windowId: number
  tabs: ArchiveTab[]
}

interface ArchiveCommand {
  id: string
  kind: "restore" | "stash" | "delete"
  archiveId: string
  target?: RestoreTarget
  payload: {
    archiveId?: string
    title: string
    color: GroupColor
    collapsed?: boolean
    tabs: ArchiveTab[]
    nativeGroupId?: number
    browserSessionId?: string
  }
}

interface RestoreProgress {
  archiveId: string
  browserSessionId: string
  target: RestoreTarget
  payload: ArchiveCommand["payload"]
  targetWindowId?: number
  blankTabId?: number
  existingGroupId?: number
  grouping?: boolean
  reopened?: number[]
  createdTabs: Array<{ index: number; id: number; active: boolean }>
}

interface BrowserClosePlan {
  targets: CloseTarget[]
  groupCount: number
  tabCount: number
}

const INSTANCE_KEY = "tabkeep.archive.browserInstanceId"
let batchBusy = false
const SESSION_KEY = "tabkeep.archive.browserSessionId"
const ASSIGNMENTS_KEY = "tabkeep.archive.assignments"
const COMMAND_RESULTS_KEY = "tabkeep.archive.commandResults"
const RESTORE_PROGRESS_KEY = "tabkeep.archive.restoreProgress"
const READY_SESSION_KEY = "tabkeep.archive.readySessionId"
const MANAGED_GROUP_IDS_KEY = "tabkeep.archive.managedGroupIds"
const MANAGED_GROUP_FINGERPRINTS_KEY = "tabkeep.archive.managedGroupFingerprints"
const HEARTBEAT_MS = 20_000
const GROUP_SYNC_DELAY_MS = 650
const INITIAL_INVENTORY_TIMEOUT_MS = 20_000
const RESTORABLE_INTERNAL_PAGES = new Set(["chrome:settings", "edge:settings"])

let socket: WebSocket | null = null
let reconnectTimer: ReturnType<typeof setTimeout> | undefined
let heartbeatTimer: ReturnType<typeof setInterval> | undefined
let reconnectDelay = 1000
let connecting = false
let syncTimer: ReturnType<typeof setTimeout> | undefined
let snapshotAgain = false
let forceSnapshot = false
let snapshotCompletionRequested = false
let snapshotTask: Promise<boolean> | null = null
let lastSnapshotSessionId = ""
let acknowledgedGroups: string | undefined
let lastSnapshotComplete = false
let bridgeActive = false
let verified: WebSocket | null = null
let onVerified: (() => void) | undefined

export function bridgeConnected(): boolean {
  return verified !== null && socket === verified && verified.readyState === WebSocket.OPEN
}
let bridgeListenersRegistered = false
let identityTask: Promise<{ instanceId: string; sessionId: string }> | undefined
let archiveWrite = Promise.resolve()
const runningCommands = new Map<string, Promise<void>>()
const runningArchives = new Map<string, Promise<void>>()
const inventoryRetryConnections = new WeakSet<WebSocket>()

const browserName: BrowserName = /Edg\//.test(navigator.userAgent) ? "edge" : "chrome"

function isRestorableUrl(value: unknown): value is string {
  if (typeof value !== "string") return false
  try {
    const url = new URL(value)
    if (url.protocol === "file:") return value.startsWith("file:///") && !value.startsWith("file:////") && !url.host
    if ((url.protocol === "http:" || url.protocol === "https:") && url.hostname) return true
    return RESTORABLE_INTERNAL_PAGES.has(`${url.protocol.slice(0, -1)}:${url.hostname}`) &&
      !url.username && !url.password && !url.port
  } catch {
    return false
  }
}

async function checkArchivePages(tabs: Array<{ url?: string; title?: string }>, group: string) {
  const unsupported = tabs.find(tab => !isRestorableUrl(tab.url))
  if (unsupported) {
    throw new Error("“" + group + "”中的“" + (unsupported.title || "未知页面") + "”暂不支持恢复，请先移出分组。")
  }
  const file = tabs.find(tab => tab.url?.startsWith("file:"))
  if (!file || await chrome.extension.isAllowedFileSchemeAccess()) return
  let name = new URL(file.url!).pathname.split("/").pop() || "本地文件"
  try { name = decodeURIComponent(name) } catch { name = file.title || "本地文件" }
  throw new Error("“" + group + "”包含“" + name + "”。请在浏览器扩展管理 → TabKeep → 详细信息中开启“允许访问文件网址”后重试。")
}

async function stableId(key: string, area: "local" | "session"): Promise<string> {
  const store = area === "local" ? chrome.storage.local : chrome.storage.session
  const stored = await store.get(key)
  const value = stored[key]
  if (typeof value === "string" && value.length > 0) return value
  const created = crypto.randomUUID()
  await store.set({ [key]: created })
  return created
}

export function getBrowserIdentity(): Promise<{ instanceId: string; sessionId: string }> {
  return identityTask ??= Promise.all([
    stableId(INSTANCE_KEY, "local"),
    stableId(SESSION_KEY, "session"),
  ]).then(([instanceId, sessionId]) => ({ instanceId, sessionId }))
    .finally(() => { identityTask = undefined })
}

// 不同归档可同时恢复，但本地表的读改写必须排队，否则后一项会覆盖前一项。
function writeArchiveState(write: () => Promise<void>): Promise<void> {
  const task = archiveWrite.then(write)
  archiveWrite = task.catch(() => undefined)
  return task
}

async function getAssignments(): Promise<Record<string, string>> {
  const stored = await chrome.storage.local.get(ASSIGNMENTS_KEY)
  const value = stored[ASSIGNMENTS_KEY]
  return value && typeof value === "object" ? value as Record<string, string> : {}
}

function updateAssignments(
  sessionId: string,
  changes: Array<{ nativeGroupId: number; archiveId: string | null }>,
): Promise<void> {
  if (!changes.length) return Promise.resolve()
  return writeArchiveState(async () => {
    const assignments = await getAssignments()
    let changed = false
    for (const { nativeGroupId, archiveId } of changes) {
      const key = `${sessionId}:${nativeGroupId}`
      if (assignments[key] === (archiveId || undefined)) continue
      if (archiveId) assignments[key] = archiveId
      else delete assignments[key]
      changed = true
    }
    if (changed) await chrome.storage.local.set({ [ASSIGNMENTS_KEY]: assignments })
  })
}

function saveAssignment(sessionId: string, groupId: number, archiveId: string): Promise<void> {
  return updateAssignments(sessionId, [{ nativeGroupId: groupId, archiveId }])
}

function clearAssignment(sessionId: string, groupId: number): Promise<void> {
  return updateAssignments(sessionId, [{ nativeGroupId: groupId, archiveId: null }])
}

async function getCommandResults(): Promise<Record<string, { completedAt: number }>> {
  const stored = await chrome.storage.local.get(COMMAND_RESULTS_KEY)
  const value = stored[COMMAND_RESULTS_KEY]
  return value && typeof value === "object"
    ? value as Record<string, { completedAt: number }>
    : {}
}

async function hasCompletedCommand(commandId: string): Promise<boolean> {
  const results = await getCommandResults()
  return Boolean(results[commandId])
}

function rememberCompletedCommand(commandId: string): Promise<void> {
  return writeArchiveState(async () => {
    const results = await getCommandResults()
    results[commandId] = { completedAt: Date.now() }
    const recent = Object.entries(results)
      .sort((left, right) => right[1].completedAt - left[1].completedAt)
      .slice(0, 5000)
    await chrome.storage.local.set({ [COMMAND_RESULTS_KEY]: Object.fromEntries(recent) })
  })
}

type ProgressTable = Record<string, RestoreProgress | null>
async function getRestoreProgress(): Promise<ProgressTable> {
  const stored = await chrome.storage.local.get(RESTORE_PROGRESS_KEY)
  const value = stored[RESTORE_PROGRESS_KEY]
  return value && typeof value === "object" && !Array.isArray(value) ? value as ProgressTable : {}
}

// 保留损坏记录的命令号，防止重连将已经执行过的任务当成首次恢复。
function validProgress(entry: RestoreProgress | null): entry is RestoreProgress {
  const id = (value: number) => Number.isSafeInteger(value) && value >= 0
  if (!entry || typeof entry.archiveId !== "string" || !entry.archiveId ||
    typeof entry.browserSessionId !== "string" || !entry.browserSessionId ||
    (entry.target !== "current" && entry.target !== "new") ||
    !Array.isArray(entry.createdTabs) || !Array.isArray(entry.payload?.tabs) || !entry.payload.tabs.length ||
    typeof entry.payload.title !== "string" || typeof entry.payload.color !== "string" ||
    (entry.payload.collapsed !== undefined && typeof entry.payload.collapsed !== "boolean") ||
    (entry.payload.archiveId !== undefined && entry.payload.archiveId !== entry.archiveId) ||
    (entry.grouping !== undefined && typeof entry.grouping !== "boolean") ||
    (entry.createdTabs.length && entry.targetWindowId === undefined) ||
    [entry.targetWindowId, entry.existingGroupId, entry.blankTabId].some(n => n !== undefined && !id(n))) return false
  const positions = new Set<number>()
  for (const tab of entry.payload.tabs) {
    if (!tab || !id(tab.index) || positions.has(tab.index) || !isRestorableUrl(tab.url)) return false
    positions.add(tab.index)
  }
  if (entry.reopened !== undefined &&
    (!Array.isArray(entry.reopened) || !entry.reopened.every(index => positions.has(index)))) return false
  const ids = new Set<number>()
  for (const tab of entry.createdTabs) {
    if (!tab || !id(tab.id) || ids.has(tab.id) || !positions.delete(tab.index) || tab.id === entry.blankTabId) return false
    ids.add(tab.id)
  }
  return true
}

function saveRestoreProgress(commandId: string, progress: RestoreProgress): Promise<void> {
  return writeArchiveState(async () => {
    const all = await getRestoreProgress()
    all[commandId] = progress
    const entries = Object.entries(all).slice(-50)
    await chrome.storage.local.set({ [RESTORE_PROGRESS_KEY]: Object.fromEntries(entries) })
  })
}

function removeRestoreProgress(commandId: string): Promise<void> {
  return writeArchiveState(async () => {
    const all = await getRestoreProgress()
    const finished = all[commandId]
    if (!finished) return
    delete all[commandId]
    if (finished.existingGroupId !== undefined && finished.createdTabs?.length) {
      // 同一归档已完整重建，之前尚未建组的尝试不能再接管已复用的页面。
      for (const [id, entry] of Object.entries(all)) {
        if (entry?.archiveId !== finished.archiveId || entry.browserSessionId !== finished.browserSessionId ||
          entry.existingGroupId !== undefined) continue
        if (validProgress(entry)) delete all[id]
        else all[id] = null // 保留坏任务的命令号，但不再阻止新分组正常同步。
      }
    }
    await chrome.storage.local.set({ [RESTORE_PROGRESS_KEY]: all })
  })
}

async function getManagedGroupIds(): Promise<Record<string, boolean>> {
  const stored = await chrome.storage.session.get(MANAGED_GROUP_IDS_KEY)
  const value = stored[MANAGED_GROUP_IDS_KEY]
  return value && typeof value === "object" ? value as Record<string, boolean> : {}
}

async function getManagedGroupFingerprints(): Promise<Record<string, string>> {
  const stored = await chrome.storage.local.get(MANAGED_GROUP_FINGERPRINTS_KEY)
  const value = stored[MANAGED_GROUP_FINGERPRINTS_KEY]
  return value && typeof value === "object" ? value as Record<string, string> : {}
}

async function groupSignature(groupId: number): Promise<string | null> {
  const group = await chrome.tabGroups.get(groupId)
  const tabs = (await chrome.tabs.query({ groupId, windowId: group.windowId })).map(originalTab)
  const savedTabs = tabs
    .filter((tab) => !checking.has(tab.id!) && isRestorableUrl(tab.url))
    .sort((left, right) => left.index - right.index)
    .map((tab) => ({
      url: tab.url!,
      title: tab.title ?? "",
      index: tab.index,
      active: Boolean(tab.active),
    }))
  return savedTabs.length > 0 ? groupFingerprint(group.title ?? "", group.color, savedTabs) : null
}

export async function markTabKeepManagedGroup(groupId: number): Promise<void> {
  const { sessionId } = await getBrowserIdentity()
  const managedIds = await getManagedGroupIds()
  managedIds[`${sessionId}:${groupId}`] = true
  await chrome.storage.session.set({ [MANAGED_GROUP_IDS_KEY]: managedIds })
  const signature = await groupSignature(groupId)
  if (!signature) return
  const fingerprints = await getManagedGroupFingerprints()
  for (const [key, value] of Object.entries(fingerprints)) {
    if (key !== `${sessionId}:${groupId}` && value === signature) delete fingerprints[key]
  }
  fingerprints[`${sessionId}:${groupId}`] = signature
  await chrome.storage.local.set({ [MANAGED_GROUP_FINGERPRINTS_KEY]: fingerprints })
}

async function forgetTabKeepManagedGroup(groupId: number): Promise<void> {
  const { sessionId } = await getBrowserIdentity()
  const markerKey = `${sessionId}:${groupId}`
  const managedIds = await getManagedGroupIds()
  delete managedIds[markerKey]
  await chrome.storage.session.set({ [MANAGED_GROUP_IDS_KEY]: managedIds })
  const fingerprints = await getManagedGroupFingerprints()
  delete fingerprints[markerKey]
  await chrome.storage.local.set({ [MANAGED_GROUP_FINGERPRINTS_KEY]: fingerprints })
}

function matchesRestoreTab(tab: chrome.tabs.Tab, windowId: number, url: string): boolean {
  if (tab.windowId !== windowId || tab.incognito || tab.pinned || checking.has(tab.id!)) return false
  // 新建页面可能尚未提交网址，延迟加载页则要比较占位页中保存的原地址。
  const page = originalTab(tab)
  return (page.pendingUrl || page.url) === url
}

async function removeRestoreBlank(progress: RestoreProgress): Promise<void> {
  const { blankTabId, targetWindowId } = progress
  if (blankTabId === undefined || targetWindowId === undefined) return
  // 恢复可能跨越一次断线，用户已经在原空白页中打开了其他网页。
  const tab = await chrome.tabs.get(blankTabId).catch(() => undefined)
  if (!tab || tab.windowId !== targetWindowId || tab.url !== "about:blank" || tab.pendingUrl ||
    tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE || tab.pinned || tab.incognito ||
    tab.audible || checking.has(blankTabId)) return
  await chrome.tabs.remove(blankTabId).catch(() => undefined)
}

function restoreMembers(progress: RestoreProgress, tabs: chrome.tabs.Tab[]) {
  const windowId = progress.targetWindowId
  if (windowId === undefined || !progress.createdTabs.length) return null
  const live = new Map(tabs.map(tab => [tab.id, tab]))
  const expected = new Map(progress.payload.tabs.map(tab => [tab.index, tab.url]))
  const ids = new Set<number>()
  const groupIds = new Set<number>()
  for (const entry of [...progress.createdTabs].sort((a, b) => a.index - b.index)) {
    const url = expected.get(entry.index)
    if (!url || ids.has(entry.id)) return null
    expected.delete(entry.index)
    const tab = live.get(entry.id)
    if (!tab) continue
    if (!matchesRestoreTab(tab, windowId, url)) return null
    ids.add(entry.id)
    groupIds.add(tab.groupId)
  }
  if (groupIds.size > 1) return null
  const [groupId] = groupIds
  return { ids, groupId }
}

async function findProgressGroup(
  commandId: string,
  progress: RestoreProgress,
  retry = false,
  linkedGroupId?: number,
): Promise<chrome.tabGroups.TabGroup | null> {
  const changed = (): null => {
    if (retry) throw new Error("恢复中的网页已变化，已保留原归档和当前页面。")
    return null
  }
  const windowId = progress.targetWindowId
  if (windowId === undefined || !progress.createdTabs.length) return changed()
  // 重试时区分已关闭的页面和移到其他窗口的页面，只有前者允许补开。
  const tabs = await chrome.tabs.query(retry ? {} : { windowId })
  const members = restoreMembers(progress, tabs)
  if (!members) return changed()
  const { ids, groupId } = members
  const grouped = groupId !== undefined && groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE
  const knownGroupId = linkedGroupId ?? progress.existingGroupId
  if (ids.size !== progress.payload.tabs.length) {
    if (grouped || knownGroupId !== undefined) return changed()
    if (retry) {
      // 同一命令每个位置至多补开一次，避免自行关闭的页面在每次重连后重开。
      const closed = progress.createdTabs.filter(entry => !ids.has(entry.id))
      const reopened = new Set(progress.reopened)
      if (closed.some(entry => reopened.has(entry.index))) return changed()
      progress.reopened = [...reopened, ...closed.map(entry => entry.index)]
      progress.createdTabs = progress.createdTabs.filter(entry => ids.has(entry.id))
      progress.grouping = undefined
    }
    return null
  }
  if (!grouped) {
    if (knownGroupId !== undefined) return changed()
    // 分组和保存组号之间可能断线。先记录操作阶段，写入后再核对成员。
    progress.grouping = true
    await saveRestoreProgress(commandId, progress)
    const ready = restoreMembers(progress, await chrome.tabs.query({ windowId }))
    if (!ready || ready.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE || ready.ids.size !== ids.size) {
      progress.grouping = undefined
      await saveRestoreProgress(commandId, progress)
      return changed()
    }
    const id = await chrome.tabs.group({ tabIds: [...ids], createProperties: { windowId } }).catch(async error => {
      // 浏览器明确拒绝建组后，后来出现的同成员组不能视为本次操作的结果。
      progress.grouping = undefined
      await saveRestoreProgress(commandId, progress)
      throw error
    })
    return chrome.tabGroups.get(id)
  }
  // 不把未分组页面并入用户的组，也不改名、折叠有其他成员的组。
  if ((linkedGroupId !== undefined && linkedGroupId !== groupId) ||
    (progress.existingGroupId !== undefined && progress.existingGroupId !== groupId) ||
    tabs.some(tab => tab.groupId === groupId && !ids.has(tab.id!))) return changed()
  const assignments = await getAssignments()
  const assigned = assignments[`${progress.browserSessionId}:${groupId}`]
  if ((assigned && assigned !== progress.archiveId) ||
    (!assigned && knownGroupId === undefined && !progress.grouping)) return changed()
  const group = await chrome.tabGroups.get(groupId)
  if (group.windowId !== windowId || (group.title && group.title !== progress.payload.title)) return changed()
  return group
}

async function finishRestore(
  commandId: string,
  progress: RestoreProgress,
  group: chrome.tabGroups.TabGroup,
  recoveredAcrossSession = false,
): Promise<void> {
  if (group.windowId !== progress.targetWindowId) throw new Error("这个标签组已在其他窗口打开，已保留在原处。")
  progress.existingGroupId = group.id
  await saveRestoreProgress(commandId, progress)
  if (progress.createdTabs.length) {
    const tabs = await chrome.tabs.query({ groupId: group.id, windowId: group.windowId })
    const members = restoreMembers(progress, tabs)
    if (tabs.length !== progress.payload.tabs.length || members?.groupId !== group.id || members.ids.size !== tabs.length) {
      throw new Error("恢复中的分组成员已变化，已保留原归档和当前页面。")
    }
  }
  if (progress.createdTabs.length || recoveredAcrossSession) {
    const { title, color, collapsed } = progress.payload
    await chrome.tabGroups.update(group.id, { title, color, collapsed: false })
    const activeTab = progress.createdTabs.find(tab => tab.active)
    if (activeTab) await chrome.tabs.update(activeTab.id, { active: true })
    await chrome.tabGroups.update(group.id, { collapsed: collapsed ?? false })
  }
  await saveAssignment(progress.browserSessionId, group.id, progress.archiveId)
  await removeRestoreBlank(progress)
}

async function recoverInterruptedRestores(sessionId: string): Promise<void> {
  const progressEntries = Object.entries(await getRestoreProgress())
  if (!progressEntries.length) return
  const completed = await getCommandResults()
  const restored = new Set<string>()
  for (const [commandId, progress] of progressEntries) {
    if (!progress) continue
    if (runningCommands.has(commandId) || runningArchives.has(progress.archiveId) || restored.has(progress.archiveId)) continue
    if (completed[commandId]) {
      await removeRestoreProgress(commandId)
      continue
    }
    if (progress.browserSessionId !== sessionId || !validProgress(progress)) continue
    try {
      const group = await findProgressGroup(commandId, progress)
      if (!group) continue
      await finishRestore(commandId, progress, group)
      await rememberCompletedCommand(commandId)
      await removeRestoreProgress(commandId)
      restored.add(progress.archiveId)
    } catch {
      console.warn("[TabKeep] 恢复中断状态修复失败", { created: progress.createdTabs?.length })
    }
  }
}

async function getNormalWindowIds(): Promise<Set<number>> {
  const windows = await chrome.windows.getAll({ windowTypes: ["normal"] })
  return new Set(windows.filter((item) => !item.incognito).map((item) => item.id).filter(
    (id): id is number => typeof id === "number",
  ))
}

function restoringGroupIds(
  sessionId: string,
  assignments: Record<string, string>,
  progress: ProgressTable,
): Set<number> {
  const ids = new Set<number>()
  const archives = new Set<string>()
  for (const entry of Object.values(progress)) {
    // 即使成员表损坏，也不能将已知恢复中的残组写回完整归档。
    if (entry?.browserSessionId !== sessionId || entry.createdTabs?.length === 0) continue
    const id = entry.existingGroupId
    if (id === undefined) {
      // 旧版可能先保存了归档关联，尚未记录组号。
      archives.add(entry.archiveId)
    } else {
      const assigned = assignments[`${sessionId}:${id}`]
      if (!assigned || assigned === entry.archiveId) ids.add(id)
    }
  }
  if (archives.size) {
    for (const [key, archiveId] of Object.entries(assignments)) {
      if (key.startsWith(sessionId + ":") && archives.has(archiveId)) ids.add(Number(key.slice(sessionId.length + 1)))
    }
  }
  return ids
}

async function collectGroups(sessionId: string): Promise<ArchiveGroup[]> {
  const [groups, normalWindowIds, assignments, managedIds, knownFingerprints, progress] = await Promise.all([
    chrome.tabGroups.query({}),
    getNormalWindowIds(),
    getAssignments(),
    getManagedGroupIds(),
    getManagedGroupFingerprints(),
    getRestoreProgress(),
  ])
  const collected: Array<{
    group: chrome.tabGroups.TabGroup
    tabs: ArchiveTab[]
    signature: string | null
  }> = []
  const byGroup = groups.length ? await groupedTabs() : undefined
  const restoring = restoringGroupIds(sessionId, assignments, progress)
  for (const group of groups) {
    if (!normalWindowIds.has(group.windowId)) continue
    if (restoring.has(group.id)) {
      // 空成员快照仅同步打开状态，避免把中断时的残组写回原归档。
      collected.push({ group, tabs: [], signature: null })
      continue
    }
    const tabs = (byGroup?.get(group.id) ?? []).filter(tab => tab.windowId === group.windowId).map(originalTab)
    const savedTabs = tabs
      .map(tab => (!tab.url || tab.url === "about:blank") && tab.pendingUrl ? { ...tab, url: tab.pendingUrl } : tab)
      .filter((tab) => !checking.has(tab.id!) && isRestorableUrl(tab.url))
      .sort((left, right) => left.index - right.index)
      .map((tab) => ({
        url: tab.url!,
        title: tab.title ?? "",
        favIconUrl: tab.favIconUrl,
        index: tab.index,
        active: Boolean(tab.active),
      }))
    collected.push({
      group,
      tabs: savedTabs,
      signature: savedTabs.length > 0
        ? groupFingerprint(group.title ?? "", group.color, savedTabs)
        : null,
    })
  }
  const currentSignatureCounts = new Map<string, number>()
  for (const item of collected) {
    if (item.signature) {
      currentSignatureCounts.set(
        item.signature,
        (currentSignatureCounts.get(item.signature) ?? 0) + 1,
      )
    }
  }
  const historySignatureCounts = new Map<string, number>()
  for (const signature of new Set(Object.values(knownFingerprints))) {
    historySignatureCounts.set(signature, 1)
  }
  const result: ArchiveGroup[] = []
  let managedChanged = false
  for (const { group, tabs, signature } of collected) {
    const markerKey = `${sessionId}:${group.id}`
    const wasManaged = managedIds[markerKey] === true || Boolean(signature && (
      currentSignatureCounts.get(signature) === 1 && historySignatureCounts.get(signature) === 1
    ))
    if (wasManaged && !restoring.has(group.id)) {
      // Keep the marker for identity tracking, but include managed groups in the archive snapshot below.
      managedIds[markerKey] = true
      if (signature) {
        for (const [key, value] of Object.entries(knownFingerprints)) {
          if (key !== markerKey && value === signature) delete knownFingerprints[key]
        }
        knownFingerprints[markerKey] = signature
      } else {
        delete knownFingerprints[markerKey]
      }
      managedChanged = true
    }
    result.push({
      nativeGroupId: group.id,
      archiveId: assignments[markerKey],
      title: group.title ?? "",
      color: group.color,
      collapsed: group.collapsed,
      windowId: group.windowId,
      tabs,
    })
  }
  if (managedChanged) {
    await Promise.all([
      chrome.storage.session.set({ [MANAGED_GROUP_IDS_KEY]: managedIds }),
      chrome.storage.local.set({ [MANAGED_GROUP_FINGERPRINTS_KEY]: knownFingerprints }),
    ])
  }
  return result
}

async function synchronizeSnapshot(completion?: boolean): Promise<boolean> {
  const { instanceId, sessionId } = await getBrowserIdentity()
  const ready = await chrome.storage.local.get(READY_SESSION_KEY)
  const complete = completion ?? (
    ready[READY_SESSION_KEY] === sessionId ||
    (lastSnapshotSessionId === sessionId && lastSnapshotComplete)
  )
  if (snapshotTask) {
    snapshotAgain = true
    forceSnapshot ||= completion !== undefined
    snapshotCompletionRequested ||= complete
    const activeTask = snapshotTask
    const succeeded = await activeTask
    await Promise.resolve()
    if (!succeeded) return false
    if (snapshotAgain || snapshotCompletionRequested) {
      return synchronizeSnapshot(
        snapshotCompletionRequested ||
        (lastSnapshotSessionId === sessionId && lastSnapshotComplete),
      )
    }
    return true
  }
  forceSnapshot = completion !== undefined
  snapshotCompletionRequested = complete
  const task = (async () => {
    let succeeded = true
    do {
      snapshotAgain = false
      const force = forceSnapshot
      forceSnapshot = false
      const isComplete = snapshotCompletionRequested
      snapshotCompletionRequested = false
      // 浏览器异常和 JSON 解析错误都可能包含原始页面信息，只记录步骤和状态码。
      let step = "读取标签组"
      let status: number | undefined
      try {
        const groups = await collectGroups(sessionId)
        const body = JSON.stringify({
          browserInstanceId: instanceId,
          browserSessionId: sessionId,
          browser: browserName,
          complete: isComplete,
          groups,
        })
        // 仅合并普通事件，连接初始化、恢复和关闭前的显式同步始终需要新回执。
        if (!force && body === acknowledgedGroups) continue
        const connection = verified
        acknowledgedGroups = undefined
        step = "上传快照"
        const response = await apiFetch("/tab-groups/snapshot", {
          signal: AbortSignal.timeout(15000),
          method: "POST",
          body,
        })
        status = response.status
        if (!response.ok) throw new Error(`同步标签组失败: HTTP ${status}`)
        step = "解析回执"
        const data = await response.json() as {
          supportsLocalFiles?: boolean
          assignments: Array<{ nativeGroupId: number; archiveId: string | null; suppressed: boolean }>
        }
        step = "核对归档"
        if (isComplete && groups.some(g => g.tabs.length && !data.assignments.some(a =>
          a.nativeGroupId === g.nativeGroupId && (a.archiveId || a.suppressed)))) {
          throw new Error("标签组未收到完整归档回执。")
        }
        if (isComplete && groups.some(group => group.tabs.some(tab => tab.url.startsWith("file:")) &&
          (!data.supportsLocalFiles || !data.assignments.some(a => a.nativeGroupId === group.nativeGroupId && a.archiveId)))) {
          throw new Error("本地文件归档未确认，请重启最新版本的后端。")
        }
        step = "保存关联"
        await updateAssignments(sessionId, data.assignments)
        if (connection && verified === connection) acknowledgedGroups = body
        lastSnapshotSessionId = sessionId
        lastSnapshotComplete = isComplete
      } catch {
        console.warn("[TabKeep] 标签归档同步失败", { step, status })
        succeeded = false
        break
      }
    } while (snapshotAgain)
    return succeeded
  })()
  snapshotTask = task
  try {
    return await task
  } finally {
    if (snapshotTask === task) snapshotTask = null
  }
}

async function captureGroupsForClose(windowIds: Set<number>): Promise<{
  groupIds: number[]
  signature: string
  groupCount: number
  tabIds: number[]
}> {
  const groups = (await chrome.tabGroups.query({})).filter((group) => windowIds.has(group.windowId))
  const entries: Array<{ groupId: number; windowId: number; title: string; color: GroupColor; collapsed: boolean; tabs: Array<[number, string, number]> }> = []
  const tabIds: number[] = []

  for (const group of groups) {
    const tabs = (await chrome.tabs.query({ groupId: group.id, windowId: group.windowId })).map(originalTab)
    if (!tabs.length || tabs.some(tab => checking.has(tab.id!))) {
      throw new Error("分组暂时无法完整归档，请等待网页检查结束后再试。")
    }
    await checkArchivePages(tabs, group.title || "未命名标签组")
    const groupTabIds = tabs.map((tab) => tab.id).filter((id): id is number => typeof id === "number")
    if (groupTabIds.length !== tabs.length) {
      throw new Error(`无法读取“${group.title || "未命名标签组"}”中的全部网页，浏览器未关闭。`)
    }
    tabIds.push(...groupTabIds)
    entries.push({
      groupId: group.id,
      windowId: group.windowId,
      title: group.title ?? "",
      color: group.color,
      collapsed: group.collapsed,
      tabs: tabs
        .sort((left, right) => left.index - right.index)
        .map((tab): [number, string, number] => [tab.id ?? -1, tab.url ?? "", tab.index]),
    })
  }

  return { signature: JSON.stringify(entries), groupCount: groups.length, tabIds, groupIds: entries.map(e => e.groupId) }
}

async function runGroupBatch<T>(operation: () => Promise<T>): Promise<T> {
  if (batchBusy) throw new Error("正在处理标签组，请稍后再试。")
  batchBusy = true
  try {
    return await operation()
  } finally {
    batchBusy = false
  }
}


export function archiveGroupsForBrowserClose(sender?: number): Promise<BrowserClosePlan> {
  return runGroupBatch(async () => {
    let closed = 0
    let total = 0
    const report = async (status: string) => {
      await apiFetch("/connections/close-result", {
        method: "POST", signal: AbortSignal.timeout(2500),
        body: JSON.stringify({ browser: browserName, status, closed, total }),
      }).catch(() => undefined)
    }
    try {
      const plan = await prepareBrowserClose(async count => {
        total = count
        await report("saved")
      })
      await closeTargets(plan.targets, sender, n => { closed = n })
      await report("closed")
      return plan
    } catch (err) {
      if (!total) throw err
      await report("incomplete")
      throw new Error(`分组已保存，已处理 ${closed}/${total} 个窗口。${err instanceof Error ? err.message : "关闭未完成。"}`)
    }
  })
}

async function prepareBrowserClose(saved: (count: number) => Promise<void>): Promise<BrowserClosePlan> {
  const windows = await chrome.windows.getAll({ windowTypes: ["normal"], populate: true })
  if (!windows.length || windows.some(w => w.incognito)) throw new Error("请先关闭无痕窗口，并保留普通窗口。")
  const original = windows.map(w => ({ before: closeTarget(w, true), after: closeTarget(w, false) }))
  if (!bridgeConnected()) {
    const verified = await apiFetch("/connections/verify", { signal: AbortSignal.timeout(4000) }).catch(() => null)
    if (!verified?.ok) throw new Error("请先在扩展中连接桌面端，浏览器未关闭。")
  }
  const initialWindowSet = new Set(original.map(w => w.before.id))
  let closeSnapshot: Awaited<ReturnType<typeof captureGroupsForClose>> | null = null
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = await captureGroupsForClose(initialWindowSet)
    if (before.groupCount === 0) throw new Error("当前没有可收纳的标签分组，浏览器未关闭。")
    if (!(await synchronizeSnapshot(true))) {
      throw new Error("分组信息未能同步到 TabKeep，浏览器未关闭。请确认桌面端服务已连接后重试。")
    }
    const after = await captureGroupsForClose(initialWindowSet)
    if (before.signature === after.signature) {
      closeSnapshot = after
      break
    }
  }
  if (!closeSnapshot) {
    throw new Error("标签分组仍在变化，浏览器未关闭。请稍后重试。")
  }

  const { sessionId } = await getBrowserIdentity()
  const assignments = await getAssignments()
  const restoring = restoringGroupIds(sessionId, assignments, await getRestoreProgress())
  if (closeSnapshot.groupIds.some(id => restoring.has(id))) {
    throw new Error("部分标签组尚未恢复完整，浏览器未关闭。")
  }
  const ids = closeSnapshot.groupIds.map(id => assignments[`${sessionId}:${id}`])
  if (ids.some(id => !id) || new Set(ids).size !== ids.length) {
    throw new Error("部分标签组尚未完成归档，浏览器未关闭。")
  }
  // 保留完整窗口签名检查，但关闭范围仅取已收到归档回执的分组成员。
  const archived = new Set(closeSnapshot.tabIds)
  const targets = original.map(({ after }) => ({
    ...after, tabs: after.tabs.filter(id => archived.has(id)),
  })).filter(w => w.tabs.length > 0)
  if (targets.flatMap(w => w.tabs).length !== archived.size) throw new Error("分组已变化，已停止关闭。")
  await saved(targets.length)
  const members = windows.flatMap(w => w.tabs ?? []).filter(t => archived.has(t.id!))
  await requireSafeClose(members)
  if ((await captureGroupsForClose(initialWindowSet)).signature !== closeSnapshot.signature) {
    throw new Error("标签组已变化，已停止关闭。")
  }
  await Promise.all(original.map(w => verifyTarget(w.before)))
  await chrome.tabs.ungroup(closeSnapshot.tabIds)
  if (!(await synchronizeSnapshot(true))) {
    throw new Error("分组已解散，但最新状态未能同步。浏览器保持打开，请刷新归档确认。")
  }

  await Promise.all(targets.map(verifyTarget))
  return {
    targets,
    groupCount: closeSnapshot.groupCount,
    tabCount: closeSnapshot.tabIds.length,
  }
}

function scheduleSnapshot(): void {
  if (syncTimer) clearTimeout(syncTimer)
  syncTimer = setTimeout(() => {
    syncTimer = undefined
    if (bridgeConnected()) void synchronizeSnapshot()
  }, GROUP_SYNC_DELAY_MS)
}

async function waitForInitialBrowserInventory(connection: WebSocket): Promise<boolean> {
  const startedAt = Date.now()
  let previousSignature = ""
  let stableChecks = 0
  while (Date.now() - startedAt < INITIAL_INVENTORY_TIMEOUT_MS) {
    if (socket !== connection || connection.readyState !== WebSocket.OPEN) return false
    const [normalWindowIds, tabs, groups] = await Promise.all([
      getNormalWindowIds(),
      chrome.tabs.query({}),
      chrome.tabGroups.query({}),
    ])
    const signature = JSON.stringify({
      groups: groups
        .filter((group) => normalWindowIds.has(group.windowId))
        .map((group) => [group.id, group.windowId, group.title, group.color, group.collapsed])
        .sort((left, right) => Number(left[0]) - Number(right[0])),
      tabs: tabs
        .filter((tab) => normalWindowIds.has(tab.windowId))
        .map((tab) => [tab.id, tab.windowId, tab.groupId, tab.url, tab.status])
        .sort((left, right) => Number(left[0]) - Number(right[0])),
    })
    stableChecks = signature === previousSignature ? stableChecks + 1 : 0
    previousSignature = signature
    const tabsSettled = tabs
      .filter((tab) => normalWindowIds.has(tab.windowId))
      .every((tab) => tab.status !== "loading")
    if (Date.now() - startedAt >= 5000 && stableChecks >= 10 && tabsSettled) return true
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return false
}

function groupFingerprint(title: string, color: GroupColor, tabs: ArchiveTab[]): string {
  return JSON.stringify({
    title: title || "未命名标签组",
    color,
    urls: [...tabs].sort((left, right) => left.index - right.index).map((tab) => tab.url),
  })
}

async function findLinkedGroup(
  command: ArchiveCommand,
  sessionId: string,
): Promise<chrome.tabGroups.TabGroup | null> {
  const groups = await chrome.tabGroups.query({})
  const normalWindows = await getNormalWindowIds()
  const assignments = await getAssignments()
  const assigned = groups.filter((group) =>
    normalWindows.has(group.windowId) &&
    assignments[`${sessionId}:${group.id}`] === command.archiveId,
  )
  if (assigned.length === 1) return assigned[0]
  if (assigned.length > 1) throw new Error("找到多个关联标签组，已停止操作")

  const sourceSessionId = command.payload.browserSessionId
  const sourceGroupId = command.payload.nativeGroupId
  if (sourceSessionId === sessionId && typeof sourceGroupId === "number") {
    const sourceGroup = groups.find((group) =>
      normalWindows.has(group.windowId) && group.id === sourceGroupId,
    )
    if (!sourceGroup) return null
    const linkedArchiveId = assignments[`${sessionId}:${sourceGroup.id}`]
    return linkedArchiveId && linkedArchiveId !== command.archiveId ? null : sourceGroup
  }
  if (command.kind !== "delete" || sourceSessionId === sessionId) return null

  const expectedFingerprint = groupFingerprint(
    command.payload.title,
    command.payload.color,
    command.payload.tabs,
  )
  const candidates: chrome.tabGroups.TabGroup[] = []
  for (const group of groups) {
    if (!normalWindows.has(group.windowId)) continue
    const assignedArchiveId = assignments[`${sessionId}:${group.id}`]
    if (assignedArchiveId && assignedArchiveId !== command.archiveId) continue
    if (await groupSignature(group.id) === expectedFingerprint) candidates.push(group)
  }
  if (candidates.length === 1) return candidates[0]
  return null
}

async function normalTargetWindow(): Promise<{
  window: chrome.windows.Window
  blankTabId?: number
}> {
  try {
    const focused = await chrome.windows.getLastFocused({ windowTypes: ["normal"] })
    if (typeof focused.id === "number" && !focused.incognito) return { window: focused }
  } catch {
    // 没有普通浏览器窗口时会在下面创建一个。
  }
  const created = await chrome.windows.create({ url: "about:blank", focused: true, type: "normal" })
  return { window: created, blankTabId: created.tabs?.[0]?.id }
}

async function reusableUngroupedTabs(windowId: number, excludedTabIds: Set<number>): Promise<Map<string, chrome.tabs.Tab[]>> {
  const tabs = (await chrome.tabs.query({ windowId })).map(originalTab)
  const candidates = tabs
    .filter((tab) =>
      tab.windowId === windowId && !tab.incognito && !tab.pendingUrl && !checking.has(tab.id!) &&
      tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE &&
      !tab.pinned &&
      (typeof tab.id !== "number" || !excludedTabIds.has(tab.id)),
    )
    .sort((left, right) => left.index - right.index)
  const byUrl = new Map<string, chrome.tabs.Tab[]>()
  for (const tab of candidates) {
    const url = tab.pendingUrl || tab.url
    if (!isRestorableUrl(url) || typeof tab.id !== "number") continue
    const matches = byUrl.get(url) ?? []
    matches.push(tab)
    byUrl.set(url, matches)
  }
  return byUrl
}

async function restoreGroup(command: ArchiveCommand, sessionId: string): Promise<void> {
  const payload = command.payload
  await checkArchivePages(payload.tabs, payload.title)
  const progressEntries = await getRestoreProgress()
  const previous = progressEntries[command.id]
  if (Object.prototype.hasOwnProperty.call(progressEntries, command.id)) {
    if (!validProgress(previous) || previous.archiveId !== command.archiveId ||
      previous.target !== (command.target ?? "current") || previous.payload.tabs.length !== payload.tabs.length ||
      previous.payload.tabs.some((tab, i) => tab.index !== payload.tabs[i].index || tab.url !== payload.tabs[i].url))
      throw new Error("原恢复进度异常，已保留归档和当前页面。请检查后重新发起恢复。")
  }
  const progress = previous ?? {
    archiveId: command.archiveId,
    browserSessionId: sessionId,
    target: command.target ?? "current",
    payload,
    createdTabs: [],
  }
  const recoveredAcrossSession = progress.browserSessionId !== sessionId
  if (recoveredAcrossSession) {
    progress.browserSessionId = sessionId
    progress.targetWindowId = undefined
    progress.blankTabId = undefined
    progress.existingGroupId = undefined
    progress.grouping = undefined
    progress.reopened = undefined
    progress.createdTabs = []
  }
  await saveRestoreProgress(command.id, progress)
  let existing = await findLinkedGroup(command, sessionId)
  if (progress.createdTabs.length > 0) {
    existing = await findProgressGroup(command.id, progress, true, existing?.id)
  }
  let targetWindow: chrome.windows.Window
  if (existing && progress.target === "new" && progress.targetWindowId === undefined) {
    throw new Error("这个标签组已在其他窗口打开，请先收纳原组再恢复到新窗口。")
  }

  if (progress.targetWindowId !== undefined) {
    try {
      targetWindow = await chrome.windows.get(progress.targetWindowId)
    } catch {
      progress.targetWindowId = undefined
      progress.blankTabId = undefined
      targetWindow = await createRestoreWindow(command.id, progress)
    }
  } else if (progress.target === "new") {
    targetWindow = await createRestoreWindow(command.id, progress)
  } else {
    const target = await normalTargetWindow()
    targetWindow = target.window
    progress.targetWindowId = targetWindow.id
    progress.blankTabId = target.blankTabId
    await saveRestoreProgress(command.id, progress)
  }
  if (typeof targetWindow.id !== "number") throw new Error("无法创建目标浏览器窗口")

  if (existing) {
    await finishRestore(command.id, progress, existing, recoveredAcrossSession)
    scheduleSnapshot()
    return
  }

  const options = await restoreOptions()
  const resolve = restorePlan(options)
  const reusableTabs = options.reuse && progress.target === "current"
    ? await reusableUngroupedTabs(targetWindow.id, new Set(progress.createdTabs.map((tab) => tab.id)))
    : new Map<string, chrome.tabs.Tab[]>()

  const ordered = [...payload.tabs].sort((left, right) => left.index - right.index)
  const primary = ordered.find(t => t.active) || (!payload.collapsed && progress.blankTabId !== undefined ? ordered[0] : undefined)
  const restored = new Set(progress.createdTabs.map(tab => tab.index))
  for (const tab of ordered) {
    if (restored.has(tab.index)) continue
    try {
      const reusable = reusableTabs.get(tab.url)?.shift()
      if (reusable?.id !== undefined) {
        const live = await chrome.tabs.get(reusable.id)
        if (live.pendingUrl || live.groupId >= 0 || !matchesRestoreTab(live, targetWindow.id, tab.url))
          throw new Error("待复用网页已变化，请重试")
        progress.createdTabs.push({ index: tab.index, id: reusable.id, active: tab.active })
        await saveRestoreProgress(command.id, progress)
        continue
      }
      const created = await chrome.tabs.create({
        url: resolve(tab, tab === primary),
        windowId: targetWindow.id,
        active: false,
      })
      if (typeof created.id === "number") {
        progress.createdTabs.push({ index: tab.index, id: created.id, active: tab.active })
        await saveRestoreProgress(command.id, progress)
      }
    } catch {
      if (tab.url.startsWith("file:")) throw new Error("无法恢复本地文件，请检查文件路径和扩展的文件访问权限。")
      console.warn("[TabKeep] 页面恢复失败", { created: progress.createdTabs.length, total: ordered.length })
      if (!/^https?:\/\//i.test(tab.url)) {
        throw new Error(`浏览器拒绝重新打开设置页（${tab.url}）；该页面未能完整恢复。请确认浏览器支持此设置地址后重试。`)
      }
    }
  }
  if (progress.createdTabs.length === 0) throw new Error("没有可恢复的页面")
  if (progress.createdTabs.length !== payload.tabs.length) throw new Error(`“${payload.title}”中有网页未能打开，请重试。`)

  const group = await findProgressGroup(command.id, progress)
  if (!group) throw new Error("恢复中的网页已变化，已保留原归档和当前页面。")
  await finishRestore(command.id, progress, group)
  scheduleSnapshot()
}

async function createRestoreWindow(
  commandId: string,
  progress: RestoreProgress,
): Promise<chrome.windows.Window> {
  const created = await chrome.windows.create({ url: "about:blank", focused: true, type: "normal" })
  progress.targetWindowId = created.id
  progress.blankTabId = created.tabs?.[0]?.id
  await saveRestoreProgress(commandId, progress)
  return created
}

function validateMembers(tabs: chrome.tabs.Tab[], command: ArchiveCommand) {
  const expected = command.payload.tabs.slice().sort((a, b) => a.index - b.index)
  if (tabs.length !== expected.length || tabs.sort((a, b) => a.index - b.index).some((tab, i) =>
    tab.incognito || tab.id == null || tab.url !== expected[i].url || tab.pendingUrl && tab.pendingUrl !== tab.url
  )) throw new Error("组内页面已变化，已停止关闭，请刷新后重试。")
}

async function deleteGroup(command: ArchiveCommand, sessionId: string): Promise<void> {
  const group = await findLinkedGroup(command, sessionId)
  if (!group) return
  const before = await chrome.tabs.query({ groupId: group.id, windowId: group.windowId })
  await requireSafeClose(before)
  const tabs = (await chrome.tabs.query({ groupId: group.id, windowId: group.windowId })).map(originalTab)
  validateMembers(tabs, command)
  if (tabs.some((tab, i) => tab.id !== before[i]?.id || tab.audible)) throw new Error("网页状态已变化，已停止关闭。")
  const ids = tabs.map((tab) => tab.id).filter((id): id is number => typeof id === "number")
  if (ids.length > 0) await chrome.tabs.remove(ids)
  await clearAssignment(sessionId, group.id)
  scheduleSnapshot()
}

async function stashGroup(command: ArchiveCommand, sessionId: string): Promise<void> {
  const group = await findLinkedGroup(command, sessionId)
  if (!group) {
    scheduleSnapshot()
    return
  }
  const before = await chrome.tabs.query({ groupId: group.id, windowId: group.windowId })
  const tabs = before.map(originalTab)
  await checkArchivePages(tabs, group.title || "未命名标签组")
  await requireSafeClose(before)
  const current = (await chrome.tabs.query({ groupId: group.id, windowId: group.windowId })).map(originalTab)
  validateMembers(current, command)
  validateMembers(tabs, command)
  if (current.some((tab, i) => tab.id !== tabs[i].id || tab.audible)) throw new Error("标签页已移动，请刷新后重试。")
  const tabIds = tabs.map((tab) => tab.id).filter((id): id is number => typeof id === "number")
  if (tabIds.length === 0) throw new Error("标签组中没有可收纳的网页")
  await chrome.tabs.remove(tabIds)
  await clearAssignment(sessionId, group.id)
  scheduleSnapshot()
}

async function executeCommand(command: ArchiveCommand, sessionId: string): Promise<void> {
  if (batchBusy) throw new Error("正在保存分组，请稍后重试。")
  if (command.kind === "restore") {
    await restoreGroup(command, sessionId)
  } else if (command.kind === "stash") {
    await stashGroup(command, sessionId)
  } else if (command.kind === "delete") {
    await deleteGroup(command, sessionId)
  } else {
    throw new Error("未知的标签归档命令")
  }
}

async function executeCommandOnce(command: ArchiveCommand, sessionId: string): Promise<void> {
  const running = runningCommands.get(command.id)
  if (running) return running
  if (await hasCompletedCommand(command.id)) return
  const previousArchiveCommand = runningArchives.get(command.archiveId)
  const task = (async () => {
    if (previousArchiveCommand) await previousArchiveCommand.catch(() => undefined)
    if (await hasCompletedCommand(command.id)) return
    await executeCommand(command, sessionId)
    await rememberCompletedCommand(command.id)
    await removeRestoreProgress(command.id)
  })()
  runningCommands.set(command.id, task)
  runningArchives.set(command.archiveId, task)
  try {
    await task
  } finally {
    runningCommands.delete(command.id)
    if (runningArchives.get(command.archiveId) === task) {
      runningArchives.delete(command.archiveId)
    }
  }
}

function closeBridge(): void {
  socket?.close()
  socket = null
  if (heartbeatTimer) clearInterval(heartbeatTimer)
  heartbeatTimer = undefined
  if (reconnectTimer) clearTimeout(reconnectTimer)
  reconnectTimer = undefined
}

function startHeartbeat(connection: WebSocket): void {
  if (heartbeatTimer) clearInterval(heartbeatTimer)
  heartbeatTimer = setInterval(() => {
    if (connection.readyState === WebSocket.OPEN) {
      connection.send(JSON.stringify({ type: "heartbeat" }))
    }
  }, HEARTBEAT_MS)
}

function scheduleInventoryCompletion(connection: WebSocket, sessionId: string): void {
  if (inventoryRetryConnections.has(connection)) return
  inventoryRetryConnections.add(connection)
  setTimeout(async () => {
    let retry = false
    try {
      if (socket !== connection || connection.readyState !== WebSocket.OPEN) return
      const complete = await waitForInitialBrowserInventory(connection)
      if (!complete) {
        retry = socket === connection && connection.readyState === WebSocket.OPEN
        return
      }
      if (!await synchronizeSnapshot(true)) {
        retry = true
        return
      }
      await chrome.storage.local.set({ [READY_SESSION_KEY]: sessionId })
      if (socket === connection && connection.readyState === WebSocket.OPEN) {
        connection.send(JSON.stringify({ type: "ready", complete: true }))
      }
    } catch (error) {
      console.warn("[TabKeep] 标签组完整快照重试失败:", error)
      retry = true
    } finally {
      inventoryRetryConnections.delete(connection)
      if (retry && socket === connection && connection.readyState === WebSocket.OPEN) {
        scheduleInventoryCompletion(connection, sessionId)
      }
    }
  }, 5000)
}

function scheduleReconnect(): void {
  if (reconnectTimer) return
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined
    void connectBridge()
  }, reconnectDelay)
  reconnectDelay = Math.min(reconnectDelay * 2, 30_000)
}

async function connectBridge(): Promise<void> {
  if (connecting || (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING))) return
  connecting = true
  try {
    const [{ instanceId, sessionId }, token] = await Promise.all([
      getBrowserIdentity(),
      ensureApiToken(),
    ])
    const url = new URL(FASTAPI_URL)
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
    url.pathname = "/tab-groups/bridge"
    url.search = new URLSearchParams({ browserInstanceId: instanceId }).toString()
    const connection = new WebSocket(url)
    socket = connection

    connection.onopen = () => {
      connection.send(JSON.stringify({
        type: "authenticate",
        extensionVersion: chrome.runtime.getManifest().version,
        token,
        browserInstanceId: instanceId,
        browser: browserName,
        browserSessionId: sessionId,
      }))
    }
    connection.onmessage = (event) => {
      void handleBridgeMessage(connection, event.data, sessionId)
    }
    connection.onerror = () => connection.close()
    connection.onclose = () => {
      if (verified === connection) verified = null
      if (socket === connection) socket = null
      if (heartbeatTimer) clearInterval(heartbeatTimer)
      heartbeatTimer = undefined
      scheduleReconnect()
    }
  } catch (error) {
    console.warn("[TabKeep] 标签归档连接失败", { errorName: error instanceof Error ? error.name : "unknown" })
    scheduleReconnect()
  } finally {
    connecting = false
  }
}

async function handleBridgeMessage(
  connection: WebSocket,
  data: unknown,
  sessionId: string,
): Promise<void> {
  let message: Record<string, unknown>
  try {
    message = JSON.parse(String(data)) as Record<string, unknown>
  } catch {
    return
  }
  if (message.type === "tab_tool") {
    const body = message.body as { action?: string; url?: string }
    const result = body?.action === "group-preview" || body?.action === "group-apply"
      ? await groupingTool(body as Parameters<typeof groupingTool>[0])
      : body?.action === "steam-forum"
      ? await steamForum(body.url)
      : body?.action === "topic"
      ? await topicTool(body as Parameters<typeof topicTool>[0])
      : await runTabTool(message.body as Parameters<typeof runTabTool>[0])
    if (connection.readyState === WebSocket.OPEN) connection.send(JSON.stringify({ type: "tab_tool_result", key: message.key, result }))
    return
  }
  if (message.type === "connected") {
    if (socket !== connection) return
    if (message.legacy === true && await upgradeLegacyToken(browserName).catch(() => false)) {
      connection.close()
      return
    }
    if (socket !== connection || connection.readyState !== WebSocket.OPEN) return
    acknowledgedGroups = undefined
    verified = connection
    reconnectDelay = 1000
    onVerified?.()
    startHeartbeat(connection)
    try {
      await recoverInterruptedRestores(sessionId)
      const ready = await chrome.storage.local.get(READY_SESSION_KEY)
      let complete = ready[READY_SESSION_KEY] === sessionId
      if (!complete) complete = await waitForInitialBrowserInventory(connection)
      const synchronized = await synchronizeSnapshot(complete)
      if (!synchronized) {
        connection.close()
        return
      }
      if (connection.readyState !== WebSocket.OPEN) return
      if (complete) await chrome.storage.local.set({ [READY_SESSION_KEY]: sessionId })
      connection.send(JSON.stringify({ type: "ready", complete }))
      if (!complete) scheduleInventoryCompletion(connection, sessionId)
    } catch (error) {
      console.warn("[TabKeep] 标签归档初始同步失败:", error)
      connection.close()
    }
    return
  }
  if (message.type === "command" && message.command && typeof message.command === "object") {
    const command = message.command as ArchiveCommand
    try {
      if (command.kind === "stash") {
        const synchronized = await synchronizeSnapshot(true)
        if (!synchronized) throw new Error("收纳前没能保存标签组的最新状态，请稍后重试。")
      }
      await executeCommandOnce(command, sessionId)
      if (connection.readyState === WebSocket.OPEN) {
        connection.send(JSON.stringify({ type: "command_result", commandId: command.id, ok: true }))
      }
    } catch (error) {
      if (connection.readyState === WebSocket.OPEN) {
        connection.send(JSON.stringify({
          type: "command_result",
          commandId: command.id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }))
      }
    }
  }
}

export function registerTabGroupArchiveBridge(): void {
  if (bridgeListenersRegistered) return
  bridgeListenersRegistered = true
  const requestSnapshot = () => {
    if (bridgeActive) scheduleSnapshot()
  }
  chrome.tabs.onCreated.addListener(requestSnapshot)
  chrome.tabs.onRemoved.addListener(requestSnapshot)
  chrome.tabs.onUpdated.addListener((_, change) => {
    if (affectsSnapshot(change, true)) requestSnapshot()
  })
  chrome.tabs.onActivated.addListener(requestSnapshot)
  chrome.tabs.onMoved.addListener(requestSnapshot)
  chrome.tabs.onAttached.addListener(requestSnapshot)
  chrome.tabs.onDetached.addListener(requestSnapshot)
  chrome.tabGroups.onCreated.addListener(requestSnapshot)
  chrome.tabGroups.onUpdated.addListener(requestSnapshot)
  chrome.tabGroups.onMoved.addListener(requestSnapshot)
  chrome.tabGroups.onRemoved.addListener(requestSnapshot)
  chrome.tabGroups.onRemoved.addListener((group) => {
    void forgetTabKeepManagedGroup(group.id)
  })
  chrome.runtime.onStartup.addListener(() => {
    if (!bridgeActive) return
    void connectBridge()
    scheduleSnapshot()
  })
  chrome.runtime.onInstalled.addListener(() => {
    if (bridgeActive) void connectBridge()
  })
  chrome.alarms.create("tabGroupArchiveReconnect", { periodInMinutes: 0.5 })
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (bridgeActive && alarm.name === "tabGroupArchiveReconnect") void connectBridge()
  })
}

export function activateTabGroupArchiveBridge(callback?: () => void): void {
  if (callback) onVerified = callback
  bridgeActive = true
  void connectBridge()
}
