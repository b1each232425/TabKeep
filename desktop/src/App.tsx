/// <reference types="vite/client" />
import { lazy, Suspense, useEffect, useState } from "react"
import { DESKTOP_URL } from "./api/client"
import { Skeleton } from "./components"
import { GlobalSearch } from "./sections/GlobalSearch"
import type { MouseEvent } from "react"
import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { WebviewWindow } from "@tauri-apps/api/webviewWindow"
import { getCurrentWindow } from "@tauri-apps/api/window"
import type { LucideIcon } from "lucide-react"
import {
  Archive,
  Activity,
  ChartNetwork,
  Search,
  PanelsTopLeft,
  Database,
  Languages,
  LayoutDashboard,
  Newspaper,
  PlugZap,
  RefreshCw,
  Settings2,
  StickyNote,
} from "lucide-react"
import {
  BackendRequestError,
  createNewsBrowserSession,
  preferredReader,
  isTauriRuntime,
  openNewsWindow,
  createStickyNoteWindow,
  listStickyNotes,
  loadNoteSettings,
  openStickyNoteWindow,
  openExternalTarget,
} from "./api"
import { useDesktopConnection } from "./lib/useDesktopConnection"
import { useTrayQuit } from "./lib/useTrayQuit"
import { useSettingsData } from "./lib/useSettingsData"
import { Button } from "./components/primitives"
import { errorMessage } from "./lib/errors"
import { OcrDebugSection } from "./sections/OcrDebugSection"
import {
  CaptureOverlay,
  OcrResultWindow,
  RegionBoxWindow,
  RegionPanelWindow,
  SelectionPanelWindow,
} from "./sections/OcrWindows"
import { OverviewSection } from "./sections/OverviewSection"
import { NewsLauncherSection } from "./sections/NewsLauncherSection"
import { canReleaseStickyDrafts } from "./sections/stickyNotes/stickyDrafts"
import { useUpdates } from "./sections/Updates"
import type { TabView } from "./sections/TabManagement"
import type { TranslationEntry } from "./sections/TranslateSection"
import { VectorDebugSection } from "./sections/VectorDebugSection"
import tabkeepIcon from "./assets/tabkeep-icon.png"

// 概览、截图和取词窗口无需加载富文本编辑器或管理面板。
const StickyNotesSection = lazy(() => import("./sections/StickyNotesSection").then(m => ({ default: m.StickyNotesSection })))
const StickyNoteWindow = lazy(() => import("./sections/stickyNotes/StickyNoteWindow").then(m => ({ default: m.StickyNoteWindow })))
const TabManagement = lazy(() => import("./sections/TabManagement").then(m => ({ default: m.TabManagement })))
const TranslateSection = lazy(() => import("./sections/TranslateSection").then(m => ({ default: m.TranslateSection })))
const SettingsSection = lazy(() => import("./sections/SettingsSections").then(m => ({ default: m.SettingsSection })))
const TabGroupingSettings = lazy(() => import("./sections/SettingsSections").then(m => ({ default: m.TabGroupingSettings })))

type Section =
  | "overview"
  | "news"
  | "tabArchives"
  | "stickyNotes"
  | "translate"
  | "knowledge"
  | "graph"
  | "settings"
  | "modelDebug"
  | "vectorDebug"
  | "ocrDebug"
  | "componentPreview"
const importMetaEnv = (import.meta as ImportMeta & {
  env?: Record<string, string | boolean | undefined>
}).env
const SHOW_DEVELOPMENT_TOOLS = importMetaEnv?.DEV === true
const KnowledgeSection = import.meta.env.DEV
  ? lazy(() => import("./sections/KnowledgeSection").then(m => ({ default: m.KnowledgeSection })))
  : null
const KnowledgeGraphSection = import.meta.env.DEV && import.meta.env.VITE_SHOW_KNOWLEDGE_GRAPH === "true"
  ? lazy(() => import("./sections/KnowledgeGraphSection").then(m => ({ default: m.KnowledgeGraphSection })))
  : null

const ComponentPreview = import.meta.env.DEV ? lazy(()=>import("./sections/ComponentPreview")) : null
const ModelDebug = import.meta.env.DEV ? lazy(() => import("./sections/ModelDebugSection")) : null

