import { TooltipButton } from "../../components/primitives"
import { useCallback, useEffect, useRef, useState } from "react"
import type { MouseEvent } from "react"
import { listen } from "@tauri-apps/api/event"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { Minus, StickyNote as StickyNoteIcon, X } from "lucide-react"

import {
  cancelStickyNoteSurfaceModeRequest,
  closeStickyNoteTile,
  deleteStickyNote,
  getStickyNote,
  listStickyNoteCategories,
  setStickyNoteSurfaceMode,
} from "../../api/stickyNotes"
import { DESKTOP_URL } from "../../api/client"
import { FeedbackLog } from "../../components/primitives"
import type { StickyNote, StickyNoteSurfaceMode } from "../../types"
import { DEFAULT_STICKY_NOTE_COLOR } from "./stickyNoteModel"
import { requestStickyEditorFlush, StickyNoteEditor } from "./StickyNoteEditor"
import { StickyNoteTileSurface } from "./StickyNoteTileSurface"

type StickyNotesChangedPayload = {
  action?: string
  noteId?: string | null
}

interface StickyNoteWindowProps {
  initialSurfaceMode?: StickyNoteSurfaceMode
}

export function StickyNoteWindow({ initialSurfaceMode = "editor" }: StickyNoteWindowProps) {
  const noteId = getStickyNoteId()
  const [surfaceMode, setSurfaceMode] = useState<StickyNoteSurfaceMode>(() => {
    const queryMode = new URLSearchParams(window.location.search).get("surface")
    return queryMode === "tile" ? "tile" : initialSurfaceMode
  })
  const surfaceModeRef = useRef(surfaceMode)
  surfaceModeRef.current = surfaceMode
  const switchingSurface = useRef(false)
  const [note, setNote] = useState<StickyNote | null>(null)
  const [categories, setCategories] = useState<string[]>([])
  const [error, setError] = useState("")
  const closing = useRef(false)

  const loadNote = useCallback(async () => {
    if (!noteId) {
      setError("便签窗口缺少 noteId，请从主窗口重新打开。")
      return
    }
    try {
      const loaded = await getStickyNote(noteId)
      setNote(loaded)
      setError("")
      void postStickyWindowDebugResult({
        ok: true,
        phase: "note-loaded",
        noteId: loaded.id,
        windowLabel: getCurrentWindow().label,
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(message)
      void postStickyWindowDebugResult({
        ok: false,
        phase: "note-load-error",
        noteId,
        windowLabel: getCurrentWindow().label,
        error: message,
      })
    }
  }, [noteId])

  const loadCategories = useCallback(async () => {
    try {
      const loaded = await listStickyNoteCategories()
      setCategories(loaded)
    } catch {
      setCategories([])
    }
  }, [])

  const switchSurfaceMode = useCallback(async (
    mode: StickyNoteSurfaceMode,
    flushEditor: boolean,
  ) => {
    if (!noteId) throw new Error("便签编号缺失，无法切换显示模式")
    if (switchingSurface.current) throw new Error("便签显示模式正在切换，请稍后重试")
    if (surfaceModeRef.current === mode) {
      if (flushEditor) await setStickyNoteSurfaceMode(noteId, mode)
      return
    }

    switchingSurface.current = true
    try {
      if (flushEditor && surfaceModeRef.current === "editor") {
        const saved = await flushBeforeLeaving(noteId)
        if (!saved) throw new Error("便签未能保存，暂时无法切换显示模式")
        setNote(saved)
      }
      await setStickyNoteSurfaceMode(noteId, mode)
      surfaceModeRef.current = mode
      setSurfaceMode(mode)
      setError("")
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(message)
      throw err
    } finally {
      switchingSurface.current = false
    }
  }, [noteId])

  useEffect(() => {
    const root = document.getElementById("root")
    document.documentElement.classList.add("tk-sticky-window-page")
    document.body.classList.add("tk-sticky-window-page")
    root?.classList.add("tk-sticky-window-page")
    let cancelled = false
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (cancelled) return
        const currentWindow = getCurrentWindow()
        void currentWindow
          .show()
          .then(() => currentWindow.setFocus())
          .catch(() => undefined)
      })
    })
    return () => {
      cancelled = true
      document.documentElement.classList.remove("tk-sticky-window-page")
      document.body.classList.remove("tk-sticky-window-page")
      root?.classList.remove("tk-sticky-window-page")
    }
  }, [])

  useEffect(() => {
    const root = document.getElementById("root")
    const pageElements = [document.documentElement, document.body, root].filter(Boolean)
    for (const element of pageElements) {
      element?.classList.toggle("tk-sticky-tile-page", surfaceMode === "tile")
    }
    return () => {
      for (const element of pageElements) element?.classList.remove("tk-sticky-tile-page")
    }
  }, [surfaceMode])

  useEffect(() => {
    void loadNote()
  }, [loadNote])

  useEffect(() => {
    if (surfaceMode === "editor") void loadCategories()
  }, [loadCategories, surfaceMode])

  useEffect(() => {
    let disposed = false
    const unlisteners: Array<() => void> = []
    const register = (promise: Promise<() => void>) => {
      void promise.then((unlisten) => {
        if (disposed) unlisten()
        else unlisteners.push(unlisten)
      }).catch(() => undefined)
    }

    register(
      listen<{ noteId?: string; mode?: StickyNoteSurfaceMode }>(
        "sticky-note-surface-mode",
        (event) => {
          const payload = event.payload
          if (
            payload.noteId !== noteId ||
            (payload.mode !== "editor" && payload.mode !== "tile")
          ) return
          surfaceModeRef.current = payload.mode
          setSurfaceMode(payload.mode)
        },
      ),
    )
    register(
      listen<{ noteId?: string; mode?: StickyNoteSurfaceMode }>(
        "sticky-note-surface-mode-request",
        (event) => {
          const payload = event.payload
          if (
            payload.noteId !== noteId ||
            (payload.mode !== "editor" && payload.mode !== "tile")
          ) return
          void switchSurfaceMode(payload.mode, true).catch(() => {
            void cancelStickyNoteSurfaceModeRequest(noteId).catch(() => undefined)
          })
        },
      ),
    )

    return () => {
      disposed = true
      for (const unlisten of unlisteners) unlisten()
    }
  }, [noteId, switchSurfaceMode])

  useEffect(() => {
    if (!note) return
    const surfaceTitle = surfaceMode === "tile" ? "磁贴" : "便签"
    void getCurrentWindow().setTitle(`TabKeep ${surfaceTitle} - ${stickyWindowTitle(note)}`)
  }, [note, surfaceMode])

  const flushAndDestroyWindow = useCallback(async () => {
    if (closing.current) return
    closing.current = true
    try {
      if (!note) {
        await getCurrentWindow().destroy()
        return
      }
      const saved = await flushBeforeLeaving(note.id)
      if (!saved) throw new Error("便签未能保存，窗口保持打开")
      setNote(saved)
      await getCurrentWindow().destroy()
    } catch (err) {
      closing.current = false
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [note])

  const destroyWindow = useCallback(async () => {
    if (closing.current) return
    closing.current = true
    try {
      await getCurrentWindow().destroy()
    } catch (err) {
      closing.current = false
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  const closeTile = useCallback(async () => {
    if (!noteId) {
      await destroyWindow()
      return
    }
    try {
      await closeStickyNoteTile(noteId)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [destroyWindow, noteId])

  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | undefined

    getCurrentWindow().onCloseRequested((event) => {
      event.preventDefault()
      if (closing.current) return
      if (surfaceModeRef.current === "tile") void destroyWindow()
      else void flushAndDestroyWindow()
    }).then((value) => {
      if (disposed) {
        value()
      } else {
        unlisten = value
      }
    }).catch((err) => {
      setError(err instanceof Error ? err.message : String(err))
    })

    return () => {
      disposed = true
      unlisten?.()
    }
  }, [destroyWindow, flushAndDestroyWindow])

  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | undefined

    listen<StickyNotesChangedPayload>("sticky-notes-changed", (event) => {
      const payload = event.payload ?? {}
      if (payload.action === "category") {
        void loadCategories()
        void loadNote()
        return
      }
      if (payload.noteId !== noteId) return
      if (payload.action === "delete") {
        closing.current = true
        void getCurrentWindow().destroy()
        return
      }
      void loadNote()
    }).then((value) => {
      if (disposed) {
        value()
      } else {
        unlisten = value
      }
    }).catch((err) => {
      setError(err instanceof Error ? err.message : String(err))
    })

    return () => {
      disposed = true
      unlisten?.()
    }
  }, [loadCategories, loadNote, noteId])

  const deleteNote = async (target: StickyNote) => {
    try {
      await deleteStickyNote(target.id)
      closing.current = true
      await getCurrentWindow().destroy()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(message)
      throw new Error(message)
    }
  }

  const toggleTile = async (_target: StickyNote) => {
    try {
      await switchSurfaceMode("tile", false)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const startDrag = async (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || event.detail > 1) return
    try {
      await getCurrentWindow().startDragging()
    } catch {
      // Native dragging may be rejected if the pointer is already released.
    }
  }

  const stopControlDrag = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
  }

  const closeWindow = () => {
    if (surfaceModeRef.current === "tile") void destroyWindow()
    else void flushAndDestroyWindow()
  }

  const minimizeWindow = () => {
    void getCurrentWindow().minimize()
  }

  return (
    <div
      className="tk-sticky-window-shell tk-sticky-window-shell-note"
      style={{ ["--sticky-note-color" as string]: note?.color || DEFAULT_STICKY_NOTE_COLOR }}>
      {note ? (
        surfaceMode === "tile" ? (
          <StickyNoteTileSurface
            note={note}
            error={error}
            onEdit={() => switchSurfaceMode("editor", false)}
            onClose={closeTile}
          />
        ) : (
          <>
            <StickyNoteEditor
              titlebar={{
                onMouseDown: startDrag,
                content: (
                  <>
                    <div className="tk-sticky-window-title">
                      <StickyNoteIcon className="tk-sticky-window-title-mark" aria-hidden="true" />
                      <span>{note.systemKind === "dailyPoetry" ? "今日诗笺" : "便签"}</span>
                    </div>
                    <div className="tk-sticky-window-controls">
                      <TooltipButton plain
                        type="button"
                        label="最小化"
                        aria-label="最小化便签窗口"
                        onMouseDown={stopControlDrag}
                        onClick={minimizeWindow}>
                        <Minus className="h-3.5 w-3.5" />
                      </TooltipButton>
                      <TooltipButton plain
                        type="button"
                        label="关闭"
                        aria-label="关闭便签窗口"
                        onMouseDown={stopControlDrag}
                        onClick={closeWindow}>
                        <X className="h-3.5 w-3.5" />
                      </TooltipButton>
                    </div>
                  </>
                ),
              }}
              note={note}
              compact
              categories={categories}
              onSaved={saved => { setNote(saved); setError("") }}
              onToggleTile={toggleTile}
              tileOpen={false}
              onDelete={note.systemKind === "dailyPoetry" ? undefined : deleteNote}
            />
            {error && <FeedbackLog className="mx-3 mb-2" tone="error">{error}</FeedbackLog>}
          </>
        )
      ) : (
        <div className="tk-sticky-window-loading">{error || "正在加载便签..."}</div>
      )}
    </div>
  )
}

function getStickyNoteId(): string {
  const fromQuery = new URLSearchParams(window.location.search).get("noteId")?.trim()
  if (fromQuery) return fromQuery
  try {
    return stickyNoteIdFromWindowLabel(getCurrentWindow().label)
  } catch {
    return ""
  }
}

function stickyNoteIdFromWindowLabel(label: string): string {
  const stickyMatch = label.match(
    /^sticky-note-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:--\d+)?$/i,
  )
  if (stickyMatch?.[1]) return stickyMatch[1]

  return label.startsWith("sticky-note-") ? label.slice("sticky-note-".length) : ""
}

function stickyWindowTitle(note: StickyNote): string {
  const title = note.title.trim()
  if (title) return title.slice(0, 24)
  const firstLine = note.content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
  return firstLine ? firstLine.slice(0, 24) : "未命名"
}

async function postStickyWindowDebugResult(payload: unknown) {
  const env = (import.meta as ImportMeta & {
    env?: Record<string, string | boolean | undefined>
  }).env
  if (env?.PROD === true) return
  try {
    await fetch(`${DESKTOP_URL}/debug/sticky/frontend-result`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
  } catch {
    // Debug-only reporting must not affect sticky note editing.
  }
}

async function flushBeforeLeaving(id: string): Promise<StickyNote | null> {
  let timer: number | undefined
  try {
    return await Promise.race([
      requestStickyEditorFlush(id),
      new Promise<null>(resolve => { timer = window.setTimeout(() => resolve(null), 2500) }),
    ])
  } finally {
    window.clearTimeout(timer)
  }
}
