import { useId, useState, type ReactNode } from "react"
import { Check, Pencil, X } from "lucide-react"
import { Popover } from "./controls"
import "./interaction.css"

type ResizeProps = {
  label: string
  initial?: number
  min?: number
  max?: number
  hidden?: boolean
  className?: string
  children: ReactNode
}
export function ResizablePanel({
  label,
  initial = 230,
  min = 120,
  max = 460,
  children,
  className = "",
  hidden,
}: ResizeProps) {
  return (
    <ResizeArea {...{ label, initial, min, max, className, hidden }} vertical>
      {children}
    </ResizeArea>
  )
}
export function SplitPane({
  label,
  initial = 50,
  min = 25,
  max = 75,
  first,
  children,
  className = "",
  hidden,
}: ResizeProps & { first: ReactNode }) {
  return <ResizeArea {...{ label, initial, min, max, first, className, hidden }}>{children}</ResizeArea>
}
function ResizeArea({
  label,
  initial = 50,
  min = 25,
  max = 75,
  first,
  children,
  className,
  hidden,
  vertical,
}: ResizeProps & { first?: ReactNode; vertical?: boolean }) {
  const [size, setSize] = useState(initial)
  const change = (v: number) => setSize(Math.max(min, Math.min(max, Math.round(v))))
  const divider = (
    <div
      role="separator"
      aria-label={label}
      aria-orientation={vertical ? "horizontal" : "vertical"}
      tabIndex={0}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={size}
      aria-valuetext={size + (vertical ? " 像素" : "%")}
      className="tk-divider"
      hidden={hidden}
      onDoubleClick={() => change(initial)}
      onPointerDown={(e) => {
        if (e.button === 0) e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={(e) => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
        const box = e.currentTarget.parentElement!.getBoundingClientRect()
        change(vertical ? e.clientY - box.top : (100 * (e.clientX - box.left)) / box.width)
      }}
      onKeyDown={(e) => {
        const step = vertical ? 16 : 2
        const next: Record<string, number> = {
          Home: min,
          End: max,
          Enter: initial,
          [vertical ? "ArrowUp" : "ArrowLeft"]: size - step,
          [vertical ? "ArrowDown" : "ArrowRight"]: size + step,
        }
        if (typeof next[e.key] === "number") {
          e.preventDefault()
          change(next[e.key])
        }
      }}
    />
  )
  return (
    <div
      className={(vertical ? "tk-resize-panel " : "tk-split-area ") + (className ?? "")}
      data-list-hidden={hidden}
      style={{ ["--tk-pane-size" as string]: size + (vertical ? "px" : "%") }}
    >
      {vertical ? (
        <>
          {children}
          {divider}
        </>
      ) : (
        <>
          {first}
          {divider}
          {children}
        </>
      )}
    </div>
  )
}

export function EditableText({
  value,
  label,
  onSave,
  children,
}: {
  value: string
  label: string
  onSave: (text: string) => Promise<void> | void
  children?: ReactNode
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const start = () => {
    setError("")
    setDraft(value)
  }
  if (draft === null)
    return (
      <div className="tk-inline-name" onDoubleClick={start}>
        {children ?? (
          <button
            type="button"
            onKeyDown={(e) => {
              if (e.key === "F2") start()
            }}
          >
            {value}
          </button>
        )}
        <button type="button" title={label} aria-label={label} onClick={start}>
          <Pencil size={14} />
        </button>
      </div>
    )
  return (
    <form
      className="tk-inline-name"
      onSubmit={async (e) => {
        e.preventDefault()
        if (!draft.trim() || busy) return
        setBusy(true)
        try {
          if (draft.trim() !== value) await onSave(draft.trim())
          setDraft(null)
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        } finally {
          setBusy(false)
        }
      }}
    >
      <input
        autoFocus
        aria-label={label}
        value={draft}
        disabled={busy}
        onFocus={(e) => e.target.select()}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !e.nativeEvent.isComposing) {
            e.stopPropagation()
            setDraft(null)
          }
        }}
      />
      <button aria-label="保存名称" disabled={busy || !draft.trim()}>
        <Check size={14} />
      </button>
      <button type="button" aria-label="取消重命名" disabled={busy} onClick={() => setDraft(null)}>
        <X size={14} />
      </button>
      {error && <span role="alert">{error}</span>}
    </form>
  )
}

