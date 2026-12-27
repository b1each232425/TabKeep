import { siteTarget } from "./services/siteTarget"
import { bindWaiting, originalTab, pendingPage } from "./services/restore"
import "./services/devReload"
import { connectDesktop } from "./services/desktopPair"
import "./services/watchWorker"
import "./services/priceAlerts"
import { checking } from "./services/watchTabs"
/// <reference types="chrome" />
import "./services/activity"
import "./services/relatedBadge"
import { pageKnowledge } from "./services/pageKnowledge"
import { lookupPageTranslations, translatePageBatch } from "./services/pageTranslationCache"
//
// background service worker —— 整个扩展的"中枢"。
//
// 按职能分 11 段:
//   1. imports + 常量
//   2. 标签数据:fetchAllTabs / syncToBackend / IDB 持久化
//   3. 标签分组见 services/tabGrouping
//   4. 消息监听 dispatch table
//   5. 全文提取:extractContentForPicker / trySendMessage
//   6. 摘录与自动保存:summarizeContent / summarizeAndSave
//   7. 通知:notifyUser
//   8. 收藏:saveTabToNote(仅链接)/ saveTabToNoteFull(全文旧版,已不再被 popup 触发)
//   9. 主题分类见 services/tabGrouping
//  10. 浏览器事件监听 + 定时任务
//  11. Token 初始化 + 初始保存

import { organizeTabs } from "./services/tabGrouping"
import { affectsSnapshot, createTabSync } from "./services/tabSync"
import { saveToIDB } from "./utils/indexedDB"
import type { TabData } from "./types"
import {
  apiFetch,
  saveNote,
  saveMessage,
  ensureApiToken,
  ocrWithDesktop,
  translateBatchWithDesktop,
} from "./config/api"
import {
  archiveGroupsForBrowserClose,
  activateTabGroupArchiveBridge,
  bridgeConnected,
  getBrowserIdentity,
  registerTabGroupArchiveBridge,
} from "./services/tabGroupArchive"
import { registerTabTools } from "./services/tabTools"
import {
  getBrowserHistorySyncStatus,
  restoreBrowserHistorySyncAlarm,
  runBrowserHistorySync,
} from "./services/browserHistorySync"
import {
  getTKtranslatorStatusInTab,
  getTKtranslatorVideoStatusInTab,
  selectTKtranslatorVideoTrackInTab,
  startTKtranslatorInTab,
  startTKtranslatorVideoInTab,
  stopTKtranslatorInTab,
  stopTKtranslatorVideoInTab,
} from "./services/tktranslator"
import type { SummaryTemplateOptions } from "./services/clipSummaryTemplate"
import {
  loadClipSummaryTemplate,
  toSummaryTemplateOptions,
} from "./services/clipSummaryTemplate"
import {
  FLOATING_SAVE_REQUEST_KEY,
  type FloatingSaveRequest,
} from "./services/floatingActions"


// ─────────────────────────────────────────────────────────────
// 1. 常量
// ─────────────────────────────────────────────────────────────
const SYNC_INTERVAL_MINUTES = 1
const videoTranslationRequests = new Map<
  string,
  {
    tabId: number
    sessionId: string
    requestId: string
    controller: AbortController
  }
>()

function cancelVideoTranslationRequests(
  tabId: number,
  sessionId?: string,
  requestId?: string
): void {
  for (const [key, request] of videoTranslationRequests) {
    if (
      request.tabId === tabId &&
      (!sessionId || request.sessionId === sessionId) &&
      (!requestId || request.requestId === requestId)
    ) {
      request.controller.abort()
      videoTranslationRequests.delete(key)
    }
  }
}

// 全文 / 摘录时前端能接受的最大字符数(超长截断)
const MAX_CONTENT_CHARS = 200_000


