import { useState } from "react"
import { Pause, Play, RefreshCw, Search } from "lucide-react"
import type { NewsSource, NewsRefreshAllResponse } from "../../src/types"
import { isTracked } from "./tracking"
import { TrackingRules } from "./TrackingRules"
import { NewsApiError, request } from "./api"
import "./sourceManager.css"

type Props = {
  sources: NewsSource[]
  batch: string[]
  busy: boolean
  changed: () => void
  select: (source: NewsSource) => void
  format: (time: string) => string
  platform: (type: NewsSource["sourceType"]) => string
  onError: (error: unknown) => void
}

const intervals = [[0, "恢复默认频率"], [30, "每 30 分钟"], [60, "每小时"], [120, "每 2 小时"],
  [360, "每 6 小时"], [720, "每 12 小时"], [1440, "每天"], [4320, "每 3 天"], [10080, "每周"]] as const

function frequency(row: NewsSource): string {
  if (!row.refreshMinutes) return isTracked(row.sourceType) ? "每天" : "每小时"
  return intervals.find(([minutes]) => minutes === row.refreshMinutes)?.[1] ?? row.refreshMinutes + " 分钟"
}

function domain(row: NewsSource): string {
  try { return new URL(row.url).hostname } catch { return "" }
}

function NextCheck({ row, format }: { row: NewsSource; format: Props["format"] }) {
  const time = row.nextRetryAt || row.nextRefreshAt
  if (!row.lastError || row.refreshPaused || !time || !Number.isFinite(Date.parse(time))) return null
  const action = row.nextRetryAt ? "重试" : "刷新"
  const due = Date.parse(time) <= Date.now()
  return <small className="source-manager-next">
    {due ? "已到" + action + "时间" : "下次" + action} <time dateTime={time}>{format(time)}</time>
  </small>
}

