import { createMangaMonitor, regionNotice } from "../lib/mangaMonitor"
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { MouseEvent } from "react"
import { emit, listen } from "@tauri-apps/api/event"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { Clipboard, Copy, Keyboard, Languages, MousePointer2, Move, X } from "lucide-react"
import { buildInlineTextRegions, comicTokens, dialogueLines, sizeRestoredTitles, wordColumns } from "../lib/regionLayout"
import { backendRequest } from "../api/client"
import { OcrComponents } from "./OcrComponents"
import { Dialog } from "../components/overlays"

import {
  DEFAULT_REGION_BOX_CONFIG,
  cancelScreenSelection,
  closeRegionBox,
  finishScreenSelection,
  getLatestOcrResult,
  getLatestSelectionTranslateResult,
  regionFrameKey,
  getRegionBoxConfig,
  runRegionMonitorOcr,
  runRegionTranslate,
  setRegionBoxConfig,
  setRegionBoxPassthrough,
  translateRegionLiveText,
  translateText,
} from "../api"
import type {
  OcrFlowResult,
  RegionBoxConfig,
  SelectionTranslateResult,
} from "../types"
import { Button, Notice } from "../components/primitives"
import { errorMessage } from "../lib/errors"
import { formatTranslationForPanel } from "../lib/ocr"
import tabkeepIcon from "../assets/tabkeep-icon.png"

type ResizeDirection =
  | "East"
  | "North"
  | "NorthEast"
  | "NorthWest"
  | "South"
  | "SouthEast"
  | "SouthWest"
  | "West"

const PANEL_RESIZE_HANDLES: {
  direction: ResizeDirection
  className: string
  label: string
}[] = [
  { direction: "North", className: "tk-region-panel-resize-n", label: "上" },
  { direction: "South", className: "tk-region-panel-resize-s", label: "下" },
  { direction: "West", className: "tk-region-panel-resize-w", label: "左" },
  { direction: "East", className: "tk-region-panel-resize-e", label: "右" },
  { direction: "NorthWest", className: "tk-region-panel-resize-nw", label: "左上" },
  { direction: "NorthEast", className: "tk-region-panel-resize-ne", label: "右上" },
  { direction: "SouthWest", className: "tk-region-panel-resize-sw", label: "左下" },
  { direction: "SouthEast", className: "tk-region-panel-resize-se", label: "右下" },
]

export function CaptureOverlay() {
  const [drag, setDrag] = useState<{
    startX: number
    startY: number
    currentX: number
    currentY: number
  } | null>(null)
  const [notice, setNotice] = useState("拖拽框选区域，Esc 取消")
  const finishingRef = useRef(false)

  useEffect(() => {
    const previousHtmlBg = document.documentElement.style.background
    const previousBodyBg = document.body.style.background
    document.documentElement.style.background = "transparent"
    document.body.style.background = "transparent"

    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !finishingRef.current) {
        finishingRef.current = true
        cancelScreenSelection().catch((err) => {
          finishingRef.current = false
          setNotice(`取消截图失败：${errorMessage(err)}，请再按 Esc 重试`)
        })
      }
    }
    window.addEventListener("keydown", handleKey)
    return () => {
      window.removeEventListener("keydown", handleKey)
      document.documentElement.style.background = previousHtmlBg
      document.body.style.background = previousBodyBg
    }
  }, [])

  const selection = useMemo(() => {
    if (!drag) return null
    const x = Math.min(drag.startX, drag.currentX)
    const y = Math.min(drag.startY, drag.currentY)
    const width = Math.abs(drag.currentX - drag.startX)
    const height = Math.abs(drag.currentY - drag.startY)
    return { x, y, width, height }
  }, [drag])

  const finish = async () => {
    if (!selection || finishingRef.current) return
    if (selection.width < 8 || selection.height < 8) {
      setNotice("选区太小，请重新框选")
      setDrag(null)
      return
    }
    finishingRef.current = true
    setNotice("正在识别...")
    try {
      await finishScreenSelection({
        ...selection,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      })
    } catch (err) {
      finishingRef.current = false
      setNotice(errorMessage(err))
    }
  }

  return (
    <div
      className="tk-capture-root"
      onMouseDown={(event) => {
        if (event.button !== 0 || finishingRef.current) return
        setDrag({
          startX: event.clientX,
          startY: event.clientY,
          currentX: event.clientX,
          currentY: event.clientY,
        })
      }}
      onMouseMove={(event) => {
        if (!drag || finishingRef.current) return
        setDrag({
          ...drag,
          currentX: event.clientX,
          currentY: event.clientY,
        })
      }}
      onMouseUp={finish}>
      <div className="tk-capture-hint">{notice}</div>
      {selection && (
        <div
          className="tk-capture-selection"
          style={{
            left: selection.x,
            top: selection.y,
            width: selection.width,
            height: selection.height,
          }}
        />
      )}
    </div>
  )
}

function useResultCopy(result: OcrFlowResult | SelectionTranslateResult | null, setNotice: (text: string) => void) {
  const attempt = useRef(0)
  // 复制完成时窗口可能已显示另一张截图或另一条译文。
  useLayoutEffect(() => () => { attempt.current += 1 }, [result])
  return async (value?: string | null) => {
    if (!value) return
    const id = ++attempt.current
    try {
      await navigator.clipboard.writeText(value)
      if (id === attempt.current) setNotice("已复制")
    } catch (err) {
      if (id === attempt.current) setNotice(`复制失败：${errorMessage(err)}`)
    }
  }
}

