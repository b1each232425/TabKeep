import { createPortal } from "react-dom"
import {
  createContext,
  forwardRef,
  useLayoutEffect,
  useRef,
  useContext,
  useId,
  useMemo,
  useState,
  type ButtonHTMLAttributes,
  type FocusEvent,
  type PointerEvent,
  type ReactNode,
} from "react"
import { Dialog } from "./overlays"
import { AlertCircle, AlertTriangle, CheckCircle2, Info, MessageCircle } from "lucide-react"

type TooltipState = {
  hoveredId: string | null
  focusedId: string | null
  setHoveredId: (id: string | null) => void
  setFocusedId: (id: string | null) => void
}

const TooltipContext = createContext<TooltipState | null>(null)

export function TooltipScope({ children }: { children: ReactNode }) {
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [focusedId, setFocusedId] = useState<string | null>(null)
  const value = useMemo(() => ({ hoveredId, focusedId, setHoveredId, setFocusedId }), [hoveredId, focusedId])
  return <TooltipContext.Provider value={value}>{children}</TooltipContext.Provider>
}

function ButtonHint({ anchor, label, dismiss }: {
  anchor: HTMLButtonElement
  label: string
  dismiss: () => void
}) {
  const ref = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const hint = ref.current!
    const place = () => {
      const rect = anchor.getBoundingClientRect()
      if (!rect.width || !rect.height) return dismiss()
      const left = rect.left + (rect.width - hint.offsetWidth) / 2
      const top = rect.bottom + 6 + hint.offsetHeight <= window.innerHeight
        ? rect.bottom + 6 : rect.top - hint.offsetHeight - 6
      hint.style.left = Math.max(6, Math.min(left, window.innerWidth - hint.offsetWidth - 6)) + "px"
      hint.style.top = Math.max(6, top) + "px"
    }
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") dismiss()
    }
    place()
    window.addEventListener("resize", place)
    window.addEventListener("scroll", place, true)
    window.addEventListener("blur", dismiss)
    window.addEventListener("keydown", key)
    return () => {
      window.removeEventListener("resize", place)
      window.removeEventListener("scroll", place, true)
      window.removeEventListener("blur", dismiss)
      window.removeEventListener("keydown", key)
    }
  }, [anchor, label, dismiss])

  return createPortal(
    <span ref={ref} role="tooltip"
      className="pointer-events-none fixed z-[10000] max-w-[calc(100vw-12px)] break-words rounded-md bg-[var(--ui-accent)] px-2.5 py-1.5 text-xs font-medium text-white shadow-md">
      {label}
    </span>,
    document.body,
  )
}

type TooltipButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { label: string; plain?: boolean }

export const TooltipButton = forwardRef<HTMLButtonElement, TooltipButtonProps>(function TooltipButton({
  label, children, plain, className = "", onPointerEnter, onPointerLeave, onFocus, onBlur, onClick, ...props
}, ref) {
  const tooltip = useContext(TooltipContext)
  const id = useId()
  const anchor = useRef<HTMLButtonElement | null>(null)
  const visible = (tooltip?.hoveredId ?? tooltip?.focusedId) === id
  const dismiss = () => {
    if (tooltip?.hoveredId === id) tooltip.setHoveredId(null)
    if (tooltip?.focusedId === id) tooltip.setFocusedId(null)
  }
  return (
    <button
      {...props}
      ref={ref}
      aria-label={props["aria-label"] ?? label}
      className={plain ? className : `tk-icon-button group relative ${className}`}
      onPointerEnter={(event: PointerEvent<HTMLButtonElement>) => {
        onPointerEnter?.(event)
        if (event.pointerType === "touch") return
        anchor.current = event.currentTarget
        tooltip?.setHoveredId(id)
      }}
      onPointerLeave={(event: PointerEvent<HTMLButtonElement>) => {
        onPointerLeave?.(event)
        tooltip?.setHoveredId(null)
      }}
      onFocus={(event: FocusEvent<HTMLButtonElement>) => {
        onFocus?.(event)
        if (!event.currentTarget.matches(":focus-visible")) return
        anchor.current = event.currentTarget
        tooltip?.setFocusedId(id)
      }}
      onBlur={(event: FocusEvent<HTMLButtonElement>) => {
        onBlur?.(event)
        tooltip?.setFocusedId(null)
      }}
      onClick={event => {
        dismiss()
        onClick?.(event)
      }}
    >
      {children}
      {visible && anchor.current && <ButtonHint anchor={anchor.current} label={label} dismiss={dismiss} />}
    </button>
  )
})

