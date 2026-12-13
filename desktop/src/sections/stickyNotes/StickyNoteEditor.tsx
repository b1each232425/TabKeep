import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import {
  Bell,
  BellOff,
  Bold,
  CheckCircle2,
  Clock3,
  Columns2,
  Code2,
  Ellipsis,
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
  indentMarkdownSelection,
  insertMarkdownAtSelection,
  prefixMarkdownLines,
  wrapMarkdownSelection,
  type MarkdownEditResult,
} from "./stickyMarkdownEditing"

interface StickyNoteEditorProps {
  note: StickyNote
  compact?: boolean
  categories?: string[]
  onSaved?: (note: StickyNote) => void
  onDelete?: (note: StickyNote) => void | Promise<void>
  onOpenWindow?: (note: StickyNote) => void
  onToggleTile?: (note: StickyNote) => void | Promise<void>
  tileOpen?: boolean
  onCategoryChange?: (note: StickyNote, category: string) => void | Promise<void>
}

type StickyFlushEvent = CustomEvent<{ done?: (saved: StickyNote | null) => void }>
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

type StickyOverflowAction = {
  key: string
  label: string
  icon: ReactNode
  pressed?: boolean
  danger?: boolean
  title?: string
  run: () => void
}

const MAX_STICKY_IMAGE_BYTES = 12 * 1024 * 1024
const STICKY_NOTE_CONFLICT_PREFIX = "STICKY_NOTE_CONFLICT:"
const SUPPORTED_STICKY_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
])