export function SourceManager({ sources, batch, busy, changed, select, format, platform, onError }: Props) {
  const [query, setQuery] = useState("")
  const [type, setType] = useState("")
  const [filter, setFilter] = useState(batch.length ? "batch" : "all")
  const [marked, setMarked] = useState<string[]>([])
  const [pending, setPending] = useState("")
  const [message, setMessage] = useState("")
  const [error, setError] = useState("")
  const subscriptions = sources.filter(row => row.sourceType !== "web_monitor" && row.isActive)
  const keyword = query.trim().toLowerCase()
  const base = subscriptions.filter(row => (!type || row.sourceType === type) &&
    (!keyword || [row.title, domain(row), platform(row.sourceType)].some(value => value.toLowerCase().includes(keyword))))
  const failed = base.filter(row => row.lastError && !row.refreshPaused)
  const groups = [
    { id: "all", label: "全部", rows: base },
    ...(batch.length ? [{ id: "batch", label: "本次失败", rows: failed.filter(row => batch.includes(row.id)) }] : []),
    { id: "errors", label: "刷新失败", rows: failed },
    { id: "paused", label: "已暂停", rows: base.filter(row => row.refreshPaused) },
  ]
  const visible = (groups.find(group => group.id === filter) || groups[0]).rows
  const selected = visible.filter(row => marked.includes(row.id))
  const retryable = (selected.length ? selected : visible).filter(row => row.lastError && !row.refreshPaused)
  const all = !!visible.length && visible.length === selected.length
  const disabled = busy || !!pending
  function clear() {
    setMarked([])
    setError("")
    setMessage("")
  }
  async function apply(action: "pause" | "resume" | "retry" | "interval", minutes?: number) {
    const targets = action === "retry" ? retryable : action === "interval" ? selected :
      selected.filter(row => !!row.refreshPaused === (action === "resume"))
    if (disabled || !targets.length) return
    setMessage("")
    setError("")
    if (targets.length > 500) {
      setError("一次最多处理 500 个来源，请缩小筛选范围。")
      return
    }
    setPending(action)
    const sourceIds = targets.map(row => row.id)
    try {
      if (action === "retry") {
        const result = await request<NewsRefreshAllResponse>("POST", "/news/sources/retry", { sourceIds })
        const errors = result.items.filter(item => item.error).length
        setMessage("已重试 " + result.items.length + " 个来源，新增 " + result.newItems + " 条资讯" +
          (errors ? "，仍有 " + errors + " 个来源失败。" : "。"))
      } else {
        const update = action === "interval" ? { minutes } : { paused: action === "pause" }
        const result = await request<{ updated: number }>("POST", "/news/sources/schedule", { sourceIds, ...update })
        const label = action === "pause" ? "已暂停刷新" : action === "resume" ? "已恢复刷新" : "已更新刷新频率"
        setMessage(result.updated + " 个来源" + label + "。")
      }
      setMarked([])
      changed()
    } catch (reason) {
      if (reason instanceof NewsApiError && reason.status === 401) onError(reason)
      else setError(reason instanceof NewsApiError ? reason.message : "操作未完成，请检查本机服务后重试。")
    } finally {
      setPending("")
    }
  }

  return <section className="news-library source-manager" aria-label="管理订阅源">
    <header>
      <h2>管理订阅源<span>{subscriptions.length} 个来源</span></h2>
      <button type="button" className="reader-button reader-button-secondary" disabled={disabled || !retryable.length}
        onClick={() => void apply("retry")}>
        <RefreshCw aria-hidden="true" className={pending === "retry" ? "reader-spin" : ""} />
        {pending === "retry" ? "正在重试…" : (selected.length ? "重试选中失败项" : "仅重试失败项") + " (" + retryable.length + ")"}
      </button>
    </header>
    <div className="library-tools">
      {groups.map(group => <button type="button" key={group.id} aria-pressed={filter === group.id}
        onClick={() => { clear(); setFilter(group.id) }}>{group.label} {group.rows.length}</button>)}
      <select aria-label="筛选平台" value={type} onChange={e => { clear(); setType(e.target.value) }}>
        <option value="">全部平台</option>
        {[...new Set(subscriptions.map(row => row.sourceType))].map(id =>
          <option value={id} key={id}>{platform(id)}</option>)}
      </select>
      <label className="source-manager-search"><Search aria-hidden="true" size={16} />
        <input type="search" aria-label="搜索名称或域名" placeholder="搜索名称或域名" value={query}
          onChange={e => { clear(); setQuery(e.target.value) }} />
      </label>
    </div>
    <div className="source-manager-actions">
      <label><input type="checkbox" aria-label="选择筛选出的全部订阅源" checked={all}
        ref={el => { if (el) el.indeterminate = selected.length > 0 && !all }}
        disabled={disabled || !visible.length} onChange={() => setMarked(all ? [] : visible.map(row => row.id))}/>
        {selected.length ? "已选 " + selected.length + " 个" : "全选当前结果"}</label>
      <button type="button" onClick={() => void apply("pause")} disabled={disabled || !selected.some(row => !row.refreshPaused)}>
        <Pause size={14} aria-hidden="true"/>暂停刷新</button>
      <button type="button" onClick={() => void apply("resume")} disabled={disabled || !selected.some(row => row.refreshPaused)}>
        <Play size={14} aria-hidden="true"/>恢复刷新</button>
      <select aria-label="调整刷新频率" value="" disabled={disabled || !selected.length}
        onChange={e => void apply("interval", Number(e.target.value))}>
        <option value="" disabled>调整刷新频率</option>
        {intervals.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    </div>
    <div className="source-manager-message" role={error ? "alert" : "status"}>
      {error || message || (filter === "paused" ? "暂停期间保留文章，定时检查和全部刷新都会跳过这些来源。" :
        "暂停刷新会保留订阅和历史文章。网页监控请单独管理。")}
    </div>
    <div className="source-manager-list" aria-busy={disabled}>
      {visible.map(row => <article key={row.id} className="source-manager-row">
        <input type="checkbox" aria-label={"选择 " + row.title} checked={marked.includes(row.id)} disabled={disabled}
          onChange={e => setMarked(e.target.checked ? [...marked, row.id] : marked.filter(id => id !== row.id))} />
        <div className="source-manager-name">
          <button type="button" onClick={() => select(row)} title={row.title}>{row.title}</button>
          <small>{platform(row.sourceType)} · {domain(row)}</small>
        </div>
        <div className="source-manager-rate">{row.refreshPaused ? "已暂停" : frequency(row)}
          <small>{row.refreshPaused ? "恢复后" + frequency(row) : row.refreshMinutes ? "自定义频率" : "默认频率"}</small>
        </div>
        <div className="source-manager-dates">
          {row.lastSuccessAt ? "上次成功 " + format(row.lastSuccessAt) : "尚未成功更新"}
          {row.lastCheckedAt && row.lastCheckedAt !== row.lastSuccessAt && <small>最近检查 {format(row.lastCheckedAt)}</small>}
          <NextCheck row={row} format={format} />
        </div>
        <div className="source-manager-rule"><TrackingRules source={row} onSaved={changed} /></div>
        {row.lastError && <div className="source-manager-error">{row.lastError}</div>}
      </article>)}
      {!visible.length && <p>{busy ? "正在读取订阅源…" : filter === "batch" && !type && !keyword
        ? "本次失败的来源已恢复或暂停。" : !subscriptions.length ? "还没有订阅源。" : "没有符合条件的订阅源。"}</p>}
    </div>
  </section>
}
