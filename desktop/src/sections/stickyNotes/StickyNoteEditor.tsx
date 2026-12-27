import { NoteArchive } from "./NoteArchive"
import "./richNote.css"
import type { Editor } from "@tiptap/react"
import { FilePenLine, History, Search, FileCode2 } from "lucide-react"
import { NoteToolbar, type NoteTool } from "./NoteToolbar"
import { TooltipButton, TooltipScope } from "../../components/primitives"
import { ColorPicker, SelectMenu } from "../../components"
import { useNoteTheme } from "./NoteTheme"
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import {
  Bell,
  BellOff,
  Bold,
  CheckCircle2,
  Clock3,
  Columns2,
  Code2,
  ExternalLink,
  Heading1,
  Heading2,
  ImagePlus,
  Italic,
  Link,
  List,
  ListOrdered,
  ListChecks,
  Pin,
  Quote,
  StickyNote as StickyNoteIcon,
  Trash2,
  X,
} from "lucide-react"

import {
  cancelStickyNoteReminder,
  completeStickyNoteReminder,
  getStickyNote,
  saveStickyNote,
  saveStickyNoteImage,
  setStickyNoteReminder,
  snoozeStickyNoteReminder,
} from "../../api/stickyNotes"
import { ConfirmDialog, FeedbackLog } from "../../components/primitives"
import type { StickyNote, StickyNoteDraft } from "../../types"
import { editorFlushes, pendingDrafts, type StickySave } from "./stickyDrafts"
import {
  DEFAULT_STICKY_NOTE_COLOR,
  formatStickyReminderTime,
  formatStickyNoteTime,
  stickyReminderIsOverdue,
  stickyTaskProgress,
  stickyNoteSignature,
  stickyNoteTitle,
} from "./stickyNoteModel"
import { StickyMarkdownPreview } from "./StickyMarkdownPreview"
import {
  listKey,
  continueMarkdownList,
  indentMarkdownSelection,
  insertMarkdownAtSelection,
  prefixMarkdownLines,
  wrapMarkdownSelection,
  type MarkdownEditResult,
} from "./stickyMarkdownEditing"

interface StickyNoteEditorProps {
  note: StickyNote
  locate?: string
  titlebar?: { content: React.ReactNode; onMouseDown: React.MouseEventHandler<HTMLDivElement> }
  compact?: boolean
  categories?: string[]
  onSaved?: (note: StickyNote) => void
  onDelete?: (note: StickyNote) => void | Promise<void>
  onOpenWindow?: (note: StickyNote) => void
  onToggleTile?: (note: StickyNote) => void | Promise<void>
  tileOpen?: boolean
  onCategoryChange?: (note: StickyNote, category: string) => void | Promise<void>
}

type StickySaveState = "idle" | "dirty" | "saving" | "error"
type MarkdownAction =
  | "bold"
  | "italic"
  | "link"
  | "code"
  | "heading1"
  | "heading2"
  | "bulletList"
  | "orderedList"
  | "quote"
  | "task"

// 右键可操作非当前便签。切换时仍在保存的便签也要等自己的保存结果。
export async function requestStickyEditorFlush(id: string, inactiveNote?: StickyNote): Promise<StickyNote | null> {
  const flush = editorFlushes.get(id)
  if (!flush) return inactiveNote?.id === id && !pendingDrafts.has(id) ? inactiveNote : null
  const saved = await (typeof flush === "function" ? flush() : flush)
  return saved?.id === id ? saved : null
}

const MAX_STICKY_IMAGE_BYTES = 12 * 1024 * 1024
const STICKY_NOTE_CONFLICT_PREFIX = "STICKY_NOTE_CONFLICT:"
const SUPPORTED_STICKY_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
])

export function StickyNoteEditor(props: StickyNoteEditorProps) {
  // 快速切回同一条时，等上个编辑器写完，避免用列表里的旧版本初始化草稿。
  const [finishing, setFinishing] = useState(() => {
    const previous = editorFlushes.get(props.note.id)
    return typeof previous === "function" ? undefined : previous
  })
  useEffect(() => {
    if (!finishing) return
    let disposed = false
    void finishing.then(saved => {
      if (disposed) return
      if (saved && saved.revision > props.note.revision) props.onSaved?.(saved)
      setFinishing(undefined)
    })
    return () => { disposed = true }
  }, [finishing, props.note.revision, props.onSaved])
  if (finishing) return <div role="status">正在保存便签…</div>
  return <StickyNoteEditorContent {...props} />
}

