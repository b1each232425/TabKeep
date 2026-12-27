import { planBookmarks, type BookmarkPlan } from "./bookmarkPlan"

type Bookmark = chrome.bookmarks.BookmarkTreeNode
type Move = { id: string; index: number; to: string; signature?: string }
type CreatedFolder = { id: string; title: string }
type Undo = {
  token: string
  sourceId: string
  source?: Pick<Bookmark, "parentId" | "title">
  moves: Move[]
  created: CreatedFolder[]
  pending?: boolean
}
type Progress = { token: string; attempted: number; skipped: Array<[number, number]> }

const UNDO = "tk.bookmarks.undo"
const PROGRESS = "tk.bookmarks.progress"
const STALE = "收藏夹已变化，请核对更新后的预览。"
const BUSY = "另一个页面正在整理收藏夹，请稍后刷新。"

export class BookmarkError extends Error {}

export async function lastBookmarkUndo(): Promise<Undo | undefined> {
  const undo: Undo | undefined = (await chrome.storage.session.get(UNDO))[UNDO]
  if (!undo?.pending) return undo
  // 页面在移动途中关闭时，不能把后续用户手动放入同一目录的书签也撤回来。
  const progress: Progress | undefined = (await chrome.storage.session.get(PROGRESS))[PROGRESS]
  const attempted = progress?.token === undo.token ? progress.attempted : 0
  const skipped = progress?.skipped ?? []
  let range = 0
  const moves = undo.moves.slice(0, attempted).filter((_, i) => {
    while (range < skipped.length && skipped[range][1] < i) range++
    return range === skipped.length || i < skipped[range][0]
  })
  return { ...undo, pending: false, moves }
}

// 只在本次会话内保留摘要，撤销前核对书签和分类名，不额外保存网址和标题。
async function signature(item: Pick<Bookmark, "title" | "url">, folder: string): Promise<string> {
  const data = new TextEncoder().encode(JSON.stringify([item.title, item.url, folder]))
  const hash = await crypto.subtle.digest("SHA-256", data)
  return btoa(String.fromCharCode(...new Uint8Array(hash)))
}

function sameSource(node: Bookmark, before?: Pick<Bookmark, "parentId" | "title">): boolean {
  return !!node?.parentId && !node.unmodifiable && node.url === undefined &&
    (!before || (node.title === before.title && node.parentId === before.parentId))
}

// 分类只参考下一层的链接。撤销时进一步限定为本次涉及的目录，避免递归加载无关收藏。
async function readScope(id: string, only?: Set<string>) {
  const [source] = await chrome.bookmarks.get(id)
  if (!sameSource(source)) throw new BookmarkError(STALE)
  const children = await chrome.bookmarks.getChildren(id)
  const folders = children.filter(node => node.url === undefined && !node.unmodifiable && (!only || only.has(node.id)))
  for (let i = 0; i < folders.length; i += 12) {
    await Promise.all(folders.slice(i, i + 12).map(async node => {
      node.children = await chrome.bookmarks.getChildren(node.id)
    }))
  }
  return { ...source, children }
}

// 仅清理本次创建、仍在原处且为空的目录。浏览器也会拒绝删除非空目录。
async function cleanFolders(sourceId: string, created: CreatedFolder[]) {
  for (const folder of created) {
    try {
      if ((await chrome.bookmarks.getChildren(folder.id)).length) continue
      const [current] = await chrome.bookmarks.get(folder.id)
      if (current?.parentId === sourceId && current.title === folder.title &&
          !current.unmodifiable && current.url === undefined) {
        await chrome.bookmarks.remove(folder.id)
      }
    } catch {
      // 已被移动、删除或加入新书签时保留用户的改动。
    }
  }
}

function selection(plan: BookmarkPlan, selected: ReadonlySet<string>) {
  return plan.groups.map(group => ({
    ...group,
    items: group.items.filter(item => selected.has(item.id))
  })).filter(group => group.items.length)
}