export function TagInput({
  label,
  value,
  onChange,
  suggestions = [],
}: {
  label: string
  value: string[]
  onChange: (tags: string[]) => void
  suggestions?: string[]
}) {
  const [draft, setDraft] = useState("")
  const [focused, setFocused] = useState(false)
  const choices = [...new Set(suggestions)]
    .filter((x) => x && !value.includes(x) && x.toLowerCase().includes(draft.toLowerCase()))
    .slice(0, 5)
  function commit(text: string) {
    const tags = [
      ...new Set([
        ...value,
        ...text
          .trim()
          .split(/[\s,，]+/)
          .filter(Boolean),
      ]),
    ]
    if (tags.length !== value.length) onChange(tags)
    setDraft("")
  }
  return (
    <div className="tk-tag-entry">
      {value.map((tag) => (
        <button
          key={tag}
          type="button"
          aria-label={"移除 " + tag}
          onClick={() => onChange(value.filter((x) => x !== tag))}
        >
          {tag}
          <X size={13} />
        </button>
      ))}
      <input
        aria-label={label}
        value={draft}
        placeholder="输入后回车"
        onChange={(e) => {
          setDraft(e.target.value)
          setFocused(true)
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          commit(draft)
          setFocused(false)
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (["Enter", ",", "，", " "].includes(e.key)) {
            e.preventDefault()
            commit(draft)
          }
          if (e.key === "Backspace" && !draft && value.length) onChange(value.slice(0, -1))
          if (e.key === "Escape") {
            e.stopPropagation()
            setDraft("")
            setFocused(false)
          }
        }}
      />
      {focused && choices.length > 0 && (
        <div className="tk-tag-hints">
          {choices.map((tag) => (
            <button
              type="button"
              key={tag}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => commit(tag)}
            >
              {tag}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export function ColorPicker<T extends string>({
  themeAction,
  libraryAction,
  themeLabel,
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string
  value: T
  options: { label: string; value: T; color: string }[]
  themeAction?: () => void
  libraryAction?: () => void
  themeLabel?: string
  onChange: (v: T) => void
  disabled?: boolean
}) {
  const selected = options.find((o) => o.value === value)
  return (
    <Popover
      label={label}
      width={210}
      disabled={disabled}
      button={
        <>
          <span className="tk-swatch" style={{ background: selected?.color }} />
          {themeLabel ?? selected?.label ?? label}
        </>
      }
    >
      {(close) => (
        <div className="tk-swatches">
          {libraryAction && <button type="button" style={{ gridColumn: "1 / -1" }}
            onClick={() => { close(); libraryAction() }}>我的主题</button>}
          {themeAction && <button type="button" style={{ gridColumn: "1 / -1" }}
            onClick={() => { close(); themeAction() }}>图片生成主题</button>}
          {options.map((o) => (
            <button
              key={o.value}
              type="button"
              aria-label={o.label}
              title={o.label}
              aria-pressed={o.value === value}
              onClick={() => {
                onChange(o.value)
                close()
              }}
            >
              <span className="tk-swatch" style={{ background: o.color }} />
              {o.label}
            </button>
          ))}
        </div>
      )}
    </Popover>
  )
}

export function ShortcutRecorder({
  label,
  value,
  onChange,
  conflicts = [],
}: {
  label: string
  value: string
  onChange: (key: string) => void
  conflicts?: string[]
}) {
  const [error, setError] = useState("")
  const [recording, setRecording] = useState(false)
  const id = useId()
  return (
    <div className="tk-form-row">
      <label htmlFor={id} className="tk-label">
        {label}
      </label>
      <input
        id={id}
        className="tk-input"
        readOnly
        value={recording ? "请按下组合键" : value}
        aria-describedby={id + "-msg"}
        onFocus={() => setRecording(true)}
        onClick={() => setRecording(true)}
        onBlur={() => {
          setRecording(false)
          setError("")
        }}
        onKeyDown={(e) => {
          if (e.key === "Tab") return
          e.stopPropagation()
          e.preventDefault()
          if (e.key === "Escape") {
            e.currentTarget.blur()
            return
          }
          if (e.repeat || ["Control", "Shift", "Alt", "Meta"].includes(e.key)) return
          const key = e.code.replace(/^(Key|Digit)/, "")
          if (
            !(e.altKey || e.ctrlKey || e.metaKey) ||
            !/^([A-Z0-9]|F([1-9]|1\d|2[0-4])|Space|Enter)$/.test(key)
          ) {
            setError("请使用 Ctrl 或 Alt 搭配字母、数字、功能键、空格或回车")
            return
          }
          const combo = [
            e.ctrlKey && "Ctrl",
            e.altKey && "Alt",
            e.shiftKey && "Shift",
            e.metaKey && "Win",
            key,
          ]
            .filter(Boolean)
            .join("+")
          const normalize = (v: string) =>
            v.toLowerCase().replace(/\s/g, "").replace("control", "ctrl").split("+").sort().join("+")
          if (conflicts.some((v) => normalize(v) === normalize(combo))) {
            setError("组合键已被占用，请重新录入")
            return
          }
          onChange(combo)
          e.currentTarget.blur()
        }}
      />
      <span id={id + "-msg"} className="text-xs text-muted-foreground">
        {error ? (
          <span role="alert" className="text-red-700">
            {error}
          </span>
        ) : recording ? (
          "按 Esc 取消"
        ) : (
          ""
        )}
      </span>
    </div>
  )
}
