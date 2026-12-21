import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { AlertCircle, CheckCircle2, Info, Search, X } from "lucide-react"
import "./library.css"

type Surface = {
  title: string
  open: boolean
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  busy?: boolean
  closeLabel?: string
}

export function Dialog({
  title,
  open,
  onClose,
  children,
  footer,
  busy,
  closeLabel = "关闭",
  kind = "dialog",
  className = "",
}: Surface & {
  kind?: "dialog" | "alertdialog"
  className?: string
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!open || !dialog) return
    const previous = document.activeElement
    dialog.showModal()
    dialog.querySelector<HTMLElement>("[data-initial-focus]")?.focus()
    return () => {
      dialog.close()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    }
  }, [open])
  if (!open) return null
  return createPortal(
    <dialog
      ref={ref}
      role={kind}
      aria-modal="true"
      aria-labelledby={id}
      aria-describedby={kind === "alertdialog" ? id + "-body" : undefined}
      className={"tk-modal " + className}
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) onClose()
      }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose()
      }}
    >
      <section className="tk-modal-frame">
        <header>
          <h2 id={id}>{title}</h2>
          <button
            type="button"
            disabled={busy}
            className="tk-dismiss"
            aria-label={closeLabel}
            onClick={onClose}
          >
            <X size={17} />
          </button>
        </header>
        <div id={id + "-body"} className="tk-modal-body">
          {children}
        </div>
        {footer && <footer>{footer}</footer>}
      </section>
    </dialog>,
    document.body,
  )
}

export function SidePanel({ inline = false, ...props }: Surface & { inline?: boolean }) {
  if (!inline) return <Dialog {...props} className="tk-drawer" />
  if (!props.open) return null
  return (
    <aside
      className="tk-side-detail"
      aria-label={props.title}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.defaultPrevented && !props.busy) props.onClose()
      }}
    >
      <header>
        <h2>{props.title}</h2>
        <button
          type="button"
          disabled={props.busy}
          className="tk-dismiss"
          aria-label={props.closeLabel ?? "关闭详情"}
          onClick={props.onClose}
        >
          <X size={16} />
        </button>
      </header>
      {props.children}
      {props.footer && <footer>{props.footer}</footer>}
    </aside>
  )
}

export function Toast({
  message,
  onClose,
  tone = "success",
  duration = 4200,
}: {
  message: string
  onClose: () => void
  tone?: "success" | "error" | "info"
  duration?: number
}) {
  const [paused, setPaused] = useState(false)
  useEffect(() => {
    if (!message) setPaused(false)
  }, [message])
  const dismiss = useRef(onClose)
  dismiss.current = onClose
  useEffect(() => {
    if (!message || paused || duration <= 0) return
    const timer = window.setTimeout(() => dismiss.current(), duration)
    return () => window.clearTimeout(timer)
  }, [message, duration, paused])
  if (!message) return null
  const Icon = { success: CheckCircle2, error: AlertCircle, info: Info }[tone]
  return createPortal(
    <div
      className="tk-toast"
      data-tone={tone}
      role={tone === "error" ? "alert" : "status"}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <Icon size={18} />
      <span>{message}</span>
      <button
        type="button"
        className="tk-dismiss"
        aria-label="关闭提示"
        onClick={() => {
          setPaused(false)
          onClose()
        }}
      >
        <X size={15} />
      </button>
    </div>,
    document.body,
  )
}

export type Command = {
  id: string
  label: string
  keywords?: string
  icon?: ReactNode
  hint?: string
  run: () => void
  disabled?: boolean
}
export function CommandPalette({
  open,
  onClose,
  commands,
  title = "快捷命令",
}: {
  open: boolean
  onClose: () => void
  commands: Command[]
  title?: string
}) {
  const [query, setQuery] = useState("")
  const [index, setIndex] = useState(0)
  const id = useId()
  const matches = commands.filter(
    (c) =>
      !c.disabled && (c.label + " " + (c.keywords ?? "")).toLowerCase().includes(query.trim().toLowerCase()),
  )
  const current = Math.min(index, matches.length - 1)
  useEffect(() => {
    if (!open) {
      setQuery("")
      setIndex(0)
    }
  }, [open])
  useLayoutEffect(() => {
    if (open) document.getElementById(id + "-" + current)?.scrollIntoView({ block: "nearest" })
  }, [open, current, query, id])
  function execute(command: Command) {
    onClose()
    command.run()
  }
  return (
    <Dialog
      open={open}
      title={title}
      onClose={onClose}
      className="tk-command-dialog"
      footer={<span className="text-xs text-slate-500">↑ ↓ 选择　Enter 执行　Esc 关闭</span>}
    >
      <label className="tk-command-input">
        <Search size={17} />
        <input
          role="combobox"
          data-initial-focus
          aria-label="搜索命令"
          aria-expanded="true"
          aria-controls={id}
          aria-activedescendant={current >= 0 ? id + "-" + current : undefined}
          autoComplete="off"
          placeholder="搜索命令或页面…"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setIndex(0)
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || !matches.length) return
            if (e.key === "Enter") {
              e.preventDefault()
              execute(matches[current])
            }
            if (["ArrowDown", "ArrowUp"].includes(e.key)) {
              e.preventDefault()
              setIndex((current + matches.length + (e.key === "ArrowDown" ? 1 : -1)) % matches.length)
            }
          }}
        />
      </label>
      <div role="listbox" aria-label="可用命令" id={id} className="tk-command-options">
        {matches.map((c, i) => (
          <div
            key={c.id}
            role="option"
            id={id + "-" + i}
            aria-selected={current === i}
            onMouseMove={() => setIndex(i)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => execute(c)}
          >
            {c.icon}
            <span>{c.label}</span>
            {c.hint && <small>{c.hint}</small>}
          </div>
        ))}
        {!matches.length && <p className="p-4 text-center text-slate-500">没有匹配的命令</p>}
      </div>
    </Dialog>
  )
}
