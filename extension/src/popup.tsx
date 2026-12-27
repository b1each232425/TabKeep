import { originalTab } from "./services/restore"
// Popup UI —— 标签列表和备用工具。
//
// 按职能分 4 段:
//   1. imports + 常量 + 类型
//   2. IndexPopup 主组件:tab 列表 / 按钮 / 弹窗触发
//   3. NotebookPickerModal:选笔记本 + 文档树 + 保存按钮
//   4. DocTree 递归子组件

import {
  FolderTree,
  Search,
  ChevronDown,
  ChevronRight,
  Sparkles,
  Star,
  StarOff,
  X
} from "lucide-react"
import { useEffect, useRef, useState } from "react"

import { Button } from "./components/ui/button"
import { WorkspaceMenu } from "./components/WorkspaceMenu"
import {
  apiFetch,
  saveNote,
  saveMessage,
} from "./config/api"
import {
  dismissDouyinAccessPrompt,
  needsDouyinAccessPrompt,
  requestDouyinAccess
} from "./services/douyinPermission"
import {
  FLOATING_SAVE_REQUEST_KEY,
  type FloatingSaveRequest
} from "./services/floatingActions"
import type { DocNode, NotebookInfo, TabData } from "./types"

import "./style.css"

// ─────────────────────────────────────────────────────────────
// 1. 常量 + 类型
// ─────────────────────────────────────────────────────────────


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

// ─────────────────────────────────────────────────────────────
// 2. IndexPopup 主组件
// ─────────────────────────────────────────────────────────────
function DouyinAccessPrompt() {
  const [status, setStatus] = useState<"hidden" | "ready" | "requesting" | "denied">("hidden")

  useEffect(() => {
    let cancelled = false
    void needsDouyinAccessPrompt().then(needed => {
      if (!cancelled && needed) setStatus("ready")
    }).catch(() => {
      // 无法确认是否缺少权限时，不主动显示授权入口。
    })
    return () => { cancelled = true }
  }, [])

  if (status === "hidden") return null
  const busy = status === "requesting"
  const allow = async () => {
    setStatus("requesting")
    try {
      setStatus(await requestDouyinAccess() ? "hidden" : "denied")
    } catch {
      setStatus("denied")
    }
  }

  return (
    <div className="mx-4 mb-3 rounded-md bg-blue-50 p-3 text-xs leading-5">
      <p role="status">{status === "denied"
        ? "尚未授权。请在浏览器的「管理扩展」中打开 TabKeep 详情，在「站点访问权限」中允许访问 www.douyin.com。"
        : "搜索抖音和读取评论需要访问 www.douyin.com。允许后请返回话题搜索重试。"}
      </p>
      <div className="mt-2 flex items-center gap-2">
        <Button size="sm" disabled={busy} onClick={allow}>
          {busy ? "等待授权…" : "允许访问抖音"}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => {
          setStatus("hidden")
          void dismissDouyinAccessPrompt()
        }}>关闭提示</Button>
      </div>
    </div>
  )
}