export function StickyNoteEditor({
  note,
  compact = false,
  categories = [],
  onSaved,
  onDelete,
  onOpenWindow,
  onToggleTile,
  tileOpen = false,
  onCategoryChange,
}: StickyNoteEditorProps) {
  const [draft, setDraft] = useState<StickyNoteDraft>(() => noteToDraft(note))
  const [error, setError] = useState("")
  const [saveConflict, setSaveConflict] = useState(false)
  const [saveState, setSaveState] = useState<StickySaveState>("idle")
  const [deleteRequested, setDeleteRequested] = useState(false)
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)
  const [imageBusy, setImageBusy] = useState(false)
  const [imageDragging, setImageDragging] = useState(false)
  const [reminderOpen, setReminderOpen] = useState(false)
  const [splitView, setSplitView] = useState(false)
  const [splitRatio, setSplitRatio] = useState(50)
  const [moreActionsOpen, setMoreActionsOpen] = useState(false)
  const [visibleToolbarActionKeys, setVisibleToolbarActionKeys] = useState<string[] | null>(null)
  const [imageStatusVisible, setImageStatusVisible] = useState(false)
  const [customReminderAt, setCustomReminderAt] = useState(() =>
    toDateTimeLocalValue(nextReminderDate(24 * 60)),
  )
  const lastSavedSignature = useRef(stickyNoteSignature(noteToDraft(note)))
  const latestDraft = useRef(draft)
  const contentInput = useRef<HTMLTextAreaElement | null>(null)
  const editorContent = useRef<HTMLDivElement | null>(null)
  const formatToolbar = useRef<HTMLDivElement | null>(null)
  const formatToolbarMeasure = useRef<HTMLDivElement | null>(null)
  const moreActionsRoot = useRef<HTMLDivElement | null>(null)
  const moreActionsTrigger = useRef<HTMLButtonElement | null>(null)
  const imagePicker = useRef<HTMLInputElement | null>(null)
  const imageProcessing = useRef(false)
  const saveTimer = useRef<number | null>(null)
  const saveQueue = useRef<Promise<StickyNote | null>>(Promise.resolve(null))
  const deleting = useRef(false)
  latestDraft.current = draft

  useEffect(() => {
    if (!compact || note.systemKind === "dailyPoetry") return
    const frame = window.requestAnimationFrame(() => contentInput.current?.focus())
    return () => window.cancelAnimationFrame(frame)
  }, [compact, note.id, note.systemKind])

  useEffect(() => {
    if (!moreActionsOpen) return

    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!moreActionsRoot.current?.contains(event.target as Node)) {
        setMoreActionsOpen(false)
      }
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      setMoreActionsOpen(false)
      moreActionsTrigger.current?.focus()
    }

    document.addEventListener("pointerdown", closeOnOutsidePointer)
    document.addEventListener("keydown", closeOnEscape)
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer)
      document.removeEventListener("keydown", closeOnEscape)
    }
  }, [moreActionsOpen])

  useEffect(() => {
    const next = noteToDraft(note)
    const nextSignature = stickyNoteSignature(next)
    const currentSignature = stickyNoteSignature(latestDraft.current)
    const hasLocalChanges = currentSignature !== lastSavedSignature.current
    if (hasLocalChanges && currentSignature !== nextSignature) {
      setSaveConflict(true)
      setSaveState("error")
      setError("便签已在另一个窗口更新，当前修改仍保留在这里")
      return
    }
    setDraft(next)
    latestDraft.current = next
    lastSavedSignature.current = nextSignature
    deleting.current = false
    setDeleteRequested(false)
    setSaveState("idle")
    setSaveConflict(false)
    setError("")
    setMoreActionsOpen(false)
  }, [note.id, note.revision])

  const clearPendingSave = useCallback(() => {
    if (saveTimer.current === null) return
    window.clearTimeout(saveTimer.current)
    saveTimer.current = null
  }, [])

  const persist = useCallback((next: StickyNoteDraft): Promise<StickyNote | null> => {
    if (deleting.current) return Promise.resolve(null)
    const requestSignature = stickyNoteSignature(next)
    setError("")
    setSaveState("saving")

    const saveTask = saveQueue.current
      .catch(() => null)
      .then(async () => {
        if (deleting.current) return null
        try {
          const saved = await saveStickyNote(next)
          if (deleting.current) return saved
          if (stickyNoteSignature(latestDraft.current) === requestSignature) {
            const savedDraft = noteToDraft(saved)
            latestDraft.current = savedDraft
            setDraft(savedDraft)
            lastSavedSignature.current = stickyNoteSignature(savedDraft)
            setSaveState("idle")
            setSaveConflict(false)
            onSaved?.(saved)
          } else {
            setSaveState("dirty")
          }
          return saved
        } catch (err) {
          if (!deleting.current && stickyNoteSignature(latestDraft.current) === requestSignature) {
            const message = stickyNoteErrorMessage(err)
            setError(message)
            setSaveConflict(isStickyNoteConflict(err))
            setSaveState("error")
          }
          return null
        }
      })

    saveQueue.current = saveTask.catch(() => null)
    return saveTask
  }, [onSaved])

  const persistLatestAfterQueue = useCallback(async (): Promise<StickyNote | null> => {
    const queuedDraft = latestDraft.current
    const queuedSignature = stickyNoteSignature(queuedDraft)
    const saved = await persist(queuedDraft)
    if (!deleting.current && stickyNoteSignature(latestDraft.current) !== queuedSignature) {
      return persistLatestAfterQueue()
    }
    return saved
  }, [persist])

  const persistIfChanged = useCallback(async (): Promise<StickyNote | null> => {
    const next = latestDraft.current
    if (stickyNoteSignature(next) === lastSavedSignature.current) {
      setSaveState("idle")
      return note
    }
    clearPendingSave()
    return persistLatestAfterQueue()
  }, [clearPendingSave, note, persistLatestAfterQueue])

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
    if (signature === lastSavedSignature.current || deleting.current) return

    const timer = window.setTimeout(() => {
      saveTimer.current = null
      void persistLatestAfterQueue()
    }, 360)
    saveTimer.current = timer
    return () => {
      if (saveTimer.current === timer) saveTimer.current = null
      window.clearTimeout(timer)
    }
  }, [draft, persistLatestAfterQueue])

  useEffect(() => {
    const handleFlush = (event: Event) => {
      const detail = (event as StickyFlushEvent).detail
      void persistIfChanged().then((saved) => detail?.done?.(saved))
    }

    window.addEventListener("tk-sticky-request-flush", handleFlush)
    return () => window.removeEventListener("tk-sticky-request-flush", handleFlush)
  }, [persistIfChanged])

  const updateDraft = (partial: Partial<StickyNoteDraft>) => {
    const next = { ...latestDraft.current, ...partial }
    latestDraft.current = next
    setDraft(next)
    setSaveState(stickyNoteSignature(next) === lastSavedSignature.current ? "idle" : "dirty")
  }

  const updateAndPersist = async (partial: Partial<StickyNoteDraft>) => {
    const next = { ...latestDraft.current, ...partial }
    latestDraft.current = next
    setDraft(next)
    setSaveState(stickyNoteSignature(next) === lastSavedSignature.current ? "idle" : "dirty")
    clearPendingSave()
    await persist(next)
  }

  const applyMarkdownEdit = (edit: MarkdownEditResult) => {
    updateDraft({ content: edit.value })
    window.requestAnimationFrame(() => {
      contentInput.current?.focus()
      contentInput.current?.setSelectionRange(edit.selectionStart, edit.selectionEnd)
    })
  }

  const applyMarkdownAction = (action: MarkdownAction) => {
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

  const insertImages = async (files: File[]) => {
    if (imageProcessing.current || files.length === 0) return
    imageProcessing.current = true
    setImageBusy(true)
    setError("")
    try {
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
        markdown.push(`![${alt}](${asset.markdownUrl})`)
      }

      const textarea = contentInput.current
      const value = latestDraft.current.content
      const selectionStart = textarea?.selectionStart ?? value.length
      const selectionEnd = textarea?.selectionEnd ?? value.length
      applyMarkdownEdit(
        insertMarkdownAtSelection(value, selectionStart, selectionEnd, markdown.join("\n")),
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      imageProcessing.current = false
      setImageBusy(false)
      setImageDragging(false)
    }
  }

  const handleImagePaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = getImageFiles(event.clipboardData)
    if (files.length === 0) return
    event.preventDefault()
    void insertImages(files)
  }

  const handleImageDrop = (event: React.DragEvent<HTMLTextAreaElement>) => {
    const files = getImageFiles(event.dataTransfer)
    if (files.length === 0) return
    event.preventDefault()
    setImageDragging(false)
    void insertImages(files)
  }

  const requestDelete = async () => {
    if (!onDelete || deleteRequested) return
    setDeleteConfirmOpen(false)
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

  const markdownOverflowGroups: { label: string; actions: StickyOverflowAction[] }[] = [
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

  const noteOverflowActions: StickyOverflowAction[] = [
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
    ...(onToggleTile
      ? [{
          key: "tile",
          label: tileOpen ? "取消磁贴" : "钉为磁贴",
          icon: <StickyNoteIcon className="h-4 w-4" />,
          pressed: tileOpen,
          run: () => void toggleTile(),
        }]
      : []),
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

  const toolbarActions = [
    ...markdownOverflowGroups.flatMap((group) =>
      group.actions.map((action) => ({
        ...action,
        section: "format" as const,
      })),
    ),
    ...noteOverflowActions.map((action) => ({
      ...action,
      section: "note" as const,
    })),
  ]
  const toolbarActionKeys = toolbarActions.map((action) => action.key)
  const toolbarActionSignature = toolbarActionKeys.join("|")
  const toolbarActionKeysRef = useRef(toolbarActionKeys)
  toolbarActionKeysRef.current = toolbarActionKeys
  const visibleActionKeySet = new Set(visibleToolbarActionKeys ?? toolbarActionKeys)
  const visibleToolbarActions = toolbarActions.filter((action) => visibleActionKeySet.has(action.key))
  const overflowMarkdownGroups = markdownOverflowGroups
    .map((group) => ({
      ...group,
      actions: group.actions.filter((action) => !visibleActionKeySet.has(action.key)),
    }))
    .filter((group) => group.actions.length > 0)
  const overflowNoteActions = noteOverflowActions.filter((action) => !visibleActionKeySet.has(action.key))
  const hasToolbarOverflow = overflowNoteActions.length + overflowMarkdownGroups.reduce(
    (count, group) => count + group.actions.length,
    0,
  ) > 0

  useLayoutEffect(() => {
    const toolbar = formatToolbar.current
    const measure = formatToolbarMeasure.current
    if (!toolbar || !measure) return

    const measureWidths = () => {
      const actionKeys = toolbarActionKeysRef.current
      const toolbarStyle = window.getComputedStyle(toolbar)
      const toolbarGap = Number.parseFloat(toolbarStyle.columnGap) || 0
      const itemGap = toolbarGap
      const availableWidth =
        toolbar.clientWidth -
        (Number.parseFloat(toolbarStyle.paddingLeft) || 0) -
        (Number.parseFloat(toolbarStyle.paddingRight) || 0)
      const measuredItems = new Map<string, number>()
      measure.querySelectorAll<HTMLElement>("[data-toolbar-measure-item]").forEach((element) => {
        const key = element.dataset.toolbarMeasureItem
        if (key) measuredItems.set(key, element.getBoundingClientRect().width)
      })
      const actionWidths = actionKeys.map((key) => measuredItems.get(key) ?? 0)
      const allActionsWidth =
        actionWidths.reduce((total, width) => total + width, 0) +
        Math.max(0, actionWidths.length - 1) * itemGap
      const statusWidth = imageBusy
        ? (measure.querySelector<HTMLElement>("[data-toolbar-measure-status]")?.getBoundingClientRect().width ?? 0) +
          (actionKeys.length > 0 ? itemGap : 0)
        : 0

      let visibleKeys = actionKeys
      if (allActionsWidth > availableWidth) {
        setImageStatusVisible(false)
        const moreButton = measure.querySelector<HTMLElement>("[data-toolbar-measure-trigger]")
        const moreWidth = moreButton?.getBoundingClientRect().width ?? 0
        visibleKeys = []
        let usedWidth = 0
        for (const key of actionKeys) {
          const width = measuredItems.get(key) ?? 0
          const nextWidth = usedWidth + (visibleKeys.length > 0 ? itemGap : 0) + width
          const widthWithMore = nextWidth + (visibleKeys.length > 0 ? toolbarGap : 0) + moreWidth
          if (widthWithMore > availableWidth) break
          visibleKeys.push(key)
          usedWidth = nextWidth
        }
      } else {
        setImageStatusVisible(imageBusy && allActionsWidth + statusWidth <= availableWidth)
        setMoreActionsOpen(false)
      }

      setVisibleToolbarActionKeys((current) => {
        if (
          current?.length === visibleKeys.length &&
          current.every((key, index) => key === visibleKeys[index])
        ) {
          return current
        }
        return visibleKeys
      })
    }

    const observer = new ResizeObserver(measureWidths)
    observer.observe(toolbar)
    measureWidths()
    return () => observer.disconnect()
  }, [compact, imageBusy, note.id, note.systemKind, toolbarActionSignature])

  return (
    <article
      className={`tk-sticky-editor ${editorModeClass}`}
      data-save-state={saveState}
      data-system-kind={note.systemKind ?? undefined}
      aria-busy={deleteRequested}
      style={{ ["--sticky-note-color" as string]: DEFAULT_STICKY_NOTE_COLOR }}>
      {(!compact || isSystemNote) && (
        <div className="tk-sticky-editor-toolbar">
          <div className="tk-sticky-toolbar-meta">
            {isSystemNote ? (
              <span className="tk-sticky-system-label">
                <Quote className="h-3.5 w-3.5" />
                诗笺
              </span>
            ) : null}
            {!compact && !isSystemNote && (
              <input
                className="tk-sticky-title-input tk-sticky-title-input-inline"
                value={draft.title}
                disabled={deleteRequested}
                onChange={(event) => updateDraft({ title: event.target.value })}
                onBlur={() => void persistIfChanged()}
                placeholder="便签标题"
              />
            )}
          </div>
        </div>
      )}

      {reminderOpen && !isSystemNote && (
        <div className="tk-sticky-reminder-panel">
          <div className="tk-sticky-reminder-heading">
            <div>
              <strong>提醒</strong>
              <span>{reminderLabel(reminder)}</span>
            </div>
            {reminder && (
              <button
                className="tk-icon-button"
                type="button"
                title="取消提醒"
                aria-label="取消提醒"
                onClick={() => {
                  void runReminderAction(async () => cancelStickyNoteReminder(note.id))
                }}>
                <BellOff className="h-4 w-4" />
              </button>
            )}
          </div>
          <div className="tk-sticky-reminder-presets">
            <button type="button" onClick={() => void setReminder(nextReminderDate(30))}>
              30 分钟后
            </button>
            <button type="button" onClick={() => void setReminder(nextReminderDate(60))}>
              1 小时后
            </button>
            <button type="button" onClick={() => void setReminder(todayAt(20, 0))}>
              今天晚上
            </button>
            <button type="button" onClick={() => void setReminder(tomorrowAt(9, 0))}>
              明天上午
            </button>
          </div>
          <div className="tk-sticky-reminder-custom">
            <input
              type="datetime-local"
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

      {compact && !isSystemNote && (
        <div className="tk-sticky-compact-title-row">
          <input
            className="tk-sticky-title-input"
            value={draft.title}
            disabled={deleteRequested}
            onChange={(event) => updateDraft({ title: event.target.value })}
            onBlur={() => void persistIfChanged()}
            placeholder="便签标题"
          />
        </div>
      )}
      {effectiveViewMode === "edit" && (
        <div
          ref={formatToolbar}
          className="tk-sticky-format-toolbar"
          role="toolbar"
          aria-label="便签工具">
          <div className="tk-sticky-format-tools">
            <div
              className="tk-sticky-format-group"
              role="group"
              aria-label="文字样式"
              style={{
                display:
                  visibleActionKeySet.has("bold") || visibleActionKeySet.has("italic")
                    ? undefined
                    : "none",
              }}>
              <MarkdownToolButton
                actionKey="bold"
                label="加粗"
                disabled={deleteRequested}
                hidden={!visibleActionKeySet.has("bold")}
                onClick={() => applyMarkdownAction("bold")}>
                <Bold className="h-4 w-4" />
              </MarkdownToolButton>
              <MarkdownToolButton
                actionKey="italic"
                label="斜体"
                disabled={deleteRequested}
                hidden={!visibleActionKeySet.has("italic")}
                onClick={() => applyMarkdownAction("italic")}>
                <Italic className="h-4 w-4" />
              </MarkdownToolButton>
            </div>
            <span
              className="tk-sticky-format-separator"
              role="separator"
              aria-orientation="vertical"
              style={{ display: visibleActionKeySet.has("link") ? undefined : "none" }}
            />
            <div
              className="tk-sticky-format-group"
              role="group"
              aria-label="插入内容"
              style={{
                display:
                  visibleActionKeySet.has("link") || visibleActionKeySet.has("code")
                    ? undefined
                    : "none",
              }}>
              <MarkdownToolButton
                actionKey="link"
                label="链接"
                disabled={deleteRequested}
                hidden={!visibleActionKeySet.has("link")}
                onClick={() => applyMarkdownAction("link")}>
                <Link className="h-4 w-4" />
              </MarkdownToolButton>
              <MarkdownToolButton
                actionKey="code"
                label="行内代码"
                disabled={deleteRequested}
                hidden={!visibleActionKeySet.has("code")}
                onClick={() => applyMarkdownAction("code")}>
                <Code2 className="h-4 w-4" />
              </MarkdownToolButton>
            </div>
            <span
              className="tk-sticky-format-separator"
              role="separator"
              aria-orientation="vertical"
              style={{ display: visibleActionKeySet.has("heading1") ? undefined : "none" }}
            />
            <div
              className="tk-sticky-format-group"
              role="group"
              aria-label="段落结构"
              style={{
                display: [
                  "heading1",
                  "heading2",
                  "bulletList",
                  "orderedList",
                  "quote",
                  "task",
                ].some((key) => visibleActionKeySet.has(key))
                  ? undefined
                  : "none",
              }}>
              <MarkdownToolButton
                actionKey="heading1"
                label="一级标题"
                disabled={deleteRequested}
                hidden={!visibleActionKeySet.has("heading1")}
                onClick={() => applyMarkdownAction("heading1")}>
                <Heading1 className="h-4 w-4" />
              </MarkdownToolButton>
              <MarkdownToolButton
                actionKey="heading2"
                label="二级标题"
                disabled={deleteRequested}
                hidden={!visibleActionKeySet.has("heading2")}
                onClick={() => applyMarkdownAction("heading2")}>
                <Heading2 className="h-4 w-4" />
              </MarkdownToolButton>
              <MarkdownToolButton
                actionKey="bulletList"
                label="项目列表"
                disabled={deleteRequested}
                hidden={!visibleActionKeySet.has("bulletList")}
                onClick={() => applyMarkdownAction("bulletList")}>
                <List className="h-4 w-4" />
              </MarkdownToolButton>
              <MarkdownToolButton
                actionKey="orderedList"
                label="编号列表"
                disabled={deleteRequested}
                hidden={!visibleActionKeySet.has("orderedList")}
                onClick={() => applyMarkdownAction("orderedList")}>
                <ListOrdered className="h-4 w-4" />
              </MarkdownToolButton>
              <MarkdownToolButton
                actionKey="quote"
                label="引用"
                disabled={deleteRequested}
                hidden={!visibleActionKeySet.has("quote")}
                onClick={() => applyMarkdownAction("quote")}>
                <Quote className="h-4 w-4" />
              </MarkdownToolButton>
              <MarkdownToolButton
                actionKey="task"
                label="任务列表"
                disabled={deleteRequested}
                hidden={!visibleActionKeySet.has("task")}
                onClick={() => applyMarkdownAction("task")}>
                <ListChecks className="h-4 w-4" />
              </MarkdownToolButton>
            </div>
            <span
              className="tk-sticky-format-separator"
              role="separator"
              aria-orientation="vertical"
              style={{ display: visibleActionKeySet.has("addImage") ? undefined : "none" }}
            />
            <div
              className="tk-sticky-format-group"
              role="group"
              aria-label="媒体"
              style={{ display: visibleActionKeySet.has("addImage") ? undefined : "none" }}>
              <MarkdownToolButton
                actionKey="addImage"
                label="添加图片"
                disabled={deleteRequested || imageBusy}
                hidden={!visibleActionKeySet.has("addImage")}
                onClick={() => imagePicker.current?.click()}>
                <ImagePlus className="h-4 w-4" />
              </MarkdownToolButton>
            </div>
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
            {imageBusy && imageStatusVisible && (
              <span className="tk-sticky-image-status">正在添加图片</span>
            )}
          </div>
          {!isSystemNote && (
            <span className="tk-sticky-format-separator" role="separator" aria-orientation="vertical" />
          )}
          {!isSystemNote && (
            <div className="tk-sticky-format-actions" role="group" aria-label="便签操作">
              <button
                className={`tk-icon-button ${showSplitView ? "tk-icon-button-active" : ""}`}
                type="button"
                title={showSplitView ? "关闭分栏阅读" : "分栏阅读"}
                aria-label={showSplitView ? "关闭分栏阅读" : "分栏阅读"}
                style={{ display: visibleActionKeySet.has("split") ? undefined : "none" }}
                aria-pressed={showSplitView}
                disabled={deleteRequested}
                onClick={() => setSplitView((current) => !current)}>
                <Columns2 className="h-4 w-4" />
              </button>
              <button
                className={`tk-icon-button ${reminderActive ? "tk-icon-button-active" : ""}`}
                type="button"
                title={reminderActive ? formatStickyReminderTime(reminder.dueAt) : "设置提醒"}
                aria-label={reminderActive ? "查看便签提醒" : "设置提醒"}
                style={{ display: visibleActionKeySet.has("reminder") ? undefined : "none" }}
                disabled={deleteRequested}
                onClick={() => setReminderOpen((current) => !current)}>
                <Bell className="h-4 w-4" />
              </button>
              <button
                className={`tk-icon-button tk-sticky-action-overflowable ${draft.pinned ? "tk-icon-button-active" : ""}`}
                type="button"
                title={draft.pinned ? "取消置顶" : "置顶"}
                aria-label={draft.pinned ? "取消置顶" : "置顶"}
                style={{ display: visibleActionKeySet.has("pin") ? undefined : "none" }}
                disabled={deleteRequested}
                onClick={() => {
                  void updateAndPersist({ pinned: !latestDraft.current.pinned })
                }}>
                <Pin className="h-4 w-4" />
              </button>
              {onToggleTile && (
                <button
                  className={`tk-icon-button tk-sticky-action-overflowable ${tileOpen ? "tk-icon-button-active" : ""}`}
                  type="button"
                  title={tileOpen ? "取消磁贴" : "钉为磁贴"}
                  aria-label={tileOpen ? "取消便签磁贴" : "钉为便签磁贴"}
                  aria-pressed={tileOpen}
                  style={{ display: visibleActionKeySet.has("tile") ? undefined : "none" }}
                  disabled={deleteRequested}
                  onClick={() => void toggleTile()}>
                  <StickyNoteIcon className="h-4 w-4" />
                </button>
              )}
              {!compact && onOpenWindow && (
                <button
                  className="tk-icon-button tk-sticky-action-overflowable"
                  type="button"
                  title="打开小窗"
                  aria-label="打开便签小窗"
                  style={{ display: visibleActionKeySet.has("openWindow") ? undefined : "none" }}
                  disabled={deleteRequested}
                  onClick={() => {
                    void persistIfChanged().then((saved) => {
                      if (saved) onOpenWindow(saved)
                    })
                  }}>
                  <ExternalLink className="h-4 w-4" />
                </button>
              )}
              {onDelete && (
                <button
                  className="tk-icon-button tk-icon-button-danger tk-sticky-action-overflowable"
                  type="button"
                  title="删除便签"
                  aria-label="删除便签"
                  style={{ display: visibleActionKeySet.has("delete") ? undefined : "none" }}
                  disabled={deleteRequested}
                  onClick={() => setDeleteConfirmOpen(true)}>
                  <Trash2 className="h-4 w-4" />
                </button>
              )}
              <div
                className="tk-sticky-action-menu-container"
                ref={moreActionsRoot}
                onBlur={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                    setMoreActionsOpen(false)
                  }
                }}>
                <button
                  ref={moreActionsTrigger}
                  className="tk-icon-button tk-sticky-action-overflow-trigger"
                  type="button"
                  title="更多工具"
                  aria-label="更多工具"
                  style={{ display: hasToolbarOverflow ? "inline-flex" : "none" }}
                  aria-expanded={moreActionsOpen}
                  disabled={deleteRequested}
                  onClick={() => setMoreActionsOpen((current) => !current)}>
                  <Ellipsis className="h-4 w-4" />
                </button>
                {moreActionsOpen && (
                  <div
                    className="tk-sticky-action-overflow-menu"
                    role="group"
                    aria-label="更多工具">
                    {overflowMarkdownGroups.length > 0 && (
                      <div className="tk-sticky-action-overflow-section" role="group" aria-label="正文格式">
                        {overflowMarkdownGroups.map((group) => (
                          <div className="tk-sticky-action-overflow-subsection" key={group.label}>
                            <span className="tk-sticky-action-overflow-heading">{group.label}</span>
                            {group.actions.map((action) => (
                              <button
                                className="tk-sticky-action-overflow-item"
                                type="button"
                                key={action.key}
                                disabled={deleteRequested || (action.key === "addImage" && imageBusy)}
                                onMouseDown={(event) => event.preventDefault()}
                                onClick={() => {
                                  setMoreActionsOpen(false)
                                  action.run()
                                }}>
                                {action.icon}
                                {action.label}
                              </button>
                            ))}
                          </div>
                        ))}
                      </div>
                    )}
                    {overflowNoteActions.length > 0 && (
                      <div className="tk-sticky-action-overflow-section" role="group" aria-label="便签操作">
                        {overflowNoteActions.map((action) => (
                          <button
                            className={
                              action.danger
                                ? "tk-sticky-action-overflow-item tk-sticky-action-overflow-item-danger"
                                : "tk-sticky-action-overflow-item"
                            }
                            type="button"
                            key={action.key}
                            disabled={deleteRequested}
                            aria-pressed={action.pressed}
                            onClick={() => {
                              setMoreActionsOpen(false)
                              action.run()
                            }}>
                            {action.icon}
                            {action.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
          <div ref={formatToolbarMeasure} className="tk-sticky-toolbar-measure" aria-hidden="true">
            {toolbarActions.map((action) => (
              <div
                className="tk-sticky-toolbar-measure-item"
                data-toolbar-measure-item={action.key}
                key={action.key}>
                {action.section === "format" ? (
                  <button className="tk-sticky-format-button" type="button" tabIndex={-1}>
                    {action.icon}
                  </button>
                ) : (
                  <button className="tk-icon-button" type="button" tabIndex={-1}>
                    {action.icon}
                  </button>
                )}
              </div>
            ))}
            <span
              className="tk-sticky-image-status tk-sticky-image-status-measure"
              data-toolbar-measure-status>
              正在添加图片
            </span>
            <button
              className="tk-icon-button tk-sticky-action-overflow-trigger"
              type="button"
              tabIndex={-1}
              data-toolbar-measure-trigger
              style={{ display: "inline-flex" }}>
              <Ellipsis className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
      <div
        ref={editorContent}
        className={`tk-sticky-editor-content tk-sticky-view-${effectiveViewMode}${showSplitView ? " tk-sticky-editor-content-split" : ""}`}
        style={
          showSplitView
            ? { gridTemplateColumns: `minmax(0, ${splitRatio}fr) 8px minmax(0, ${100 - splitRatio}fr)` }
            : undefined
        }>
        {effectiveViewMode === "edit" && (
          <textarea
            ref={contentInput}
            className="tk-sticky-content-input"
            value={draft.content}
            disabled={deleteRequested}
            onChange={(event) => updateDraft({ content: event.target.value })}
            onKeyDown={handleEditorKeyDown}
            onPaste={handleImagePaste}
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
            placeholder="写点临时想法、待办、代码片段或备忘..."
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
              <StickyMarkdownPreview noteId={note.id} content={draft.content} />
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
            <select
              className="tk-sticky-category-select tk-sticky-footer-category-select"
              aria-label="便签分类"
              value={draft.category ?? ""}
              disabled={deleteRequested}
              onChange={(event) => {
                const category = event.target.value
                if (onCategoryChange) {
                  void persistIfChanged().then((saved) => {
                    if (saved) void onCategoryChange(saved, category)
                  })
                } else {
                  void updateAndPersist({ category })
                }
              }}>
              <option value="">未分类</option>
              {categoryOptions.map((category) => (
                <option key={category} value={category}>
                  {category}
                </option>
              ))}
            </select>
          )}
          {!isSystemNote && (
            <span className="tk-sticky-save-state" data-state={saveState} aria-live="polite">
              {saveStateLabel}
            </span>
          )}
          {!isSystemNote && <span>{draft.content.trim().length} 字符</span>}
          {!isSystemNote && taskProgress.total > 0 && (
            <span>{taskProgress.completed}/{taskProgress.total} 项完成</span>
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
        <span>更新于 {formatStickyNoteTime(note.updatedAt)}</span>
      </div>
      {error && (
        <FeedbackLog
          className="mt-2 shrink-0"
          tone="error"
          action={saveConflict && (
            <button
              type="button"
              className="tk-feedback-log-action-button"
              onClick={() => void reloadLatestNote()}>
              载入最新内容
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
            「{stickyNoteTitle(note)}」删除后无法恢复，请确认是否继续。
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
  )

  async function setReminder(dueAt: Date) {
    await runReminderAction(() => setStickyNoteReminder(note.id, dueAt.toISOString()))
    setReminderOpen(false)
  }

  async function runReminderAction(action: () => Promise<StickyNote>) {
    setError("")
    try {
      const saved = await persistIfChanged()
      if (!saved) return
      const updated = await action()
      onSaved?.(updated)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  async function reloadLatestNote() {
    try {
      const latest = await getStickyNote(note.id)
      const next = noteToDraft(latest)
      latestDraft.current = next
      setDraft(next)
      lastSavedSignature.current = stickyNoteSignature(next)
      setSaveConflict(false)
      setSaveState("idle")
      setError("")
      onSaved?.(latest)
    } catch (err) {
      setError(stickyNoteErrorMessage(err))
    }
  }
}

function MarkdownToolButton({
  actionKey,
  label,
  disabled,
  hidden = false,
  onClick,
  children,
}: {
  actionKey: string
  label: string
  disabled: boolean
  hidden?: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      className={
        hidden
          ? "tk-sticky-format-button tk-sticky-toolbar-button-hidden"
          : "tk-sticky-format-button"
      }
      data-toolbar-action-key={actionKey}
      type="button"
      title={label}
      aria-label={label}
      disabled={disabled}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}>
      {children}
    </button>
  )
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
    color: DEFAULT_STICKY_NOTE_COLOR,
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