export async function organizeBookmarks(plan: BookmarkPlan, selected: ReadonlySet<string>) {
  return navigator.locks.request(UNDO, { ifAvailable: true }, async lock => {
    if (!lock) throw new BookmarkError(BUSY)
    const { source } = plan
    const current = await readScope(source.id)
    const groups = selection(plan, selected)
    if (!groups.length || !sameSource(current, source) ||
        JSON.stringify(groups) !== JSON.stringify(selection(planBookmarks(current), selected))) {
      throw new BookmarkError(STALE)
    }

    const previous = await lastBookmarkUndo()
    const undo: Undo = {
      token: crypto.randomUUID(), sourceId: source.id, source: { parentId: source.parentId, title: source.title },
      created: [], moves: []
    }
    const progress: Progress = { token: undo.token, attempted: 0, skipped: [] }
    try {
      for (const group of groups) {
        if (!group.folderId) {
          const { id, title } = await chrome.bookmarks.create({ parentId: source.id, title: group.name })
          undo.created.push({ id, title })
          group.folderId = id
        }
        const to = group.folderId
        for (let i = 0; i < group.items.length; i += 64) {
          const batch = group.items.slice(i, i + 64)
          undo.moves.push(...await Promise.all(batch.map(async item => ({
            id: item.id, index: item.index, to, signature: await signature(item, group.name)
          }))))
        }
      }
      await chrome.storage.session.set({ [UNDO]: { ...undo, pending: true }, [PROGRESS]: progress })
    } catch {
      await cleanFolders(source.id, undo.created)
      throw new BookmarkError("无法建立分类或保存撤销记录，未移动书签。请检查权限后重试。")
    }

    const moved = new Set<string>()
    for (const { items, folderId, name } of groups) {
      if (!folderId) continue
      for (const item of items) {
        const position = progress.attempted++
        try {
          // 只更新进度，不重写整个撤销清单。写入后再核对，避免覆盖期间的手动操作。
          await chrome.storage.session.set({ [PROGRESS]: progress })
          const [link, folder, parent] = await chrome.bookmarks.get([item.id, folderId, source.id])
          if (link?.parentId !== source.id || link.unmodifiable || link.title !== item.title ||
              link.url !== item.url || folder?.parentId !== source.id ||
              folder.title !== name || folder.unmodifiable || folder.url !== undefined || !sameSource(parent, source)) continue
          await chrome.bookmarks.move(item.id, { parentId: folderId })
          moved.add(item.id)
        } catch {
          // 单条失败不覆盖其他成功移动的撤销记录。
        } finally {
          if (!moved.has(item.id)) {
            // 整个目录失效时只记录一个连续区间，避免逐次重写越来越长的失败列表。
            const last = progress.skipped.at(-1)
            if (last && last[1] === position - 1) last[1] = position
            else progress.skipped.push([position, position])
          }
        }
      }
    }

    const skipped = undo.moves.length - moved.size
    if (skipped) {
      undo.moves = undo.moves.filter(move => moved.has(move.id))
      await cleanFolders(source.id, undo.created)
    }
    if (moved.size || previous) await chrome.storage.session.set({ [UNDO]: moved.size ? undo : previous })
    else await chrome.storage.session.remove(UNDO)
    await chrome.storage.session.remove(PROGRESS)
    return { moved: moved.size, skipped }
  })
}

export async function undoBookmarks(token: string) {
  return navigator.locks.request(UNDO, { ifAvailable: true }, async lock => {
    if (!lock) throw new BookmarkError(BUSY)
    const undo = await lastBookmarkUndo()
    if (!undo || undo.token !== token) throw new BookmarkError("撤销记录已更新，请重新核对。")
    const { sourceId, created, moves } = undo
    const scope = await readScope(sourceId, new Set(moves.map(move => move.to)))
    if (!sameSource(scope, undo.source)) throw new BookmarkError(STALE)
    const original = scope.children
    const locations = new Map<string, Bookmark>()
    for (const node of original) {
      locations.set(node.id, node)
      for (const child of node.children ?? []) locations.set(child.id, child)
    }
    let removed = 0
    let moved = 0
    const failed: Move[] = []
    // 按原下标从小到大插回，恢复跨分类、夹有子目录和未勾选项的原始顺序。
    for (const move of moves.sort((a, b) => a.index - b.index)) {
      const before = locations.get(move.id)
      const destination = locations.get(move.to)
      if (before?.parentId === sourceId) continue
      // 手动移走或删除的书签不再占位。暂时失败的书签只在本轮让出位置。
      if (before?.parentId !== move.to || !destination ||
          (move.signature && move.signature !== await signature(before, destination.title))) {
        removed++
        continue
      }
      const retryIndex = move.index - removed
      const index = Math.min(retryIndex - failed.length, original.length + moved)
      try {
        const [link, folder, parent] = await chrome.bookmarks.get([move.id, move.to, sourceId])
        if (!sameSource(parent, undo.source)) throw new BookmarkError(STALE)
        if (!link?.url || link.unmodifiable || link.parentId !== move.to ||
            link.url !== before.url || link.title !== before.title || folder?.parentId !== sourceId ||
            folder.unmodifiable || folder.url !== undefined || folder.title !== destination.title) {
          removed++
          continue
        }
        await chrome.bookmarks.move(move.id, { parentId: sourceId, index })
        moved++
      } catch (error) {
        if (error instanceof BookmarkError) throw error
        failed.push({ ...move, index: retryIndex })
      }
    }
    await cleanFolders(sourceId, created)
    if (failed.length) {
      await chrome.storage.session.set({ [UNDO]: { ...undo, moves: failed, token: crypto.randomUUID() } })
    } else {
      await chrome.storage.session.remove(UNDO)
    }
    await chrome.storage.session.remove(PROGRESS)
    return { moved, skipped: moves.length - moved }
  })
}
