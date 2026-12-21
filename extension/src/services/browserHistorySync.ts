import { apiFetch } from "../config/api"

const STATE_KEY = "tabkeepBrowserHistorySync"
const CLIENT_ID_KEY = "tabkeepBrowserHistoryClientId"
const ALARM_NAME = "syncBrowserHistory"
const BACKFILL_WINDOW_DAYS = 7
const QUERY_RESULT_LIMIT = 50_000
const VISIT_BATCH_SIZE = 100
const URL_CONCURRENCY = 6
const ALARM_PERIOD_MINUTES = 5

export interface BrowserHistorySyncState {
  enabled: boolean
  since: number
  syncing: boolean
  initialImportCompleted: boolean
  lastSyncedAt: string | null
  lastImportedCount: number
  progressVisits: number
  lastError: string | null
}

export interface BrowserHistorySyncStatus extends BrowserHistorySyncState {
  permissionGranted: boolean
}

interface BrowserHistoryVisitPayload {
  clientId: string
  browser: "edge" | "chrome"
  visitId: string
  url: string
  title: string
  visitedAt: string
  transition: string
}

const DEFAULT_STATE: BrowserHistorySyncState = {
  enabled: false,
  since: 0,
  syncing: false,
  initialImportCompleted: false,
  lastSyncedAt: null,
  lastImportedCount: 0,
  progressVisits: 0,
  lastError: null,
}

let syncRunning = false

async function readState(): Promise<BrowserHistorySyncState> {
  const stored = await chrome.storage.local.get(STATE_KEY)
  const value = stored[STATE_KEY]
  return value && typeof value === "object"
    ? { ...DEFAULT_STATE, ...(value as Partial<BrowserHistorySyncState>) }
    : { ...DEFAULT_STATE }
}

async function writeState(state: BrowserHistorySyncState): Promise<void> {
  await chrome.storage.local.set({ [STATE_KEY]: state })
}

export async function getClientId(): Promise<string> {
  const stored = await chrome.storage.local.get(CLIENT_ID_KEY)
  const existing = stored[CLIENT_ID_KEY]
  if (typeof existing === "string" && /^[a-f0-9]{32}$/.test(existing)) return existing
  const clientId = crypto.randomUUID().replaceAll("-", "").toLowerCase()
  await chrome.storage.local.set({ [CLIENT_ID_KEY]: clientId })
  return clientId
}

export async function getBrowserHistorySyncStatus(): Promise<BrowserHistorySyncStatus> {
  const [state, permissionGranted] = await Promise.all([
    readState(),
    chrome.permissions.contains({ permissions: ["history"] }),
  ])
  return { ...state, permissionGranted }
}

export type CollectionPolicy = {
  history: "off" | "now" | "90days"
  since: number
  options: { enabled: boolean; idle: number; media: boolean; merge: boolean }
  blocked: string[]
  barrier: number
}

export async function collectionPolicy(onOffline?: () => void): Promise<CollectionPolicy | undefined> {
  let res: Response
  try {
    res = await apiFetch("/history/collection", { signal: AbortSignal.timeout(4000) })
  } catch (error) {
    if (error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError")) onOffline?.()
    return
  }
  // Explicit rejection and invalid responses must never renew offline consent.
  if (res.ok) return res.json().catch(() => undefined)
}

export async function restoreBrowserHistorySyncAlarm(policy?: CollectionPolicy): Promise<void> {
  const rules = policy ?? await collectionPolicy()
  if (!rules) return
  if (rules.history === "off" || !rules.since ||
      !await chrome.permissions.contains({ permissions: ["history"] })) {
    await chrome.alarms.clear(ALARM_NAME)
    await writeState({ ...DEFAULT_STATE })
    return
  }
  if (!await chrome.alarms.get(ALARM_NAME)) {
    await chrome.alarms.create(ALARM_NAME, { delayInMinutes: 1, periodInMinutes: ALARM_PERIOD_MINUTES })
    void runBrowserHistorySync()
  }
}

async function postVisitBatch(visits: BrowserHistoryVisitPayload[]): Promise<number> {
  if (visits.length === 0) return 0
  const response = await apiFetch("/news/interests/history-visits", {
    method: "POST",
    body: JSON.stringify({ visits }),
  })
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error("TabKeep 本机服务拒绝了请求，请重新打开 TabKeep 后重试")
    }
    if (response.status >= 500) {
      throw new Error("TabKeep 本机服务暂时不可用，稍后会自动重试")
    }
    throw new Error(`浏览历史同步失败（HTTP ${response.status}）`)
  }
  const result = (await response.json()) as { accepted?: number }
  return typeof result.accepted === "number" ? result.accepted : 0
}

// 每次监控最多排除一条最接近的自动导航。跨批次仍在完整访问列表中匹配。
function monitorVisitIds(visits: chrome.history.VisitItem[], times: number[]) {
  const excluded = new Set<string>()
  for (const time of times) {
    let nearest: string | undefined
    let distance = 5000
    for (const visit of visits) {
      if (visit.visitTime == null || excluded.has(visit.visitId)) continue
      if (visit.transition !== "link" && visit.transition !== "auto_toplevel") continue
      const delta = Math.abs(time - visit.visitTime)
      if (delta < distance) {
        nearest = visit.visitId
        distance = delta
      }
    }
    if (nearest !== undefined) excluded.add(nearest)
  }
  return excluded
}

