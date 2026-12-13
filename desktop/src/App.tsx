import { useEffect, useState } from "react"
import type { MouseEvent } from "react"
import { listen } from "@tauri-apps/api/event"
import { WebviewWindow } from "@tauri-apps/api/webviewWindow"
import { getCurrentWindow } from "@tauri-apps/api/window"
import type { LucideIcon } from "lucide-react"
import {
  Archive,
  ChartNetwork,
  Database,
  KeyRound,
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
  DEFAULT_MODEL_CONFIG,
  DEFAULT_NOTE_ADAPTER,
  backendRequest,
  checkBackendHealth,
  clearCachedApiToken,
  createNewsBrowserSession,
  createStickyNoteWindow,
  getCachedApiToken,
  getDesktopStatus,
  listStickyNotes,
  loadBackendConfig,
  openStickyNoteWindow,
  openExternalTarget,
  setCachedApiToken,
} from "./api"
import type {
  DesktopStatus,
  ModelConfig,
  NoteAdapterConfig,
  TabCategory,
  TabData,
} from "./types"
import { Button } from "./components/primitives"
import { errorMessage } from "./lib/errors"
import { KnowledgeGraphSection } from "./sections/KnowledgeGraphSection"
import { KnowledgeSection } from "./sections/KnowledgeSection"
import { ConnectionDebugSection } from "./sections/ConnectionDebugSection"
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
import { SettingsSection } from "./sections/SettingsSections"
import { StickyNotesSection } from "./sections/StickyNotesSection"
import { TabGroupArchivesSection } from "./sections/TabGroupArchivesSection"
import { StickyNoteWindow } from "./sections/stickyNotes/StickyNoteWindow"
import { TranslateSection } from "./sections/TranslateSection"
import { VectorDebugSection } from "./sections/VectorDebugSection"
import tabkeepIcon from "./assets/tabkeep-icon.png"

type Section =
  | "overview"
  | "news"
  | "tabArchives"
  | "stickyNotes"
  | "translate"
  | "knowledge"
  | "graph"
  | "settings"
  | "connectionDebug"
  | "vectorDebug"
  | "ocrDebug"
const importMetaEnv = (import.meta as ImportMeta & {
  env?: Record<string, string | boolean | undefined>
}).env
const SHOW_DEVELOPMENT_TOOLS = importMetaEnv?.DEV === true

function App() {
  const view = new URLSearchParams(window.location.search).get("view")
  if (view === "capture") return <CaptureOverlay />
  if (view === "ocr-result") return <OcrResultWindow />
  if (view === "region-box") return <RegionBoxWindow />
  if (view === "region-panel") return <RegionPanelWindow />
  if (view === "selection-panel") return <SelectionPanelWindow />
  if (view === "sticky-note") return <StickyNoteWindow />
  if (view === "sticky-note-tile") return <StickyNoteWindow initialSurfaceMode="tile" />
  return <DesktopApp />
}

