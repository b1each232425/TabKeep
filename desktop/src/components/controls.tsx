import { useId, useLayoutEffect, useRef, useState, type ComponentProps, type KeyboardEvent, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { Check, ChevronDown, ChevronRight, RotateCcw, Search } from "lucide-react"
import "./controls.css"
import "./library.css"

export function SearchBox({
  label,
  value,
  placeholder,
  onChange,
  maxLength,
  inputProps,
}: {
  label: string
  value: string
  placeholder: string
  onChange: (text: string) => void
  maxLength?: number
  inputProps?: Pick<ComponentProps<"input">, "role" | "aria-expanded" | "aria-controls" | "aria-activedescendant" | "aria-autocomplete" | "onKeyDown" | "ref">
}) {
  return (
    <label className="tk-search-box">
      <Search size={16} aria-hidden="true" />
      <input
        {...inputProps}
        type="search"
        aria-label={label}
        value={value}
        maxLength={maxLength}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  )
}

function usePopup(minWidth: number, point?: { x: number; y: number } | null) {
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)

  useLayoutEffect(() => {
    if (!open || !panel.current || !trigger.current) return
    const box = panel.current
    const button = trigger.current
    const rect = point
      ? { top: point.y, bottom: point.y, right: point.x + minWidth, width: 0 }
      : button.getBoundingClientRect()
    const width = Math.min(Math.max(rect.width, minWidth), window.innerWidth - 20)
    const top = Math.max(
      10,
      document.querySelector(".tk-window-titlebar")?.getBoundingClientRect().bottom ?? 0,
    )
    const below = window.innerHeight - rect.bottom - 14
    const above = rect.top - top - 6
    const flip = below < Math.min(328, box.scrollHeight + 4) && above > below
    box.style.top = box.style.bottom = ""
    Object.assign(box.style, {
      width: width + "px",
      left: Math.max(10, Math.min(rect.right - width, window.innerWidth - width - 10)) + "px",
      maxHeight: Math.min(328, flip ? above : below) + "px",
      ...(flip ? { bottom: window.innerHeight - rect.top + 5 + "px" } : { top: rect.bottom + 5 + "px" }),
    })
    const target = box.querySelector("input") ?? list.current // 搜索框或当前列表接收键盘输入。
    target?.focus({ preventScroll: true })
    function outside(event: Event) {
      if (!box.contains(event.target as Node) && !button.contains(event.target as Node)) setOpen(false)
    }
    function dismiss() {
      setOpen(false)
    }
    document.addEventListener("pointerdown", outside, true)
    document.addEventListener("focusin", outside)
    document.addEventListener("scroll", outside, true)
    window.addEventListener("resize", dismiss)
    window.addEventListener("blur", dismiss)
    return () => {
      document.removeEventListener("pointerdown", outside, true)
      document.removeEventListener("focusin", outside)
      document.removeEventListener("scroll", outside, true)
      window.removeEventListener("resize", dismiss)
      window.removeEventListener("blur", dismiss)
    }
  }, [open, minWidth, point])

  const container = trigger.current?.closest("dialog") ?? document.body
  function close() {
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
  }
  return { open, setOpen, close, trigger, panel, list, container }
}

type Key = string | number
type Option<T extends Key> = { value: T; label: string }
type Choice<T extends Key> = {
  label: string
  value: T
  options: readonly Option<T>[]
  onChange: (next: T) => void
  disabled?: boolean
}

export function SegmentedControl<T extends Key>({ label, value, options, onChange, disabled }: Choice<T>) {
  return (
    <div className="tk-segments" role="group" aria-label={label}>
      {options.map((item) => (
        <button
          key={item.value}
          type="button"
          disabled={disabled}
          aria-pressed={item.value === value}
          onClick={() => onChange(item.value)}
        >
          {item.label}
        </button>
      ))}
    </div>
  )
}

