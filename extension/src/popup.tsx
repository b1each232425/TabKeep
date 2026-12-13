// Popup UI —— 弹窗主页面,500px 宽。
//
// 按职能分 4 段:
//   1. imports + 常量 + 类型
//   2. IndexPopup 主组件:tab 列表 / 按钮 / 弹窗触发
//   3. NotebookPickerModal:选笔记本 + 文档树 + 保存按钮
//   4. DocTree 递归子组件

import {
  Camera,
  ChevronDown,
  ChevronRight,
  Copy,
  Languages,
  Sparkles,
  Star,
  StarOff,
  X
} from "lucide-react"
import { useEffect, useRef, useState } from "react"

import { Button } from "./components/ui/button"
import {
  apiFetch,
  captureWithDesktop,
  checkBackendHealth,
  checkDesktopHealth,
  translateWithDesktop
} from "./config/api"
import {
  FLOATING_SAVE_REQUEST_KEY,
  type FloatingSaveRequest
} from "./services/floatingActions"
import {
  getTKtranslatorStatusInTab,
  getTKtranslatorVideoStatusInTab,
  selectTKtranslatorVideoTrackInTab,
  startTKtranslatorInTab,
  startTKtranslatorVideoInTab,
  stopTKtranslatorInTab,
  stopTKtranslatorVideoInTab
} from "./services/tktranslator"
import type { TKtranslatorVideoResponse } from "./translator/TKtranslatorVideo"
import type { DocNode, NotebookInfo, TabData } from "./types"
import { loadFromIDB } from "./utils/indexedDB"
import { groupTabsByDomain } from "./utils/tabUtils"

import "./style.css"

// ─────────────────────────────────────────────────────────────
// 1. 常量 + 类型
// ─────────────────────────────────────────────────────────────
const MAX_CONTENT_CHARS = 200_000

// 单个 tab 当前保存状态(驱动按钮的图标颜色 / 是否转圈 / 禁用)
type SaveStatus = "extracting" | "summarizing" | "saving" | "ok" | "error"
// 三档收藏模式
type SaveMode = "link" | "full" | "summary"
// 弹窗状态
type Pending = {
  tab: TabData
  full: boolean // true 表示有 content(全文 / 摘录)
  summary: boolean // 标记摘要是否已生成(用于预览和保存)
  content: string | undefined
  extractError?: string
  summarizeError?: string
} | null

type TranslationState = {
  title: string
  source: string
  translated?: string
  model?: string
  error?: string
} | null

type PageTranslationStatus = {
  ok: boolean
  status: "translating" | "completed" | "stopped"
  tabId?: number
  totalCount?: number
  translatedCount?: number
  failedCount?: number
  error?: string
}

