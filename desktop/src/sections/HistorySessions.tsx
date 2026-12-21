import { useEffect, useState } from "react"
import { RefreshCw, Search } from "lucide-react"
import { backendRequest } from "../api/client"
import {
  Button,
  ConfirmDialog,
  DateRangePicker,
  Dialog,
  EditableText,
  EmptyState,
  FilterBar,
  Notice,
  SearchBox,
  SegmentedControl,
  Skeleton,
  SplitPane,
  Switch,
  Toast,
  Toolbar,
} from "../components"
import type { Visit } from "./historyData"
import "./historySessions.css"

type Summary = {
  id: number
  title: string
  browser: string
  start: string
  end: string
  pages: number
  domains: number
  count: number
  activeMs: number | null
}
type SessionVisit = Visit & { related: boolean; pageKey?: number }
const pageKey = (visit: SessionVisit) => visit.pageKey?.toString() ?? visit.url
type Detail = { summary: Summary; visits: SessionVisit[]; manual: boolean }
type Page = { items: Summary[]; total: number }
type Actions = { client: string; restore: (rows: Visit[], group?: string) => Promise<string> }
type Filters = { q: string; start?: string; end?: string; singles: boolean; offset: number; anchor?: number }
const initial: Filters = { q: "", singles: false, offset: 0 }
const path = "/history/recall/sessions"
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))
const clock = (at: string) => new Date(at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
const day = (at: string) => new Date(at).toLocaleDateString("zh-CN")
function timeRange(s: Summary) {
  return (
    day(s.start) +
    " " +
    clock(s.start) +
    " – " +
    (day(s.end) !== day(s.start) ? day(s.end) + " " : "") +
    clock(s.end)
  )
}
function meta(s: Summary) {
  const browser = s.browser === "edge" ? "Edge" : s.browser === "chrome" ? "Chrome" : "未知浏览器"
  return (
    browser +
    " · " +
    s.pages +
    " 页 · " +
    s.domains +
    " 个网站" +
    (s.activeMs
      ? " · 活跃 " + (s.activeMs < 60000 ? "不足 1" : Math.round(s.activeMs / 60000)) + " 分钟"
      : "")
  )
}

export function HistorySessions({ browser, ...actions }: Actions & { browser: string }) {
  const [input, setInput] = useState("")
  const [filters, setFilters] = useState(initial)
  const [page, setPage] = useState<Page>()
  const [id, setId] = useState<number>()
  const [error, setError] = useState("")
  const [confirm, setConfirm] = useState(false)
  const [rebuilding, setRebuilding] = useState(false)
  const [revision, setRevision] = useState(0)
  const [toast, setToast] = useState("")
  function update(change: Partial<Filters>) {
    setFilters((old) => ({
      ...old,
      anchor: change.offset === undefined ? undefined : old.anchor,
      offset: 0,
      ...change,
    }))
  }
  useEffect(() => {
    let active = true
    setPage(undefined)
    setId(undefined)
    setError("")
    void backendRequest<Page>("POST", path, { ...filters, browser })
      .then((data) => {
        if (active) {
          setPage(data)
          setId(data.items[0]?.id)
        }
      })
      .catch((e) => {
        if (active) setError(errorText(e))
      })
    return () => {
      active = false
    }
  }, [filters, browser, revision])
  async function rebuild() {
    setRebuilding(true)
    try {
      await backendRequest("POST", path, { rebuild: true })
      setRevision((n) => n + 1)
      setToast("会话已重新整理")
    } catch (e) {
      setError(errorText(e))
    } finally {
      setRebuilding(false)
      setConfirm(false)
    }
  }
  return (
    <section className="space-y-3" aria-label="浏览会话">
      <FilterBar
        label="会话筛选"
        filters={
          <>
            <DateRangePicker
              value={filters}
              onChange={(range) => update({ start: range.start, end: range.end })}
            />
            <Switch
              label="含单页会话"
              checked={filters.singles}
              onChange={(singles) => update({ singles })}
            />
            <Button
              variant="ghost"
              onClick={() => {
                setInput("")
                setFilters(initial)
              }}
            >
              重置
            </Button>
          </>
        }
      >
        <form
          onSubmit={(e) => {
            e.preventDefault()
            update({ q: input.trim() })
          }}
        >
          <SearchBox
            label="搜索会话"
            placeholder="会话名称、网页标题或网址"
            value={input}
            maxLength={256}
            onChange={(v) => {
              setInput(v)
              if (!v) update({ q: "" })
            }}
          />
          <Button type="submit">
            <Search size={15} />
            搜索
          </Button>
        </form>
      </FilterBar>
      <Toolbar
        actions={
          <Button size="sm" variant="ghost" onClick={() => setConfirm(true)}>
            <RefreshCw size={14} />
            重新整理
          </Button>
        }
      >
        <span className="text-xs text-slate-600">
          {page ? "共 " + page.total + " 个会话 · " : ""}
          {filters.anchor ? (
            <button className="text-blue-700 hover:underline" onClick={() => setFilters(initial)}>
              仅显示此时段，返回全部会话
            </button>
          ) : (
            "按浏览时间、标题和网址自动归类"
          )}
        </span>
      </Toolbar>
      {error ? (
        <Notice tone="warning">{error}</Notice>
      ) : !page ? (
        <Skeleton rows={6} label="正在整理浏览会话" />
      ) : !page.items.length ? (
        <EmptyState
          title="没有匹配的浏览会话"
          description="可以扩大日期范围，或选择包含单页会话。"
          action={filters.offset ? <Button onClick={() => update({})}>回到首页</Button> : undefined}
        />
      ) : (
        <SplitPane
          label="会话列表宽度"
          className="tk-session-grid"
          initial={32}
          min={24}
          max={48}
          first={
            <aside aria-label="会话列表" className="tk-session-list">
              <div className="min-h-0 flex-1 overflow-auto space-y-1" key={filters.offset}>
                {page.items.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    aria-pressed={id === s.id}
                    className="tk-detail-choice w-full"
                    onClick={() => setId(s.id)}
                  >
                    <span className="text-xs text-slate-500 tabular-nums">{timeRange(s)}</span>
                    <span title={s.title} className="font-semibold line-clamp-2">
                      {s.title}
                    </span>
                    <span className="text-xs text-slate-600">{meta(s)}</span>
                  </button>
                ))}
              </div>
              {page.total > 40 && (
                <div className="flex items-center justify-between border-t pt-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!filters.offset}
                    onClick={() => update({ offset: filters.offset - 40 })}
                  >
                    上一页
                  </Button>
                  <span className="text-xs">
                    {filters.offset / 40 + 1} / {Math.ceil(page.total / 40)}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={filters.offset + 40 >= page.total}
                    onClick={() => update({ offset: filters.offset + 40 })}
                  >
                    下一页
                  </Button>
                </div>
              )}
            </aside>
          }
        >
          {id && (
            <SessionDetail
              key={id}
              anchor={id}
              {...actions}
              regrouped={(visit) => {
                setInput("")
                setFilters({ ...initial, anchor: visit })
                setToast("会话归类已更新")
              }}
              renamed={(title) =>
                setPage({ ...page, items: page.items.map((s) => (s.id === id ? { ...s, title } : s)) })
              }
            />
          )}
        </SplitPane>
      )}
      <ConfirmDialog
        open={confirm}
        title="重新整理全部浏览会话？"
        description="按现有浏览记录重新归类，保留手动命名，不会打开或删除网页。"
        busy={rebuilding}
        confirmLabel="重新整理"
        onConfirm={() => void rebuild()}
        onCancel={() => setConfirm(false)}
      />
      <Toast message={toast} onClose={() => setToast("")} />
    </section>
  )
}

