import { bindRss } from "../services/rss"
import { pickRegion } from "../services/watchPicker"
import { groupingMessage } from "../services/floatingActions"
import type { PlasmoCSConfig } from "plasmo"

export const config: PlasmoCSConfig = { matches: ["http://*/*", "https://*/*"] }
// Content Script —— 注入到所有页面,响应 background 发的 EXTRACT_CONTENT 消息。
//
// 工作流程:
//   1. Defuddle 抽取页面正文 HTML(它做了去噪 / 选主区域 / 提元数据)
//   2. Turndown + gfm 插件把 HTML 转 markdown
//   3. 把 {title, html, contentMarkdown, author, site, description, wordCount, image} 传回 background
//
// 注意:
//   - 不引用 defuddle/full(那是个被上游 terser bug 污染的 bundle)
//   - 不在 content script 里跑 LLM / 调后端,只做"提取",LLM 留给 background + 后端

import Defuddle from "defuddle"
import TurndownService from "turndown"
import { gfm } from "@joplin/turndown-plugin-gfm"

function markEdited(event: Event) {
  if (!event.isTrusted) return
  document.removeEventListener("input", markEdited, true)
  void chrome.runtime.sendMessage({ type:"TAB_TOOL", action:"dirty" }).catch(() => undefined)
}
document.addEventListener("input", markEdited, true)

console.log("[TabKeep] content script extract 加载", location.href)

// ─────────────────────────────────────────────────────────────
// 全局 Turndown 实例(每个 content script 注入只创建一次)
//   - headingStyle:atx → 用 # 而非 ===/--- 表示标题
//   - codeBlockStyle:fenced → 用 ``` 围栏
//   - bulletListMarker:- → 列表项用 - 而非 *
//   - .use(gfm) → 启用 GitHub Flavored Markdown(表格 / 删除线 / 任务列表)
// ─────────────────────────────────────────────────────────────
const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" })
turndown.use(gfm)


// ─────────────────────────────────────────────────────────────
// 消息监听:只处理 EXTRACT_CONTENT
// return true 保持 sendResponse 通道异步(因为下面 handleExtract 里用了 setTimeout/console.log 后才 sendResponse)
// ─────────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "EXTRACT_CONTENT") {
    const start = Date.now()
    console.log("[TabKeep] extract 开始 url=", location.href, "title=", document.title)
    try {
      // Defuddle 既可能是函数(ESM)也可能是 {default: fn}(CJS) — 容错取函数
      const DefuddleCtor: any =
        typeof Defuddle === "function" ? Defuddle : (Defuddle as any).default
      handleExtract(DefuddleCtor, sendResponse, start)
    } catch (e) {
      console.error("[TabKeep] extract 异常:", e)
      sendResponse({ ok: false, error: String(e) })
    }
    return true
  }
  if (msg.type === "GET_SELECTION") {
    sendResponse({ ok: true, text: window.getSelection()?.toString() ?? "" })
  }
})


// ─────────────────────────────────────────────────────────────
// 真正的提取流程(走 Defuddle 拿 HTML,再 Turndown 转 markdown)
// ─────────────────────────────────────────────────────────────
function handleExtract(
  DefuddleCtor: any,
  sendResponse: (r: any) => void,
  start: number
) {
  try {
    // Defuddle 第二参数 {markdown: false}:我们只要 HTML,自己用 turndown 转
    // (若用 markdown: true,defuddle 0.18.1 那个 bug bundle 会被加载 → 整页语法错)
    const result = new DefuddleCtor(document, { markdown: false }).parse()
    const html: string = result.content ?? ""
    const contentMarkdown = html ? turndown.turndown(html) : ""
    const elapsed = Date.now() - start
    console.log(
      `[TabKeep] extract ok url=${location.href} elapsed=${elapsed}ms ` +
        `title=${result.title} md_len=${contentMarkdown.length} ` +
        `html_len=${html.length} wordCount=${result.wordCount}`
    )
    sendResponse({
      ok: true,
      data: {
        title: result.title ?? document.title ?? "",
        content: html,
        contentMarkdown,
        author: result.author ?? "",
        site: result.site ?? "",
        description: result.description ?? "",
        wordCount: result.wordCount ?? 0,
        image: result.image ?? ""
      }
    })
  } catch (e) {
    console.error("[TabKeep] Defuddle parse 失败:", e)
    sendResponse({ ok: false, error: `Defuddle parse 失败: ${e}` })
  }
}

