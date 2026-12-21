import { useState } from "react"
import { Search } from "lucide-react"
import { request } from "./api"

export type Platform = "steam" | "steam_forum" | "huggingface"
export function discussionUrl(url: string): string | undefined {
  const store = url.match(/^https?:\/\/store\.steampowered\.com\/(?:news\/)?app\/([1-9]\d{0,9})(?:[/?#]|$)/i)
  const board = url.match(/^https?:\/\/steamcommunity\.com\/app\/([1-9]\d{0,9})\/discussions(?:\/(\d+))?\/?(?:[?#].*)?$/i)
  const id = store?.[1] ?? board?.[1]
  return id ? `https://steamcommunity.com/app/${id}/discussions/${board?.[2] ?? "0"}/` : undefined
}
type Hit = { url: string; title: string; label: string; image?: string }
type Props = {
  platform: Platform
  games?: { title: string; url: string }[]
  subscribed: Set<string>
  busy: boolean
  error: string
  clearError: () => void
  add: (url: string) => Promise<void>
}

export function TrackingSearch({ platform, games = [], subscribed, busy, error, clearError, add }: Props) {
  const forum = platform === "steam_forum"
  const steam = platform === "steam" || forum
  const action = forum ? "订阅讨论区" : "追踪"
  const [query, setQuery] = useState("")
  const [hits, setHits] = useState<Hit[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [message, setMessage] = useState("")
  const [pending, setPending] = useState("")
  const value = query.trim()
  const link = /^https?:\/\//i.test(value)
  const results = forum ? (hits ?? games.filter(game => !link && game.title.toLowerCase().includes(value.toLowerCase())))
    .flatMap((game): Hit[] => {
      const url = discussionUrl(game.url)
      return url ? [{ ...game, url, label: hits ? "综合讨论" : "已追踪游戏" }] : []
    }) : hits
  async function follow(url: string) {
    setPending(url)
    try { await add(url) } finally { setPending("") }
  }
  async function submit() {
    if (!value || busy || loading) return
    clearError()
    setMessage("")
    if (link) {
      if (forum) {
        const url = discussionUrl(value)
        if (!url) return setMessage("请粘贴 Steam 游戏商店页或讨论区链接。")
        if (subscribed.has(url)) return setMessage("已订阅这个讨论区。")
        return follow(url)
      }
      const pattern = steam ? /^https?:\/\/store\.steampowered\.com\/(news\/)?app\//i
        : /^https?:\/\/((www\.)?huggingface\.co|hf\.co)\//i
      if (!pattern.test(value)) return setMessage("请粘贴当前平台的链接。")
      return follow(value)
    }
    setLoading(true)
    setHits(null)
    try {
      const params = new URLSearchParams({ platform: forum ? "steam" : platform, q: value })
      setHits(await request<Hit[]>("GET", "/news/tracking/search?" + params))
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "搜索失败，请重试。")
    } finally { setLoading(false) }
  }
  return <form className="reader-add-source-form tracking-search" onSubmit={e => { e.preventDefault(); void submit() }}>
    <label htmlFor="track-query">{forum ? "输入游戏名称或粘贴讨论区链接" : steam ? "搜索游戏或粘贴商店链接" : "搜索模型、数据集、作者或粘贴链接"}</label>
    <div className="reader-add-row">
      <div className="reader-input-wrap">
        <Search aria-hidden="true" />
        <input id="track-query" autoFocus value={query} disabled={loading || busy}
          placeholder={steam ? "例如 Portal 2" : "例如 Qwen"} onChange={e => {
            setQuery(e.target.value); setHits(null); setMessage(""); clearError()
          }} />
      </div>
      <button className="reader-button reader-button-primary" disabled={!value || loading || busy}>
        {loading ? "搜索中…" : link ? busy ? "添加中…" : action : "搜索"}
      </button>
    </div>
    <p>{forum ? "订阅玩家讨论帖，查看摘要和回复数。打开原帖可读完整回复。" : steam ? "追踪游戏公告和国区价格变化。首次记录当前售价。" : "追踪模型和数据集的提交，或关注作者和组织发布的新模型。"}</p>
    {(message || error) && <p role="alert" className="reader-add-source-error">{message || error}</p>}
    {hits && !results?.length && <p role="status">{steam
      ? "未找到游戏，试试 Steam 商店显示的名称或英文原名。"
      : "未找到匹配结果，试试其他名称或直接粘贴链接。"}</p>}
    {results && results.length > 0 && <div className="tracking-results">
      {results.map(hit => <div key={hit.url}>
        {hit.image && <img alt="" referrerPolicy="no-referrer" src={hit.image} onError={e => e.currentTarget.hidden = true} />}
        <div><strong>{hit.title}</strong><small>{hit.label}</small></div>
        <button type="button" className="reader-button" disabled={busy || subscribed.has(hit.url)}
          onClick={() => void follow(hit.url)}>
          {subscribed.has(hit.url) ? (forum ? "已订阅" : "已追踪") : pending === hit.url ? "添加中…" : action}
        </button>
      </div>)}
    </div>}
  </form>
}
