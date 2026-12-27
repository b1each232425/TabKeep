import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react"
import { AlertCircle, List, RefreshCw } from "lucide-react"
import type { NewsItem, NewsSource } from "../../src/types"
import { lastNewsReading, saveNewsReading } from "./api"
import { ReaderDialog } from "./ReaderDialog"
import "./reading.css"

type Position = { detail: number; itemId?: string }

export function useReadingPosition(
  panel: RefObject<HTMLElement | null>, active: boolean, item: NewsItem | null, position: Position,
  selected: boolean, saved: (item: NewsItem, progress: number) => void, failed: () => void,
) {
  const [last, setLast] = useState<NewsItem | null>(null)
  const current = useRef(item)
  useLayoutEffect(() => { current.current = item }, [item])
  const [saving, setSaving] = useState(0)
  const writes = useRef(Promise.resolve())
  const updated = useRef(false)
  const flushCurrent = useRef<(() => void) | null>(null)
  const handlers = useRef({ saved, failed })
  useLayoutEffect(() => { handlers.current = { saved, failed } })

  useEffect(() => {
    if (!active) return
    let stopped = false
    void lastNewsReading().then(result => {
      if (!stopped && !updated.current) setLast(result.item)
    }).catch(() => undefined)
    return () => { stopped = true }
  }, [active])

  function save(article: NewsItem, progress: number) {
    updated.current = true
    if (!article.isRead) setSaving(count => count + 1)
    // 切换文章时按阅读次序写入，迟到的请求不能覆盖更新的位置。
    writes.current = writes.current.then(async () => {
      try {
        const result = await saveNewsReading(article.id, progress)
        handlers.current.saved(article, result.readingProgress)
        setLast({ ...(current.current?.id === article.id ? current.current : article), ...result })
      } catch {
        handlers.current.failed()
      } finally {
        if (!article.isRead) setSaving(count => count - 1)
      }
    })
  }

  useLayoutEffect(() => {
    const element = panel.current
    if (!element || !item) return
    const article = item
    const range = () => Math.max(0, element.scrollHeight - element.clientHeight)
    const sameItem = position.itemId === article.id
    const progress = selected && article.readingProgress !== 1 ? article.readingProgress ?? 0 : 0
    element.scrollTop = sameItem && (!selected || position.detail || !progress)
      ? position.detail : progress * range()
    position.itemId = article.id
    position.detail = element.scrollTop
    let timer: number | undefined
    let pending: number | undefined
    function flush() {
      window.clearTimeout(timer)
      if (pending === undefined) return
      save(current.current?.id === article.id ? current.current : article, pending)
      pending = undefined
    }
    function scroll() {
      if (!element || element.scrollTop === position.detail) return
      position.detail = element.scrollTop
      if (!range() || article.sourceType === "web_monitor") return
      pending = position.detail >= range() - 1 ? 1 : Math.max(0, position.detail / range())
      window.clearTimeout(timer)
      timer = window.setTimeout(flush, 500)
    }
    flushCurrent.current = flush
    element.addEventListener("scroll", scroll)
    window.addEventListener("pagehide", flush)
    return () => {
      flushCurrent.current = null
      element.removeEventListener("scroll", scroll)
      window.removeEventListener("pagehide", flush)
      flush()
    }
  }, [panel, item?.id, selected, position])

  return {
    last, saving: saving > 0,
    open(article: NewsItem) {
      // 先提交上一条的滚动位置，避免切换后把上一条错记为最近阅读。
      flushCurrent.current?.()
      if (article.sourceType === "web_monitor") return
      if (article.id === item?.id && (selected || position.detail > 0) && article.isRead) return
      const element = panel.current
      const progress = element && article.id === position.itemId && position.detail > 0
        ? Math.min(1, position.detail / Math.max(1, element.scrollHeight - element.clientHeight))
        : article.readingProgress ?? 0
      save(article, progress)
    },
  }
}

