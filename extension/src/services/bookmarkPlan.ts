import { suggestBookmarkCategory } from "./bookmarkCategory"

type Bookmark = chrome.bookmarks.BookmarkTreeNode

export type BookmarkFolder = { node: Bookmark; path: string; count: number }
export type BookmarkItem = {
  id: string
  title: string
  url: string
  index: number
  host: string
  reason: string
}
export type BookmarkGroup = { name: string; folderId?: string; items: BookmarkItem[] }
export type BookmarkPlan = {
  source: Bookmark
  groups: BookmarkGroup[]
  kept: BookmarkItem[]
}

export function bookmarkFolders(roots: Bookmark[]): BookmarkFolder[] {
  const folders: BookmarkFolder[] = []
  function visit(node: Bookmark, parent: string) {
    if (node.url !== undefined || node.unmodifiable) return
    const path = parent + (node.title || "未命名文件夹")
    const children = node.children ?? []
    folders.push({ node, path, count: children.filter(child => child.url !== undefined).length })
    for (const child of children) visit(child, path + " / ")
  }
  // 浏览器根节点只包含固定目录，不能直接在根节点建文件夹。
  for (const root of roots) {
    for (const child of root.children ?? []) visit(child, "")
  }
  return folders
}

export function defaultBookmarkFolder(folders: BookmarkFolder[]) {
  const populated = folders.filter(folder => folder.count)
  return populated.find(folder => /^(资源收藏夹|资源|我的资源|资源收藏)$/.test(folder.node.title.trim()))
    ?? populated[0] ?? folders[0]
}

function site(url: string) {
  try {
    const parsed = new URL(url)
    if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) return ""
    return parsed.hostname.replace(/^www\./, "").replace(/\.$/, "")
  } catch {
    return ""
  }
}

const key = (name: string) => name.trim().toLowerCase()

// 同一网站或同名目录不唯一时，保留歧义，避免选中第一个同名文件夹。
function remember(map: Map<string, Bookmark | null>, value: string, folder: Bookmark) {
  if (value) map.set(value, !map.has(value) || map.get(value)?.id === folder.id ? folder : null)
}

export function planBookmarks(source: Bookmark): BookmarkPlan {
  const groups = new Map<string, BookmarkGroup>()
  const kept: BookmarkItem[] = []
  const children = source.children ?? []
  const byName = new Map<string, Bookmark | null>()
  const byHost = new Map<string, Bookmark | null>()
  const seen = new Set<string>()
  const repeated = new Set<string>()
  const rows: BookmarkItem[] = []
  const hostCounts = new Map<string, number>()

  children.forEach((child, index) => {
    if (child.url === undefined) {
      remember(byName, key(child.title), child)
      if (child.unmodifiable) return
      for (const link of child.children ?? []) {
        if (!link.url) continue
        repeated.add(link.url)
        if (!link.unmodifiable) remember(byHost, site(link.url), child)
      }
      return
    }
    const host = site(child.url)
    const row = { id: child.id, title: child.title, index, url: child.url, host, reason: "" }
    // 受管书签不移动，但仍需保护同网址的另一份收藏。
    if (seen.has(child.url)) repeated.add(child.url)
    seen.add(child.url)
    if (child.unmodifiable || !host) {
      kept.push({ ...row, reason: "不支持移动" })
      return
    }
    rows.push(row)
  })

  for (const { host, url } of rows) {
    if (!repeated.has(url)) hostCounts.set(host, (hostCounts.get(host) ?? 0) + 1)
  }
  for (const item of rows) {
    const { url, host, title } = item
    if (repeated.has(url)) {
      kept.push({ ...item, reason: "已有相同链接" })
      continue
    }
    const existing = byHost.get(host)
    const category = suggestBookmarkCategory(title, url)
    const name = existing?.title ?? category ?? ((hostCounts.get(host) ?? 0) >= 3 ? host : "")
    const target = existing ?? byName.get(key(name))
    if (existing === null || target === null || target?.unmodifiable ||
        (target && byName.get(key(target.title)) !== target)) {
      kept.push({ ...item, reason: "目标文件夹不明确" })
      continue
    }
    if (!key(name) || key(name) === key(source.title)) {
      kept.push({ ...item, reason: name ? "已在对应分类" : "暂无明确分类" })
      continue
    }
    const group: BookmarkGroup = groups.get(key(name)) ?? {
      name: target?.title ?? name, folderId: target?.id, items: []
    }
    item.reason = existing ? "同站书签已在此处" : category ? "按网站或标题" : "同一网站"
    group.items.push(item)
    groups.set(key(name), group)
  }
  return { source, groups: [...groups.values()], kept }
}
