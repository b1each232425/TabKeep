import { useEffect, useMemo, useRef, useState } from "react"
import { NewsApiError, request, type TopicSearchCommentTaskResponse as Task, type TopicSearchItem, type TopicSearchProviderId } from "./api"

type Message = { state: "expired" | "error"; message: string }
type Poll = { controller: AbortController; timer?: number }

// 每个任务独立轮询。慢请求、过期或补采只影响目标任务，不重启其他平台的轮询。
export function useTopicComments(onUnauthorized: (message: string) => void, posts: TopicSearchItem[] | undefined) {
  const [commentTaskIds, setCommentTaskIds] = useState<string[]>([])
  const [commentTasks, setCommentTasks] = useState<Record<string, Task>>({})
  const [commentTaskMessages, setCommentTaskMessages] = useState<Record<string, Message>>({})
  const [providerTasks, setProviderTasks] = useState<Partial<Record<TopicSearchProviderId, Record<string, string>>>>({})
  const active = useRef(new Map<string, Poll>())
  const pageStarts = useRef(new Map<string, string[]>())

  function stopPolling() {
    for (const poll of active.current.values()) {
      window.clearTimeout(poll.timer)
      poll.controller.abort()
    }
    active.current.clear()
    pageStarts.current.clear()
  }
  useEffect(() => stopPolling, [])

  function resetComments() {
    stopPolling()
    setCommentTaskIds([])
    setCommentTasks({})
    setCommentTaskMessages({})
    setProviderTasks({})
  }

  function monitor(id: string, retryProvider?: TopicSearchProviderId) {
    if (active.current.has(id)) return
    const poll: Poll = { controller: new AbortController() }
    active.current.set(id, poll)
    setCommentTaskIds(current => [...current, id])
    setCommentTaskMessages(current => {
      if (!(id in current)) return current
      const next = { ...current }
      delete next[id]
      return next
    })
    const path = "/news/topic-search/comments/" + encodeURIComponent(id)
    async function load(retry?: TopicSearchProviderId) {
      const timer = window.setTimeout(() => poll.controller.abort(), 10000)
      try {
        // 首次启动只传这次选中的视频。若请求超时，重试沿用相同的范围。
        const keys = pageStarts.current.get(id)
        const task = await request<Task>(retry ? "POST" : "GET",
          retry ? path + "/retry?provider=" + encodeURIComponent(retry) : path,
          retry ? (keys ? { keys } : {}) : undefined, { signal: poll.controller.signal })
        if (active.current.get(id) !== poll) return
        if (!Array.isArray(task?.items)) throw new Error("任务响应不完整")
        pageStarts.current.delete(id)
        setCommentTasks(current => ({ ...current, [id]: task }))
        if (task.state === "queued" || task.state === "running") {
          poll.timer = window.setTimeout(() => void load(), 1200)
          return
        }
      } catch (reason) {
        if (active.current.get(id) !== poll) return
        const status = reason instanceof NewsApiError ? reason.status : 0
        if (status === 401 && reason instanceof Error) onUnauthorized(reason.message)
        const expired = status === 404 || status === 410
        const message = expired ? (pageStarts.current.has(id) ? "评论任务已过期，请再次读取搜索页。" : "评论任务已过期，请重新搜索该平台。")
          : status === 400 && reason instanceof NewsApiError ? reason.message
          : poll.controller.signal.aborted || status === 504 || status === 408 ? "评论请求超时。"
          : "暂时无法获取评论，请稍后重试。"
        if (expired) pageStarts.current.delete(id)
        setCommentTaskMessages(current => ({ ...current, [id]: { state: expired ? "expired" : "error", message } }))
      } finally {
        window.clearTimeout(timer)
      }
      active.current.delete(id)
      setCommentTaskIds(current => current.filter(value => value !== id))
    }
    void load(retryProvider)
  }

  function assignTask(provider: TopicSearchProviderId, id: string | null, keys: string[], replace: boolean) {
    setProviderTasks(current => {
      const next: Record<string, string> = replace ? {} : { ...current[provider] }
      if (id) for (const key of keys) next[key] = id
      return { ...current, [provider]: next }
    })
  }

  function startPageComments(id: string, keys: string[]) {
    if (!keys.length || active.current.has(id)) return
    pageStarts.current.set(id, keys)
    assignTask("douyin", id, keys, false)
    monitor(id, "douyin")
  }

  function registerComments(provider: TopicSearchProviderId, id: string | null, items: TopicSearchItem[], replace: boolean) {
    // 单平台从头重搜成功时清理上一轮任务。即使新结果的帖子相同，也不能复用旧评论。
    if (provider === "local" || (!id && !replace)) return
    const retired = new Set(replace ? Object.values(providerTasks[provider] ?? {}).filter(task => task !== id) : [])
    if (retired.size) {
      for (const task of retired) {
        pageStarts.current.delete(task)
        const poll = active.current.get(task)
        if (!poll) continue
        active.current.delete(task)
        window.clearTimeout(poll.timer)
        poll.controller.abort()
      }
      function removeRetired<T>(current: Record<string, T>): Record<string, T> {
        const next = { ...current }
        for (const task of retired) delete next[task]
        return next
      }
      setCommentTasks(removeRetired)
      setCommentTaskMessages(removeRetired)
      setCommentTaskIds(current => current.filter(task => !retired.has(task)))
    }
    assignTask(provider, id, items.map(item => item.key), replace)
    if (id) monitor(id)
  }

  // 同一链接的不同来源会共享帖子键，但补采和重试只能关联本平台的评论。
  const commentItemTaskIds = useMemo(() => {
    const ids: Record<string, string> = {}
    for (const post of posts ?? []) {
      const id = providerTasks[post.provider]?.[post.key]
      if (id) ids[post.key] = id
    }
    return ids
  }, [posts, providerTasks])

  const commentResultsByKey = useMemo(() => {
    const results = new Map<string, Task["items"][number]>()
    for (const [id, task] of Object.entries(commentTasks)) {
      for (const item of task.items) {
        if (commentItemTaskIds[item.key] === id) results.set(item.key, item)
      }
    }
    return results
  }, [commentTasks, commentItemTaskIds])

  return { commentTaskIds, commentTasks, commentTaskMessages, commentItemTaskIds, commentResultsByKey,
    registerComments, resetComments, retryComments: monitor, startPageComments }
}
