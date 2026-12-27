import { useEffect, useState, type ReactNode } from "react"
import { Pin, RefreshCw, Trash2 } from "lucide-react"
import { backendRequest } from "../api/client"
import {
  Button,
  Notice,
  DataTable,
  Toolbar,
  FilterBar,
  BulkActionBar,
  DropdownMenu,
  EmptyState,
  FilterChip,
  MultiSelect,
  Pagination,
  SearchBox,
  SelectMenu,
  Skeleton,
  Tabs,
  Disclosure,
  type Sort,
} from "../components"
import { Ellipsis } from "lucide-react"
import { TabGroupArchivesSection } from "./TabGroupArchivesSection"
import { HistoryTimeline } from "./HistoryTimeline"
import { Workspaces } from "./Workspaces"

export type LaterPage = { id: string; url: string; title: string; source: string; saved: string; pinned: number }
type Page = LaterPage
type Client = { id: string; browser: string }
const categories = {
  duplicate: "完全重复",
  blank: "空白标签",
  idle: "长期闲置 · 移入稍后再看",
  similar: "近似重复 · 请确认",
  dead: "页面返回 404 或 410 · 请确认",
}
const idleThresholds = [
  { hours: 1, label: "1 小时" },
  { hours: 4, label: "4 小时" },
  { hours: 24, label: "1 天" },
  { hours: 168, label: "7 天" },
]
type Row = { id: number; title: string; url: string; kind: keyof typeof categories; idleHours: number; group?: string; sleeping?: boolean }
type Result = { rows?: Row[]; skipped?: Record<string, number>; undo?: boolean; error?: string; message?: string }
const pageSize = 15
const date = (s: string) => new Date(s).toLocaleString("zh-CN")
const toggle = <T,>(list: T[], id: T) => (list.includes(id) ? list.filter((i) => i !== id) : [...list, id])

const views = ["标签归档", "标签分组", "工作空间", "稍后再看", "智能清理标签页", "浏览记录"] as const
export type TabView = typeof views[number]

export function TabManagement({ initialView, workspaceId, grouping }: {
  initialView: TabView
  workspaceId?: string
  grouping: ReactNode
}) {
  const [visitedGrouping, setVisitedGrouping] = useState(initialView === "标签分组")
  const [view, setView] = useState<string>(initialView)
  return (
    <div className="tk-tabs-page space-y-4">
      <Tabs
        label="标签管理"
        value={view}
        onChange={next => {
          if (next === "标签分组") setVisitedGrouping(true)
          setView(next)
        }}
        tabs={views.map((label) => ({
          label,
          value: label,
        }))}
      >
        {visitedGrouping && <div hidden={view !== "标签分组"}>{grouping}</div>}
        {view === "标签分组" ? null : view === "标签归档" ? (
          <TabGroupArchivesSection />
        ) : view === "工作空间" ? (
          <Workspaces initialId={workspaceId} />
        ) : view === "浏览记录" ? (
          <HistoryTimeline />
        ) : (
          <Tools key={view} view={view} />
        )}
      </Tabs>
    </div>
  )
}

