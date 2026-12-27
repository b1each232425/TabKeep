import { useEffect, useMemo, useRef, useState } from "react"
import { NewsApiError, readDouyinPageComments, type TopicSearchComment, type TopicSearchItem, type TopicSearchVideoComments } from "./api"

type PageVideo = {
  item: TopicSearchItem
  source: "video" | "search"
  comments: TopicSearchComment[]
  included: boolean
}

function mergeComments(previous: TopicSearchComment[], latest: TopicSearchComment[]) {
  // 同一条评论在页面和后台可能使用不同的标识。
  const merged = new Map(previous.map(comment => [comment.key, comment]))
  const identities = new Set(previous.map(comment => JSON.stringify([comment.author, comment.content])))
  for (const comment of latest) {
    const identity = JSON.stringify([comment.author, comment.content])
    if (!merged.has(comment.key) && identities.has(identity)) continue
    merged.set(comment.key, comment)
    identities.add(identity)
  }
  return [...merged.values()]
}

export function useDouyinPageComments(
  keyword: string, items: TopicSearchItem[], existing: Map<string, TopicSearchVideoComments>,
  onUnauthorized: (message: string) => void,
) {
  const [videos, setVideos] = useState<PageVideo[]>([])
  const [reading, setReading] = useState(false)
  const [message, setMessage] = useState("")
  const current = useRef<AbortController | null>(null)

  function cancel() {
    current.current?.abort()
    current.current = null
    setReading(false)
    setMessage("")
  }
  useEffect(() => {
    cancel()
    return () => current.current?.abort()
  }, [keyword])

  async function read(sameTopic: boolean) {
    if (current.current || !keyword) return false
    const controller = new AbortController()
    current.current = controller
    setMessage("")
    setReading(true)
    const timer = window.setTimeout(() => controller.abort(), 20000)
    try {
      const result = await readDouyinPageComments(keyword, controller.signal)
      if (current.current !== controller || controller.signal.aborted) return false
      const { item, source, comments } = result
      if (result.state !== "success" || !item || !comments?.length) {
        setMessage(result.message || "没有读到评论，请确认已展开视频评论区。")
        return false
      }
      if (item.provider !== "douyin" || !source || !/^https:\/\/www\.douyin\.com\/video\/[0-9]{1,24}$/.test(item.url ?? "")) {
        setMessage("无法确定这条视频的来源，请在抖音视频页展开评论后重试。")
        return false
      }
      setVideos(currentVideos => {
        const previous = sameTopic ? currentVideos : []
        const prior = previous.find(video => video.item.url === item.url)
        const video: PageVideo = {
          // 搜索结果按 URL 跨平台去重。独立样本使用单独的键，避免覆盖本地同链接的内容。
          item: { ...item, key: "douyin-page:" + item.key }, source,
          comments: mergeComments(prior?.comments ?? [], comments),
          included: prior?.included ?? source === "search",
        }
        return [video, ...previous.filter(other => other !== prior)]
      })
      setMessage(result.message || `已读取 ${comments.length} 条页面评论。`)
      return true
    } catch (reason) {
      if (current.current !== controller) return false
      if (reason instanceof NewsApiError && reason.status === 401) onUnauthorized(reason.message)
      else setMessage(controller.signal.aborted ? "读取评论超时，请稍后重试。" : "读取失败，请检查扩展连接后重试。")
      return false
    } finally {
      window.clearTimeout(timer)
      if (current.current === controller) {
        current.current = null
        setReading(false)
      }
    }
  }

  function include(key: string, included: boolean) {
    setVideos(current => current.map(video => video.item.key === key ? { ...video, included } : video))
  }

  const merged = useMemo(() => {
    const results = new Map(existing)
    const standalone: PageVideo[] = []
    const matched = new Set<string>()
    for (const video of videos) {
      // 仅按已验证的视频链接匹配，标题相似或缺少视频链接时保留独立样本。
      const post = items.find(item => item.provider === "douyin" && item.url === video.item.url)
      if (post) matched.add(post.key)
      else standalone.push(video)
      const item = post ?? video.item
      results.set(item.key, {
        key: item.key, title: item.title, url: item.url, provider: "douyin", providerTitle: "抖音",
        state: "completed", message: "", comments: mergeComments(existing.get(item.key)?.comments ?? [], video.comments),
      })
    }
    return { results, standalone, matched }
  }, [videos, items, existing])

  return { ...merged, read, reading, message, include, cancel, clear: () => setVideos([]) }
}
