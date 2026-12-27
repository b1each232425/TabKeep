import { useEffect, useId, useRef, useState, type RefObject } from "react"
import { ListFilter, X } from "lucide-react"
import { SearchBox } from "../../src/components/controls"
import type { NewsSource } from "../../src/types"
import { ReaderDialog } from "./ReaderDialog"
import "./feedTools.css"

type Filters = {
  sourceId: string
  dateFrom: string
  dateTo: string
  read: "all" | "unread" | "read"
}
const emptyFilters: Filters = { sourceId: "", dateFrom: "", dateTo: "", read: "all" }

function localDay(daysAgo: number) {
  const day = new Date()
  day.setDate(day.getDate() - daysAgo)
  return [day.getFullYear(), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0")].join("-")
}

export function useFeedFilters(scope: string, enabled: boolean) {
  const [value, setValue] = useState("")
  const [submitted, setSubmitted] = useState("")
  const [composing, setComposing] = useState(false)
  const [stored, setStored] = useState({ scope, filters: emptyFilters })
  const filters = !enabled ? emptyFilters : stored.scope === scope ? stored.filters : { ...stored.filters, sourceId: "" }
  const q = enabled && value.trim() ? submitted : ""
  const waiting = enabled && value.trim() !== q
  useEffect(() => {
    if (!enabled || composing) return
    const timer = window.setTimeout(() => setSubmitted(value.trim()), 260)
    return () => window.clearTimeout(timer)
  }, [enabled, composing, value])
  useEffect(() => {
    if (!enabled) setComposing(false)
    setStored(current => current.scope === scope ? current : { scope, filters: { ...current.filters, sourceId: "" } })
  }, [enabled, scope])
  function search(text: string) {
    setValue(text)
    if (!text.trim()) setSubmitted("")
  }
  function apply(next: Filters) {
    setStored({ scope, filters: next })
    setSubmitted(value.trim())
  }
  return {
    q, waiting, filters, value, search, apply, setComposing,
    submit: () => setSubmitted(value.trim()),
    reset: () => { search(""); setStored({ scope, filters: emptyFilters }) },
  }
}

type SearchProps = {
  search: ReturnType<typeof useFeedFilters>
  sources: NewsSource[]
  fixedSource?: NewsSource
  title: string
}

export function FeedSearch({ search, sources, fixedSource, title }: SearchProps) {
  const [draft, edit] = useState<Filters | null>(null)
  const formId = useId()
  const { filters, apply } = search
  const source = sources.find(row => row.id === filters.sourceId)
  const filtered = !!(filters.sourceId || filters.dateFrom || filters.dateTo || filters.read !== "all")
  const invalid = !!(draft?.dateFrom && draft.dateTo && draft.dateFrom > draft.dateTo)
  return <>
    <div className="feed-search-row" onCompositionStart={() => search.setComposing(true)}
      onCompositionEnd={() => search.setComposing(false)}>
      <SearchBox label="搜索资讯全文" placeholder="搜索标题、正文、作者或来源" maxLength={200}
        value={search.value} onChange={search.search} inputProps={{ onKeyDown: event => {
          if (event.nativeEvent.isComposing) return
          if (event.key === "Enter") search.submit()
          if (event.key === "Escape") search.search("")
        } }} />
      <button type="button" className="feed-filter-trigger" aria-haspopup="dialog" data-filtered={filtered}
        onClick={() => edit(filters)}><ListFilter size={15} aria-hidden="true" />筛选</button>
    </div>
    {(filters.dateFrom || filters.dateTo || filters.sourceId) && <div className="feed-applied">
      {filters.sourceId && <button type="button" onClick={() => apply({ ...filters, sourceId: "" })}>
        <span>{source?.title || "已移除的来源"}</span><X size={13} aria-label="移除来源筛选" />
      </button>}
      {(filters.dateFrom || filters.dateTo) && <button type="button" onClick={() => apply({ ...filters, dateFrom: "", dateTo: "" })}>
        <span>{filters.dateFrom || "最早"} 至 {filters.dateTo || "现在"}</span><X size={13} aria-label="移除日期筛选" />
      </button>}
    </div>}
    {draft && <ReaderDialog title="筛选资讯" compact onClose={() => edit(null)}
      footer={<>
        <button type="button" onClick={() => edit(emptyFilters)}>重置条件</button>
        <button type="submit" className="primary" form={formId} disabled={invalid}>应用筛选</button>
      </>}>
      <form className="feed-filter-form" id={formId} onSubmit={event => {
        event.preventDefault()
        if (invalid) return
        apply(draft)
        edit(null)
      }}>
        <label>订阅来源
          <select value={draft.sourceId} disabled={!!fixedSource} onChange={e => edit({ ...draft, sourceId: e.target.value })}>
            <option value="">{fixedSource?.title || (title === "全部来源" ? title : title + " · 全部")}</option>
            {!fixedSource && sources.map(row => <option value={row.id} key={row.id}>{row.title}</option>)}
          </select>
        </label>
        <label>阅读状态
          <select value={draft.read} onChange={e => edit({ ...draft, read: e.target.value as Filters["read"] })}>
            <option value="all">全部</option><option value="unread">未读</option><option value="read">已读</option>
          </select>
        </label>
        <div className="feed-date-presets">
          {[1, 7, 30].map(days => <button type="button" key={days} onClick={() =>
            edit({ ...draft, dateFrom: localDay(days - 1), dateTo: localDay(0) })}>
            {days === 1 ? "今天" : "最近 " + days + " 天"}
          </button>)}
          <button type="button" onClick={() => edit({ ...draft, dateFrom: "", dateTo: "" })}>不限</button>
        </div>
        <div className="feed-date-range">
          <label>起始日期<input type="date" value={draft.dateFrom} onChange={e => edit({ ...draft, dateFrom: e.target.value })} /></label>
          <label>截止日期<input type="date" value={draft.dateTo} onChange={e => edit({ ...draft, dateTo: e.target.value })} /></label>
        </div>
        {invalid && <span role="alert">截止日期应不早于起始日期。</span>}
      </form>
    </ReaderDialog>}
  </>
}

type KeyProps = {
  enabled: boolean
  list: RefObject<HTMLDivElement | null>
  panel: RefObject<HTMLElement | null>
  selected?: string
  scope: string
  busy: boolean
  loadNext?: () => void
}

function visibleButtons(list: HTMLDivElement | null) {
  return Array.from(list?.querySelectorAll<HTMLButtonElement>("[data-reader-id]") ?? [])
    .filter(row => row.getClientRects().length)
}

function openRow(row: HTMLButtonElement) {
  row.focus({ preventScroll: true })
  row.scrollIntoView({ block: "nearest" })
  row.click()
}

// 仅在阅读区域处理键盘操作。输入、切换标签、选中文字及弹层内均保留浏览器行为。
export function useFeedKeys({ enabled, list, panel, selected, scope, busy, loadNext }: KeyProps) {
  const previousIndex = useRef(0)
  const advance = useRef<{ scope: string; selected?: string; started: boolean } | null>(null)

  function adjacent(down: boolean) {
    const rows = visibleButtons(list.current)
    const index = rows.findIndex(row => row.dataset.readerId === selected)
    // 仅看未读时，选中的行可能已从列表中移除。
    const next = index < 0 ? previousIndex.current - Number(!down) : index + (down ? 1 : -1)
    return rows[next]
  }

  // 按键可能早于阅读进度写入。待分页偏移更新后再取下一页，等列表渲染完再移动焦点。
  useEffect(() => {
    const pending = advance.current
    if (!pending) return
    const focus = document.activeElement
    if (!enabled || scope !== pending.scope || selected !== pending.selected ||
        (focus !== document.body && !focus?.matches("[data-reader-id]")) || document.querySelector("dialog[open]")) {
      advance.current = null
      return
    }
    if (busy) return
    const row = adjacent(true)
    if (!row && !pending.started && loadNext) {
      pending.started = true
      loadNext()
    } else {
      advance.current = null
      if (row) openRow(row)
    }
  })
  useEffect(() => {
    if (!enabled) return
    function keydown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
          || document.querySelector("dialog[open]") || window.getSelection()?.toString()) return
      const target = event.target
      if (target instanceof HTMLElement && target !== document.body && (
        !target.closest(".reader-workspace") || target.isContentEditable
        || target.closest("input, textarea, select, [role=tab], [role=separator], [role=combobox], summary, a, button:not([data-reader-id])")
      )) return
      const key = event.key.toLowerCase()
      if (key === "f" || key === "l") {
        if (event.repeat) return
        const save = panel.current?.querySelector<HTMLButtonElement>(key === "f" ? '[data-save="favorites"]' : '[data-save="later"]')
        if (save && !save.disabled) {
          event.preventDefault()
          save.click()
        }
        return
      }
      if (key !== "arrowdown" && key !== "arrowup") return
      if (list.current?.closest("[inert]")) return
      const down = key === "arrowdown"
      const row = adjacent(down)
      if (row) {
        event.preventDefault()
        advance.current = null
        openRow(row)
      } else if (down && loadNext && !event.repeat) {
        event.preventDefault()
        if (advance.current) return
        advance.current = { scope, selected, started: !busy }
        if (!busy) loadNext()
      }
    }
    window.addEventListener("keydown", keydown)
    return () => window.removeEventListener("keydown", keydown)
  }, [enabled, list, panel, selected, scope, busy, loadNext])
  return (id: string) => {
    const index = visibleButtons(list.current).findIndex(row => row.dataset.readerId === id)
    previousIndex.current = Math.max(0, index)
  }
}