// ─────────────────────────────────────────────────────────────
// 2. 标签数据:拉 / 存 / 同步
// ─────────────────────────────────────────────────────────────
//
// 拉所有 tab,转成 TabData 形状(只保留需要的字段,避免把 chrome.tabs 整个塞进 IDB)
const fetchAllTabs = async (): Promise<TabData[]> => {
  const rows: TabData[] = []
  for (const tab of await chrome.tabs.query({})) {
    const { id } = tab
    if (tab.incognito || id === undefined || id < 0 || checking.has(id)) continue
    // 标题和已提交地址可能暂缺，不能让单个标签导致整批校验失败。
    const { title = "", url = "", favIconUrl, active, pinned } = originalTab(tab)
    rows.push({ id, title, url, favIconUrl, active, pinned })
  }
  return rows
}

const syncToBackend = createTabSync(fetchAllTabs, saveToIDB, bridgeConnected, async body => {
  const { instanceId, sessionId } = await getBrowserIdentity()
  const query = new URLSearchParams({ instance: instanceId, session: sessionId })
  const res = await apiFetch("/tabs/?" + query, {
    signal: AbortSignal.timeout(15000),
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body
  })
  if (!res.ok) throw new Error("标签同步失败 " + res.status)
})

// ─────────────────────────────────────────────────────────────
// 4. 消息 dispatch table
//    - sync handler → 直接 sendResponse({success})
//    - async handler → return true + .then(sendResponse)(保持通道)
// ─────────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (_sender.tab?.incognito) {
    sendResponse({ ok: false, error: "无痕页面不参与 TabKeep 处理" })
    return false
  }
  if (msg.type === "SUBSCRIBE_RSS" || msg.type === "SUBSCRIBE_SITE") {
    if (!_sender.tab || _sender.frameId !== 0 || _sender.id !== chrome.runtime.id) return false
    void (async () => {
      const page = new URL(_sender.url || "")
      const target = siteTarget(page)
      const url = new URL(msg.url)
      if ((msg.type === "SUBSCRIBE_SITE" && (!target || target.url !== msg.url)) ||
          (msg.type === "SUBSCRIBE_RSS" && target !== undefined)) {
        return { ok: false, message: "页面已变化，请重新选择来源。" }
      }
      if (!/^https?:$/.test(url.protocol) || url.username || url.password ||
          (!target && url.origin !== page.origin) || url.href.length > 2048) {
        return { ok: false, message: "只能订阅本站的公开链接。" }
      }
      const response = await apiFetch(target?.endpoint ?? "/news/sources", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(target?.body ?? { url: url.href }),
      })
      if (response.status === 409) return { ok: true, message: "该来源已在订阅列表中。" }
      if (!response.ok) return { ok: false, message: "订阅失败，请检查桌面端连接或稍后重试。" }
      const data = await response.json()
      if (data.alreadySubscribed) return { ok: true, message: "该来源已在订阅列表中。" }
      if (data.syncPending) return { ok: true, message: "已订阅，正在后台同步仓库动态。" }
      const count = (data.newItems ?? 0) + (data.historicalItems ?? 0)
      return { ok: true, message: data.source?.lastError || data.sources?.[0]?.lastError
        ? "已保存订阅，首次采集失败。可在资讯页重试。"
        : count ? `已订阅，收录 ${count} 条资讯。` : "已订阅，后续更新可在资讯页查看。" }
    })().then(sendResponse).catch(() => sendResponse({ ok: false, message: "请检查 TabKeep 桌面端连接。" }))
    return true
  }
  if (msg.type === "CONNECT_DESKTOP" && _sender.id === chrome.runtime.id &&
      _sender.url === chrome.runtime.getURL("popup.html")) {
    void connectDesktop().then(result => {
      if (result.connected) activateTabGroupArchiveBridge()
      sendResponse(result)
    }).catch(() => sendResponse({ connected: false }))
    return true
  }
  if (msg.type === "RECONNECT_BRIDGE" && !_sender.tab) {
    activateTabGroupArchiveBridge()
    sendResponse({ ok: true })
    return false
  }
  if (msg.type === "REFRESH_HISTORY_SYNC") {
    void restoreBrowserHistorySyncAlarm().then(() => sendResponse({ ok: true }))
    return true
  }
  if (msg.type === "ARCHIVE_GROUPS_AND_CLOSE_BROWSER") {
    archiveGroupsForBrowserClose(_sender.tab?.windowId)
      .then(plan => sendResponse({ ok: true, groupCount: plan.groupCount, tabCount: plan.tabCount }))
      .catch((error: unknown) => sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : "无法保存分组或关闭浏览器",
      }))
    return true
  } else if (msg.type === "TKTRANSLATOR_VIDEO_TRANSLATE_BATCH") {
    const tabId = _sender.tab?.id
    const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : ""
    const requestId = typeof msg.requestId === "string" ? msg.requestId : ""
    if (tabId === undefined || !sessionId || !requestId) {
      sendResponse({ ok: false, error: "字幕翻译请求信息不完整" })
      return false
    }
    const key = `${tabId}:${sessionId}:${requestId}`
    const controller = new AbortController()
    videoTranslationRequests.set(key, {
      tabId,
      sessionId,
      requestId,
      controller
    })
    translateBatchWithDesktop({
      items: Array.isArray(msg.items) ? msg.items : [],
      sourceLang: typeof msg.sourceLang === "string" ? msg.sourceLang : "auto",
      targetLang: typeof msg.targetLang === "string" ? msg.targetLang : "简体中文",
      context: typeof msg.context === "string" ? msg.context : undefined,
    }, controller.signal)
      .then(sendResponse)
      .catch((error: unknown) => sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }))
      .finally(() => videoTranslationRequests.delete(key))
    return true
  } else if (msg.type === "TKTRANSLATOR_VIDEO_CANCEL_TRANSLATIONS") {
    const tabId = _sender.tab?.id
    if (tabId !== undefined && typeof msg.sessionId === "string") {
      cancelVideoTranslationRequests(
        tabId,
        msg.sessionId,
        typeof msg.requestId === "string" ? msg.requestId : undefined
      )
    }
    sendResponse({ ok: true })
    return false
  } else if (msg.type === "TKTRANSLATOR_VIDEO_PROGRESS") {
    const tabId = _sender.tab?.id
    if (tabId !== undefined) {
      void chrome.tabs.sendMessage(tabId, msg).catch(() => undefined)
    }
    sendResponse({ ok: true })
    return false
  } else if (msg.type === "TKTRANSLATOR_LOOKUP_PAGE") {
    lookupPageTranslations({
      items: Array.isArray(msg.items) ? msg.items : [],
      sourceLang: msg.sourceLang,
      targetLang: msg.targetLang,
    }, _sender).then(sendResponse).catch(() => sendResponse([]))
    return true
  } else if (msg.type === "TKTRANSLATOR_TRANSLATE_BATCH") {
    translatePageBatch({
      items: Array.isArray(msg.items) ? msg.items : [],
      sourceLang: typeof msg.sourceLang === "string" ? msg.sourceLang : "auto",
      targetLang: typeof msg.targetLang === "string" ? msg.targetLang : "简体中文",
    }, _sender, translateBatchWithDesktop)
      .then(sendResponse)
      .catch((error: unknown) => sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }))
    return true
  } else if (msg.type === "TKTRANSLATOR_PROGRESS") {
    sendResponse({ ok: true })
    return false
  } else if (
    msg.type === "START_TKTRANSLATOR" ||
    msg.type === "STOP_TKTRANSLATOR" ||
    msg.type === "GET_TKTRANSLATOR_STATUS" ||
    msg.type === "START_TKTRANSLATOR_VIDEO" ||
    msg.type === "STOP_TKTRANSLATOR_VIDEO" ||
    msg.type === "GET_TKTRANSLATOR_VIDEO_STATUS" ||
    msg.type === "SELECT_TKTRANSLATOR_VIDEO_TRACK"
  ) {
    const resolveTabId = async (): Promise<number> => {
      if (typeof msg.tabId === "number") return msg.tabId
      if (_sender.tab?.id !== undefined) return _sender.tab.id
      const [activeTab] = await chrome.tabs.query({
        active: true,
        lastFocusedWindow: true,
      })
      if (activeTab?.id === undefined) {
        throw new Error("找不到当前标签页")
      }
      return activeTab.id
    }

    resolveTabId()
      .then(async (tabId): Promise<unknown> => {
        if (msg.type === "START_TKTRANSLATOR") {
          return await startTKtranslatorInTab(tabId)
        }
        if (msg.type === "START_TKTRANSLATOR_VIDEO") {
          return await startTKtranslatorVideoInTab(tabId)
        }
        if (msg.type === "STOP_TKTRANSLATOR") {
          return await stopTKtranslatorInTab(tabId)
        }
        if (msg.type === "STOP_TKTRANSLATOR_VIDEO") {
          return await stopTKtranslatorVideoInTab(tabId)
        }
        if (msg.type === "SELECT_TKTRANSLATOR_VIDEO_TRACK") {
          return await selectTKtranslatorVideoTrackInTab(tabId, String(msg.trackId ?? ""))
        }
        if (msg.type === "GET_TKTRANSLATOR_VIDEO_STATUS") {
          return await getTKtranslatorVideoStatusInTab(tabId)
        }
        return await getTKtranslatorStatusInTab(tabId)
      })
      .then(sendResponse)
      .catch((error: unknown) => {
        sendResponse({
          ok: false,
          name: msg.type.includes("VIDEO") ? "TKtranslatorVideo" : "TKtranslator",
          status: "error",
          error: error instanceof Error ? error.message : String(error),
        })
      })
    return true
  } else if (msg.type === "GET_BROWSER_HISTORY_SYNC_STATUS") {
    getBrowserHistorySyncStatus().then(sendResponse)
    return true
  } else if (msg.type === "QUICK_SAVE" && (!_sender.tab || _sender.url === chrome.runtime.getURL("popup.html"))) {
    quickSave(msg.tab, msg.mode).then(sendResponse)
    return true
  } else if (msg.type === "OPEN_TABKEEP_SAVE") {
    const tab = _sender.tab
    if (
      !tab ||
      tab.id === undefined ||
      (msg.mode !== "full" && msg.mode !== "summary")
    ) {
      sendResponse({ ok: false, error: "无法获取当前页面" })
      return false
    }

    const request: FloatingSaveRequest = {
      mode: msg.mode,
      tab: {
        id: tab.id,
        title: tab.title ?? "",
        url: tab.url ?? "",
        favIconUrl: tab.favIconUrl,
        active: true,
        pinned: tab.pinned ?? false,
      },
      createdAt: Date.now(),
    }

    const startSave = async () => {
      if (!msg.manual) {
        const result = await quickSave(request.tab, request.mode)
        if (!result.picker) return sendResponse(result)
      }
      await chrome.storage.local.set({ [FLOATING_SAVE_REQUEST_KEY]: request })
      const action = chrome.action as typeof chrome.action & {
        openPopup?: (options?: { windowId?: number }) => Promise<void>
      }
      if (typeof action.openPopup === "function") {
        try {
          await action.openPopup({ windowId: tab.windowId })
          sendResponse({ ok: true })
          return
        } catch {
          console.warn("[TabKeep] 无法打开扩展弹窗，改为新标签页")
        }
      }

      await chrome.tabs.create({ url: chrome.runtime.getURL("popup.html") })
      sendResponse({ ok: true })
    }
    startSave().catch((error: unknown) => {
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : "无法打开收藏流程",
      })
    })
    return true
  } else if (msg.type === "CREATE_TAB_GROUPS" || msg.type === "CLASSIFY_TABS" ||
      msg.type === "CLASSIFY_AND_GROUP_TABS") {
    organizeTabs(msg.type, _sender.tab?.windowId, msg.style)
      .then(sendResponse)
      .catch(error => sendResponse({
        success: false,
        error: error instanceof Error ? error.message : "整理标签页失败"
      }))
    return true
  } else if (msg.type === "SAVE_TAB_TO_NOTE") {
    saveTabToNote(msg.tab).then(sendResponse)
    return true
  } else if (msg.type === "SAVE_TAB_FULL") {
    saveTabToNoteFull(msg.tab).then(sendResponse)
    return true
  } else if (msg.type === "EXTRACT_CONTENT_FOR_PICKER") {
    extractContentForPicker(msg.tab).then(sendResponse)
    return true
  } else if (msg.type === "INITIALIZE_SUMMARY_TEMPLATE") {
    initializeSummaryTemplateFromLegacyStorage()
      .then(() => sendResponse({ ok: true }))
      .catch((error: unknown) =>
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }),
      )
    return true
  } else if (msg.type === "SUMMARIZE_CONTENT") {
    const prepareTemplate = msg.template
      ? Promise.resolve()
      : initializeSummaryTemplateFromLegacyStorage()
    prepareTemplate
      .then(() => summarizeContent(msg.tab, msg.content, msg.template))
      .then(sendResponse)
      .catch((error: unknown) =>
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }),
      )
    return true
  } else if (msg.type === "SUMMARIZE_AND_SAVE") {
    summarizeAndSave(msg.tab, msg.content, msg.notebookId, msg.targetDoc).then(sendResponse)
    return true
  } else if (msg.type === "START_DESKTOP_OCR_RECOGNIZE") {
    startDesktopOcr(msg).then(sendResponse)
    return true
  }
})


