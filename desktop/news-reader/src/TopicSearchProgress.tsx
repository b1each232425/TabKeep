import { LoaderCircle, RotateCw } from "lucide-react"
import type { TopicSearchItem, TopicSearchProviderId, TopicSearchProviderState } from "./api"
import type { useTopicComments } from "./useTopicComments"
import "./topic-progress.css"

type Props = {
  id: TopicSearchProviderId
  title: string
  state?: TopicSearchProviderState
  posts: TopicSearchItem[]
  merged?: number
  comments: ReturnType<typeof useTopicComments>
  pageKeys: Set<string>
  searching: boolean
  onRetry: () => void
  onLogin?: () => void
}

function searchStatus(state: TopicSearchProviderState | undefined, count: number) {
  switch (state?.state) {
    case "login_required": return "需要登录"
    case "auth_expired_fallback": return "登录失效，已改用匿名搜索"
    case "timeout": return "搜索超时"
    case "limited": return "平台限制"
    case "unsupported": return "暂不支持"
    case "error": return state.message === "已停止" ? "已停止" : "搜索失败"
    default: return count ? "" : "无匹配结果"
  }
}

export function TopicSearchProgress({ id, title, state, posts, merged, comments, pageKeys, searching, onRetry, onLogin }: Props) {
  const { commentTaskIds, commentItemTaskIds, commentResultsByKey, commentTaskMessages, retryComments } = comments
  const taskIds = [...new Set(posts.map(post => commentItemTaskIds[post.key]).filter(Boolean))]
  const polling = taskIds.some(taskId => commentTaskIds.includes(taskId))
  const retry = new Set<string>()
  const issues = new Set<string>()
  let count = 0, done = 0, total = 0
  let login = state?.state === "login_required" || state?.state === "auth_expired_fallback"
  for (const post of posts) {
    const taskId = commentItemTaskIds[post.key]
    const message = commentTaskMessages[taskId]
    const row = commentResultsByKey.get(post.key)
    if (row) {
      total++
      count += row.comments.length
      if (!["running", "queued"].includes(row.state)) done++
    }
    if (pageKeys.has(post.key)) continue
    if (message) {
      if (message.state === "expired") issues.add(message.message)
      else {
        issues.add(message.message)
        retry.add(taskId)
      }
    } else if (row && !["running", "queued", "completed"].includes(row.state)) {
      retry.add(taskId)
      if (row.state === "login_required") login = true
      issues.add(row.state === "limited" ? "评论受限" : row.state === "login_required" ? "评论需登录"
        : row.message?.includes("超时") ? "评论超时" : row.state === "partial" ? "评论不完整" : "评论采集失败")
    }
  }
  const status = searching ? "" : searchStatus(state, posts.length + (merged ?? 0))
  const blocked = !searching && state && !["success", "empty", "not_selected"].includes(state.state)
  return <div className="topic-progress" aria-label={title + "搜索进度"}>
    <div>
      <strong>{title}</strong>
      {searching ? <span>搜索中</span> : posts.length > 0 && <span>{posts.length} 条</span>}
      <button type="button" className="reader-link-button" title={"重试" + title + "搜索"}
        aria-label={"重试" + title + "搜索"} disabled={searching || polling} onClick={onRetry}>
        {searching ? <LoaderCircle className="reader-spin" size={15} /> : <RotateCw size={15} />}
      </button>
    </div>
    {status && <span className={blocked ? "topic-progress-warning" : ""} title={state?.message}>{status}</span>}
    {!!merged && <span>已合并 {merged} 条重复内容</span>}
    {(taskIds.length > 0 || count > 0) && <span>评论 {count} 条
      {polling ? total ? " · 已处理 " + done + "/" + total : " · 等待采集"
        : total > 0 ? " · 已处理 " + done + "/" + total : ""}
    </span>}
    {polling && total > 0 && <progress aria-label={title + "评论采集进度"} max={total} value={done} />}
    {!polling && !!issues.size && <span className="topic-progress-warning">{[...issues].join("、")}</span>}
    {!searching && !polling && ((login && onLogin) || retry.size > 0) && <div className="topic-progress-actions">
      {login && onLogin && <button type="button" className="reader-link-button" onClick={onLogin}>管理账号</button>}
      {retry.size > 0 && <button type="button" className="reader-link-button" aria-label={"补采" + title + "评论"}
        onClick={() => retry.forEach(taskId => retryComments(taskId, id))}>补采评论</button>}
    </div>}
    {blocked && state.message && state.message !== status && <details>
      <summary>查看原因</summary>{state.message}
    </details>}
  </div>
}
