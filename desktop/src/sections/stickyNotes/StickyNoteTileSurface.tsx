import { useEffect, useRef, useState } from "react"
import type { MouseEvent } from "react"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { Copy, FileText, Pin, X } from "lucide-react"

import { startStickyNoteDragWithOffset } from "../../api/stickyNotes"
import type { StickyNote } from "../../types"
import { DEFAULT_STICKY_NOTE_COLOR } from "./stickyNoteModel"
import { StickyMarkdownPreview } from "./StickyMarkdownPreview"

interface StickyNoteTileSurfaceProps {
  note: StickyNote | null
  error?: string
  onEdit: () => void | Promise<void>
  onClose: () => void | Promise<void>
}

type DragCandidate = {
  startX: number
  startY: number
  started: boolean
}

const TILE_DRAG_THRESHOLD = 5

export function StickyNoteTileSurface({
  note,
  error = "",
  onEdit,
  onClose,
}: StickyNoteTileSurfaceProps) {
  const [copied, setCopied] = useState(false)
  const dragCandidate = useRef<DragCandidate | null>(null)
  const suppressDoubleClickUntil = useRef(0)

  useEffect(() => {
    const handleMouseMove = (event: globalThis.MouseEvent) => {
      const candidate = dragCandidate.current
      if (!candidate || candidate.started || !note) return

      const offsetX = event.screenX - candidate.startX
      const offsetY = event.screenY - candidate.startY
      if (offsetX * offsetX + offsetY * offsetY < TILE_DRAG_THRESHOLD ** 2) return

      candidate.started = true
      suppressDoubleClickUntil.current = Date.now() + 500
      void startStickyNoteDragWithOffset(note.id, offsetX, offsetY).catch(() => undefined)
    }
    const handleMouseUp = () => {
      dragCandidate.current = null
    }

    window.addEventListener("mousemove", handleMouseMove)
    window.addEventListener("mouseup", handleMouseUp)
    window.addEventListener("blur", handleMouseUp)
    return () => {
      window.removeEventListener("mousemove", handleMouseMove)
      window.removeEventListener("mouseup", handleMouseUp)
      window.removeEventListener("blur", handleMouseUp)
    }
  }, [note])

  const handleMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || isInteractiveTarget(event.target)) return
    event.preventDefault()
    dragCandidate.current = {
      startX: event.screenX,
      startY: event.screenY,
      started: false,
    }
  }

  const handleDoubleClick = (event: MouseEvent<HTMLDivElement>) => {
    if (
      Date.now() < suppressDoubleClickUntil.current ||
      isInteractiveTarget(event.target)
    ) return
    void onEdit()
  }

  const copyContent = async () => {
    if (!note) return
    try {
      await navigator.clipboard.writeText(note.content)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
    } catch {
      // 剪贴板不可用时，磁贴仍可继续查看。
    }
  }

  const resizeFromCorner = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    dragCandidate.current = null
    event.preventDefault()
    event.stopPropagation()
    void getCurrentWindow().startResizeDragging("SouthEast").catch(() => undefined)
  }

  return (
    <div
      className="tk-sticky-tile-shell"
      data-surface-mode="tile"
      style={{ ["--sticky-note-color" as string]: note?.color ?? DEFAULT_STICKY_NOTE_COLOR }}
      onMouseDown={handleMouseDown}
      onDoubleClick={handleDoubleClick}>
      <header className="tk-sticky-tile-titlebar">
        <div className="tk-sticky-tile-mark" aria-hidden="true">
          <Pin className="h-3.5 w-3.5" />
        </div>
        <span className="tk-sticky-tile-window-title" title={note?.title || "便签"}>
          {note?.title.trim() || "便签"}
        </span>
        <div className="tk-sticky-tile-controls" data-sticky-no-drag>
          <button
            type="button"
            title={copied ? "已复制" : "复制正文"}
            aria-label={copied ? "已复制正文" : "复制正文"}
            onClick={() => void copyContent()}>
            <Copy className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="打开便签编辑器"
            aria-label="打开便签编辑器"
            onClick={() => void onEdit()}>
            <FileText className="h-3.5 w-3.5" />
          </button>
          <button type="button" title="关闭磁贴" aria-label="关闭磁贴" onClick={() => void onClose()}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {note ? (
        <>
          <main className="tk-sticky-tile-content">
            {note.category && <div className="tk-sticky-tile-category">{note.category}</div>}
            <h1>{note.title.trim() || "未命名便签"}</h1>
            <StickyMarkdownPreview content={note.content} noteId={note.id} />
          </main>
          {error && <div className="tk-sticky-tile-error" role="status">{error}</div>}
        </>
      ) : (
        <div className="tk-sticky-tile-loading" role="status">{error || "正在加载便签…"}</div>
      )}

      <div
        className="tk-sticky-tile-resize-handle"
        data-sticky-no-drag
        aria-label="调整磁贴尺寸"
        onMouseDown={resizeFromCorner}
      />
    </div>
  )
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return Boolean(target.closest(
    "button, a, input, textarea, select, [data-sticky-no-drag], .tk-sticky-tile-resize-handle",
  ))
}