// ─────────────────────────────────────────────────────────────
// 5. 全文提取(给弹窗用)
// ─────────────────────────────────────────────────────────────
/**
 * 让 content script 提取 markdown,加 200K 截断。
 * 返回 {ok, content, error}。
 */
const extractContentForPicker = async (
  tab: TabData
): Promise<{ ok: boolean; content?: string; error?: string }> => {
  console.log("[TabKeep] extract-for-picker 开始")
  if (tab.id === undefined) {
    return { ok: false, error: "tab 没有 id" }
  }

  let extract
  try {
    extract = await extractFromTarget(tab.id, tab.url)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "无法读取目标网页" }
  }
  if (!extract) {
    const err = "提取失败:无法访问页面 content script(请刷新该标签页后重试,或避开 chrome:// 内部页 / PDF)"
    console.error("[TabKeep] extract-for-picker 无法访问页面")
    return { ok: false, error: err }
  }
  if (!extract.ok) {
    return { ok: false, error: extract.error ?? "提取失败" }
  }
  const raw: string = extract.data.contentMarkdown || extract.data.content || ""
  const truncated = raw.length > MAX_CONTENT_CHARS
  const content = truncated ? raw.slice(0, MAX_CONTENT_CHARS) + "\n\n> _(内容已截断)_" : raw
  console.log(
    `[TabKeep] extract-for-picker ok raw_len=${raw.length} content_len=${content.length} truncated=${truncated}`
  )
  return { ok: true, content }
}

