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
  historyExpanded: boolean
  fetchedAt: number
  replacement?: FeedResult
}

function firstPage(result: FeedResult, fetchedAt: number): FeedPage {
  return {
    items: result.items,
    total: result.total,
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

// 每个阅读窗口单独缓存，不把文章正文、推荐快照或阅读位置写入持久存储。
export function useFeedCache(key: string) {
  const [pages, setPages] = useState(() => new Map<string, FeedPage>())
  const activeKey = useRef(key)
  useLayoutEffect(() => { activeKey.current = key }, [key])
  const pending = useRef(new Map<string, Promise<FeedResult>>())
  const positions = useRef(new Map<string, { list: number; detail: number }>())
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
            ...previous, fetchedAt, replacement: undefined,
            items: [...result.items, ...previous.items.slice(result.items.length)],
          })
        }
        // 后台刷新不能截掉翻页结果，也不能在阅读中把选中的文章顶走。
        if (!sameOrder && (scrolled || previous.selectedId || previous.historyExpanded || previous.nextOffset > result.limit)) {
          return save(current, key, { ...previous, fetchedAt, replacement: result })
        }
        return save(current, key, { ...fresh, selectedId: previous.selectedId, historyExpanded: previous.historyExpanded })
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

  function feedback(id: string, value: NewsItem["userFeedback"], remove: boolean, nextId: string | null) {
    // 明确反馈后，旧排序及尚未返回的推荐不能覆盖用户操作。
    pending.current.clear()
    setPages(current => {
      const next = new Map<string, FeedPage>()
      for (const [idKey, entry] of current) {
        if (idKey !== key && idKey.startsWith("recommended:")) continue
        const drop = remove && idKey === key
        next.set(idKey, {
          ...entry, replacement: undefined,
          items: drop ? entry.items.filter(item => item.id !== id)
            : entry.items.map(item => item.id === id ? { ...item, userFeedback: value } : item),
          total: Math.max(0, entry.total - Number(drop)),
          nextOffset: Math.max(0, entry.nextOffset - Number(drop)),
          selectedId: drop && (!entry.selectedId || entry.selectedId === id) ? nextId : entry.selectedId,
        })
      }
      return next
    })
  }

  return { page, load, updatePage, invalidate, position, applyReplacement, feedback, stopRefresh }
}