function useWindowResult<T extends OcrFlowResult | SelectionTranslateResult>(
  eventName: string,
  getLatest: () => Promise<T | null>,
) {
  const [result, setResult] = useState<T | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    let unlisten: (() => void) | undefined
    let disposed = false
    let received = false
    const display = (value: T | null) => {
      setResult(value)
      setNotice(value?.message ?? null)
    }
    // 先订阅再读取快照。读取期间收到的新事件优先，避免旧进度覆盖已完成的结果。
    listen<T | null>(eventName, (event) => {
      if (disposed) return
      received = true
      display(event.payload)
    }).then(async (stop) => {
      if (disposed) return stop()
      unlisten = stop
      if (received) return
      const initial = await getLatest()
      if (!disposed && !received) display(initial)
    }).catch((err) => {
      if (!disposed && !received) setNotice(errorMessage(err))
    })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [eventName, getLatest])

  const copy = useResultCopy(result, setNotice)
  return { result, setResult, notice, setNotice, copy }
}

export function OcrResultWindow() {
  const { result, setResult, notice, setNotice, copy } = useWindowResult("ocr-result-updated", getLatestOcrResult)

  const translateRecognized = async () => {
    if (!result?.text || result.phase === "translate") return
    const pending = { ...result, error: null, model: null, message: null, phase: "translate" as const }
    setResult(pending)
    setNotice(null)
    try {
      const { translatedText, model } = await translateText(
        { text: result.text, sourceLang: "auto", targetLang: "简体中文" },
        "/input_translate",
      )
      if (!translatedText?.trim()) throw new Error("未收到译文，请重试")
      setResult(current => current === pending ? { ...pending, ok: true, phase: "done", translatedText, model } : current)
    } catch (err) {
      setResult(current => current === pending ? { ...pending, ok: false, phase: "error", error: errorMessage(err) } : current)
    }
  }

  const providerLabel = result?.ocrEngine || "PP-OCRv6"
  const install = result?.phase === "install-manga" ? "manga" : result?.phase === "install-paddle" ? "paddle" : null

  return (
    <div className="tk-result-shell">
      <header className="tk-result-header">
        <div>
          <h1 className="tk-page-title">OCR 结果</h1>
          <p className="tk-page-subtitle">{result ? providerLabel : "等待截图结果"}</p>
        </div>
        {result && (
          <span className={`tk-badge ${result.ok ? "tk-badge-success" : "tk-badge-warning"}`}>
            {install ? "等待安装" : result.phase === "ocr" ? "识别中" : result.phase === "translate" ? "翻译中" : result.ok ? "完成" : "需处理"}
          </span>
        )}
      </header>

      {notice && <Notice tone="neutral">{notice}</Notice>}
      {result?.error && !result.text && <Notice tone="warning">{result.error}</Notice>}
      {install && <OcrComponents key={install} only={install} />}

      {result?.imageDataUrl && (
        <section className="tk-result-image-wrap">
          <img className="tk-result-image" src={result.imageDataUrl} alt="OCR selection" />
        </section>
      )}

      {!install && result?.phase !== "ocr" && <section className="tk-panel">
        <div className="tk-panel-header">
          <h2 className="tk-panel-title">识别文本</h2>
          <div className="flex items-center gap-2">
            {result?.text && !result.translatedText && (
              <button className="tk-icon-button" onClick={translateRecognized}
                disabled={result.phase === "translate"} title="翻译为简体中文" aria-label="翻译为简体中文">
                <Languages className="h-4 w-4" />
              </button>
            )}
            <button className="tk-icon-button" disabled={!result?.text} onClick={() => copy(result?.text)} title="复制识别文本">
              <Copy className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="tk-panel-body">
          <pre className="tk-result-text">{result?.text || "暂无识别文本"}</pre>
        </div>
      </section>}

      {(result?.translatedText || result?.model || result?.phase === "translate" || (result?.error && result?.text)) && (
        <section className="tk-panel">
          <div className="tk-panel-header">
            <h2 className="tk-panel-title">译文{result.model ? ` · ${result.model}` : ""}</h2>
            <button
              className="tk-icon-button"
              disabled={!result.translatedText}
              onClick={() => copy(result.translatedText)}
              title="复制译文">
              <Copy className="h-4 w-4" />
            </button>
          </div>
          <div className="tk-panel-body">
            <pre
              className={`tk-result-text tk-result-translation ${
                result.error && !result.translatedText ? "tk-region-result-error" : ""
              }`}>
              {result.translatedText ||
                (result.phase === "translate"
                  ? "正在翻译..."
                  : result.error
                    ? `翻译失败: ${result.error}`
                    : "暂无译文")}
            </pre>
          </div>
        </section>
      )}
    </div>
  )
}

function Dialogue({ text, width, fontSize, erase }: ReturnType<typeof buildInlineTextRegions>[number]) {
  const available = width - (erase ? 2 : 10)
  const lines = dialogueLines(text, Math.floor(available / fontSize))
  if (lines) return <span style={{ width: available }}>{lines.map((line, i) => {
    const units = Array.from(line).reduce((sum, c) => sum + (c === "." ? 0.32 : 1), 0)
    const scale = Math.min(1, available / (units * fontSize))
    return <span key={i} className="block whitespace-nowrap" style={{
      width: `${100 / scale}%`, transformOrigin: "left", transform: `scaleX(${scale})`, textAlign: "center",
    }}>{line}</span>
  })}</span>
  return <span>{comicTokens(text).map((token, i) =>
    /^[a-zA-Z]/.test(token) && wordColumns(token) * fontSize <= available
      ? <span key={i} className="inline-block whitespace-nowrap font-mono">{token}</span>
      : token
  )}</span>
}

