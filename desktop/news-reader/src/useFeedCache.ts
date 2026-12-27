import { useLayoutEffect, useRef, useState } from "react"
import type { NewsItem, NewsItemListResponse, NewsReadingHistoryResponse } from "../../src/types"

const MAX_VIEWS = 8
const FRESH_MS = 60_000

type FeedResult = NewsItemListResponse | NewsReadingHistoryResponse
type FeedPage = {
  items: NewsItem[]
  total: number
  nextOffset: number
  snapshot: string | null
  recommendationState: NewsItemListResponse["recommendationState"]
  selectedId: string | null
  detached?: NewsItem
  unreadCount?: number
  historyExpanded: boolean
  fetchedAt: number
  replacement?: FeedResult
}

function firstPage(result: FeedResult, fetchedAt: number): FeedPage {
  return {
    items: result.items,
    total: result.total,
    unreadCount: "unreadCount" in result ? result.unreadCount : undefined,
    nextOffset: result.items.length,
    snapshot: "snapshot" in result ? result.snapshot ?? null : null,
    recommendationState: "recommendationState" in result ? result.recommendationState : "not_applicable",
    selectedId: null,
    historyExpanded: false,
    fetchedAt,
  }
}

function save(pages: Map<string, FeedPage>, key: string, page: FeedPage) {
  const next = new Map(pages)
  next.delete(key)
  next.set(key, page)
  if (next.size > MAX_VIEWS) next.delete(next.keys().next().value!)
  return next
}

