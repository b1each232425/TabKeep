import { useEffect, useRef, useState } from "react"
import { BookOpen, ChevronLeft, ChevronRight, Download, NotebookPen } from "lucide-react"
import type { NewsItem } from "../../src/types"
import { NewsApiError, request } from "./api"
import { SaveNews } from "./NewsLibrary"
import { ReaderDialog } from "./ReaderDialog"
import "./weekly.css"

export type ReadingProps = {
  onRead: (item: NewsItem) => void
  onUnauthorized: (error: unknown) => void
}

type ReportSource = { id: string; source: string; title: string; url: string | null }
type Entry = { day: string; title: string; summary: string; sources: ReportSource[] }
type Event = { section: "focus" | "projects" | "progress"; entries: Entry[] }
type Review = { title: string; start: string; end: string; days: string[]; events: Event[]; revision: string }
type Target = { label: string; key: string }
type ExportProps = Pick<ReadingProps, "onUnauthorized"> & {
  day: string; period: "day" | "week"; revision: string; title: string
}

const reportPath = "/news/daily/review"

export function BriefActions({ source, onRead, onUnauthorized }: ReadingProps & { source: ReportSource }) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])

  async function read() {
    const abort = new AbortController()
    controller.current = abort
    setPending(true)
    setError("")
    try {
      const result = await request<{ item: NewsItem | null }>("GET",
        "/news/daily/item/" + encodeURIComponent(source.id), undefined, { signal: abort.signal })
      if (abort.signal.aborted) return
      if (result.item) onRead(result.item)
      else setError("未找到正文，请查看原文。")
    } catch (err) {
      if (abort.signal.aborted) return
      if (err instanceof NewsApiError && err.status === 401) onUnauthorized(err)
      else setError("暂时无法读取正文，请重试。")
    } finally {
      setPending(false)
    }
  }

  return <div className="brief-actions">
    <button type="button" className="reader-link-button" title={"阅读正文 · " + source.title}
      onClick={() => void read()} disabled={pending}><BookOpen size={15} />{pending ? "读取中…" : "阅读正文"}</button>
    {source.url && <>
      <SaveNews id={source.id} kind="later" />
      <SaveNews id={source.id} kind="favorites" />
    </>}
    {error && <span role="alert">{error}</span>}
  </div>
}

function SaveDialog({ day, period, revision, title, onUnauthorized, close }: ExportProps & { close: () => void }) {
  const [targets, setTargets] = useState<Target[]>([])
  const [destination, setDestination] = useState("")
  const [pending, setPending] = useState(true)
  const [error, setError] = useState("")
  const [done, setDone] = useState("")
  useEffect(() => {
    const abort = new AbortController()
    request<Target[]>("GET", reportPath + "/notebooks", undefined, { signal: abort.signal })
      .then(rows => {
        if (abort.signal.aborted) return
        setTargets(rows)
        if (rows.length === 1) setDestination(rows[0].key)
      }).catch(err => {
        if (abort.signal.aborted) return
        if (err instanceof NewsApiError && err.status === 401) onUnauthorized(err)
        else setError(err instanceof NewsApiError ? err.message : "无法读取笔记位置，请稍后重试。")
      }).finally(() => { if (!abort.signal.aborted) setPending(false) })
    return () => abort.abort()
  }, [])

  async function save() {
    setError("")
    setPending(true)
    try {
      const result = await request<{ destination: string; duplicate: boolean }>("POST", reportPath + "/save",
        { day, period, revision, destination })
      setDone((result.duplicate ? "此版本已存在于 " : "已保存到 ") + result.destination)
    } catch (err) {
      if (err instanceof NewsApiError && err.status === 401) onUnauthorized(err)
      else setError(err instanceof NewsApiError ? err.message : "无法确认是否保存，请先检查笔记位置。")
    } finally {
      setPending(false)
    }
  }
  return <ReaderDialog compact title="保存到笔记" onClose={close} footer={<>
    <button type="button" className="reader-button reader-button-secondary" onClick={close}>{done ? "完成" : "关闭"}</button>
    {!done && <button type="button" className="reader-button reader-button-primary" disabled={!destination || pending}
      onClick={() => void save()}>{pending && destination ? "保存中…" : "确认保存"}</button>}
  </>}>
    <div className="brief-note-form">
      <strong>{title}</strong>
      {done ? <p role="status">{done}</p> : <>
        <p>保存精选事件、摘要和原文链接，不含网页监控。</p>
        {targets.length > 0 && <label>保存位置
          <select disabled={pending} value={destination} onChange={e => setDestination(e.target.value)}>
            <option value="">选择笔记位置</option>
            {targets.map(t => <option key={t.key} value={t.key}>{t.label}</option>)}
          </select>
        </label>}
        {pending && !destination && <span role="status">正在读取笔记位置…</span>}
        {error && <span role="alert">{error}</span>}
      </>}
    </div>
  </ReaderDialog>
}

