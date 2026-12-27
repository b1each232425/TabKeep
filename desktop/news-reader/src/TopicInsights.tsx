import { useEffect, useRef, useState } from "react"
import { ChartColumn, Sparkles, ThumbsUp } from "lucide-react"
import { NewsApiError, request, type TopicSearchProviderId, type TopicSearchResponse, type TopicSearchVideoComments } from "./api"
import "./insights.css"

const tones = ["正面", "中性", "负面"] as const
type Sample = { platform: string; kind: string; text: string; url: string | null; likes?: number | null }
type Report = {
  findings: { view: string; refs: number[]; kind?: string }[]
  keywords?: { term: string; refs: number[] }[]
  sentiments?: Partial<Record<typeof tones[number], number[]>>
}
type Snapshot = { data: Report; samples: Sample[] }
type Props = {
  result: TopicSearchResponse
  providers: { id: TopicSearchProviderId; title: string; merged?: number }[]
  comments: Map<string, TopicSearchVideoComments>
  taskStatus: (key: string) => string | undefined
  searching: boolean
  pending: boolean
  onUnauthorized: (message: string) => void
}

const likeOrder = (a: Sample, b: Sample) => (b.likes ?? 0) - (a.likes ?? 0)

// 先取各帖的高赞回复，避免单条热门内容占满某个平台的样本。
function collectRows({ providers, result, comments, taskStatus, searching }: Props) {
  return providers.map(({ id, title: platform, merged }) => {
    const posts = result.items.filter(item => item.provider === id)
    const state = result.states.find(row => row.provider === id)?.state
    const byPost = posts.map(post => (comments.get(post.key)?.comments ?? [])
      .map(comment => ({
        platform, kind: "评论", text: comment.content, url: comment.url || post.url, likes: comment.likeCount,
      })).sort(likeOrder))
    const replies = byPost.flat().sort(likeOrder)
    const content = posts.map(post => ({
      platform, kind: "内容", text: post.title + " " + (post.content || ""), url: post.url,
    }))
    const leaders = byPost.filter(group => group.length > 0).map(group => group[0]).sort(likeOrder)
    const unique = new Map<string, Sample>()
    for (const entry of [...leaders.slice(0, 5), ...content.slice(0, 3), ...replies, ...content]) {
      const text = Array.from(entry.text.trim().replace(/\s+/g, " ")).slice(0, 260).join("")
      if (text && !unique.has(text)) unique.set(text, { ...entry, text })
      if (unique.size === 8) break
    }

    const flags = posts.map(post => taskStatus(post.key) ?? comments.get(post.key)?.state)
    const issues: string[] = []
    if (state === "timeout") issues.push("搜索超时")
    else if (state === "login_required") issues.push("需登录")
    else if (state === "limited") issues.push("搜索受限")
    else if (state === "error" || state === "unsupported") issues.push("搜索失败")
    else if (state === "auth_expired_fallback") issues.push("登录失效，已改用匿名搜索")
    else if (!posts.length && !merged) issues.push(state ? "未匹配" : searching ? "搜索中" : "未返回结果")
    if (merged) issues.push("已合并 " + merged + " 条重复内容")
    if (flags.includes("login_required")) issues.push("评论需登录")
    if (flags.includes("limited")) issues.push("访问受限")
    if (flags.includes("failed") || flags.includes("error")) issues.push("评论读取失败")
    if (flags.includes("expired")) issues.push("评论已过期")
    if (flags.includes("partial")) issues.push("部分评论缺失")
    const running = flags.some(flag => flag === "queued" || flag === "running")
    if (running) issues.push("收集中")
    const covered = flags.filter(flag => flag === "completed" || flag === "partial").length
    if (covered > 0 && covered < posts.length) issues.push("已采集 " + covered + "/" + posts.length + " 条内容的评论")
    if (id !== "local" && posts.length && !running && replies.length < 3) {
      if (replies.length) issues.push("评论不足 3 条")
      else if (!issues.length) issues.push(flags.every(flag => flag === "completed") ? "无评论" : "未采集")
    }
    return { id, platform, posts: posts.length, count: replies.length, issues, replies, samples: [...unique.values()] }
  }).sort((a, b) => b.posts - a.posts)
}

function Quote({ sample }: { sample: Sample }) {
  return <blockquote>
    <strong>{sample.platform} · {sample.kind}</strong>
    {sample.likes != null && <span> · {sample.likes.toLocaleString()} 赞</span>}
    <div>{sample.text}</div>
    {sample.url && /^https?:\/\//i.test(sample.url) &&
      <a href={sample.url} target="_blank" rel="noreferrer">打开原文</a>}
  </blockquote>
}

function Evidence({ refs, samples }: { refs: number[]; samples: Sample[] }) {
  return <>{refs.map(id => samples[id - 1] && <Quote key={id} sample={samples[id - 1]} />)}</>
}

