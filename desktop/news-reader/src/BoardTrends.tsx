import { useEffect, useRef, useState } from "react"
import { ArrowUpRight, ChartColumn, Search } from "lucide-react"
import { NewsApiError, request } from "./api"
import { ReaderDialog } from "./ReaderDialog"

export type BoardFocus = { platform: string; id: string; updated: number }
export type BoardSearch = (query: string, analyze: boolean) => void

type Trend = { platform: string; title: string; url: string; updated: number; ranks: (number | null)[] }
type Topic = { title: string; platforms: Trend[] }
type Comparison = { days: string[]; recordedPlatforms: number; topics: Topic[] }
type TrendsProps = {
  platforms: { id: string; title: string }[]
  focus?: BoardFocus
  day: string
  onSearch?: BoardSearch
  onError: (error: unknown) => void
  onClose: () => void
}

export function TopicSearchActions({ title, onSearch, compact }: {
  title: string; onSearch?: BoardSearch; compact?: boolean
}) {
  const query = Array.from(title.trim().replace(/^#([^#]+)#$/, "$1")).slice(0, 160).join("").trim()
  if (!onSearch || !query) return null
  return <span className={compact ? "board-quick-search" : "board-search-actions"}>
    <button type="button" aria-label={"跨平台搜索 " + title} title="跨平台搜索"
      onClick={() => onSearch(query, false)}>
      <Search size={15} aria-hidden="true"/>{!compact && "跨平台搜索"}
    </button>
    <button type="button" aria-label={"舆情分析 " + title} title="搜索并查看舆情分析"
      onClick={() => onSearch(query, true)}>
      <ChartColumn size={15} aria-hidden="true"/>{!compact && "舆情分析"}
    </button>
  </span>
}

function History({ topic, days, labels }: { topic: Topic; days: string[]; labels: Map<string, string> }) {
  return <div className="board-history" tabIndex={0} role="region" aria-label="每日排名">
    <table>
      <thead><tr><th scope="col">日期</th>
        {topic.platforms.map(row => <th scope="col" key={row.platform}>{labels.get(row.platform)}</th>)}
      </tr></thead>
      <tbody>{days.map((day, i) => <tr key={day}>
        <th scope="row"><time dateTime={day}>{day.slice(5)}</time></th>
        {topic.platforms.map(row => {
          const rank = row.ranks[i]
          return <td key={row.platform}>{rank == null ? "无记录" : rank === 0 ? "未上榜" : <strong>第 {rank} 名</strong>}</td>
        })}
      </tr>)}</tbody>
    </table>
  </div>
}

export function BoardTrends({ platforms, focus, day, onSearch, onError, onClose }: TrendsProps) {
  const [data, setData] = useState<Comparison>()
  const [error, setError] = useState("")
  const [version, setVersion] = useState(0)
  const handleError = useRef(onError)
  handleError.current = onError
  const ids = platforms.map(platform => platform.id).join(",")
  const labels = new Map(platforms.map(platform => [platform.id, platform.title]))

  useEffect(() => {
    const controller = new AbortController()
    setError("")
    setData(undefined)
    void request<Comparison>("POST", "/news/chart-trends", {
      platforms: ids.split(","), day: day || undefined, focus,
    }, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setData(result)
    }).catch(reason => {
      if (controller.signal.aborted) return
      if (reason instanceof NewsApiError && reason.status === 401) handleError.current(reason)
      setError(reason instanceof NewsApiError ? reason.message : "加载热点记录失败，请重试。")
    })
    return () => controller.abort()
  }, [ids, day, focus, version])

  const search: BoardSearch | undefined = onSearch && ((query, analyze) => {
    onClose()
    onSearch(query, analyze)
  })
  return <ReaderDialog title={focus ? "排名走势" : "跨平台热点"} onClose={onClose}>
    <div className="board-compare">
      {error && <div role="alert">{error} <button type="button" onClick={() => setVersion(version + 1)}>重试</button></div>}
      {!data && !error && <p role="status">正在读取榜单记录…</p>}
      {data && <>
        <p className="board-coverage">{data.days[data.days.length - 1]} · 已选 {platforms.length} 个平台，当天有 {data.recordedPlatforms} 个平台的记录</p>
        {!data.topics.length ? <div className="board-empty-trends">
          <p>{data.recordedPlatforms < 2 ? "当天记录不足两个平台，暂时无法比较。" : "当天没有两个及以上平台同时上榜的同题热点。"}</p>
          <button type="button" onClick={() => setVersion(version + 1)}>重新查看</button>
        </div> : <p className="board-compare-note">
          仅合并标题一致的热点，名次取自各平台当天最后保存的榜单。
          {focus && "当前热点以打开时的榜单为准，表格还列出此前上过榜的平台。"}
        </p>}
        {data.topics.map(topic => <article key={topic.title} className="board-shared-topic">
          <h3>{topic.title}</h3>
          <div className="board-topic-ranks">{topic.platforms.filter(row => row.ranks[row.ranks.length - 1]).map(row =>
            <a key={row.platform} href={row.url} target="_blank" rel="noopener noreferrer"
              title={row.title + " · " + new Date(row.updated * 1000).toLocaleString("zh-CN")}>
              {labels.get(row.platform)} <strong>第 {row.ranks[row.ranks.length - 1]} 名</strong>
              <ArrowUpRight size={14} aria-hidden="true" />
            </a>)}
          </div>
          <TopicSearchActions title={topic.title} onSearch={search} />
          {focus ? <History topic={topic} days={data.days} labels={labels} /> :
            <details>
              <summary>近 7 天排名</summary>
              <History topic={topic} days={data.days} labels={labels} />
            </details>}
        </article>)}
        {!!data.topics.length && <p className="board-compare-note">“无记录”表示当天没有保存榜单，“未上榜”表示当天最后保存的榜单中没有这条热点。</p>}
      </>}
    </div>
  </ReaderDialog>
}
