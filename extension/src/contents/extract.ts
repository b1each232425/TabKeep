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
const FLOATING_POSITION_KEY = "tabkeepFloatingActionsPosition"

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
  host.style.left = `${Math.max(8, window.innerWidth - 80)}px`
  host.style.top = `${Math.max(8, window.innerHeight - 80)}px`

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
        <button class="action" id="video-translate" type="button">
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 10h10M7 14h6"/></svg>
          <span>翻译视频字幕</span>
        </button>
        <button class="action" id="save-full" type="button">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6M8 13h8M8 17h8"/></svg>
          <span>收藏当前页面全文</span>
        </button>
        <button class="action" id="save-summary" type="button">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 1.9 5.8L20 11l-6.1 2.2L12 19l-2-5.8L4 11l6-2.2L12 3Z"/><path d="m19 14 1.2 3.1L23 18l-2.8 1L19 22l-1.1-3-2.9-1 2.9-.9L19 14ZM5 2l1.1 2.9L9 6l-2.9 1.1L5 10 4 7.1 1 6l3-.9L5 2Z"/></svg>
          <span>收藏当前页面摘要</span>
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
  const saveFullButton = shadow.querySelector<HTMLButtonElement>("#save-full")!
  const saveSummaryButton = shadow.querySelector<HTMLButtonElement>("#save-summary")!

  let position = { x: Math.max(8, window.innerWidth - 80), y: Math.max(8, window.innerHeight - 80) }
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
    menu.dataset.left = position.x < window.innerWidth / 2 ? "true" : "false"
    menu.dataset.below = position.y < 220 ? "true" : "false"
  }

  const setPosition = (x: number, y: number, persist = false) => {
    const margin = 8
    const maxX = Math.max(margin, window.innerWidth - 56 - margin)
    const maxY = Math.max(margin, window.innerHeight - 56 - margin)
    position = {
      x: Math.min(Math.max(margin, x), maxX),
      y: Math.min(Math.max(margin, y), maxY),
    }
    host.style.left = `${position.x}px`
    host.style.top = `${position.y}px`
    updateMenuPosition()
    if (persist) {
      void chrome.storage.local.set({ [FLOATING_POSITION_KEY]: position })
    }
  }

  const setMenuOpen = (open: boolean, focusToggle = true) => {
    menu.hidden = !open
    toggle.setAttribute("aria-expanded", String(open))
    toggle.setAttribute(
      "aria-label",
      open ? "关闭 TabKeep 快捷操作" : "打开 TabKeep 快捷操作"
    )
    if (open) {
      updateMenuPosition()
      void refreshVideoTranslationState()
      shadow.querySelector<HTMLButtonElement>(".action:not(:disabled)")?.focus()
    } else if (focusToggle) {
      toggle.focus()
    }
  }

  void chrome.storage.local.get(FLOATING_POSITION_KEY).then((values) => {
    const saved = values[FLOATING_POSITION_KEY] as
      | { x?: number; y?: number }
      | undefined
    if (typeof saved?.x === "number" && typeof saved?.y === "number") {
      setPosition(saved.x, saved.y)
    } else {
      setPosition(position.x, position.y)
    }
  }).catch(() => setPosition(position.x, position.y))

  toggle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return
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
      setPosition(activePointer.startLeft + dx, activePointer.startTop + dy)
      event.preventDefault()
    }
  }, true)

  window.addEventListener("pointerup", (event) => {
    if (!activePointer || event.pointerId !== activePointer.id) return
    if (didDrag) {
      setPosition(position.x, position.y, true)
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
    if (didDrag) setPosition(position.x, position.y, true)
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

  window.addEventListener("resize", () => {
    setPosition(position.x, position.y, true)
  })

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

  void chrome.runtime
    .sendMessage({ type: "GET_TKTRANSLATOR_STATUS" })
    .then((result) => {
      translationActive =
        result?.status === "translating" || result?.status === "completed"
      setTranslationLabel()
    })
    .catch(() => undefined)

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

  organizeButton.addEventListener("click", () => {
    void runAction(organizeButton, "正在整理标签页…", async () => {
      const result = await chrome.runtime.sendMessage({
        type: "CLASSIFY_AND_GROUP_TABS",
      })
      if (result?.error) throw new Error(result.error)
      if (!result?.result) throw new Error("没有收到整理结果")
      const groups = new Set(
        Object.values(result.result as Record<string, string>).filter(
          (category) => category && category !== "未分类",
        ),
      )
      return groups.size > 0
        ? `标签页已按主题分为 ${groups.size} 组`
        : "当前标签页没有可整理的分类"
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

  const openSaveFlow = (button: HTMLButtonElement, mode: "full" | "summary") => {
    void runAction(button, "正在打开收藏流程…", async () => {
      const result = await chrome.runtime.sendMessage({
        type: "OPEN_TABKEEP_SAVE",
        mode,
      })
      if (!result?.ok) throw new Error(result?.error ?? "无法打开收藏流程")
      return "收藏流程已打开"
    })
  }

  saveFullButton.addEventListener("click", () => openSaveFlow(saveFullButton, "full"))
  saveSummaryButton.addEventListener("click", () => openSaveFlow(saveSummaryButton, "summary"))

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local" || !changes[FLOATING_POSITION_KEY]?.newValue) return
    const saved = changes[FLOATING_POSITION_KEY].newValue as { x?: number; y?: number }
    if (typeof saved.x === "number" && typeof saved.y === "number") {
      setPosition(saved.x, saved.y)
    }
  })
}

if (document.documentElement) {
  mountFloatingActions()
} else {
  document.addEventListener("DOMContentLoaded", mountFloatingActions, { once: true })
}
