import { useEffect, useId, useRef, useState } from "react"
import { AppWindow, Bookmark, ChevronDown, ChevronRight, FileText, History, Newspaper, PanelsTopLeft, Search } from "lucide-react"
import { backendRequest, openExternalTarget } from "../api/client"
import { Button, Dialog, Notice, SegmentedControl } from "../components"
import { createSearch, parseSearch, scopes, type Result } from "./globalSearchData"

const icons = { 标签: PanelsTopLeft, 工作空间: AppWindow, 笔记: FileText, 历史: History, 资讯: Newspaper, 稍后再看: Bookmark }

function highlight(text: string, q: string) {
  if (!q) return text
  const pattern = q.split(/\s+/).map(term => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")
  return text.split(new RegExp("(" + pattern + ")", "ig")).map((part, i) =>
    i % 2 ? <mark key={i} className="rounded bg-amber-100 text-inherit">{part}</mark> : part)
}

export function GlobalSearch({ onClose, onWorkspace, initialInput = "" }: { initialInput?: string; onClose: () => void; onWorkspace: (id: string) => void }) {
  const [search] = useState(createSearch)
  const [input, setInput] = useState(initialInput)
  const [index, setIndex] = useState(0)
  const [results, setResults] = useState<Awaited<ReturnType<typeof search>>>()
  const [error, setError] = useState("")
  const [opening, setOpening] = useState(false)
  const [note, setNote] = useState<{ title: string; content: string }>()
  const field = useRef<HTMLInputElement>(null)
  const list = useId()
  const { scope, q } = parseSearch(input)
  const needsQuery = !q && (scope === "笔记" || scope === "资讯")
  const [expanded, setExpanded] = useState<Result>()
  const items = (results?.items ?? []).flatMap(r => r === expanded ? [r, ...r.children ?? []] : [r])
  function toggle(item: Result) {
    setIndex(results?.items.indexOf(item) ?? 0)
    setExpanded(expanded === item ? undefined : item)
  }

  function edit(value: string) {
    if (value === input) return
    setInput(value)
    setExpanded(undefined)
    setResults(undefined)
    setIndex(0)
    setError("")
  }

  useEffect(() => {
    let active = true
    const timer = window.setTimeout(async () => {
      const next = await search(scope, q)
      if (active) setResults(next)
    }, q ? 220 : 0)
    return () => { active = false; window.clearTimeout(timer) }
  }, [input, scope, q, search])

  useEffect(() => {
    document.getElementById(list + index)?.scrollIntoView({ block: "nearest" })
  }, [index, list, results, note])

  async function open(item: Result) {
    if (opening) return
    setOpening(true)
    setError("")
    try {
      if (item.source === "笔记") {
        const data = await backendRequest<{ content: string }>("GET", "/knowledge/page/note/" + encodeURIComponent(item.id))
        setNote({ title: item.label, content: data.content })
        return
      }
      if (item.source === "工作空间") onWorkspace(item.id)
      else if (item.source === "标签") {
        const { client, id, url } = item.tab
        const reply = await backendRequest<{ ok?: boolean; error?: string }>("POST",
          "/tab-groups/tools/" + encodeURIComponent(client), { action: "focus-tab", ids: [id], urls: [url] })
        if (!reply.ok) throw new Error(reply.error === "未知操作" ? "请更新浏览器扩展后再切换标签。" : reply.error || "无法切换到该标签。")
      } else if ("url" in item) await openExternalTarget(item.url)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : "打开失败，请重新搜索。")
    } finally {
      setOpening(false)
      field.current?.focus()
    }
  }

  if (note) return (
    <Dialog open title="笔记内容" onClose={() => setNote(undefined)}
      footer={<Button variant="secondary" onClick={() => setNote(undefined)}>返回搜索</Button>}>
      <h3 className="mb-3 break-words font-semibold">{note.title}</h3>
      <p className="whitespace-pre-wrap break-words text-sm leading-6">{note.content}</p>
    </Dialog>
  )

  return (
    <Dialog open title="全局搜索" onClose={onClose} busy={opening} className="tk-command-dialog tk-global-search"
      footer={<span className="text-xs text-slate-500">{results && results.items.length + " 条　"}↑ ↓ 选择　→ 展开　← 收起　Enter 打开　Esc 关闭</span>}>
      <label className="tk-command-input">
        <Search size={17} />
        <input ref={field} role="combobox" data-initial-focus aria-label="全局搜索" autoComplete="off"
          aria-expanded="true" aria-controls={list} aria-activedescendant={items.length ? list + index : undefined}
          placeholder="输入关键词，或用 @历史 MySQL 限定范围" maxLength={120}
          value={input} readOnly={opening} onChange={e => edit(e.target.value)}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || !items.length) return
            if (e.key === "ArrowRight" && e.currentTarget.selectionStart === input.length && items[index].children?.length && expanded !== items[index]) {
              e.preventDefault()
              toggle(items[index])
            }
            if (e.key === "ArrowLeft" && expanded) {
              e.preventDefault()
              toggle(expanded)
            }
            if (e.key === "Enter") { e.preventDefault(); void open(items[index]) }
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault()
              setIndex((index + items.length + (e.key === "ArrowDown" ? 1 : -1)) % items.length)
            }
          }} />
      </label>
      <div className="px-4 pt-3">
        <SegmentedControl label="搜索范围" disabled={opening} value={scope}
          options={scopes.map(value => ({ label: value, value }))}
          onChange={value => {
            edit(value === "全部" ? q : "@" + value + " " + q)
            field.current?.focus()
          }} />
      </div>
      {error && <Notice tone="error">{error}</Notice>}
      {!!results?.errors.length && <p role="status" className="px-4 pt-2 text-xs text-amber-700">{results.errors.join("、")}暂时无法读取</p>}
      <div role="listbox" aria-label="搜索结果" id={list} className="tk-command-options">
        {items.map((item, i) => {
          const Icon = icons[item.source]
          const child = expanded?.children?.includes(item)
          const chapters = item.children?.filter(r => r.chapter).length || 0
          const label = child && item.chapter ? item.chapter : item.label
          const details = child ? [item.source, item.visits && item.visits + " 次", item.detail].filter(Boolean).join(" · ")
            : item.badges || item.source
          const sibling = child && item.source === "笔记" ? expanded?.children?.filter(r => r.source === "笔记") : undefined
          return <div key={i} role="option" id={list + i} aria-selected={index === i}
            onMouseMove={() => setIndex(i)} onMouseDown={e => e.preventDefault()} onClick={() => void open(item)}>
            <Icon size={17} className={child ? "ml-6 shrink-0" : "shrink-0"} />
            <span className="min-w-0 flex-1">
              <span className="block truncate" title={label}>{highlight(label, q)}</span>
              <span className="block truncate text-xs text-slate-500">
                {sibling && sibling.length > 1 && "版本 " + (sibling.indexOf(item) + 1) + " · "}
                {!child && item.detail + " · "}{details}
              </span>
            </span>
            {!!item.children?.length && <button type="button" tabIndex={-1} aria-expanded={item === expanded}
              className="flex shrink-0 items-center gap-1 rounded px-2 py-1 text-xs text-blue-700 hover:bg-blue-100"
              onClick={e => { e.stopPropagation(); toggle(item) }}>
              {item === expanded ? "收起" : chapters ? chapters + " 个章节" : item.children.length + " 条来源"}
              {item === expanded ? <ChevronDown size={14}/> : <ChevronRight size={14}/>}
            </button>}
          </div>
        })}
      </div>
      {!items.length && <p role="status" className="px-4 py-6 text-center text-sm text-slate-500">
        {needsQuery ? "输入关键词搜索本机" + scope : !results ? "正在搜索…" : q ? "没有找到匹配的内容" : "暂无可显示的内容"}
      </p>}
    </Dialog>
  )
}
