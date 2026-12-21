import { useEffect, useId, useRef, type ReactNode } from "react"
import { X } from "lucide-react"
import "./readerDialog.css"

type Props = {
  title: string
  children: ReactNode
  actions?: ReactNode
  footer?: ReactNode
  onClose: () => void
  compact?: boolean
}

export function ReaderDialog({ title, children, actions, footer, onClose, compact }: Props) {
  const ref = useRef<HTMLDialogElement>(null)
  const heading = useId()
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return <dialog ref={ref} className="tk-dialog" data-compact={compact} aria-labelledby={heading}
    onCancel={event => { event.preventDefault(); onClose() }}>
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