// 每个阅读窗口单独缓存列表和滚动位置，不在网页端持久保存正文或推荐快照。
export function useFeedCache(key: string) {
  const [pages, setPages] = useState(() => new Map<string, FeedPage>())
  const activeKey = useRef(key)
  useLayoutEffect(() => { activeKey.current = key }, [key])
  const pending = useRef(new Map<string, Promise<FeedResult>>())
  const positions = useRef(new Map<string, { list: number; detail: number; itemId?: string }>())
  const page = pages.get(key)

  function updatePage(change: (current: FeedPage) => FeedPage) {
    setPages(current => {
      const entry = current.get(key)
      return entry ? save(current, key, change(entry)) : current
    })
  }

  function invalidate() {
    pending.current.clear()
    positions.current.clear()
    setPages(new Map())
  }

  function stopRefresh() {
    pending.current.delete(key)
  }

  function position() {
    let value = positions.current.get(key)
    if (!value) {
      value = { list: 0, detail: 0 }
      positions.current.set(key, value)
    }
    return value
  }

  async function load(read: () => Promise<FeedResult>, force = false) {
    for (const id of positions.current.keys()) {
      if (!pages.has(id) || (force && id === key)) positions.current.delete(id)
    }
    if (!force && page && Date.now() - page.fetchedAt < FRESH_MS) {
      updatePage(entry => entry)
      return
    }
    const running = pending.current.get(key)
    if (running) {
      await running
      return
    }
    const request = read()
    pending.current.set(key, request)
    try {
      const result = await request
      if (pending.current.get(key) !== request) return
      const fetchedAt = Date.now()
      const background = activeKey.current !== key
      const scroll = positions.current.get(key)
      const scrolled = scroll && (scroll.list > 0 || scroll.detail > 0)
      setPages(current => {
        const previous = current.get(key)
        // 快速浏览多个来源时，迟到的后台请求不得挤掉当前页面。
        if (background && !previous && current.size >= MAX_VIEWS) return current
        const fresh = firstPage(result, fetchedAt)
        if (!previous || force) return save(current, key, fresh)
        const sameOrder = previous.total === result.total && result.items.every((item, index) => previous.items[index]?.id === item.id)
        if (sameOrder && previous.items.length > result.items.length) {
          return save(current, key, {
            ...previous, fetchedAt, replacement: undefined, unreadCount: fresh.unreadCount,
            items: [...result.items, ...previous.items.slice(result.items.length)],
          })
        }
        // 后台刷新不能截掉翻页结果，也不能在阅读中把选中的文章顶走。
        if (!sameOrder && (scrolled || previous.selectedId || previous.historyExpanded || previous.nextOffset > result.limit)) {
          return save(current, key, { ...previous, fetchedAt, replacement: result })
        }
        return save(current, key, { ...fresh, selectedId: previous.selectedId, detached: previous.detached, historyExpanded: previous.historyExpanded })
      })
    } finally {
      if (pending.current.get(key) === request) pending.current.delete(key)
    }
  }

  function applyReplacement() {
    stopRefresh()
    positions.current.delete(key)
    updatePage(entry => entry.replacement ? firstPage(entry.replacement, entry.fetchedAt) : entry)
  }

  function appendPage(result: FeedResult, offset: number) {
    updatePage(current => {
      if (current.nextOffset !== offset) return current
      const seen = new Set(current.items.map(item => item.id))
      return {
        ...current,
        items: [...current.items, ...result.items.filter(item => !seen.has(item.id))],
        total: result.total,
        unreadCount: "unreadCount" in result ? result.unreadCount : undefined,
        nextOffset: result.items.length ? offset + result.items.length : result.total,
        snapshot: "snapshot" in result ? result.snapshot ?? null : null,
        recommendationState: "recommendationState" in result ? result.recommendationState : "not_applicable",
      }
    })
  }

  // 已读条目退出未读列表，但保留正在阅读的正文。下一页从剩余未读条目之后开始。
  function recordReading(item: NewsItem, progress: number, visibleId?: string) {
    setPages(current => {
      const next = new Map(current)
      for (const [id, entry] of current) {
        const previous = entry.items.find(row => row.id === item.id)
        const changed = previous?.isRead === false
        if (!previous && entry.detached?.id !== item.id) {
          // 其他分类中尚未翻到的文章也可能影响未读总数，返回时再核对。
          if (!item.isRead && id !== activeKey.current) next.set(id, { ...entry, fetchedAt: 0 })
          continue
        }
        const remove = changed && id.endsWith(":unread")
        const keep = remove && id === activeKey.current && visibleId === item.id
        // 已读回执可能慢于摘要或翻译，保留当前页面最新的正文和反馈。
        const article = keep ? previous : entry.detached
        next.set(id, {
          ...entry,
          replacement: changed ? undefined : entry.replacement,
          items: remove ? entry.items.filter(row => row.id !== item.id)
            : entry.items.map(row => row.id === item.id ? { ...row, isRead: true, readingProgress: progress } : row),
          unreadCount: entry.unreadCount == null ? undefined : Math.max(0, entry.unreadCount - Number(changed)),
          total: Math.max(0, entry.total - Number(remove)),
          nextOffset: Math.max(0, entry.nextOffset - Number(remove)),
          selectedId: keep ? item.id : entry.selectedId,
          detached: article?.id === item.id ? { ...article, isRead: true, readingProgress: progress } : entry.detached,
        })
      }
      return next
    })
  }

  function feedback(id: string, value: NewsItem["userFeedback"], remove: boolean, nextId: string | null) {
    // 明确反馈后，旧排序及尚未返回的推荐不能覆盖用户操作。
    pending.current.clear()
    setPages(current => {
      const next = new Map<string, FeedPage>()
      for (const [idKey, entry] of current) {
        if (idKey !== key && idKey.startsWith("recommended:")) continue
        const drop = remove && idKey === key && entry.items.some(row => row.id === id)
        next.set(idKey, {
          ...entry, replacement: undefined,
          items: drop ? entry.items.filter(item => item.id !== id)
            : entry.items.map(item => item.id === id ? { ...item, userFeedback: value } : item),
          total: Math.max(0, entry.total - Number(drop)),
          unreadCount: drop && entry.unreadCount && entry.items.some(row => row.id === id && row.isRead === false)
            ? entry.unreadCount - 1 : entry.unreadCount,
          nextOffset: Math.max(0, entry.nextOffset - Number(drop)),
          detached: remove && entry.detached?.id === id ? undefined : entry.detached,
          selectedId: remove && idKey === key && (!entry.selectedId || entry.selectedId === id) ? nextId : entry.selectedId,
        })
      }
      return next
    })
  }

  return { page, load, updatePage, appendPage, invalidate, position, applyReplacement, feedback, stopRefresh, recordReading }
}
