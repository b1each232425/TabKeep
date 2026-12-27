import { useEffect, useRef, useState } from "react"
import { ArrowUpRight, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Clock3, RefreshCw, ThumbsDown, ThumbsUp } from "lucide-react"
import { Popover } from "../../src/components/controls"
import { Skeleton } from "../../src/components/data"
import { NewsApiError, recordArticleFeedback, recordOriginalOpened, request } from "./api"
import "./daily.css"
import { useRecommendationViews } from "./useRecommendationViews"
import { BriefActions, ReportExport, WeeklyReview, type ReadingProps } from "./WeeklyReview"

type Story = {
  id: string
  section: "focus" | "projects" | "monitors"
  title: string
  source: string
  url: string | null
  summary: string
  reason: string | null
  interestTopic?: string
  otherSources: string[]
  feedback?: "like" | null
  related?: { day: string; title: string; url: string } | null
}
type Insight = {
  previous?: Story["related"]
  headline: string
  text: string
  attribution: string
  references: number[]
}
type Brief = {
  diagnostics?: { crossDayRepeats?: number }
  day: string
  stories: Story[]
  insights: Insight[]
  generated: boolean
}
type Edition = {
  day: string
  time: string
  savedAt: string | null
  brief: Brief | null
  generating: boolean
  modelFailed: boolean
  modelAvailable: boolean
}

function localDay(date = new Date()) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-")
}

function shift(day: string, amount: number) {
  const date = new Date(day + "T12:00:00")
  date.setDate(date.getDate() + amount)
  return localDay(date)
}

type BriefItem = { sources: Story[]; insight?: Insight }

function groupStories(entries: Story[], insights: Insight[]) {
  const byStory = new Map<string, BriefItem>()
  for (const insight of insights) {
    const sources = [...new Set(insight.references.map(ref => entries[ref - 1]))]
      .filter(s => s && s.section !== "monitors")
    if (!sources.length || sources.some(s => byStory.has(s.id))) continue
    const item = { insight, sources }
    for (const s of sources) byStory.set(s.id, item)
  }

  // 按最早入选的位置展示事件，引用顺序仍由模型决定，反馈指向主要报道。
  const sections: Record<Story["section"], BriefItem[]> = { focus: [], projects: [], monitors: [] }
  const shown = new Set<BriefItem>()
  for (const story of entries) {
    const item = byStory.get(story.id) ?? { sources: [story] }
    if (shown.has(item)) continue
    shown.add(item)
    const section = item.sources.some(s => s.section === "focus") ? "focus" : story.section
    sections[section].push(item)
  }
  return sections
}

function StoryList({ title, items, revision, ...feedback }: FeedbackProps & {
  title: string; items: BriefItem[]; revision: string
}) {
  if (!items.length) return null
  return <section className="daily-section" aria-label={title}>
    <h2>{title}<span>{items.length} 条</span></h2>
    {items.map(item => <BriefArticle key={revision + item.sources[0].id} {...item} {...feedback} />)}
  </section>
}

type FeedbackProps = ReadingProps & {
  onFeedback: () => void
}