export function Switch({
  label,
  checked,
  onChange,
  disabled,
  description,
}: {
  label: string
  checked: boolean
  onChange: (value: boolean) => void
  disabled?: boolean
  description?: ReactNode
}) {
  const id = useId()
  return (
    <label className="tk-toggle">
      <input
        role="switch"
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={label}
        aria-describedby={description ? id : undefined}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="tk-toggle-track" aria-hidden="true" />
      <span className="min-w-0">
        {label}
        {description && (
          <span id={id} className="mt-0.5 block break-words text-xs text-slate-500">
            {description}
          </span>
        )}
      </span>
    </label>
  )
}

export function Disclosure({
  title,
  children,
  className = "",
}: {
  title: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <details className={"tk-disclosure " + className}>
      <summary>
        <ChevronRight size={14} aria-hidden="true" />
        {title}
      </summary>
      {children}
    </details>
  )
}

export function ShareBar({ percent }: { percent: number }) {
  return (
    <span aria-hidden="true" className="tk-share-bar">
      <span style={{ width: Math.min(100, Math.max(0, percent)) + "%" }} />
    </span>
  )
}

type SelectProps<T extends Key> = Choice<T> & {
  searchLabel?: string
  reset?: Option<T>
  className?: string
  compact?: boolean
}

export function SelectMenu<T extends Key>(props: SelectProps<T>) {
  return <OptionPicker {...props} />
}

export function MultiSelect<T extends Key>({
  label,
  value,
  onChange,
  options,
  placeholder,
  disabled,
}: {
  label: string
  value: readonly T[]
  onChange: (values: T[]) => void
  options: readonly Option<T>[]
  placeholder?: string
  disabled?: boolean
}) {
  const summary = value.length ? label + " · " + value.length : placeholder ?? label
  return (
    <OptionPicker
      label={label}
      options={options}
      searchLabel={"搜索" + label}
      disabled={disabled}
      value={value[0]}
      multiple={value}
      summary={summary}
      clear={() => onChange([])}
      onChange={(v) => onChange(value.includes(v) ? value.filter((key) => key !== v) : [...value, v])}
    />
  )
}

