import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react"
import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react"
import { Dialog } from "./overlays"

export type DateRange = { start?: string | null; end?: string | null }
type Draft = { from: string; to: string }
function day(d: Date) {
  return [
    String(d.getFullYear()).padStart(4, "0"),
    String(d.getMonth() + 1).padStart(2, "0"),
    String(d.getDate()).padStart(2, "0"),
  ].join("-")
}
function midnight(date: string, delta = 0) {
  const local = new Date(date + "T00:00:00")
  local.setDate(local.getDate() + delta)
  return local
}
const presets = [
  ["全部", 0],
  ["今天", 1],
  ["昨天", -1],
  ["最近 7 天", 7],
  ["最近 30 天", 30],
] as const

// 接口区间右端不包含在内。日历按本地自然日显示，只有用户改动边界时才覆盖原来的精确时间。
export function DateRangePicker({
  value,
  onChange,
  label = "时间范围",
  disabled,
}: {
  value: DateRange
  onChange: (range: { start?: string; end?: string }) => void
  label?: string
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<Draft>({ from: "", to: "" })
  const [month, setMonth] = useState(new Date())
  const grid = useRef<HTMLDivElement>(null)
  const [cursor, setCursor] = useState("")
  const focusDay = useRef(false)
  useLayoutEffect(() => {
    if (focusDay.current) {
      grid.current?.querySelector<HTMLButtonElement>('[tabindex="0"]')?.focus()
      focusDay.current = false
    }
  }, [cursor])
  const [second, setSecond] = useState(false)
  const [fullDays, setFullDays] = useState(false)
  const from = value.start ? day(new Date(value.start)) : ""
  const to = value.end ? day(new Date(Date.parse(value.end) - 1)) : ""
  const today = day(new Date())
  const invalid = !!(draft.from && draft.to && draft.from > draft.to)
  const clock = (date: string) =>
    new Date(date).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })
  const preciseStart = value.start && Date.parse(value.start) !== midnight(from).getTime()
  const preciseEnd = value.end && Date.parse(value.end) !== midnight(to, 1).getTime()
  const startLabel = from + (preciseStart ? " " + clock(value.start!) : "")
  const endLabel = to + (preciseEnd ? " " + clock(value.end!) : "")
  const text =
    !from && !to
      ? "全部时间"
      : !from
        ? "截至 " + endLabel
        : !to
          ? startLabel + " 起"
          : startLabel === endLabel
            ? startLabel
            : startLabel + " 至 " + endLabel
  const first = new Date(month.getFullYear(), month.getMonth(), 1)
  const days = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate()
  const dateAt = (n: number) => new Date(first.getFullYear(), first.getMonth(), n)
  function apply() {
    if (invalid) return
    const start =
      !fullDays && draft.from === from
        ? value.start || undefined
        : draft.from
          ? midnight(draft.from).toISOString()
          : undefined
    const end =
      !fullDays && draft.to === to
        ? value.end || undefined
        : draft.to
          ? midnight(draft.to, 1).toISOString()
          : undefined
    onChange({ start, end })
    setOpen(false)
  }
  function preset(n: number) {
    const range = n
      ? { from: day(midnight(today, n === -1 ? -1 : 1 - n)), to: n === -1 ? day(midnight(today, -1)) : today }
      : { from: "", to: "" }
    setCursor(range.from || today)
    setDraft(range)
    setSecond(false)
    setFullDays(true)
    setMonth(midnight(range.from || today))
  }
  function move(event: KeyboardEvent, date: string) {
    const offset: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }
    if (!Object.hasOwnProperty.call(offset, event.key)) return
    event.preventDefault()
    const next = midnight(date, offset[event.key])
    focusDay.current = true
    setMonth(next)
    setCursor(day(next))
  }
  function select(date: string) {
    setCursor(date)
    if (!second) setDraft({ from: date, to: date })
    else setDraft(date < draft.from ? { from: date, to: draft.from } : { from: draft.from, to: date })
    setFullDays(true)
    setSecond(!second)
  }
  return (
    <>
      <button
        className="tk-picker tk-date-trigger"
        type="button"
        aria-label={label + "，" + text}
        disabled={disabled}
        aria-haspopup="dialog"
        title={text}
        onClick={() => {
          setDraft({ from, to })
          setCursor(from || to || today)
          setSecond(false)
          setFullDays(false)
          setMonth(midnight(from || to || today))
          setOpen(true)
        }}
      >
        <CalendarDays size={15} />
        <span className="truncate">{text}</span>
      </button>
      <Dialog
        open={open}
        title={label}
        className="tk-date-dialog"
        onClose={() => setOpen(false)}
        footer={
          <>
            <button className="tk-ghost-button" type="button" onClick={() => preset(0)}>
              清空
            </button>
            <button className="tk-secondary-button ml-auto" type="button" onClick={() => setOpen(false)}>
              取消
            </button>
            <button className="tk-primary-button" type="button" disabled={invalid} onClick={apply}>
              应用
            </button>
          </>
        }
      >
        <div className="tk-date-presets">
          {presets.map(([name, n]) => (
            <button key={name} type="button" onClick={() => preset(n)}>
              {name}
            </button>
          ))}
        </div>
        <div className="tk-date-fields">
          {(["from", "to"] as const).map((k) => (
            <label key={k}>
              {k === "from" ? "开始日期" : "结束日期"}
              <input
                type="date"
                value={draft[k]}
                onChange={(e) => {
                  const date = e.target.value
                  setDraft({ ...draft, [k]: date })
                  setSecond(false)
                  if (date) {
                    setMonth(midnight(date))
                    setCursor(date)
                  }
                }}
              />
            </label>
          ))}
        </div>
        <div className="tk-date-month">
          <button
            type="button"
            className="tk-dismiss"
            aria-label="上个月"
            onClick={() => setMonth(dateAt(0))}
          >
            <ChevronLeft size={16} />
          </button>
          <strong aria-live="polite">
            {month.getFullYear()} 年 {month.getMonth() + 1} 月
          </strong>
          <button
            type="button"
            className="tk-dismiss"
            aria-label="下个月"
            onClick={() => setMonth(dateAt(days + 1))}
          >
            <ChevronRight size={16} />
          </button>
        </div>
        <div ref={grid} className="tk-month-grid" role="group" aria-label="选择日期">
          {[..."一二三四五六日"].map((name) => (
            <span key={name}>{name}</span>
          ))}
          {Array.from({ length: days }, (_, i) => {
            const date = day(dateAt(i + 1))
            return (
              <button
                type="button"
                key={date}
                aria-label={date}
                tabIndex={(cursor.slice(0, 7) === date.slice(0, 7) ? date === cursor : i === 0) ? 0 : -1}
                onKeyDown={(event) => move(event, date)}
                aria-current={date === today ? "date" : undefined}
                aria-pressed={date === draft.from || date === draft.to}
                data-in-range={date > draft.from && !!draft.from && date < draft.to}
                style={{ gridColumnStart: i === 0 ? ((first.getDay() + 6) % 7) + 1 : undefined }}
                onClick={() => select(date)}
              >
                {i + 1}
              </button>
            )
          })}
        </div>
        <p role="status" className={invalid ? "text-red-700" : "text-slate-500"}>
          {invalid
            ? "结束日期不能早于开始日期"
            : second
              ? "选择结束日期，或直接应用单日范围"
              : "可选择起止日期，也可以只填写一端"}
        </p>
      </Dialog>
    </>
  )
}
