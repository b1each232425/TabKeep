import { apiFetch } from "../config/api"
import type { TabData, TabGroupColor, TabGroupStyleOptions } from "../types"
import { groupTabsByDomain, parseWebTabUrl } from "../utils/tabUtils"
import { originalTab } from "./restore"
import { markTabKeepManagedGroup } from "./tabGroupArchive"
import { checking } from "./watchTabs"

const DEFAULT_STYLE: TabGroupStyleOptions = {
  colorMode: "random",
  uniformColor: "blue",
  useDomainAsTitle: true,
  collapsedByDefault: false
}
const COLOR_PALETTE: TabGroupColor[] = [
  "grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"
]

/**
 * 字符串 → 32 位 hash(FNV-1a)。stable,无依赖。
 * 给 group name 一个稳定数字 seed,驱动稳定的 Fisher-Yates 打乱。
 */
function fnv1aHash(str: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/**
 * 种子 PRNG(mulberry32)。给定同一 seed 产出同一序列。
 * 用于"按名字稳定随机"。
 */
function mulberry32(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6D2B79F5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * 构造一个长度为 n 的颜色序列,满足:
 *   - n ≤ 9:9 色全 unique 不重复
 *   - 9 < n ≤ 27:尽量保证每种颜色最多出现 3 次(超出 n 时保不齐有颜色出现 4 次,不严格)
 *   - n > 27:不再严格保 3,顺序循环填
 * 之后用 seed 对序列做 Fisher-Yates 打乱 → 同名(经排序后)在序列同一槽位,得到同色。
 */
function buildColorSequence(n: number, seed: number): TabGroupColor[] {
  if (n <= 0) return []
  const counts: Record<string, number> = {}
  for (const c of COLOR_PALETTE) counts[c] = 0
  const seq: TabGroupColor[] = []

  // 第 1 步:贪心填,直到填满 n
  let cursor = 0
  let safety = 0
  while (seq.length < n && safety < n * 4) {
    const c = COLOR_PALETTE[cursor % COLOR_PALETTE.length]
    const canAdd =
      counts[c] < 3 || // 严格 ≤ 3
      seq.length >= COLOR_PALETTE.length * 3 // 已超过 27,放弃约束继续填
    if (canAdd) {
      seq.push(c)
      counts[c]++
    }
    cursor++
    safety++
  }
  // 兜底:极少数情况下因 cursor 漏过所有 < 3 的槽(理论上不会),用循环填
  while (seq.length < n) {
    seq.push(COLOR_PALETTE[seq.length % COLOR_PALETTE.length])
  }

  // 第 2 步:稳定打乱 → 同名稳定同色
  const rand = mulberry32(seed)
  for (let i = seq.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[seq[i], seq[j]] = [seq[j], seq[i]]
  }
  return seq
}

type GroupingAction = "CREATE_TAB_GROUPS" | "CLASSIFY_TABS" | "CLASSIFY_AND_GROUP_TABS"
type Classification = Record<number, string>
type GroupingTab = TabData & { groupId?: number }

function groupingTab(tab: chrome.tabs.Tab, windowId: number): GroupingTab | undefined {
  const { id, groupId, active, pinned } = tab
  if (tab.windowId !== windowId || id === undefined || !Number.isInteger(id) || id < 0 ||
      tab.incognito || pinned || checking.has(id) || (tab.pendingUrl && tab.pendingUrl !== tab.url)) return
  // 只用已提交的真实网址分类，延迟加载页也要校验还原后的地址。
  const { url, title } = originalTab(tab)
  if (!url) return
  const page = parseWebTabUrl(url)
  if (!page || page.username || page.password) return
  return { id, groupId, active, pinned, title: title ?? "", url }
}

async function classify(tabs: TabData[], domainFallback: boolean): Promise<{
  result?: Classification; error?: string; mode?: "topic" | "domain"
}> {
  const response = await apiFetch("/classify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tabs, domainFallback })
  })
  if (response.status === 401 || response.status === 403) {
    throw new Error("请先连接 TabKeep 桌面端")
  }
  if (!response.ok) throw new Error("标签分类失败，请稍后重试")
  return response.json()
}

async function groupingSnapshot(senderWindowId?: number) {
  // 只在发起时确定窗口，等待分类期间切换焦点不会改变目标。
  const snapshot = await chrome.tabs.query(
    senderWindowId === undefined ? { currentWindow: true } : { windowId: senderWindowId }
  )
  const windowId = senderWindowId ?? snapshot[0]?.windowId
  if (windowId === undefined) return { error: "当前窗口没有标签页" }
  const tabs: GroupingTab[] = []
  for (const raw of snapshot) {
    const tab = groupingTab(raw, windowId)
    if (tab) tabs.push(tab)
  }
  if (!tabs.length) return { error: "当前窗口没有可整理的标签页" }

  return { windowId, tabs }
}

// 预览与悬浮球共用同一份分组规则。没有同站页面的标签保持原位。
function domainPlan(tabs: GroupingTab[]): Classification {
  const result: Classification = {}
  for (const group of groupTabsByDomain(tabs)) {
    if (group.isOther) continue
    for (const tab of group.tabs) result[tab.id] = group.domain
  }
  return result
}

type PreviewRequest = {
  action: string; windowId?: number; tabs?: GroupingTab[]; result?: Classification
  mode?: "topic" | "domain"; style?: Partial<TabGroupStyleOptions>
}

export async function groupingTool(request: PreviewRequest) {
  try {
    if (request.action === "group-preview") {
      const snapshot = await groupingSnapshot()
      return snapshot.tabs ? { ...snapshot, domainGroups: domainPlan(snapshot.tabs) } : snapshot
    }
    const { windowId, tabs, result } = request
    if (request.action !== "group-apply" || typeof windowId !== "number" ||
        !Array.isArray(tabs) || !tabs.length || !result) return { error: "请重新预览分组" }
    const groups = new Map<string, GroupingTab[]>()
    const ids = new Set<number>()
    for (const tab of tabs) {
      const name = result[tab.id]?.trim()
      if (!name || !Number.isInteger(tab.id) || ids.has(tab.id)) return { error: "请重新预览分组" }
      ids.add(tab.id)
      const members = groups.get(name) ?? []
      members.push(tab)
      groups.set(name, members)
    }
    return await applyGroups(groups, windowId, request.mode === "domain", request.style ?? {})
  } catch {
    return { error: "无法操作浏览器窗口，请重新预览" }
  }
}

export async function organizeTabs(
  action: GroupingAction,
  senderWindowId?: number,
  style: Partial<TabGroupStyleOptions> = {}
) {
  const snapshot = await groupingSnapshot(senderWindowId)
  if (!snapshot.tabs) return { error: snapshot.error }
  const { windowId, tabs } = snapshot
  const response = action === "CREATE_TAB_GROUPS" ? undefined
    : await classify(tabs, action === "CLASSIFY_AND_GROUP_TABS")
  if (response && (action === "CLASSIFY_TABS" || response.error)) return response
  const byDomain = action === "CREATE_TAB_GROUPS" || response?.mode === "domain"
  const plan = byDomain ? domainPlan(tabs) : response?.result
  if (!plan || (!byDomain && !tabs.some(tab => plan[tab.id]?.trim()))) {
    return { error: "没有收到分类结果，已保留现有分组" }
  }
  const groups = new Map<string, GroupingTab[]>()
  const result: Classification = {}
  // 只接受本次送去分类的标签，按原顺序建组。
  for (const tab of tabs) {
    const name = plan[tab.id]?.trim()
    if (byDomain && !name) continue
    const title = !name || name === "未分类" ? "其他" : name
    result[tab.id] = title
    const members = groups.get(title) ?? []
    members.push(tab)
    groups.set(title, members)
  }
  return { result, mode: byDomain ? "domain" : "topic", ...await applyGroups(groups, windowId, byDomain, style) }
}

async function applyGroups(groups: Map<string, GroupingTab[]>, windowId: number, byDomain: boolean,
                           style: Partial<TabGroupStyleOptions>) {
  let skipped = 0
  const options = { ...DEFAULT_STYLE, ...style }
  const names = [...groups.keys()].sort()
  const colors = options.colorMode === "random"
    ? buildColorSequence(names.length, fnv1aHash(names.join("|")))
    : null
  let createdGroups = 0
  let failedGroups = 0
  for (const [index, title] of names.entries()) {
    // 预览或分类期间发生的手动换组、解组也要保留。旧预览没有组号，只接受未分组的页面。
    const members = await Promise.all(groups.get(title)!.map(async previous => {
      const raw = await chrome.tabs.get(previous.id).catch(() => undefined)
      const live = raw && groupingTab(raw, windowId)
      return live && live.id === previous.id && live.url === previous.url &&
        (live.groupId ?? -1) === (previous.groupId ?? -1) ? previous.id : undefined
    }))
    const tabIds = members.filter((id): id is number => id !== undefined)
    skipped += members.length - tabIds.length
    if (tabIds.length < (byDomain ? 2 : 1)) continue

    try {
      const groupId = await chrome.tabs.group({ tabIds, createProperties: { windowId } })
      await chrome.tabGroups.update(groupId, {
        title, color: colors?.[index] ?? options.uniformColor, collapsed: options.collapsedByDefault
      })
      createdGroups++
      await markTabKeepManagedGroup(groupId).catch(() => {
        console.warn("[TabKeep] 标记自建标签组失败")
      })
    } catch {
      failedGroups++
    }
  }
  return { skipped, success: failedGroups === 0, createdGroups, failedGroups }
}