async function collectRange(
  rangeStart: number,
  rangeEnd: number,
  clientId: string,
  seenVisitIds: Set<string>,
  monitorTimes: Map<string, number[]>,
  enqueue: (visit: BrowserHistoryVisitPayload) => Promise<void>,
): Promise<void> {
  const pages = await chrome.history.search({
    text: "",
    startTime: rangeStart,
    endTime: rangeEnd,
    maxResults: QUERY_RESULT_LIMIT,
  })
  if (pages.length >= QUERY_RESULT_LIMIT) {
    const midpoint = Math.floor((rangeStart + rangeEnd) / 2)
    if (midpoint <= rangeStart || rangeEnd - rangeStart < 60_000) {
      throw new Error("浏览历史范围过大，当前时间段无法完整读取")
    }
    await collectRange(rangeStart, midpoint, clientId, seenVisitIds, monitorTimes, enqueue)
    await collectRange(midpoint, rangeEnd, clientId, seenVisitIds, monitorTimes, enqueue)
    return
  }

  let pageIndex = 0
  while (pageIndex < pages.length) {
    const batch = pages.slice(pageIndex, pageIndex + URL_CONCURRENCY)
    pageIndex += batch.length
    await Promise.all(batch.map(async (page) => {
      const url = page.url
      if (!url || url.length > 4096 || !/^https?:\/\//i.test(url)) return
      const visits = await chrome.history.getVisits({ url })
      const monitored = monitorVisitIds(visits, monitorTimes.get(url) ?? [])
      for (const visit of visits) {
        const visitedAt = visit.visitTime
        if (visitedAt === undefined || visitedAt < rangeStart || visitedAt > rangeEnd) continue
        if (monitored.has(visit.visitId)) continue
        if (visit.transition === "auto_subframe" || visit.transition === "manual_subframe") continue
        if (seenVisitIds.has(visit.visitId)) continue
        seenVisitIds.add(visit.visitId)
        await enqueue({
          clientId,
          browser: /Edg\//.test(navigator.userAgent) ? "edge" : "chrome",
          visitId: visit.visitId,
          url,
          title: (page.title ?? "").slice(0, 500),
          visitedAt: new Date(visitedAt).toISOString(),
          transition: visit.transition || "unknown",
        })
      }
    }))
  }
}

export async function runBrowserHistorySync(): Promise<void> {
  if (syncRunning) return
  syncRunning = true
  let state = { ...DEFAULT_STATE }
  try {
    const rules = await collectionPolicy()
    if (!rules) return
    if (rules.history === "off" || !rules.since ||
        !await chrome.permissions.contains({ permissions: ["history"] })) {
      await chrome.alarms.clear(ALARM_NAME)
      await writeState({ ...DEFAULT_STATE })
      return
    }
    state = await readState()
    if (state.since !== rules.since) state = { ...DEFAULT_STATE, since: rules.since }
    state.enabled = true
    const endTime = Date.now()
    const rangeStart = Math.max(rules.since, state.lastSyncedAt ? Date.parse(state.lastSyncedAt) - 60000 : 0)
    const clientId = await getClientId()
    const seenVisitIds = new Set<string>()
    const storedMonitorVisits = (await chrome.storage.local.get("watchVisits")).watchVisits as Record<string, number> | undefined
    const monitorTimes = new Map<string, number[]>()
    const cutoff = endTime - 90 * 24 * 60 * 60 * 1000
    for (const [key, time] of Object.entries(storedMonitorVisits ?? {})) {
      const separator = key.lastIndexOf("|")
      if (separator <= 0 || time < cutoff) continue
      const url = key.slice(0, separator)
      const times = monitorTimes.get(url) ?? []
      times.push(time)
      monitorTimes.set(url, times)
    }
    let queuedVisits = 0
    let acceptedVisits = 0
    let pending: BrowserHistoryVisitPayload[] = []
    let flushChain = Promise.resolve()

    const flush = () => {
      if (pending.length === 0) return flushChain
      const batch = pending
      pending = []
      flushChain = flushChain.then(async () => {
        const current = await collectionPolicy()
        if (!current || current.history === "off" || current.since !== rules.since ||
            !await chrome.permissions.contains({ permissions: ["history"] })) {
          throw new Error("浏览记录同步已暂停")
        }
        acceptedVisits += await postVisitBatch(batch)
      })
      return flushChain
    }

    const enqueue = async (visit: BrowserHistoryVisitPayload) => {
      const host = new URL(visit.url).hostname
      if (rules.blocked.some(d => host === d || host.endsWith("." + d))) return
      pending.push(visit)
      queuedVisits += 1
      if (pending.length >= VISIT_BATCH_SIZE) await flush()
    }

    state = { ...state, syncing: true, progressVisits: 0, lastError: null }
    await writeState(state)

    const backfillWindowMs = BACKFILL_WINDOW_DAYS * 24 * 60 * 60 * 1000
    for (let cursor = rangeStart; cursor < endTime; cursor += backfillWindowMs) {
      await collectRange(
        cursor,
        Math.min(cursor + backfillWindowMs, endTime),
        clientId,
        seenVisitIds,
        monitorTimes,
        enqueue,
      )
      await flush()
      state = { ...state, progressVisits: queuedVisits }
      await writeState(state)
    }
    await flushChain
    state = {
      ...state,
      syncing: false,
      initialImportCompleted: true,
      lastSyncedAt: new Date(endTime).toISOString(),
      lastImportedCount: acceptedVisits,
      progressVisits: queuedVisits,
      lastError: null,
    }
    await writeState(state)
  } catch (error) {
    state = {
      ...state,
      enabled: false,
      syncing: false,
      lastError: error instanceof Error ? error.message : "浏览历史同步失败，稍后会自动重试",
    }
    await writeState(state)
  } finally {
    syncRunning = false
  }
}