function DesktopApp() {
  const [section, setSection] = useState<Section>("overview")
  const [desktopStatus, setDesktopStatus] = useState<DesktopStatus | null>(null)
  const [backendReady, setBackendReady] = useState<boolean | null>(null)
  const [connectionError, setConnectionError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [tabs, setTabs] = useState<TabData[]>([])
  const [modelConfig, setModelConfig] = useState<ModelConfig>(DEFAULT_MODEL_CONFIG)
  const [tabCategories, setTabCategories] = useState<TabCategory[]>([])
  const [noteAdapter, setNoteAdapter] = useState<NoteAdapterConfig>(DEFAULT_NOTE_ADAPTER)
  const [tokenInput, setTokenInput] = useState("")
  const [stickyReminderFocusKey, setStickyReminderFocusKey] = useState(0)
  const [openingNewsReader, setOpeningNewsReader] = useState(false)
  const [newsReaderMessage, setNewsReaderMessage] = useState("")
  const [newsReaderError, setNewsReaderError] = useState("")

  const openNewsReader = async () => {
    setSection("news")
    setOpeningNewsReader(true)
    setNewsReaderError("")
    setNewsReaderMessage("")
    let ticketCreated = false
    try {
      const { ticket } = await createNewsBrowserSession()
      ticketCreated = true
      const readerBaseUrl =
        importMetaEnv?.DEV === true
          ? "http://127.0.0.1:5176/"
          : "http://127.0.0.1:38471/reader/"
      await openExternalTarget(`${readerBaseUrl}#ticket=${encodeURIComponent(ticket)}`)
      setNewsReaderMessage("资讯阅读页已在浏览器中打开。")
    } catch (error) {
      const recovery = ticketCreated
        ? "请检查系统默认浏览器设置后重试。"
        : error instanceof BackendRequestError && error.status === 401
          ? "请检查设置中的本机 API Token 后重试。"
          : "请确认本机后端正在运行后重试。"
      setNewsReaderError(`${errorMessage(error)}。${recovery}`)
    } finally {
      setOpeningNewsReader(false)
    }
  }

  const refreshAll = async () => {
    setRefreshing(true)
    setConnectionError(null)
    try {
      const status = await getDesktopStatus()
      setDesktopStatus(status)
      const token = await getCachedApiToken()
      setTokenInput(token ?? "")

      const backendOk = await checkBackendHealth()
      setBackendReady(backendOk)
      if (!backendOk) {
        setConnectionError("服务正在启动，请稍候")
        return
      }

      try {
        const config = await loadBackendConfig()
        setModelConfig(config.modelConfig)
        setTabCategories(config.tabCategories)
        setNoteAdapter(config.noteAdapter)
      } catch (err) {
        setConnectionError(errorMessage(err))
      }

      try {
        const data = await backendRequest<TabData[]>("GET", "/tabs")
        setTabs(Array.isArray(data) ? data : [])
      } catch {
        setTabs([])
      }
    } finally {
      setRefreshing(false)
    }
  }

  useEffect(() => {
    refreshAll()
  }, [])

  useEffect(() => {
    if (backendReady !== false) return

    let checking = false
    const timer = window.setInterval(async () => {
      if (checking) return
      checking = true
      try {
        if (await checkBackendHealth()) {
          await refreshAll()
        }
      } finally {
        checking = false
      }
    }, 2000)

    return () => window.clearInterval(timer)
  }, [backendReady])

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
    { id: "tabArchives", label: "标签归档", icon: Archive },
    { id: "stickyNotes", label: "便签", icon: StickyNote },
    { id: "translate", label: "翻译", icon: Languages },
    { id: "knowledge", label: "知识库", icon: Database },
    { id: "graph", label: "知识图谱", icon: ChartNetwork },
    { id: "settings", label: "设置", icon: Settings2 },
  ]
  const debugNavItems: { id: Section; label: string; icon: LucideIcon }[] =
    SHOW_DEVELOPMENT_TOOLS
      ? [
          { id: "connectionDebug", label: "连接调试", icon: KeyRound },
          { id: "vectorDebug", label: "向量库", icon: Database },
          { id: "ocrDebug", label: "OCR 调试", icon: Settings2 },
        ]
      : []

  const saveToken = async () => {
    const token = tokenInput.trim()
    if (!token) return
    await setCachedApiToken(token)
    await refreshAll()
  }

  const clearToken = async () => {
    await clearCachedApiToken()
    setTokenInput("")
    await refreshAll()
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

        <nav className="tk-sidebar-nav">
          {navItems.map((item) => {
            const Icon = item.icon
            const active = section === item.id
            return (
              <button
                key={item.id}
                className={`tk-nav-item ${active ? "tk-nav-item-active" : ""}`}
                disabled={item.id === "news" && openingNewsReader}
                onClick={() => {
                  if (item.id === "news") {
                    void openNewsReader()
                  } else {
                    setSection(item.id)
                  }
                }}>
                <Icon className="h-4 w-4" />
                <span>{item.label}</span>
              </button>
            )
          })}
        </nav>

        {debugNavItems.length > 0 && (
          <div className="tk-sidebar-debug">
            <p className="tk-sidebar-debug-label">开发调试</p>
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
          </div>
        )}

        <div className="space-y-3 border-t border-border pt-4">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <PlugZap className="h-3.5 w-3.5" />
            <span>{desktopStatus?.ok ? "服务已连接" : "等待连接"}</span>
          </div>
          <Button variant="secondary" className="w-full" onClick={refreshAll} disabled={refreshing}>
            <RefreshCw className={`h-4 w-4 ${refreshing ? "animate-spin" : ""}`} />
            刷新
          </Button>
        </div>
        </aside>

        <main className="tk-main">
        {section === "overview" && (
          <OverviewSection
            tabs={tabs}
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
            onOpen={() => void openNewsReader()}
          />
        )}
        {section === "tabArchives" && <TabGroupArchivesSection />}
        {section === "stickyNotes" && (
          <StickyNotesSection reminderFocusKey={stickyReminderFocusKey} />
        )}
        {section === "translate" && <TranslateSection />}
        {section === "knowledge" && <KnowledgeSection />}
        {section === "graph" && <KnowledgeGraphSection noteAdapter={noteAdapter} />}
        {section === "settings" && (
          <SettingsSection
            tabs={tabs}
            categories={tabCategories}
            setCategories={setTabCategories}
            modelConfig={modelConfig}
            setModelConfig={setModelConfig}
            noteAdapter={noteAdapter}
            setNoteAdapter={setNoteAdapter}
          />
        )}
        {SHOW_DEVELOPMENT_TOOLS && section === "connectionDebug" && (
          <ConnectionDebugSection
            desktopStatus={desktopStatus}
            backendReady={backendReady}
            connectionError={connectionError}
            tokenInput={tokenInput}
            setTokenInput={setTokenInput}
            onSaveToken={saveToken}
            onClearToken={clearToken}
          />
        )}
        {SHOW_DEVELOPMENT_TOOLS && section === "vectorDebug" && <VectorDebugSection />}
        {SHOW_DEVELOPMENT_TOOLS && section === "ocrDebug" && <OcrDebugSection />}
        </main>
      </div>
    </div>
  )
}

async function postStickyFrontendDebugResult(payload: unknown) {
  try {
    await fetch("http://127.0.0.1:38472/debug/sticky/frontend-result", {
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
