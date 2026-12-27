import { backendRequest } from "../api/client"
import type { WorkspaceVersion } from "./Workspaces"
import type { LaterPage } from "./TabManagement"

export const scopes = ["全部", "标签", "历史", "笔记", "稍后再看", "资讯", "工作空间"] as const
export type Scope = typeof scopes[number]
type Source = Exclude<Scope, "全部">
type Page = { title: string; url: string; visits?: number; at?: string }
type Tab = Page & { client: string; browser: string; id: number }
type Note = { id: string; title: string; hash: string; url: string; kind: string }
export type Result = { label: string; detail: string; address?: string; visits?: number; at?: string;
  saved?: boolean; children?: Result[]; badges?: string; chapter?: string } & (
  | { source: "标签"; tab: Tab }
  | { source: "笔记" | "工作空间"; id: string }
  | { source: "资讯" | "历史" | "稍后再看"; url: string }
)

export function parseSearch(input: string): { scope: Scope; q: string } {
  const match = input.trim().match(/^[@＠](\S+)(?:\s+|$)/)
  const scope = scopes.find(s => s === match?.[1])
  return scope && match ? { scope, q: input.trim().slice(match[0].length) } : { scope: "全部", q: input.trim() }
}

function host(url: string) {
  try {
    const u = new URL(url)
    if (/^https?:$/.test(u.protocol) && !u.username && !u.password) return u.host
  } catch { /* Skip invalid links. */ }
  return ""
}

function article(url: string) {
  const u = new URL(url)
  // Keep hash-based application routes distinct from article anchors.
  if (!/^#(!|\/)/.test(u.hash)) u.hash = ""
  return u.href
}

function rank(rows: Result[], q: string) {
  const groups = new Map<string, Result[]>()
  for (const row of rows) {
    const key = row.address ? article(row.address) : row.source + ":" + ("id" in row ? row.id : row.label)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(row)
  }
  const term = q.toLowerCase()
  const now = Date.now()
  function titleScore(r: Result) {
    const title = r.label.toLowerCase()
    return title.includes(term) ? 60 : term.split(/\s+/).every(t => title.includes(t)) ? 45 : 0
  }
  return [...groups.values()].map(group => {
    const primary = group[0]
    const visits = group.reduce((n, r) => n + (r.visits || 0), 0)
    const last = Math.max(...group.map(r => Date.parse(r.at || "") || 0))
    const saved = group.some(r => r.saved)
    const sources = new Set(group.map(r => r.source))
    const badges = [sources.has("标签") && "已打开", saved ? "已收藏" : sources.has("笔记") && "笔记",
      sources.has("稍后再看") && "稍后再看", visits && "访问 " + visits + " 次", sources.has("资讯") && "资讯",
      sources.has("工作空间") && "工作空间"].filter(Boolean).join(" · ")
    const score = Math.max(...group.map(titleScore)) + (saved ? 20 : 0) + (sources.has("标签") ? 12 : 0)
      + Math.min(18, Math.log2(1 + visits) * 4) + 12 / (1 + Math.max(0, now - last) / 604800000)
    const best = group.find(r => titleScore(r) > titleScore(primary)) || primary
    const children = group.length > 1 || primary.chapter ? group : []
    return { ...primary, label: best.label, badges, children, score }
  }).sort((a, b) => b.score - a.score)
}

// 同一个弹窗内合并并发请求、复用成功的列表。失败后允许下次输入重新获取。
function cachedList<T>(path: string) {
  let pending: Promise<T[]> | undefined
  return () => pending ??= backendRequest<T[]>("GET", path).then(rows => {
    if (!Array.isArray(rows)) throw new Error("未能读取列表")
    return rows
  }).catch(error => {
    pending = undefined
    throw error
  })
}

export function createSearch() {
  const tabs = cachedList<Tab>("/tab-groups/open-tabs")
  const later = cachedList<LaterPage>("/read-later")
  const spaces = cachedList<WorkspaceVersion>("/workspaces")
  return async (scope: Scope, q: string) => {
    const terms = q.toLowerCase().split(/\s+/)
    const matches = (value: string) => {
      const text = value.toLowerCase()
      return terms.every(t => text.includes(t))
    }
    const sources: Source[] = scope !== "全部" ? [scope] : q
      ? ["标签", "工作空间", "笔记", "稍后再看", "历史", "资讯"]
      : ["工作空间", "历史", "稍后再看"]
    async function load(source: Source): Promise<Result[]> {
      if (source === "工作空间") {
        const versions = await spaces()
        const seen = new Set<string>()
        return versions.flatMap(v => {
          if (seen.has(v.id)) return []
          seen.add(v.id)
          return matches(v.name) ? [{ source, id: v.id, label: v.name, detail: v.browser + " · " + v.tabs + " 页" }] : []
        })
      }
      if (source === "标签") {
        const list = await tabs()
        return list.filter(t => host(t.url) && matches(t.title + " " + t.url))
          .map(tab => ({ source, tab, address: tab.url, label: tab.title || tab.url, detail: tab.browser + " · " + host(tab.url) }))
      }
      if (source === "笔记") {
        if (!q) return []
        const notes = await backendRequest<Note[]>("POST", "/knowledge/local-search", { q })
        const linked = new Map(notes.filter(n => n.hash && host(n.url)).map(n => [n.hash, n]))
        const seen = new Set<string>()
        return notes.flatMap(note => {
          const n = !host(note.url) && linked.get(note.hash) || note
          const key = (n.url || "") + (n.hash || n.id)
          if (seen.has(key)) return []
          seen.add(key)
          const address = host(n.url) ? n.url : undefined
          return [{ source, id: n.id, address, saved: n.kind === "tabkeep_note",
            label: n.title || "未命名笔记", detail: address ? host(address) : "本地笔记" }]
        })
      }
      const pages: Page[] = source === "历史" ? (await backendRequest<{ rows: Page[] }>("POST", "/history/query?grouped=true", { q })).rows
        : source === "稍后再看" ? (await later())
          .filter(p => matches(p.title + " " + p.url))
        : q ? await backendRequest<Page[]>("POST", "/news/local-search", { q }) : []
      const seen = new Set<string>()
      return pages.flatMap(p => {
        const detail = host(p.url)
        if (!detail || seen.has(p.url)) return []
        seen.add(p.url)
        let chapter = ""
        if (source === "历史" && article(p.url) !== new URL(p.url).href) {
          const hash = new URL(p.url).hash.slice(1)
          try { chapter = decodeURIComponent(hash) } catch { chapter = hash }
        }
        return [{ source, url: p.url, address: p.url, label: p.title || p.url, detail, chapter,
          visits: source === "历史" ? p.visits ?? 1 : undefined, at: p.at }]
      })
    }
    const groups = await Promise.allSettled(sources.map(load))
    const errors: Source[] = []
    const items = groups.flatMap((group, i) => {
      if (group.status === "fulfilled") return group.value
      errors.push(sources[i])
      return []
    })
    if (q) return { items: rank(items, q).slice(0, 100), errors }
    return { items: sources.flatMap(source => {
      const seen = new Set<string>()
      return items.filter(r => {
        if (r.source !== source) return false
        if (!r.address) return true
        const key = article(r.address)
        if (seen.has(key)) return false
        seen.add(key)
        return true
      }).slice(0, scope === "全部" ? 3 : 50)
    }), errors }
  }
}