function subscribeRegionWindow(
  configRef: { current: RegionBoxConfig },
  setConfig: (config: RegionBoxConfig) => void,
  syncGeometry: () => void,
  showResult: (result: OcrFlowResult | null) => void,
  showError?: (message: string) => void,
) {
  const win = getCurrentWindow()
  const initial = configRef.current
  const stops: (() => void)[] = []
  let disposed = false
  let movedBeforeReady = false
  const report = (err: unknown) => { if (!disposed) showError?.(errorMessage(err)) }
  const track = async (subscription: Promise<() => void>) => {
    const stop = await subscription
    // 开发环境重新挂载或窗口快速关闭时，注册可能晚于清理完成。
    if (disposed) stop()
    else stops.push(stop)
  }
  const geometry = () => {
    if (disposed) return
    if (configRef.current === initial) movedBeforeReady = true
    else syncGeometry()
  }
  const apply = (value: RegionBoxConfig) => {
    if (disposed) return
    configRef.current = value
    setConfig(value)
    if (movedBeforeReady) syncGeometry()
    movedBeforeReady = false
  }

  void track(listen<RegionBoxConfig>("region-config-updated", event => apply(event.payload)))
    .catch(report).then(async () => {
      if (disposed || configRef.current !== initial) return
      const value = await getRegionBoxConfig()
      if (configRef.current === initial) apply(value)
    }).catch(report)
  void track(win.onMoved(geometry)).catch(report)
  void track(win.onResized(geometry)).catch(report)
  void track(listen<OcrFlowResult | null>("region-result-updated", event => {
    if (!disposed) showResult(event.payload)
  })).catch(report)
  return () => {
    disposed = true
    stops.forEach(stop => stop())
  }
}

