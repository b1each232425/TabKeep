import { useCallback, useEffect, useState } from "react"
import type { MouseEvent } from "react"
import { listen } from "@tauri-apps/api/event"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { Copy, FileText, Pin, X } from "lucide-react"

import { getStickyNote, openStickyNoteWindow } from "../../api/stickyNotes"
import type { StickyNote } from "../../types"
import { DEFAULT_STICKY_NOTE_COLOR } from "./stickyNoteModel"
import { StickyMarkdownPreview } from "./StickyMarkdownPreview"

type StickyNotesChangedPayload = {
  action?: string
  noteId?: string | null
}

export function StickyNoteTileWindow() {
  const noteId = new URLSearchParams(window.location.search).get("noteId")?.trim() ?? ""
  const [note, setNote] = useState<StickyNote | null>(null)
  const [error, setError] = useState("")
  const [copied, setCopied] = useState(false)

  const loadNote = useCallback(async () => {
    if (!noteId) {
      setError("磁贴窗口缺少便签编号，请从便签工具栏重新打开。")
      return
    }
    try {
      setNote(await getStickyNote(noteId))
      setError("")
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [noteId])

  useEffect(() => {
    const root = document.getElementById("root")
    document.documentElement.classList.add("tk-sticky-tile-page")
    document.body.classList.add("tk-sticky-tile-page")
    root?.classList.add("tk-sticky-tile-page")

    return () => {
      document.documentElement.classList.remove("tk-sticky-tile-page")
      document.body.classList.remove("tk-sticky-tile-page")
      root?.classList.remove("tk-sticky-tile-page")
    }
  }, [])

  useEffect(() => {
    void loadNote()
  }, [loadNote])

  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | undefined
    listen<StickyNotesChangedPayload>("sticky-notes-changed", (event) => {
      if (event.payload?.noteId === noteId || event.payload?.action === "category") {
        void loadNote()
      }
    }).then((value) => {
      if (disposed) value()
      else unlisten = value
    }).catch((err) => {
      setError(err instanceof Error ? err.message : String(err))
    })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [loadNote, noteId])

  const startDrag = (event: MouseEvent<HTMLElement>) => {
    if (
      event.button !== 0 ||
      (event.target instanceof Element && event.target.closest("button"))
    ) return
    void getCurrentWindow().startDragging().catch(() => undefined)
  }

  const copyContent = async () => {
    if (!note) return
    try {
      await navigator.clipboard.writeText(note.content)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
    } catch (err) {
      setError(err instanceof Error ? err.message : "复制失败")
    }
  }

  const openEditor = async () => {
    if (!note) return
    try {
      await openStickyNoteWindow(note.id)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const closeTile = async () => {
    try {
      await getCurrentWindow().destroy()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const resizeFromCorner = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.stopPropagation()
    void getCurrentWindow().startResizeDragging("SouthEast").catch(() => undefined)
  }

  return (
    <div
      className="tk-sticky-tile-shell"
      style={{ ["--sticky-note-color" as string]: note?.color ?? DEFAULT_STICKY_NOTE_COLOR }}>
      <header className="tk-sticky-tile-titlebar" onMouseDown={startDrag}>
        <div className="tk-sticky-tile-mark" aria-hidden="true">
          <Pin className="h-3.5 w-3.5" />
        </div>
        <span className="tk-sticky-tile-window-title" title={note?.title || "便签"}>
          {note?.title.trim() || "便签"}
        </span>
        <div className="tk-sticky-tile-controls">
          <button
            type="button"
            title={copied ? "已复制" : "复制正文"}
            aria-label={copied ? "已复制正文" : "复制正文"}
            onClick={() => void copyContent()}>
            <Copy className="h-3.5 w-3.5" />
          </button>
          <button type="button" title="打开便签编辑器" aria-label="打开便签编辑器" onClick={() => void openEditor()}>
            <FileText className="h-3.5 w-3.5" />
          </button>
          <button type="button" title="取消磁贴" aria-label="取消磁贴" onClick={() => void closeTile()}>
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
        aria-hidden="true"
        onMouseDown={resizeFromCorner}
      />
    </div>
  )
}