export function SessionDetail({
  anchor,
  client,
  restore,
  renamed,
  regrouped,
}: Actions & { anchor: number; renamed?: (title: string) => void; regrouped?: (visit: number) => void }) {
  const [data, setData] = useState<Detail>()
  const [error, setError] = useState("")
  const [mode, setMode] = useState<"related" | "all">("related")
  const [selected, setSelected] = useState(new Set<string>())
  const [action, setAction] = useState<"open" | "group" | "archive" | "regroup" | "reset">()
  const correction = action === "regroup" || action === "reset"
  const [name, setName] = useState("")
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState("")
  const [saved, setSaved] = useState("")
  useEffect(() => {
    let active = true
    void backendRequest<Detail>("GET", path + "/" + anchor)
      .then((d) => {
        if (!active) return
        setData(d)
        setSelected(new Set(d.visits.filter((v) => v.related).map((v) => pageKey(v))))
      })
      .catch((e) => {
        if (active) setError(errorText(e))
      })
    return () => {
      active = false
    }
  }, [anchor])
  if (error) return <Notice tone="warning">{error}</Notice>
  if (!data) return <Skeleton rows={5} label="正在读取会话" />
  const { summary, visits } = data
  const related = new Map<string, SessionVisit>()
  const counts = new Map<string, number>()
  for (const v of visits)
    if (v.related) {
      if (!related.has(pageKey(v)) || v.id === anchor) related.set(pageKey(v), v)
      counts.set(pageKey(v), (counts.get(pageKey(v)) ?? 0) + 1)
    }
  const rows = mode === "all" ? visits : [...related.values()]
  const urls = new Set(rows.map((r) => pageKey(r)))
  const chosen = [...new Map(rows.filter((v) => selected.has(pageKey(v))).map((v) => [pageKey(v), v.id])).values()]
  const all = chosen.length === urls.size
  function ask(kind: typeof action) {
    setFailure("")
    setSaved("")
    setName(summary.title)
    setAction(kind)
  }
  async function confirm() {
    if (!action || pending) return
    setPending(true)
    setFailure("")
    try {
      const body = { anchor, visits: chosen }
      if (correction) {
        const result = await backendRequest<{ anchor: number }>(
          "POST",
          path + "/regroup",
          action === "reset" ? { anchor, visits: [anchor], reset: true } : body,
        )
        regrouped?.(result.anchor)
      } else if (action === "archive") {
        await backendRequest("POST", path + "/archive", { ...body, title: name.trim(), client })
        setSaved("已保存到标签归档，可在「标签管理 → 标签归档」中恢复。")
      } else {
        const valid = await backendRequest<Visit[]>("POST", path + "/selection", body)
        setSaved(await restore(valid, action === "group" ? name.trim() : undefined))
      }
      setAction(undefined)
    } catch (e) {
      setFailure(errorText(e))
    } finally {
      setPending(false)
    }
  }
  const verb =
    action === "regroup"
      ? "将所选归为一个会话"
      : action === "reset"
        ? "恢复自动归类"
        : action === "archive"
          ? "保存到标签归档"
          : action === "group"
            ? "打开并分组"
            : "打开选中网页"
  return (
    <section className="tk-session-detail" aria-label="会话详情">
      <EditableText
        label="重命名会话"
        value={summary.title}
        onSave={async (title) => {
          if (title.length > 120) throw new Error("会话名称最多 120 个字")
          await backendRequest("POST", path + "/rename", { anchor, title })
          setData({ ...data, summary: { ...summary, title } })
          renamed?.(title)
        }}
      >
        <h3 className="text-base font-semibold">{summary.title}</h3>
      </EditableText>
      <p className="text-xs text-slate-600">
        {timeRange(summary)} · {meta(summary)} · 访问 {summary.count} 次
      </p>
      <Toolbar
        actions={
          <Button size="sm" variant="ghost" onClick={() => setSelected(all ? new Set() : urls)}>
            {all ? "取消全选" : "全选"}
          </Button>
        }
      >
        <SegmentedControl<"related" | "all">
          label="会话内容"
          value={mode}
          onChange={setMode}
          options={[
            { value: "related", label: "相关网页 " + related.size },
            { value: "all", label: "完整时间轴 " + visits.length },
          ]}
        />
      </Toolbar>
      <div key={mode} className="tk-session-visits">
        {rows.map((v) => (
          <label key={v.id} className="tk-session-row">
            <input
              type="checkbox"
              checked={selected.has(pageKey(v))}
              onChange={(e) => {
                const next = new Set(selected)
                if (e.target.checked) next.add(pageKey(v))
                else next.delete(pageKey(v))
                setSelected(next)
              }}
            />
            <span className="min-w-0">
              <span className="flex flex-wrap gap-x-2 text-xs text-slate-500">
                <time dateTime={v.at} title={new Date(v.at).toLocaleString()}>
                  {day(v.at) !== day(summary.start) ? day(v.at) + " " : ""}
                  {clock(v.at)}
                </time>
                <span>{v.domain}</span>
                {!v.related && <span>穿插访问</span>}
                {!renamed && v.id === anchor && <span className="text-blue-700">回溯命中</span>}
                {mode === "related" && counts.get(pageKey(v))! > 1 && <span>访问 {counts.get(pageKey(v))} 次</span>}
              </span>
              <span className="block truncate font-medium" title={v.title}>
                {v.title || v.url}
              </span>
              <span className="block truncate text-xs text-slate-500" title={v.url}>
                {v.url}
              </span>
            </span>
          </label>
        ))}
      </div>
      {regrouped && mode === "all" && (
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={!chosen.length || chosen.length > 500}
            onClick={() => ask("regroup")}
          >
            将所选归为一个会话
          </Button>
          {data.manual && (
            <Button size="sm" variant="ghost" onClick={() => ask("reset")}>
              恢复自动归类
            </Button>
          )}
        </div>
      )}
      {saved && <Notice tone="success">{saved}</Notice>}
      {!client && <p className="text-xs text-slate-600">连接浏览器扩展并刷新后可打开网页和保存标签组。</p>}
      {chosen.length > 500 && <p>每次最多选择 500 个网页。</p>}
      <Toolbar
        label="恢复会话"
        actions={
          <>
            <Button
              size="sm"
              variant="secondary"
              disabled={!client || !chosen.length || chosen.length > 500}
              onClick={() => ask("archive")}
            >
              保存为标签组
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={!client || !chosen.length || chosen.length > 500}
              onClick={() => ask("open")}
            >
              批量打开
            </Button>
            <Button
              size="sm"
              disabled={!client || !chosen.length || chosen.length > 500}
              onClick={() => ask("group")}
            >
              打开并分组
            </Button>
          </>
        }
      >
        <span className="text-xs text-slate-600">已选 {chosen.length} 页</span>
      </Toolbar>
      <Dialog
        open={!!action}
        title={verb}
        busy={pending}
        onClose={() => setAction(undefined)}
        footer={
          <>
            <Button variant="secondary" disabled={pending} onClick={() => setAction(undefined)}>
              取消
            </Button>
            <Button
              loading={pending}
              disabled={pending || (!correction && (!client || (action !== "open" && !name.trim())))}
              onClick={() => void confirm()}
            >
              {verb}
            </Button>
          </>
        }
      >
        <p className="mb-3">
          {action === "reset" ? (
            "将清除此段完整时间轴内的所有手动归类，恢复按浏览线索整理。"
          ) : (
            <>
              已选 {chosen.length} 个不同网页。
              {action === "regroup"
                ? "此时段内这些网址的全部访问将归入同一个会话。其他网页保留在原来的会话中。"
                : action === "archive"
                  ? "将独立保存，不会打开网页。删除浏览历史不会移除已保存的标签组。"
                  : "将通过所选浏览器打开，重复网址只打开一次。"}
            </>
          )}
        </p>
        {!correction && action !== "open" && (
          <label>
            标签组名称
            <input
              className="tk-input w-full mt-1"
              maxLength={120}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
        )}
        {failure && <Notice tone="warning">{failure}</Notice>}
      </Dialog>
    </section>
  )
}