export function RegionBoxWindow() {
  const [repairs, setRepairs] = useState<Record<string, string>>({})
  const [original, setOriginal] = useState(false)
  useEffect(() => {
    const subscription = listen<boolean>("region-original", e => setOriginal(e.payload))
    return () => { void subscription.then(off => off()) }
  }, [])
  const [config, setConfig] = useState<RegionBoxConfig>(DEFAULT_REGION_BOX_CONFIG)
  const [result, setResult] = useState<OcrFlowResult | null>(null)
  const configRef = useRef(config)

  useEffect(() => {
    const previousHtmlBg = document.documentElement.style.background
    const previousBodyBg = document.body.style.background
    const root = document.getElementById("root")
    document.documentElement.style.background = "transparent"
    document.body.style.background = "transparent"
    document.documentElement.classList.add("tk-region-window-root")
    document.body.classList.add("tk-region-window-root")
    root?.classList.add("tk-region-window-root")

    const currentWindow = getCurrentWindow()
    let timer: number | undefined
    let disposed = false

    const syncGeometry = () => {
      if (timer) window.clearTimeout(timer)
      timer = window.setTimeout(async () => {
        try {
          const [position, size] = await Promise.all([
            currentWindow.outerPosition(),
            currentWindow.innerSize(),
          ])
          const current = configRef.current
          if (disposed || (current.x === position.x && current.y === position.y &&
              current.width === size.width && current.height === size.height)) return
          const next = await setRegionBoxConfig({
            ...current,
            x: position.x,
            y: position.y,
            width: size.width,
            height: size.height,
          })
          if (disposed || configRef.current !== current) return
          configRef.current = next
          setConfig(next)
        } catch {
          // Window move/resize events can fire while the window is being closed.
        }
      }, 140)
    }

    const unsubscribe = subscribeRegionWindow(configRef, setConfig, syncGeometry, value => {
      setRepairs({})
      setResult(value)
    })
    return () => {
      disposed = true
      if (timer) window.clearTimeout(timer)
      unsubscribe()
      document.documentElement.style.background = previousHtmlBg
      document.body.style.background = previousBodyBg
      document.documentElement.classList.remove("tk-region-window-root")
      document.body.classList.remove("tk-region-window-root")
      root?.classList.remove("tk-region-window-root")
    }
  }, [])

  const startDrag = async () => {
    if (config.passThrough) return
    try {
      await getCurrentWindow().startDragging()
    } catch {
      // Native dragging can be rejected if the pointer is already released.
    }
  }

  const startResize = async (direction: ResizeDirection) => {
    if (config.passThrough) return
    try {
      await getCurrentWindow().startResizeDragging(direction)
    } catch {
      // Same as dragging: a missed native resize is harmless.
    }
  }

  useEffect(() => {
    const ids = result?.translatedRegions?.filter(r => r.translatedText && r.id.startsWith("patch_")).map(r => r.id)
    if (!ids?.length) return
    let active = true
    backendRequest<Record<string, string>>("POST", "/ocr/comic/repairs", ids)
      .then(tiles => { if (active) setRepairs(tiles) })
      .catch(() => { /* Keep the regular translation box when a repair expires. */ })
    return () => { active = false }
  }, [result])

  const inlineTranslation = result?.translatedText
    ? formatTranslationForPanel(result.translatedText)
    : result?.phase === "translate"
      ? "翻译中..."
      : null
  const shouldShowInlineTranslation = Boolean(
    !original && inlineTranslation &&
    (config.translationDisplayMode === "inline" || config.translationDisplayMode === "both")
  )
  const inlineRegions = shouldShowInlineTranslation
    ? buildInlineTextRegions(
        result?.translatedRegions ?? [],
        result?.imageWidth,
        result?.imageHeight,
        window.innerWidth,
        window.innerHeight,
      )
    : []
  const shouldUseRegionOverlay = inlineRegions.length > 0
  if (shouldUseRegionOverlay && result?.imageWidth && result.imageHeight) {
    sizeRestoredTitles(inlineRegions, result.translatedRegions ?? [], repairs,
      window.innerWidth / result.imageWidth, window.innerHeight / result.imageHeight)
  }

  const handles: { direction: ResizeDirection; className: string }[] = [
    { direction: "North", className: "tk-region-handle-n" },
    { direction: "South", className: "tk-region-handle-s" },
    { direction: "West", className: "tk-region-handle-w" },
    { direction: "East", className: "tk-region-handle-e" },
    { direction: "NorthWest", className: "tk-region-handle-nw" },
    { direction: "NorthEast", className: "tk-region-handle-ne" },
    { direction: "SouthWest", className: "tk-region-handle-sw" },
    { direction: "SouthEast", className: "tk-region-handle-se" },
  ]

  const frameStyle = config.passThrough
    ? {
        borderColor: "rgba(52, 211, 153, 0.9)",
        background: "transparent",
        boxShadow:
          "0 0 0 1px rgba(255, 255, 255, 0.38) inset, 0 0 18px rgba(16, 185, 129, 0.26)",
      }
    : {
        borderColor: "rgba(16, 185, 129, 0.98)",
        background: "transparent",
        boxShadow:
          "0 0 0 1px rgba(255, 255, 255, 0.85) inset, 0 0 0 9999px rgba(15, 23, 42, 0.025), 0 10px 28px rgba(15, 23, 42, 0.18)",
      }

  return (
    <div
      className={`tk-region-box ${config.passThrough ? "tk-region-box-passthrough" : ""}`}
      style={frameStyle}>
      {!config.passThrough && <div className="tk-region-drag-surface" onMouseDown={startDrag} />}
      {shouldShowInlineTranslation && shouldUseRegionOverlay && (
        <div className="tk-region-box-translation-layer" aria-live="polite">
          {result?.translatedRegions?.map(({ id, textBounds: b, translatedText }) =>
            translatedText && repairs[id] && result.imageWidth && result.imageHeight ? (
              <img key={id} alt="" className="absolute" src={`data:image/png;base64,${repairs[id]}`}
                style={{ left: `${100 * b.x / result.imageWidth}%`, top: `${100 * b.y / result.imageHeight}%`,
                  width: `${100 * b.width / result.imageWidth}%`, height: `${100 * b.height / result.imageHeight}%` }} />
            ) : null)}
          {inlineRegions.map(item => item.erase && (
            <div key={item.id} aria-hidden="true" className="absolute rounded-[28%] bg-white" style={item.erase} />
          ))}
          {inlineRegions.map((item) => (
            <div
              key={item.id}
              className="tk-region-box-translation-chip"
              data-balloon={item.erase ? "true" : undefined}
              data-repaired={repairs[item.id] ? "true" : undefined}
              style={{
                left: `${item.centerX}px`,
                top: `${item.centerY}px`,
                width: `${item.width}px`,
                height: `${item.minHeight}px`,
                fontSize: `${item.fontSize}px`,
              }}>
                {item.vertical
                  ? <span style={{ writingMode: "vertical-rl", maxHeight: "100%", textOrientation: "upright" }}>{item.text}</span>
                  : <Dialogue {...item} />}
            </div>
          ))}
        </div>
      )}
      {shouldShowInlineTranslation && !shouldUseRegionOverlay && (
        <div className="tk-region-inline-translation" aria-live="polite">
          {inlineTranslation}
        </div>
      )}
      <img className="tk-region-corner-brand" src={tabkeepIcon} alt="" aria-hidden="true" />
      {!config.passThrough &&
        handles.map((handle) => (
          <button
            key={handle.direction}
            className={`tk-region-handle ${handle.className}`}
            onMouseDown={(event) => {
              event.preventDefault()
              event.stopPropagation()
              startResize(handle.direction)
            }}
            title="调整区域"
          />
        ))}
    </div>
  )
}


function normalizeLiveCaption(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim().toLocaleLowerCase()
}

