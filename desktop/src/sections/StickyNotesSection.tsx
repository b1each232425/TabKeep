import { NoteArchive } from "./stickyNotes/NoteArchive"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog"
import { listen } from "@tauri-apps/api/event"
import {
  Bell,
  ChevronDown,
  ExternalLink,
  FileDown,
  FileUp,
  Folder,
  FolderPlus,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  Plus,
  Quote,
  RefreshCw,
  Search,
  StickyNote as StickyNoteIcon,
  Trash2,
  X,
} from "lucide-react"

import {
  createStickyNoteCategory,
  createStickyNoteWindow,
  deleteStickyNoteCategory,
  deleteStickyNote,
  exportStickyNoteMarkdown,
  importStickyNoteMarkdown,
  listStickyNoteCategories,
  listStickyNotes,
  moveStickyNoteCategory,
  openStickyNoteWindow,
  refreshDailyPoetryStickyNote,
  renameStickyNoteCategory,
} from "../api"
import { listStickyNoteTiles, toggleStickyNoteTile } from "../api/stickyNotes"
import { Button, ConfirmDialog, Notice, SplitPane, ContextMenu, EditableText } from "../components"
import type { StickyNote } from "../types"
import { requestStickyEditorFlush, StickyNoteEditor } from "./stickyNotes/StickyNoteEditor"
import {
  formatStickyNoteTime,
  formatStickyReminderTime,
  searchableStickyText,
  stickyNotePreview,
  stickyReminderIsOverdue,
  stickyNoteTitle,
} from "./stickyNotes/stickyNoteModel"

const REMINDER_FILTER = "__reminders__"

