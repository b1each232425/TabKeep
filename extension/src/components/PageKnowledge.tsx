import { useEffect, useState } from "react"
import { apiFetch } from "../config/api"
import { badgeSetting, pageKnowledge, type Comparison, type Match } from "../services/pageKnowledge"

function NotePreview({ note }: { note: Match }) {
  const [body, setBody] = useState("")
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  async function toggle() {
    if (body) return setBody("")
    setLoading(true)
    setFailed(false)
    try {
      const response = await apiFetch("/knowledge/page/note/" + encodeURIComponent(note.id))
      if (!response.ok) throw new Error()
      setBody((await response.json()).content)
    } catch {
      setFailed(true)
    } finally {
      setLoading(false)
    }
  }
  return <>
    <div className="my-1 max-h-36 overflow-auto whitespace-pre-wrap break-words rounded bg-slate-50 p-2 text-slate-700">
      {body || note.excerpt || "没有可预览的正文"}
    </div>
    <button type="button" className="mr-3 text-blue-700" onClick={toggle} disabled={loading}>
      {loading ? "正在读取…" : body ? "收起正文" : "查看索引全文"}
    </button>
    {failed && <p className="text-slate-600">无法读取笔记，请刷新知识库。</p>}
  </>
}

function Sources({ matches, append }: { matches: Match[]; append?: (path: string) => void }) {
  return <div className="divide-y divide-slate-100">
    {matches.map(m => (
      <details key={m.id} className="py-1">
        <summary className="cursor-pointer break-words leading-5">
          <span className="text-slate-800">{m.title}</span>
          <span className="ml-2 text-slate-500">{m.reason} · {m.source === "siyuan" ? "思源" : m.source === "markdown" ? "Markdown" : "收藏"}</span>
        </summary>
        <NotePreview note={m} />
        {m.url && <a className="mr-3 text-blue-700" href={m.url} target="_blank" rel="noreferrer">打开原网页</a>}
        {append && m.target && <button type="button" className="text-blue-700" onClick={() => append(m.target)}>选择此笔记作为追加目标</button>}
      </details>
    ))}
  </div>
}

function Ask({ title }: { title: string }) {
  const [question, setQuestion] = useState("")
  const [answer, setAnswer] = useState("")
  const [sources, setSources] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  async function ask() {
    setBusy(true)
    setAnswer("")
    setSources([])
    try {
      const res = await apiFetch("/knowledge/ask", {
        method: "POST", body: JSON.stringify({ question: "当前网页标题为「" + title + "」。" + question.trim() })
      })
      const data = await res.json()
      if (!res.ok || !data.ok) throw new Error(data.error || "提问失败，请检查知识库和模型设置")
      setAnswer(data.answer)
      setSources((data.citations ?? []).map((c: { title: string }) => c.title))
    } catch (e) {
      setAnswer(e instanceof Error ? e.message : "提问失败")
    } finally {
      setBusy(false)
    }
  }
  return <details className="mt-1 border-t pt-2">
    <summary className="cursor-pointer text-blue-700">结合知识库提问</summary>
    <p className="my-2 text-slate-500">提问会将网页标题、问题和检索到的笔记片段交给已配置的模型处理。</p>
    <div className="flex gap-2">
      <input aria-label="知识库问题" className="min-w-0 flex-1 rounded border px-2 py-1" value={question}
        onChange={e => setQuestion(e.target.value)} placeholder="我的笔记里有哪些相关实践？" />
      <button className="rounded bg-blue-700 px-2 text-white disabled:opacity-50" disabled={busy || !question.trim()} onClick={ask}>
        {busy ? "查询中…" : "提问"}
      </button>
    </div>
    <p className="my-1 whitespace-pre-wrap break-words">{answer}</p>
    {sources.map((s, i) => <p key={i} className="text-slate-500">来源 {i + 1}　{s}</p>)}
  </details>
}

export function RelatedNotes() {
  const [enabled, setEnabled] = useState<boolean>()
  const [result, setResult] = useState<Comparison>()
  const [failed, setFailed] = useState(false)
  const [title, setTitle] = useState("")
  useEffect(() => {
    void chrome.storage.local.get(badgeSetting).then(v => setEnabled(v[badgeSetting] !== false))
  }, [])
  useEffect(() => {
    if (!enabled) return
    let stale = false
    setFailed(false)
    void chrome.tabs.query({ active: true, currentWindow: true }).then(async ([tab]) => {
      if (!tab) return
      const data = await pageKnowledge(tab)
      if (!stale) {
        setResult(data)
        setTitle(tab.title ?? "")
      }
    }).catch(() => { if (!stale) setFailed(true) })
    return () => { stale = true }
  }, [enabled])
  if (enabled === undefined) return null
  const matches = result?.matches ?? []
  return <section className="mb-3 rounded border border-slate-200 bg-white px-3 py-2 text-xs">
    <div className="flex items-center justify-between">
      <strong>相关笔记{matches.length ? " · " + matches.length : ""}</strong>
      <label className="flex items-center gap-1 text-slate-600">
        <input type="checkbox" checked={enabled} onChange={e => {
          const next = e.target.checked
          setResult(undefined)
          setEnabled(next)
          void chrome.storage.local.set({ [badgeSetting]: next })
        }} />浏览时自动关联
      </label>
    </div>
    {enabled && (failed ? <p>暂时无法连接知识库</p> : !result ? <p>正在查找…</p> :
      result.state !== "ready" ? <p className="text-slate-500">{{
        disabled: "知识库索引已关闭", empty: "请先在桌面端同步知识库", excluded: "当前页面不参与自动关联"
      }[result.state]}</p> : <>
        {matches.length ? <Sources matches={matches} /> : <p className="mt-1 text-slate-500">按当前标题和网址未找到相关笔记</p>}
        <Ask title={title} />
      </>)}
  </section>
}
