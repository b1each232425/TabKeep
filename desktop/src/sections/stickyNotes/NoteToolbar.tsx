import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Ellipsis } from "lucide-react"
import { TooltipButton } from "../../components/primitives"
import "./stickyEditor.css"

export type NoteTool = {
  key: string
  label: string
  icon: ReactNode
  pressed?: boolean
  danger?: boolean
  title?: string
  run: () => void
}

type Group = { label: string; actions: NoteTool[] }
const priority = ["bold", "task", "mode", "reminder", "pin", "italic", "bulletList", "link", "addImage",
  "openWindow", "code", "split", "heading1", "orderedList", "tile", "quote", "heading2", "find", "history"]

export function NoteToolbar({ groups, disabled, imageBusy }: {
  groups: Group[]
  disabled: boolean
  imageBusy: boolean
}) {
  const row = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [slots, setSlots] = useState(1)
  useLayoutEffect(() => {
    const node = row.current!
    const observer = new ResizeObserver(([entry]) => {
      // 为两组工具间的分隔线留出空间，按钮和间距使用同一套尺寸。
      const step = parseFloat(getComputedStyle(node).getPropertyValue("--tool-step"))
      setSlots(Math.max(1, Math.floor((entry.contentRect.width - 12) / step)))
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!open) return
    const outside = (e: PointerEvent) => {
      if (!popup.current?.contains(e.target as Node)) setOpen(false)
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return
      setOpen(false)
      trigger.current?.focus()
    }
    document.addEventListener("pointerdown", outside)
    document.addEventListener("keydown", escape)
    return () => {
      document.removeEventListener("pointerdown", outside)
      document.removeEventListener("keydown", escape)
    }
  }, [open])

  const [menu, setMenu] = useState("")
  const subgroups = [
    { key: "heading1", name: "标题", keys: ["heading1", "heading2"] },
    { key: "bulletList", name: "列表", keys: ["bulletList", "orderedList"] },
  ]
  const all = groups.flatMap(group => group.actions)
  const tools = all.filter(t => !["heading2", "orderedList"].includes(t.key))
  const available = priority.filter(key => tools.some(tool => tool.key === key && !tool.danger))
  const more = tools.length > slots || available.length < tools.length
  const visible = new Set(available.slice(0, more ? slots - 1 : slots))
  const blocked = (tool: NoteTool) => disabled || (tool.key === "addImage" && imageBusy)
  const plainButton = (tool: NoteTool) => (
    <TooltipButton key={tool.key} plain type="button" className="tk-note-tool"
      label={tool.title || tool.label} aria-label={tool.label} aria-pressed={tool.pressed}
      disabled={blocked(tool)} onMouseDown={event => event.preventDefault()} onClick={tool.run}>
      {tool.icon}
    </TooltipButton>
  )
  const button = (tool: NoteTool) => {
    const group = subgroups.find(g => g.key === tool.key)
    if (!group) return plainButton(tool)
    const options = all.filter(t => group.keys.includes(t.key))
    const active = options.find(t => t.pressed)
    return <div key={tool.key} className="tk-note-group" onBlur={e => {
      if (!e.currentTarget.contains(e.relatedTarget as Node)) setMenu("")
    }} onKeyDown={e => { if (e.key === "Escape") setMenu("") }}>
      <button type="button" className="tk-note-tool" aria-label={group.name} title={group.name} disabled={disabled}
        aria-expanded={menu === tool.key} aria-pressed={!!active} onClick={() => setMenu(menu === tool.key ? "" : tool.key)}>
        {active?.icon ?? tool.icon}
      </button>
      {menu === tool.key && <div className="tk-note-options">
        {options.map(t => <button type="button" key={t.key} aria-pressed={t.pressed} onClick={() => { setMenu(""); t.run() }}>{t.icon}{t.label}</button>)}
      </div>}
    </div>
  }
  const notes = groups[groups.length - 1]
  return (
    <div ref={row} className="tk-note-tools" role="toolbar" aria-label="便签工具">
      {groups.slice(0, -1).flatMap(group => group.actions.filter(t => visible.has(t.key)).map(button))}
      <div className="tk-note-actions">
        {notes.actions.filter(t => visible.has(t.key)).map(button)}
        {more && <div ref={popup} onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false)
        }}>
          <TooltipButton ref={trigger} plain className="tk-note-tool" type="button" label="更多工具"
            aria-expanded={open} disabled={disabled} onClick={() => setOpen(!open)}>
            <Ellipsis size={17} />
          </TooltipButton>
          {open && <div role="group" aria-label="更多工具" className="tk-sticky-action-overflow-menu">
            {groups.map(group => {
              const hidden = group.actions.filter(t => !visible.has(subgroups.find(g => g.keys.includes(t.key))?.key ?? t.key))
              return hidden.length > 0 && (
                <div className="tk-sticky-action-overflow-section" key={group.label}>
                  <span className="tk-sticky-action-overflow-heading">{group.label}</span>
                  {hidden.map(tool => (
                    <button key={tool.key} type="button" disabled={blocked(tool)} aria-pressed={tool.pressed}
                      className={"tk-sticky-action-overflow-item" + (tool.danger ? " tk-sticky-action-overflow-item-danger" : "")}
                      onClick={() => { setOpen(false); tool.run() }}>
                      {tool.icon}{tool.label}
                    </button>
                  ))}
                </div>
              )
            })}
          </div>}
        </div>}
      </div>
    </div>
  )
}
