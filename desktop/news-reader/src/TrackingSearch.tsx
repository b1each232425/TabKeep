import { useState } from "react"
import { Search } from "lucide-react"
import { request } from "./api"

export type Platform = "steam" | "huggingface"
type Hit = { url: string; title: string; label: string; image?: string }
type Props = {
  platform: Platform
  subscribed: Set<string>
  busy: boolean
  error: string
  clearError: () => void
  add: (url: string) => Promise<void>
}

export function TrackingSearch({ platform, subscribed, busy, error, clearError, add }: Props) {
  const steam = platform === "steam"
  const [query, setQuery] = useState("")
  const [hits, setHits] = useState<Hit[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [message, setMessage] = useState("")
  const [pending, setPending] = useState("")
  const value = query.trim()
  const link = /^https?:\/\//i.test(value)
  async function follow(url: string) {
    setPending(url)
    try { await add(url) } finally { setPending("") }
  }
  async function submit() {
    if (!value || busy || loading) return
    clearError()
    setMessage("")
    if (link) {
      const pattern = steam ? /^https?:\/\/store\.steampowered\.com\/(news\/)?app\//i
        : /^https?:\/\/((www\.)?huggingface\.co|hf\.co)\//i
      if (!pattern.test(value)) return setMessage("请粘贴当前平台的链接。")
      return follow(value)
    }
    setLoading(true)
    setHits(null)
    try {
      const params = new URLSearchParams({ platform, q: value })
      setHits(await request<Hit[]>("GET", "/news/tracking/search?" + params))
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "搜索失败，请重试。")
    } finally { setLoading(false) }
  }
  return <form className="reader-add-source-form tracking-search" onSubmit={e => { e.preventDefault(); void submit() }}>
    <label htmlFor="track-query">{steam ? "搜索游戏或粘贴商店链接" : "搜索模型、数据集、作者或粘贴链接"}</label>
    <div className="reader-add-row">
      <div className="reader-input-wrap">
        <Search aria-hidden="true" />
        <input id="track-query" autoFocus value={query} disabled={loading || busy}
          placeholder={steam ? "例如 Portal 2" : "例如 Qwen"} onChange={e => {
            setQuery(e.target.value); setHits(null); setMessage(""); clearError()
          }} />
      </div>
      <button className="reader-button reader-button-primary" disabled={!value || loading || busy}>
        {loading ? "搜索中…" : link ? busy ? "添加中…" : "追踪" : "搜索"}
      </button>
    </div>
    <p>{steam ? "追踪游戏公告和国区价格变化。首次记录当前售价。" : "追踪模型和数据集的提交，或关注作者和组织发布的新模型。"}</p>
    {(message || error) && <p role="alert" className="reader-add-source-error">{message || error}</p>}
    {hits && !hits.length && <p role="status">未找到匹配结果，试试其他名称或直接粘贴链接。</p>}
    {hits && hits.length > 0 && <div className="tracking-results">
      {hits.map(hit => <div key={hit.url}>
        {hit.image && <img alt="" referrerPolicy="no-referrer" src={hit.image} onError={e => e.currentTarget.hidden = true} />}
        <div><strong>{hit.title}</strong><small>{hit.label}</small></div>
        <button type="button" className="reader-button" disabled={busy || subscribed.has(hit.url)}
          onClick={() => void follow(hit.url)}>
          {subscribed.has(hit.url) ? "已追踪" : pending === hit.url ? "添加中…" : "追踪"}
        </button>
      </div>)}
    </div>}
  </form>
}