function Tools({ view }: { view: string }) {
  const later = view === "稍后再看"
  const [clients, setClients] = useState<Client[]>([])
  const [client, setClient] = useState("")
  const [pages, setPages] = useState<Page[]>([])
  const [saved, setSaved] = useState<string[]>([])
  const [query, setQuery] = useState("")
  const [source, setSource] = useState("")
  const [page, setPage] = useState(1)
  const [sort, setSort] = useState<Sort>()
  const [kinds, setKinds] = useState<string[]>([])
  const [idleHours, setIdleHours] = useState(168)
  const [rows, setRows] = useState<Row[]>([])
  const [skipped, setSkipped] = useState<Record<string, number>>({})
  const [selected, setSelected] = useState<number[]>([])
  const [undo, setUndo] = useState(false)
  const [busy, setBusy] = useState(true)
  const [message, setMessage] = useState("")
  const [error, setError] = useState("")
  const inScope = (r: Row) => !kinds.length || kinds.includes(r.kind)
  const chosenRows = rows.filter((r) => inScope(r) && selected.includes(r.id))
  const filterKinds = (values: string[]) => {
    setKinds(values)
    setSelected((ids) =>
      ids.filter((id) => rows.some((r) => r.id === id && (!values.length || values.includes(r.kind)))),
    )
  }
  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError("")
    setMessage("")
    try {
      await fn()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  const rpc = async (id: string, body: object) => {
    const result = await backendRequest<Result>("POST", "/tab-groups/tools/" + encodeURIComponent(id), body)
    if (result.error) throw new Error(result.error)
    if (result.message) setMessage(result.message)
    return result
  }
  const refresh = async (target = client, threshold = idleHours) => {
    setRows([])
    setSkipped({})
    setSelected([])
    setSaved([])
    setUndo(false)
    if (later) setPages(await backendRequest<Page[]>("GET", "/read-later"))
    const connected = await backendRequest<Client[]>("GET", "/tab-groups/clients")
    setClients(connected)
    const id = connected.some((c) => c.id === target) ? target : connected[0]?.id || ""
    setClient(id)
    if (target && target !== id) setMessage("来源浏览器已断开，请确认当前浏览器。")
    if (!later && id) {
      const result = await rpc(id, { action: "scan", idleHours: threshold })
      const found = result.rows || []
      setUndo(!!result.undo)
      setRows(found)
      setSkipped(result.skipped ?? {})
      setSelected(
        found.filter((r) => inScope(r) && r.kind !== "dead" && r.kind !== "similar").map((r) => r.id),
      )
    }
  }
  useEffect(() => {
    void run(() => refresh())
  }, [])
  // 从浏览器切回桌面时同步已唤醒的网页，保留其他选择和筛选条件。
  useEffect(() => {
    if (!later || busy) return
    let generation = 0
    const sync = async () => {
      const request = ++generation
      try {
        const items = await backendRequest<Page[]>("GET", "/read-later")
        // 多次切回窗口时，较早发出的响应不能覆盖新列表或清空新勾选。
        if (request !== generation) return
        const available = new Set(items.map(item => item.id))
        setPages(items)
        setSaved(ids => ids.filter(id => available.has(id)))
      } catch {
        // 离线时保留当前列表，用户仍可手动刷新。
      }
    }
    window.addEventListener("focus", sync)
    return () => {
      generation++
      window.removeEventListener("focus", sync)
    }
  }, [later, busy])
  const visible = pages.filter(
    (p) =>
      (!source || p.source === source) &&
      (p.title + " " + p.url).toLowerCase().includes(query.trim().toLowerCase()),
  )
  if (sort)
    visible.sort(
      (a, b) =>
        b.pinned - a.pinned ||
        (sort.direction === "asc" ? 1 : -1) *
          (sort.id === "title"
            ? a.title.localeCompare(b.title, "zh-CN")
            : Date.parse(a.saved) - Date.parse(b.saved)),
    )
  const current = Math.min(page, Math.max(1, Math.ceil(visible.length / pageSize)))
  const change = (action: string, id: string) =>
    run(async () => {
      await backendRequest("POST", "/read-later/change", { action, ids: [id] })
      await refresh()
    })
  const open = (ids: string[], group = false) =>
    run(async () => {
      await rpc(client, { action: "open", saved: ids, group })
      await refresh()
    })
  const clean = (action: string) =>
    run(async () => {
      await rpc(client, { action, idleHours, pages: chosenRows })
      await refresh()
    })
  const browserActions = (
    <>
      {!!client && (
        <SelectMenu
          label="浏览器"
          value={client}
          disabled={busy}
          onChange={(id) => void run(() => refresh(id))}
          options={clients.map((c, i) => ({
            value: c.id,
            label:
              (c.browser === "edge" ? "Edge" : "Chrome") +
              (clients.filter((x) => x.browser === c.browser).length > 1 ? " " + (i + 1) : ""),
          }))}
        />
      )}
      <Button variant="secondary" disabled={busy} onClick={() => void run(() => refresh())}>
        <RefreshCw size={15} />
        {later ? "刷新" : "重新扫描"}
      </Button>
    </>
  )
  return (
    <div className="space-y-4">
      <h1 className="sr-only">{view}</h1>
      {error && <Notice tone="warning">{error}</Notice>}
      {message && <Notice>{message}</Notice>}
      {!client && !busy && <Notice>连接 TabKeep 浏览器扩展后刷新，即可打开网页或清理标签。</Notice>}
      <fieldset disabled={busy} className="min-w-0 space-y-3 text-sm">
        {later ? (
          <>
            <FilterBar
              label="待看网页筛选"
              filters={
                <>
                  <SelectMenu
                    label="来源"
                    value={source}
                    onChange={(v) => {
                      setSource(v)
                      setSaved([])
                      setPage(1)
                    }}
                    options={[
                      { value: "", label: "全部来源" },
                      { value: "manual", label: "手动添加" },
                      { value: "idle", label: "智能收纳" },
                    ]}
                  />
                  {browserActions}
                </>
              }
            >
              <SearchBox
                label="搜索"
                placeholder="搜索标题或网址"
                value={query}
                onChange={(v) => {
                  setQuery(v)
                  setSaved([])
                  setPage(1)
                }}
              />
            </FilterBar>
            <BulkActionBar count={saved.length} onClear={() => setSaved([])}>
              <Button disabled={!client || !saved.length} onClick={() => void open(saved)}>
                打开所选
              </Button>
              <Button
                variant="secondary"
                disabled={!client || !saved.length}
                onClick={() => void open(saved, true)}
              >
                打开并分组
              </Button>
            </BulkActionBar>
            <p className="text-muted-foreground">待加载的网页首次加载后才移出列表。直接关闭待加载标签会保留待看记录。</p>
            <DataTable<Page>
              label="稍后再看"
              rows={visible.slice((current - 1) * pageSize, current * pageSize)}
              loading={busy && !pages.length}
              rowKey={(p) => p.id}
              minWidth={310}
              sort={sort}
              onSort={(v) => {
                setSort(v)
                setPage(1)
              }}
              empty={
                <EmptyState
                  title={pages.length ? "没有匹配的网页" : "还没有待看的网页"}
                  description={
                    pages.length
                      ? "调整搜索词或来源后再试。"
                      : "在浏览记录中选择网页，点击「稍后再看」即可加入。"
                  }
                  action={
                    pages.length ? (
                      <Button
                        variant="secondary"
                        onClick={() => {
                          setSource("")
                          setQuery("")
                          setPage(1)
                        }}
                      >
                        清除筛选
                      </Button>
                    ) : null
                  }
                />
              }
              columns={[
                {
                  id: "select",
                  title: <span className="sr-only">选择</span>,
                  width: "36px",
                  cell: (p) => (
                    <input
                      type="checkbox"
                      aria-label={"选择 " + (p.title || p.url)}
                      checked={saved.includes(p.id)}
                      onChange={() => setSaved(toggle(saved, p.id))}
                    />
                  ),
                },
                {
                  id: "title",
                  title: "网页",
                  sortable: true,
                  cell: (p) => (
                    <div className="min-w-0">
                      <div title={p.title || p.url} className="flex items-center gap-1.5 font-medium">
                        {!!p.pinned && (
                          <Pin aria-label="已置顶" size={14} className="shrink-0 text-sky-700" />
                        )}
                        <span className="truncate">{p.title || p.url}</span>
                      </div>
                      <div title={p.url} className="mt-1 truncate text-xs text-slate-500">
                        {p.source === "idle" ? "智能收纳" : "手动添加"} · {p.url}
                      </div>
                    </div>
                  ),
                },
                {
                  id: "saved",
                  title: "加入时间",
                  width: "24%",
                  sortable: true,
                  cell: (p) => (
                    <time className="text-xs text-slate-600" title={date(p.saved)}>
                      {date(p.saved)}
                    </time>
                  ),
                },
                {
                  id: "actions",
                  title: "操作",
                  align: "right",
                  width: "106px",
                  cell: (p) => (
                    <div className="flex items-center justify-end gap-1">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={!client}
                        onClick={() => void open([p.id])}
                      >
                        打开
                      </Button>
                      <DropdownMenu
                        label={"管理 " + (p.title || p.url)}
                        disabled={busy}
                        items={[
                          {
                            label: p.pinned ? "取消置顶" : "置顶",
                            icon: <Pin size={15} />,
                            onSelect: () => void change(p.pinned ? "unpin" : "pin", p.id),
                          },
                          {
                            label: "从稍后再看删除",
                            icon: <Trash2 size={15} />,
                            danger: true,
                            onSelect: () => void change("delete", p.id),
                          },
                        ]}
                      >
                        <Ellipsis size={16} />
                      </DropdownMenu>
                    </div>
                  ),
                },
              ]}
            />
            <Pagination
              page={current}
              total={visible.length}
              pageSize={pageSize}
              onChange={setPage}
              disabled={busy}
            />
          </>
        ) : (
          <>
            <Toolbar label="清理条件" actions={browserActions}>
              <div className="flex items-center gap-2">
                闲置满{" "}
                <SelectMenu
                  label="闲置时长"
                  value={idleHours}
                  onChange={(n) => {
                    setIdleHours(n)
                    void run(() => refresh(client, n))
                  }}
                  options={idleThresholds.map(({ hours, label }) => ({ value: hours, label }))}
                />
              </div>
              <MultiSelect
                label="清理类型"
                placeholder="全部类型"
                value={kinds}
                onChange={filterKinds}
                options={Object.entries(categories).map(([value, label]) => ({
                  value,
                  label: label.split(" · ")[0],
                }))}
              />
              {undo && (
                <Button variant="secondary" onClick={() => void clean("undo")}>
                  撤销上次清理
                </Button>
              )}
            </Toolbar>
            <BulkActionBar count={chosenRows.length} onClear={() => setSelected([])}>
              <Button disabled={!chosenRows.length} onClick={() => void clean("clean")}>
                清理所选 ({chosenRows.length})
              </Button>
            </BulkActionBar>
            <p className="text-muted-foreground">
              分组和休眠标签页也会参与扫描。工作空间恢复后保护 10 分钟。仅在同一窗口内查重，闲置页先存入稍后再看，其他所选页面直接关闭。
            </p>
            {!!kinds.length && (
              <div className="flex flex-wrap gap-2">
                {kinds.map((k) => (
                  <FilterChip
                    key={k}
                    label={categories[k as keyof typeof categories].split(" · ")[0]}
                    onRemove={() => filterKinds(kinds.filter((v) => v !== k))}
                  />
                ))}
              </div>
            )}
            {busy ? (
              <Skeleton label="正在扫描标签页" />
            ) : (
              client && !error && !rows.some(inScope) && (
                <div>
                  <EmptyState title={rows.length ? "当前类型没有匹配的标签页" : "暂无符合条件的标签页"} />
                  <p className="text-center text-sm text-muted-foreground">
                    {rows.length ? `其他类型有 ${rows.length} 个候选页` :
                      Object.entries(skipped).map(([reason, count]) => `${reason} ${count} 页`).join(" · ")}
                  </p>
                </div>
              )
            )}
            {Object.entries(categories).map(([kind, name]) => {
              if (kinds.length && !kinds.includes(kind)) return null
              const list = rows.filter((r) => r.kind === kind)
              if (!list.length) return null
              const ids = list.map((r) => r.id)
              return (
                <Disclosure
                  key={kind}
                  className="border-t border-border py-2"
                  title={
                    <span>
                      {name} ({ids.filter((id) => selected.includes(id)).length}/{ids.length})
                    </span>
                  }
                >
                  <label className="my-3 flex gap-2">
                    <input
                      type="checkbox"
                      checked={ids.every((id) => selected.includes(id))}
                      onChange={(e) =>
                        setSelected([
                          ...selected.filter((id) => !ids.includes(id)),
                          ...(e.target.checked ? ids : []),
                        ])
                      }
                    />
                    选择本类
                  </label>
                  {list.map((r) => (
                    <label key={r.id} className="flex items-center gap-3 py-2">
                      <input
                        type="checkbox"
                        checked={selected.includes(r.id)}
                        onChange={() => setSelected(toggle(selected, r.id))}
                      />
                      <span className="min-w-0">
                        <span className="block truncate">{r.title}</span>
                        <span className="block text-xs text-muted-foreground">
                          {[r.idleHours ? `闲置 ${r.idleHours} 小时` : "闲置不足 1 小时",
                            r.group && `分组「${r.group}」`, r.sleeping && "休眠或待加载"].filter(Boolean).join(" · ")}
                        </span>
                        <span className="block break-all text-xs text-muted-foreground">{r.url}</span>
                      </span>
                    </label>
                  ))}
                </Disclosure>
              )
            })}
          </>
        )}
      </fieldset>
    </div>
  )
}
