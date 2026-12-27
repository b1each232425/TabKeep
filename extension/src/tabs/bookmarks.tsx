import { ChevronDown, ChevronRight, Folder, FolderTree, RefreshCw, Undo2 } from "lucide-react"
import { useEffect, useState } from "react"

import { Button } from "../components/ui/button"
import {
  BookmarkError, lastBookmarkUndo, organizeBookmarks, undoBookmarks
} from "../services/bookmarkOrganizer"
import {
  bookmarkFolders, defaultBookmarkFolder, planBookmarks,
  type BookmarkFolder, type BookmarkGroup, type BookmarkItem, type BookmarkPlan
} from "../services/bookmarkPlan"

import "../style.css"

const access = { permissions: ["bookmarks"] }
const checkbox = "h-4 w-4 shrink-0 cursor-pointer accent-blue-700"

function Entry({ item }: { item: BookmarkItem }) {
  return <>
    <span className="min-w-0 flex-1">
      <span className="block truncate font-medium" title={item.title}>{item.title || item.host || "未命名书签"}</span>
      {item.host && <span className="block truncate text-xs text-slate-600" title={item.url}>{item.host}</span>}
    </span>
    <span className="shrink-0 text-xs text-slate-600">{item.reason}</span>
  </>
}

function Group({ group, selected, toggle }: {
  group: BookmarkGroup
  selected: Set<string>
  toggle: (items: BookmarkItem[], checked: boolean) => void
}) {
  const { items, name } = group
  const count = items.filter(item => selected.has(item.id)).length
  const [open, setOpen] = useState(true)
  const [limit, setLimit] = useState(20)
  return <section className="overflow-hidden rounded-lg border bg-white">
    <div className="flex items-center bg-slate-50 px-4">
      <label className="flex h-12 cursor-pointer items-center pr-3">
        <input type="checkbox" aria-label={"选择整个分类 " + name} className={checkbox}
          ref={el => { if (el) el.indeterminate = count > 0 && count < items.length }}
          checked={count === items.length} onChange={event => toggle(items, event.target.checked)} />
      </label>
      <button className="flex min-w-0 flex-1 items-center gap-2 py-3 text-left" aria-expanded={open}
        onClick={() => setOpen(!open)}>
        <Folder size={17} className="shrink-0 text-blue-700" aria-hidden="true" />
        <span className="truncate font-semibold" title={name}>{name}</span>
        <span className="shrink-0 text-xs text-slate-600">{group.folderId ? "已有" : "将新建"}</span>
        <span className="ml-auto shrink-0 text-xs tabular-nums text-slate-600">{count} / {items.length}</span>
        {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
      </button>
    </div>
    {open && <>
      {items.slice(0, limit).map(item =>
        <label key={item.id} className="flex cursor-pointer items-center gap-3 border-t border-slate-100 px-4 py-2 hover:bg-blue-50/60">
          <input type="checkbox" className={checkbox} aria-label={"选择 " + (item.title || item.host)}
            checked={selected.has(item.id)} onChange={event => toggle([item], event.target.checked)} />
          <Entry item={item} />
        </label>)}
      {limit < items.length && <Button variant="ghost" className="w-full text-blue-700"
        onClick={() => setLimit(limit + 50)}>查看更多（剩余 {items.length - limit} 条）</Button>}
    </>}
  </section>
}

function Preview({ plan, busy, onMove }: {
  plan: BookmarkPlan
  busy: string
  onMove: (selected: Set<string>) => void
}) {
  const { groups, kept } = plan
  const items = groups.flatMap(group => group.items)
  const [selected, setSelected] = useState(() => new Set(items.map(item => item.id)))
  const [showKept, setShowKept] = useState(false)
  const toggle = (rows: BookmarkItem[], checked: boolean) => {
    setSelected(prev => {
      const next = new Set(prev)
      for (const row of rows) checked ? next.add(row.id) : next.delete(row.id)
      return next
    })
  }
  return <fieldset disabled={!!busy} className="min-w-0 space-y-3">
    <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b bg-slate-50 py-3">
      <h2 className="mr-auto font-semibold">整理预览</h2>
      {!!items.length && <>
        <Button variant="ghost" size="sm" onClick={() => toggle(items, selected.size < items.length)}>
          {selected.size < items.length ? "全选" : "取消全选"}
        </Button>
        <Button disabled={!selected.size || !!busy} onClick={() => onMove(selected)}>
          {busy || `移动 ${selected.size} 条书签`}
        </Button>
      </>}
    </div>
    {!items.length && <p className="py-5 text-center text-slate-600">
      {kept.length ? "暂时没有合适的分类，书签均保留在原位。" : "这个文件夹里没有散放的书签，可切换整理范围。"}
    </p>}
    {groups.map(group => <Group key={group.name} group={group} selected={selected} toggle={toggle} />)}
    {!!kept.length && <section className="rounded-lg border bg-white">
      <button aria-expanded={showKept} className="flex w-full items-center gap-2 p-4 text-left text-slate-600"
        onClick={() => setShowKept(!showKept)}>
        {showKept ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        保留原位（{kept.length}）
      </button>
      {showKept && kept.map(item => <div key={item.id} className="flex items-center gap-3 border-t px-4 py-2">
        <Entry item={item} />
      </div>)}
    </section>}
  </fieldset>
}

export default function Bookmarks() {
  const [allowed, setAllowed] = useState<boolean>()
  const [folders, setFolders] = useState<BookmarkFolder[]>([])
  const [plan, setPlan] = useState<BookmarkPlan>()
  const [undo, setUndo] = useState<Awaited<ReturnType<typeof lastBookmarkUndo>>>()
  const [message, setMessage] = useState("")
  const [busy, setBusy] = useState("正在读取…")
  const [revision, setRevision] = useState(0)

  async function load(request = false, notice = "") {
    setBusy(request ? "等待授权…" : "正在读取…")
    try {
      const granted = await (request ? chrome.permissions.request(access) : chrome.permissions.contains(access))
      setAllowed(granted)
      if (!granted) {
        setFolders([])
        setPlan(undefined)
        setUndo(undefined)
        setMessage(request ? "未获得权限，收藏夹未更改。" : notice)
        return
      }
      const [roots, last] = await Promise.all([chrome.bookmarks.getTree(), lastBookmarkUndo()])
      const options = bookmarkFolders(roots)
      const scope = options.find(folder => folder.node.id === (plan?.source.id ?? last?.sourceId))
        ?? defaultBookmarkFolder(options)
      setFolders(options)
      setPlan(scope ? planBookmarks(scope.node) : undefined)
      setUndo(last)
      setRevision(prev => prev + 1)
      setMessage(notice || (scope ? "" : "没有可整理的文件夹。"))
    } catch {
      setAllowed(false)
      setPlan(undefined)
      setFolders([])
      setUndo(undefined)
      setMessage("无法读取收藏夹，请检查扩展权限后重试。")
    } finally {
      setBusy("")
    }
  }

  useEffect(() => {
    document.title = "整理收藏夹 · TabKeep"
    void load()
  }, [])

  async function run(selection?: Set<string>) {
    if (!plan || busy || (!selection && !undo)) return
    setBusy(selection ? "正在移动…" : "正在撤销…")
    setMessage("")
    let notice: string
    try {
      const { moved, skipped } = selection
        ? await organizeBookmarks(plan, selection)
        : await undoBookmarks(undo!.token)
      notice = (selection ? "已移动 " : "已恢复 ") + moved + " 条书签。"
      if (skipped) notice += `另有 ${skipped} 条已变更或无法移动，请核对。`
    } catch (error) {
      notice = error instanceof BookmarkError ? error.message : "操作未完成，请核对收藏夹和撤销记录。"
    }
    await load(false, notice)
  }

  const undoFolder = undo && folders.find(folder => folder.node.id === undo.sourceId)
  return <main className="min-h-screen bg-slate-50 px-4 py-6 text-sm text-slate-900 sm:py-10" lang="zh-CN">
    <div className="mx-auto max-w-3xl">
      <header className="mb-5 flex items-center gap-3">
        <FolderTree className="text-blue-700" size={24} aria-hidden="true" />
        <h1 className="mr-auto text-xl font-semibold">整理收藏夹</h1>
        {allowed && <Button variant="outline" disabled={!!busy} className="gap-2" onClick={() => load()}>
          <RefreshCw size={15} aria-hidden="true" />刷新
        </Button>}
      </header>
      {allowed === false && <section className="rounded-lg border bg-white p-5">
        <h2 className="mb-2 text-base font-semibold">连接浏览器收藏夹</h2>
        <p className="mb-4 leading-6 text-slate-600">允许后，TabKeep 会在本机根据网址、标题和已有文件夹生成分类建议。你可以先预览，再移动选中的书签。</p>
        <Button disabled={!!busy} onClick={() => load(true)}>{busy || "允许访问收藏夹"}</Button>
      </section>}
      {plan && <section className="space-y-3 rounded-lg border bg-white p-4">
        <label className="flex flex-wrap items-center gap-3 font-medium">
          整理范围
          <select className="tk-select min-w-0 flex-1" aria-label="整理范围" disabled={!!busy}
            value={plan.source.id} onChange={event => {
              const scope = folders.find(folder => folder.node.id === event.target.value)
              if (scope) setPlan(planBookmarks(scope.node))
              setMessage("")
            }}>
            {folders.map(({ node, path, count }) => <option key={node.id} value={node.id}>{path}（{count}）</option>)}
          </select>
        </label>
        <p className="text-sm leading-5 text-slate-600">只整理当前层的书签，优先放入已有分类。子文件夹内的书签保持原位。</p>
        {undoFolder && <div className="flex flex-wrap items-center gap-2 border-t pt-3">
          <p className="mr-auto text-xs text-slate-600">仅可撤销本次浏览器会话中最近的一次整理。</p>
          {undoFolder.node.id === plan.source.id
            ? <Button variant="outline" disabled={!!busy} className="gap-2" onClick={() => run()}>
                <Undo2 size={16} aria-hidden="true" />撤销上次整理
              </Button>
            : <Button variant="outline" disabled={!!busy} onClick={() => {
                setPlan(planBookmarks(undoFolder.node))
                setMessage("")
              }}>返回上次整理的文件夹</Button>}
        </div>}
      </section>}
      <div role="status" className="mt-3 font-medium text-blue-800">{busy || message}</div>
      {plan && <Preview key={revision + "-" + plan.source.id} plan={plan} busy={busy} onMove={run} />}
    </div>
  </main>
}