// 只允许唤醒本扩展创建且与用户所选网址一致的占位页，不切换前台标签。
async function collectionTarget(id: number, url?: string) {
  const current = await chrome.tabs.get(id).catch(() => undefined)
  if (!current || current.incognito) throw new Error("无法访问目标标签页")
  const pending = pendingPage(current.url)
  if (!url || (pending?.url ?? current.url) !== url ||
      (current.pendingUrl && current.pendingUrl !== url && current.pendingUrl !== current.url)) {
    throw new Error("页面已跳转，请重新收藏")
  }
  return current
}

async function extractFromTarget(id: number, url?: string) {
  let current = await collectionTarget(id, url)
  const wake = pendingPage(current.url)
  if (wake && !current.pendingUrl) {
    await bindWaiting(id, wake)
    await chrome.tabs.update(id, { url: wake.url })
  }
  const deadline = Date.now() + 15000
  // 网页提交导航和内容脚本就绪存在时间差。等待期间若发生其他跳转则立即停止。
  do {
    current = await collectionTarget(id, url)
    if (current.url === url && !current.pendingUrl && current.status !== "loading") {
      const result = await trySendMessage(id)
      if (result) {
        const latest = await collectionTarget(id, url)
        if (latest.url !== url || latest.pendingUrl) throw new Error("页面已跳转，请重新收藏")
        return result
      }
      if (!wake) return null
    }
    await new Promise(resolve => setTimeout(resolve, 150))
  } while (Date.now() < deadline)
  throw new Error("网页尚未加载完成，请打开该页后重试")
}

