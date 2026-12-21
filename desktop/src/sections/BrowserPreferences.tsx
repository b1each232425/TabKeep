import { useEffect, useState } from "react"
import { BookOpen, FileText, ListChecks, RotateCcw, type LucideIcon } from "lucide-react"
import { SummaryLayoutEditor } from "./SummaryLayoutEditor"
import type { TabGroupColor, TabGroupStyleOptions } from "../types"
import { DEFAULT_SUMMARY_TEMPLATE, getSummaryTemplate, saveSummaryTemplate } from "../api"
import type { SummaryIntent, SummarySection, SummaryTemplateOptions } from "../api"
import { Button, Checkbox, Notice, SelectMenu, ColorPicker, FormRow } from "../components"

const TAB_GROUP_STYLE_KEY = "tabkeep.desktop.tabGroupStyle"
const COLORS: TabGroupColor[] = ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"]

const COLOR_LABEL: Record<TabGroupColor, string> = {
  grey: "灰色",
  blue: "蓝色",
  red: "红色",
  yellow: "黄色",
  green: "绿色",
  pink: "粉色",
  purple: "紫色",
  cyan: "青色",
  orange: "橙色",
}

const DEFAULT_STYLE: TabGroupStyleOptions = {
  colorMode: "random",
  uniformColor: "blue",
  useDomainAsTitle: true,
  collapsedByDefault: false,
}

const SUMMARY_INTENTS: Array<{
  id: SummaryIntent
  title: string
  description: string
  icon: LucideIcon
  options: Pick<SummaryTemplateOptions, "length" | "include_sections" | "preserve_technical_details">
}> = [
  {
    id: "overview",
    title: "快速浏览",
    description: "只看主题和结论，适合新闻。",
    icon: FileText,
    options: {
      length: "short",
      include_sections: [],
      preserve_technical_details: false,
    },
  },
  {
    id: "learning",
    title: "学习笔记",
    description: "提炼观点，保留原文摘录和注意事项。",
    icon: BookOpen,
    options: {
      length: "standard",
      include_sections: ["key_excerpts", "reusable_points", "limitations"],
      preserve_technical_details: true,
    },
  },
  {
    id: "practical",
    title: "实操指南",
    description: "按步骤整理教程，保留命令和关键参数。",
    icon: ListChecks,
    options: {
      length: "detailed",
      include_sections: ["key_excerpts", "reusable_points", "limitations"],
      preserve_technical_details: true,
    },
  },
]

function matchesSummaryIntentOptions(
  template: SummaryTemplateOptions,
  preset: (typeof SUMMARY_INTENTS)[number],
) {
  const currentSections = [...template.include_sections].sort()
  const presetSections = [...preset.options.include_sections].sort()
  return (
    template.length === preset.options.length &&
    template.preserve_technical_details === preset.options.preserve_technical_details &&
    currentSections.length === presetSections.length &&
    currentSections.every((section, index) => section === presetSections[index])
  )
}