// 保留正文原有段落，只有明确的小标题才改用标题样式。没有标题时以段落开头定位。
function outline(text: string) {
  const han = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0
  const words = text.match(/[\p{Script=Latin}\p{N}]+/gu)?.length ?? 0
  const minutes = Math.max(1, Math.ceil(han / 400 + words / 220))
  // 长篇纯文本常被压成一行，优先在句末分段，不在词语中间截断。
  const lines = text.split(/\r?\n/).flatMap(line => {
    if (line.length < 900) return [line]
    const parts: string[] = []
    let start = 0
    for (const match of line.matchAll(/[。！？]|[.!?](?=\s)/g)) {
      const end = match.index! + 1
      if (end - start < 560 || line.length - end < 120) continue
      parts.push(line.slice(start, end))
      start = end
    }
    return [...parts, line.slice(start)]
  })
  const sections = lines.map(line => {
    const value = line.trim()
    const heading = value.length <= 64 && /^(?:#{1,6}\s+\S|第[一二三四五六七八九十百\d]+(?:[节章篇]|部分)|[一二三四五六七八九十]+、|\d{1,2}[.、]\s+\S)/.test(value)
    return { heading, label: heading ? value.replace(/^#{1,6}\s+/, "") : value }
  })
  let links = sections.flatMap((section, i) => section.heading ? [i] : [])
  if (minutes < 3) links = []
  else if (links.length < 2) {
    let distance = 0
    links = []
    sections.forEach(({ label }, i) => {
      if (!label || (links.length && distance < 550)) {
        distance += label.length
        return
      }
      links.push(i)
      distance = label.length
    })
  }
  return { sections, links, minutes }
}

export function ArticleBody({ text }: { text: string }) {
  const { sections, links, minutes } = useMemo(() => outline(text), [text])
  const body = useRef<HTMLDivElement>(null)
  return <>
    <div className="reading-guide">
      <span>约 {minutes} 分钟读完</span>
      {links.length >= 2 && <details>
        <summary><List aria-hidden="true" size={15} />文章目录</summary>
        <nav aria-label="文章目录">{links.map(i =>
          <button type="button" key={i} onClick={() => {
            const target = body.current?.children[i] as HTMLElement | undefined
            target?.focus({ preventScroll: true })
            target?.scrollIntoView({ block: "start" })
          }}>{sections[i].label.slice(0, 42)}{sections[i].label.length > 42 ? "…" : ""}</button>,
        )}</nav>
      </details>}
    </div>
    <div className="reader-item-content reading-body" ref={body}>
      {sections.map(({ heading, label }, i) => heading
        ? <h3 key={i} tabIndex={-1}>{label}</h3>
        : <p key={i} tabIndex={-1}>{label}</p>)}
    </div>
  </>
}

type FailuresProps = {
  sources: NewsSource[]
  busy: boolean
  retry: (source: NewsSource) => Promise<void>
  select: (source: NewsSource) => void
  format: (value: string) => string
}

export function SourceFailures({ sources, busy, retry, select, format }: FailuresProps) {
  const [open, setOpen] = useState(false)
  const failures = sources.filter(source => source.isActive && !source.refreshPaused && source.sourceType !== "web_monitor"
    && source.lastError && source.lastCheckedAt
    && Date.parse(source.lastCheckedAt) - Date.parse(source.lastSuccessAt || source.createdAt) >= 7 * 86400000)
  return <>
    {!!failures.length && <button type="button" className="reader-source-row reading-failures"
      aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <AlertCircle aria-hidden="true" /><span className="reader-source-name">订阅异常</span>
      <span className="reader-source-count">{failures.length}</span>
    </button>}
    {open && <ReaderDialog title="订阅异常" onClose={() => setOpen(false)}>
      <div className="reading-failure-list">
        <p>{failures.length ? "上次检查失败，且截至检查时已至少 7 天未成功更新的订阅源。" : "当前没有长期更新失败的订阅源。"}</p>
        {failures.map(source => <section key={source.id}>
          <button type="button" onClick={() => { setOpen(false); select(source) }}>{source.title}</button>
          <button className="reader-button reader-button-secondary" type="button" disabled={busy}
            aria-label={"重试 " + source.title} onClick={() => void retry(source)}>
            <RefreshCw aria-hidden="true" size={14} />重试
          </button>
          <small>最近检查 {format(source.lastCheckedAt!)} · {source.lastSuccessAt ? "上次成功 " + format(source.lastSuccessAt) : "尚未成功更新"}</small>
          <p>{source.lastError}</p>
        </section>)}
      </div>
    </ReaderDialog>}
  </>
}
