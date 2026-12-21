import type { ReactNode } from "react"
import { Button } from "./primitives"
import "./layout.css"

type Content = { children: ReactNode }
type Heading = { title: string; description?: ReactNode; actions?: ReactNode }

export function Toolbar({ children, actions, label }: Content & { actions?: ReactNode; label?: string }) {
  return (
    <div className="tk-actions-row" role={label ? "group" : undefined} aria-label={label}>
      <div className="tk-actions-main">{children}</div>
      {actions && <div className="tk-actions-end">{actions}</div>}
    </div>
  )
}

export function PageHeader({ title, description, actions }: Heading) {
  return (
    <header>
      <Toolbar actions={actions}>
        <div>
          <h1 className="tk-page-title">{title}</h1>
          {description && <p className="tk-page-subtitle">{description}</p>}
        </div>
      </Toolbar>
    </header>
  )
}

export function FilterBar({ children, filters, label }: Content & { filters: ReactNode; label: string }) {
  return (
    <div className="tk-filter-row" role="group" aria-label={label}>
      <div className="tk-filter-input">{children}</div>
      <div className="tk-actions-end">{filters}</div>
    </div>
  )
}

export function BulkActionBar({
  count,
  onClear,
  children,
}: Content & { count: number; onClear: () => void }) {
  if (!count) return null
  return (
    <div className="tk-selection-bar">
      <Toolbar label="批量操作" actions={children}>
        <span aria-live="polite">已选 {count} 项</span>
        <Button variant="ghost" onClick={onClear}>
          取消选择
        </Button>
      </Toolbar>
    </div>
  )
}

export function SettingsGroup({
  title,
  description,
  actions,
  id,
  children,
}: Heading & Content & { id?: string }) {
  return (
    <section className="tk-panel tk-settings-group" id={id} aria-label={title}>
      <header className="tk-panel-header">
        <div>
          <h2 className="tk-panel-title">{title}</h2>
          {description && <p className="mt-1 text-xs text-muted-foreground">{description}</p>}
        </div>
        {actions}
      </header>
      {children}
    </section>
  )
}

export function FormRow({ label, children, hint }: Content & { label: ReactNode; hint?: ReactNode }) {
  return (
    <label className="tk-form-row">
      <span className="tk-label">{label}</span>
      {children}
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </label>
  )
}

export function StatCard({ title, value, warning }: { title: string; value: ReactNode; warning?: boolean }) {
  return (
    <div className="tk-stat-tile">
      <div className="text-xs text-muted-foreground">{title}</div>
      <div className={warning ? "text-amber-800" : "text-slate-900"}>{value}</div>
    </div>
  )
}

export function DetailLayout({ list, children }: Content & { list: ReactNode }) {
  return (
    <div className="tk-detail-layout">
      <div className="tk-detail-items">{list}</div>
      <div className="min-w-0">{children}</div>
    </div>
  )
}