// ─────────────────────────────────────────────────────────────
// 2. IndexPopup 主组件
// ─────────────────────────────────────────────────────────────
function IndexPopup() {
  // 状态
  const [tabs, setTabs] = useState<TabData[]>([])
  const [loading, setLoading] = useState(true)
  const [showGrouped, setShowGrouped] = useState(false) // "原始" vs "整理" 视图切换
  const [saveStatus, setSaveStatus] = useState<Record<number, SaveStatus>>({}) // 每个 tab id 一份状态
  const [pending, setPending] = useState<Pending>(null) // 弹窗状态
  const [backendReady, setBackendReady] = useState<boolean | null>(null)
  const [desktopReady, setDesktopReady] = useState<boolean | null>(null)
  const [translation, setTranslation] = useState<TranslationState>(null)
  const [translating, setTranslating] = useState(false)
  const [pageTranslation, setPageTranslation] = useState<PageTranslationStatus>(
    {
      ok: true,
      status: "stopped"
    }
  )
  const [pageTranslationBusy, setPageTranslationBusy] = useState(false)
  const [pageTranslationStarting, setPageTranslationStarting] = useState(false)
  const [videoSubtitle, setVideoSubtitle] = useState<TKtranslatorVideoResponse>({
    ok: true,
    name: "TKtranslatorVideo",
    status: "stopped"
  })
  const [videoSubtitleBusy, setVideoSubtitleBusy] = useState(false)
  const activeTranslationTabId = useRef<number | undefined>(undefined)
  const [desktopOcrStatus, setDesktopOcrStatus] = useState<string | null>(null)
  const handleSaveRef = useRef<(tab: TabData, mode: SaveMode) => Promise<void>>(
    async () => undefined
  )

  // 启动:从 IDB 拉 tab 列表
  useEffect(() => {
    loadFromIDB<TabData>().then((data) => {
      if (data) {
        setTabs(data)
      }
      setLoading(false)
    })
  }, [])

  useEffect(() => {
    let cancelled = false
    const onProgress = (message: TKtranslatorVideoResponse & { type?: string }) => {
      if (message?.type === "TKTRANSLATOR_VIDEO_PROGRESS" && message.tabId === activeTranslationTabId.current) {
        setVideoSubtitle(message)
      }
    }
    chrome.runtime.onMessage.addListener(onProgress)
    chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
      if (cancelled || tab?.id === undefined) return
      activeTranslationTabId.current = tab.id
      return getTKtranslatorVideoStatusInTab(tab.id)
    }).then((status) => {
      if (!cancelled && status) setVideoSubtitle(status)
    }).catch(() => undefined)
    return () => {
      cancelled = true
      chrome.runtime.onMessage.removeListener(onProgress)
    }
  }, [])

  useEffect(() => {
    void chrome.runtime
      .sendMessage({ type: "INITIALIZE_SUMMARY_TEMPLATE" })
      .catch(() => undefined)
  }, [])

  useEffect(() => {
    let cancelled = false
    const onProgress = (message: PageTranslationStatus & { type?: string }) => {
      if (
        message?.type === "TKTRANSLATOR_PROGRESS" &&
        message.tabId === activeTranslationTabId.current
      ) {
        setPageTranslation(message)
      }
    }
    chrome.runtime.onMessage.addListener(onProgress)

    chrome.tabs
      .query({ active: true, currentWindow: true })
      .then(([tab]) => {
        if (cancelled || tab?.id === undefined) return
        activeTranslationTabId.current = tab.id
        return getTKtranslatorStatusInTab(tab.id)
      })
      .then((status) => {
        if (!cancelled && status)
          setPageTranslation(status as PageTranslationStatus)
      })
      .catch(() => undefined)

    return () => {
      cancelled = true
      chrome.runtime.onMessage.removeListener(onProgress)
    }
  }, [])

  // 打开 popup 时探测后端,给用户一个明确状态。
  useEffect(() => {
    let cancelled = false
    checkBackendHealth().then((ok) => {
      if (!cancelled) setBackendReady(ok)
    })
    checkDesktopHealth().then((ok) => {
      if (!cancelled) setDesktopReady(ok)
    })
    return () => {
      cancelled = true
    }
  }, [])

  const groupedTabs = groupTabsByDomain(tabs)

  const getActiveTab = async (): Promise<TabData | null> => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    if (!tab) return null
    return {
      id: tab.id,
      title: tab.title,
      url: tab.url,
      favIconUrl: tab.favIconUrl,
      active: tab.active,
      pinned: tab.pinned
    }
  }

  const handleTranslateTitle = async () => {
    setTranslating(true)
    try {
      const tab = await getActiveTab()
      const text = tab?.title?.trim()
      if (!text) {
        setTranslation({
          title: "翻译标题",
          source: "",
          error: "当前标签页没有标题"
        })
        return
      }
      const result = await translateWithDesktop(
        {
          text,
          targetLang: "简体中文",
          context: tab?.url
        },
        "/translate"
      )
      setTranslation({
        title: "翻译标题",
        source: text,
        translated: result.translatedText,
        model: result.model,
        error: result.ok ? undefined : result.error
      })
    } catch (e) {
      setTranslation({ title: "翻译标题", source: "", error: String(e) })
    } finally {
      setTranslating(false)
    }
  }

  const handleTranslateSelection = async () => {
    setTranslating(true)
    try {
      const tab = await getActiveTab()
      if (!tab?.id) {
        setTranslation({
          title: "翻译选中",
          source: "",
          error: "找不到当前标签页"
        })
        return
      }
      let text = ""
      try {
        const selection = await chrome.tabs.sendMessage(tab.id, {
          type: "GET_SELECTION"
        })
        text = selection?.text?.trim() ?? ""
      } catch {
        text = ""
      }
      if (!text) {
        setTranslation({
          title: "翻译选中",
          source: "",
          error: "当前页面没有选中文本,或该页面暂不可访问"
        })
        return
      }
      const result = await translateWithDesktop(
        {
          text,
          targetLang: "简体中文",
          context: tab.url
        },
        "/selection_translate"
      )
      setTranslation({
        title: "翻译选中",
        source: text,
        translated: result.translatedText,
        model: result.model,
        error: result.ok ? undefined : result.error
      })
    } catch (e) {
      setTranslation({ title: "翻译选中", source: "", error: String(e) })
    } finally {
      setTranslating(false)
    }
  }

  const handlePageTranslation = async () => {
    setPageTranslationBusy(true)
    try {
      const tab = await getActiveTab()
      if (tab?.id === undefined) throw new Error("找不到当前标签页")
      activeTranslationTabId.current = tab.id
      const type =
        pageTranslation.status === "stopped"
          ? "START_TKTRANSLATOR"
          : "STOP_TKTRANSLATOR"
      const starting = type === "START_TKTRANSLATOR"
      setPageTranslationStarting(starting)
      if (starting) {
        setPageTranslation({
          ok: true,
          status: "translating",
          tabId: tab.id,
          totalCount: 0,
          translatedCount: 0,
          failedCount: 0
        })
      }
      const response = starting
        ? await startTKtranslatorInTab(tab.id)
        : await stopTKtranslatorInTab(tab.id)
      setPageTranslation(response)
    } catch (error) {
      setPageTranslation({
        ok: false,
        status: "stopped",
        error: error instanceof Error ? error.message : String(error)
      })
    } finally {
      setPageTranslationStarting(false)
      setPageTranslationBusy(false)
    }
  }

  const handleVideoSubtitle = async () => {
    setVideoSubtitleBusy(true)
    try {
      const tab = await getActiveTab()
      if (tab?.id === undefined) throw new Error("找不到当前标签页")
      activeTranslationTabId.current = tab.id
      const starting = ["stopped", "unsupported", "error"].includes(videoSubtitle.status)
      const response = starting
        ? await startTKtranslatorVideoInTab(tab.id)
        : await stopTKtranslatorVideoInTab(tab.id)
      setVideoSubtitle(response)
    } catch (error) {
      setVideoSubtitle({
        ok: false,
        name: "TKtranslatorVideo",
        status: "error",
        error: error instanceof Error ? error.message : String(error)
      })
    } finally {
      setVideoSubtitleBusy(false)
    }
  }

  const handleVideoTrackChange = async (trackId: string) => {
    const tab = await getActiveTab()
    if (tab?.id === undefined) return
    try {
      const response = await selectTKtranslatorVideoTrackInTab(tab.id, trackId)
      setVideoSubtitle(response)
    } catch (error) {
      setVideoSubtitle((current) => ({
        ...current,
        ok: false,
        status: "error",
        error: error instanceof Error ? error.message : String(error)
      }))
    }
  }

  const handleDesktopOcr = (mode: "recognize" | "translate") => {
    setDesktopOcrStatus("已交给桌面端,请在屏幕上框选区域")
    chrome.runtime.sendMessage(
      {
        type:
          mode === "recognize"
            ? "START_DESKTOP_OCR_RECOGNIZE"
            : "START_DESKTOP_OCR_TRANSLATE",
        sourceLang: "auto",
        targetLang: "简体中文"
      },
      (res: { ok?: boolean; error?: string } | undefined) => {
        if (chrome.runtime.lastError) {
          return
        }
        if (!res?.ok) {
          setDesktopOcrStatus(res?.error ?? "桌面端 OCR 未完成")
          return
        }
        setDesktopOcrStatus("结果已显示在桌面悬浮窗")
      }
    )
  }

  /**
   * 三档收藏的入口(仅链接 / 全文 / 摘要)。
   * 流程:
   *   1. link  → 直接弹窗(无 content)
   *   2. full  → 让 background extract content,弹窗(有 content)
   *   3. summary → 先提取正文,用户选好目标后生成并直接保存摘要
   */
  const handleSave = async (tab: TabData, mode: SaveMode) => {
    if (tab.id === undefined) return
    const tabId = tab.id

    let content: string | undefined
    let summary = false
    let extractError: string | undefined
    let summarizeError: string | undefined

    if (mode !== "link") {
      setSaveStatus((s) => ({ ...s, [tabId]: "extracting" }))
      try {
        const res = await chrome.runtime.sendMessage({
          type: "EXTRACT_CONTENT_FOR_PICKER",
          tab
        })
        if (res?.ok && res.content) {
          content = res.content
        } else {
          extractError = res?.error ?? "提取失败"
          console.warn(`[TabKeep] 提取失败: ${extractError}`)
        }
      } catch (e) {
        extractError = `消息到 background 失败: ${String(e)}(可能扩展需要重新加载)`
        console.warn(`[TabKeep] ${extractError}`)
      }
    }

    // 摘要模式先提取正文，让用户选好笔记位置后再生成并直接保存摘要。

    setSaveStatus((s) => ({ ...s, [tabId]: "saving" }))
    setPending({
      tab,
      full: mode !== "link",
      summary,
      content,
      extractError,
      summarizeError
    })
  }

  handleSaveRef.current = handleSave

  useEffect(() => {
    let cancelled = false
    let consuming = false
    const consumePendingSave = async () => {
      if (consuming) return
      consuming = true
      try {
        const values = await chrome.storage.local.get(FLOATING_SAVE_REQUEST_KEY)
        const request = values[
          FLOATING_SAVE_REQUEST_KEY
        ] as FloatingSaveRequest | undefined
        if (!request) return
        await chrome.storage.local.remove(FLOATING_SAVE_REQUEST_KEY)
        if (
          cancelled ||
          Date.now() - request.createdAt > 2 * 60 * 1000 ||
          !request.tab ||
          request.tab.id === undefined ||
          (request.mode !== "full" && request.mode !== "summary")
        ) {
          return
        }
        void handleSaveRef.current(request.tab, request.mode)
      } catch (error) {
        console.warn("[TabKeep] 读取页面收藏请求失败:", error)
      } finally {
        consuming = false
      }
    }

    const onStorageChanged = (
      changes: Record<string, chrome.storage.StorageChange>,
      areaName: string
    ) => {
      if (areaName === "local" && changes[FLOATING_SAVE_REQUEST_KEY]?.newValue) {
        void consumePendingSave()
      }
    }

    chrome.storage.onChanged.addListener(onStorageChanged)
    void consumePendingSave()
    return () => {
      cancelled = true
      chrome.storage.onChanged.removeListener(onStorageChanged)
    }
  }, [])

  // 弹窗关闭(右上角 ✕)
  const handleModalClose = () => {
    if (pending) {
      setSaveStatus((s) => ({ ...s, [pending.tab.id!]: "error" }))
    }
    setPending(null)
  }

  // 弹窗保存回调
  const handleModalSaved = (ok: boolean, _error?: string) => {
    if (!pending) return
    setSaveStatus((s) => ({ ...s, [pending.tab.id!]: ok ? "ok" : "error" }))
    setPending(null)
  }

  return (
    <div
      className="relative p-4 pb-16 max-h-96 overflow-y-auto"
      style={{ minWidth: 500, width: 500 }}>
      {/* ── 顶部条:标题 + 工具按钮 ── */}
      <div className="flex items-center justify-between mb-3">
        <div className="flex items-center gap-1">
          <h3 className="text-lg font-semibold">TabKeep</h3>
          <span
            className={`text-[11px] ${
              backendReady === null
                ? "text-gray-400"
                : backendReady
                  ? "text-green-600"
                  : "text-red-600"
            }`}>
            {backendReady === null
              ? "检查中"
              : backendReady
                ? "后端已连接"
                : "后端未连接"}
          </span>
          <span
            className={`text-[11px] ${
              desktopReady === null
                ? "text-gray-400"
                : desktopReady
                  ? "text-green-600"
                  : "text-gray-400"
            }`}>
            {desktopReady === null
              ? "桌面检查中"
              : desktopReady
                ? "桌面已连接"
                : "桌面未连接"}
          </span>
        </div>
        <div>
          <Button
            size="sm"
            variant={showGrouped ? "default" : "outline"}
            onClick={() => setShowGrouped(!showGrouped)}>
            {showGrouped ? "全部标签" : "按域名查看"}
          </Button>
        </div>
      </div>

      <details className="mb-3 rounded border border-gray-200 bg-white">
        <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-gray-700">
          更多工具
        </summary>
        <div className="flex flex-wrap items-center gap-2 border-t border-gray-100 p-2">
          <Button
            size="sm"
            variant="outline"
            disabled={translating || desktopReady === false}
            onClick={handleTranslateTitle}
            title="翻译当前标签页标题">
            <Languages
              className={`h-3 w-3 mr-1 ${translating ? "animate-pulse" : ""}`}
            />
            译标题
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={translating || desktopReady === false}
            onClick={handleTranslateSelection}
            title="翻译当前页面选中文本">
            <Languages
              className={`h-3 w-3 mr-1 ${translating ? "animate-pulse" : ""}`}
            />
            译选中
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={desktopReady === false}
            onClick={() => handleDesktopOcr("recognize")}
            title="调用桌面端截图 OCR">
            <Camera className="h-3 w-3 mr-1" />
            截图 OCR
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={desktopReady === false}
            onClick={() => handleDesktopOcr("translate")}
            title="调用桌面端截图翻译">
            <Languages className="h-3 w-3 mr-1" />
            截图翻译
          </Button>
        </div>
      </details>

      {(pageTranslation.status !== "stopped" || pageTranslation.error) && (
        <div className="mb-3 flex items-center justify-between gap-3 rounded border border-gray-200 bg-gray-50 px-2 py-2">
          <div className="min-w-0">
            <div className="text-xs font-medium text-gray-800">
              页面翻译
            </div>
            <div className="mt-0.5 text-[11px] text-gray-500" role="status">
              {pageTranslation.error
                ? pageTranslation.error
                : pageTranslation.status === "translating"
                  ? (pageTranslation.totalCount ?? 0) === 0
                    ? "正在识别正文段落…"
                    : `正在处理 ${(pageTranslation.translatedCount ?? 0) + (pageTranslation.failedCount ?? 0)}/${pageTranslation.totalCount ?? 0} 段，已显示 ${pageTranslation.translatedCount ?? 0} 段译文`
                  : pageTranslation.status === "completed"
                    ? (pageTranslation.failedCount ?? 0) > 0
                      ? `已处理 ${(pageTranslation.translatedCount ?? 0) + (pageTranslation.failedCount ?? 0)}/${pageTranslation.totalCount ?? 0} 段，成功显示 ${pageTranslation.translatedCount ?? 0} 段，失败 ${pageTranslation.failedCount ?? 0} 段`
                      : `已翻译 ${pageTranslation.translatedCount ?? 0}/${pageTranslation.totalCount ?? 0} 段，可恢复原文`
                    : "只处理当前页面正文；停止后会移除已插入的译文"}
            </div>
          </div>
          <Button
            size="sm"
            variant={pageTranslation.status === "stopped" ? "outline" : "default"}
            disabled={
              pageTranslationBusy ||
              (pageTranslation.status === "stopped" && desktopReady === false)
            }
            onClick={handlePageTranslation}
            title={
              pageTranslation.status === "stopped"
                ? "翻译当前页面正文"
                : "停止翻译并恢复原文"
            }>
            {pageTranslationBusy
              ? pageTranslationStarting
                ? "正在启动..."
                : "处理中..."
              : pageTranslation.status === "stopped"
                ? "翻译当前页"
                : "停止并恢复原文"}
          </Button>
        </div>
      )}

      <div className="mb-3 rounded border border-gray-200 bg-gray-50 px-2 py-2">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-xs font-medium text-gray-800">视频字幕</div>
            <div className="mt-0.5 text-[11px] text-gray-500" role="status">
              {videoSubtitle.error
                ? videoSubtitle.error
                : videoSubtitle.status === "detecting"
                  ? "正在查找可读取的字幕轨…"
                  : videoSubtitle.status === "translating"
                    ? `正在翻译字幕，已完成 ${videoSubtitle.translatedCount ?? 0}/${videoSubtitle.totalCount ?? 0} 条`
                    : videoSubtitle.status === "active"
                      ? `使用 ${videoSubtitle.tracks?.find((track) => track.id === videoSubtitle.selectedTrackId)?.label ?? "字幕轨"}，已翻译 ${videoSubtitle.translatedCount ?? 0}/${videoSubtitle.totalCount ?? 0} 条`
                      : "读取当前视频提供的字幕轨，并在播放器上显示双语字幕"}
            </div>
          </div>
          <Button
            size="sm"
            variant={videoSubtitle.status === "stopped" || videoSubtitle.status === "unsupported" || videoSubtitle.status === "error" ? "outline" : "default"}
            disabled={
              videoSubtitleBusy ||
              (videoSubtitle.status !== "active" && videoSubtitle.status !== "translating" && desktopReady === false)
            }
            onClick={handleVideoSubtitle}
            title={
              videoSubtitle.status === "active" || videoSubtitle.status === "translating"
                ? "停止字幕翻译并恢复播放器字幕"
                : "翻译当前视频字幕"
            }>
            {videoSubtitleBusy
              ? "处理中…"
              : videoSubtitle.status === "active" || videoSubtitle.status === "translating"
                ? "停止翻译"
                : "翻译视频字幕"}
          </Button>
        </div>
        {videoSubtitle.tracks && videoSubtitle.tracks.length > 1 && videoSubtitle.status !== "stopped" && (
          <label className="mt-2 flex items-center gap-2 text-[11px] text-gray-600">
            字幕轨
            <select
              className="min-w-0 flex-1 rounded border border-gray-200 bg-white px-2 py-1 text-xs text-gray-700"
              value={videoSubtitle.selectedTrackId ?? ""}
              disabled={videoSubtitleBusy}
              onChange={(event) => void handleVideoTrackChange(event.currentTarget.value)}>
              {videoSubtitle.tracks.map((track) => (
                <option key={track.id} value={track.id}>
                  {track.label}{track.language ? ` · ${track.language}` : ""}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      {desktopOcrStatus && (
        <div className="mb-3 rounded border border-blue-100 bg-blue-50 px-2 py-1.5 text-xs text-blue-700">
          {desktopOcrStatus}
        </div>
      )}

      {/* ── 视图切换:加载中 / 整理视图 / 原始视图 ── */}
      {loading ? (
        <p className="text-sm text-gray-500">加载中...</p>
      ) : showGrouped ? (
        // 整理视图:按域分组
        <>
          <p className="text-sm text-gray-600 mb-3">
            共 {tabs.length} 个标签页,{groupedTabs.length} 个域名
          </p>
          <div className="space-y-2">
            {groupedTabs.map((group) => (
              <div
                key={group.domain}
                className="border border-gray-200 rounded-lg p-2">
                <div className="flex items-center gap-2 mb-2">
                  {group.favIconUrl ? (
                    <img
                      src={group.favIconUrl}
                      className="w-5 h-5 flex-shrink-0 object-cover"
                      alt=""
                      onError={(e) => e.currentTarget.classList.add("hidden")}
                    />
                  ) : (
                    <div className="w-5 h-5 flex-shrink-0 bg-gray-200 rounded flex items-center justify-center text-xs text-gray-500">
                      {group.isOther ? "?" : group.domain[0].toUpperCase()}
                    </div>
                  )}
                  <span className="flex-1 text-sm font-medium truncate">
                    {group.domain}
                  </span>
                  <span className="text-xs text-gray-500">({group.count})</span>
                </div>
                <div className="pl-7">
                  {group.tabs.map((tab, idx) => (
                    <div key={tab.id}>
                      <a
                        href={tab.url}
                        target="_blank"
                        className="block text-xs truncate text-blue-600 hover:underline"
                        title={tab.url}>
                        {tab.title || "无标题"}
                      </a>
                      {idx < group.tabs.length - 1 && <br />}
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </>
      ) : (
        // 标签列表:每个 tab 一行,提供全文 / 摘要收藏
        <>
          <p className="text-sm text-gray-600 mb-3">
            共 {tabs.length} 个标签页
          </p>
          <div className="space-y-1">
            {tabs.map((tab) => {
              const status =
                tab.id !== undefined ? saveStatus[tab.id] : undefined
              const busy = status === "saving" || status === "extracting"
              const FullIcon = status === "ok" ? StarOff : Star
              return (
                <div
                  key={tab.id}
                  className="flex items-center gap-2 py-1 border-b border-gray-100">
                  {tab.favIconUrl && (
                    <img
                      src={tab.favIconUrl}
                      className="w-3 h-3 flex-shrink-0"
                      style={{ width: 12, height: 12 }}
                      alt=""
                      onError={(e) => e.currentTarget.classList.add("hidden")}
                    />
                  )}
                  <a
                    href={tab.url}
                    target="_blank"
                    className="flex-1 text-xs truncate text-blue-600 hover:underline"
                    title={tab.url}>
                    {tab.title || "无标题"}
                  </a>
                  {/* ★ 全文 */}
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-6 w-6"
                    disabled={busy}
                    onClick={() => handleSave(tab, "full")}
                    title={
                      status === "extracting" ? "提取中..." : "全文收藏(含正文)"
                    }>
                    <FullIcon
                      className={`h-3 w-3 ${
                        status === "ok"
                          ? "text-green-600"
                          : status === "error"
                            ? "text-red-600"
                            : "text-amber-500"
                      } ${status === "extracting" ? "animate-pulse" : ""}`}
                    />
                  </Button>
                  {/* 生成摘要 */}
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-6 w-6"
                    disabled={busy}
                    onClick={() => handleSave(tab, "summary")}
                    title={
                      status === "summarizing"
                        ? "摘要生成中..."
                        : status === "extracting"
                          ? "提取中..."
                          : "生成摘要"
                    }>
                    <Sparkles
                      className={`h-3 w-3 ${
                        status === "ok"
                          ? "text-green-600"
                          : status === "error"
                            ? "text-red-600"
                            : "text-purple-500"
                      } ${
                        status === "summarizing" || status === "extracting"
                          ? "animate-pulse"
                          : ""
                      }`}
                    />
                  </Button>
                </div>
              )
            })}
          </div>
        </>
      )}

      {/* ── 弹窗:有 pending 时挂载 ── */}
      {pending && (
        <NotebookPickerModal
          tab={pending.tab}
          content={pending.content}
          summary={pending.summary}
          extractError={pending.extractError}
          summarizeError={pending.summarizeError}
          onClose={handleModalClose}
          onSaved={handleModalSaved}
          onContentUpdate={(c) =>
            setPending((p) => (p ? { ...p, content: c } : p))
          }
          onSummaryUpdate={(s) =>
            setPending((p) => (p ? { ...p, summary: s } : p))
          }
          onSummarizeErrorUpdate={(e) =>
            setPending((p) => (p ? { ...p, summarizeError: e } : p))
          }
        />
      )}
      {translation && (
        <TranslationModal
          translation={translation}
          onClose={() => setTranslation(null)}
        />
      )}
    </div>
  )
}

function TranslationModal({
  translation,
  onClose
}: {
  translation: NonNullable<TranslationState>
  onClose: () => void
}) {
  const copyText = async () => {
    if (!translation.translated) return
    await navigator.clipboard.writeText(translation.translated)
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-2">
      <div className="bg-white rounded-lg shadow-lg w-full max-w-md max-h-[80vh] flex flex-col">
        <div className="p-3 border-b flex items-center justify-between">
          <h4 className="text-sm font-semibold truncate pr-2">
            {translation.title}
          </h4>
          <button
            onClick={onClose}
            className="flex-shrink-0 text-gray-400 hover:text-gray-600"
            title="关闭">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-3 space-y-3 text-sm">
          {translation.error ? (
            <div className="rounded border border-red-100 bg-red-50 px-3 py-2 text-red-700">
              {translation.error}
            </div>
          ) : (
            <>
              <div>
                <p className="mb-1 text-xs font-medium text-gray-500">原文</p>
                <pre className="max-h-28 overflow-y-auto whitespace-pre-wrap rounded border bg-gray-50 p-2 font-sans text-xs text-gray-700">
                  {translation.source}
                </pre>
              </div>
              <div>
                <p className="mb-1 text-xs font-medium text-gray-500">
                  译文{translation.model ? ` · ${translation.model}` : ""}
                </p>
                <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded border bg-blue-50/50 p-2 font-sans text-xs text-gray-800">
                  {translation.translated}
                </pre>
              </div>
            </>
          )}
        </div>

        <div className="p-2 border-t flex justify-end gap-2">
          <Button size="sm" variant="outline" onClick={onClose}>
            关闭
          </Button>
          <Button
            size="sm"
            onClick={copyText}
            disabled={!translation.translated}>
            <Copy className="h-3 w-3 mr-1" />
            复制译文
          </Button>
        </div>
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────
// 3. 笔记本选择弹窗
// ─────────────────────────────────────────────────────────────
type Selected = { notebookId: string; docId?: string } | null

function NotebookPickerModal({
  tab,
  content,
  summary,
  extractError,
  summarizeError,
  onClose,
  onSaved,
  onContentUpdate,
  onSummaryUpdate,
  onSummarizeErrorUpdate
}: {
  tab: TabData
  content: string | undefined
  summary: boolean
  extractError?: string
  summarizeError?: string
  onClose: () => void
  onSaved: (ok: boolean, error?: string) => void
  onContentUpdate: (content: string) => void
  onSummaryUpdate: (summary: boolean) => void
  onSummarizeErrorUpdate: (err: string | undefined) => void
}) {
  // 状态
  const [notebooks, setNotebooks] = useState<NotebookInfo[]>([])
  const [expanded, setExpanded] = useState<Set<string>>(new Set()) // 哪些笔记本已展开
  const [docsByNotebook, setDocsByNotebook] = useState<
    Record<string, DocNode[]>
  >({}) // 缓存:nbId → 子文档树
  const [docsLoading, setDocsLoading] = useState<Set<string>>(new Set())
  const [selected, setSelected] = useState<Selected>(null)
  const [loadingNotebooks, setLoadingNotebooks] = useState(true)
  const [saving, setSaving] = useState(false)
  const [summarizing, setSummarizing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [summaryDraft, setSummaryDraft] = useState("")

  // 拉笔记本列表(挂载时一次)
  useEffect(() => {
    let cancelled = false
    apiFetch("/notes/notebooks")
      .then((r) => r.json())
      .then((data) => {
        if (cancelled) return
        setNotebooks(Array.isArray(data) ? data : [])
        setLoadingNotebooks(false)
      })
      .catch((e) => {
        if (cancelled) return
        setError(String(e))
        setLoadingNotebooks(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  // 展开 / 收起笔记本:第一次展开时拉子文档树(惰性加载)
  const toggleExpand = async (notebookId: string) => {
    if (expanded.has(notebookId)) {
      setExpanded((s) => {
        const n = new Set(s)
        n.delete(notebookId)
        return n
      })
      return
    }
    if (!docsByNotebook[notebookId]) {
      setDocsLoading((s) => new Set(s).add(notebookId))
      try {
        const res = await apiFetch(`/notes/notebooks/${notebookId}/docs`)
        const data = await res.json()
        setDocsByNotebook((m) => ({
          ...m,
          [notebookId]: Array.isArray(data) ? data : []
        }))
      } catch (e) {
        setDocsByNotebook((m) => ({ ...m, [notebookId]: [] }))
        setError(`加载文档树失败: ${String(e)}`)
      } finally {
        setDocsLoading((s) => {
          const n = new Set(s)
          n.delete(notebookId)
          return n
        })
      }
    }
    setExpanded((s) => new Set(s).add(notebookId))
  }

  // 共享保存入口:桌面端优先,失败后回退 FastAPI /notes/save。
  const postSave = async (
    bodyContent: string | undefined,
    saveMode?: SaveMode
  ) => {
    setError(null)
    const mode =
      saveMode ?? (summary ? "summary" : bodyContent ? "full" : "link")
    const desktopSaved = await captureWithDesktop({
      source: "tabkeep",
      mode,
      title: tab.title ?? "",
      url: tab.url ?? "",
      contentMarkdown: bodyContent || undefined,
      favIconUrl: tab.favIconUrl,
      capturedAt: new Date().toISOString(),
      notebookId: selected!.notebookId,
      targetDoc: selected!.docId ?? null
    })
    if (desktopSaved) return true

    const res = await apiFetch("/notes/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: tab.title ?? "",
        url: tab.url ?? "",
        content: bodyContent || undefined,
        notebook_id: selected!.notebookId,
        target_doc: selected!.docId ?? null,
        mode
      })
    })
    const data = await res.json()
    if (!res.ok || !data.ok) {
      setError(data.detail || data.error || "保存失败")
      return false
    }
    return true
  }
  // 保存当前全文或已生成的摘要。
  const handleConfirm = async () => {
    if (!selected) return
    const contentToSave = summary ? summaryDraft : content
    if (summary && !contentToSave) {
      setError("摘要内容为空，请重新生成或直接保存全文")
      return
    }
    setSaving(true)
    try {
      const ok = await postSave(contentToSave)
      if (ok) {
        onSaved(true)
      } else {
        setSaving(false)
      }
    } catch (e) {
      setError(String(e))
      setSaving(false)
    }
  }

  // 生成摘要后直接保存；保存失败时保留摘要，允许用户重试。
  const handleSummarize = async () => {
    if (!selected) {
      setError("请先选择目标")
      return
    }
    if (!content) {
      setError("没有正文可摘录")
      return
    }
    setSummarizing(true)
    setError(null)
    onSummarizeErrorUpdate(undefined)
    try {
      const result = (await chrome.runtime.sendMessage({
        type: "SUMMARIZE_CONTENT",
        tab,
        content
      })) as { ok?: boolean; summary_markdown?: string; error?: string }
      if (!result?.ok || !result.summary_markdown) {
        onSummarizeErrorUpdate(result?.error ?? "摘要生成失败，请重试")
        setSummarizing(false)
        return
      }
      setSummaryDraft(result.summary_markdown)
      onSummaryUpdate(true)
      setSummarizing(false)
      setSaving(true)
      try {
        const saved = await postSave(result.summary_markdown, "summary")
        if (saved) {
          onSaved(true)
        } else {
          setSaving(false)
        }
      } catch (e) {
        setError(String(e))
        setSaving(false)
      }
    } catch (e) {
      onSummarizeErrorUpdate(e instanceof Error ? e.message : String(e))
      setSummarizing(false)
    }
  }

  const handleSelectDoc = (notebookId: string, docId: string) => {
    setSelected({ notebookId, docId })
  }

  const handleSelectNotebook = (notebookId: string) => {
    setSelected({ notebookId })
  }

  const isLinkMode = !content && !summary

  // 底部状态文字
  const statusText = !selected
    ? "请选择目标"
    : selected.docId
      ? "→ 追加到选中文档"
      : "→ 在笔记本根新建 doc"

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-2">
      <div className="bg-white rounded-lg shadow-lg w-full max-w-md max-h-[80vh] flex flex-col">
        {/* ── 标题栏 + 关闭 ── */}
        <div className="p-3 border-b flex items-center justify-between">
          <h4 className="text-sm font-semibold truncate pr-2">
            收藏「{tab.title || "无标题"}」
          </h4>
          <button
            onClick={onClose}
            disabled={saving || summarizing}
            className="flex-shrink-0 text-gray-400 hover:text-gray-600 disabled:cursor-not-allowed disabled:opacity-40"
            title="关闭">
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* ── 模式 badge + URL ── */}
        <div className="px-3 py-2 border-b text-xs text-gray-600 flex items-center gap-2 flex-wrap">
          <span
            className={`px-1.5 py-0.5 rounded ${
              summary
                ? "bg-purple-100 text-purple-800"
                : content
                  ? "bg-amber-100 text-amber-800"
                  : "bg-gray-100"
            }`}>
            {summary
              ? "摘要已生成"
              : content
                ? `全文 (${content.length} 字)`
                : "仅链接"}
          </span>
          <span className="truncate text-gray-500 flex-1" title={tab.url}>
            {tab.url}
          </span>
        </div>

        {/* ── 错误提示(正文提取 / 摘要生成失败)── */}
        {extractError && !content && (
          <div className="px-3 py-1.5 text-xs text-red-700 bg-red-50 border-b border-red-100">
            提取失败: {extractError}
          </div>
        )}
        {summarizeError && (
          <div className="px-3 py-1.5 text-xs text-orange-700 bg-orange-50 border-b border-orange-100">
            摘要失败,请改用「全文保存」或重试: {summarizeError}
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto">
          {/* ── 全文预览(生成摘要前用户能扫一眼)── */}
          {content && !summary && !summarizing && (
            <details className="border-b bg-amber-50/50">
              <summary className="px-3 py-1 text-xs font-medium cursor-pointer text-amber-800 select-none">
                全文已就绪 ({content.length} 字) — 可生成摘要或直接保存全文
              </summary>
              <pre className="px-3 py-2 text-xs whitespace-pre-wrap font-sans text-gray-700 max-h-24 overflow-y-auto">
                {content.slice(0, 500)}
                {content.length > 500
                  ? `\n… (已截断预览, 全文 ${content.length} 字)`
                  : ""}
              </pre>
            </details>
          )}

          {/* ── 摘要生成状态 ── */}
          {summarizing && (
            <div className="px-3 py-3 text-xs text-purple-700 bg-purple-50 border-b border-purple-100 flex items-center gap-2">
              <Sparkles className="h-3 w-3 animate-pulse" />
              正在根据模板生成摘要…
            </div>
          )}

          {/* ── 笔记本树 ── */}
          <fieldset
            disabled={saving || summarizing}
            className="min-w-0 border-0 p-2 text-sm">
            {loadingNotebooks ? (
              <p className="text-gray-500 text-center py-4">加载笔记本...</p>
            ) : error && notebooks.length === 0 ? (
              <p className="text-red-600 py-2 text-center">{error}</p>
            ) : notebooks.length === 0 ? (
              <p className="text-gray-500 text-center py-4">
                没有笔记本
                <br />
                <span className="text-xs text-gray-400">
                  请在桌面端配置笔记集成(当前可能不是 SiYuan)
                </span>
              </p>
            ) : (
              notebooks.map((nb) => (
                <div key={nb.id}>
                  <div className="flex items-center gap-1 py-0.5 hover:bg-gray-50">
                    <button
                      className="w-5 h-5 flex items-center justify-center text-gray-400 hover:text-gray-700"
                      onClick={() => toggleExpand(nb.id)}
                      title="展开文档">
                      {docsLoading.has(nb.id) ? (
                        <span className="text-xs">...</span>
                      ) : expanded.has(nb.id) ? (
                        <ChevronDown className="h-3 w-3" />
                      ) : (
                        <ChevronRight className="h-3 w-3" />
                      )}
                    </button>
                    <button
                      className={`flex-1 text-left px-1 py-1 rounded truncate ${
                        selected?.notebookId === nb.id && !selected?.docId
                          ? "bg-blue-100 text-blue-800"
                          : "hover:bg-gray-100"
                      }`}
                      onClick={() => handleSelectNotebook(nb.id)}
                      title={`在 ${nb.name} 下新建 doc`}>
                      {nb.name}
                    </button>
                  </div>
                  {expanded.has(nb.id) && (
                    <div className="ml-5 border-l border-gray-200">
                      {docsByNotebook[nb.id] ===
                      undefined ? null : docsByNotebook[nb.id].length === 0 ? (
                        <p className="text-xs text-gray-400 py-1 pl-2">
                          (空,没有子文档)
                        </p>
                      ) : (
                        <DocTree
                          nodes={docsByNotebook[nb.id]}
                          depth={1}
                          selected={
                            selected?.notebookId === nb.id ? selected : null
                          }
                          onSelect={(docId) => handleSelectDoc(nb.id, docId)}
                        />
                      )}
                    </div>
                  )}
                </div>
              ))
            )}
          </fieldset>

          {/* ── 中部错误(有 notebooks 但单条加载失败)── */}
          {error && notebooks.length > 0 && (
            <div className="px-3 py-1 text-xs text-red-600 border-t">
              {error}
            </div>
          )}
        </div>

        {/* ── 底部按钮 ── */}
        <div className="p-2 border-t flex items-center justify-between">
          <p className="text-xs text-gray-500 truncate pr-2">{statusText}</p>
          <div className="flex gap-2 flex-shrink-0">
            <Button
              size="sm"
              variant="outline"
              onClick={onClose}
              disabled={saving || summarizing}>
              取消
            </Button>
            {/* 全文模式提供直接保存入口 */}
            {content && !summary && (
              <Button
                size="sm"
                variant="outline"
                onClick={handleConfirm}
                disabled={!selected || saving || summarizing}
                title="直接把全文保存到目标">
                全文保存
              </Button>
            )}
            {/* 主按钮按当前保存模式执行操作 */}
            <Button
              size="sm"
              onClick={isLinkMode || summary ? handleConfirm : handleSummarize}
              disabled={
                !selected ||
                saving ||
                summarizing ||
                (!isLinkMode && !summary && !content)
              }
              className={!summary ? "bg-purple-600 hover:bg-purple-700" : ""}>
              {summarizing
                ? "摘要生成中..."
                : saving
                  ? "保存中..."
                  : isLinkMode
                    ? "保存链接"
                    : summary
                      ? "重试保存摘要"
                      : "生成并保存摘要"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ─────────────────────────────────────────────────────────────
// 4. DocTree 递归子组件
// ─────────────────────────────────────────────────────────────
function DocTree({
  nodes,
  depth,
  selected,
  onSelect
}: {
  nodes: DocNode[]
  depth: number
  selected: Selected
  onSelect: (docId: string) => void
}) {
  return (
    <>
      {nodes.map((node) => (
        <div key={node.id}>
          <button
            className={`w-full text-left px-1 py-1 rounded truncate ${
              selected?.docId === node.id
                ? "bg-blue-100 text-blue-800"
                : "hover:bg-gray-100"
            }`}
            style={{ paddingLeft: depth * 8 }}
            onClick={() => onSelect(node.id)}
            title={node.path}>
            {node.name}
          </button>
          {node.children.length > 0 && (
            <DocTree
              nodes={node.children}
              depth={depth + 1}
              selected={selected}
              onSelect={onSelect}
            />
          )}
        </div>
      ))}
    </>
  )
}

export default IndexPopup
