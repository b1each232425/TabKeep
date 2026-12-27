import { memo, useRef, useEffect, useState, type ReactNode } from "react"
import { Check, Copy } from "lucide-react"
import Markdown, { defaultUrlTransform, type Components } from "react-markdown"
import remarkGfm from "remark-gfm"

import { watchStickyImage } from "./stickyImages"

interface StickyMarkdownPreviewProps {
  onEdit?: (content: string) => void
  content: string
  noteId: string
}

export function StickyMarkdownPreview({ content, noteId, onEdit }: StickyMarkdownPreviewProps) {
  const callback = useRef(onEdit)
  callback.current = onEdit
  return <Preview content={content} noteId={noteId} editable={!!onEdit} callback={callback} />
}

const Preview = memo(function Preview({ content, noteId, editable, callback }: {
  content: string
  noteId: string
  editable: boolean
  callback: { current: StickyMarkdownPreviewProps["onEdit"] }
}) {
  if (!content.trim()) {
    return <div className="tk-sticky-markdown-empty">暂无预览内容</div>
  }

  const lines = content.split("\n")
  const components: Components = {
    pre: ({ children }) => <StickyCodeBlock>{children}</StickyCodeBlock>,
    a: ({ href, children }) => (
      <a href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    ),
    img: ({ src, alt }) => <StickyMarkdownImage key={src} noteId={noteId} src={src} alt={alt} />,
    li: ({ node, children, className }) => {
      const index = (node?.position?.start.line ?? 0) - 1
      const task = className?.includes("task-list-item") && lines[index]?.match(/^(\s*(?:[-+*]|\d+[.)])\s+\[)([ xX])\]/)
      if (!task) return <li className={className}>{children}</li>
      return <li className={className} data-done={task[2] !== " "}>
        <input type="checkbox" checked={task[2] !== " "} disabled={!editable} aria-label={lines[index].slice(task[0].length).trim() || "待办"}
          onChange={() => {
            const updated = lines.slice()
            updated[index] = task[1] + (task[2] === " " ? "x" : " ") + "]" + lines[index].slice(task[0].length)
            callback.current?.(updated.join("\n"))
          }} />{children}
      </li>
    },
    input: () => null,
  }

  return (
    <div className="tk-sticky-markdown-preview">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={components}
        urlTransform={(url) =>
          url.startsWith("sticky-asset://") ? url : defaultUrlTransform(url)
        }>
        {content}
      </Markdown>
    </div>
  )
})

function StickyCodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false)
  const text = extractText(children).replace(/\n$/, "")

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div className="tk-sticky-code-block">
      <pre>{children}</pre>
      <button
        type="button"
        className="tk-sticky-code-copy"
        title="复制代码"
        aria-label="复制代码"
        onClick={() => void copy()}>
        {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
      </button>
    </div>
  )
}

function StickyMarkdownImage({
  noteId,
  src,
  alt,
}: {
  noteId: string
  src?: string
  alt?: string
}) {
  const [resolvedSrc, setResolvedSrc] = useState(() =>
    src?.startsWith("sticky-asset://") ? "" : src ?? "",
  )
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setFailed(false)
    if (!src?.startsWith("sticky-asset://")) {
      setResolvedSrc(src ?? "")
      return
    }

    setResolvedSrc("")
    return watchStickyImage(noteId, src.slice("sticky-asset://".length), setResolvedSrc, () => setFailed(true))
  }, [noteId, src])

  if (failed) {
    return <span className="tk-sticky-image-error">图片无法显示</span>
  }
  if (!resolvedSrc) {
    return <span className="tk-sticky-image-loading">正在加载图片</span>
  }
  return <img src={resolvedSrc} alt={alt ?? ""} loading="lazy" />
}

function extractText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (!node || typeof node === "boolean") return ""
  if (Array.isArray(node)) return node.map(extractText).join("")
  if (typeof node === "object" && "props" in node) {
    return extractText((node as { props?: { children?: ReactNode } }).props?.children)
  }
  return ""
}