export function StickyNotesSection({ reminderFocusKey = 0 }: { reminderFocusKey?: number }) {
  const [notes, setNotes] = useState<StickyNote[]>([])
  const [selectedId, setSelectedId] = useState("")
  const [trash, setTrash] = useState(false)
  const [order, setOrder] = useState<string[]>(() => {
    try { return JSON.parse(localStorage.getItem("tk-note-order") ?? "[]") }
    catch { return [] }
  })
  const [located, setLocated] = useState<string>()
  function reorder(from: string, target: StickyNote) {
    const before = notes.find(n => n.id === from)
    if (!before || before.pinned !== target.pinned || from === target.id) return
    const ids = ordered.map(n => n.id)
    const destination = ids.indexOf(target.id)
    ids.splice(ids.indexOf(from), 1)
    ids.splice(destination, 0, from)
    localStorage.setItem("tk-note-order", JSON.stringify(ids))
    setOrder(ids)
  }
  const ordered = useMemo(() => {
    const rank = new Map(order.map((id, index) => [id, index]))
    return order.length ? [...notes].sort((a, b) => Number(b.pinned) - Number(a.pinned) ||
      (rank.get(a.id) ?? -1) - (rank.get(b.id) ?? -1)) : notes
  }, [notes, order])
  const [query, setQuery] = useState("")
  const [categories, setCategories] = useState<string[]>([])
  const [activeCategory, setActiveCategory] = useState("all")
  const [newCategory, setNewCategory] = useState("")
  const [categoryOpen, setCategoryOpen] = useState(false)
  const [categoryToDelete, setCategoryToDelete] = useState<string | null>(null)
  const [listHidden, setListHidden] = useState(false)
  const categoryRoot = useRef<HTMLDivElement>(null)
  const categoryTrigger = useRef<HTMLButtonElement>(null)
  const [pinnedOnly, setPinnedOnly] = useState(false)
  const [categoryCreating, setCategoryCreating] = useState(false)
  const [categoryError, setCategoryError] = useState("")

  const [loading, setLoading] = useState(true)
  const [status, setStatus] = useState("")
  const exporting = useRef(new Set<string>())
  const [poetryRefreshing, setPoetryRefreshing] = useState(false)
  const [openTileIds, setOpenTileIds] = useState<Set<string>>(() => new Set())

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const [loaded, loadedCategories] = await Promise.all([listStickyNotes(), listStickyNoteCategories()])
      setNotes(loaded)
      setCategories(loadedCategories)
      setSelectedId((current) => (loaded.some((note) => note.id === current) ? current : loaded[0]?.id || ""))
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    if (reminderFocusKey > 0) {
      setPinnedOnly(false)
      setQuery("")
      setListHidden(false)
      setActiveCategory(REMINDER_FILTER)
    }
  }, [reminderFocusKey])

  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | undefined

    listen<{ noteId?: string; open?: boolean }>("sticky-note-tile-state", (event) => {
      const noteId = event.payload?.noteId
      if (!noteId) return
      setOpenTileIds((current) => {
        const next = new Set(current)
        if (event.payload?.open) next.add(noteId)
        else next.delete(noteId)
        return next
      })
    })
      .then((value) => {
        if (disposed) value()
        else {
          unlisten = value
          void listStickyNoteTiles()
            .then((ids) => {
              if (!disposed) setOpenTileIds(new Set(ids))
            })
            .catch((err) => {
              setStatus(err instanceof Error ? err.message : String(err))
            })
        }
      })
      .catch((err) => {
        setStatus(err instanceof Error ? err.message : String(err))
      })

    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])

  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | undefined

    listen("sticky-notes-changed", () => {
      void refresh()
    })
      .then((value) => {
        if (disposed) {
          value()
        } else {
          unlisten = value
        }
      })
      .catch((err) => {
        setStatus(err instanceof Error ? err.message : String(err))
      })

    return () => {
      disposed = true
      unlisten?.()
    }
  }, [refresh])

  useEffect(() => {
    if (!categoryOpen) return
    const closeOutside = (event: Event) => {
      if (!categoryRoot.current?.contains(event.target as Node)) setCategoryOpen(false)
    }
    document.addEventListener("pointerdown", closeOutside)
    document.addEventListener("focusin", closeOutside)
    return () => {
      document.removeEventListener("pointerdown", closeOutside)
      document.removeEventListener("focusin", closeOutside)
    }
  }, [categoryOpen])

  const filteredNotes = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return ordered.filter((note) => {
      const categoryMatched =
        activeCategory === "all" ||
        (activeCategory === REMINDER_FILTER
          ? Boolean(note.reminder && note.reminder.status !== "completed")
          : false) ||
        (activeCategory === "" ? !note.category : note.category === activeCategory)
      if (!categoryMatched || (pinnedOnly && !note.pinned)) return false
      return !needle || searchableStickyText(note).includes(needle)
    })
  }, [activeCategory, ordered, query, pinnedOnly])

  const selectedNote = filteredNotes.find((note) => note.id === selectedId) ?? filteredNotes[0] ?? null

  const categorySelected = activeCategory !== "all" && activeCategory !== REMINDER_FILTER
  const categoryLabel = categorySelected ? activeCategory || "未分类" : "分类"
  const reminderCount = notes.filter((note) => note.reminder && note.reminder.status !== "completed").length
  const filtered = pinnedOnly || query.trim() || activeCategory !== "all"

  const selectCategory = (category: string) => {
    setActiveCategory(category)
    setCategoryOpen(false)
    categoryTrigger.current?.focus()
  }

  const createNote = async () => {
    try {
      const note = await createStickyNoteWindow()
      setNotes((current) => sortNotes([note, ...current.filter((item) => item.id !== note.id)]))
      setSelectedId(note.id)
      setQuery("")
      setPinnedOnly(false)
      setActiveCategory("all")
      setStatus("已创建并打开便签")
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err))
    }
  }

  const updateNote = (updated: StickyNote) => {
    setNotes((current) => sortNotes(current.map((note) => (note.id === updated.id ? updated : note))))
  }

  const addCategory = async () => {
    const name = newCategory.trim()
    if (!name || categoryCreating) return
    setCategoryCreating(true)
    setCategoryError("")
    try {
      const updatedCategories = await createStickyNoteCategory(name)
      setCategories(updatedCategories)
      setNewCategory("")
      selectCategory(name)
      setStatus("分类已创建")
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setCategoryError(message)
      setStatus(message)
    } finally {
      setCategoryCreating(false)
    }
  }

  const commitRenameCategory = async (category: string, name: string) => {
    await renameStickyNoteCategory(category, name)
    setActiveCategory((current) => (current === category ? name : current))
    setStatus("分类已重命名")
    await refresh()
  }

  const removeCategory = async (category: string) => {
    try {
      await deleteStickyNoteCategory(category)
      setActiveCategory((current) => (current === category ? "all" : current))
      setStatus("分类已删除，便签已移动到未分类")
      await refresh()
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err))
    }
  }

  const moveSelectedCategory = async (note: StickyNote, category: string) => {
    try {
      const updated = await moveStickyNoteCategory(note.id, category)
      updateNote(updated)
      setStatus(category ? `已移动到「${category}」` : "已移动到未分类")
      await refresh()
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err))
    }
  }

  const deleteNote = async (note: StickyNote, options: { rethrow?: boolean } = {}) => {
    if (note.systemKind === "dailyPoetry") {
      setStatus("今日诗笺会一直陪着你，不能删除")
      return
    }
    try {
      await deleteStickyNote(note.id)
      setNotes((current) => {
        const next = current.filter((item) => item.id !== note.id)
        setSelectedId((selected) => (selected === note.id ? next[0]?.id ?? "" : selected))
        return next
      })
      setStatus("便签已删除")
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setStatus(message)
      if (options.rethrow) throw new Error(message)
    }
  }

  const prepareNote = async (note: StickyNote, action: string) => {
    const active = selectedNote?.id === note.id
    const saved = await requestStickyEditorFlush(note.id, active ? undefined : note)
    if (!saved) {
      const hint = active ? "请先处理编辑区的保存提示。" : "请打开这条便签，确认并保存修改。"
      throw new Error(`便签尚未保存，未${action}。${hint}`)
    }
    return saved
  }

  const openNoteWindow = async (note: StickyNote) => {
    try {
      const saved = await prepareNote(note, "打开小窗")
      await openStickyNoteWindow(saved.id)
      setStatus("已打开便签小窗")
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err))
    }
  }

  const toggleTile = async (note: StickyNote) => {
    try {
      const saved = await prepareNote(note, "切换磁贴")
      const isOpen = await toggleStickyNoteTile(saved.id)
      setOpenTileIds((current) => {
        const next = new Set(current)
        if (isOpen) next.add(note.id)
        else next.delete(note.id)
        return next
      })
      setStatus(isOpen ? "便签已钉为磁贴" : "便签磁贴已取消")
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err))
    }
  }

  const refreshPoetry = async () => {
    if (poetryRefreshing) return
    setPoetryRefreshing(true)
    try {
      const updated = await refreshDailyPoetryStickyNote(true)
      updateNote(updated)
      setSelectedId(updated.id)
      setStatus("已换一句")
    } catch (err) {
      setStatus(`暂时没有取到新诗，仍为你保留原句：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setPoetryRefreshing(false)
    }
  }

  const importMarkdown = async () => {
    try {
      const selected = await openDialog({
        multiple: false,
        filters: [{ name: "Markdown", extensions: ["md", "markdown"] }],
      })
      const path = Array.isArray(selected) ? selected[0] : selected
      if (!path) return

      const category = categorySelected ? activeCategory : ""
      const note = await importStickyNoteMarkdown(path, category)
      setNotes((current) => sortNotes([note, ...current.filter((item) => item.id !== note.id)]))
      setSelectedId(note.id)
      setQuery("")
      setPinnedOnly(false)
      if (!categorySelected) setActiveCategory("all")
      setStatus("Markdown 已导入为便签")
      await refresh()
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err))
    }
  }

  const exportMarkdown = async (note: StickyNote) => {
    if (exporting.current.has(note.id)) return
    exporting.current.add(note.id)
    try {
      setStatus("")
      const saved = await prepareNote(note, "导出")
      const path = await saveDialog({
        defaultPath: `${suggestMarkdownFileName(saved)}.md`,
        filters: [{ name: "Markdown", extensions: ["md"] }],
      })
      if (!path) return

      await exportStickyNoteMarkdown(saved.id, path, saved.revision)
      setStatus("便签及图片附件已导出")
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err))
    } finally {
      exporting.current.delete(note.id)
    }
  }

  return (
    <div className="tk-sticky-page">
      <header className="tk-sticky-hero">
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            className="w-8 !px-0"
            aria-label={listHidden ? "展开便签列表" : "收起便签列表"}
            title={listHidden ? "展开便签列表" : "收起便签列表"}
            aria-expanded={!listHidden}
            aria-controls="sticky-note-sidebar"
            onClick={() => setListHidden(!listHidden)}
          >
            {listHidden ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
          </Button>
          <h1 className="tk-page-title">便签</h1>
          <span className="text-sm text-slate-500" aria-live="polite">
            {filtered ? `${filteredNotes.length} / ${notes.length}` : notes.length} 条
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <Button variant="ghost" onClick={() => setTrash(true)}>回收站</Button>
          {order.length > 0 && <Button variant="ghost" onClick={() => { localStorage.removeItem("tk-note-order"); setOrder([]) }}>按时间排序</Button>}
          <Button variant="ghost" onClick={importMarkdown} title="导入 Markdown 文件">
            <FileUp className="h-4 w-4" />
            导入
          </Button>
          <Button
            variant="ghost"
            onClick={() => selectedNote && void exportMarkdown(selectedNote)}
            disabled={!selectedNote}
            title="导出当前便签为 Markdown 文件"
          >
            <FileDown className="h-4 w-4" />
            导出
          </Button>
          <Button
            variant="secondary"
            className="ml-2"
            onClick={() => selectedNote && void openNoteWindow(selectedNote)}
            disabled={!selectedNote}
            title="在独立小窗中打开当前便签"
          >
            <ExternalLink className="h-4 w-4" />
            打开便签
          </Button>
          <Button className="ml-2" onClick={createNote}>
            <Plus className="h-4 w-4" />
            新建便签
          </Button>
        </div>
      </header>

      {status && (
        <Notice
          className="shrink-0"
          action={
            <button
              type="button"
              aria-label="关闭提示"
              onClick={() => setStatus("")}
              className="rounded p-1 hover:bg-slate-100"
            >
              <X className="h-4 w-4" />
            </button>
          }
        >
          {status}
        </Notice>
      )}

      <SplitPane
        className="tk-sticky-workspace"
        label="便签列表宽度"
        initial={32}
        min={24}
        max={50}
        hidden={listHidden}
        first={
          <aside
            id="sticky-note-sidebar"
            className="tk-sticky-sidebar-panel"
            aria-label="便签列表"
            hidden={listHidden}
          >
            <div className="tk-sticky-search">
              <Search className="h-4 w-4 text-slate-500" />
              <input
                type="search"
                value={query}
                onInput={() => setLocated(undefined)}
                aria-label="搜索便签标题、正文或分类"
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && !event.nativeEvent.isComposing) setQuery("")
                }}
                placeholder="搜索便签"
              />
              <button
                type="button"
                aria-pressed={pinnedOnly}
                aria-label="仅看置顶"
                title="仅看置顶"
                onClick={() => setPinnedOnly(!pinnedOnly)}
              >
                <Pin size={15} />
              </button>
            </div>
            <div className="tk-sticky-filters" role="group" aria-label="筛选便签">
              <button
                type="button"
                aria-pressed={activeCategory === "all"}
                onClick={() => setActiveCategory("all")}
              >
                全部
              </button>
              <button
                type="button"
                aria-pressed={activeCategory === REMINDER_FILTER}
                onClick={() => setActiveCategory(REMINDER_FILTER)}
              >
                <Bell className="h-3.5 w-3.5" />
                提醒 {reminderCount}
              </button>
              <div
                ref={categoryRoot}
                className="min-w-0 flex-1"
                onKeyDown={(event) => {
                  if (event.key !== "Escape" || event.nativeEvent.isComposing) return
                  setCategoryOpen(false)
                  categoryTrigger.current?.focus()
                }}
              >
                <button
                  type="button"
                  ref={categoryTrigger}
                  title={categorySelected ? categoryLabel : "筛选和管理分类"}
                  aria-expanded={categoryOpen}
                  aria-pressed={categorySelected}
                  onClick={() => {
                    setCategoryError("")
                    setCategoryOpen(!categoryOpen)
                  }}
                >
                  <span className="truncate">{categoryLabel}</span>
                  <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                </button>
                {categoryOpen && (
                  <div className="tk-sticky-category-panel">
                    <form
                      className="tk-sticky-category-actions"
                      onSubmit={(event) => {
                        event.preventDefault()
                        void addCategory()
                      }}
                    >
                      <input
                        value={newCategory}
                        onChange={(event) => {
                          setNewCategory(event.target.value)
                          if (categoryError) setCategoryError("")
                        }}
                        placeholder="新分类名称"
                        aria-label="新分类名称"
                      />
                      <button
                        type="submit"
                        title="新建分类"
                        aria-label="新建分类"
                        disabled={!newCategory.trim() || categoryCreating}
                      >
                        {categoryCreating ? (
                          <RefreshCw className="h-4 w-4 animate-spin" />
                        ) : (
                          <FolderPlus className="h-4 w-4" />
                        )}
                      </button>
                    </form>
                    {categoryError && (
                      <p role="alert" className="px-2 text-xs text-rose-700">
                        {categoryError}
                      </p>
                    )}
                    {["", ...categories].map((category) => (
                      <div key={category} className="tk-sticky-category-row">
                        {category ? (
                          <>
                            <EditableText
                              value={category}
                              label={"重命名分类 " + category}
                              onSave={(name) => commitRenameCategory(category, name)}
                            >
                              <button
                                type="button"
                                title={category || "未分类"}
                                className="tk-sticky-category-item"
                                aria-pressed={category === activeCategory}
                                onClick={() => selectCategory(category)}
                              >
                                <Folder className="h-3.5 w-3.5 shrink-0" />
                                <span className="flex-1 truncate text-left">{category || "未分类"}</span>
                                {notes.filter((note) => (note.category || "") === category).length}
                              </button>
                            </EditableText>
                            <button
                              type="button"
                              title="删除分类"
                              aria-label={`删除分类 ${category}`}
                              onClick={() => {
                                setCategoryOpen(false)
                                categoryTrigger.current?.focus()
                                setCategoryToDelete(category)
                              }}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            title={category || "未分类"}
                            className="tk-sticky-category-item"
                            aria-pressed={category === activeCategory}
                            onClick={() => selectCategory(category)}
                          >
                            <Folder className="h-3.5 w-3.5 shrink-0" />
                            <span className="flex-1 truncate text-left">{category || "未分类"}</span>
                            {notes.filter((note) => (note.category || "") === category).length}
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
            <div className="tk-sticky-list">
              {filteredNotes.map((note) => (
                <div key={note.id} draggable onDragStart={e => e.dataTransfer.setData("application/x-tabkeep-note", note.id)}
                  onDragOver={e => { if (e.dataTransfer.types.includes("application/x-tabkeep-note")) e.preventDefault() }}
                  onDrop={e => { e.preventDefault(); reorder(e.dataTransfer.getData("application/x-tabkeep-note"), note) }}>
                <ContextMenu
                  className="tk-sticky-list-item"
                  label={stickyNoteTitle(note)}
                  accent={note.color}
                  current={selectedNote?.id === note.id}
                  onActivate={() => { setSelectedId(note.id); setLocated(query.trim()) }}
                  items={[
                    { label: "打开小窗", onSelect: () => void openNoteWindow(note) },
                    {
                      label: openTileIds.has(note.id) ? "取消磁贴" : "钉为磁贴",
                      onSelect: () => void toggleTile(note),
                    },
                    { label: "导出 Markdown", onSelect: () => void exportMarkdown(note) },
                  ]}
                >
                  <span className="tk-sticky-list-title">
                    {note.systemKind === "dailyPoetry" ? (
                      <Quote className="h-3.5 w-3.5 shrink-0" />
                    ) : (
                      note.pinned && <Pin className="h-3.5 w-3.5 shrink-0" aria-label="已置顶" />
                    )}
                    <span className="truncate" title={stickyNoteTitle(note)}>
                      {stickyNoteTitle(note)}
                    </span>
                  </span>
                  <span className="tk-sticky-list-preview">
                    {snippet(note.content, query.trim())}
                  </span>
                  <span className="tk-sticky-list-meta">
                    <time dateTime={note.updatedAt}>{formatStickyNoteTime(note.updatedAt)}</time>
                    {note.category && (
                      <span className="truncate" title={note.category}>
                        {note.category}
                      </span>
                    )}
                    {note.reminder && note.reminder.status !== "completed" && (
                      <span
                        className={
                          stickyReminderIsOverdue(note.reminder)
                            ? "tk-sticky-reminder-overdue"
                            : "text-sky-800"
                        }
                      >
                        <Bell className="h-3 w-3" />
                        {stickyReminderIsOverdue(note.reminder)
                          ? "已到期"
                          : formatStickyReminderTime(note.reminder.dueAt)}
                      </span>
                    )}
                  </span>
                </ContextMenu></div>
              ))}
            </div>
          </aside>
        }
      >
        {trash && <NoteArchive close={() => setTrash(false)} restore={item => {
          setActiveCategory("all")
          setPinnedOnly(false)
          setQuery("")
          void refresh().then(() => setSelectedId(item.id))
        }}/>}
        <ConfirmDialog
          open={categoryToDelete !== null}
          title="删除分类？"
          description={`「${categoryToDelete}」下的便签将移到未分类。`}
          confirmLabel="删除分类"
          onCancel={() => setCategoryToDelete(null)}
          onConfirm={() => {
            if (categoryToDelete) void removeCategory(categoryToDelete)
            setCategoryToDelete(null)
          }}
        />

        <section className="tk-sticky-main-panel" aria-label="便签内容">
          {selectedNote ? (
            <>
              {selectedNote.systemKind === "dailyPoetry" && (
                <div className="tk-sticky-main-header">
                  <h2 className="flex items-center gap-2 font-semibold text-slate-800">
                    <Quote className="h-4 w-4 text-sky-700" />
                    {stickyNoteTitle(selectedNote)}
                  </h2>
                  <Button variant="ghost" onClick={refreshPoetry} disabled={poetryRefreshing}>
                    <RefreshCw className={`h-4 w-4 ${poetryRefreshing ? "animate-spin" : ""}`} />
                    {poetryRefreshing ? "正在寻诗" : "换一句"}
                  </Button>
                </div>
              )}
              <StickyNoteEditor
                key={selectedNote.id}
                locate={selectedId === selectedNote.id ? located : undefined}
                note={selectedNote}
                categories={categories}
                onSaved={updateNote}
                onCategoryChange={moveSelectedCategory}
                onDelete={
                  selectedNote.systemKind === "dailyPoetry"
                    ? undefined
                    : (note) => deleteNote(note, { rethrow: true })
                }
                onOpenWindow={openNoteWindow}
                onToggleTile={toggleTile}
                tileOpen={openTileIds.has(selectedNote.id)}
              />
            </>
          ) : (
            <div className="tk-sticky-empty">
              <StickyNoteIcon className="h-8 w-8 text-slate-400" />
              <p>
                {loading
                  ? "正在加载便签…"
                  : query.trim()
                    ? "没有匹配的便签"
                    : pinnedOnly
                      ? "没有符合条件的置顶便签"
                      : activeCategory === REMINDER_FILTER
                        ? "暂无待处理的提醒"
                        : categorySelected
                          ? "此分类下还没有便签"
                          : "还没有便签"}
              </p>
              {!loading &&
                (filtered ? (
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setPinnedOnly(false)
                      setQuery("")
                      setActiveCategory("all")
                    }}
                  >
                    查看全部便签
                  </Button>
                ) : (
                  <Button onClick={createNote}>
                    <Plus className="h-4 w-4" />
                    新建第一条
                  </Button>
                ))}
            </div>
          )}
        </section>
      </SplitPane>
    </div>
  )
}

function sortNotes(notes: StickyNote[]): StickyNote[] {
  return [...notes].sort((left, right) => {
    if (left.systemKind !== right.systemKind) return left.systemKind === "dailyPoetry" ? -1 : 1
    if (left.pinned !== right.pinned) return left.pinned ? -1 : 1
    return right.updatedAt.localeCompare(left.updatedAt)
  })
}

function suggestMarkdownFileName(note: StickyNote): string {
  const name = stickyNoteTitle(note)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  return name || "sticky-note"
}

function snippet(content: string, query: string) {
  const i = query ? content.toLowerCase().indexOf(query.toLowerCase()) : -1
  if (i < 0) return stickyNotePreview(content).replace(/^>\s+/, "")
  return <>{i > 14 && "…"}{content.slice(Math.max(0, i - 14), i)}<mark>{content.slice(i, i + query.length)}</mark>{content.slice(i + query.length, i + query.length + 72)}</>
}