// 给 content script 发消息,失败返 null
const trySendMessage = async (tabId: number): Promise<any> => {
  try {
    const res: any = await chrome.tabs.sendMessage(tabId, { type: "EXTRACT_CONTENT" })
    return res
  } catch (e) {
    return null
  }
}

const startDesktopOcr = async (
  msg: { sourceLang?: string; targetLang?: string }
): Promise<{ ok: boolean; error?: string }> => {
  try {
    const result = await ocrWithDesktop(
      {
        screenshot: true,
        sourceLang: msg.sourceLang ?? "auto",
        targetLang: msg.targetLang ?? "简体中文",
      },
    )
    if (result.ok) {
      notifyUser(
        "截图识字已完成",
        "结果已显示在 TabKeep 桌面悬浮窗"
      )
      return { ok: true }
    }
    const error = result.error ?? "桌面端 OCR 未完成"
    notifyUser("截图识字失败", error)
    return { ok: false, error }
  } catch (e) {
    const error = String(e)
    notifyUser("截图识字失败", error)
    return { ok: false, error }
  }
}


// ─────────────────────────────────────────────────────────────
// 6. 摘录 + 自动保存(关键流程,pull-and-forget 不依赖 popup 是否还活着)
// ─────────────────────────────────────────────────────────────
/**
 * 仅调 LLM 拿 markdown 摘录(不写笔记)。给前端拿到后再决定保存目标。
 */