function BriefArticle({ insight, sources, onFeedback, onUnauthorized, onRead }: FeedbackProps & BriefItem) {
  const primary = sources[0]
  const related = insight?.previous ?? sources.find(s => s.related)?.related
  const reason = sources.find(s => s.reason)?.reason
  const [feedback, setFeedback] = useState<"like" | "not_interested" | null>(primary.feedback ?? null)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)

  async function submit(next: typeof feedback) {
    if (saving) return
    setSaving(true)
    setFailed(false)
    try {
      const result = await recordArticleFeedback(primary.id, next ?? "clear_feedback")
      if (!result.accepted) throw new Error()
      setFeedback(next)
      onFeedback()
    } catch (err) {
      if (err instanceof NewsApiError && err.status === 401) onUnauthorized(err)
      else setFailed(true)
    } finally {
      setSaving(false)
    }
  }

  const headline = insight?.headline || primary.title
  const summary = insight?.text || primary.summary
  const multiple = sources.length > 1
  const showFeedback = primary.section === "focus"
  return <article data-rec-id={primary.section === "focus" ? primary.id : undefined} data-rec-topic={primary.interestTopic || undefined}>
    <div className="daily-meta">
      {insight?.previous && <span>新进展</span>}
      <span>{multiple ? insight?.attribution || "多来源报道" : primary.source}</span>
      {!multiple && insight?.attribution && <span>{insight.attribution}</span>}
      {primary.otherSources.length > 0 && <span>另见 {primary.otherSources.join("、")}</span>}
      {showFeedback && reason && <span>{reason}</span>}
    </div>
    <h3>{primary.url ? (
      <a href={primary.url} target="_blank" rel="noreferrer" title={primary.title} onClick={() => {
        if (primary.section !== "monitors") void recordOriginalOpened(primary.id).catch(() => {})
      }}>{headline}<ArrowUpRight aria-hidden="true" /></a>
    ) : headline}</h3>
    {summary && summary !== headline && <p>{summary}</p>}
    {related && <a className="daily-related" href={related.url} target="_blank" rel="noreferrer">
      此前报道 · {related.day.slice(5).replace("-", "/")}　{related.title}<ArrowUpRight aria-hidden="true" />
    </a>}
    {primary.section !== "monitors" && <footer className="daily-event-footer">
      <BriefActions source={primary} onRead={onRead} onUnauthorized={onUnauthorized} />
      <div className="daily-sources">
        {multiple && sources.map((s, i) => s.url ? (
          <a key={s.id} href={s.url} title={s.title} target="_blank" rel="noreferrer"
            aria-label={"查看原文 · " + s.title} onClick={() => void recordOriginalOpened(s.id).catch(() => {})}>
            {s.source}{sources.some(other => other !== s && other.source === s.source) && " " + (i + 1)}
            <ArrowUpRight aria-hidden="true" />
          </a>
        ) : <span key={s.id}>{s.source} · {s.title}</span>)}
      </div>
      {showFeedback && <div className="daily-feedback" aria-live="polite">
        {failed && <span role="alert">反馈未保存，请重试</span>}
        {feedback === "not_interested" ? <>
          已减少此类推荐
          <button type="button" disabled={saving} onClick={() => void submit(null)}>撤销</button>
        </> : <>
          <button type="button" disabled={saving} aria-pressed={feedback === "like"} title={"标记主要报道有用 · " + primary.title}
            onClick={() => void submit(feedback ? null : "like")}>
            <ThumbsUp aria-hidden="true" />有用
          </button>
          <button type="button" disabled={saving} title={"减少类似推荐 · " + primary.title}
            onClick={() => void submit("not_interested")}>
            <ThumbsDown aria-hidden="true" />不感兴趣
          </button>
        </>}
      </div>}
    </footer>}
  </article>
}

function DailyTimePicker({ time, close, save, disabled }: {
  time: string; close: () => void; save: (value: string) => void; disabled: boolean
}) {
  const [parts, setParts] = useState(() => time.split(":"))
  const valid = parts.every((part, i) => part !== "" && Number(part) < (i ? 60 : 24))
  const value = parts.map(part => part.padStart(2, "0")).join(":")
  function change(index: number, text: string) {
    setParts(old => old.map((part, i) => i === index ? text : part))
  }
  return <form className="daily-clock" onSubmit={event => {
    event.preventDefault()
    if (!valid || disabled) return
    close()
    if (value !== time) save(value)
  }}>
    <div className="daily-clock-fields">
      {["小时", "分钟"].map((label, i) => {
        const count = i ? 60 : 24
        const step = (delta: number) => change(i, String((Number(parts[i]) + delta + count) % count).padStart(2, "0"))
        return <div key={label}>
          <button type="button" aria-label={"增加" + label} onClick={() => step(1)}><ChevronUp size={16}/></button>
          <input aria-label={label} inputMode="numeric" maxLength={2} value={parts[i]}
            aria-invalid={parts[i] === "" || Number(parts[i]) >= count}
            onFocus={e => e.target.select()}
            onBlur={() => { if (parts[i]) change(i, parts[i].padStart(2, "0")) }}
            onChange={e => { if (/^\d*$/.test(e.target.value)) change(i, e.target.value) }}
            onKeyDown={e => {
              if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                e.preventDefault()
                step(e.key === "ArrowUp" ? 1 : -1)
              }
            }} />
          <button type="button" aria-label={"减少" + label} onClick={() => step(-1)}><ChevronDown size={16}/></button>
        </div>
      })}
    </div>
    {!valid && <small role="alert">小时为 00–23，分钟为 00–59</small>}
    <div className="daily-clock-presets">
      {["07:00", "08:00", "09:00", "12:00"].map(t => <button type="button" key={t}
        aria-pressed={valid && t === value} onClick={() => setParts(t.split(":"))}>{t}</button>)}
    </div>
    <div className="daily-clock-actions">
      <button type="button" onClick={close}>取消</button>
      <button type="submit" className="reader-button reader-button-primary" disabled={!valid || disabled}>确定</button>
    </div>
  </form>
}

