import { useEffect, useRef, useState } from "react"
import { BookOpenText, Check, Languages, NotebookPen, X } from "lucide-react"
import { NewsApiError, request } from "./api"
import "./articleTools.css"

type ArticleProps = {
  itemId: string
  translated?: string | null
  comparing: boolean
  onCompare: (text: string) => void
}
type SelectionInfo = { text: string; top: number; left: number; above: boolean }
type NoteResult = { created: boolean; hasContent: boolean }

function useTextTool(action: "translate" | "explain") {
  const [text, setText] = useState("")
  const [error, setError] = useState("")
  const [pending, setPending] = useState(false)
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [])

  async function run(body: { itemId: string } | { text: string }) {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    setPending(true)
    setError("")
    try {
      const result = await request<{ text: string }>("POST", "/news/article-tools/" + action, body, {
        signal: controller.signal,
      })
      if (!controller.signal.aborted) setText(result.text)
    } catch (reason) {
      if (!controller.signal.aborted) {
        setError(reason instanceof NewsApiError ? reason.message : "请求失败，请稍后重试。")
      }
    } finally {
      if (active.current === controller) {
        active.current = null
        setPending(false)
      }
    }
  }
  return { text, error, pending, run }
}

function SelectionExplanation({ selection, close }: { selection: SelectionInfo; close: () => void }) {
  const { text, pending, error, run } = useTextTool("explain")
  const tooLong = Array.from(selection.text).length > 1000
  return (
    <div className={"article-explain" + (selection.above ? " is-above" : "")}
      style={{ top: selection.top, left: selection.left }} role="group" aria-label="划词解释"
      onMouseDown={event => {
        if ((event.target as Element).closest("button")) event.preventDefault()
      }}>
      <div className="article-explain-head">
        {text ? <strong>划词解释</strong> : tooLong ? <span>请选择 1000 字以内的文字</span> :
          <button type="button" disabled={pending} onClick={() => void run({ text: selection.text })}>
            <BookOpenText size={15} />
            {pending ? "正在解释…" : error ? "重试" : "用模型解释选中文字"}
          </button>}
        <button type="button" aria-label="关闭划词解释" onClick={close}><X size={15} /></button>
      </div>
      {error && <span role="alert">{error}</span>}
      {text && <div role="status">{text}</div>}
    </div>
  )
}

export function ArticleTools({ itemId, translated, comparing, onCompare }: ArticleProps) {
  const root = useRef<HTMLDivElement>(null)
  const [selection, setSelection] = useState<SelectionInfo | null>(null)
  const [showTranslation, setShowTranslation] = useState(false)
  const translation = useTextTool("translate")

  useEffect(() => {
    const tools = root.current
    const article = tools?.closest(".reader-detail-article")
    if (!tools || !article) return
    const close = () => setSelection(null)
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") close()
    }
    function onPointer(event: PointerEvent) {
      if (!(event.target as Element).closest(".article-explain")) close()
    }
    // 只记录同一段正文、标题或译文内的选区，划词本身不发起请求。
    const onSelection = () => {
      const current = window.getSelection()
      if (!current?.rangeCount || current.isCollapsed) {
        if (!document.activeElement?.closest(".article-explain")) close()
        return
      }
      const range = current.getRangeAt(0)
      const node = range.commonAncestorContainer
      const element = node instanceof Element ? node : node.parentElement
      const area = element?.closest(
        "h2, .reader-item-content, .reader-agent-summary, .article-translation",
      )
      if (!area || !article.contains(area)) {
        if (!element?.closest(".article-explain")) close()
        return
      }
      const text = current.toString().trim()
      if (!text) return
      const rect = range.getBoundingClientRect()
      const origin = tools.getBoundingClientRect()
      const panel = article.closest(".reader-detail-panel")?.getBoundingClientRect()
      const bottom = Math.min(window.innerHeight, panel?.bottom ?? window.innerHeight)
      const top = Math.max(0, panel?.top ?? 0)
      const above = rect.bottom + 200 > bottom && rect.top > top + 200
      const anchor = above ? rect.top - 6 : Math.min(rect.bottom + 6, Math.max(top, bottom - 200))
      setSelection({
        text, above,
        top: anchor - origin.top,
        left: Math.max(0, Math.min(rect.left - origin.left, origin.width - 320)),
      })
    }
    // 尺寸变化与选区更新可能出现在同一帧。只重新定位仍打开的面板。
    const reposition = () => {
      if (tools.querySelector(".article-explain")) onSelection()
    }
    document.addEventListener("selectionchange", onSelection)
    document.addEventListener("pointerdown", onPointer)
    document.addEventListener("keydown", onKey)
    window.addEventListener("resize", reposition)
    return () => {
      document.removeEventListener("selectionchange", onSelection)
      document.removeEventListener("pointerdown", onPointer)
      document.removeEventListener("keydown", onKey)
      window.removeEventListener("resize", reposition)
    }
  }, [])

  return (
    <div ref={root} className="article-tools">
      <div className="article-tool-row">
        {!translated && !comparing && <button type="button" disabled={translation.pending}
          aria-expanded={showTranslation && !!translation.text}
          title="正文会发送到已配置的翻译服务，未配置时使用已启用的大模型"
          onClick={() => {
            setSelection(null)
            if (!translation.text) {
              setShowTranslation(true)
              void translation.run({ itemId })
            } else setShowTranslation(!showTranslation)
          }}>
          <Languages size={15} />
          {translation.pending ? "翻译中…" : translation.error ? "重新翻译" :
            translation.text ? (showTranslation ? "收起译文" : "显示译文") : "翻译正文"}
        </button>}
        {(translated || translation.text) && <button type="button" aria-pressed={comparing}
          onClick={() => {
            setShowTranslation(false)
            onCompare(comparing ? "" : translated || translation.text)
          }}><Languages size={15} />{comparing ? "退出对照" : "双语对照"}</button>}
        <span>选中文字可用模型解释</span>
      </div>
      {translation.error && <span role="alert">{translation.error}</span>}
      {showTranslation && translation.text && <section className="article-translation" aria-label="中文译文">
        <strong>中文译文</strong>
        <div role="status">{translation.text}</div>
      </section>}
      {selection && <SelectionExplanation key={selection.text} selection={selection} close={() => setSelection(null)} />}
    </div>
  )
}

export function FavoriteToNote({ url }: { url: string }) {
  const [pending, setPending] = useState(false)
  const [result, setResult] = useState<NoteResult>()
  const [error, setError] = useState("")
  async function save() {
    setPending(true)
    setError("")
    try {
      setResult(await request<NoteResult>("POST", "/news/article-tools/note", { url }))
    } catch (reason) {
      setError(reason instanceof NewsApiError ? reason.message : "保存失败，请稍后重试。")
    } finally {
      setPending(false)
    }
  }
  const label = result
    ? !result.created ? "知识库已有此笔记" : result.hasContent ? "已存为笔记" : "已存为链接笔记"
    : pending ? "保存中…" : "存为知识库笔记"
  return (
    <div className="favorite-to-note">
      <button type="button" disabled={pending || !!result} onClick={() => void save()}
        title="将已有正文和链接存入知识库，后续处理遵循知识库设置" aria-live="polite">
        {result ? <Check size={15} /> : <NotebookPen size={15} />}{label}
      </button>
      {error && <span role="alert">{error}</span>}
    </div>
  )
}