const summarizeContent = async (
  tab: TabData,
  content: string,
  template?: SummaryTemplateOptions,
): Promise<{ ok: boolean; summary_markdown?: string; error?: string }> => {
  console.log(`[TabKeep] summarize 开始 content_len=${content.length}`)
  if (!content.trim()) {
    return { ok: false, error: "content 为空,无法摘录" }
  }
  // 服务返回的错误或解析异常可能包含网页片段，仅向调用方提供详情。
  let status: number | undefined
  try {
    const res = await apiFetch("/notes/summarize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: tab.title ?? "",
        url: tab.url ?? "",
        content,
        template,
      })
    })
    status = res.status
    const data = await res.json()
    if (data.ok && data.summary_markdown) {
      console.log(`[TabKeep] summarize ok summary_chars=${data.summary_markdown.length}`)
      return { ok: true, summary_markdown: data.summary_markdown }
    }
    const err = data.error ?? "summarize 响应异常"
    console.warn("[TabKeep] summarize 失败", { status })
    return { ok: false, error: err }
  } catch (e) {
    console.error("[TabKeep] summarize 异常", { status })
    return { ok: false, error: String(e) }
  }
}

/**
 * Migrate the old extension-local template once. New settings are saved by the desktop app.
 */
const initializeSummaryTemplateFromLegacyStorage = async (): Promise<void> => {
  const currentResponse = await apiFetch("/notes/summary-template")
  const current = (await currentResponse.json()) as {
    configured?: boolean
    detail?: string
  }
  if (!currentResponse.ok) {
    throw new Error(current.detail ?? `读取摘要模板失败（HTTP ${currentResponse.status}）`)
  }
  if (current.configured) return

  const legacyTemplate = toSummaryTemplateOptions(await loadClipSummaryTemplate())
  const saveResponse = await apiFetch("/notes/summary-template", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(legacyTemplate),
  })
  if (!saveResponse.ok) {
    const result = (await saveResponse.json().catch(() => ({}))) as {
      detail?: string
    }
    throw new Error(result.detail ?? `迁移摘要模板失败（HTTP ${saveResponse.status}）`)
  }
}

/**
 * 端到端:LLM 摘录 + 立即写笔记。fire-and-forget,pupup 关闭也照常跑。
 * 完成后用 chrome.notifications 弹桌面通知告诉用户结果。
 */
type SaveBackendParams = {
  tab: TabData
  mode: "link" | "full" | "summary"
  content?: string
  excerpt?: string
  notebookId: string
  targetDoc: string | null
  collectionFolder?: string
}

const saveThroughAvailableBackend = ({ tab, mode, content, excerpt, notebookId, targetDoc, collectionFolder }: SaveBackendParams) =>
  saveNote({
    source: "tabkeep", mode, title: tab.title ?? "", url: tab.url ?? "",
    contentMarkdown: content, excerpt, favIconUrl: tab.favIconUrl,
    capturedAt: new Date().toISOString(), notebookId, targetDoc, collectionFolder, manualFolder: false
  })