export function ReportExport(props: ExportProps) {
  const [dialog, setDialog] = useState(false)
  const [error, setError] = useState("")
  const [pending, setPending] = useState(false)

  async function download() {
    setPending(true)
    setError("")
    try {
      const { day, period, revision } = props
      const response = await fetch(reportPath + "/markdown?" + new URLSearchParams({ day, period, revision }))
      if (response.status === 401) {
        props.onUnauthorized(new NewsApiError("请重新连接桌面端。", 401))
        return
      }
      if (!response.ok || !response.headers.get("Content-Type")?.includes("text/markdown"))
        throw new Error(response.status === 409 ? "报告已变化或暂无内容，请刷新后重试。" : "暂时无法导出，请重试。")
      const link = document.createElement("a")
      link.href = URL.createObjectURL(await response.blob())
      link.download = props.title + ".md"
      link.click()
      window.setTimeout(() => URL.revokeObjectURL(link.href), 1000)
    } catch (err) {
      setError(err instanceof Error && !(err instanceof TypeError) ? err.message : "暂时无法导出，请重试。")
    } finally {
      setPending(false)
    }
  }
  return <div className="brief-export">
    <button type="button" className="reader-link-button" disabled={pending} onClick={() => void download()}>
      <Download size={15} />{pending ? "导出中…" : "导出 Markdown"}
    </button>
    <button type="button" className="reader-link-button" onClick={() => setDialog(true)}>
      <NotebookPen size={15} />保存到笔记
    </button>
    {error && <span role="alert">{error}</span>}
    {dialog && <SaveDialog {...props} close={() => setDialog(false)} />}
  </div>
}

type WeeklyProps = ReadingProps & {
  day: string; yesterday: string; setDay: (day: string) => void; reloadVersion: number
  shift: (day: string, days: number) => string
  showDay: (day: string) => void
}

export function WeeklyReview({ day, setDay, shift, yesterday, reloadVersion, showDay, ...actions }: WeeklyProps) {
  const [data, setData] = useState<Review>()
  const [error, setError] = useState("")
  const [version, setVersion] = useState(0)
  const start = shift(day, -((new Date(day + "T12:00:00").getDay() + 6) % 7))
  const end = shift(start, 6)
  const report = data?.start === start ? data : undefined
  useEffect(() => {
    const controller = new AbortController()
    setError("")
    setData(undefined)
    request<Review>("GET", reportPath + "?day=" + start, undefined, { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setData(result) })
      .catch(err => {
        if (controller.signal.aborted) return
        if (err instanceof NewsApiError && err.status === 401) actions.onUnauthorized(err)
        else setError("无法读取本周日报。")
      })
    return () => controller.abort()
  }, [start, reloadVersion, version])

  return <>
    <div className="weekly-toolbar">
      <div className="daily-date">
        <button type="button" className="reader-icon-button" aria-label="上一周" onClick={() => setDay(shift(start, -7))}>
          <ChevronLeft />
        </button>
        <label>选择周内日期 <input type="date" value={day} max={yesterday} min="0001-01-02"
          onChange={event => { if (event.target.value && event.target.validity.valid) setDay(event.target.value) }} /></label>
        <button type="button" className="reader-icon-button" aria-label="下一周" disabled={end >= yesterday}
          onClick={() => setDay(shift(start, 7))}><ChevronRight /></button>
      </div>
      {report && !!report.events.length && <ReportExport key={report.revision} day={start} period="week"
        title={report.title} revision={report.revision} onUnauthorized={actions.onUnauthorized} />}
    </div>
    {error && <div role="alert">{error} <button className="reader-link-button" onClick={() => setVersion(v => v + 1)}>重试</button></div>}
    {!report && !error && <p role="status">正在整理已有日报…</p>}
    {report && <>
      <h2>{start} 至 {end}<span>已收录 {report.days.length}/7 天日报</span></h2>
      <div className="weekly-days">
        {Array.from({ length: 7 }, (_, index) => {
          const date = shift(start, index)
          const available = report.days.includes(date)
          return <button key={date} type="button" disabled={date > yesterday} data-has-report={available}
            onClick={() => showDay(date)} aria-label={"查看 " + date + " 日报"}>
            {date.slice(5).replace("-", "/")}<span>{available ? "查看日报" : date > yesterday ? "未到期" : "暂无日报"}</span>
          </button>
        })}
      </div>
      {!report.events.length && <div className="daily-empty">
        <h2>这一周没有可回顾的事件</h2><p>可以选择其他周，或点击上方日期查看并生成日报。</p>
      </div>}
      {(["progress", "focus", "projects"] as const).map(section => {
        const groups = report.events.filter(group => group.section === section)
        return groups.length > 0 && <section key={section} className="daily-section">
          <h2>{{ progress: "持续进展", focus: "重点事件", projects: "动态追踪" }[section]}<span>{groups.length} 条</span></h2>
          {groups.map(group => {
            const latest = group.entries[group.entries.length - 1]
            return <article key={latest.day + latest.sources[0].id}>
              <h3>{latest.title}</h3>
              {group.entries.map(entry => <div className="weekly-step" key={entry.day + entry.sources[0].id}>
                <div className="daily-meta">
                  <time dateTime={entry.day}>{entry.day.slice(5).replace("-", "/")}</time>
                  {group.entries.length > 1 && <strong>{entry.title}</strong>}
                </div>
                {entry.summary && entry.title !== entry.summary && <p>{entry.summary}</p>}
                <div className="daily-sources">
                  {entry.sources.map(s => s.url ? <a key={s.id} title={s.title} href={s.url} target="_blank" rel="noreferrer">
                    {s.source} · 原文</a> : <span key={s.id}>{s.source}</span>)}
                </div>
              </div>)}
              <BriefActions source={latest.sources[0]} {...actions} />
            </article>
          })}
        </section>
      })}
      <p className="daily-note">仅整理已有日报，合并重复报道和有依据的后续进展，不含网页监控。</p>
    </>}
  </>
}