export function RegionPanelWindow() {
  const [result, setResult] = useState<OcrFlowResult | null>(null)
  const [config, setConfig] = useState<RegionBoxConfig>(DEFAULT_REGION_BOX_CONFIG)
  const [mode, setMode] = useState<"normal" | "subtitle" | "manga">("normal")
  const mangaMode = mode === "manga"
  const [setup, setSetup] = useState<"live" | "once" | null>(null)
  const [busy, setBusy] = useState<"translate" | "stopping" | null>(null)
  const actionPending = useRef(false)
  const [liveMonitoring, setLiveMonitoring] = useState(false)
  const retryLive = useRef<(() => void) | null>(null)
  const [canRetry, setCanRetry] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const configRef = useRef(config)
  const liveMonitoringRef = useRef(false)
  const liveGenerationRef = useRef(0)
  const previousPassThroughRef = useRef<boolean | null>(null)
  const lastObservedCaptionRef = useRef("")
  const lastObservedTextRef = useRef("")
  const lastRequestedCaptionRef = useRef("")
  const emptySamplesRef = useRef(0)
  const languageOptions = ["auto", "简体中文", "English", "日本語", "한국어", "Français", "Deutsch"]

  useEffect(() => {
    const previousHtmlBg = document.documentElement.style.background
    const previousBodyBg = document.body.style.background
    const root = document.getElementById("root")
    document.documentElement.style.background = "transparent"
    document.body.style.background = "transparent"
    document.documentElement.classList.add("tk-region-panel-window-root")
    document.body.classList.add("tk-region-panel-window-root")
    root?.classList.add("tk-region-panel-window-root")

    return () => {
      document.documentElement.style.background = previousHtmlBg
      document.body.style.background = previousBodyBg
      document.documentElement.classList.remove("tk-region-panel-window-root")
      document.body.classList.remove("tk-region-panel-window-root")
      root?.classList.remove("tk-region-panel-window-root")
    }
  }, [])

  useEffect(() => {
    let disposed = false
    let geometryTimer: number | undefined
    const currentWindow = getCurrentWindow()

    const syncPanelGeometry = () => {
      if (geometryTimer) window.clearTimeout(geometryTimer)
      geometryTimer = window.setTimeout(async () => {
        try {
          const [position, size] = await Promise.all([
            currentWindow.outerPosition(),
            currentWindow.innerSize(),
          ])
          const current = configRef.current
          if (disposed) return
          if (
            current.panelX === position.x &&
            current.panelY === position.y &&
            current.panelWidth === size.width &&
            current.panelHeight === size.height
          ) {
            return
          }
          const next = await setRegionBoxConfig({
            ...current,
            panelX: position.x,
            panelY: position.y,
            panelWidth: size.width,
            panelHeight: size.height,
          })
          if (disposed || configRef.current !== current) return
          configRef.current = next
          setConfig(next)
        } catch {
          // Resize/move events may fire while the panel is closing.
        }
      }, 140)
    }

    const unsubscribe = subscribeRegionWindow(configRef, setConfig, syncPanelGeometry, value => {
      setResult(value)
      if (value) setNotice(regionNotice(value))
    }, setNotice)
    return () => {
      disposed = true
      if (geometryTimer) window.clearTimeout(geometryTimer)
      unsubscribe()
    }
  }, [])

  const copy = useResultCopy(result, setNotice)

  const close = async () => {
    liveMonitoringRef.current = false
    liveGenerationRef.current += 1
    setLiveMonitoring(false)
    try {
      await closeRegionBox()
    } catch (err) {
      setNotice(errorMessage(err))
    }
  }

  const updateConfig = async (partial: Partial<RegionBoxConfig>) => {
    try {
      const next = await setRegionBoxConfig({ ...configRef.current, ...partial })
      configRef.current = next
      setConfig(next)
    } catch (err) {
      setNotice(errorMessage(err))
    }
  }

  const togglePassthrough = async () => {
    try {
      const next = await setRegionBoxPassthrough(!configRef.current.passThrough)
      configRef.current = next
      setConfig(next)
      setNotice(next.passThrough ? "可以操作框下的页面" : "拖动边框调整区域")
    } catch (err) {
      setNotice(errorMessage(err))
    }
  }

  async function startRegion(action: "live" | "once", installed = false) {
    if (liveMonitoringRef.current || actionPending.current || (setup && !installed)) return
    const generation = liveGenerationRef.current
    actionPending.current = true
    setBusy("translate")
    try {
      if (!installed) {
        const packages = await backendRequest<{ id: string; installed: boolean }[]>("GET", "/ocr/components")
        if (generation !== liveGenerationRef.current) return
        if (!packages.some(p => p.id === (mangaMode ? "manga" : "paddle") && p.installed)) {
          setSetup(action)
          return
        }
      }
      if (action === "live") {
        await startLiveMonitoring(generation)
        return
      }
      setNotice("正在识别并翻译区域...")
      const value = await runRegionTranslate(mangaMode)
      if (generation !== liveGenerationRef.current) return
      setResult(value)
      setNotice(regionNotice(value))
    } catch (err) {
      if (generation === liveGenerationRef.current) setNotice(errorMessage(err))
    } finally {
      actionPending.current = false
      setBusy(null)
    }
  }

  const stopLiveMonitoring = async () => {
    if (!liveMonitoringRef.current || actionPending.current) return
    actionPending.current = true
    setBusy("stopping")
    liveMonitoringRef.current = false
    const generation = ++liveGenerationRef.current
    setLiveMonitoring(false)
    const previousPassThrough = previousPassThroughRef.current
    previousPassThroughRef.current = null
    try {
      if (previousPassThrough !== null) {
        const next = await setRegionBoxPassthrough(previousPassThrough)
        if (generation !== liveGenerationRef.current) return
        configRef.current = next
        setConfig(next)
      }
      setNotice("已停止自动翻译")
    } catch (err) {
      if (generation === liveGenerationRef.current) setNotice(`实时监测已停止，但无法恢复区域控制状态：${errorMessage(err)}`)
    } finally {
      actionPending.current = false
      setBusy(null)
    }
  }

  const startLiveMonitoring = async (generation: number) => {
    const currentConfig = await getRegionBoxConfig()
    if (generation !== liveGenerationRef.current) return
    const next = await setRegionBoxPassthrough(true)
    if (generation !== liveGenerationRef.current) return
    configRef.current = next
    setConfig(next)
    previousPassThroughRef.current = currentConfig.passThrough
    if (result?.translatedText) {
      const clearedResult: OcrFlowResult = {
        ...result,
        translatedText: null,
        translatedRegions: [],
        model: null,
        phase: "ocr",
        message: "实时监测已开启",
      }
      setResult(clearedResult)
      try {
        await emit("region-result-updated", clearedResult)
      } catch {
        // 实时识别仍可运行，结果框更新失败不会影响采样。
      }
      if (generation !== liveGenerationRef.current) return
    }
    lastObservedCaptionRef.current = ""
    lastObservedTextRef.current = ""
    lastRequestedCaptionRef.current = ""
    emptySamplesRef.current = 0
    liveGenerationRef.current += 1
    liveMonitoringRef.current = true
    setLiveMonitoring(true)
    setNotice(mangaMode ? "翻页后请稍停，画面稳定后自动翻译" : "字幕变化后自动翻译")
  }

  useEffect(() => {
    if (!liveMonitoring) return
    let active = true
    let timer: number | undefined
    const generation = liveGenerationRef.current
    const current = () => active && generation === liveGenerationRef.current
    setCanRetry(false)
    if (mangaMode) {
      const monitor = createMangaMonitor({
        current,
        read: regionFrameKey,
        translate: (key, preview) => runRegionTranslate(true, key, preview),
        publish: page => emit("region-result-updated", page),
        notice: setNotice,
        retryable: setCanRetry,
        error: errorMessage,
      })
      retryLive.current = monitor.retry
      const scan = async () => {
        const delay = await monitor.scan()
        if (current()) timer = window.setTimeout(scan, delay)
      }
      void scan()
      return () => {
        active = false
        retryLive.current = null
        window.clearTimeout(timer)
      }
    }
    const cache = new Map<string, OcrFlowResult>()
    const remember = (key: string, value: OcrFlowResult) => {
      if (!value.ok || !value.translatedText || value.translatedRegions?.some(r => !r.translatedText)) return
      cache.set(key, value)
      if (cache.size > 80) cache.delete(cache.keys().next().value!)
    }
    let previous = ""
    // 停止监测时已有请求可能还在执行，不能占用下一次监测的翻译机会。
    let translating = false

    const translateCaption = (fingerprint: string) => {
      if (
        !active ||
        generation !== liveGenerationRef.current ||
        lastObservedCaptionRef.current !== fingerprint ||
        lastRequestedCaptionRef.current === fingerprint ||
        translating
      ) {
        return
      }

      const sourceText = lastObservedTextRef.current
      if (!sourceText) return
      lastRequestedCaptionRef.current = fingerprint
      translating = true
      setCanRetry(false)
      setNotice("正在翻译字幕…")
      void Promise.resolve(cache.get(fingerprint) ?? translateRegionLiveText(sourceText))
        .then(async (translated) => {
          if (!current()) return
          if (!translated.ok || !translated.translatedText?.trim()) {
            throw new Error(translated.error || "未收到译文")
          }
          remember(fingerprint, translated)
          if (lastObservedCaptionRef.current !== fingerprint) return
          lastRequestedCaptionRef.current = fingerprint
          await emit("region-result-updated", translated)
          if (!current() || lastObservedCaptionRef.current !== fingerprint) return
          setResult(translated)
          setNotice("字幕翻译完成")
        })
        .catch((err) => {
          if (current() && lastObservedCaptionRef.current === fingerprint) {
            setCanRetry(true)
            setNotice(`字幕翻译失败：${errorMessage(err)}`)
          }
        })
        .finally(() => {
          translating = false
          const latestCaption = lastObservedCaptionRef.current
          if (
            active &&
            generation === liveGenerationRef.current &&
            latestCaption &&
            latestCaption !== lastRequestedCaptionRef.current
          ) {
            translateCaption(latestCaption)
          }
        })
    }

    retryLive.current = () => {
      if (!current() || translating || !lastObservedCaptionRef.current) return
      lastRequestedCaptionRef.current = ""
      translateCaption(lastObservedCaptionRef.current)
    }

    const poll = async () => {
      let nextDelay = 200
      try {
        const key = await regionFrameKey()
        if (!current() || (key === previous && emptySamplesRef.current !== 1)) return
        const value = await runRegionMonitorOcr()
        previous = key
        if (!active || generation !== liveGenerationRef.current) return

        const caption = value.text.trim()
        const fingerprint = normalizeLiveCaption(caption)
        if (!fingerprint) {
          emptySamplesRef.current += 1
          if (lastObservedCaptionRef.current && emptySamplesRef.current >= 2) {
            setCanRetry(false)
            lastObservedCaptionRef.current = ""
            lastObservedTextRef.current = ""
            lastRequestedCaptionRef.current = ""
            const clearedResult: OcrFlowResult = {
              ...value,
              translatedText: null,
              model: null,
              phase: "ocr",
              message: "正在监测字幕",
            }
            setResult(clearedResult)
            setNotice("正在监测字幕…")
            await emit("region-result-updated", clearedResult)
          }
        } else {
          emptySamplesRef.current = 0
          if (fingerprint !== lastObservedCaptionRef.current) {
            setCanRetry(false)
            lastObservedCaptionRef.current = fingerprint
            lastObservedTextRef.current = caption
            const pendingResult: OcrFlowResult = {
              ...value,
              translatedText: null,
              model: null,
              phase: "ocr",
              message: "检测到字幕文字变化，正在翻译",
            }
            setResult(pendingResult)
            setNotice(pendingResult.message ?? "检测到新字幕")
            await emit("region-result-updated", pendingResult)
            translateCaption(fingerprint)
          }
        }
      } catch (err) {
        if (active && generation === liveGenerationRef.current) {
          setNotice(`实时监测暂不可用：${errorMessage(err)}`)
          nextDelay = 1500
        }
      } finally {
        if (active && generation === liveGenerationRef.current) {
          timer = window.setTimeout(() => void poll(), nextDelay)
        }
      }
    }

    void poll()
    return () => {
      active = false
      retryLive.current = null
      cache.clear()
      lastObservedTextRef.current = ""
      lastObservedCaptionRef.current = ""
      lastRequestedCaptionRef.current = ""
      if (timer) window.clearTimeout(timer)
    }
  }, [liveMonitoring, mangaMode])

  useEffect(() => {
    const restore = () => { void emit("region-original", false) }
    const down = (e: KeyboardEvent) => {
      if (!e.altKey || e.repeat || setup) return
      if (e.code === "KeyO") void emit("region-original", true)
      else if (!busy && e.code === "KeyM" && mode !== "normal") {
        if (liveMonitoring) void stopLiveMonitoring()
        else void startRegion("live")
      } else if (!busy && !liveMonitoring && e.code === "KeyT") void startRegion("once")
      else if (!busy && !liveMonitoring && e.code === "KeyP") void togglePassthrough()
      else if (!busy && !liveMonitoring && e.code === "KeyR" && configRef.current.passThrough) void togglePassthrough()
      else return
      e.preventDefault()
    }
    const up = (e: KeyboardEvent) => { if (e.code === "KeyO" || e.key === "Alt") restore() }
    window.addEventListener("keydown", down)
    window.addEventListener("keyup", up)
    window.addEventListener("blur", restore)
    return () => {
      window.removeEventListener("keydown", down)
      window.removeEventListener("keyup", up)
      window.removeEventListener("blur", restore)
    }
  })

  const startPanelDrag = async (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const target = event.target as HTMLElement
    if (target.closest("button, input, select, textarea, a")) return
    try {
      await getCurrentWindow().startDragging()
    } catch (err) {
      setNotice(errorMessage(err))
    }
  }

  const startPanelResize = async (direction: ResizeDirection) => {
    try {
      await getCurrentWindow().startResizeDragging(direction)
    } catch (err) {
      setNotice(errorMessage(err))
    }
  }

  const translationText =
    result?.translatedText ||
    (result?.error ? `翻译失败: ${result.error}` : "等待译文")
  const formattedTranslationText = result?.translatedText
    ? formatTranslationForPanel(result.translatedText)
    : translationText
  const shouldShowPanelTranslation =
    config.translationDisplayMode === "panel" || config.translationDisplayMode === "both"

  return (
    <div className="tk-region-panel tk-region-translation-panel tk-region-panel-resizable">
      <div
        className="tk-region-panel-toolbar tk-region-panel-dragbar"
        onMouseDown={startPanelDrag}
        title="按住拖动译文窗口">
        <div className="tk-region-result-title-inline">
          <Languages className="h-4 w-4 text-blue-700" />
          <span title="面板快捷键：Alt+T 翻译，Alt+M 自动翻译，Alt+P 穿透，Alt+R 调整区域，按住 Alt+O 看原图">固定区域翻译</span>
        </div>
        {mangaMode && result?.translatedText && config.translationDisplayMode !== "panel" && (
          <button className="px-2 text-xs" title="按住查看原图（Alt+O）"
            onPointerDown={e => {
              e.currentTarget.setPointerCapture(e.pointerId)
              void emit("region-original", true)
            }}
            onLostPointerCapture={() => void emit("region-original", false)}>
            按住看原图
          </button>
        )}
        <button
          className="tk-icon-button"
          onClick={() => copy(result?.translatedText)}
          title="复制译文"
          disabled={!result?.translatedText}>
          <Copy className="h-4 w-4" />
        </button>
        <button className="tk-icon-button" onClick={close} title="关闭固定翻译框">
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="tk-region-panel-controls">
        <select className="tk-select tk-region-select" title="翻译模式" value={mode}
          disabled={liveMonitoring || !!busy}
          onChange={e => {
            setMode(e.target.value as typeof mode)
            setNotice(null)
            void emit("region-result-updated", null)
          }}>
          <option value="normal">普通</option>
          <option value="subtitle">字幕</option>
          <option value="manga">漫画</option>
        </select>
        <select disabled={liveMonitoring || !!busy}
          className="tk-select tk-region-select"
          value={config.sourceLang}
          onChange={(event) => updateConfig({ sourceLang: event.target.value })}
          title="源语言">
          <option value="auto">自动</option>
          {languageOptions
            .filter((lang) => lang !== "auto")
            .map((lang) => (
              <option key={lang} value={lang}>
                {lang}
              </option>
            ))}
        </select>
        <select disabled={liveMonitoring || !!busy}
          className="tk-select tk-region-select"
          value={config.targetLang}
          onChange={(event) => updateConfig({ targetLang: event.target.value })}
          title="目标语言">
          {languageOptions
            .filter((lang) => lang !== "auto")
            .map((lang) => (
              <option key={lang} value={lang}>
                {lang}
              </option>
            ))}
        </select>
        <select disabled={liveMonitoring || !!busy}
          className="tk-select tk-region-select"
          value={config.translationDisplayMode}
          onChange={(event) =>
            updateConfig({
              translationDisplayMode: event.target.value as RegionBoxConfig["translationDisplayMode"],
            })
          }
          title="译文显示方式">
          <option value="both">双显</option>
          <option value="inline">区域内</option>
          <option value="panel">面板</option>
        </select>
        <Button
          className="h-8"
          onClick={liveMonitoring ? () => retryLive.current?.() : () => void startRegion("once")}
          disabled={busy !== null || (liveMonitoring && !canRetry)}>
          <Languages className={`h-4 w-4 ${busy === "translate" ? "animate-pulse" : ""}`} />
          {liveMonitoring && mangaMode ? "重译本页" : liveMonitoring && canRetry ? "重试翻译" : busy === "translate" ? "翻译中" : "翻译"}
        </Button>
        {mode !== "normal" && (
        <Button
          className="h-8"
          variant={liveMonitoring ? "primary" : "ghost"}
          onClick={liveMonitoring ? stopLiveMonitoring : () => void startRegion("live")}
          disabled={busy !== null}
          aria-pressed={liveMonitoring}
          title="内容变化后自动翻译">
          <Languages className={`h-4 w-4 ${liveMonitoring ? "animate-pulse" : ""}`} />
          {liveMonitoring ? "停止监测" : mangaMode ? "翻页自动译" : "实时字幕"}
        </Button>
        )}
        <Button
          className="h-8"
          variant="ghost"
          onClick={togglePassthrough}
          disabled={liveMonitoring || !!busy}>
          <MousePointer2 className="h-4 w-4" />
          {config.passThrough ? "编辑" : "穿透"}
        </Button>
      </div>

      {setup && <Dialog open title="文字识别" onClose={() => setSetup(null)}>
        <OcrComponents only={mangaMode ? "manga" : "paddle"} onReady={() => {
          setSetup(null)
          void startRegion(setup, true)
        }} />
      </Dialog>}
      {mangaMode && <div className="mt-1 text-xs text-slate-600">
        仅将难识别的文字截图发送给已配置的模型校对，校对失败时保留本地识别结果。
      </div>}
      {notice && <div className="tk-region-notice">{notice}</div>}

      {shouldShowPanelTranslation ? (
        <pre
          className={`tk-region-result-text tk-region-result-translation ${
            result && !result.ok && result.error ? "tk-region-result-error" : ""
          }`}>
          {formattedTranslationText}
        </pre>
      ) : (
        <div className="tk-region-inline-only-hint">
          译文显示在框选区域内
        </div>
      )}
      {PANEL_RESIZE_HANDLES.map((handle) => (
        <button
          key={handle.direction}
          type="button"
          className={`tk-region-panel-resize-handle ${handle.className}`}
          onMouseDown={(event) => {
            event.preventDefault()
            event.stopPropagation()
            startPanelResize(handle.direction)
          }}
          title="调整译文框大小"
        />
      ))}
    </div>
  )
}