function StickyNoteEditorContent({
  note,
  locate,
  titlebar,
  compact = false,
  categories = [],
  onSaved,
  onDelete,
  onOpenWindow,
  onToggleTile,
  tileOpen = false,
  onCategoryChange,
}: StickyNoteEditorProps) {
  const [draft, setDraft] = useState<StickyNoteDraft>(() => pendingDrafts.get(note.id) ?? noteToDraft(note))
  const prefersSource = (content: string) =>
    /^(?:\s*<|.*\|.*\||\s*\d+[.)]\s+\[[ xX]\]|---\s*$|\s*\[[^\]]+\]:)|[^\n ]\n(?!\n|[-*+#> ]|\d+[.)])\S/m.test(content)
  const [source, setSource] = useState(() => prefersSource(draft.content))
  const [richModule, setRichModule] = useState<typeof import("./RichNote")>()
  const [rich, setRich] = useState<Editor | null>(null)
  const [, repaint] = useState(0)
  const [linkOpen, setLinkOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [hideDone, setHideDone] = useState(false)
  const [find, setFind] = useState<string | null>(null)
  const [missing, setMissing] = useState(false)
  const findInput = useRef<HTMLInputElement>(null)
  const acknowledged = useRef(note)
  const [recovered, setRecovered] = useState(() => pendingDrafts.has(note.id))
  const theme = useNoteTheme(note.id)
  const [error, setError] = useState("")
  const saveFailure = useRef<"error" | "conflict" | null>(null)
  const saveConflict = saveFailure.current === "conflict"
  const [saveState, setSaveState] = useState<StickySaveState>("idle")
  const [deleteRequested, setDeleteRequested] = useState(false)
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)
  const [imageBusy, setImageBusy] = useState(false)
  const [imageDragging, setImageDragging] = useState(false)
  const [reminderOpen, setReminderOpen] = useState(false)
  const [splitView, setSplitView] = useState(false)
  const [splitRatio, setSplitRatio] = useState(50)
  const [customReminderAt, setCustomReminderAt] = useState(() =>
    toDateTimeLocalValue(nextReminderDate(24 * 60)),
  )
  useEffect(() => {
    setReminderOpen(false)
    setDeleteConfirmOpen(false)
    setCustomReminderAt(toDateTimeLocalValue(nextReminderDate(24 * 60)))
  }, [note.id])

  const lastSavedSignature = useRef(stickyNoteSignature(noteToDraft(note)))
  const latestDraft = useRef(draft)
  const contentInput = useRef<HTMLTextAreaElement | null>(null)
  const editorContent = useRef<HTMLDivElement | null>(null)
  const imagePicker = useRef<HTMLInputElement | null>(null)
  const imageProcessing = useRef<Promise<boolean> | null>(null)
  const saveTimer = useRef<number | null>(null)
  const saving = useRef<StickySave | null>(null)
  const savingSignature = useRef<string | null>(null)
  const onSavedRef = useRef(onSaved)
  onSavedRef.current = onSaved
  const deleting = useRef(false)

  useEffect(() => {
    if (!compact || note.systemKind === "dailyPoetry") return
    const frame = window.requestAnimationFrame(() => {
      if (document.activeElement === document.body) contentInput.current?.focus()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [compact, note.id, note.systemKind])


  useEffect(() => {
    if (note.revision <= acknowledged.current.revision) return
    const next = noteToDraft(note)
    const nextSignature = stickyNoteSignature(next)
    if (nextSignature === savingSignature.current) return
    const currentSignature = stickyNoteSignature(latestDraft.current)
    const hasLocalChanges = currentSignature !== lastSavedSignature.current
    if (hasLocalChanges && currentSignature !== nextSignature) {
      pendingDrafts.set(note.id, latestDraft.current)
      saveFailure.current = "conflict"
      setSaveState("error")
      setError("便签已在另一个窗口更新，当前修改仍保留在这里")
      return
    }
    acknowledged.current = note
    pendingDrafts.delete(note.id)
    setRecovered(false)
    setDraft(next)
    latestDraft.current = next
    lastSavedSignature.current = nextSignature
    deleting.current = false
    setDeleteRequested(false)
    setSaveState("idle")
    saveFailure.current = null
    setError("")
  }, [note.id, note.revision])

  const clearPendingSave = useCallback(() => {
    if (saveTimer.current === null) return
    window.clearTimeout(saveTimer.current)
    saveTimer.current = null
  }, [])

  // 失焦、自动保存和导出可能同时触发。共用一次保存，在写入期间继续输入则接着保存最新稿。
  const persistIfChanged = useCallback((): StickySave => {
    clearPendingSave()
    if (saving.current) return saving.current

    const saveLatest = async (): StickySave => {
      let imageFailed = false
      while (!deleting.current && !saveFailure.current) {
        if (imageProcessing.current) {
          if (!(await imageProcessing.current)) imageFailed = true
          continue
        }
        const next = latestDraft.current
        const signature = stickyNoteSignature(next)
        if (signature === lastSavedSignature.current) {
          setSaveState("idle")
          return imageFailed ? null : acknowledged.current
        }

        savingSignature.current = stickyNoteSignature({ ...next, title: next.title.trim() })
        if (!imageFailed) setError("")
        setSaveState("saving")
        try {
          if (next.revision !== acknowledged.current.revision) {
            throw new Error("STICKY_NOTE_CONFLICT:便签已更新，请先确认最新内容")
          }
          const saved = await saveStickyNote(next)
          if (saved.id !== note.id) throw new Error("未能确认保存的便签，请重试")
          if (saveFailure.current || deleting.current) return null
          acknowledged.current = saved
          const savedDraft = noteToDraft(saved)
          lastSavedSignature.current = stickyNoteSignature(savedDraft)
          const current = stickyNoteSignature(latestDraft.current)
          if (current !== signature && current !== lastSavedSignature.current) {
            latestDraft.current = { ...latestDraft.current, revision: saved.revision }
            setDraft(latestDraft.current)
            continue
          }
          pendingDrafts.delete(note.id)
          setRecovered(false)
          latestDraft.current = savedDraft
          setDraft(savedDraft)
          setSaveState("idle")
          onSavedRef.current?.(saved)
        } catch (err) {
          const conflict = isStickyNoteConflict(err)
          if (!conflict && stickyNoteSignature(latestDraft.current) !== signature) continue
          pendingDrafts.set(note.id, latestDraft.current)
          saveFailure.current = conflict ? "conflict" : "error"
          setError(stickyNoteErrorMessage(err))
          setSaveState("error")
          return null
        } finally {
          savingSignature.current = null
        }
      }
      return null
    }

    saving.current = saveLatest().finally(() => { saving.current = null })
    return saving.current
  }, [clearPendingSave, note.id])

  const toggleTile = useCallback(async () => {
    if (!onToggleTile) return
    try {
      const saved = await persistIfChanged()
      if (saved) await onToggleTile(saved)
    } catch (err) {
      setError(stickyNoteErrorMessage(err))
    }
  }, [onToggleTile, persistIfChanged])

  useEffect(() => {
    const signature = stickyNoteSignature(draft)
    if (signature === lastSavedSignature.current || deleting.current || saveFailure.current) return

    const timer = window.setTimeout(() => {
      saveTimer.current = null
      void persistIfChanged()
    }, 360)
    saveTimer.current = timer
    return () => {
      if (saveTimer.current === timer) saveTimer.current = null
      window.clearTimeout(timer)
    }
  }, [draft, persistIfChanged])

  useLayoutEffect(() => {
    editorFlushes.set(note.id, persistIfChanged)
    return () => {
      const pending = persistIfChanged()
      editorFlushes.set(note.id, pending)
      void pending.finally(() => {
        if (editorFlushes.get(note.id) === pending) editorFlushes.delete(note.id)
      })
    }
  }, [note.id, persistIfChanged])

  const updateDraft = (partial: Partial<StickyNoteDraft>) => {
    const next = { ...latestDraft.current, ...partial }
    latestDraft.current = next
    setDraft(next)
    if (saveFailure.current === "conflict") {
      pendingDrafts.set(note.id, next)
      return
    }
    if (saveFailure.current) {
      saveFailure.current = null
      setError("")
    }
    const unchanged = stickyNoteSignature(next) === lastSavedSignature.current
    if (unchanged) {
      pendingDrafts.delete(note.id)
      setRecovered(false)
    }
    setSaveState(unchanged ? "idle" : "dirty")
  }

  const updateAndPersist = async (partial: Partial<StickyNoteDraft>) => {
    updateDraft(partial)
    await persistIfChanged()
  }

  const pendingEdit = useRef<MarkdownEditResult | null>(null)
  useLayoutEffect(() => {
    const edit = pendingEdit.current
    pendingEdit.current = null
    if (!edit || edit.value !== draft.content) return
    contentInput.current?.focus()
    contentInput.current?.setSelectionRange(edit.selectionStart, edit.selectionEnd)
  })

  const applyMarkdownEdit = (edit: MarkdownEditResult) => {
    const input = contentInput.current
    if (input && input.value !== edit.value) {
      const before = input.value
      let from = 0, tail = 0
      while (from < before.length && before[from] === edit.value[from]) from++
      while (tail < Math.min(before.length, edit.value.length) - from && before.at(-tail-1) === edit.value.at(-tail-1)) tail++
      input.focus()
      input.setSelectionRange(from, before.length - tail)
      document.execCommand("insertText", false, edit.value.slice(from, edit.value.length - tail))
      input.setSelectionRange(edit.selectionStart, edit.selectionEnd)
    }
    pendingEdit.current = edit
    updateDraft({ content: edit.value })
  }

  const applyMarkdownAction = (action: MarkdownAction) => {
    if (!source && rich) {
      const c = rich.chain().focus()
      switch (action) {
        case "bold": return c.toggleBold().run()
        case "italic": return c.toggleItalic().run()
        case "code": return c.toggleCode().run()
        case "link": return setLinkOpen(true)
        case "heading1": return c.toggleHeading({ level: 1 }).run()
        case "heading2": return c.toggleHeading({ level: 2 }).run()
        case "bulletList": return c.toggleBulletList().run()
        case "orderedList": return c.toggleOrderedList().run()
        case "task": return c.toggleTaskList().run()
        case "quote": return c.toggleBlockquote().run()
      }
    }
    const textarea = contentInput.current
    if (!textarea) return
    const { value, selectionStart, selectionEnd } = textarea
    const edit = (() => {
      switch (action) {
        case "bold":
          return wrapMarkdownSelection(value, selectionStart, selectionEnd, "**")
        case "italic":
          return wrapMarkdownSelection(value, selectionStart, selectionEnd, "_")
        case "link":
          return wrapMarkdownSelection(
            value,
            selectionStart,
            selectionEnd,
            "[",
            "](https://)",
            "链接文字",
          )
        case "code":
          return wrapMarkdownSelection(value, selectionStart, selectionEnd, "`", "`", "代码")
        case "heading1":
          return prefixMarkdownLines(value, selectionStart, selectionEnd, "# ")
        case "heading2":
          return prefixMarkdownLines(value, selectionStart, selectionEnd, "## ")
        case "bulletList":
          return prefixMarkdownLines(value, selectionStart, selectionEnd, "- ")
        case "orderedList":
          return prefixMarkdownLines(value, selectionStart, selectionEnd, "1. ")
        case "quote":
          return prefixMarkdownLines(value, selectionStart, selectionEnd, "> ")
        case "task":
          return prefixMarkdownLines(value, selectionStart, selectionEnd, "- [ ] ")
      }
    })()
    applyMarkdownEdit(edit)
  }

  const handleEditorKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    if ((event.altKey && ["ArrowUp", "ArrowDown"].includes(event.key)) || event.key === "Backspace") {
      const { value, selectionStart, selectionEnd } = event.currentTarget
      const edit = listKey(value, selectionStart, selectionEnd, event.key)
      if (edit) {
        event.preventDefault()
        applyMarkdownEdit(edit)
      }
      return
    }
    if (event.key === "Enter" && event.shiftKey) {
      const { value, selectionStart, selectionEnd } = event.currentTarget
      const line = value.slice(0, selectionStart).split("\n").pop() ?? ""
      const marker = line.match(/^\s*(?:[-*+]|\d+[.)])\s+/)
      if (marker && continueMarkdownList(value, selectionStart, selectionEnd)) {
        event.preventDefault()
        const br = "  \n" + " ".repeat(marker[0].length)
        const caret = selectionStart + br.length
        applyMarkdownEdit({ value: value.slice(0, selectionStart) + br + value.slice(selectionEnd), selectionStart: caret, selectionEnd: caret })
      }
      return
    }
    if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const { value, selectionStart, selectionEnd } = event.currentTarget
      const edit = continueMarkdownList(value, selectionStart, selectionEnd)
      if (edit) {
        event.preventDefault()
        applyMarkdownEdit(edit)
      }
      return
    }
    if (event.key === "Tab") {
      event.preventDefault()
      applyMarkdownEdit(
        indentMarkdownSelection(
          event.currentTarget.value,
          event.currentTarget.selectionStart,
          event.currentTarget.selectionEnd,
          event.shiftKey,
        ),
      )
      return
    }
    if (!(event.ctrlKey || event.metaKey)) return
    const action =
      event.key.toLowerCase() === "b"
        ? "bold"
        : event.key.toLowerCase() === "i"
          ? "italic"
          : event.key.toLowerCase() === "k"
            ? "link"
            : null
    if (!action) return
    event.preventDefault()
    applyMarkdownAction(action)
  }

  const insertImages = (files: File[]) => {
    if (imageProcessing.current || files.length === 0) return
    imageProcessing.current = addImages(files).finally(() => { imageProcessing.current = null })
  }

  const addImages = async (files: File[]): Promise<boolean> => {
    setImageBusy(true)
    if (!saveFailure.current) setError("")
    try {
      const images: { src: string, alt: string }[] = []
      const markdown: string[] = []
      for (const file of files) {
        if (!SUPPORTED_STICKY_IMAGE_TYPES.has(file.type)) {
          throw new Error("仅支持 PNG、JPEG、GIF 和 WebP 图片")
        }
        if (file.size > MAX_STICKY_IMAGE_BYTES) {
          throw new Error("图片过大，单张不能超过 12 MB")
        }
        const dataUrl = await readFileAsDataUrl(file)
        const asset = await saveStickyNoteImage(note.id, dataUrl)
        const alt = file.name.replace(/\.[^.]+$/, "").replace(/[[\]]/g, "")
        images.push({ src: asset.markdownUrl, alt })
        markdown.push(`![${alt}](${asset.markdownUrl})`)
      }

      if (!source && rich && !rich.isDestroyed) {
        const inserted = rich.chain().focus().insertContent(images.map(attrs => ({ type: "image", attrs }))).run()
        if (!inserted) throw new Error("无法在当前位置插入图片，请换个位置再试")
        return true
      }
      const textarea = contentInput.current
      const value = latestDraft.current.content
      const selectionStart = textarea?.selectionStart ?? value.length
      const selectionEnd = textarea?.selectionEnd ?? value.length
      applyMarkdownEdit(
        insertMarkdownAtSelection(value, selectionStart, selectionEnd, markdown.join("\n")),
      )
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      return false
    } finally {
      setImageBusy(false)
      setImageDragging(false)
    }
  }

  const handleImagePaste = (event: React.ClipboardEvent<HTMLElement>) => {
    const files = getImageFiles(event.clipboardData)
    if (files.length === 0) return
    event.preventDefault()
    event.stopPropagation()
    void insertImages(files)
  }

  const handleImageDrop = (event: React.DragEvent<HTMLElement>) => {
    const files = getImageFiles(event.dataTransfer)
    if (files.length === 0) return
    event.preventDefault()
    event.stopPropagation()
    setImageDragging(false)
    void insertImages(files)
  }

  const requestDelete = async () => {
    if (!onDelete || deleteRequested) return
    setDeleteConfirmOpen(false)
    if (!(await persistIfChanged())) return
    deleting.current = true
    setDeleteRequested(true)
    clearPendingSave()
    try {
      await onDelete(note)
    } catch (err) {
      deleting.current = false
      setDeleteRequested(false)
      setSaveState(stickyNoteSignature(latestDraft.current) === lastSavedSignature.current ? "idle" : "dirty")
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const isSystemNote = note.systemKind === "dailyPoetry"
  const effectiveViewMode = isSystemNote ? "preview" : "edit"
  const needsRichEditor = effectiveViewMode === "edit" && !source
  // 磁贴、只读诗笺和源码模式不需要富文本编辑器，加载失败时仍可以编辑 Markdown。
  useEffect(() => {
    if (!needsRichEditor || richModule) return
    let cancelled = false
    void import("./RichNote").then(module => {
      if (!cancelled) setRichModule(module)
    }).catch(() => {
      if (cancelled) return
      setSource(true)
      setError("富文本编辑器未能加载，已切换到 Markdown 源码。")
    })
    return () => { cancelled = true }
  }, [needsRichEditor, richModule])
  const showSplitView = splitView && !isSystemNote
  const reminder = note.reminder
  const reminderActive = reminder && reminder.status !== "completed"
  const reminderOverdue = stickyReminderIsOverdue(reminder)
  const taskProgress = stickyTaskProgress(draft.content)
  const categoryOptions = Array.from(new Set(categories.filter(Boolean)))
  const editorModeClass = compact ? "tk-sticky-editor-compact" : "tk-sticky-editor-main"
  const saveStateLabel = {
    idle: "已保存",
    dirty: "待保存",
    saving: "保存中…",
    error: "保存失败",
  }[saveState]

  const resizeSplitView = (clientX: number) => {
    const bounds = editorContent.current?.getBoundingClientRect()
    if (!bounds || bounds.width <= 8) return
    const availableWidth = bounds.width - 8
    const nextRatio = ((clientX - bounds.left - 4) / availableWidth) * 100
    setSplitRatio(Math.max(30, Math.min(70, nextRatio)))
  }

  const markdownGroups: { label: string; actions: NoteTool[] }[] = [
    {
      label: "文字格式",
      actions: [
        { key: "bold", label: "加粗", icon: <Bold className="h-4 w-4" />, run: () => applyMarkdownAction("bold") },
        { key: "italic", label: "斜体", icon: <Italic className="h-4 w-4" />, run: () => applyMarkdownAction("italic") },
        { key: "link", label: "链接", icon: <Link className="h-4 w-4" />, run: () => applyMarkdownAction("link") },
        { key: "code", label: "行内代码", icon: <Code2 className="h-4 w-4" />, run: () => applyMarkdownAction("code") },
      ],
    },
    {
      label: "段落结构",
      actions: [
        { key: "heading1", label: "一级标题", icon: <Heading1 className="h-4 w-4" />, run: () => applyMarkdownAction("heading1") },
        { key: "heading2", label: "二级标题", icon: <Heading2 className="h-4 w-4" />, run: () => applyMarkdownAction("heading2") },
        { key: "bulletList", label: "项目列表", icon: <List className="h-4 w-4" />, run: () => applyMarkdownAction("bulletList") },
        { key: "orderedList", label: "编号列表", icon: <ListOrdered className="h-4 w-4" />, run: () => applyMarkdownAction("orderedList") },
        { key: "quote", label: "引用", icon: <Quote className="h-4 w-4" />, run: () => applyMarkdownAction("quote") },
        { key: "task", label: "任务列表", icon: <ListChecks className="h-4 w-4" />, run: () => applyMarkdownAction("task") },
      ],
    },
    {
      label: "插入",
      actions: [
        { key: "addImage", label: "添加图片", icon: <ImagePlus className="h-4 w-4" />, run: () => imagePicker.current?.click() },
      ],
    },
  ]

  if (rich && !source) {
    for (const tool of markdownGroups.flatMap(g => g.actions)) {
      if (tool.key === "addImage") continue
      tool.pressed = tool.key.startsWith("heading") ? rich.isActive("heading", { level: Number(tool.key.at(-1)) })
        : rich.isActive(tool.key === "task" ? "taskList" : tool.key === "quote" ? "blockquote" : tool.key)
    }
  }
  const search = (term: string, next = false) => {
    const needle = term.toLowerCase()
    if (!needle) return
    const input = contentInput.current
    if (input) {
      const text = input.value.toLowerCase()
      let at = text.indexOf(needle, next ? input.selectionEnd : 0)
      if (at < 0) at = text.indexOf(needle)
      setMissing(at < 0)
      if (at >= 0) {
        input.focus()
        input.setSelectionRange(at, at + term.length)
        input.scrollTop = input.scrollHeight * at / text.length - input.clientHeight / 2
      }
    } else if (rich) {
      const hits: number[] = []
      rich.state.doc.descendants((node, pos) => {
        if (!node.isText) return
        const text = node.text!.toLowerCase()
        for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length)) hits.push(pos + i)
      })
      setMissing(!hits.length)
      const from = hits.find(i => !next || i >= rich.state.selection.to) ?? hits[0]
      if (from != null) rich.chain().focus().setTextSelection({ from, to: from + term.length }).scrollIntoView().run()
    }
  }
  useEffect(() => {
    if (locate) search(locate)
  }, [locate, rich])
  const openFind = () => { setFind(find ?? locate ?? ""); requestAnimationFrame(() => findInput.current?.select()) }
  const noteActions: NoteTool[] = [
    { key: "mode", label: source ? "富文本编辑" : "Markdown 源码", icon: source ? <FilePenLine size={16}/> : <FileCode2 size={16}/>,
      run: () => {
        if (source && prefersSource(draft.content) && !window.confirm("富文本编辑可能改变表格、换行或特殊格式，继续切换？")) return
        setSource(!source)
        setLinkOpen(false)
      } },
    { key: "find", label: "查找正文 (Ctrl+F)", icon: <Search size={16}/>, run: openFind },
    { key: "history", label: "历史版本", icon: <History size={16}/>, run: () => void persistIfChanged().then(saved => { if (saved) setHistoryOpen(true) }) },
    ...(!compact && onOpenWindow
      ? [{
          key: "openWindow",
          label: "打开小窗",
          icon: <ExternalLink className="h-4 w-4" />,
          run: () => {
            void persistIfChanged().then((saved) => {
              if (saved) onOpenWindow(saved)
            })
          },
        }]
      : []),
    ...(onToggleTile
      ? [{
          key: "tile",
          label: tileOpen ? "取消磁贴" : "钉为磁贴",
          icon: <StickyNoteIcon className="h-4 w-4" />,
          pressed: tileOpen,
          run: () => void toggleTile(),
        }]
      : []),
    {
      key: "split",
      label: showSplitView ? "关闭分栏阅读" : "分栏阅读",
      icon: <Columns2 className="h-4 w-4" />,
      pressed: showSplitView,
      run: () => setSplitView((current) => !current),
    },
    {
      key: "reminder",
      label: reminderOpen ? "收起提醒设置" : reminderActive ? "查看提醒" : "设置提醒",
      icon: <Bell className="h-4 w-4" />,
      pressed: Boolean(reminderActive),
      title: reminderActive ? formatStickyReminderTime(reminder.dueAt) : "设置提醒",
      run: () => setReminderOpen((current) => !current),
    },
    {
      key: "pin",
      label: draft.pinned ? "取消置顶" : "置顶",
      icon: <Pin className="h-4 w-4" />,
      pressed: draft.pinned,
      run: () => void updateAndPersist({ pinned: !latestDraft.current.pinned }),
    },
    ...(onDelete
      ? [{
          key: "delete",
          label: "删除便签",
          icon: <Trash2 className="h-4 w-4" />,
          danger: true,
          run: () => setDeleteConfirmOpen(true),
        }]
      : []),
  ]

  const toolbar = effectiveViewMode === "edit" && (
        <>
          <NoteToolbar key={note.id} disabled={deleteRequested || (needsRichEditor && !rich)} imageBusy={imageBusy}
            groups={[...markdownGroups, { label: "便签操作", actions: noteActions }]} />
            <input
              ref={imagePicker}
              className="hidden"
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              multiple
              tabIndex={-1}
              onChange={(event) => {
                const files = Array.from(event.currentTarget.files ?? [])
                event.currentTarget.value = ""
                void insertImages(files)
              }}
            />
        </>
      )

  const themeProps = {
    "data-theme-mode": theme.mode,
    "data-shape": theme.controls?.shape,
    style: { ...theme.style, ["--sticky-note-color" as string]: draft.color ?? DEFAULT_STICKY_NOTE_COLOR },
  }
  return (
    <TooltipScope>
    {titlebar && (
      <div className="tk-sticky-window-titlebar" {...themeProps} onMouseDown={titlebar.onMouseDown}>
        {titlebar.content}
      </div>
    )}
    <article
      className={`tk-sticky-editor ${editorModeClass}`}
      onKeyDownCapture={e => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && !isSystemNote) { e.preventDefault(); openFind() }
      }}
      data-save-state={saveState}
      data-system-kind={note.systemKind ?? undefined}
      aria-busy={deleteRequested}
      data-surface={theme.controls?.surface}
      {...themeProps}>
      {theme.panel}
      {!isSystemNote && (
        <input
          className="tk-sticky-title-input"
          aria-label="便签标题"
          value={draft.title}
          disabled={deleteRequested}
          onChange={(event) => updateDraft({ title: event.target.value })}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return
            event.preventDefault()
            if (source) contentInput.current?.focus()
            else rich?.commands.focus("start")
          }}
          onBlur={() => void persistIfChanged()}
          placeholder="便签标题"
        />
      )}

      {reminderOpen && !isSystemNote && (
        <div className="tk-sticky-reminder-panel" role="group" aria-label="提醒设置"
          onKeyDown={(event) => {
            if (event.key === "Escape") setReminderOpen(false)
          }}>
          <div className="tk-sticky-reminder-heading">
            <div>
              <strong>提醒</strong>
              <span>{reminderLabel(reminder)}</span>
            </div>
            {reminder && (
              <TooltipButton plain
                className="tk-icon-button"
                type="button"
                label="取消提醒"
                aria-label="取消提醒"
                onClick={() => {
                  void runReminderAction(async () => cancelStickyNoteReminder(note.id))
                }}>
                <BellOff className="h-4 w-4" />
              </TooltipButton>
            )}
            <TooltipButton plain type="button" className="tk-icon-button" label="收起提醒" aria-label="收起提醒" onClick={() => setReminderOpen(false)}>
              <X className="h-4 w-4" />
            </TooltipButton>
          </div>
          <div className="tk-sticky-reminder-presets">
            <button type="button" onClick={() => void setReminder(nextReminderDate(30))}>
              30 分钟后
            </button>
            <button type="button" onClick={() => void setReminder(nextReminderDate(60))}>
              1 小时后
            </button>
            <button type="button" disabled={todayAt(20, 0) <= new Date()} onClick={() => void setReminder(todayAt(20, 0))}>
              今天晚上
            </button>
            <button type="button" onClick={() => void setReminder(tomorrowAt(9, 0))}>
              明天上午
            </button>
          </div>
          <div className="tk-sticky-reminder-custom">
            <input
              type="datetime-local"
              aria-label="自定义提醒时间"
              value={customReminderAt}
              min={toDateTimeLocalValue(nextReminderDate(1))}
              onChange={(event) => setCustomReminderAt(event.target.value)}
            />
            <button
              type="button"
              onClick={() => {
                const dueAt = new Date(customReminderAt)
                if (Number.isNaN(dueAt.getTime()) || dueAt <= new Date()) {
                  setError("请选择晚于当前时间的提醒")
                  return
                }
                void setReminder(dueAt)
              }}>
              设置
            </button>
          </div>
          {reminderActive && (
            <div className="tk-sticky-reminder-actions">
              <button
                type="button"
                onClick={() => void runReminderAction(() => snoozeStickyNoteReminder(note.id, 10))}>
                <Clock3 className="h-3.5 w-3.5" />
                延后 10 分钟
              </button>
              <button
                type="button"
                onClick={() => void runReminderAction(() => snoozeStickyNoteReminder(note.id, 60))}>
                延后 1 小时
              </button>
              <button
                type="button"
                onClick={() => void runReminderAction(() => completeStickyNoteReminder(note.id))}>
                <CheckCircle2 className="h-3.5 w-3.5" />
                完成
              </button>
            </div>
          )}
        </div>
      )}

      {toolbar}
      {recovered && <div role="status">已找回未保存的修改</div>}
      {historyOpen && <NoteArchive id={note.id} close={() => setHistoryOpen(false)}
        restore={item => { setSource(true); void updateAndPersist({ title: item.title, content: item.content }) }}/>}
      {linkOpen && rich && richModule && <richModule.NoteLink editor={rich} close={() => setLinkOpen(false)} />}
      {find !== null && <form className="tk-note-find" onSubmit={e => { e.preventDefault(); search(find, true) }}
        onKeyDown={e => { if (e.key === "Escape") setFind(null) }}>
        <input ref={findInput} placeholder="查找正文" value={find} onChange={e => { setFind(e.target.value); setMissing(false) }}/>
        {missing && <small>未找到</small>}<button>下一处</button><button type="button" onClick={() => setFind(null)}>关闭</button>
      </form>}
      <div
        onPasteCapture={!source ? handleImagePaste : undefined}
        onDropCapture={!source ? handleImageDrop : undefined}
        ref={editorContent}
        className={`tk-sticky-editor-content ${hideDone ? "tk-hide-done" : ""} tk-sticky-view-${effectiveViewMode}${showSplitView ? " tk-sticky-editor-content-split" : ""}`}
        style={
          showSplitView
            ? { gridTemplateColumns: `minmax(0, ${splitRatio}fr) 8px minmax(0, ${100 - splitRatio}fr)` }
            : undefined
        }>
        {needsRichEditor && !richModule && <div className="tk-sticky-window-loading" role="status">正在打开编辑器…</div>}
        {needsRichEditor && richModule && <richModule.RichNote id={note.id} value={draft.content}
          autoFocus={compact} report={editor => { setRich(editor); repaint(i => i + 1) }}
          change={content => updateDraft({ content })} link={() => setLinkOpen(true)} />}
        {effectiveViewMode === "edit" && source && (
          <textarea
            ref={contentInput}
            className="tk-sticky-content-input"
            value={draft.content}
            disabled={deleteRequested}
            onChange={(event) => updateDraft({ content: event.target.value })}
            onKeyDown={handleEditorKeyDown}
            onPaste={event => {
              handleImagePaste(event)
              if (event.defaultPrevented) return
              const { value, selectionStart, selectionEnd } = event.currentTarget
              const text = event.clipboardData.getData("text/plain")
              if (!text.includes("\n") || text.length > 5000 || text.split("\n").length > 100) return
              const edit = listKey(value, selectionStart, selectionEnd, "paste", text)
              if (edit) { event.preventDefault(); applyMarkdownEdit(edit) }
            }}
            onDrop={handleImageDrop}
            onDragOver={(event) => {
              if (getImageFiles(event.dataTransfer).length === 0) return
              event.preventDefault()
              event.dataTransfer.dropEffect = "copy"
              setImageDragging(true)
            }}
            onDragLeave={() => setImageDragging(false)}
            onBlur={() => {
              if (!compact) void persistIfChanged()
            }}
            aria-label="便签正文"
            placeholder="写下想法或待办…"
          />
        )}
        {showSplitView && (
          <>
            <div
              className="tk-sticky-split-divider"
              role="separator"
              aria-label="调整编辑与阅读区域宽度"
              aria-orientation="vertical"
              aria-valuemin={30}
              aria-valuemax={70}
              aria-valuenow={Math.round(splitRatio)}
              aria-valuetext={`编辑区 ${Math.round(splitRatio)}%`}
              tabIndex={0}
              onPointerDown={(event) => {
                event.preventDefault()
                event.currentTarget.setPointerCapture(event.pointerId)
                resizeSplitView(event.clientX)
              }}
              onPointerMove={(event) => {
                if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                  resizeSplitView(event.clientX)
                }
              }}
              onPointerUp={(event) => {
                if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                  event.currentTarget.releasePointerCapture(event.pointerId)
                }
              }}
              onPointerCancel={(event) => {
                if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                  event.currentTarget.releasePointerCapture(event.pointerId)
                }
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                  event.preventDefault()
                  const delta = event.key === "ArrowLeft" ? -5 : 5
                  setSplitRatio((current) => Math.max(30, Math.min(70, current + delta)))
                }
              }}
            />
            <section className="tk-sticky-split-preview" aria-label="Markdown 阅读预览">
              <div className="tk-sticky-split-preview-heading">阅读预览</div>
              <StickyMarkdownPreview onEdit={content => {
                if (source) applyMarkdownEdit({ value: content, selectionStart: contentInput.current?.selectionStart ?? 0, selectionEnd: contentInput.current?.selectionEnd ?? 0 })
                else if (rich) rich.commands.setContent(content, { contentType: "markdown" })
              }} noteId={note.id} content={draft.content} />
            </section>
          </>
        )}
        {effectiveViewMode === "edit" && imageDragging && (
          <div className="tk-sticky-image-drop-hint">松开以添加图片</div>
        )}
        {effectiveViewMode === "preview" && (
          <StickyMarkdownPreview noteId={note.id} content={draft.content} />
        )}
      </div>
      <div className="tk-sticky-editor-footer">
        <div className="tk-sticky-footer-meta">
          {!isSystemNote && (
            <>
            <SelectMenu label="便签分类" value={draft.category??""} disabled={deleteRequested}
              options={[{value:"",label:"未分类"},...categoryOptions.map(value=>({value,label:value}))]}
              onChange={category=>{
                if (onCategoryChange) {
                  void persistIfChanged().then((saved) => {
                    if (saved) void onCategoryChange(saved, category)
                  })
                } else {
                  void updateAndPersist({ category })
                }
              }}/>
            <ColorPicker label="便签颜色" value={draft.color??DEFAULT_STICKY_NOTE_COLOR} disabled={deleteRequested}
              themeAction={theme.open} libraryAction={theme.library} themeLabel={theme.label}
              options={["#eaf4ff","#fff3cd","#def5e6","#ffe6ec","#eee7ff","#e8edf3"].map((color,i)=>({value:color,color,label:["浅蓝","淡黄","薄荷","浅粉","淡紫","雾灰"][i]}))}
              onChange={color=>{ theme.reset(); void updateAndPersist({color}) }}/>
            </>
          )}
          {!isSystemNote && (
            <span className="tk-sticky-save-state" data-state={saveState} aria-live="polite">
              {imageBusy ? "正在添加图片…" : saveStateLabel}
            </span>
          )}
          {!isSystemNote && draft.content.trim().length > 0 && <span className="tk-sticky-character-count">{draft.content.trim().length} 字符</span>}
          {!isSystemNote && taskProgress.total > 0 && (
            <button type="button" aria-pressed={hideDone} onClick={() => setHideDone(!hideDone)}>{taskProgress.completed}/{taskProgress.total} 项完成 · {hideDone ? "展开" : "折叠"}</button>
          )}
          {!isSystemNote && reminderActive && (
            <span className={reminderOverdue ? "tk-sticky-reminder-overdue" : ""}>
              <Bell className="h-3 w-3" />
              {reminderOverdue
                ? "已到期"
                : formatStickyReminderTime(reminder.dueAt)}
            </span>
          )}
        </div>
        <span className="tk-sticky-updated">更新于 {formatStickyNoteTime(note.updatedAt)}</span>
      </div>
      {error && (
        <FeedbackLog
          className="mt-2 shrink-0"
          tone="error"
          action={saveConflict ? (
            <button
              type="button"
              className="tk-feedback-log-action-button"
              onClick={() => { if (window.confirm("放弃本地修改并加载最新内容？")) void reloadLatestNote() }}>
              载入最新内容
            </button>
          ) : saveState === "error" && (
            <button
              type="button"
              className="tk-feedback-log-action-button"
              onClick={() => {
                saveFailure.current = null
                void persistIfChanged()
              }}>
              重试保存
            </button>
          )}>
          {error}
        </FeedbackLog>
      )}
      {!isSystemNote && <ConfirmDialog
        open={deleteConfirmOpen}
        title="删除便签？"
        description={
          <>
            「{stickyNoteTitle(note)}」将移入回收站，可从便签列表恢复。
          </>
        }
        confirmLabel="删除"
        busy={deleteRequested}
        onCancel={() => setDeleteConfirmOpen(false)}
        onConfirm={() => {
          void requestDelete()
        }}
      />}
    </article>
    </TooltipScope>
  )

  async function setReminder(dueAt: Date) {
    if (dueAt <= new Date()) {
      setError("请选择晚于当前时间的提醒")
      return
    }
    await runReminderAction(() => setStickyNoteReminder(note.id, dueAt.toISOString()))
    setReminderOpen(false)
  }

  async function runReminderAction(action: () => Promise<StickyNote>) {
    try {
      const saved = await persistIfChanged()
      if (!saved) return
      setError("")
      const updated = await action()
      onSaved?.(updated)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  async function reloadLatestNote() {
    try {
      const previous = latestDraft.current
      const latest = await getStickyNote(note.id)
      if (previous !== latestDraft.current) {
        setError("读取期间有新的修改，已保留你的编辑。请再次确认是否载入。")
        return
      }
      pendingDrafts.delete(note.id)
      setRecovered(false)
      acknowledged.current = latest
      const next = noteToDraft(latest)
      latestDraft.current = next
      setDraft(next)
      lastSavedSignature.current = stickyNoteSignature(next)
      saveFailure.current = null
      setSaveState("idle")
      setError("")
      onSaved?.(latest)
    } catch (err) {
      setError(stickyNoteErrorMessage(err))
    }
  }
}

function getImageFiles(dataTransfer: DataTransfer): File[] {
  const files = Array.from(dataTransfer.files).filter((file) =>
    SUPPORTED_STICKY_IMAGE_TYPES.has(file.type),
  )
  if (files.length > 0) return files
  return Array.from(dataTransfer.items)
    .filter((item) => item.kind === "file" && SUPPORTED_STICKY_IMAGE_TYPES.has(item.type))
    .map((item) => item.getAsFile())
    .filter((file): file is File => Boolean(file))
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result)
      } else {
        reject(new Error("读取图片失败"))
      }
    }
    reader.onerror = () => reject(new Error("读取图片失败"))
    reader.readAsDataURL(file)
  })
}