function App() {
  const view = new URLSearchParams(window.location.search).get("view")
  useTrayQuit()
  if (view==="components" && ComponentPreview) return <main className="tk-main h-screen">
    <Suspense fallback={<Skeleton/>}><ComponentPreview/></Suspense>
  </main>
  if (view === "capture") return <CaptureOverlay />
  if (view === "ocr-result") return <OcrResultWindow />
  if (view === "region-box") return <RegionBoxWindow />
  if (view === "region-panel") return <RegionPanelWindow />
  if (view === "selection-panel") return <SelectionPanelWindow />
  if (view === "sticky-note" || view === "sticky-note-tile") {
    return <Suspense fallback={<Skeleton rows={1} label="正在打开便签" />}>
      <StickyNoteWindow initialSurfaceMode={view === "sticky-note-tile" ? "tile" : "editor"} />
    </Suspense>
  }
  return <DesktopApp />
}

function DesktopApp() {
  const updates = useUpdates()
  const [palette, setPalette] = useState<"all" | "notes" | null>(null)
  useEffect(()=>{
    function handleCommand(event:KeyboardEvent) {
      if(event.isComposing||event.repeat||event.altKey||event.shiftKey||!(event.ctrlKey||event.metaKey)||event.key.toLowerCase()!=="k") return
      if(document.querySelector("dialog[open]") || (event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable=true]')))return
      event.preventDefault()
      setPalette("all")
    }
    window.addEventListener("keydown",handleCommand)
    return ()=>window.removeEventListener("keydown",handleCommand)
  },[])
  const [translations, setTranslations] = useState<TranslationEntry[]>([])
  const reminders = new URLSearchParams(window.location.search).get("reminders") === "1"
  const [section, setSection] = useState<Section>(reminders ? "stickyNotes" : "overview")
  const { desktopStatus, backendReady, connectionError, refreshing, refreshAll, revision } = useDesktopConnection()
  const settingsRevision = backendReady ? revision : 0
  const graphNotes = useSettingsData(loadNoteSettings, section === "graph" ? settingsRevision : 0)
  const [stickyReminderFocusKey, setStickyReminderFocusKey] = useState(reminders ? 1 : 0)
  const [openingNewsReader, setOpeningNewsReader] = useState(false)
  const [newsReaderMessage, setNewsReaderMessage] = useState("")
  const [newsReaderError, setNewsReaderError] = useState("")

  useEffect(() => {
    if (!isTauriRuntime() || section !== "overview" || palette || refreshing || openingNewsReader ||
        updates.busy || translations.length || backendReady !== true) return
    let active = true
    const listener = listen<number>("tray-sleep-request", async ({ payload }) => {
      if (!(await canReleaseStickyDrafts())) return
      if (!active || document.querySelector('dialog[open], [role="dialog"], input, textarea, [contenteditable=true], [aria-busy=true]')) return
      void invoke("sleep_main", { generation: payload }).catch(console.warn)
    })
    return () => {
      active = false
      void listener.then(stop => stop())
    }
  }, [section, palette, refreshing, openingNewsReader, updates.busy, translations.length, backendReady])

  const openNewsReader = async (daily = false, target = preferredReader()) => {
    if (openingNewsReader) return
    const desktop = isTauriRuntime()
    if (!desktop) target = "browser"
    if (!daily) setSection("news")
    setOpeningNewsReader(true)
    setNewsReaderError("")
    setNewsReaderMessage("")
    let ticketCreated = false
    try {
      const { ticket } = await createNewsBrowserSession()
      ticketCreated = true
      if (target === "window") {
        await openNewsWindow(ticket, daily)
        localStorage.setItem("news.lastTarget", target)
        setNewsReaderMessage("已打开独立资讯窗口。")
        return
      }
      const readerBaseUrl =
        importMetaEnv?.DEV === true
          ? new URL("/news-reader/", window.location.origin).href
          : "http://127.0.0.1:38471/reader/"
      const url = `${readerBaseUrl}${daily ? "?view=daily" : ""}#ticket=${encodeURIComponent(ticket)}`
      if (desktop) await openExternalTarget(url)
      else window.open(url, "_blank", "noopener,noreferrer")
      localStorage.setItem("news.lastTarget", target)
      setNewsReaderMessage("资讯阅读页已在浏览器中打开。")
    } catch (error) {
      const recovery = ticketCreated
        ? target === "window" ? "请重试或选择在浏览器中打开。" : "请检查系统默认浏览器设置后重试。"
        : error instanceof BackendRequestError && error.status === 401
          ? "请刷新概览，确认本机服务连接后重试。"
          : "请确认本机后端正在运行后重试。"
      setNewsReaderError(`${errorMessage(error)}。${recovery}`)
    } finally {
      setOpeningNewsReader(false)
    }
  }

  useEffect(() => {
    let disposed = false
    let unlisten: (() => void) | undefined
    listen("show-sticky-reminders", () => {
      setSection("stickyNotes")
      setStickyReminderFocusKey((current) => current + 1)
    }).then((value) => {
      if (disposed) value()
      else unlisten = value
    })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])

  useEffect(() => {
    if (importMetaEnv?.DEV !== true) return
    let unlisten: (() => void) | undefined
    let unlistenExisting: (() => void) | undefined
    let disposed = false
    listen("debug-sticky-create-window", async () => {
      try {
        const note = await createStickyNoteWindow()
        const windows = await WebviewWindow.getAll()
        await postStickyFrontendDebugResult({
          ok: true,
          noteId: note.id,
          windowLabels: windows.map((window) => window.label),
        })
      } catch (err) {
        await postStickyFrontendDebugResult({
          ok: false,
          error: errorMessage(err),
        })
      }
    }).then((value) => {
      if (disposed) {
        value()
      } else {
        unlisten = value
      }
    })
    listen("debug-sticky-open-existing-window", async () => {
      try {
        const notes = await listStickyNotes()
        const note = notes[0] ?? (await createStickyNoteWindow())
        const label = await openStickyNoteWindow(note.id)
        const windows = await WebviewWindow.getAll()
        await postStickyFrontendDebugResult({
          ok: true,
          phase: "open-existing",
          noteId: note.id,
          openedLabel: label,
          windowLabels: windows.map((window) => window.label),
        })
      } catch (err) {
        await postStickyFrontendDebugResult({
          ok: false,
          phase: "open-existing",
          error: errorMessage(err),
        })
      }
    }).then((value) => {
      if (disposed) {
        value()
      } else {
        unlistenExisting = value
      }
    })
    return () => {
      disposed = true
      unlisten?.()
      unlistenExisting?.()
    }
  }, [])

  const navItems: { id: Section; label: string; icon: LucideIcon }[] = [
    { id: "overview", label: "概览", icon: LayoutDashboard },
    { id: "news", label: "资讯", icon: Newspaper },
    { id: "tabArchives", label: "标签管理", icon: Archive },
    { id: "stickyNotes", label: "便签", icon: StickyNote },
    { id: "translate", label: "翻译", icon: Languages },
    ...(KnowledgeGraphSection ? [{ id: "graph" as const, label: "知识图谱", icon: ChartNetwork }] : []),
  ]
  const debugNavItems: { id: Section; label: string; icon: LucideIcon }[] =
    SHOW_DEVELOPMENT_TOOLS
      ? [
          ...(ModelDebug ? [{ id: "modelDebug" as const, label: "模型调用", icon: Activity }] : []),
          ...(KnowledgeSection ? [{ id: "knowledge" as const, label: "知识库", icon: Database }] : []),
          { id: "vectorDebug", label: "向量库", icon: Database },
          ...(ComponentPreview ? [{id:"componentPreview" as const,label:"组件预览",icon:PanelsTopLeft}] : []),
          { id: "ocrDebug", label: "OCR 调试", icon: Settings2 },
        ]
      : []

  const [settingsTarget, setSettingsTarget] = useState<"model-settings" | "note-settings" | "updates">("model-settings")
  const openSettings = (target: typeof settingsTarget = "model-settings") => {
    setSettingsTarget(target)
    setSection("settings")
  }
  const [tabTarget, setTabTarget] = useState<{ view: TabView; workspaceId?: string; request?: number }>({ view: "标签归档" })
  const navigate = (target: Section) => {
    setTabTarget({ view: "标签归档" })
    if (target === "settings") return openSettings()
    if (target === "news") void openNewsReader()
    else setSection(target)
  }

  return (
    <div className="tk-app-frame">
      <DesktopTitlebar />
      <div className="tk-desktop-shell">
        <aside className="tk-sidebar">
        <div>
          <div className="tk-brand-lockup">
            <img className="tk-brand-icon" src={tabkeepIcon} alt="" />
            <div className="tk-wordmark">
              Tab<span className="tk-wordmark-accent">Keep</span>
            </div>
          </div>
        </div>

        <button type="button" className="tk-nav-item tk-command-launch" aria-label="全局搜索" aria-keyshortcuts="Control+k" onClick={()=>setPalette("all")}>
          <Search size={16}/><span>全局搜索</span><kbd>Ctrl K</kbd>
        </button>
        <nav className="tk-sidebar-nav" aria-label="主导航">
          {navItems.map((item) => {
            const Icon = item.icon
            const active = section === item.id
            return (
              <button
                key={item.id}
                className={`tk-nav-item ${active ? "tk-nav-item-active" : ""}`}
                aria-current={active ? "page" : undefined}
                disabled={item.id === "news" && openingNewsReader}
                onClick={() => navigate(item.id)}>
                <Icon className="h-4 w-4" />
                <span>{item.label}</span>
              </button>
            )
          })}
        </nav>

        {debugNavItems.length > 0 && (
          <details className="tk-sidebar-debug">
            <summary className="tk-sidebar-debug-label">开发调试</summary>
            {debugNavItems.map((item) => {
              const Icon = item.icon
              const active = section === item.id
              return (
                <button
                  key={item.id}
                  className={`tk-nav-item ${active ? "tk-nav-item-active" : ""}`}
                  onClick={() => setSection(item.id)}>
                  <Icon className="h-4 w-4" />
                  <span>{item.label}</span>
                </button>
              )
            })}
          </details>
        )}
        {updates.release && section !== "settings" && (
          <button className="tk-nav-item" onClick={() => openSettings("updates")}>更新至 {updates.release.version}</button>
        )}
        <button className={`tk-nav-item ${section === "settings" ? "tk-nav-item-active" : ""}`}
          aria-current={section === "settings" ? "page" : undefined} onClick={() => openSettings()}>
          <Settings2 className="h-4 w-4" />设置
        </button>
        <div className="mt-2 flex items-center justify-between border-t border-border px-3 pt-2">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <PlugZap className="h-3.5 w-3.5" />
            <span>{backendReady ? "服务已连接" : desktopStatus?.startup_issue ? "启动失败" : "等待连接"}</span>
          </div>
          <Button variant="ghost" aria-label="刷新连接" title="刷新连接" onClick={refreshAll} disabled={refreshing}>
            <RefreshCw className={`h-4 w-4 ${refreshing ? "animate-spin" : ""}`} />
          </Button>
        </div>
        </aside>

        {palette && <GlobalSearch initialInput={palette === "notes" ? "@笔记 " : ""} onClose={() => setPalette(null)} onWorkspace={workspaceId => {
          setTabTarget(old => ({ view: "工作空间", workspaceId, request: (old.request ?? 0) + 1 }))
          setSection("tabArchives")
        }} />}
        <main className="tk-main">
        {section==="componentPreview" && ComponentPreview &&
          <Suspense fallback={<Skeleton/>}><ComponentPreview/></Suspense>}
        {section === "overview" && (
          <OverviewSection
            onNavigate={target => target === "noteSearch" ? setPalette("notes") : navigate(target)}
            onTabs={(view, workspaceId) => { setTabTarget({ view, workspaceId }); setSection("tabArchives") }}
            onDaily={() => void openNewsReader(true)}
            openingNews={openingNewsReader}
            newsError={newsReaderError}
            backendReady={backendReady}
            desktopStatus={desktopStatus}
            connectionError={connectionError}
            onRefresh={refreshAll}
            refreshing={refreshing}
          />
        )}
        {section === "news" && (
          <NewsLauncherSection
            opening={openingNewsReader}
            message={newsReaderMessage}
            error={newsReaderError}
            onOpen={target => void openNewsReader(false, target)}
          />
        )}
        {section === "tabArchives" && (
          <Suspense fallback={<Skeleton />}>
            <TabManagement
              key={tabTarget.request}
              initialView={tabTarget.view}
              workspaceId={tabTarget.workspaceId}
              grouping={<Suspense fallback={<Skeleton />}>
                <TabGroupingSettings revision={settingsRevision} />
              </Suspense>}
            />
          </Suspense>
        )}
        {section === "stickyNotes" && (
          <Suspense fallback={<Skeleton />}>
            <StickyNotesSection reminderFocusKey={stickyReminderFocusKey} />
          </Suspense>
        )}
        {section === "translate" && (
          <Suspense fallback={<Skeleton />}>
            <TranslateSection entries={translations} onHistory={setTranslations} />
          </Suspense>
        )}
        {section === "knowledge" && KnowledgeSection && (
          <Suspense fallback={<Skeleton />}><KnowledgeSection onSettings={() => openSettings("note-settings")} /></Suspense>
        )}
        {section === "graph" && KnowledgeGraphSection && (
          <Suspense fallback={<Skeleton />}>
            {graphNotes.message}
            {graphNotes.value && <KnowledgeGraphSection noteAdapter={graphNotes.value.adapter} />}
          </Suspense>
        )}
        {section === "settings" && (
          <Suspense fallback={<Skeleton />}>
            <SettingsSection
              updates={updates}
              revision={settingsRevision}
              initialTarget={settingsTarget}
            />
          </Suspense>
        )}
        {SHOW_DEVELOPMENT_TOOLS && section === "vectorDebug" && <VectorDebugSection />}
        {section === "modelDebug" && ModelDebug && (
          <Suspense fallback={<Skeleton />}><ModelDebug /></Suspense>
        )}
        {SHOW_DEVELOPMENT_TOOLS && section === "ocrDebug" && <OcrDebugSection />}
        </main>
      </div>
    </div>
  )
}

async function postStickyFrontendDebugResult(payload: unknown) {
  try {
    await fetch(`${DESKTOP_URL}/debug/sticky/frontend-result`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
  } catch {
    // Debug-only reporting must not affect the desktop app.
  }
}

function DesktopTitlebar() {
  const [maximized, setMaximized] = useState(false)

  useEffect(() => {
    let mounted = true
    getCurrentWindow()
      .isMaximized()
      .then((value) => {
        if (mounted) setMaximized(value)
      })
      .catch(() => {})
    return () => {
      mounted = false
    }
  }, [])

  const startDrag = async (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || event.detail > 1) return
    try {
      await getCurrentWindow().startDragging()
    } catch {
      // Native dragging may be rejected if the pointer is already released.
    }
  }

  const minimize = async () => {
    await getCurrentWindow().minimize()
  }

  const toggleMaximize = async () => {
    const currentWindow = getCurrentWindow()
    await currentWindow.toggleMaximize()
    setMaximized(await currentWindow.isMaximized())
  }

  const close = async () => {
    await getCurrentWindow().close()
  }

  return (
    <div className="tk-window-titlebar">
      <div className="tk-window-drag-region" onMouseDown={startDrag} onDoubleClick={toggleMaximize}>
        <img className="tk-window-app-icon" src={tabkeepIcon} alt="" />
        <div className="tk-window-title">
          <span>TabKeep</span>
        </div>
      </div>
      <div className="tk-window-controls">
        <button className="tk-window-control" type="button" onClick={minimize} aria-label="最小化">
          <span className="tk-window-control-min" />
        </button>
        <button className="tk-window-control" type="button" onClick={toggleMaximize} aria-label={maximized ? "还原" : "最大化"}>
          <span className={maximized ? "tk-window-control-restore" : "tk-window-control-max"} />
        </button>
        <button className="tk-window-control tk-window-control-close" type="button" onClick={close} aria-label="关闭">
          <span className="tk-window-control-x" />
        </button>
      </div>
    </div>
  )
}

export default App
