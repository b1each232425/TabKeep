import { useRef, useState } from "react"
import Markdown from "react-markdown"
import { Eye, Pencil } from "lucide-react"
import { backendRequest } from "../api/client"
import type { SummarySection, SummaryTemplateOptions } from "../api"
import { Button, Disclosure, Notice } from "../components"

const fields = [
  ["网页标题", "{{title}}"], ["原文链接", "[{{domain}}]({{url}})"], ["收藏日期", "{{date}}"],
  ["主题", "{{problem}}"], ["摘要", "{{summary}}"], ["网址", "{{url}}"], ["域名", "{{domain}}"],
]
const chapters: [SummarySection, string][] = [
  ["key_excerpts", "原文摘录"], ["reusable_points", "可复用做法"], ["limitations", "注意事项"],
  ["review_questions", "复习问题"], ["images", "配图"],
]
const limit = 8000

export function SummaryLayoutEditor({ template, onChange }: {
  template: SummaryTemplateOptions
  onChange: (text: string) => void
}) {
  const editor = useRef<HTMLTextAreaElement>(null)
  const [preview, setPreview] = useState<{ source: SummaryTemplateOptions; markdown: string }>()
  const [error, setError] = useState<{ source: SummaryTemplateOptions; message: string }>()
  const [busy, setBusy] = useState(false)
  const text = template.output_template
  const showing = preview?.source === template

  function insert(snippet: string, block = false) {
    const node = editor.current
    if (!node) return
    const start = node.selectionStart
    const end = node.selectionEnd
    const before = text.slice(0, start)
    const after = text.slice(end)
    const prefix = block && before && !before.endsWith("\n") ? "\n\n" : ""
    const suffix = block && after && !after.startsWith("\n") ? "\n\n" : ""
    const next = before + prefix + snippet + suffix + after
    if (next.length > limit) {
      setError({ source: template, message: "插入后会超过 8000 字，请先删减模板。" })
      return
    }
    onChange(next)
    requestAnimationFrame(() => {
      const pos = start + prefix.length + snippet.length
      node.setSelectionRange(pos, pos)
      node.focus()
    })
  }

  async function showPreview() {
    setBusy(true)
    setError(undefined)
    try {
      const result = await backendRequest<{ markdown: string }>("POST", "/notes/summary-template/preview", template)
      setPreview({ source: template, markdown: result.markdown })
    } catch (err) {
      setError({ source: template, message: err instanceof Error ? err.message : "无法预览，请稍后重试。" })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Disclosure title="自定义 Markdown 排版" className="space-y-3 text-sm">
      <div className="tk-actions-row">
        <p id="summary-template-help" className="text-xs leading-5 text-slate-600">
          {showing ? "这是示例笔记。预览不会调用模型，也不会保存。"
            : "把光标放到要插入的位置，点击下方按钮。选中文字后点击可替换选中内容。"}
        </p>
        <Button size="sm" variant="secondary" disabled={busy}
          onClick={() => showing ? setPreview(undefined) : void showPreview()}>
          {showing ? <Pencil size={15} /> : <Eye size={15} />}
          {showing ? "继续编辑" : busy ? "正在预览…" : "预览示例笔记"}
        </Button>
      </div>
      {showing && (
        <article aria-label="示例笔记" className="max-h-96 space-y-2 overflow-auto break-words rounded-lg border border-border bg-white p-4 leading-6 [&_h1]:text-lg [&_h1]:font-bold [&_h2]:font-semibold [&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_blockquote]:text-slate-500 [&_ul]:list-disc [&_ol]:list-decimal [&_li]:ml-5 [&_pre]:overflow-auto">
          {preview.markdown.trim() ? <Markdown skipHtml components={{
            a: ({ children }) => <span className="text-blue-700 underline">{children}</span>,
            img: ({ alt }) => <span className="text-slate-500">[配图 · {alt}]</span>,
          }}>{preview.markdown}</Markdown> : "没有可显示的内容，请检查模板和已勾选的章节。"}
        </article>
      )}
      <div hidden={showing}>
        <div className="space-y-3">
          <div className="space-y-2 rounded-lg bg-slate-50 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="tk-label w-16">插入字段</span>
              {fields.map(([label, snippet]) => (
                <Button key={label} size="sm" variant="secondary" onClick={() => insert(snippet)}>{label}</Button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="tk-label w-16">插入章节</span>
              {chapters.map(([key, label]) => (
                <Button key={key} size="sm" variant="secondary" disabled={!template.include_sections.includes(key)}
                  onClick={() => insert(`{% if ${key} %}\n## {{${key}_heading}}\n\n{{${key}_markdown}}\n{% endif %}`, true)}>
                  {label}
                </Button>
              ))}
            </div>
            <p className="text-xs leading-5 text-slate-500">章节自带标题，没有内容时自动隐藏。要插入灰色章节，请先在上方「摘要内容」中勾选。</p>
          </div>
          <textarea id="summary-output-template" ref={editor} aria-label="Markdown 输出模板"
            aria-describedby="summary-template-help" spellCheck={false} maxLength={limit}
            className="tk-textarea min-h-56 resize-y font-mono text-xs leading-6"
            value={text} onChange={event => onChange(event.target.value)} />
          <div className="tk-actions-row text-slate-500">
            <span className="text-xs">试试看，把 <code>{"# {{title}}"}</code> 改成 <code>{"# 读书笔记 · {{title}}"}</code>，再点「预览示例笔记」。</span>
            <span className="text-xs">{text.length} / {limit}</span>
          </div>
          {error?.source === template && <Notice tone="warning">{error.message}</Notice>}
          <Disclosure title="进阶用法 · 条件与列表" className="text-xs">
            <div className="mt-2 grid gap-3 sm:grid-cols-2">
              <div>有网址时显示链接，否则显示标题
                <pre className="mt-2 overflow-auto rounded bg-slate-50 p-3">{"{% if url %}\n[{{title}}]({{url}})\n{% else %}\n{{title}}\n{% endif %}"}</pre>
              </div>
              <div>把每条做法变成一个待办事项
                <pre className="mt-2 overflow-auto rounded bg-slate-50 p-3">{"{% for item in reusable_points %}\n- [ ] {{item}}\n{% endfor %}"}</pre>
              </div>
            </div>
          </Disclosure>
        </div>
      </div>
    </Disclosure>
  )
}
