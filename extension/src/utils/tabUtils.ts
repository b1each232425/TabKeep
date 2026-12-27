// 标签页按域名分组的工具。
//
// 按职能:
//   1. parseWebTabUrl / extractBaseDomain:只处理有效网页，域名规则与桌面概览一致
//   2. groupTabsByDomain(tabs):把 tab 列表按 base 域分组,只保留 ≥2 个 tab 的组,其他归"其他"

import type { TabData, GroupedTab } from "../types"

export type { TabData, GroupedTab }


// ─────────────────────────────────────────────────────────────
// 1. 域提取
// ─────────────────────────────────────────────────────────────
export function parseWebTabUrl(value: string): URL | undefined {
  // URL 构造器会自动补全 https:host 等残缺地址，不将它们作为已访问的网址。
  if (!/^https?:\/\/[^/\\?#\s]/i.test(value)) return
  try {
    const url = new URL(value)
    if (!url.hostname || url.hostname.startsWith(".") || url.hostname.includes("..")) return
    return url
  } catch {
    return
  }
}

function extractBaseDomain(hostname: string): string {
  // /tabs/summary 返回的 IPv6 主机名不含方括号，域名已去掉末尾的点。
  if (hostname.startsWith("[")) return hostname.slice(1, -1)
  const host = hostname.replace(/\.$/, "")
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return host
  const parts = host.split(".")
  if (parts.length < 3) return host
  const suffix = parts[parts.length - 1]
  const second = parts[parts.length - 2]
  const compound = suffix.length === 2 && ["co", "com", "org", "net", "gov", "edu", "ac"].includes(second)
  return parts.slice(compound || suffix === "io" || suffix === "gov" ? -3 : -2).join(".")
}


// ─────────────────────────────────────────────────────────────
// 2. 分组
// ─────────────────────────────────────────────────────────────
/**
 * 把 tabs 按 base 域分组。
 * - 只返回 ≥2 个 tab 的组(单个的塞进"其他"组)
 * - 每组附带一个 favIconUrl(取该组里第一个有 favicon 的)
 * - "其他"组 isOther = true
 * - 结果按域名字典序排序
 */
export function groupTabsByDomain(tabs: TabData[]): GroupedTab[] {
  const grouped = new Map<string, TabData[]>()
  const singleTabs: TabData[] = []

  for (const tab of tabs) {
    const url = parseWebTabUrl(tab.url)
    if (!url) continue
    const domain = extractBaseDomain(url.hostname)
    const existing = grouped.get(domain)
    if (existing) {
      existing.push(tab)
    } else {
      grouped.set(domain, [tab])
    }
  }

  const result: GroupedTab[] = []

  for (const [domain, domainTabs] of grouped) {
    if (domainTabs.length === 1) {
      // 单独的 tab 不进自己的组,统一塞 singleTabs
      singleTabs.push(...domainTabs)
    } else {
      const favIcon = domainTabs.find(t => t.favIconUrl)?.favIconUrl
      result.push({
        domain,
        count: domainTabs.length,
        tabs: domainTabs,
        favIconUrl: favIcon
      })
    }
  }

  // 单独的归入"其他"组
  if (singleTabs.length > 0) {
    result.push({
      domain: "其他",
      count: singleTabs.length,
      tabs: singleTabs,
      favIconUrl: undefined,
      isOther: true
    })
  }

  result.sort((a, b) => a.domain.localeCompare(b.domain))
  return result
}