function noteToDraft(note: StickyNote): StickyNoteDraft {
  return {
    id: note.id,
    revision: note.revision,
    title: note.title,
    content: note.content,
    color: note.color ?? DEFAULT_STICKY_NOTE_COLOR,
    pinned: note.pinned,
    category: note.category,
    viewMode: "edit",
  }
}

function isStickyNoteConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes(STICKY_NOTE_CONFLICT_PREFIX)
}

function stickyNoteErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const prefixIndex = message.indexOf(STICKY_NOTE_CONFLICT_PREFIX)
  return prefixIndex >= 0
    ? message.slice(prefixIndex + STICKY_NOTE_CONFLICT_PREFIX.length)
    : message
}

function reminderLabel(reminder: StickyNote["reminder"]): string {
  if (!reminder) return "选择提醒时间"
  if (reminder.status === "completed") return "已完成"
  if (stickyReminderIsOverdue(reminder)) {
    return `已到期 · ${formatStickyReminderTime(reminder.dueAt)}`
  }
  return formatStickyReminderTime(reminder.dueAt)
}

function nextReminderDate(minutes: number): Date {
  return new Date(Date.now() + minutes * 60_000)
}

function todayAt(hours: number, minutes: number): Date {
  const date = new Date()
  date.setHours(hours, minutes, 0, 0)
  if (date <= new Date()) date.setDate(date.getDate() + 1)
  return date
}

function tomorrowAt(hours: number, minutes: number): Date {
  const date = new Date()
  date.setDate(date.getDate() + 1)
  date.setHours(hours, minutes, 0, 0)
  return date
}

function toDateTimeLocalValue(date: Date): string {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
  return local.toISOString().slice(0, 16)
}