type QuickResult = { ok: boolean; picker?: boolean; message?: string; error?: string }
const savingPages = new Set<number>()

async function quickSave(tab: TabData, mode: "full" | "summary"): Promise<QuickResult> {
  const id = tab.id
  if (id === undefined || !tab.url || !["full", "summary"].includes(mode)) {
    return { ok: false, error: "当前网页无法收藏" }
  }
  if (savingPages.has(id)) return { ok: false, error: "当前网页正在保存" }
  savingPages.add(id)
  try {
    await collectionTarget(id, tab.url)
    const response = await apiFetch("/notes/notebooks")
    if (!response.ok) throw new Error("无法读取笔记设置，请检查后端连接")
    const books = await response.json()
    if (!Array.isArray(books) || !books.length || !books[0].auto_organize || books[0].confirm_folder) {
      return { ok: true, picker: true }
    }
    const extracted = await extractContentForPicker(tab)
    if (!extracted.content?.trim()) throw new Error(extracted.error || "没有提取到正文")
    const current = await collectionTarget(id, tab.url)
    // 自动归档碰到已收录内容时，交由用户核对，避免自动删减。
    const comparison = await pageKnowledge(current, extracted.content).catch(() => null)
    if (comparison?.passages.some(p => p.coveredBy || p.similarBy) || comparison?.matches.some(m => m.reason === "同一网页")) {
      return { ok: true, picker: true }
    }
    const preview = await apiFetch("/notes/collection/preview", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: tab.url, title: tab.title?.slice(0, 1024), content: extracted.content.slice(0, 12000) })
    })
    const suggestion = preview.ok ? await preview.json() : null
    if (!suggestion?.folder || suggestion.needsConfirmation !== false) return { ok: true, picker: true }
    const book = suggestion.roots?.[suggestion.folder.split("/")[0]] ?? books[0].id
    let content = extracted.content
    if (mode === "summary") {
      await initializeSummaryTemplateFromLegacyStorage()
      const result = await summarizeContent(tab, content)
      if (!result.summary_markdown?.trim()) throw new Error(result.error || "摘要生成失败，请重试")
      content = result.summary_markdown
    }
    await collectionTarget(id, tab.url)
    const saved = await saveThroughAvailableBackend({
      tab, mode, content, notebookId: book, collectionFolder: suggestion.folder, targetDoc: null
    })
    return { ok: true, message: saveMessage(saved, mode) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    savingPages.delete(id)
  }
}

const summarizeAndSave = async (
  tab: TabData,
  content: string,
  notebookId: string,
  targetDoc: string | null
): Promise<{ ok: boolean; note_id?: string; error?: string; stage?: string }> => {
  console.log(`[TabKeep] summarizeAndSave 开始 content_len=${content.length}`)
  if (!notebookId) {
    return { ok: false, error: "未指定 notebook", stage: "save" }
  }

  try {
    await initializeSummaryTemplateFromLegacyStorage()
    const sum = await summarizeContent(tab, content)
    if (!sum.summary_markdown?.trim()) throw new Error(sum.error || "摘要生成失败")
    const saved = await saveThroughAvailableBackend({
      tab, mode: "summary", content: sum.summary_markdown, notebookId, targetDoc
    })
    notifyUser("收藏完成", saveMessage(saved, "summary"))
    return { ...saved, stage: "summary" }
  } catch (error) {
    notifyUser("收藏失败", String(error))
    return { ok: false, error: String(error) }
  }
}

// ─────────────────────────────────────────────────────────────
// 7. 桌面通知
// ─────────────────────────────────────────────────────────────
/**
 * 用 chrome.notifications 弹桌面通知(在 popup 关闭后也能看到结果)。
 * iconUrl 用 plasmo 产物的占位名(c11f39af 是当前 hash,build 后会变)。
 */
const notifyUser = async (title: string, message: string) => {
  try {
    // plasmo 每次 build 都会改 icon hash,直接硬编码会失效。
    // 用占位 URL 喂给 TS 类型;Chrome 实际显示会用扩展 toolbar 图标。
    await chrome.notifications.create({
      type: "basic",
      iconUrl: chrome.runtime.getURL("icon128.plasmo.c11f39af.png"),
      title,
      message,
      priority: 1
    })
  } catch {
    console.warn("[TabKeep] 通知失败")
  }
}