function OptionPicker<T extends Key>({
  label,
  value,
  options,
  onChange,
  searchLabel,
  reset,
  disabled,
  className = "",
  compact,
  multiple,
  summary,
  clear,
}: SelectProps<T> & { multiple?: readonly T[]; summary?: string; clear?: () => void }) {
  const id = useId()
  const { open, setOpen, close, trigger, panel, list, container } = usePopup(searchLabel ? 230 : 162)
  const [query, setQuery] = useState("")
  const [active, setActive] = useState(0)
  const current = options.find((o) => o.value === value)
  const selected = (v: T) => (multiple ? multiple.includes(v) : v === value)
  const filtered = options.filter((o) => o.label.toLowerCase().includes(query.trim().toLowerCase()))
  const items = reset && !query ? [reset, ...filtered] : filtered
  const optionId = (index: number) => id + "-item-" + index
  function show() {
    setQuery("")
    setActive(Math.max(0, options.findIndex((o) => o.value === value) + (reset ? 1 : 0)))
    setOpen(true)
  }
  function choose(item: Option<T>) {
    if (multiple) {
      onChange(item.value)
      return
    }
    close()
    if (item.value !== value) onChange(item.value)
  }

  useLayoutEffect(() => {
    if (open) document.getElementById(optionId(active))?.scrollIntoView({ block: "nearest" })
  }, [open, active, query])

  function keys(e: KeyboardEvent) {
    if (e.nativeEvent.isComposing) return
    if (e.key === "Tab" && multiple && !e.shiftKey && !(e.target instanceof HTMLButtonElement)) {
      e.preventDefault()
      panel.current?.querySelector<HTMLButtonElement>(".tk-picker-footer button:not(:disabled)")?.focus()
      return
    }
    if (e.key === "Tab" && multiple && e.target instanceof HTMLButtonElement) {
      const last = panel.current?.querySelector(".tk-picker-footer button:last-child")
      if (e.shiftKey || e.target !== last) return
    }
    if (e.key === "Tab") {
      close()
      return
    }
    if (e.key === "Escape") {
      e.stopPropagation()
      e.preventDefault()
      close()
      return
    }
    if (e.target instanceof HTMLButtonElement) return // 保留页脚按钮原有的空格和回车行为。
    if (e.key === "Enter" || (e.key === " " && !searchLabel)) {
      e.preventDefault()
      if (items[active]) choose(items[active])
      return
    }
    const delta = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0
    if (delta || (!searchLabel && ["Home", "End"].includes(e.key))) {
      e.preventDefault()
      if (items.length)
        setActive(
          delta ? (active + delta + items.length) % items.length : e.key === "Home" ? 0 : items.length - 1,
        )
    }
  }

  return (
    <>
      <button
        type="button"
        ref={trigger}
        className={"tk-picker " + (compact ? "tk-picker-compact " : "") + className}
        aria-label={summary ?? label + "，" + (current?.label ?? value)}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? id : undefined}
        disabled={disabled}
        title={summary ?? current?.label}
        onClick={() => (open ? close() : show())}
        onKeyDown={(e) => {
          if (["ArrowDown", "ArrowUp"].includes(e.key)) {
            e.preventDefault()
            show()
          }
        }}
      >
        <span className="truncate">{summary ?? current?.label ?? value}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open &&
        createPortal(
          <div ref={panel} className="tk-picker-panel" onKeyDown={keys}>
            {searchLabel && (
              <label className="tk-picker-search">
                <Search size={15} aria-hidden="true" />
                <input
                  role="combobox"
                  aria-expanded="true"
                  aria-label={searchLabel}
                  aria-controls={id}
                  aria-activedescendant={items[active] ? optionId(active) : undefined}
                  autoComplete="off"
                  placeholder={searchLabel}
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value)
                    setActive(0)
                  }}
                />
              </label>
            )}
            <div
              id={id}
              role="listbox"
              aria-multiselectable={multiple ? true : undefined}
              aria-label={label}
              ref={list}
              tabIndex={-1}
              aria-activedescendant={!searchLabel && items[active] ? optionId(active) : undefined}
            >
              {items.map((item, i) => (
                <div
                  key={item.value}
                  id={optionId(i)}
                  role="option"
                  title={item.label}
                  aria-selected={selected(item.value)}
                  data-active={i === active}
                  data-reset={item === reset}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseMove={() => setActive(i)}
                  onClick={() => choose(item)}
                >
                  {item === reset && <RotateCcw size={14} aria-hidden="true" />}
                  <span className="min-w-0 flex-1 break-all">{item.label}</span>
                  {selected(item.value) && <Check size={15} aria-hidden="true" />}
                </div>
              ))}
              {!items.length && <div className="p-3 text-center text-sm text-slate-500">没有匹配项</div>}
            </div>
            {multiple && (
              <div className="tk-picker-footer">
                <button type="button" disabled={!multiple.length} onClick={clear}>
                  清空
                </button>
                <button type="button" onClick={close}>
                  完成
                </button>
              </div>
            )}
          </div>,
          container,
        )}
    </>
  )
}
export type MenuItem = {
  label: string
  onSelect: () => void
  icon?: ReactNode
  disabled?: boolean
  danger?: boolean
}
type MenuProps = {
  label: string
  items: MenuItem[]
  children?: ReactNode
  disabled?: boolean
}
type ContextProps = MenuProps & {
  onActivate: () => void
  className?: string
  current?: boolean
  accent?: string
}
export function ContextMenu(props: ContextProps) {
  return <ActionMenu {...props} context={props} />
}
export function DropdownMenu(props: MenuProps) {
  return <ActionMenu {...props} />
}
function ActionMenu({ label, items, children, disabled, context }: MenuProps & { context?: ContextProps }) {
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null)
  const { open, setOpen, close, trigger, panel, list, container } = usePopup(174, point)
  const id = useId()
  const [active, setActive] = useState(0)
  const available = items.map((item, i) => (item.disabled ? -1 : i)).filter((i) => i >= 0)
  function show(last = false) {
    setActive(available[last ? available.length - 1 : 0] ?? 0)
    setOpen(true)
  }
  function run(item: MenuItem) {
    if (item.disabled) return
    close()
    item.onSelect()
  }
  useLayoutEffect(() => {
    if (open) document.getElementById(id + "-" + active)?.scrollIntoView({ block: "nearest" })
  }, [open, active])
  return (
    <>
      <button
        type="button"
        aria-label={label}
        aria-current={context?.current}
        style={context?.accent ? { ["--note-accent" as string]: context.accent } : undefined}
        title={context ? undefined : label}
        disabled={disabled || (!context && !available.length)}
        className={context ? context.className : children ? "tk-icon-button" : "tk-picker"}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-controls={open ? id : undefined}
        ref={trigger}
        onClick={() => {
          if (open) close()
          else if (context) context.onActivate()
          else show()
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          if (context) setPoint(e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : null)
          if (!disabled && available.length) show()
        }}
        onKeyDown={(e) => {
          if (context) {
            if ((e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) && available.length) {
              e.preventDefault()
              setPoint(null)
              show()
            }
            return
          }
          if (["ArrowUp", "ArrowDown"].includes(e.key)) {
            e.preventDefault()
            show(e.key === "ArrowUp")
          }
        }}
      >
        {children ?? (
          <>
            {label}
            <ChevronDown size={14} />
          </>
        )}
      </button>
      {open &&
        createPortal(
          <div className="tk-picker-panel" ref={panel}>
            <div
              className="tk-actions"
              role="menu"
              id={id}
              tabIndex={-1}
              ref={list}
              aria-label={label}
              aria-activedescendant={id + "-" + active}
              onKeyDown={(e) => {
                if (e.key === "Tab") {
                  close()
                  return
                }
                if (!["Escape", "ArrowUp", "ArrowDown", "Home", "End", "Enter", " "].includes(e.key)) return
                e.preventDefault()
                e.stopPropagation()
                if (e.key === "Escape") {
                  close()
                  return
                }
                if (e.key === "Enter" || e.key === " ") {
                  if (items[active]) run(items[active])
                  return
                }
                const n = available.length
                const next =
                  e.key === "Home"
                    ? 0
                    : e.key === "End"
                      ? n - 1
                      : (available.indexOf(active) + (e.key === "ArrowDown" ? 1 : -1) + n) % n
                setActive(available[next])
              }}
            >
              {items.map((item, i) => (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  key={i}
                  id={id + "-" + i}
                  disabled={item.disabled}
                  data-danger={item.danger}
                  data-active={active === i}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseMove={() => {
                    if (!item.disabled) setActive(i)
                  }}
                  onClick={() => run(item)}
                >
                  {item.icon}
                  {item.label}
                </button>
              ))}
            </div>
          </div>,
          container,
        )}
    </>
  )
}

export function Popover({
  label,
  button,
  children,
  disabled,
  width = 268,
}: {
  label: string
  button: ReactNode
  children: ReactNode | ((close: () => void) => ReactNode)
  disabled?: boolean
  width?: number
}) {
  const { open, setOpen, close, trigger, panel, list, container } = usePopup(width)
  const id = useId()
  return (
    <>
      <button
        type="button"
        ref={trigger}
        className="tk-picker"
        aria-haspopup="dialog"
        title={label}
        disabled={disabled}
        aria-label={label}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => (open ? close() : setOpen(true))}
      >
        {button}
      </button>
      {open &&
        createPortal(
          <div
            className="tk-picker-panel"
            ref={panel}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault()
                e.stopPropagation()
                close()
              }
            }}
          >
            <div className="tk-flyout" role="dialog" aria-label={label} tabIndex={-1} ref={list} id={id}>
              {typeof children === "function" ? children(close) : children}
            </div>
          </div>,
          container,
        )}
    </>
  )
}
