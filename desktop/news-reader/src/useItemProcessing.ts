import { useEffect, useLayoutEffect, useMemo, useRef } from "react"
import type { NewsItem } from "../../src/types"
import { listProcessingUpdates, NewsApiError, type ProcessingUpdate } from "./api"
import type { useFeedCache } from "./useFeedCache"

const BATCH_SIZE = 100
const MAX_RETRY_DELAY = 120_000

function processing(item: NewsItem) {
  return item.agentStatus === "pending" || item.agentStatus === "processing"
    || item.agentStatus === "retry" || item.agentStatus === "waiting_model"
}

function mergeUpdate(item: NewsItem, update?: ProcessingUpdate): NewsItem {
  const agentStatus = update?.agentStatus ?? null
  if (item.agentStatus === agentStatus) return item
  if (!update || agentStatus !== "completed") return { ...item, agentStatus }
  // 后台整理只更新摘要、译文和仓库动态正文，保留本地阅读进度、反馈及推荐顺序。
  return {
    ...item, agentStatus, agentSummary: update.agentSummary, agentHighlights: update.agentHighlights,
    translatedTitle: update.translatedTitle, translatedContent: update.translatedContent,
    content: update.content ?? item.content, fetchedAt: update.fetchedAt ?? item.fetchedAt,
  }
}

export function useItemProcessing(
  key: string, enabled: boolean, cache: ReturnType<typeof useFeedCache>, onUnauthorized: (error: NewsApiError) => void,
) {
  const { page, updatePage } = cache
  const pending = useMemo(() => {
    const rows = page?.items.filter(processing) ?? []
    if (page?.detached && processing(page.detached)) rows.push(page.detached)
    return rows
  }, [page?.items, page?.detached])
  // 翻页或保存阅读进度不重启计时，避免用户连续阅读时迟迟拿不到摘要。
  const latest = useRef({ pending, onUnauthorized })
  useLayoutEffect(() => { latest.current = { pending, onUnauthorized } })
  const delay = pending.length === 0 ? 0 : pending.every(row => row.agentStatus === "waiting_model") ? 30000 : 8000

  useEffect(() => {
    if (!enabled || !delay) return
    let disposed = false
    let timer: number | undefined
    let request: AbortController | undefined
    let nextId: string | undefined
    let interval: number = delay
    let due = Date.now() + delay

    function schedule() {
      window.clearTimeout(timer)
      if (disposed || request || document.hidden) return
      timer = window.setTimeout(poll, Math.max(0, due - Date.now()))
    }

    async function poll() {
      if (disposed || request || document.hidden || !latest.current.pending.length) return
      const rows = latest.current.pending
      const cursor = nextId ? Math.max(0, rows.findIndex(row => row.id === nextId)) : 0
      const batch = rows.slice(cursor, cursor + BATCH_SIZE)
      const originals = new Map(batch.map(item => [item.id, item]))
      const controller = new AbortController()
      request = controller
      let timedOut = false
      const timeout = window.setTimeout(() => { timedOut = true; controller.abort() }, 15000)
      try {
        const result = await listProcessingUpdates([...originals.keys()], controller.signal)
        if (disposed || controller.signal.aborted) return
        if (!Array.isArray(result) || result.some(row => !row || !originals.has(row.id) || row.agentStatus === undefined)) {
          throw new Error("摘要状态响应无效")
        }
        interval = delay
        // 只在成功后前进，以条目定位，避免上一批完成移出列表后跳过下一批。
        nextId = rows[cursor + batch.length]?.id
        const updates = new Map(result.map(update => [update.id, update]))
        function apply(item: NewsItem) {
          const original = originals.get(item.id)
          if (!original || original.fetchedAt !== item.fetchedAt || original.agentStatus !== item.agentStatus) return item
          return mergeUpdate(item, updates.get(item.id))
        }
        if (batch.some(item => item.agentStatus !== (updates.get(item.id)?.agentStatus ?? null))) {
          updatePage(current => ({
            ...current, items: current.items.map(apply),
            detached: current.detached && apply(current.detached),
          }))
        }
      } catch (error) {
        if (disposed || (controller.signal.aborted && !timedOut)) return
        if (error instanceof NewsApiError && error.status === 401) {
          disposed = true
          latest.current.onUnauthorized(error)
          return
        }
        // 暂时断开时保留当前内容。旧版服务没有状态接口，降低重试频率。
        interval = error instanceof NewsApiError && error.status === 404
          ? MAX_RETRY_DELAY : Math.min(MAX_RETRY_DELAY, interval * 2)
      } finally {
        window.clearTimeout(timeout)
        request = undefined
        if (!controller.signal.aborted || timedOut) due = Date.now() + interval
        schedule()
      }
    }

    function onVisibility() {
      if (document.hidden) request?.abort()
      schedule()
    }
    document.addEventListener("visibilitychange", onVisibility)
    schedule()
    return () => {
      disposed = true
      window.clearTimeout(timer)
      request?.abort()
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [key, enabled, delay])
}