export function SummarySettings({ modelReady, onModel }: { modelReady: boolean; onModel: () => void }) {
  const [summaryTemplate, setSummaryTemplate] = useState<SummaryTemplateOptions>(DEFAULT_SUMMARY_TEMPLATE)
  const [summaryTemplateLoading, setSummaryTemplateLoading] = useState(true)
  const [summaryTemplateSaving, setSummaryTemplateSaving] = useState(false)
  const [lastSaved, setLastSaved] = useState(DEFAULT_SUMMARY_TEMPLATE)
  const [dirty, setDirty] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [summaryTemplateError, setSummaryTemplateError] = useState<string | null>(null)
  const selectedIntent = SUMMARY_INTENTS.find((intent) => intent.id === summaryTemplate.intent)
  const selectedIntentCustomized =
    selectedIntent !== undefined && !matchesSummaryIntentOptions(summaryTemplate, selectedIntent)

  useEffect(() => {
    let cancelled = false
    getSummaryTemplate()
      .then(({ template }) => {
        if (!cancelled) {
          setSummaryTemplate(template)
          setLastSaved(template)
          setLoaded(true)
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setSummaryTemplateError(error instanceof Error ? error.message : String(error))
        }
      })
      .finally(() => {
        if (!cancelled) setSummaryTemplateLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const updateSummaryTemplate = (patch: Partial<SummaryTemplateOptions>) => {
    setSummaryTemplate((current) => ({ ...current, ...patch }))
    setDirty(true)
  }

  const updateSummarySection = (section: SummarySection, enabled: boolean) => {
    const includeSections = new Set(summaryTemplate.include_sections)
    if (enabled) includeSections.add(section)
    else includeSections.delete(section)
    updateSummaryTemplate({ include_sections: [...includeSections] })
  }

  const saveTemplate = async (next = summaryTemplate) => {
    setSummaryTemplateSaving(true)
    setSummaryTemplateError(null)
    try {
      const result = await saveSummaryTemplate({
        ...next,
        output_template: next.output_template.slice(0, 8000),
      })
      setSummaryTemplate(result.template)
      setLastSaved(result.template)
      setDirty(false)
    } catch (error) {
      setSummaryTemplateError(error instanceof Error ? error.message : String(error))
    } finally {
      setSummaryTemplateSaving(false)
    }
  }


  return (
    <section className="tk-panel">
      <div className="tk-panel-header">
        <h2 className="tk-panel-title">网页摘要</h2>
        <span role="status" className="text-xs text-slate-600">
          {summaryTemplateSaving
            ? "保存中…"
            : dirty
              ? "有未保存的修改"
              : loaded
                ? selectedIntentCustomized ? "已自定义" : ""
                : ""}
        </span>
      </div>
      <div className="tk-panel-body space-y-3">
        <p className="text-sm leading-6 text-slate-700">
          以下设置用于悬浮球中的「收藏当前页面摘要」。
        </p>
        {loaded && !modelReady && (
          <div className="flex flex-wrap items-center gap-2 text-sm text-amber-800">
            生成摘要需要主模型，收藏全文无需模型。
            <Button variant="secondary" onClick={onModel}>
              配置主模型
            </Button>
          </div>
        )}
        {summaryTemplateError && <Notice tone="warning">{summaryTemplateError}</Notice>}
        {summaryTemplateLoading && <p className="text-sm text-muted-foreground">正在读取摘要设置…</p>}
        <fieldset className="space-y-4 border-0 p-0" disabled={!loaded || summaryTemplateSaving}>
          <fieldset className="space-y-2 border-0 p-0">
            <legend className="tk-label mb-2">
              {dirty ? "先保存或取消自定义修改，再切换方式" : "摘要方式 · 选择后立即生效"}
            </legend>
            <div className="tk-summary-choices">
              {SUMMARY_INTENTS.map((intent) => {
                const Icon = intent.icon
                const selected = summaryTemplate.intent === intent.id
                return (
                  <label key={intent.id} className="block cursor-pointer">
                    <input
                      className="peer sr-only"
                      type="radio"
                      name="summary-intent"
                      disabled={dirty}
                      value={intent.id}
                      checked={selected}
                      onChange={() =>
                        void saveTemplate({ ...summaryTemplate, intent: intent.id, ...intent.options })
                      }
                    />
                    <span
                      className={`flex h-full gap-3 rounded-lg border p-3 peer-disabled:cursor-not-allowed transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-sky-500 ${
                        selected
                          ? "border-sky-300 bg-sky-50"
                          : "border-border hover:border-sky-200 hover:bg-slate-50"
                      }`}
                    >
                      <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-sky-100 bg-white text-sky-700">
                        <Icon className="h-4 w-4" />
                      </span>
                      <span className="min-w-0">
                        <span className="block font-medium text-foreground">{intent.title}</span>
                        <span className="mt-1 block text-xs leading-5 text-muted-foreground">
                          {intent.description}
                        </span>
                      </span>
                    </span>
                  </label>
                )
              })}
            </div>
          </fieldset>

          <details className="rounded-lg border border-border">
            <summary className="cursor-pointer px-4 py-3 text-sm font-medium text-foreground">
              自定义摘要
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                语言、长度、摘要内容和输出格式
              </span>
            </summary>
            <div className="space-y-4 border-t border-border p-4">
              <div className="grid gap-4 md:grid-cols-2">
                <FormRow label="摘要长度">
                  <SelectMenu<SummaryTemplateOptions["length"]>
                    label="摘要长度"
                    value={summaryTemplate.length}
                    onChange={(length) => updateSummaryTemplate({ length })}
                    options={[
                      { value: "short", label: "简洁" },
                      { value: "standard", label: "标准" },
                      { value: "detailed", label: "详细" },
                    ]}
                  />
                </FormRow>
                <FormRow label="输出语言">
                  <SelectMenu<SummaryTemplateOptions["language"]>
                    label="输出语言"
                    value={summaryTemplate.language}
                    onChange={(language) => updateSummaryTemplate({ language })}
                    options={[
                      { value: "zh-CN", label: "中文" },
                      { value: "en", label: "英文" },
                    ]}
                  />
                </FormRow>
              </div>

              <fieldset className="space-y-2 border-0 p-0">
                <legend className="tk-label mb-2">摘要内容</legend>
                <div className="grid gap-2 md:grid-cols-2">
                  <Checkbox
                    label="关键原文摘录"
                    checked={summaryTemplate.include_sections.includes("key_excerpts")}
                    onChange={(checked) => updateSummarySection("key_excerpts", checked)}
                  />
                  <Checkbox
                    label="适用场景与可复用做法"
                    checked={summaryTemplate.include_sections.includes("reusable_points")}
                    onChange={(checked) => updateSummarySection("reusable_points", checked)}
                  />
                  <Checkbox
                    label="局限与注意事项"
                    checked={summaryTemplate.include_sections.includes("limitations")}
                    onChange={(checked) => updateSummarySection("limitations", checked)}
                  />
                  <Checkbox
                    label="复习问题"
                    checked={summaryTemplate.include_sections.includes("review_questions")}
                    onChange={(checked) => updateSummarySection("review_questions", checked)}
                  />
                  <Checkbox
                    label="保留重要配图"
                    checked={summaryTemplate.include_sections.includes("images")}
                    onChange={(checked) => updateSummarySection("images", checked)}
                  />
                </div>
              </fieldset>

              <Checkbox
                label="保留代码、命令和关键参数"
                checked={summaryTemplate.preserve_technical_details}
                onChange={(checked) =>
                  updateSummaryTemplate({
                    preserve_technical_details: checked,
                  })
                }
              />

              <SummaryLayoutEditor template={summaryTemplate}
                onChange={output_template => updateSummaryTemplate({ output_template })} />
              <Button
                variant="ghost"
                onClick={() => {
                  updateSummaryTemplate(DEFAULT_SUMMARY_TEMPLATE)
                  setSummaryTemplateError(null)
                }}
              >
                <RotateCcw className="h-4 w-4" />
                恢复默认
              </Button>
            </div>
          </details>
        </fieldset>
      </div>
      {dirty && (
        <div className="tk-command-bar">
          <Button onClick={() => void saveTemplate()} disabled={summaryTemplateSaving}>
            {summaryTemplateSaving ? "保存中…" : "保存自定义摘要"}
          </Button>
          <Button
            variant="ghost"
            disabled={summaryTemplateSaving}
            onClick={() => {
              setSummaryTemplate(lastSaved)
              setDirty(false)
              setSummaryTemplateError(null)
            }}
          >
            取消修改
          </Button>
        </div>
      )}
    </section>
  )
}

export function GroupStyleSettings() {
  const [style, setStyle] = useState<TabGroupStyleOptions>(() => loadTabGroupStyle())
  const [saved, setSaved] = useState(false)
  const saveStyle = () => {
    localStorage.setItem(TAB_GROUP_STYLE_KEY, JSON.stringify(style))
    setSaved(true)
    window.setTimeout(() => setSaved(false), 1500)
  }

  return (
    <section className="tk-panel">
      <div className="tk-panel-header">
        <div>
          <h2 className="tk-panel-title">标签分组样式</h2>
        </div>
        <span className="text-xs text-slate-500">应用分组预览时生效</span>
      </div>
      <div className="tk-panel-body space-y-4">
        <div className="tk-form-grid">
          <FormRow label="颜色模式">
            <SelectMenu<TabGroupStyleOptions["colorMode"]>
              label="颜色模式"
              value={style.colorMode}
              onChange={(colorMode) => setStyle({ ...style, colorMode })}
              options={[
                { value: "random", label: "自动分配颜色" },
                { value: "uniform", label: "统一颜色" },
              ]}
            />
          </FormRow>
          {style.colorMode === "uniform" && (
            <FormRow label="统一颜色">
              <ColorPicker
                label="统一颜色"
                value={style.uniformColor}
                onChange={(uniformColor) => setStyle({ ...style, uniformColor })}
                options={COLORS.map((value, i) => ({
                  value,
                  label: COLOR_LABEL[value],
                  color: [
                    "#8793a0",
                    "#4185db",
                    "#d24b47",
                    "#f5c243",
                    "#269261",
                    "#dc76a0",
                    "#9569cb",
                    "#2ab0b8",
                    "#ee883a",
                  ][i],
                }))}
              />
            </FormRow>
          )}
        </div>

        <div className="grid gap-2">
          <Checkbox
            label="默认折叠分组"
            checked={style.collapsedByDefault}
            onChange={(checked) => setStyle({ ...style, collapsedByDefault: checked })}
          />
        </div>
      </div>
      <div className="tk-command-bar">
        <Button onClick={saveStyle}>{saved ? "已保存" : "保存设置"}</Button>
        <Button variant="ghost" onClick={() => setStyle(DEFAULT_STYLE)}>
          <RotateCcw className="h-4 w-4" />
          重置
        </Button>
      </div>
    </section>
  )
}

export function loadTabGroupStyle(): TabGroupStyleOptions {
  try {
    const stored = localStorage.getItem(TAB_GROUP_STYLE_KEY)
    if (!stored) return DEFAULT_STYLE
    return { ...DEFAULT_STYLE, ...JSON.parse(stored) }
  } catch {
    return DEFAULT_STYLE
  }
}