function Distribution({ data, samples }: Snapshot) {
  const comments = samples.filter(s => s.kind === "评论")
  if (!comments.length) return <p>没有可分析的评论，本次仅总结内容。</p>
  const labels = tones.map(tone => ({ tone, refs: data.sentiments?.[tone] ?? [] }))
  const classified = new Set(labels.flatMap(row => row.refs))
  if (!classified.size) return <p>模型未给出可核验的评论倾向。</p>
  const unknown = samples.flatMap((s, i) => s.kind === "评论" && !classified.has(i + 1) ? [i + 1] : [])
  const rows = [...labels, { tone: "未判定", refs: unknown }]
  const platforms = [...new Set(comments.map(s => s.platform))]
  return <div className="topic-distribution">
    <h4>评论倾向 · {comments.length} 条摘录</h4>
    <div className="tone-bar" aria-hidden>{rows.map(({ tone, refs }) =>
      <i key={tone} style={{ flex: refs.length }} />)}</div>
    <div className="tone-list">
      {rows.map(({ tone, refs }) => refs.length > 0
        ? <details key={tone}><summary>{tone} {refs.length}</summary>
          <Evidence refs={refs} samples={samples} /></details>
        : <span key={tone}>{tone} 0</span>)}
    </div>
    {platforms.length > 1 && <div className="platform-tones">
      {platforms.map(name =>
        <div key={name}><strong>{name}</strong> {rows.map(({ tone, refs }) => {
          const n = refs.filter(id => samples[id - 1]?.platform === name).length
          return n ? <span key={tone}>{tone} {n}</span> : null
        })}</div>)}
    </div>}
  </div>
}

function Findings({ data, samples }: Snapshot) {
  return <>
    <Distribution data={data} samples={samples} />
    {!!data.keywords?.length && <div className="topic-keywords">
      <h4>高频词 · 按提及的摘录数</h4>
      {data.keywords.map(({ term, refs }) =>
        <details key={term}><summary>{term} {refs.length}</summary>
          <Evidence refs={refs} samples={samples} /></details>)}
    </div>}
    {data.findings.map((finding, index) => {
      const quote = finding.refs.map(id => samples[id - 1]).find(sample => sample?.kind === "评论")
      return <div key={index} className="topic-finding">
        {finding.kind && <strong>{finding.kind}</strong>}{finding.view}
        <details><summary>
          查看依据（{finding.refs.length}）
          {quote && <span> · {quote.platform}评论「{Array.from(quote.text).slice(0, 28).join("")}
            {Array.from(quote.text).length > 28 && "…"}」</span>}
        </summary>
          <Evidence refs={finding.refs} samples={samples} />
        </details>
      </div>
    })}
  </>
}

export function TopicInsights(props: Props) {
  const { result, searching, pending, onUnauthorized } = props
  const [report, setReport] = useState<Snapshot | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])
  const rows = collectRows(props)
  const samples = rows.flatMap(r => r.samples)
  const maxPosts = Math.max(1, ...rows.map(r => r.posts))
  const maxComments = Math.max(1, ...rows.map(r => r.count))
  const changed = report && JSON.stringify(samples) !== JSON.stringify(report.samples)
  const leaders = rows.flatMap(row => row.replies.slice(0, 1)).filter(s => (s.likes ?? 0) > 0).sort(likeOrder)

  async function generate() {
    const abort = new AbortController()
    controller.current=abort
    setBusy(true)
    setError("")
    try {
      const data = await request<Report>("POST","/news/topic-analysis",{
        query:result.query, samples:samples.map(({platform,kind,text})=>({platform,kind,text})),
      },{signal:abort.signal})
      if (!abort.signal.aborted) setReport({data,samples})
    } catch (e) {
      if (abort.signal.aborted) return
      if (e instanceof NewsApiError && e.status===401) onUnauthorized(e.message)
      else setError(e instanceof Error ? e.message : "分析失败，请重试。")
    } finally { setBusy(false) }
  }

  return <div className="topic-insights">
    <section>
      <h3><ChartColumn size={18} />平台样本对比</h3>
      <div className="sample-chart">
        <span>来源</span><span>内容</span><span>已获取评论</span>
        {rows.map(row => <div className="sample-line" key={row.id}>
          <strong>{row.platform}</strong>
          <span><i style={{width:100 * row.posts / maxPosts + "%"}} />{row.posts}</span>
          <span><i style={{width:100 * row.count / maxComments + "%"}} />
            {row.id === "local" || (!row.count && row.issues.length) ? "—" : row.count}</span>
          {!!row.issues.length && <div className="sample-issues">
            {row.issues.map(issue => <small key={issue}>{issue}</small>)}
          </div>}
        </div>)}
      </div>
      <p>{pending && "评论收集中。"}仅统计已加载样本，各列独立比较，不代表全网热度。</p>
      {!!leaders.length && <div className="topic-leaders">
        <h4><ThumbsUp size={15} />各平台高赞评论</h4>
        {leaders.map(sample => <Quote key={sample.platform} sample={sample} />)}
      </div>}
    </section>
    <section>
      <h3><Sparkles size={18} />观点与争议</h3>
      {changed && <p role="status" className="topic-progress-warning">样本已变化，重新分析可更新结论。</p>}
      <p>{(searching || pending) && "仍在收集数据。"}生成时会将话题和 {samples.length} 条摘录发送给已配置的模型，每个平台最多 8 条。优先选取不同内容下的高赞评论。</p>
      {error && <p role="alert">{error}</p>}
      <button className="reader-button reader-button-primary" disabled={busy || !samples.length}
        onClick={()=>void generate()}>{busy ? "正在分析…" : report ? "重新分析" : "生成观点分析"}</button>
      {busy && <button className="reader-link-button" onClick={()=>controller.current?.abort()}>停止等待</button>}
      {report && <div className="topic-analysis-report"><Findings {...report} /></div>}
    </section>
  </div>
}