export function StatusCard({
  title,
  value,
  tone,
  icon,
  detail,
}: {
  title: string
  value: string
  tone: "success" | "warning" | "error" | "neutral"
  icon?: ReactNode
  detail?: string
}) {
  const dotClass =
    tone === "success"
      ? "tk-status-dot"
      : tone === "error"
        ? "tk-status-dot tk-status-dot-error"
        : tone === "warning"
          ? "tk-status-dot tk-status-dot-warning"
          : "tk-status-dot bg-slate-300"
  const valueClass =
    tone === "success"
      ? "tk-status-value"
      : tone === "error"
        ? "tk-status-value tk-status-value-error"
        : tone === "warning"
          ? "tk-status-value tk-status-value-warning"
          : "mt-0.5 text-xs font-medium text-slate-500"

  return (
    <div className="tk-status-card">
      {icon ? <span className="tk-status-icon">{icon}</span> : <span className={dotClass} />}
      <div className="min-w-0">
        <p className="tk-status-title">{title}</p>
        <p className={`${valueClass} truncate`}>{value}</p>
        {detail && <p className="tk-status-detail truncate">{detail}</p>}
      </div>
    </div>
  )
}

type FeedbackTone = "success" | "error" | "warning" | "info" | "neutral"

const feedbackToneIcons: Record<FeedbackTone, typeof CheckCircle2> = {
  success: CheckCircle2,
  error: AlertCircle,
  warning: AlertTriangle,
  info: Info,
  neutral: MessageCircle,
}

export function FeedbackLog({
  children,
  tone = "neutral",
  title,
  action,
  className = "",
}: {
  children: ReactNode
  tone?: FeedbackTone
  title?: string
  action?: ReactNode
  className?: string
}) {
  const Icon = feedbackToneIcons[tone]
  const isError = tone === "error"

  return (
    <div
      className={`tk-feedback-log tk-feedback-log-${tone} ${className}`}
      role={isError && !action ? "alert" : "status"}
      aria-live={isError ? "assertive" : "polite"}
      aria-atomic="true"
    >
      <Icon className="tk-feedback-log-icon" aria-hidden="true" />
      <div className="tk-feedback-log-content">
        {title && <p className="tk-feedback-log-title">{title}</p>}
        <div className={title ? "mt-0.5" : ""}>{children}</div>
      </div>
      {action && <div className="tk-feedback-log-action">{action}</div>}
    </div>
  )
}

export const Notice = FeedbackLog

export function Button({
  variant = "primary",
  size = "md",
  loading = false,
  className = "",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost"
  size?: "sm" | "md" | "lg"
  loading?: boolean
}) {
  const base =
    variant === "secondary"
      ? "tk-secondary-button"
      : variant === "ghost"
        ? "tk-ghost-button"
        : "tk-primary-button"
  return (
    <button
      className={base + " " + className}
      {...props}
      data-size={size}
      aria-busy={loading || undefined}
      disabled={props.disabled || loading}
    >
      {loading && <span aria-hidden="true" className="tk-progress-ring" />}
      {props.children}
    </button>
  )
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = "确认",
  cancelLabel = "取消",
  busy = false,
  onConfirm,
  onCancel,
}: {
  open: boolean
  title: string
  description: ReactNode
  confirmLabel?: string
  cancelLabel?: string
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  return (
    <Dialog
      open={open}
      title={title}
      kind="alertdialog"
      onClose={onCancel}
      busy={busy}
      footer={
        <>
          <Button variant="secondary" data-initial-focus type="button" disabled={busy} onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button className="tk-danger" type="button" loading={busy} onClick={onConfirm}>
            {busy ? "正在处理…" : confirmLabel}
          </Button>
        </>
      }
    >
      <div className="flex items-start gap-3">
        <AlertTriangle className="mt-0.5 shrink-0 text-amber-600" aria-hidden size={18} />
        <div className="min-w-0">{description}</div>
      </div>
    </Dialog>
  )
}

export function Checkbox({
  label,
  checked,
  onChange,
}: {
  label: string
  checked: boolean
  onChange: (checked: boolean) => void
}) {
  return (
    <label className="flex items-center gap-3 rounded-md border border-white/70 bg-white px-3 py-2 text-sm text-slate-700 ring-1 ring-slate-900/5 transition-colors hover:border-blue-100 hover:bg-blue-50/60">
      <input
        className="h-4 w-4 rounded border-slate-300 text-blue-700 focus:ring-blue-200"
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span>{label}</span>
    </label>
  )
}

export function TextField({
  label,
  value,
  onChange,
  placeholder,
  type = "text",
}: {
  label: string
  value: string
  onChange: (value: string) => void
  placeholder?: string
  type?: string
}) {
  return (
    <label className="tk-field">
      <span className="tk-label">{label}</span>
      <input
        className="tk-input"
        type={type}
        autoComplete={type === "password" ? "new-password" : undefined}
        onFocus={type === "password" ? (event) => event.target.select() : undefined}
        value={value}
        onChange={(event) =>
          onChange(type === "password" ? event.target.value.replace(/•/g, "") : event.target.value)
        }
        placeholder={placeholder}
      />
    </label>
  )
}