const FLOATING_HOST_ID = "tabkeep-floating-actions-host"
// 旧版在窗口缩放时也写入绝对坐标，无法区分用户拖动和自动定位。
const FLOATING_POSITION_KEY = "tabkeepFloatingActionsDragPosition"

function mountFloatingActions() {
  if (
    (location.protocol !== "http:" && location.protocol !== "https:") ||
    document.getElementById(FLOATING_HOST_ID)
  ) {
    return
  }

  const host = document.createElement("div")
  host.id = FLOATING_HOST_ID
  host.style.position = "fixed"
  host.style.width = "56px"
  host.style.height = "56px"
  host.style.zIndex = "2147483647"
  host.style.pointerEvents = "none"
  host.style.right = "24px"
  host.style.bottom = "24px"

  const shadow = host.attachShadow({ mode: "open" })
  const iconUrl = chrome.runtime.getURL("assets/icon.png")
  shadow.innerHTML = `
    <style>
      :host { all: initial; color-scheme: light; }
      #root {
        position: relative;
        width: 56px;
        height: 56px;
        font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        color: #1f2937;
        pointer-events: none;
      }
      #toggle {
        all: unset;
        box-sizing: border-box;
        position: absolute;
        inset: 0;
        display: grid;
        place-items: center;
        width: 56px;
        height: 56px;
        padding: 6px;
        border: 1px solid #dbe4ee;
        border-radius: 50%;
        background: #fff;
        box-shadow: 0 3px 12px rgb(15 23 42 / 20%);
        cursor: grab;
        touch-action: none;
        user-select: none;
        pointer-events: auto;
      }
      #toggle:active { cursor: grabbing; }
      #toggle:focus-visible {
        outline: 3px solid #60a5fa;
        outline-offset: 3px;
      }
      #toggle img {
        display: block;
        width: 42px;
        height: 42px;
        border-radius: 10px;
        object-fit: contain;
        pointer-events: none;
        user-select: none;
      }
      #menu {
        overflow-y: auto;
        box-sizing: border-box;
        position: absolute;
        right: 0;
        bottom: calc(100% + 10px);
        display: flex;
        flex-direction: column;
        gap: 2px;
        width: 246px;
        padding: 8px;
        border: 1px solid #dbe4ee;
        border-radius: 12px;
        background: #fff;
        box-shadow: 0 8px 24px rgb(15 23 42 / 18%);
        pointer-events: auto;
      }
      #retry-page[hidden], #page-display[hidden] { display: none; }
      #page-display { display:flex; gap:2px; margin:2px 8px 8px; padding:3px; background:#eef4fa; border-radius:8px; }
      #page-display button { flex:1; border:0; background:transparent; color:#48627c; font:inherit; font-size:13px; padding:5px 0; border-radius:6px; cursor:pointer; }
      #page-display button[aria-pressed="true"] { background:white; color:#175b94; font-weight:600; box-shadow:0 1px 3px #16385c20; }
      #site-mode { display:flex; align-items:center; justify-content:space-between; padding:4px 10px 8px; font-size:13px; color:#48627c; }
      #site-mode select { font:inherit; color:#175b94; border:1px solid #dbe4ee; border-radius:6px; background:white; padding:4px; }
      #menu[data-rss] > :not(#rss-panel), #rss-panel[hidden] { display:none !important; }
      #rss-message { font-size:13px; color:#48627c; line-height:1.6; padding:6px 10px; }
      .rss-feed { width:100%; text-align:left; display:grid; gap:5px; padding:10px; background:white; border:1px solid #dce7f2; border-radius:8px; margin:6px 0; cursor:pointer; color:#193d60; overflow-wrap:anywhere; }
      .rss-feed:hover:not(:disabled) { background:#eff7ff; border-color:#87b9e5; }
      .rss-feed small { color:#58718a; font-size:12px; }
      .rss-feed span { color:#146cb1; font-weight:600; }
      .rss-feed:disabled { cursor:default; background:#f5f8fb; }
      #menu[hidden] { display: none; }
      #menu[data-left="true"] { right: auto; left: 0; }
      #menu[data-below="true"] { top: calc(100% + 10px); bottom: auto; }
      .menu-title {
        padding: 4px 8px 6px;
        color: #64748b;
        font-size: 12px;
        font-weight: 600;
      }
      #status {
        display: none;
        margin: 0 4px 4px;
        padding: 7px 8px;
        border-radius: 7px;
        background: #eff6ff;
        color: #1d4ed8;
        font-size: 12px;
        line-height: 1.4;
        overflow-wrap: anywhere;
      }
      #status:not(:empty) { display: block; }
      #status.error { background: #fef2f2; color: #b91c1c; }
      .action {
        all: unset;
        box-sizing: border-box;
        display: flex;
        align-items: center;
        gap: 10px;
        min-height: 44px;
        padding: 0 9px;
        border-radius: 8px;
        color: #1f2937;
        cursor: pointer;
        font-size: 14px;
        line-height: 1.35;
        pointer-events: auto;
      }
      .action:hover { background: #f1f5f9; }

      .action-danger { color: #b42318; }
      .action-danger:hover { background: #fef2f2; }
      .action-danger svg { stroke: #b42318; }
      .action:focus-visible {
        outline: 2px solid #3b82f6;
        outline-offset: 1px;
      }
      .action:disabled { cursor: progress; opacity: .55; }
      .action svg {
        flex: 0 0 18px;
        width: 18px;
        height: 18px;
        fill: none;
        stroke: #2563a8;
        stroke-linecap: round;
        stroke-linejoin: round;
        stroke-width: 1.8;
      }
    </style>
    <div id="root">
      <div id="menu" role="group" aria-label="TabKeep 页面快捷操作" hidden>
        <div class="menu-title">TabKeep</div>
        <div id="status" role="status" aria-live="polite"></div>
        <button class="action" id="organize" type="button">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 10 10 20l-7-7L13 3h7v7Z"/><circle cx="17" cy="7" r="1"/></svg>
          <span>智能整理标签页</span>
        </button>
        <button class="action" id="translate" type="button">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 8 6 6M4 14l6-6 2-3M2 5h12M7 2h1M14 13l4 9M12 22l4-9 2-3 2 3 4 9M13 18h8"/></svg>
          <span>翻译当前页面</span>
        </button>
        <div id="page-display" role="group" aria-label="网页译文显示方式" hidden>
          <button type="button" value="bilingual">双语</button>
          <button type="button" value="translated" title="保留含链接和控件的原文">仅译文</button>
          <button type="button" value="original" title="暂时隐藏译文，翻译仍在运行">原文</button>
        </div>
        <label id="site-mode">此网站
          <select aria-label="此网站的网页翻译偏好">
            <option value="manual">手动翻译</option>
            <option value="always">总是翻译</option>
          </select>
        </label>
        <button class="action" id="retry-page" type="button" hidden>重试失败段落</button>
        <button class="action" id="video-translate" type="button">
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 10h10M7 14h6"/></svg>
          <span>翻译视频字幕</span>
        </button>
          <button class="action" type="button" data-ocr="RECOGNIZE">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 8V4h4m10 0h4v4M3 16v4h4m10 0h4v-4M8 9h8m-4 0v7"/></svg>
            <span>截图识字</span>
          </button>
        <button class="action" id="rss" type="button">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="19" r="1"/><path d="M4 11a9 9 0 0 1 9 9M4 4a16 16 0 0 1 16 16"/></svg>
          <span>订阅当前网站</span>
        </button>
        <div id="rss-panel" hidden>
          <button class="action" type="button" id="rss-back"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14 6-6 6 6 6"/></svg>返回</button>
          <div id="rss-message" role="status"></div>
          <div id="rss-list"></div>
        </div>
        <button class="action" id="watch" type="button">
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8m-4-4v4M7 10l3 3 6-6"/></svg>
          <span>监控网页变化</span>
        </button>
        <button class="action" id="save-full" type="button">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6M8 13h8M8 17h8"/></svg>
          <span>收藏当前页面全文</span>
        </button>
        <button class="action" id="save-summary" type="button">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 1.9 5.8L20 11l-6.1 2.2L12 19l-2-5.8L4 11l6-2.2L12 3Z"/><path d="m19 14 1.2 3.1L23 18l-2.8 1L19 22l-1.1-3-2.9-1 2.9-.9L19 14ZM5 2l1.1 2.9L9 6l-2.9 1.1L5 10 4 7.1 1 6l3-.9L5 2Z"/></svg>
          <span>收藏当前页面摘要</span>
        </button>
        <button class="action" id="later" type="button">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/></svg>
          <span>稍后再看</span>
        </button>
        <button class="action" id="clean" type="button">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14 10 7-7M3 18l8-11 6 6-5 8H3Zm4 3 3-4"/></svg>
          <span>智能清理标签页</span>
        </button>
        <div id="cleanup-options" style="padding:0 12px;font-size:13px"></div>
        <button class="action action-danger" id="archive-and-close" type="button" title="只关闭已归档的分组网页，保留未分组页面。检测到编辑或播放时停止关闭。">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5"/><path d="M14 16l5-4-5-4M19 12H9"/></svg>
          <span>保存分组并关闭</span>
        </button>
      </div>
      <button id="toggle" type="button" aria-label="打开 TabKeep 快捷操作" aria-expanded="false" title="TabKeep 快捷操作">
        <img src="${iconUrl}" alt="" draggable="false" />
      </button>
    </div>
  `
  document.documentElement.append(host)

  const menu = shadow.querySelector<HTMLDivElement>("#menu")!
  const toggle = shadow.querySelector<HTMLButtonElement>("#toggle")!
  const status = shadow.querySelector<HTMLDivElement>("#status")!
  const organizeButton = shadow.querySelector<HTMLButtonElement>("#organize")!
  const translateButton = shadow.querySelector<HTMLButtonElement>("#translate")!
  const translateLabel = translateButton.querySelector("span")!
  const videoTranslateButton = shadow.querySelector<HTMLButtonElement>("#video-translate")!
  const videoTranslateLabel = videoTranslateButton.querySelector("span")!
  shadow.querySelector("#watch")!.addEventListener("click",()=>{setMenuOpen(false);pickRegion()})
  const saveFullButton = shadow.querySelector<HTMLButtonElement>("#save-full")!
  const saveSummaryButton = shadow.querySelector<HTMLButtonElement>("#save-summary")!
  const archiveAndCloseButton = shadow.querySelector<HTMLButtonElement>("#archive-and-close")!

  let customPosition: { x: number; y: number } | null = null
  let activePointer: {
    id: number
    startX: number
    startY: number
    startLeft: number
    startTop: number
  } | null = null
  let didDrag = false
  let suppressClick = false
  let translationActive = false
  let videoTranslationActive = false

  const setVideoTranslationLabel = () => {
    videoTranslateLabel.textContent = videoTranslationActive
      ? "停止字幕翻译"
      : "翻译视频字幕"
  }

  const refreshVideoTranslationState = async () => {
    try {
      const result = await chrome.runtime.sendMessage({
        type: "GET_TKTRANSLATOR_VIDEO_STATUS",
      })
      applyVideoTranslationStatus(result)
    } catch {
      // 页面不支持扩展消息时保留默认的启动文案。
    }
  }

  const setStatus = (message: string, error = false) => {
    status.textContent = message
    status.classList.toggle("error", error)
  }

  const applyVideoTranslationStatus = (result: {
    status?: string
    error?: string
    translatedCount?: number
    totalCount?: number
    liveCaptionMode?: boolean
    notice?: string
  }) => {
    const state = result?.status
    videoTranslationActive = ["detecting", "translating", "active"].includes(
      state ?? "",
    )
    setVideoTranslationLabel()

    const progress = `${result.translatedCount ?? 0}/${result.totalCount ?? 0} 条`
    if (state === "detecting") {
      setStatus("正在查找可读取的字幕轨…")
    } else if (state === "translating") {
      setStatus(`正在翻译字幕（${progress}）…`)
    } else if (state === "active") {
      setStatus(
        result.liveCaptionMode && !result.totalCount
          ? result.notice ?? "正在监听播放器字幕；请确认 YouTube 字幕已开启"
          : `字幕翻译已开启（${progress}）`,
      )
    } else if (state === "unsupported" || state === "error") {
      setStatus(result.error ?? "当前页面没有可读取的视频字幕轨", true)
    } else if (state === "stopped") {
      setStatus("")
    }
  }

  const updateMenuPosition = () => {
    const position = host.getBoundingClientRect()
    menu.dataset.left = position.x < window.innerWidth / 2 ? "true" : "false"
    const below = window.innerHeight - position.y - 56
    menu.dataset.below = String(below > position.y)
    menu.style.maxHeight = `${Math.max(0, Math.max(position.y, below) - 18)}px`
  }

  const travel = () => ({
    x: Math.max(1, document.documentElement.clientWidth - 56 - 16),
    y: Math.max(1, window.innerHeight - 56 - 16),
  })
  const applyPosition = () => {
    const range = travel()
    host.style.right = customPosition ? "auto" : "24px"
    host.style.bottom = customPosition ? "auto" : "24px"
    host.style.left = customPosition ? `${8 + customPosition.x * range.x}px` : "auto"
    host.style.top = customPosition ? `${8 + customPosition.y * range.y}px` : "auto"
    updateMenuPosition()
  }

  const resetRss = bindRss(menu, updateMenuPosition)
  const setMenuOpen = (open: boolean, focusToggle = true) => {
    if (!open) resetRss()
    menu.hidden = !open
    toggle.setAttribute("aria-expanded", String(open))
    toggle.setAttribute(
      "aria-label",
      open ? "关闭 TabKeep 快捷操作" : "打开 TabKeep 快捷操作"
    )
    if (open) {
      refreshPageActions()
      updateMenuPosition()
      void refreshVideoTranslationState()
      shadow.querySelector<HTMLButtonElement>(".action:not(:disabled)")?.focus()
    } else if (focusToggle) {
      toggle.focus()
    }
  }

  const restorePosition = (saved?: { x: number; y: number }) => {
    if (activePointer) return
    const valid = (value: number) => Number.isFinite(value) && value >= 0 && value <= 1
    customPosition = saved && valid(saved.x) && valid(saved.y) ? saved : null
    applyPosition()
  }
  void chrome.storage.local.get(FLOATING_POSITION_KEY).then(values => {
    if (!customPosition) restorePosition(values[FLOATING_POSITION_KEY])
  }).catch(() => {})

  toggle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return
    const position = host.getBoundingClientRect()
    activePointer = {
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startLeft: position.x,
      startTop: position.y,
    }
    didDrag = false
    toggle.setPointerCapture(event.pointerId)
    event.preventDefault()
    event.stopPropagation()
  })

  window.addEventListener("pointermove", (event) => {
    if (!activePointer || event.pointerId !== activePointer.id) return
    const dx = event.clientX - activePointer.startX
    const dy = event.clientY - activePointer.startY
    if (!didDrag && Math.hypot(dx, dy) > 5) didDrag = true
    if (didDrag) {
      const range = travel()
      customPosition = {
        x: Math.max(0, Math.min(1, (activePointer.startLeft + dx - 8) / range.x)),
        y: Math.max(0, Math.min(1, (activePointer.startTop + dy - 8) / range.y)),
      }
      applyPosition()
      event.preventDefault()
    }
  }, true)

  window.addEventListener("pointerup", (event) => {
    if (!activePointer || event.pointerId !== activePointer.id) return
    if (didDrag) {
      void chrome.storage.local.set({ [FLOATING_POSITION_KEY]: customPosition })
    } else {
      setMenuOpen(menu.hidden)
    }
    activePointer = null
    suppressClick = true
    window.setTimeout(() => {
      suppressClick = false
    }, 0)
    event.preventDefault()
    event.stopPropagation()
  }, true)

  window.addEventListener("pointercancel", (event) => {
    if (!activePointer || event.pointerId !== activePointer.id) return
    if (didDrag) void chrome.storage.local.set({ [FLOATING_POSITION_KEY]: customPosition })
    activePointer = null
  }, true)

  toggle.addEventListener("click", (event) => {
    event.preventDefault()
    event.stopPropagation()
    if (suppressClick) return
    setMenuOpen(menu.hidden)
  })

  toggle.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !menu.hidden) {
      event.preventDefault()
      setMenuOpen(false)
    }
  })

  window.addEventListener("pointerdown", (event) => {
    if (!menu.hidden && !host.contains(event.target as Node)) {
      setMenuOpen(false, false)
    }
  }, true)

  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !menu.hidden) setMenuOpen(false)
  }, true)

  window.addEventListener("resize", applyPosition)

  const setTranslationLabel = () => {
    translateLabel.textContent = translationActive
      ? "停止并恢复原文"
      : "翻译当前页面"
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === "TKTRANSLATOR_PROGRESS") {
      translationActive = message.status !== "stopped"
      setTranslationLabel()
    }
    if (message?.type === "TKTRANSLATOR_VIDEO_PROGRESS") {
      applyVideoTranslationStatus(message)
    }
  })

  // The injected translator and this content script share the tab's isolated world.
  const pageManager = () => (globalThis as typeof globalThis & {
    __tabKeepTKtranslator?: {
      getStatus(): { failedCount?: number; paused?: boolean; error?: string }
      retry(): void
      getDisplayMode(): string
      setDisplayMode(mode: string): void
    }
  }).__tabKeepTKtranslator
  const display = shadow.querySelector<HTMLElement>("#page-display")!
  const modes = display.querySelectorAll<HTMLButtonElement>("button")
  modes.forEach(button => button.addEventListener("click", event => {
    if (event.isTrusted) pageManager()?.setDisplayMode(button.value)
  }))
  const retryPage = shadow.querySelector<HTMLButtonElement>("#retry-page")!
  const siteMode = shadow.querySelector<HTMLSelectElement>("#site-mode select")!
  const siteKey = "translationSite:" + location.hostname
  siteMode.title = location.hostname
  const refreshPageActions = () => {
    const manager = pageManager()
    const state = manager?.getStatus()
    display.hidden = !manager
    modes.forEach(button => button.setAttribute("aria-pressed", String(button.value === manager?.getDisplayMode())))
    translationActive = Boolean(state)
    setTranslationLabel()
    retryPage.hidden = !state?.paused && !state?.failedCount
    retryPage.textContent = state?.paused ? "继续翻译" : `重试失败段落（${state?.failedCount ?? 0}）`
    if (state?.paused && state.error) setStatus(state.error, true)
  }
  document.addEventListener("tabkeep:translation-status", () => {
    if (!menu.hidden) refreshPageActions()
  })
  retryPage.addEventListener("click", event => {
    if (!event.isTrusted) return
    pageManager()?.retry()
    setStatus("")
    setMenuOpen(false)
  })

  const applySiteMode = async (mode: string) => {
    if (mode === "always" && !pageManager()) {
      const result = await chrome.runtime.sendMessage({ type: "START_TKTRANSLATOR" })
      if (!result?.ok) throw new Error(result?.error || "自动翻译失败，请检查桌面端连接")
    } else if (mode === "manual" && pageManager()) {
      await chrome.runtime.sendMessage({ type: "STOP_TKTRANSLATOR" })
    }
    refreshPageActions()
  }
  const siteRow = shadow.querySelector<HTMLElement>("#site-mode")!
  if (chrome.extension.inIncognitoContext) {
    siteRow.style.display = "none"
  } else {
    siteMode.disabled = true
    void chrome.storage.local.get(siteKey).then(async values => {
      siteMode.value = values[siteKey] ?? "manual"
      if (siteMode.value === "always") await applySiteMode("always")
    }).catch(() => setStatus("无法自动翻译，请检查桌面端连接", true))
      .finally(() => { siteMode.disabled = false })
    siteMode.addEventListener("change", async event => {
      if (!event.isTrusted) return
      siteMode.disabled = true
      try {
        const mode = siteMode.value
        if (mode === "manual") await chrome.storage.local.remove(siteKey)
        else await chrome.storage.local.set({ [siteKey]: mode })
        await applySiteMode(mode)
        setStatus("已保存 " + location.hostname + " 的翻译偏好")
      } catch (error) {
        setStatus(error instanceof Error ? error.message : "保存失败", true)
      } finally {
        siteMode.disabled = false
      }
    })
  }

  const runAction = async (
    button: HTMLButtonElement,
    runningLabel: string,
    action: () => Promise<string>
  ) => {
    if (button.disabled) return
    setStatus(runningLabel)
    button.disabled = true
    try {
      setStatus(await action())
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "操作失败", true)
    } finally {
      button.disabled = false
    }
  }

  menu.querySelectorAll<HTMLButtonElement>("[data-ocr]").forEach(button => {
    const type = "START_DESKTOP_OCR_RECOGNIZE"
    button.addEventListener("click", event => {
      if (!event.isTrusted) return
      setMenuOpen(false)
      void runAction(button, "请框选区域", async () => {
        // Let the menu disappear before capturing the desktop.
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
        const result = await chrome.runtime.sendMessage({ type })
        if (!result?.ok) throw new Error(result?.error || "请检查桌面端连接")
        return ""
      })
    })
  })

  organizeButton.addEventListener("click", () => {
    void runAction(organizeButton, "正在整理标签页…", async () => {
      const result = await chrome.runtime.sendMessage({
        type: "CLASSIFY_AND_GROUP_TABS",
      })
      return groupingMessage(result)
    })
  })

  translateButton.addEventListener("click", () => {
    void runAction(translateButton, "正在处理当前页面…", async () => {
      const current = await chrome.runtime.sendMessage({
        type: "GET_TKTRANSLATOR_STATUS",
      })
      const starting =
        current?.status !== "translating" && current?.status !== "completed"
      const result = await chrome.runtime.sendMessage({
        type: starting ? "START_TKTRANSLATOR" : "STOP_TKTRANSLATOR",
      })
      if (!result?.ok) throw new Error(result?.error ?? "页面翻译失败")
      translationActive = result.status !== "stopped"
      setTranslationLabel()
      return starting ? "已开始翻译当前页面" : "已停止翻译并恢复原文"
    })
  })

  videoTranslateButton.addEventListener("click", () => {
    void runAction(videoTranslateButton, "正在查找视频字幕轨…", async () => {
      const current = await chrome.runtime.sendMessage({
        type: "GET_TKTRANSLATOR_VIDEO_STATUS",
      })
      const starting = ["stopped", "unsupported", "error"].includes(
        current?.status,
      )
      const result = await chrome.runtime.sendMessage({
        type: starting
          ? "START_TKTRANSLATOR_VIDEO"
          : "STOP_TKTRANSLATOR_VIDEO",
      })
      if (!result?.ok) {
        throw new Error(result?.error ?? "视频字幕翻译操作失败")
      }
      if (result.status === "unsupported" || result.status === "error") {
        throw new Error(result.error ?? "当前页面没有可读取的视频字幕轨")
      }

      videoTranslationActive = result.status !== "stopped"
      setVideoTranslationLabel()

      if (!starting) return "字幕翻译已停止并恢复原字幕"
      return result.status === "detecting"
        ? "正在查找可读取的字幕轨…"
        : "视频字幕翻译已开启"
    })
  })

  const bindSave = (button: HTMLButtonElement, mode: "full" | "summary") => {
    button.title = "按住 Shift 点击可手动选择笔记"
    button.addEventListener("click", (event) => {
      const manual = event.shiftKey
      const label = mode === "summary" ? "正在生成并保存摘要…" : "正在保存全文…"
      void runAction(button, manual ? "正在打开笔记列表…" : label, async () => {
        const result = await chrome.runtime.sendMessage({ type: "OPEN_TABKEEP_SAVE", mode, manual })
        if (!result?.ok) throw new Error(result?.error ?? "收藏失败，请重试")
        return result.message || "请在弹窗中选择笔记"
      })
    })
  }
  bindSave(saveFullButton, "full")
  bindSave(saveSummaryButton, "summary")
  const later = shadow.querySelector<HTMLButtonElement>("#later")!
  const clean = shadow.querySelector<HTMLButtonElement>("#clean")!
  const options = shadow.querySelector<HTMLElement>("#cleanup-options")!
  const tool = async (action: string, pages?: unknown[]) => {
    const result = await chrome.runtime.sendMessage({type:"TAB_TOOL",action,pages})
    if (result.error) throw new Error(result.error)
    return result
  }
  later.onclick = e => {
    if (e.isTrusted) void runAction(later,"正在保存…",async () => (await tool("later")).message)
  }
  clean.onclick = e => {
    if (!e.isTrusted) return
    options.replaceChildren()
    void runAction(clean,"正在扫描…",async () => {
      const {rows,undo} = await tool("scan")
      const selected = new Set<unknown>()
      const addButton = (label:string, action:string) => {
        const button = document.createElement("button")
        button.className = "action"
        button.textContent = label
        button.onclick = event => {
          if (event.isTrusted) void runAction(button,"处理中…",async () => {
            const result = await tool(action,[...selected])
            options.replaceChildren()
            if (action === "clean") addButton("撤销上次清理","undo")
            return result.message
          })
        }
        options.append(button)
      }
      for (const [kind,label] of Object.entries({duplicate:"完全重复",blank:"空白页",idle:"闲置满 7 天，移入稍后再看"})) {
        const matches = rows.filter((r:{kind:string}) => r.kind === kind)
        if (!matches.length) continue
        const line = document.createElement("label")
        line.style.display = "block"
        const input = document.createElement("input")
        input.type = "checkbox"
        input.checked = true
        const update = () => matches.forEach((r:unknown) => input.checked ? selected.add(r) : selected.delete(r))
        input.onchange = update
        update()
        line.append(input," " + label + " · " + matches.length)
        options.append(line)
      }
      if (selected.size) addButton("清理所选标签页","clean")
      if (undo) addButton("撤销上次清理","undo")
      return rows.length > selected.size ? "近似重复或失效网页请在桌面端确认" : selected.size ? "请选择要清理的类别" : "暂无可清理的标签页"
    })
  }
  archiveAndCloseButton.addEventListener("click", () => {
    void runAction(archiveAndCloseButton, "正在保存分组…", async () => {
      const result = await chrome.runtime.sendMessage({
        type: "ARCHIVE_GROUPS_AND_CLOSE_BROWSER",
      })
      if (!result?.ok) throw new Error(result?.error ?? "无法保存分组并关闭")
      return `已保存 ${result.groupCount} 个分组、${result.tabCount} 个网页，已完成关闭操作`
    })
  })

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local" && changes[FLOATING_POSITION_KEY]) {
      restorePosition(changes[FLOATING_POSITION_KEY].newValue)
    }
  })
}

if (document.documentElement) {
  mountFloatingActions()
} else {
  document.addEventListener("DOMContentLoaded", mountFloatingActions, { once: true })
}