function IndexPopup() {
  // 状态
  const [tabs, setTabs] = useState<TabData[]>([])
  const [laterIds, setLaterIds] = useState<number[]>([])
  const [laterMessage, setLaterMessage] = useState("")
  const [laterBusy, setLaterBusy] = useState(false)
  const saveLater = async () => {
    setLaterBusy(true)
    try {
      const result = await chrome.runtime.sendMessage({type:"TAB_TOOL", action:"later", ids:laterIds,
        pages:tabs.filter(t=>laterIds.includes(t.id)).map(({id,url})=>({id,url}))})
      setLaterMessage(result.error || result.message)
      if (!result.error) {
        setLaterIds([])
        setTabs(await readOpenTabs())
      }
    } catch { setLaterMessage("无法连接扩展，请重新加载") }
    finally { setLaterBusy(false) }
  }
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState("")
  const [saveStatus, setSaveStatus] = useState<Record<number, SaveStatus>>({}) // 每个 tab id 一份状态
  const [notices, setNotices] = useState<Record<number, string>>({})
  const [pending, setPending] = useState<Pending>(null) // 弹窗状态
  const [backendReady, setBackendReady] = useState<boolean | null>(null)
  const handleSaveRef = useRef<(tab: TabData, mode: SaveMode, manual?: boolean) => Promise<void>>(
    async () => undefined
  )

  async function readOpenTabs(): Promise<TabData[]> {
    return (await chrome.tabs.query({windowType:"normal"})).map(originalTab)
      .filter(tab => !tab.incognito && tab.id !== undefined)
      .map(tab => ({id:tab.id!, title:tab.title || "", url:tab.url || "", active:tab.active, pinned:tab.pinned, favIconUrl:tab.favIconUrl}))
  }

  useEffect(() => {
    void readOpenTabs().then(setTabs).finally(()=>setLoading(false))
  }, [])

  useEffect(() => {
    void chrome.runtime
      .sendMessage({ type: "INITIALIZE_SUMMARY_TEMPLATE" })
      .catch(() => undefined)
  }, [])

  const [needHistory, setNeedHistory] = useState(false)
  const [pairMessage, setPairMessage] = useState("")
  const [pairing, setPairing] = useState(false)
  useEffect(() => {
    let cancelled = false
    let authorized = false
    const probe = async () => {
      try {
        const res = await apiFetch("/history/collection", { signal: AbortSignal.timeout(2500) })
        const needsPermission = res.ok && (await res.json()).history !== "off" &&
          !await chrome.permissions.contains({ permissions: ["history"] })
        if (!cancelled) setNeedHistory(needsPermission)
        if (cancelled) return
        if (res.ok && !authorized) void chrome.runtime.sendMessage({ type: "RECONNECT_BRIDGE" }).catch(() => {})
        authorized = res.ok
        setBackendReady(res.ok)
        if (res.ok) setPairMessage("")
        else if (res.status === 404) setPairMessage("请更新并重启桌面端")
      } catch {
        authorized = false
        if (!cancelled) setBackendReady(false)
      }
    }
    void probe()
    const timer = setInterval(probe, 3000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [])

  const pair = async () => {
    if (pairing) return
    setPairing(true)
    setPairMessage("")
    try {
      const data = await chrome.runtime.sendMessage({ type: "CONNECT_DESKTOP" })
      if (data?.connected) setBackendReady(true)
      else if (data?.code) setPairMessage("请在桌面端概览确认备用配对码 " + data.code + "，两分钟内有效")
      else setPairMessage("连接失败，请启动桌面端后重试")
    } catch {
      setPairMessage("请重新打开扩展后重试")
    } finally {
      setPairing(false)
    }
  }

  const keyword = query.trim().toLowerCase()
  const visibleTabs = keyword ? tabs.filter(tab =>
    tab.title.toLowerCase().includes(keyword) || tab.url.toLowerCase().includes(keyword)
  ) : tabs
  const handleSave = async (tab: TabData, mode: SaveMode, manual = false) => {
    if (tab.id === undefined) return
    const tabId = tab.id
    const setSaveNotice = (text: string) => setNotices(s => ({ ...s, [tabId]: text }))
    setSaveNotice("")
    if (!manual && mode !== "link") {
      setSaveStatus(s => ({ ...s, [tabId]: mode === "summary" ? "summarizing" : "saving" }))
      try {
        const result = await chrome.runtime.sendMessage({ type: "QUICK_SAVE", tab, mode })
        if (!result?.ok) throw new Error(result?.error || "收藏失败，请重试")
        if (!result.picker) {
          setSaveStatus(s => ({ ...s, [tabId]: "ok" }))
          setSaveNotice(result.message)
          return
        }
      } catch (error) {
        setSaveStatus(s => ({ ...s, [tabId]: "error" }))
        setSaveNotice(error instanceof Error ? error.message : String(error))
        return
      }
    }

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
          console.warn("[TabKeep] 提取失败")
        }
      } catch (e) {
        extractError = `消息到 background 失败: ${String(e)}(可能扩展需要重新加载)`
        console.warn("[TabKeep] 无法发送提取请求")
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
        void handleSaveRef.current(request.tab, request.mode, true)
      } catch {
        console.warn("[TabKeep] 读取页面收藏请求失败")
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
      setSaveStatus(s => {
        const next = { ...s }
        delete next[pending.tab.id!]
        return next
      })
    }
    setPending(null)
  }

  // 弹窗保存回调
  const handleModalSaved = (ok: boolean, message?: string) => {
    if (!pending) return
    setNotices(s => ({ ...s, [pending.tab.id!]: message || "" }))
    setSaveStatus((s) => ({ ...s, [pending.tab.id!]: ok ? "ok" : "error" }))
    setPending(null)
  }

  return (
    <div
      className="relative flex flex-col bg-white text-slate-800"
      style={{ width: 420, maxHeight: 510, minHeight: pending ? 480 : undefined }}>
      <header className="flex items-center gap-2 px-4 py-3">
        <h3 className="text-base font-semibold">TabKeep</h3>
        {!loading && <span className="text-xs text-slate-500">{tabs.length} 个标签页</span>}
        <Button asChild variant="outline" size="sm" className="ml-auto gap-1.5">
          <a href={chrome.runtime.getURL("tabs/bookmarks.html")} target="_blank" rel="noreferrer">
            <FolderTree size={15} aria-hidden="true" />整理收藏夹
          </a>
        </Button>
      </header>
      <DouyinAccessPrompt />
      {backendReady && <WorkspaceMenu onSwitched={async () => {
        const open = await readOpenTabs()
        setTabs(open)
        const ids = new Set(open.map(tab => tab.id))
        setLaterIds(selected => selected.filter(id => ids.has(id)))
      }} />}
      {backendReady && needHistory && <div className="mb-2 flex items-center gap-2 rounded-md bg-blue-50 p-2 text-xs">
        <Button size="sm" onClick={async () => {
          if (await chrome.permissions.request({ permissions: ["history"] })) {
            setNeedHistory(false)
            void chrome.runtime.sendMessage({ type: "REFRESH_HISTORY_SYNC" })
          }
        }}>允许读取历史</Button>
        <span>桌面端已开启同步，授权后才会读取此浏览器的历史记录。</span>
      </div>}
      {backendReady === false && <div className="mb-2 flex items-center gap-2 rounded-md bg-blue-50 p-2 text-xs">
        <Button size="sm" disabled={pairing} onClick={pair}>{pairing ? "连接中…" : "连接桌面端"}</Button>
        <span role="status">{pairing ? "正在连接 TabKeep 桌面端…" : pairMessage || "连接后可同步普通窗口的标签页和分组"}</span>
      </div>}
        <div className="flex items-center gap-2 border-b border-slate-100 px-4 pb-3">
          <label className="flex min-w-0 flex-1 items-center gap-2 rounded-md bg-slate-100 px-2.5 py-2 focus-within:ring-1 focus-within:ring-blue-500">
            <Search size={15} className="text-slate-500" />
            <input autoFocus type="search" aria-label="搜索标签页" placeholder="搜索标题或网址"
              className="min-w-0 flex-1 bg-transparent text-sm outline-none"
              value={query} onChange={event => setQuery(event.target.value)} />
          </label>
        </div>
        {laterIds.length > 0 && <div className="flex items-center justify-between bg-blue-50 px-4 py-2 text-xs">
          <button disabled={laterBusy} onClick={() => setLaterIds([])}>取消选择</button>
          <button className="font-medium text-blue-700" disabled={laterBusy} onClick={saveLater}>
            {laterBusy ? "正在保存…" : `稍后再看（${laterIds.length}）`}
          </button>
        </div>}
        {laterMessage && <p className="px-4 py-2 text-xs" role="status">{laterMessage}</p>}
        <div key={query} className="min-h-0 overflow-y-auto px-3 py-2">
      {loading ? (
        <p className="p-4 text-center text-sm text-slate-500">加载中…</p>
      ) : !visibleTabs.length ? (
        <p className="p-4 text-center text-sm text-slate-500">{keyword ? "没有匹配的标签页" : "暂无标签页"}</p>
      ) : (
          <div>
            {visibleTabs.map((tab) => {
              const status =
                tab.id !== undefined ? saveStatus[tab.id] : undefined
              const busy = status === "saving" || status === "extracting" || status === "summarizing"
              const notice = tab.id === undefined ? "" : notices[tab.id]
              const FullIcon = status === "ok" ? StarOff : Star
              return (
                <div
                  key={tab.id}
                  className="group flex flex-wrap items-center gap-2 rounded-md px-2 py-1.5 hover:bg-slate-50 focus-within:bg-slate-50">
                  <input type="checkbox" aria-label={"选择 " + tab.title} disabled={laterBusy || !tab.id || !/^https?:\/\//i.test(tab.url || "")}
                    checked={laterIds.includes(tab.id!)} onChange={e => setLaterIds(e.target.checked ? [...laterIds,tab.id!] : laterIds.filter(id => id !== tab.id))}/>
                  {tab.favIconUrl && (
                    <img
                      src={tab.favIconUrl}
                      className="w-3 h-3 flex-shrink-0"
                      style={{ width: 12, height: 12 }}
                      alt=""
                      onError={(e) => e.currentTarget.classList.add("hidden")}
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate text-sm" title={tab.title + "\n" + tab.url}>
                    {tab.title || "无标题"}
                  </span>
                  {/* ★ 全文 */}
                  <div className={status ? "flex" : "flex opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"}>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-6 w-6"
                    disabled={busy}
                    onClick={event => handleSave(tab, "full", event.shiftKey)}
                    title={
                      status === "extracting" ? "提取中..." : "收藏全文 · Shift 点击选择笔记"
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
                    onClick={event => handleSave(tab, "summary", event.shiftKey)}
                    title={
                      status === "summarizing"
                        ? "摘要生成中..."
                        : status === "extracting"
                          ? "提取中..."
                          : "收藏摘要 · Shift 点击选择笔记"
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
                  {(notice || busy) && (
                    <p role="status" className={"w-full text-xs break-all " + (status === "error" ? "text-red-700" : "text-gray-600")}>
                      {notice || (status === "summarizing" ? "正在生成并保存摘要…" : status === "extracting" ? "正在提取正文…" : "正在保存…")}
                    </p>
                  )}
                </div>
              )
            })}
          </div>
      )}

        </div>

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
  const [proposal, setProposal] = useState<{
    roots?: Record<string, string>; folders: string[]; folder: string; reason: string; links: string[]; tags: string[]; create?: boolean
  }>()
  const [folder, setFolder] = useState("")
  const [autoOrganizing, setAutoOrganizing] = useState(false)
  const [loadingNotebooks, setLoadingNotebooks] = useState(true)
  const [saving, setSaving] = useState(false)
  const [summarizing, setSummarizing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [summaryDraft, setSummaryDraft] = useState("")
  // 拉笔记本列表(挂载时一次)
  useEffect(() => {
    let cancelled = false
    apiFetch("/notes/notebooks")
      .then((r) => {
        if (!r.ok) throw new Error("无法加载笔记本，请检查笔记设置")
        return r.json()
      })
      .then(async (data) => {
        if (cancelled) return
        const books: NotebookInfo[] = Array.isArray(data) ? data : []
        setNotebooks(books)
        if (books.length === 1 || books[0]?.auto_organize) {
          if (books.length === 1) setSelected({ notebookId: books[0].id })
          setAutoOrganizing(!!books[0].auto_organize)
          if (books[0].auto_organize) {
            const response = await apiFetch("/notes/collection/preview", {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ url: tab.url, title: tab.title?.slice(0, 1024), content: content?.slice(0, 12000) })
            })
            const info = await response.json()
            if (cancelled) return
            if (!response.ok || !info.folders) throw new Error(typeof info.detail === "string" ? info.detail : "无法推荐目录，请检查智能归档设置")
            setProposal(info)
            setFolder(info.folder)
            if (info.roots && info.folder) setSelected({ notebookId: info.roots[info.folder.split("/")[0]] })
          }
        }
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

  // 手动选择和快速收藏共用同一写入入口。
  const postSave = async (
    bodyContent: string | undefined,
    saveMode?: SaveMode
  ) => {
    setError(null)
    const mode =
      saveMode ?? (summary ? "summary" : bodyContent ? "full" : "link")
    const saved = await saveNote({
      source: "tabkeep", mode, title: tab.title ?? "", url: tab.url ?? "",
      contentMarkdown: bodyContent || undefined, favIconUrl: tab.favIconUrl,
      capturedAt: new Date().toISOString(), notebookId: selected!.notebookId,
      manualFolder: !!proposal && folder !== proposal.folder,
      collectionFolder: proposal && !selected!.docId ? folder : undefined,
      targetDoc: selected!.docId ?? null
    })
    onSaved(true, saveMessage(saved, mode))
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
      await postSave(contentToSave)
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
        await postSave(result.summary_markdown, "summary")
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
    if (proposal?.roots) {
      const root = Object.keys(proposal.roots).find(name => proposal.roots![name] === notebookId)
      if (!root) return
      setFolder(root)
    }
    setSelected({ notebookId })
  }

  const isLinkMode = !content && !summary
  const pendingFolder = autoOrganizing && !selected?.docId && !proposal

  // 底部状态文字
  const statusText = loadingNotebooks ? "读取笔记本…" : !selected
    ? "请选择目标"
    : selected.docId
      ? "追加到所选笔记"
      : autoOrganizing
        ? "新建笔记"
        : "使用所选笔记本"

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

        {proposal && !selected?.docId && (
          <div className="space-y-1.5 border-b bg-slate-50 px-3 py-2 text-xs">
            <label className="flex items-center gap-2">保存至
              <select className="min-w-0 flex-1 rounded border bg-white p-1.5"
                value={folder} disabled={saving || summarizing} onChange={e => {
                  const path = e.target.value
                  setFolder(path)
                  if (proposal.roots) setSelected({ notebookId: proposal.roots[path.split("/")[0]] })
                }}>
                <option value="" disabled={!!proposal.roots}>{proposal.roots ? "选择笔记本或父文档" : "默认日期目录"}</option>
                {proposal.create && <option value={proposal.folder}>{proposal.folder}（新建）</option>}
                {proposal.folders.map(path => <option key={path} value={path}>{path}</option>)}
              </select>
            </label>
            <p className="text-gray-600">{folder === proposal.folder ? proposal.reason : "已手动选择目录"}</p>
            {!!proposal.tags.length && <p className="truncate">{proposal.tags.map(tag => "#" + tag).join(" ")}</p>}
            {!!proposal.links.length && <p className="truncate" title={proposal.links.join("、")}>关联笔记　{proposal.links.join("、")}</p>}
          </div>
        )}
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
            {proposal?.roots && <p className="px-1 pb-1 text-xs text-gray-500">点击笔记本在根目录新建，展开并选择文档可追加内容。</p>}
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
                      title="选择此笔记本">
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
                disabled={!selected || pendingFolder || saving || summarizing}
                title="直接把全文保存到目标">
                全文保存
              </Button>
            )}
            {/* 主按钮按当前保存模式执行操作 */}
            <Button
              size="sm"
              onClick={isLinkMode || summary ? handleConfirm : handleSummarize}
              disabled={
                !selected || pendingFolder ||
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
            disabled={node.type === "Container"}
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