// ─────────────────────────────────────────────────────────────
// 8. 收藏(链接 / 全文旧版,目前 popup 走 SUMMARIZE_AND_SAVE,不走这两个)
// ─────────────────────────────────────────────────────────────
/**
 * 仅链接收藏。notebook/target_doc 都留空 → 后端用 config.default* 兜底。
 * 现在主要给老消息路径和未来快捷键用,popup 已经不用了。
 */
const saveTabToNote = async (tab: TabData) => {
  console.log("[TabKeep] 收藏(链接) 开始")
  try {
    const data = await saveThroughAvailableBackend({
      tab,
      mode: "link",
      notebookId: "",
      targetDoc: null,
    })
    if (data.ok) {
      console.log("[TabKeep] 收藏(链接) 完成")
    } else {
      console.warn("[TabKeep] 收藏(链接) 失败")
    }
    return data
  } catch (err) {
    console.error("[TabKeep] 收藏请求失败")
    return { ok: false, error: String(err) }
  }
}

/**
 * 旧版"全文收藏"—— content script 拿 markdown → 保存。
 * 当前 popup 主要走 NotebookPickerModal,这里保留给消息路径和未来快捷键用。
 */
const saveTabToNoteFull = async (tab: TabData) => {
  try {
    const result = await extractContentForPicker(tab)
    if (!result.content?.trim()) return { ok: false, error: result.error || "没有提取到正文" }
    return await saveThroughAvailableBackend({
      tab, mode: "full", content: result.content, notebookId: "", targetDoc: null
    })
  } catch (err) {
    return { ok: false, error: String(err) }
  }
}

// ─────────────────────────────────────────────────────────────
// 10. 浏览器事件 + 定时任务
// ─────────────────────────────────────────────────────────────
// 批量恢复时合并连续事件。页面持续更新标题时，最多等待两秒就读取一次。
let pendingSync: ReturnType<typeof setTimeout> | undefined
let syncDeadline: ReturnType<typeof setTimeout> | undefined
function flushTabSync(reconnect = false) {
  clearTimeout(pendingSync)
  clearTimeout(syncDeadline)
  pendingSync = syncDeadline = undefined
  void syncToBackend(reconnect)
}
function scheduleTabSync() {
  clearTimeout(pendingSync)
  pendingSync = setTimeout(flushTabSync, 300)
  syncDeadline ??= setTimeout(flushTabSync, 2000)
}
chrome.tabs.onCreated.addListener(scheduleTabSync)
// 只切换已加载的标签页时不会触发 onUpdated。
chrome.tabs.onActivated.addListener(scheduleTabSync)
chrome.tabs.onRemoved.addListener((tabId) => {
  cancelVideoTranslationRequests(tabId)
  scheduleTabSync()
})
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading") cancelVideoTranslationRequests(tabId)
  if (affectsSnapshot(changeInfo)) scheduleTabSync()
})
chrome.tabs.onMoved.addListener(scheduleTabSync)
chrome.tabs.onAttached.addListener(scheduleTabSync)
chrome.tabs.onReplaced.addListener(scheduleTabSync)

// 定时同步(防止 popup 一直不开,事件触发有遗漏)
chrome.alarms.create("syncTabs", { periodInMinutes: SYNC_INTERVAL_MINUTES })
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "syncTabs") flushTabSync()
  if (alarm.name === "syncBrowserHistory") void runBrowserHistorySync()
})

chrome.runtime.onInstalled.addListener(() => { void restoreBrowserHistorySyncAlarm() })
chrome.runtime.onStartup.addListener(() => { void restoreBrowserHistorySyncAlarm() })

// 入口
registerTabTools()
registerTabGroupArchiveBridge()
flushTabSync()
void ensureApiToken().then(() => {
  activateTabGroupArchiveBridge(() => {
    flushTabSync(true)
    void restoreBrowserHistorySyncAlarm()
  })
})
void restoreBrowserHistorySyncAlarm()

console.log("TabKeep background loaded")
