import { useEffect, useRef, useState } from "react"
import type { MouseEvent } from "react"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { Bell, Check, Copy, Folder, ListChecks, Pencil, Pin, X } from "lucide-react"

import { saveStickyNote, startStickyNoteDragWithOffset } from "../../api/stickyNotes"
import type { StickyNote } from "../../types"
import {
  DEFAULT_STICKY_NOTE_COLOR,
  formatStickyReminderTime,
  stickyReminderIsOverdue,
  stickyTaskProgress,
} from "./stickyNoteModel"
import { StickyMarkdownPreview } from "./StickyMarkdownPreview"
import { useNoteTheme } from "./NoteTheme"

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
  const [fold, setFold] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState("")
  const theme = useNoteTheme(note?.id ?? "")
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

  const progress = stickyTaskProgress(note?.content ?? "")
  const reminder = note?.reminder && note.reminder.status !== "completed" ? note.reminder : null
  const overdue = stickyReminderIsOverdue(reminder)

  return (
    <div
      className="tk-sticky-tile-shell"
      data-surface-mode="tile"
      data-theme-mode={theme.mode}
      data-shape={theme.controls?.shape}
      style={{ ...theme.style, ["--sticky-note-color" as string]: note?.color ?? DEFAULT_STICKY_NOTE_COLOR }}
      onMouseDown={handleMouseDown}
      onDoubleClick={handleDoubleClick}>
      <header className="tk-sticky-tile-titlebar">
        <div className="tk-sticky-tile-mark" aria-hidden="true">
          <Pin className="h-3.5 w-3.5" />
        </div>
        <h1 className="tk-sticky-tile-window-title" title={note?.title || "便签"}>
          {note?.title.trim() || "便签"}
        </h1>
        <div className="tk-sticky-tile-controls" data-sticky-no-drag>
          <button
            type="button"
            title={copied ? "已复制" : "复制正文"}
            aria-label={copied ? "已复制正文" : "复制正文"}
            onClick={() => void copyContent()}>
            {copied ? <Check className="h-4 w-4 text-emerald-700" /> : <Copy className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            title="打开便签编辑器（也可双击磁贴）"
            aria-label="打开便签编辑器"
            onClick={() => void onEdit()}>
            <Pencil className="h-3.5 w-3.5" />
          </button>
          <button type="button" title="关闭磁贴" aria-label="关闭磁贴" onClick={() => void onClose()}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {note ? (
        <>
          <main className={fold ? "tk-sticky-tile-content tk-hide-done" : "tk-sticky-tile-content"}>
            {failure && <div role="alert">{failure}</div>}
            <StickyMarkdownPreview content={note.content} noteId={note.id} onEdit={busy || note.systemKind ? undefined : async content => {
              setBusy(true)
              setFailure("")
              try { await saveStickyNote({ ...note, content }) }
              catch { setFailure("待办未保存，请重新打开便签后重试") }
              finally { setBusy(false) }
            }} />
          </main>
          {(note.category || progress.total > 0 || reminder) && (
            <footer className="tk-sticky-tile-meta">
              {note.category && (
                <span className="min-w-0" title={note.category}>
                  <Folder className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{note.category}</span>
                </span>
              )}
              {progress.total > 0 && (
                <button type="button" className="flex items-center gap-1" title={fold ? "展开已完成" : "折叠已完成"} aria-pressed={fold} onClick={() => setFold(!fold)}><ListChecks className="h-3.5 w-3.5" />{progress.completed}/{progress.total}</button>
              )}
              {reminder && (
                <span className={overdue ? "tk-sticky-reminder-overdue" : ""}>
                  <Bell className="h-3.5 w-3.5" />{overdue ? "已到期" : formatStickyReminderTime(reminder.dueAt)}
                </span>
              )}
            </footer>
          )}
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