export function DailyBriefPanel({ reloadVersion, onUnauthorized, onManageInterests, onFeedback, onRead }: FeedbackProps & {
  onManageInterests: () => void
  reloadVersion: number
}) {
  const [day, setDay] = useState(() => shift(localDay(), -1))
  const [weekly, setWeekly] = useState(false)
  const [report, setReport] = useState<Edition | null>(null)
  const [savingTime, setSavingTime] = useState(false)
  const [error, setError] = useState("")
  const [pending, setPending] = useState<"read" | "generate" | null>("read")
  const version = useRef(0)
  const panel = useRef<HTMLElement>(null)
  const yesterday = shift(localDay(), -1)
  const edition = report?.day === day ? report : null
  const current = edition?.brief
  const generating = pending === "generate" || edition?.generating
  useRecommendationViews(panel, "daily", !weekly && day === yesterday && !!current, current)

  async function saveTime(time: string) {
    setSavingTime(true)
    setError("")
    try {
      const result = await request<{ time: string }>("POST", "/news/daily/schedule", { time })
      setReport(old => old && { ...old, time: result.time })
    } catch (err) {
      if (err instanceof NewsApiError && err.status === 401) onUnauthorized(err)
      else setError("未能保存生成时间，请重试。")
    } finally {
      setSavingTime(false)
    }
  }

  async function load(generate = false) {
    const token = ++version.current
    setPending(generate ? "generate" : "read")
    setError("")
    try {
      const result = await request<Edition>(generate ? "POST" : "GET", "/news/daily/edition?day=" + day)
      if (token === version.current) setReport(result)
    } catch (err) {
      if (token !== version.current) return
      if (err instanceof NewsApiError && err.status === 401) onUnauthorized(err)
      else setError(err instanceof NewsApiError ? err.message : "无法读取日报，请检查 TabKeep 是否正在运行")
    } finally {
      if (token === version.current) setPending(null)
    }
  }

  useEffect(() => {
    if (weekly) return
    void load()
    return () => { version.current++ }
  }, [day, reloadVersion, weekly])

  useEffect(() => { panel.current?.scrollTo(0, 0) }, [day, weekly])

  // 已归档的日报无需轮询。仅在等待定时任务或另一处正在生成时检查结果。
  useEffect(() => {
    if (weekly || pending || savingTime) return
    if (error && (!current || edition?.generating) && day === yesterday) {
      const retry = window.setTimeout(() => void load(), 30000)
      return () => window.clearTimeout(retry)
    }
    if (!edition || error) return
    if (!edition.generating && (current || day !== yesterday)) return
    const untilDue = new Date(localDay() + "T" + edition.time).getTime() - Date.now()
    const delay = edition.generating ? 3000 : Math.max(15000, untilDue)
    const timer = window.setTimeout(() => void load(), delay)
    return () => window.clearTimeout(timer)
  }, [edition, pending, savingTime, error, day, yesterday, weekly])

  const entries = current?.stories ?? []
  const { focus, projects, monitors } = groupStories(entries, current?.insights ?? [])
  const columns = focus.length > 0 && projects.length + monitors.length > 0
  const listProps = { revision: edition?.savedAt ?? "", onFeedback, onUnauthorized, onRead }

  return <section className="daily-panel" ref={panel} aria-label="智能日报">
    <div className={!weekly && columns ? "daily-inner" : "daily-inner daily-single"}>
      <header className="daily-header">
        <h1>智能日报</h1>
        <div className="brief-period">
          <button type="button" aria-pressed={!weekly} onClick={() => setWeekly(false)}>日报</button>
          <button type="button" aria-pressed={weekly} onClick={() => setWeekly(true)}>每周回顾</button>
        </div>
        <button type="button" className="reader-button reader-button-secondary" aria-haspopup="dialog"
          onClick={onManageInterests}>管理兴趣</button>
        {!weekly && <>
        <div className="daily-date">
          <button type="button" className="reader-icon-button" aria-label="前一天" title="前一天" onClick={() => setDay(shift(day, -1))}><ChevronLeft /></button>
          <input type="date" aria-label="日报日期" value={day} max={yesterday} onChange={event => {
            if (event.target.value && event.target.validity.valid) setDay(event.target.value)
          }} />
          <button type="button" className="reader-icon-button" aria-label="后一天" title="后一天" disabled={day >= yesterday} onClick={() => setDay(shift(day, 1))}><ChevronRight /></button>
          {day !== yesterday && <button type="button" className="reader-button reader-button-secondary" onClick={() => setDay(yesterday)}>昨天</button>}
        </div>
        <button type="button" className="reader-button reader-button-secondary" disabled={!!pending || generating || savingTime}
          onClick={() => void load(!!edition)}>
          <RefreshCw className={generating ? "reader-spin" : ""} />
          {generating ? "生成中…" : current ? "重新生成" : edition ? "生成日报" : "重新读取"}
        </button>
        </>}
      </header>
      {weekly ? <WeeklyReview day={day} setDay={setDay} shift={shift} yesterday={yesterday} reloadVersion={reloadVersion}
        onRead={onRead} onUnauthorized={onUnauthorized} showDay={date => { setDay(date); setWeekly(false) }} /> : <>
      {report && <div className="daily-intro">
        <div className="daily-schedule">每天
          <Popover label={"日报生成时间 " + report.time} disabled={savingTime || !!pending}
            button={<><Clock3 size={15} />{savingTime ? "保存中…" : report.time}<ChevronDown size={14} /></>}>
            {close => <DailyTimePicker time={report.time} close={close} save={saveTime} disabled={savingTime || !!pending} />}
          </Popover>
          生成前一天的日报
        </div>
        {edition?.savedAt && <span>生成于 {new Date(edition.savedAt).toLocaleString("zh-CN", { hour12: false })}</span>}
        {edition?.savedAt && (focus.length > 0 || projects.length > 0) && <ReportExport
          key={edition.savedAt} day={day} period="day" title={"智能日报 " + day}
          revision={edition.savedAt} onUnauthorized={onUnauthorized} />}
      </div>}
      {error && <div className="reader-notice reader-notice-error" role="alert">{error}</div>}
      {!edition && pending && <Skeleton rows={5} label="正在读取日报" />}
      {generating && <div className="daily-intro" role="status">
        {current ? "正在重新生成，你可以继续阅读原来的日报。" : "正在生成日报…"}
      </div>}
      {edition && !current && !generating && <div className="daily-empty">
        <h2>{day === yesterday ? "等待自动生成" : "这一天还没有日报"}</h2>
        <p>{day !== yesterday ? "点击「生成日报」即可整理这一天收录的资讯。"
          : Date.now() < new Date(localDay() + "T" + edition.time).getTime()
            ? "今天 " + edition.time + " 自动生成，也可以提前生成。"
            : "已过定时时间，系统会自动补生成，完成后会在这里显示。"}</p>
      </div>}
      {current && (entries.length ? <>
        {edition?.modelFailed && <div className="daily-intro" role="status">
          模型暂时不可用，已保留本地精选。可稍后重新生成。
        </div>}
        <div className={columns ? "daily-grid" : undefined}>
          <StoryList title={day === yesterday ? "昨日精选" : "当日精选"} items={focus} {...listProps} />
          {(projects.length > 0 || monitors.length > 0) && <aside>
            <StoryList title="动态追踪" items={projects} {...listProps} />
            <StoryList title="网页监控" items={monitors} {...listProps} />
          </aside>}
        </div>
        <p className="daily-note">按本机日期精选当天收录的资讯。早期记录优先按发布日期整理，仓库动态按事件日期整理。</p>
      </> : <div className="daily-empty">
        <h2>当天没有可入选的资讯</h2>
        <p>{current.diagnostics?.crossDayRepeats ? "此前已报道的内容已跳过。可以查看前一天的日报。" : "可以查看其他日期。"}</p>
        <button type="button" className="reader-button reader-button-secondary" onClick={() => setDay(shift(day, -1))}>查看前一天</button>
      </div>)}
      {edition?.modelAvailable && <p className="daily-note">生成时会将候选资讯的标题、摘要和正文节选发给模型。核对新进展时可能一并发送前三天的相关简报，不含网页监控。</p>}
      </>}
    </div>
  </section>
}
