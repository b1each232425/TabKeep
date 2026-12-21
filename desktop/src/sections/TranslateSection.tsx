import { useEffect, useState } from "react"
import { getCurrentWindow } from "@tauri-apps/api/window"
import {
  ArrowLeftRight,
  History,
  Clipboard,
  Copy,
  Keyboard,
  Languages,
  Move,
  ScanText,
  Settings2,
} from "lucide-react"

import {
  DEFAULT_SELECTION_TRANSLATE_CONFIG,
  closeRegionBox,
  getSelectionTranslateConfig,
  openRegionBox,
  setSelectionTranslateConfig,
  startOcrRecognize,
  translateText,
  triggerSelectionTranslate,
} from "../api"
import type { SelectionTranslateConfig } from "../types"
import {
  Button,
  ConfirmDialog,
  Switch,
  Notice,
  Tabs,
  PageHeader,
  SelectMenu,
  FormRow,
  Popover,
  SplitPane,
  ResizablePanel,
  Toast,
} from "../components"
import { TranslationConfigPanel } from "./TranslationConfigPanel"
import { OcrComponents } from "./OcrComponents"
import { errorMessage } from "../lib/errors"

export type TranslationEntry = { source: string; result: string; from: string; to: string; model: string }
export function TranslateSection({
  entries,
  onHistory,
}: {
  entries: TranslationEntry[]
  onHistory: React.Dispatch<React.SetStateAction<TranslationEntry[]>>
}) {
  const [tab, setTab] = useState("文本翻译")
  const [clearHistory, setClearHistory] = useState(false)
  const [feedback, setFeedback] = useState("")
  const [sourceText, setSourceText] = useState("")
  const [translatedText, setTranslatedText] = useState("")
  const [sourceLang, setSourceLang] = useState("auto")
  const [targetLang, setTargetLang] = useState("简体中文")
  const [status, setStatus] = useState<string | null>(null)
  const [translating, setTranslating] = useState(false)
  const [ocrBusy, setOcrBusy] = useState(false)
  const [selectionConfig, setSelectionConfigState] = useState<SelectionTranslateConfig>(
    DEFAULT_SELECTION_TRANSLATE_CONFIG,
  )
  const [selectionSaving, setSelectionSaving] = useState(false)
  const [selectionTriggering, setSelectionTriggering] = useState(false)

  const targetOptions = ["简体中文", "English", "日本語", "한국어", "Français", "Deutsch"]
  const targets = targetOptions.map((value) => ({ value, label: value }))
  const sources = [{ value: "auto", label: "自动识别" }, ...targets]
  const canTranslate = sourceText.trim().length > 0 && !translating

  useEffect(() => {
    let cancelled = false
    getSelectionTranslateConfig().then((config) => {
      if (!cancelled) setSelectionConfigState(config)
    }).catch((err) => {
      if (!cancelled) setStatus(`读取划词翻译设置失败: ${errorMessage(err)}`)
    })
    return () => {
      cancelled = true
    }
  }, [])

  const runTranslate = async () => {
    const text = sourceText.trim()
    if (!text || translating) return
    setTranslating(true)
    setStatus(null)
    setTranslatedText("")
    try {
      const result = await translateText(
        {
          text,
          sourceLang,
          targetLang,
        },
        "/input_translate",
      )
      setTranslatedText(result.translatedText)
      setFeedback("翻译完成 · " + result.model)
      onHistory((previous) =>
        [
          {
            source: text,
            result: result.translatedText,
            from: sourceLang,
            to: targetLang,
            model: result.model,
          },
          ...previous,
        ].slice(0, 20),
      )
    } catch (err) {
      setStatus(errorMessage(err))
    } finally {
      setTranslating(false)
    }
  }

  const pasteText = async () => {
    try {
      const text = await navigator.clipboard.readText()
      if (text) {
        setSourceText(text)
        setTranslatedText("")
      }
    } catch (err) {
      setStatus(`读取剪贴板失败: ${errorMessage(err)}`)
    }
  }

  const copyResult = async () => {
    if (!translatedText) return
    try {
      await navigator.clipboard.writeText(translatedText)
      setFeedback("译文已复制")
    } catch (err) {
      setStatus(`复制失败: ${errorMessage(err)}`)
    }
  }

  const swapText = () => {
    if (translatedText) {
      setSourceText(translatedText)
      setTranslatedText(sourceText)
    }
    setSourceLang(targetLang)
    setTargetLang(sourceLang === "auto" ? (targetLang === "English" ? "简体中文" : "English") : sourceLang)
  }

  const saveSelectionTranslateSettings = async (scope: "shortcut" | "languages") => {
    setSelectionSaving(true)
    setStatus(null)
    try {
      const current = await getSelectionTranslateConfig()
      const changes = scope === "shortcut"
        ? { enabled: selectionConfig.enabled }
        : { sourceLang: selectionConfig.sourceLang, targetLang: selectionConfig.targetLang }
      const saved = await setSelectionTranslateConfig({ ...current, ...changes })
      setSelectionConfigState(draft => ({ ...draft, hotkey: saved.hotkey, hotkeyError: saved.hotkeyError }))
      setStatus(saved.hotkeyError ?? "划词翻译设置已保存")
    } catch (err) {
      setStatus(errorMessage(err))
    } finally {
      setSelectionSaving(false)
    }
  }

  const runSelectionTranslateTest = async () => {
    setSelectionTriggering(true)
    setStatus("正在最小化桌面端，1 秒后读取当前应用选中文本")
    try {
      try {
        await getCurrentWindow().minimize()
      } catch {
        // Ignore minimize failures; the global hotkey flow still works.
      }
      await new Promise((resolve) => window.setTimeout(resolve, 1000))
      const result = await triggerSelectionTranslate()
      setStatus(result.ok ? "划词翻译已完成" : result.error ?? "划词翻译未完成")
    } catch (err) {
      setStatus(errorMessage(err))
    } finally {
      setSelectionTriggering(false)
    }
  }

  const runScreenshotOcr = async () => {
    setOcrBusy(true)
    setStatus("请框选要识别的文字")
    try {
      const result = await startOcrRecognize({ screenshot: true })
      setStatus(result.ok ? null : result.error ?? "截图识字未完成")
    } catch (err) {
      setStatus(errorMessage(err))
    } finally {
      setOcrBusy(false)
    }
  }

  const openFixedRegion = async () => {
    setStatus(null)
    try {
      const config = await openRegionBox()
      setStatus(`固定翻译框已打开 · ${config.width}x${config.height} @ ${config.x},${config.y}`)
    } catch (err) {
      setStatus(errorMessage(err))
    }
  }

  const closeFixedRegion = async () => {
    setStatus(null)
    try {
      await closeRegionBox()
      setStatus("固定翻译框已关闭")
    } catch (err) {
      setStatus(errorMessage(err))
    }
  }

  return (
    <div className="space-y-3">
      <PageHeader
        title="翻译"
        actions={
          <>
            <Popover
              label="翻译历史"
              width={340}
              disabled={translating}
              button={
                <>
                  <History size={16} />
                  历史记录
                </>
              }
            >
              {(close) => (
                <>
                  <div className="flex items-center justify-between">
                    <span className="text-xs text-slate-600">本次会话 · 最多 20 条</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={!entries.length}
                      onClick={() => {
                        close()
                        setClearHistory(true)
                      }}
                    >
                      清空
                    </Button>
                  </div>
                  {!entries.length && <p className="p-3 text-sm text-slate-500">暂无翻译记录</p>}
                  {entries.map((item, i) => (
                    <button
                      key={i}
                      className="tk-translation-entry"
                      onClick={() => {
                        setSourceText(item.source)
                        setTranslatedText(item.result)
                        setSourceLang(item.from)
                        setTargetLang(item.to)
                        setTab("文本翻译")
                        setStatus(null)
                        close()
                      }}
                    >
                      <span className="block truncate text-xs text-muted-foreground">
                        {item.model} · {item.to}
                      </span>
                      <span className="block truncate">{item.source}</span>
                      <span className="block truncate text-sky-800">{item.result}</span>
                    </button>
                  ))}
                </>
              )}
            </Popover>
          </>
        }
      />
      <ConfirmDialog
        open={clearHistory}
        title="清空翻译历史？"
        description="本次会话中的历史记录将被清空，当前编辑的原文和译文会保留。"
        confirmLabel="清空历史"
        onCancel={() => setClearHistory(false)}
        onConfirm={() => {
          onHistory([])
          setClearHistory(false)
        }}
      />
      <Toast message={feedback} onClose={() => setFeedback("")} />
      {status && <Notice tone="info">{status}</Notice>}
      <Tabs
        label="翻译功能"
        value={tab}
        onChange={setTab}
        tabs={["文本翻译", "划词翻译", "截图与区域", "翻译服务"].map((label) => ({ label, value: label }))}
      >
        <div hidden={tab !== "文本翻译"} className="space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <SelectMenu
              label="源语言"
              options={sources}
              value={sourceLang}
              onChange={setSourceLang}
              disabled={translating}
            />
            <Button
              variant="ghost"
              aria-label="交换语言和文本"
              title="交换语言和文本"
              onClick={swapText}
              disabled={translating}
            >
              <ArrowLeftRight size={17} />
            </Button>
            <SelectMenu
              label="目标语言"
              options={targets}
              value={targetLang}
              onChange={setTargetLang}
              disabled={translating}
            />
            <Button className="ml-auto" onClick={runTranslate} loading={translating} disabled={!canTranslate}>
              <Languages size={16} />
              翻译
            </Button>
          </div>
          <ResizablePanel
            className="tk-translation-size"
            label="翻译区域高度"
            initial={360}
            min={245}
            max={760}
          >
            <SplitPane
              className="tk-translation-panes"
              label="原文宽度"
              min={32}
              max={68}
              first={
                <section className="tk-panel">
                  <div className="tk-panel-header">
                    <h2 className="tk-panel-title">原文</h2>
                    <Button variant="ghost" size="sm" disabled={translating} onClick={pasteText}>
                      <Clipboard size={15} />
                      粘贴
                    </Button>
                  </div>
                  <textarea
                    className="tk-textarea"
                    aria-label="原文"
                    readOnly={translating}
                    value={sourceText}
                    onChange={(e) => setSourceText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.ctrlKey && e.key === "Enter" && !e.nativeEvent.isComposing) {
                        e.preventDefault()
                        void runTranslate()
                      }
                    }}
                    placeholder="输入或粘贴要翻译的文本，按 Ctrl + Enter 翻译"
                  />
                  <div className="tk-command-bar text-xs text-muted-foreground">
                    <span>{sourceText.length} 字符</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={translating || (!sourceText && !translatedText)}
                      onClick={() => {
                        setSourceText("")
                        setTranslatedText("")
                        setStatus(null)
                      }}
                    >
                      清空
                    </Button>
                  </div>
                </section>
              }
            >
              <section className="tk-panel">
                <div className="tk-panel-header">
                  <h2 className="tk-panel-title">译文</h2>
                  <Button variant="ghost" size="sm" disabled={!translatedText} onClick={copyResult}>
                    <Copy size={15} />
                    复制译文
                  </Button>
                </div>
                <textarea
                  className="tk-textarea"
                  aria-label="译文"
                  readOnly={translating}
                  value={translatedText}
                  onChange={(e) => setTranslatedText(e.target.value)}
                  placeholder={translating ? "正在生成译文…" : "译文会显示在这里"}
                />
                <div className="tk-command-bar text-xs text-muted-foreground">
                  <span>{translatedText.length} 字符</span>
                </div>
              </section>
            </SplitPane>
          </ResizablePanel>
        </div>
        <div hidden={tab !== "划词翻译"}>
          <section className="tk-panel">
            <div className="tk-panel-header">
              <div>
                <h2 className="tk-panel-title">划词翻译</h2>
                <p className="text-xs text-muted-foreground">
                  在任意应用中选中文字，按 {selectionConfig.hotkey} 直接翻译
                </p>
              </div>
            </div>
            <div className="tk-panel-body space-y-4">
              <div className="tk-form-grid">
                <FormRow label="源语言">
                  <SelectMenu
                    label="划词源语言"
                    options={sources}
                    value={selectionConfig.sourceLang}
                    onChange={(sourceLang) => setSelectionConfigState({ ...selectionConfig, sourceLang })}
                  />
                </FormRow>
                <FormRow label="目标语言">
                  <SelectMenu
                    label="划词目标语言"
                    options={targets}
                    value={selectionConfig.targetLang}
                    onChange={(targetLang) => setSelectionConfigState({ ...selectionConfig, targetLang })}
                  />
                </FormRow>
              </div>
            </div>
            <div className="tk-command-bar">
              <Button onClick={() => saveSelectionTranslateSettings("languages")} disabled={selectionSaving}>
                <Settings2 className="h-4 w-4" />
                {selectionSaving ? "保存中..." : "保存语言设置"}
              </Button>
              <Button variant="secondary" onClick={runSelectionTranslateTest} disabled={selectionTriggering}>
                <Keyboard className={`h-4 w-4 ${selectionTriggering ? "animate-pulse" : ""}`} />
                {selectionTriggering ? "读取中..." : "手动测试"}
              </Button>
            </div>
          </section>
        </div>
        <div hidden={tab !== "截图与区域"} className="space-y-4">
          <section className="tk-panel divide-y divide-slate-200">
            <div className="flex flex-wrap items-center justify-between gap-4 p-4">
              <div className="flex items-center gap-3">
                <ScanText aria-hidden className="h-5 w-5 shrink-0 text-sky-700" />
                <div>
                  <h2 className="tk-panel-title">截图识字</h2>
                  <p className="mt-1 text-xs text-muted-foreground">框选屏幕上的文字，识别后可复制或翻译</p>
                </div>
              </div>
              <Button onClick={runScreenshotOcr} disabled={ocrBusy}>
                {ocrBusy ? "识别中…" : "开始截图"}
              </Button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-4 p-4">
              <div className="flex items-center gap-3">
                <Move aria-hidden className="h-5 w-5 shrink-0 text-sky-700" />
                <div>
                  <h2 className="tk-panel-title">固定区域翻译</h2>
                  <p className="mt-1 text-xs text-muted-foreground">固定屏幕范围，翻译字幕或漫画对白</p>
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button variant="secondary" onClick={closeFixedRegion}>关闭翻译框</Button>
                <Button onClick={openFixedRegion}>打开翻译框</Button>
              </div>
            </div>
          </section>

          <section className="tk-panel space-y-3 p-4">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <Keyboard aria-hidden className="h-5 w-5 shrink-0 text-sky-700" />
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="tk-panel-title">划词翻译快捷键</h2>
                    <kbd className="tk-badge">{selectionConfig.hotkey}</kbd>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">在任意应用中选中文字后，按快捷键翻译</p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-4">
                <Switch
                  label="全局启用"
                  checked={selectionConfig.enabled}
                  disabled={selectionSaving}
                  onChange={(enabled) => setSelectionConfigState({ ...selectionConfig, enabled })}
                />
                <Button variant="secondary" onClick={() => saveSelectionTranslateSettings("shortcut")} disabled={selectionSaving}>
                  {selectionSaving ? "保存中…" : "保存设置"}
                </Button>
              </div>
            </div>
            {selectionConfig.hotkeyError && <Notice tone="warning">{selectionConfig.hotkeyError}</Notice>}
          </section>

          {tab === "截图与区域" && <OcrComponents />}
        </div>
        <div hidden={tab !== "翻译服务"} className="space-y-3">
          <TranslationConfigPanel />
        </div>
      </Tabs>
    </div>
  )
}
