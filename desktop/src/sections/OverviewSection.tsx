import { useEffect, useMemo, useState } from "react"
import {
  BookOpen,
  FileText,
  KeyRound,
  ListChecks,
  Monitor,
  PanelsTopLeft,
  RefreshCw,
  RotateCcw,
  Server,
} from "lucide-react"
import type { LucideIcon } from "lucide-react"

import type { DesktopStatus, TabData, TabGroupColor, TabGroupStyleOptions } from "../types"
import {
  DEFAULT_SUMMARY_TEMPLATE,
  getSummaryTemplate,
  saveSummaryTemplate,
} from "../api"
import type { SummaryIntent, SummarySection, SummaryTemplateOptions } from "../api"
import { groupTabsByDomain } from "../utils"
import { Button, Checkbox, Notice, StatusCard } from "../components/primitives"

const TAB_GROUP_STYLE_KEY = "tabkeep.desktop.tabGroupStyle"
const COLORS: TabGroupColor[] = [
  "grey",
  "blue",
  "red",
  "yellow",
  "green",
  "pink",
  "purple",
  "cyan",
  "orange",
]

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
  options: Pick<
    SummaryTemplateOptions,
    "length" | "include_sections" | "preserve_technical_details"
  >
}> = [
  {
    id: "overview",
    title: "快速浏览",
    description: "用较短篇幅了解主题和结论。",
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
    description: "整理核心内容、原文依据和注意事项。",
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
    description: "突出前置条件、步骤和关键技术细节。",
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

export function OverviewSection({
  tabs,
  backendReady,
  desktopStatus,
  connectionError,
  onRefresh,
  refreshing,
}: {
  tabs: TabData[]
  backendReady: boolean | null
  desktopStatus: DesktopStatus | null
  connectionError: string | null
  onRefresh: () => Promise<void>
  refreshing: boolean
}) {
  const groupedTabs = useMemo(() => groupTabsByDomain(tabs), [tabs])
  const groupableCount = groupedTabs.reduce(
    (sum, group) => sum + (group.tabs.length >= 2 ? group.tabs.length : 0),
    0,
  )
  const [style, setStyle] = useState<TabGroupStyleOptions>(() => loadTabGroupStyle())
  const [saved, setSaved] = useState(false)
  const [summaryTemplate, setSummaryTemplate] = useState<SummaryTemplateOptions>(
    DEFAULT_SUMMARY_TEMPLATE,
  )
  const [summaryTemplateLoading, setSummaryTemplateLoading] = useState(true)
  const [summaryTemplateSaving, setSummaryTemplateSaving] = useState(false)
  const [summaryTemplateSaved, setSummaryTemplateSaved] = useState(false)
  const [summaryTemplateError, setSummaryTemplateError] = useState<string | null>(null)
  const selectedIntent = SUMMARY_INTENTS.find((intent) => intent.id === summaryTemplate.intent)
  const selectedIntentCustomized =
    selectedIntent !== undefined && !matchesSummaryIntentOptions(summaryTemplate, selectedIntent)

  useEffect(() => {
    let cancelled = false
    getSummaryTemplate()
      .then(({ template }) => {
        if (!cancelled) setSummaryTemplate(template)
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

  const saveStyle = () => {
    localStorage.setItem(TAB_GROUP_STYLE_KEY, JSON.stringify(style))
    setSaved(true)
    window.setTimeout(() => setSaved(false), 1500)
  }

  const updateSummaryTemplate = (patch: Partial<SummaryTemplateOptions>) => {
    setSummaryTemplate((current) => ({ ...current, ...patch }))
    setSummaryTemplateSaved(false)
  }

  const updateSummarySection = (section: SummarySection, enabled: boolean) => {
    const includeSections = new Set(summaryTemplate.include_sections)
    if (enabled) includeSections.add(section)
    else includeSections.delete(section)
    updateSummaryTemplate({ include_sections: [...includeSections] })
  }

  const saveTemplate = async () => {
    setSummaryTemplateSaving(true)
    setSummaryTemplateError(null)
    try {
      const result = await saveSummaryTemplate({
        ...summaryTemplate,
        output_template: summaryTemplate.output_template.slice(0, 8000),
      })
      setSummaryTemplate(result.template)
      setSummaryTemplateSaved(true)
      window.setTimeout(() => setSummaryTemplateSaved(false), 1800)
    } catch (error) {
      setSummaryTemplateError(error instanceof Error ? error.message : String(error))
    } finally {
      setSummaryTemplateSaving(false)
    }
  }

  return (
    <div className="space-y-5">
      <header className="tk-topbar">
        <div>
          <h1 className="tk-page-title">概览</h1>
          <p className="tk-page-subtitle">今日概况</p>
        </div>
        <Button variant="secondary" onClick={onRefresh} disabled={refreshing}>
          <RefreshCw className={`h-4 w-4 ${refreshing ? "animate-spin" : ""}`} />
          刷新
        </Button>
      </header>

      <section className="tk-status-grid">
        <StatusCard
          icon={<Monitor className="h-4 w-4" />}
          title="桌面端"
          value={desktopStatus?.ok ? "在线" : "未就绪"}
          tone={desktopStatus?.ok ? "success" : "warning"}
          detail={desktopStatus?.version ? `v${desktopStatus.version}` : "等待状态"}
        />
        <StatusCard
          icon={<Server className="h-4 w-4" />}
          title="后端连接"
          value={backendReady === null ? "检查中" : backendReady ? "已连接" : "未连接"}
          tone={backendReady ? "success" : backendReady === false ? "error" : "warning"}
          detail={backendReady ? "服务正常" : "等待连接"}
        />
        <StatusCard
          icon={<KeyRound className="h-4 w-4" />}
          title="扩展连接"
          value={desktopStatus?.token_cached ? "凭据已获取" : "等待扩展"}
          tone={desktopStatus?.token_cached ? "success" : "warning"}
          detail="自动连接"
        />
        <StatusCard
          icon={<PanelsTopLeft className="h-4 w-4" />}
          title="标签页"
          value={`${tabs.length} 个`}
          tone="neutral"
          detail={groupableCount > 0 ? `${groupableCount} 个可分组` : "暂无可分组标签"}
        />
      </section>

      {connectionError && <Notice tone="warning">{connectionError}</Notice>}

      <section className="tk-panel">
        <div className="tk-panel-header">
          <div>
            <h2 className="tk-panel-title">网页摘要模板</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              设置浏览器扩展保存摘要时的默认方式
            </p>
          </div>
          {summaryTemplateSaved && <span className="tk-badge">已保存</span>}
        </div>
        <div className="tk-panel-body space-y-4">
          {summaryTemplateError && <Notice tone="warning">{summaryTemplateError}</Notice>}
          {summaryTemplateLoading && (
            <p className="text-sm text-muted-foreground">正在读取摘要设置…</p>
          )}
          <fieldset
            className="space-y-4 border-0 p-0"
            disabled={summaryTemplateLoading || summaryTemplateSaving}>
            <fieldset className="space-y-2 border-0 p-0">
              <legend className="tk-label mb-2">选择摘要方式</legend>
              <div className="grid gap-3 md:grid-cols-3">
                {SUMMARY_INTENTS.map((intent) => {
                  const Icon = intent.icon
                  const selected = summaryTemplate.intent === intent.id
                  return (
                    <label key={intent.id} className="block cursor-pointer">
                      <input
                        className="peer sr-only"
                        type="radio"
                        name="summary-intent"
                        value={intent.id}
                        checked={selected}
                        onChange={() =>
                          updateSummaryTemplate({ intent: intent.id, ...intent.options })
                        }
                      />
                      <span
                        className={`flex min-h-28 gap-3 rounded-lg border p-4 transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-sky-500 ${
                          selected
                            ? "border-sky-300 bg-sky-50"
                            : "border-border hover:border-sky-200 hover:bg-slate-50"
                        }`}>
                        <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-sky-100 bg-white text-sky-700">
                          <Icon className="h-4 w-4" />
                        </span>
                        <span className="min-w-0">
                          <span className="block font-medium text-foreground">
                            {intent.title}
                          </span>
                          <span className="mt-1 block text-xs leading-5 text-muted-foreground">
                            {intent.description}
                          </span>
                          {selected && (
                            <span className="mt-2 block text-xs font-medium text-sky-700">
                              {selectedIntentCustomized ? "已自定义" : "当前方式"}
                            </span>
                          )}
                        </span>
                      </span>
                    </label>
                  )
                })}
              </div>
            </fieldset>

            <details className="rounded-lg border border-border">
              <summary className="cursor-pointer px-4 py-3 text-sm font-medium text-foreground">
                高级设置
                <span className="ml-2 text-xs font-normal text-muted-foreground">
                  语言、长度、摘要内容和输出格式
                </span>
              </summary>
              <div className="space-y-4 border-t border-border p-4">
                <div className="grid gap-4 md:grid-cols-2">
                  <label className="tk-field">
                    <span className="tk-label">摘要长度</span>
                    <select
                      className="tk-select"
                      value={summaryTemplate.length}
                      onChange={(event) =>
                        updateSummaryTemplate({
                          length: event.target.value as SummaryTemplateOptions["length"],
                        })
                      }>
                      <option value="short">简洁</option>
                      <option value="standard">标准</option>
                      <option value="detailed">详细</option>
                    </select>
                  </label>
                  <label className="tk-field">
                    <span className="tk-label">输出语言</span>
                    <select
                      className="tk-select"
                      value={summaryTemplate.language}
                      onChange={(event) =>
                        updateSummaryTemplate({
                          language: event.target.value as SummaryTemplateOptions["language"],
                        })
                      }>
                      <option value="zh-CN">中文</option>
                      <option value="en">英文</option>
                    </select>
                  </label>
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

                <div className="tk-field">
                  <label className="tk-label" htmlFor="summary-output-template">
                    Markdown 输出模板
                  </label>
                  <p className="text-xs leading-5 text-muted-foreground">
                    调整摘要保存后的标题、章节顺序和排版。模板只负责格式，摘要内容仍由上面的选项决定。
                  </p>
                  <textarea
                    id="summary-output-template"
                    className="tk-textarea min-h-80 resize-y font-mono text-xs leading-6"
                    maxLength={8000}
                    spellCheck={false}
                    value={summaryTemplate.output_template}
                    onChange={(event) =>
                      updateSummaryTemplate({ output_template: event.target.value })
                    }
                    aria-describedby="summary-template-help"
                  />
                  <span className="text-right text-xs text-muted-foreground">
                    {summaryTemplate.output_template.length} / 8000
                  </span>
                  <details id="summary-template-help" className="rounded-md border border-border px-3 py-2">
                    <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
                      查看可用变量与语法
                    </summary>
                    <div className="mt-3 space-y-3 text-xs leading-5 text-muted-foreground">
                      <p>
                        变量用双大括号插入。常用变量：<code>{"{{title}}"}</code> 标题、
                        <code>{"{{url}}"}</code> 链接、<code>{"{{domain}}"}</code> 域名、
                        <code>{"{{date}}"}</code> 日期、<code>{"{{problem}}"}</code> 主题、
                        <code>{"{{summary}}"}</code> 摘要。
                      </p>
                      <p>
                        可选章节有 <code>key_excerpts</code>、<code>reusable_points</code>、
                        <code>limitations</code>、<code>review_questions</code>、<code>images</code>；
                        对应的 <code>_markdown</code> 变量会预先排好引用或列表格式。也可使用对应的
                        <code>_heading</code> 变量插入章节名称。
                      </p>
                      <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs">{`{% if key_excerpts %}
## {{key_excerpts_heading}}
{{key_excerpts_markdown}}
{% endif %}

{% for item in reusable_points %}
- {{item}}
{% endfor %}`}</pre>
                      <p>支持变量、if/else 条件和 for 循环；不执行 JavaScript。</p>
                    </div>
                  </details>
                </div>
              </div>
            </details>
          </fieldset>
        </div>
        <div className="tk-command-bar">
          <Button
            onClick={() => void saveTemplate()}
            disabled={summaryTemplateLoading || summaryTemplateSaving}>
            {summaryTemplateSaving ? "保存中…" : summaryTemplateSaved ? "已保存" : "保存模板"}
          </Button>
          <Button
            variant="ghost"
            disabled={summaryTemplateLoading || summaryTemplateSaving}
            onClick={() => {
              setSummaryTemplate(DEFAULT_SUMMARY_TEMPLATE)
              setSummaryTemplateSaved(false)
              setSummaryTemplateError(null)
            }}>
            <RotateCcw className="h-4 w-4" />
            恢复默认
          </Button>
        </div>
      </section>

      <section className="tk-panel">
        <div className="tk-panel-header">
          <div>
            <h2 className="tk-panel-title">标签分组样式</h2>
          </div>
          <span className="tk-badge">{saved ? "已保存" : "本地"}</span>
        </div>
        <div className="tk-panel-body space-y-4">
          <div className="tk-form-grid">
            <label className="tk-field">
              <span className="tk-label">颜色模式</span>
              <select
                className="tk-select"
                value={style.colorMode}
                onChange={(event) =>
                  setStyle({
                    ...style,
                    colorMode: event.target.value as TabGroupStyleOptions["colorMode"],
                  })
                }>
                <option value="random">按域名随机</option>
                <option value="uniform">统一颜色</option>
              </select>
            </label>

            {style.colorMode === "uniform" && (
              <label className="tk-field">
                <span className="tk-label">统一颜色</span>
                <select
                  className="tk-select"
                  value={style.uniformColor}
                  onChange={(event) =>
                    setStyle({ ...style, uniformColor: event.target.value as TabGroupColor })
                  }>
                  {COLORS.map((color) => (
                    <option key={color} value={color}>
                      {COLOR_LABEL[color]}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          <div className="grid gap-2">
            <Checkbox
              label="使用域名作为分组标题"
              checked={style.useDomainAsTitle}
              onChange={(checked) => setStyle({ ...style, useDomainAsTitle: checked })}
            />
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

      <section className="tk-panel">
        <div className="tk-panel-header">
          <h2 className="tk-panel-title">域名分布</h2>
          <span className="tk-badge">{groupedTabs.length} 组</span>
        </div>
        <div className="tk-panel-body">
          {groupedTabs.length === 0 ? (
            <p className="text-sm text-muted-foreground">暂无标签页数据</p>
          ) : (
            <div className="grid gap-2">
              {groupedTabs.map((group) => (
                <div
                  key={group.domain}
                  className="flex items-center gap-3 rounded-md border border-border px-3 py-2 text-sm">
                  <span className="min-w-0 flex-1 truncate">{group.domain}</span>
                  <span className="text-xs text-muted-foreground">
                    {group.count} 个{group.tabs.length >= 2 ? " · 可分组" : ""}
                  </span>
                </div>
              ))}
            </div>
          )}
          {groupableCount > 0 && (
            <p className="mt-3 text-xs text-muted-foreground">当前可分组标签：{groupableCount} 个</p>
          )}
        </div>
      </section>
    </div>
  )
}

function loadTabGroupStyle(): TabGroupStyleOptions {
  try {
    const stored = localStorage.getItem(TAB_GROUP_STYLE_KEY)
    if (!stored) return DEFAULT_STYLE
    return { ...DEFAULT_STYLE, ...JSON.parse(stored) }
  } catch {
    return DEFAULT_STYLE
  }
}
