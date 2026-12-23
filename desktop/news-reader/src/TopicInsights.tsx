import { useEffect, useRef, useState } from "react"
import { ChartColumn, Sparkles } from "lucide-react"
import { NewsApiError, request, type TopicSearchResponse, type TopicSearchVideoComments } from "./api"
import "./insights.css"

type Sample = {platform:string; kind:string; text:string; url:string|null}
type Report = {findings:{view:string; refs:number[]}[]}
type Props = {
  result: TopicSearchResponse
  comments: Map<string,TopicSearchVideoComments>
  searching: boolean
  pending: boolean
  onUnauthorized: (message:string)=>void
}

export function TopicInsights({result,comments,searching,pending,onUnauthorized}:Props) {
  const [report,setReport] = useState<{data:Report; samples:Sample[]} | null>(null)
  const [error,setError] = useState("")
  const [busy,setBusy] = useState(false)
  const controller = useRef<AbortController|null>(null)
  useEffect(()=>()=>controller.current?.abort(),[])
  const rows = Array.from(new Set(result.items.map(i=>i.provider))).map(id=>{
    const posts = result.items.filter(i=>i.provider===id)
    const platform = id === "local" ? "本地资讯" : posts[0].providerTitle
    const replies = posts.flatMap(i=>(comments.get(i.key)?.comments ?? []).map(c=>({
      platform, kind:"评论", text:c.content, url:c.url || i.url,
    })))
    const content = posts.map(i=>({platform,kind:"内容",text:i.title+" "+i.content,url:i.url}))
    const pool = [...replies.slice(0,5),...content,...replies.slice(5)]
    const unique = new Map<string,Sample>()
    for (const entry of pool) {
      const text = Array.from(entry.text.trim().replace(/\s+/g," ")).slice(0,260).join("")
      if (text && !unique.has(text)) unique.set(text,{...entry,text})
      if (unique.size===8) break
    }
    const states = posts.map(post=>comments.get(post.key)?.state)
    const status = id==="local" ? "不采集"
      : states.includes("login_required") ? "需登录"
      : states.includes("limited") ? "访问受限"
      : states.some(s=>s==="queued" || s==="running" || (!s && pending)) ? "收集中"
      : states.includes("failed") ? "读取失败"
      : states.every(s=>s==="completed") ? "0" : "未获取"
    return {id,platform,posts:posts.length,count:replies.length,status,samples:[...unique.values()]}
  }).sort((a,b)=>b.posts-a.posts)
  const samples = rows.flatMap(r=>r.samples)
  const maxComments = Math.max(1,...rows.map(r=>r.count))
  const changed = report && JSON.stringify(samples)!==JSON.stringify(report.samples)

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
      <h3><ChartColumn size={18}/>平台样本对比</h3>
      <div className="sample-chart">
        <span>来源</span><span>内容</span><span>已获取评论</span>
        {rows.map(row=><div className="sample-line" key={row.id}>
          <strong>{row.platform}</strong>
          <span><i style={{width:100*row.posts/rows[0].posts+"%"}}/>{row.posts}</span>
          <span><i style={{width:100*row.count/maxComments+"%"}}/>{row.count || row.status}</span>
        </div>)}
      </div>
      <p>{pending && "评论收集中。"}仅统计已加载样本，各列独立比较，不代表全网热度。</p>
    </section>
    <section>
      <h3><Sparkles size={18}/>观点与争议</h3>
      {report?.data.findings.map((finding,j)=><div key={j} className="topic-finding">
        {finding.view}
        <details><summary>查看依据（{finding.refs.length}）</summary>
          {finding.refs.map((id,k)=>{
            const s=report.samples[id-1]
            return <blockquote key={k}><strong>{s.platform} · {s.kind}</strong> {s.text}
              {s.url && /^https?:\/\//i.test(s.url) && <a href={s.url} target="_blank" rel="noreferrer"> 打开原文</a>}
            </blockquote>
          })}
        </details>
      </div>)}
      {changed && <p>样本已变化，重新分析可更新结论。</p>}
      <p>生成时会将话题和 {samples.length} 条摘录发送给已配置的模型，每个平台最多 8 条。</p>
      {error && <p role="alert">{error}</p>}
      <button className="reader-button reader-button-primary" disabled={searching || busy || !samples.length}
        onClick={()=>void generate()}>{busy ? "正在分析…" : report ? "重新分析" : "生成观点分析"}</button>
      {busy && <button className="reader-link-button" onClick={()=>controller.current?.abort()}>停止等待</button>}
    </section>
  </div>
}
