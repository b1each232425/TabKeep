import { useId, useRef, type Key, type ReactNode } from "react"
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronLeft, ChevronRight, Inbox, X } from "lucide-react"
import "./library.css"

export function FilterChip({
  label,
  onRemove,
  disabled,
}: {
  label: string
  onRemove: () => void
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      aria-label={"移除筛选 " + label}
      className="tk-filter-chip"
      disabled={disabled}
      onClick={onRemove}
    >
      <span className="truncate" title={label}>
        {label}
      </span>
      <X size={13} aria-hidden="true" />
    </button>
  )
}

export function EmptyState({
  title,
  description,
  action,
  icon,
}: {
  title: string
  description?: ReactNode
  action?: ReactNode
  icon?: ReactNode
}) {
  return (
    <div className="tk-empty">
      <span aria-hidden="true">{icon ?? <Inbox size={23} />}</span>
      <strong>{title}</strong>
      {description && <p>{description}</p>}
      {action}
    </div>
  )
}

export function Skeleton({ rows = 3, label = "正在加载" }: { rows?: number; label?: string }) {
  return (
    <div className="tk-skeleton" role="status" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} aria-hidden="true">
          <span />
          <span />
          <span />
        </div>
      ))}
    </div>
  )
}

export function Tabs<T extends string>({
  label,
  tabs,
  value,
  onChange,
  children,
}: {
  label: string
  tabs: readonly { value: T; label: string; disabled?: boolean }[]
  value: T
  onChange: (v: T) => void
  children: ReactNode
}) {
  const id = useId()
  const bar = useRef<HTMLDivElement>(null)
  return (
    <div className="tk-tabset">
      <div
        role="tablist"
        className="tk-tabs-nav"
        aria-label={label}
        ref={bar}
        onKeyDown={(e) => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return
          e.preventDefault()
          const available = tabs.filter((t) => !t.disabled)
          const n = available.length
          if (!n) return
          const i = available.findIndex((t) => t.value === value)
          const next =
            available[
              e.key === "Home" ? 0 : e.key === "End" ? n - 1 : (i + (e.key === "ArrowLeft" ? -1 : 1) + n) % n
            ]
          bar.current?.querySelectorAll<HTMLButtonElement>("button")[tabs.indexOf(next)]?.focus()
          onChange(next.value)
        }}
      >
        {tabs.map((t, i) => (
          <button
            type="button"
            role="tab"
            disabled={t.disabled}
            key={t.value}
            id={id + "-" + i}
            aria-selected={t.value === value}
            aria-controls={id}
            tabIndex={t.value === value ? 0 : -1}
            onClick={() => onChange(t.value)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div
        id={id}
        role="tabpanel"
        aria-labelledby={id + "-" + tabs.findIndex((t) => t.value === value)}
        tabIndex={0}
      >
        {children}
      </div>
    </div>
  )
}

export function Pagination({
  page,
  total,
  pageSize,
  onChange,
  disabled,
  label = "分页",
}: {
  page: number
  total: number
  pageSize: number
  onChange: (page: number) => void
  disabled?: boolean
  label?: string
}) {
  const count = Math.ceil(total / Math.max(1, pageSize))
  if (count <= 1) return null
  const current = Math.max(1, Math.min(page, count))
  const pages = Array.from(
    new Set([1, current - 1, current, current + 1, count].filter((n) => n > 0 && n <= count)),
  ).sort((a, b) => a - b)
  return (
    <nav aria-label={label} className="tk-pages">
      <span>
        {(current - 1) * pageSize + 1}–{Math.min(current * pageSize, total)} / {total} 条
      </span>
      <div>
        <button
          type="button"
          aria-label="上一页"
          disabled={disabled || current === 1}
          onClick={() => onChange(current - 1)}
        >
          <ChevronLeft size={16} />
        </button>
        {pages.map((n, i) => (
          <span key={n}>
            {i > 0 && n - pages[i - 1] > 1 && <span aria-hidden="true">…</span>}
            <button
              type="button"
              disabled={disabled}
              aria-label={"第 " + n + " 页"}
              aria-current={n === current ? "page" : undefined}
              onClick={() => onChange(n)}
            >
              {n}
            </button>
          </span>
        ))}
        <button
          type="button"
          aria-label="下一页"
          disabled={disabled || current === count}
          onClick={() => onChange(current + 1)}
        >
          <ChevronRight size={16} />
        </button>
      </div>
    </nav>
  )
}

export type Column<T> = {
  id: string
  title: ReactNode
  cell: (row: T) => ReactNode
  width?: string
  align?: "left" | "right" | "center"
  sortable?: boolean
}
export type Sort = { id: string; direction: "asc" | "desc" }
export function DataTable<T>({
  label,
  columns,
  rows,
  rowKey,
  loading,
  empty,
  sort,
  onSort,
  minWidth,
}: {
  label: string
  columns: Column<T>[]
  rows: readonly T[]
  rowKey: (row: T) => Key
  loading?: boolean
  empty?: ReactNode
  sort?: Sort
  onSort?: (next: Sort) => void
  minWidth?: number
}) {
  if (loading) return <Skeleton label={"正在加载" + label} />
  if (!rows.length) return <>{empty ?? <EmptyState title={"暂无" + label} />}</>
  return (
    <div className="tk-table-wrap" tabIndex={0} role="region" aria-label={label}>
      <table className="tk-table" aria-label={label} style={{ minWidth }}>
        <colgroup>
          {columns.map((col) => (
            <col key={col.id} style={{ width: col.width }} />
          ))}
        </colgroup>
        <thead>
          <tr>
            {columns.map((col) => {
              const direction = sort?.id === col.id ? sort.direction : undefined
              const Icon = direction === "asc" ? ArrowUp : direction === "desc" ? ArrowDown : ArrowUpDown
              return (
                <th
                  key={col.id}
                  scope="col"
                  style={{ textAlign: col.align }}
                  aria-sort={
                    direction === "asc" ? "ascending" : direction === "desc" ? "descending" : undefined
                  }
                >
                  {col.sortable && onSort ? (
                    <button
                      type="button"
                      onClick={() => onSort({ id: col.id, direction: direction === "asc" ? "desc" : "asc" })}
                    >
                      {col.title}
                      <Icon size={14} aria-hidden="true" />
                    </button>
                  ) : (
                    col.title
                  )}
                </th>
              )
            })}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={rowKey(row)}>
              {columns.map((col) => (
                <td key={col.id} style={{ textAlign: col.align }}>
                  {col.cell(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
