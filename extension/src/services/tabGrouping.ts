import { apiFetch } from "../config/api"
import type { TabData, TabGroupColor, TabGroupStyleOptions } from "../types"
import { groupTabsByDomain } from "../utils/tabUtils"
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

function eligible(tab: chrome.tabs.Tab, windowId: number) {
  return tab.windowId === windowId && tab.id !== undefined &&
    !tab.incognito && !tab.pinned && !checking.has(tab.id)
}

async function classify(tabs: TabData[]): Promise<{ result?: Classification; error?: string }> {
  const response = await apiFetch("/classify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tabs })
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
  const tabs: TabData[] = snapshot
    .filter(tab => eligible(tab, windowId))
    .map(originalTab)
    .map(tab => ({
      id: tab.id!, title: tab.title ?? "", url: tab.url ?? "", favIconUrl: tab.favIconUrl,
      active: tab.active, pinned: tab.pinned
    }))
  if (!tabs.length) return { error: "当前窗口没有可整理的标签页" }

  return { windowId, tabs }
}

type PreviewRequest = { action: string; windowId?: number; tabs?: TabData[]; result?: Classification; style?: Partial<TabGroupStyleOptions> }

export async function groupingTool(request: PreviewRequest) {
  try {
    if (request.action === "group-preview") return await groupingSnapshot()
    const { windowId, tabs, result } = request
    if (request.action !== "group-apply" || typeof windowId !== "number" ||
        !Array.isArray(tabs) || !tabs.length || !result) return { error: "请重新预览分组" }
    const groups = new Map<string, TabData[]>()
    const ids = new Set<number>()
    for (const tab of tabs) {
      const name = result[tab.id]?.trim()
      if (!name || !Number.isInteger(tab.id) || ids.has(tab.id)) return { error: "请重新预览分组" }
      ids.add(tab.id)
      const members = groups.get(name) ?? []
      members.push(tab)
      groups.set(name, members)
    }
    return await applyGroups(groups, windowId, false, request.style ?? {})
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
  const byDomain = action === "CREATE_TAB_GROUPS"
  const groups = new Map<string, TabData[]>()
  let result: Classification = {}
  if (byDomain) {
    for (const group of groupTabsByDomain(tabs)) {
      if (!group.isOther) groups.set(group.domain, group.tabs)
    }
  } else {
    const response = await classify(tabs)
    if (action === "CLASSIFY_TABS" || response.error) return response
    if (!response.result) return { error: "没有收到分类结果" }
    // 只接受本次送去分类的标签，按原顺序建组。
    for (const tab of tabs) {
      const name = response.result[tab.id]?.trim()
      const title = !name || name === "未分类" ? "其他" : name
      result[tab.id] = title
      const members = groups.get(title) ?? []
      members.push(tab)
      groups.set(title, members)
    }
  }

  return { result, ...await applyGroups(groups, windowId, byDomain, style) }
}

async function applyGroups(groups: Map<string, TabData[]>, windowId: number, byDomain: boolean,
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
    // 建组前复核标签仍在原窗口且没有跳转。直接移入新组，不解散其他组。
    const members = await Promise.all(groups.get(title)!.map(async previous => {
      const tab = await chrome.tabs.get(previous.id).catch(() => undefined)
      return tab && eligible(tab, windowId) && (originalTab(tab).url ?? "") === previous.url
        ? previous.id : undefined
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
