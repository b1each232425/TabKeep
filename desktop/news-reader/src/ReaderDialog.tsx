import { useLayoutEffect, useId, useRef, type KeyboardEventHandler, type ReactNode } from "react"
import { X } from "lucide-react"
import "./readerDialog.css"

type Props = {
  title: string
  children: ReactNode
  actions?: ReactNode
  footer?: ReactNode
  onClose: () => void
  compact?: boolean
  onKeyDown?: KeyboardEventHandler<HTMLDialogElement>
}

function tabbable(element: HTMLElement) {
  return element.tabIndex >= 0 && !element.matches(":disabled") && !element.closest("[inert]")
    && element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible"
}

export function ReaderDialog({ title, children, actions, footer, onClose, compact, onKeyDown }: Props) {
  const ref = useRef<HTMLDialogElement>(null)
  const heading = useId()
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  const handleKey: KeyboardEventHandler<HTMLDialogElement> = event => {
    const dialog = event.currentTarget
    if (!(event.target instanceof Element) || event.target.closest("dialog") !== dialog) return
    onKeyDown?.(event)
    if (event.defaultPrevented || event.key !== "Tab" || event.ctrlKey || event.altKey || event.metaKey) return
    // 仅处理首尾，内部的单选组、下拉框等继续使用浏览器的键盘导航。
    const controls = Array.from(dialog.querySelectorAll<HTMLElement>(
      "button, a[href], input, select, textarea, summary, [tabindex], [contenteditable=true]",
    ))
    const first = controls.find(tabbable)
    const last = controls.reverse().find(tabbable)
    if (event.target !== (event.shiftKey ? first : last)) return
    event.preventDefault()
    const next = event.shiftKey ? last : first
    next?.focus()
  }
  return <dialog ref={ref} onKeyDown={handleKey} className="tk-dialog" data-compact={compact} aria-labelledby={heading}
    onCancel={event => {
      // React 会把内层弹窗的取消事件传给外层，一次 Esc 只能关闭当前这一层。
      if (event.target !== event.currentTarget) return
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }}>
    <div className="tk-dialog-layout">
      <div className="tk-dialog-heading">
        <h2 id={heading}>{title}</h2>
        {actions}
        <button type="button" className="tk-dialog-close" aria-label="关闭" onClick={onClose}><X size={18}/></button>
      </div>
      <div className="tk-dialog-content">{children}</div>
      {footer && <div className="tk-dialog-footer">{footer}</div>}
    </div>
  </dialog>
}
