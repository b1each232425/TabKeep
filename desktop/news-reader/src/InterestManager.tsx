import { useEffect, useState } from "react"
import type { NewsItem, NewsSource } from "../../src/types"
import { request } from "./api"
import { ReaderDialog } from "./ReaderDialog"
import "./interests.css"
import { RecommendationStats } from "./RecommendationStats"

type Action = "follow" | "block" | "ignore" | "reduce"
type Preference = { kind: "topic" | "source" | "author"; action: Action; value: string }
type Result = {
  analysisEnabled: boolean
  canAnalyze: boolean
  clusters: { kind?: "entity" | "activity" | "event" | "domain"; key: string; label: string; evidenceCount: number; examples: string[]; subtopics?: string[]; keywords: string[] }[]
  topics: { label: string; score: number; recentScore: number; established: boolean }[]
  preferences: Preference[]
}
type Props = { item: NewsItem | null; sources: NewsSource[]; onClose: (changed: boolean) => void }
const labels = { follow: "已关注", block: "已屏蔽", ignore: "减少此类", reduce: "减少来源" }
const path = "/news/interests/preferences"
const pages = { preferences: "话题偏好", analysis: "AI 兴趣分析", stats: "推荐效果" }

export function InterestManager({ item, sources, onClose }: Props) {
  const [data, setData] = useState<Result>()
  const [busy, setBusy] = useState(false)
  const [changed, setChanged] = useState(false)
  const [error, setError] = useState("")
  const [term, setTerm] = useState(item?.recommendationTopic ?? "")
  const [author, setAuthor] = useState(item?.author ?? "")
  const [source, setSource] = useState(item?.sourceId ?? "")
  const [analysis, setAnalysis] = useState<"idle" | "running" | "done">("idle")
  const [recent, setRecent] = useState(true)
  const [page, setPage] = useState<keyof typeof pages>("preferences")
  const [expanded, setExpanded] = useState(false)
  useEffect(() => {
    let active = true
    request<Result>("GET", path).then(result => {
      if (active) setData(result)
    }).catch(() => { if (active) setError("无法读取偏好，请关闭后重试。") })
    return () => { active = false }
  }, [])

  async function update(action: Action | "reset", value = term.trim(), kind: Preference["kind"] = "topic") {
    if (!value || busy) return
    setBusy(true)
    setError("")
    try {
      setData(await request<Result>("POST", path, { kind, value, action }))
      if (kind === "topic") setTerm("")
      if (kind === "author") setAuthor("")
      if (kind === "source") setSource("")
      setChanged(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败，请重试。")
    } finally {
      setBusy(false)
    }
  }

  async function analyze() {
    if (busy) return
    setBusy(true)
    setAnalysis("running")
    setError("")
    try {
      setData(await request<Result>("POST", "/news/interests/analyze", {}))
      setChanged(true)
      setAnalysis("done")
    } catch (err) {
      setAnalysis("idle")
      setError(err instanceof Error ? err.message : "暂时无法分析兴趣")
    } finally {
      setBusy(false)
    }
  }

  const preferences = data?.preferences ?? []
  const clusters = (data?.clusters ?? []).filter(t => !preferences.some(p =>
    p.kind === "topic" && p.value === t.key && (p.action === "block" || p.action === "ignore")))
  const reduced = preferences.some(p => p.kind === "source" && p.value === item?.sourceId)
  const topics = (data?.topics ?? [])
    .filter(t => t.score > 0 && (recent ? t.recentScore >= 0.08 : t.established))
    .filter(t => !preferences.some(p => p.kind === "topic" && p.value === t.label))
    .sort((a, b) => recent ? b.recentScore - a.recentScore : b.score - a.score)
  const close = () => { if (!busy) onClose(changed) }
  return <ReaderDialog title="管理兴趣" onClose={close} footer={<>
    <span className="interest-status" role="status">{analysis === "running" ? "正在归纳兴趣…" : busy ? "正在保存…" : changed ? "已保存，关闭后刷新内容" : ""}</span>
    <button className="primary" type="button" disabled={busy} onClick={close}>完成</button>
  </>}>
    <div className="interest-manager" aria-busy={busy}>
      <nav className="interest-nav" aria-label="兴趣管理">
        {(Object.keys(pages) as (keyof typeof pages)[]).map(id =>
          (id !== "stats" || !item) && <button key={id} type="button" aria-pressed={page === id}
            onClick={() => setPage(id)}>{pages[id]}</button>)}
      </nav>
      <div key={page} className="interest-page">
      {page === "stats" ? <RecommendationStats /> : <>
      {error && <div role="alert">{error}</div>}
      {!data && !error && <p>正在读取兴趣…</p>}
      {data && page === "preferences" && item && <div className="interest-line">
          <div><strong>{item.sourceTitle}</strong><p>{item.recommendationReason || "当前文章的来源"}</p></div>
          <button disabled={busy} onClick={() => void update(reduced ? "reset" : "reduce", item.sourceId, "source")}>
            {reduced ? "恢复此来源" : "减少此来源"}
          </button>
        </div>}
      {data && page === "analysis" && <section>
          <div className="interest-line">
            <strong>从阅读中归纳的主题</strong>
            {data.analysisEnabled && data.canAnalyze &&
              <button className="primary" type="button" disabled={busy} onClick={() => void analyze()}>
                {analysis === "running" ? "分析中…" : "分析近 90 天"}
              </button>}
          </div>
          {data.analysisEnabled ? <>
            {data.canAnalyze ? <p>最多分析 96 篇已读资讯，包括开启后台处理前的阅读，可能产生费用。</p>
              : <p>从桌面端打开资讯工作台可分析已有阅读。</p>}
            <p>分析会将标题、短节选和兴趣名称发送给已配置的服务，不含浏览历史和网页监控。</p>
            {!clusters.length && <p>{analysis === "done" ? "暂未找到有充分依据的共同主题。" : "暂时没有归纳出的主题，仍会按阅读关键词推荐。"}</p>}
            {clusters.map(t => <details className="interest-cluster" key={t.key}>
              <summary>{t.label} <small>{t.kind && ({ entity: "实体", domain: "领域", activity: "行为", event: "事件" })[t.kind]}{t.kind && " · "}{t.evidenceCount} 篇 · {t.evidenceCount === 2 ? "初步关注" : "多篇印证"}</small></summary>
              <p>{t.keywords.join(" · ")}</p>
              <ul>{t.examples.map((title, i) => <li key={title}>
                {t.subtopics?.[i] && <strong>{t.subtopics[i]} · </strong>}{title}
              </li>)}</ul>
              <div className="interest-controls">
                {preferences.some(p => p.kind === "topic" && p.value === t.key && p.action === "follow")
                  ? <button disabled={busy} onClick={() => void update("reset", t.label)}>取消关注</button>
                  : <button disabled={busy} onClick={() => void update("follow", t.label)}>关注</button>}
                <button disabled={busy} onClick={() => void update("ignore", t.label)}>减少此类</button>
              </div>
            </details>)}
      </> : <p>启用主模型和资讯后台处理后，会根据阅读记录自动归纳兴趣。</p>}
        </section>}
      {data && page === "preferences" && <>
        <section>
          <label htmlFor="interest-topic">添加话题</label>
          <form className="interest-controls" onSubmit={e => { e.preventDefault(); void update("follow") }}>
            <input id="interest-topic" value={term} maxLength={64} placeholder="输入话题，或从下方选择" onChange={e => setTerm(e.target.value)} />
            <button className="primary" type="submit" disabled={busy || !term.trim()}>关注</button>
            <button type="button" disabled={busy || !term.trim()} onClick={() => void update("ignore")}>减少此类</button>
            <button type="button" disabled={busy || !term.trim()} onClick={() => void update("block")}>屏蔽</button>
          </form>
          <p>屏蔽规则应用于热榜、订阅、推荐和日报。作者按完整名称匹配。</p>
          <form className="interest-controls" onSubmit={e => { e.preventDefault(); void update("block",author.trim(),"author") }}>
            <input aria-label="作者名" placeholder="输入完整作者名" value={author} maxLength={128} onChange={e => setAuthor(e.target.value)}/>
            <button disabled={busy || !author.trim()}>屏蔽作者</button>
          </form>
          <div className="interest-controls">
            <select aria-label="选择订阅源" value={source} onChange={e => setSource(e.target.value)}>
              <option value="">选择订阅源</option>
              {sources.map(s => <option key={s.id} value={s.id}>{s.title}</option>)}
            </select>
            <button disabled={busy || !source} onClick={() => void update("reduce",source,"source")}>减少推荐</button>
            <button disabled={busy || !source} onClick={() => void update("block",source,"source")}>屏蔽来源</button>
          </div>
        </section>
        <section>
          <div className="interest-line">
            <strong>从阅读中发现</strong>
            <div className="interest-range">
              <button aria-pressed={recent} onClick={() => { setRecent(true); setExpanded(false) }}>近 7 天</button>
              <button aria-pressed={!recent} onClick={() => { setRecent(false); setExpanded(false) }}>长期兴趣</button>
            </div>
          </div>
          <div className="interest-controls interest-topics">
            {(expanded ? topics : topics.slice(0, 12)).map(t => <button key={t.label} aria-pressed={term === t.label} disabled={busy}
              onClick={() => setTerm(term === t.label ? "" : t.label)}>{t.label}</button>)}
            {topics.length > 12 && <button className="interest-expand" aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}>{expanded ? "收起" : "查看全部 " + topics.length + " 个"}</button>}
            {!topics.length && <p>{recent ? "近 7 天暂无可调整的话题" : "暂无一周前的兴趣记录"}</p>}
          </div>
        </section>
        {!!preferences.length && <section>
          <strong>已设置的偏好（{preferences.length}）</strong>
          {preferences.map(p => {
            const name = p.kind === "topic" ? p.value : p.kind === "author" ? "作者 · " + p.value : sources.find(s => s.id === p.value)?.title ?? "已移除的来源"
            return <div className="interest-line interest-rule" key={p.kind + p.value}>
              <span><small data-action={p.action}>{labels[p.action]}</small>{name}</span>
              <button disabled={busy} aria-label={"恢复默认偏好 " + name}
                onClick={() => void update("reset", p.value, p.kind)}>恢复默认</button>
            </div>
          })}
        </section>}
      </>}
      </>}
      </div>
    </div>
  </ReaderDialog>
}