export function SelectionPanelWindow() {
  const { result, notice, setNotice, copy } = useWindowResult("selection-result-updated", getLatestSelectionTranslateResult)

  useEffect(() => {
    const previousHtmlBg = document.documentElement.style.background
    const previousBodyBg = document.body.style.background
    const root = document.getElementById("root")
    document.documentElement.style.background = "transparent"
    document.body.style.background = "transparent"
    document.documentElement.classList.add("tk-region-panel-window-root")
    document.body.classList.add("tk-region-panel-window-root")
    root?.classList.add("tk-region-panel-window-root")

    return () => {
      document.documentElement.style.background = previousHtmlBg
      document.body.style.background = previousBodyBg
      document.documentElement.classList.remove("tk-region-panel-window-root")
      document.body.classList.remove("tk-region-panel-window-root")
      root?.classList.remove("tk-region-panel-window-root")
    }
  }, [])

  const close = async () => {
    try {
      await getCurrentWindow().hide()
    } catch (err) {
      setNotice(errorMessage(err))
    }
  }

  const startPanelDrag = async (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const target = event.target as HTMLElement
    if (target.closest("button, input, select, textarea, a")) return
    try {
      await getCurrentWindow().startDragging()
    } catch (err) {
      setNotice(errorMessage(err))
    }
  }

  const startPanelResize = async (direction: ResizeDirection) => {
    try {
      await getCurrentWindow().startResizeDragging(direction)
    } catch (err) {
      setNotice(errorMessage(err))
    }
  }

  const translationText = result?.translatedText
    ? formatTranslationForPanel(result.translatedText)
    : result?.phase === "copy"
      ? "正在读取选中文本..."
      : result?.phase === "translate"
        ? "正在翻译..."
        : result?.error
          ? `翻译失败: ${result.error}`
          : "等待划词翻译"

  return (
    <div className="tk-region-panel tk-region-translation-panel tk-region-panel-resizable">
      <div
        className="tk-region-panel-toolbar tk-region-panel-dragbar"
        onMouseDown={startPanelDrag}
        title="按住拖动划词译文窗口">
        <div className="tk-region-result-title-inline">
          <Keyboard className="h-4 w-4 text-blue-700" />
          <span>划词译文{result?.model ? ` · ${result.model}` : ""}</span>
        </div>
        <button
          className="tk-icon-button"
          onClick={() => copy(result?.translatedText)}
          title="复制译文"
          disabled={!result?.translatedText}>
          <Copy className="h-4 w-4" />
        </button>
        <button className="tk-icon-button" onClick={close} title="关闭译文">
          <X className="h-4 w-4" />
        </button>
      </div>

      {notice && <div className="tk-region-notice">{notice}</div>}

      <pre
        className={`tk-region-result-text tk-region-result-translation ${
          result && !result.ok && result.error ? "tk-region-result-error" : ""
        }`}>
        {translationText}
      </pre>
      {PANEL_RESIZE_HANDLES.map((handle) => (
        <button
          key={handle.direction}
          type="button"
          className={`tk-region-panel-resize-handle ${handle.className}`}
          onMouseDown={(event) => {
            event.preventDefault()
            event.stopPropagation()
            startPanelResize(handle.direction)
          }}
          title={`拖动${handle.label}边缘调整大小`}
          aria-label={`拖动${handle.label}边缘调整大小`}
        />
      ))}
    </div>
  )
}
