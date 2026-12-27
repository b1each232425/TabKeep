import { useEffect, useState, type ReactNode } from "react"
import {
  AppWindow, ArrowUpRight, Bookmark, ChevronRight, Clock3, History, Languages,
  Library, Newspaper, PanelsTopLeft, RefreshCw, StickyNote, Trash2, type LucideIcon,
} from "lucide-react"
import { backendRequest, listKnowledgeDocuments, openExternalTarget } from "../api"
import { Button, Notice, PageHeader, Popover, ShareBar } from "../components"
import type { DesktopStatus } from "../types"
import { groupTabsByDomain } from "../utils"
import { pollWhileVisible } from "../lib/visiblePolling"
import type { ConnectionNotice } from "../lib/useDesktopConnection"
import { ConnectionPanel } from "./ConnectionPanel"
import type { Visit } from "./historyData"
import type { TabView, LaterPage } from "./TabManagement"
import type { WorkspaceVersion } from "./Workspaces"
import "./overview.css"

type Edition = {
  day: string
  time: string
  generating: boolean
  brief: { stories: { id: string; title: string; source: string; url?: string | null }[] } | null
}

const loaders = {
  workspace: async () => (await backendRequest<WorkspaceVersion[]>("GET", "/workspaces?limit=1"))[0] ?? null,
  tabs: async () => groupTabsByDomain(await backendRequest("GET", "/tabs/summary")),
  later: () => backendRequest<{ items: LaterPage[]; total: number }>("GET", "/read-later/preview"),
  visits: () => backendRequest<Visit[]>("GET", "/history/recent"),
  favorites: async () => (await listKnowledgeDocuments("tabkeep_note", 3)).items,
  edition: () => backendRequest<Edition>("GET", "/news/daily/edition"),
}

function dailyDelay(edition: Edition) {
  if (edition.generating) return 3000
  const next = new Date(edition.day + "T" + (edition.brief ? "00:00" : edition.time))
  next.setDate(next.getDate() + (edition.brief ? 2 : 1))
  return Number.isFinite(next.getTime()) ? Math.max(10000, next.getTime() - Date.now()) : 60000
}

function useOverviewData<T>(load: () => Promise<T>, ready: boolean | null, refreshing: boolean,
                            nextDelay?: (value: T) => number) {
  const [data, setData] = useState<T>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!ready || refreshing) return
    let active = true
    setFailed(false)
    let due = 0
    async function read(current: () => boolean) {
      if (due > Date.now()) return
      try {
        const value = await load()
        if (!current()) return
        setData(value)
        setFailed(false)
        if (nextDelay) due = Date.now() + nextDelay(value)
      } catch {
        if (!current()) return
        setFailed(true)
        due = Date.now() + 30000
      }
    }
    if (nextDelay) return pollWhileVisible(() => Math.max(1, due - Date.now()), read)
    void read(() => active)
    return () => { active = false }
  }, [load, ready, refreshing, nextDelay])
  // 服务状态只在概览顶部说明，未连接时各卡片保留入口，不展示空数据或旧数据。
  const message = !ready ? "—" : failed ? "暂时无法读取，请刷新重试" :
    data === undefined ? "正在读取…" : ""
  return { data: message ? undefined : data, message }
}

const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
})
function time(value: string) {
  return Number.isFinite(Date.parse(value)) ? dateFormat.format(new Date(value)) : ""
}

function domain(url?: string | null) {
  try {
    const parsed = new URL(url ?? "")
    return ["https:", "http:"].includes(parsed.protocol) ? parsed.hostname.replace(/^www\./, "") : ""
  } catch {
    return ""
  }
}

function ListPanel({ icon: Icon, title, action, onClick, message, children, disabled }: {
  icon: LucideIcon; title: string; action: string; onClick: () => void
  message: string; children: ReactNode; disabled?: boolean
}) {
  return <section className="tk-panel min-w-0">
    <div className="tk-panel-header">
      <h2 className="tk-panel-title flex items-center gap-2"><Icon size={16} />{title}</h2>
      <Button size="sm" variant="ghost" onClick={onClick} disabled={disabled}>{action}<ChevronRight size={14} /></Button>
    </div>
    {message ? <p className="tk-panel-body text-sm text-muted-foreground">{message}</p> :
      <div className="px-2 py-1">{children}</div>}
  </section>
}

function LinkRow({ title, detail, onClick }: { title: string; detail: string; onClick: () => void }) {
  return <button className="tk-home-row" title={title} onClick={onClick}>
    <span className="truncate">{title}</span>
    <span className="truncate text-xs text-muted-foreground">{detail}</span>
    <ArrowUpRight size={14} aria-hidden />
  </button>
}

export function OverviewSection({
  onNavigate, onTabs, onDaily, openingNews, newsError, backendReady, desktopStatus,
  connection, onRefresh, refreshing,
}: {
  onNavigate: (target: "stickyNotes" | "noteSearch" | "translate") => void
  onTabs: (view: TabView, workspaceId?: string) => void
  onDaily: () => void
  openingNews: boolean
  newsError: string
  backendReady: boolean | null
  desktopStatus: DesktopStatus | null
  connection: ConnectionNotice
  onRefresh: () => Promise<void>
  refreshing: boolean
}) {
  const { data: workspace, message } = useOverviewData(loaders.workspace, backendReady, refreshing)
  const { data: tabs, message: tabMessage } = useOverviewData(loaders.tabs, backendReady, refreshing)
  const later = useOverviewData(loaders.later, backendReady, refreshing)
  const visits = useOverviewData(loaders.visits, backendReady, refreshing)
  const favorites = useOverviewData(loaders.favorites, backendReady, refreshing)
  const edition = useOverviewData(loaders.edition, backendReady, refreshing, dailyDelay)
  const stories = edition.data?.brief?.stories
  const [error, setError] = useState("")
  const [openingLater, setOpeningLater] = useState(false)
  const history = () => onTabs("浏览记录")
  const searchNotes = () => onNavigate("noteSearch")
  const open = async (url: string) => {
    setError("")
    if (!domain(url)) return setError("该地址无法从概览打开。")
    try { await openExternalTarget(url) }
    catch { setError("无法打开网页，请检查默认浏览器。") }
  }
  const read = async (page: LaterPage) => {
    if (openingLater) return
    setOpeningLater(true)
    setError("")
    try {
      const clients = await backendRequest<{ id: string }[]>("GET", "/tab-groups/clients")
      if (clients.length !== 1) return onTabs("稍后再看")
      const result = await backendRequest<{ error?: string }>("POST",
        "/tab-groups/tools/" + encodeURIComponent(clients[0].id), { action: "open", saved: [page.id], group: false })
      if (result.error) throw new Error(result.error)
      await onRefresh()
    } catch { setError("打开失败，请在「稍后再看」中检查浏览器连接。") }
    finally { setOpeningLater(false) }
  }
  return <div className="space-y-3">
    <PageHeader title="概览" actions={<>
      <Popover label="连接详情" button="连接详情">
        <div className="space-y-2 p-1">
          <p>桌面端 · {desktopStatus?.ok ? "在线" : "未就绪"} {desktopStatus?.version}</p>
          <p>本地服务 · {connection.label}</p>
        </div>
      </Popover>
      <Button variant="secondary" onClick={onRefresh} disabled={refreshing}>
        <RefreshCw className={refreshing ? "animate-spin" : ""} size={16} />刷新
      </Button>
    </>} />
    {connection.message && <Notice tone={connection.tone}>{connection.message}</Notice>}
    {backendReady && <ConnectionPanel onHistory={history} onRefresh={onRefresh} />}
    {(error || newsError) && <Notice tone="warning">{error || newsError}</Notice>}
    <div className="tk-settings-columns">
      <section className="tk-home-work tk-panel">
        <div className="flex items-center gap-2 text-sm font-medium text-sky-800">
          <AppWindow size={17} />最近保存的工作空间
        </div>
        <h2 className="truncate text-xl font-semibold" title={workspace?.name}>
          {workspace?.name || message || "保存当前工作进度"}
        </h2>
        <p className="text-sm text-muted-foreground">
          {workspace ? [workspace.browser === "edge" ? "Edge" : "Chrome", workspace.windows + " 个窗口",
            workspace.groups + " 组", workspace.tabs + " 页", time(workspace.saved)].filter(Boolean).join(" · ")
            : !message && "保存窗口和标签组，下次可按需恢复。"}
        </p>
        <div className="mt-auto flex flex-wrap gap-2">
          <Button onClick={() => onTabs("工作空间", workspace?.id)}>
            {workspace ? "查看工作空间" : "管理工作空间"}<ChevronRight size={15} />
          </Button>
          <Button variant="ghost" onClick={() => onTabs("标签归档")}>标签归档</Button>
        </div>
      </section>
      <section className="tk-panel min-w-0">
        <div className="tk-panel-header">
          <h2 className="tk-panel-title flex items-center gap-2"><PanelsTopLeft size={16} />当前标签页</h2>
          <Button variant="ghost" size="sm" onClick={() => onTabs("智能清理标签页")}><Trash2 size={14} />智能清理</Button>
        </div>
        <div className="tk-panel-body space-y-2">
          {tabs ? <dl className="tk-home-counts">
            <div><dt>标签页</dt><dd>{tabs.total}</dd></div>
            <div><dt>域名</dt><dd>{tabs.domains}</dd></div>
            <div title="所有已连接窗口中，同一域名下打开了两页及以上的标签页总数"><dt>同域标签页</dt><dd>{tabs.shared}</dd></div>
          </dl> : <p className="text-sm text-muted-foreground">{tabMessage}</p>}
          {tabs && tabs.groups.length > 0 && <details className="text-sm">
            <summary className="cursor-pointer text-sky-800">域名分布</summary>
            <div className="mt-2 grid max-h-44 gap-2 overflow-auto pr-2">
              {tabs.groups.map(g => <div key={g.domain} className="min-w-0">
                <div className="flex justify-between gap-2"><span className="truncate">{g.domain}</span><span>{g.count}</span></div>
                <ShareBar percent={100 * g.count / Math.max(1, tabs.total)} />
              </div>)}
            </div>
          </details>}
        </div>
      </section>
    </div>
    <div className="tk-dashboard-links">
      <button onClick={searchNotes}><Library size={17} />搜索笔记</button>
      <button onClick={() => onNavigate("stickyNotes")}><StickyNote size={17} />打开便签</button>
      <button onClick={() => onNavigate("translate")}><Languages size={17} />翻译文本</button>
    </div>
    <div className="tk-settings-columns">
      <ListPanel icon={Clock3} title={"稍后再看" + (later.data ? " · " + later.data.total : "")}
        action="查看全部" onClick={() => onTabs("稍后再看")}
        message={later.message || (!later.data?.items.length ? "暂无待阅读的网页" : "")}>
        {later.data?.items.map(p => <LinkRow key={p.id} title={p.title || p.url}
          detail={domain(p.url)} onClick={() => void read(p)} />)}
      </ListPanel>
      <ListPanel icon={Newspaper} title="智能日报" action="阅读日报" onClick={onDaily} disabled={openingNews}
        message={edition.message || (stories?.length ? "" : edition.data?.generating ? "日报正在生成…" :
          edition.data?.brief ? "本期暂无日报内容" : "等待自动生成，完成后会自动显示。")}>
        {stories?.slice(0, 3).map(s => <LinkRow key={s.id} title={s.title} detail={s.source}
          onClick={() => s.url && domain(s.url) ? void open(s.url) : onDaily()} />)}
      </ListPanel>
    </div>
    <div className="tk-settings-columns">
      <ListPanel icon={History} title="最近浏览" action="查看浏览记录" onClick={history}
        message={visits.message || (!visits.data?.length ? "暂无浏览记录" : "")}>
        {visits.data?.map(v => <LinkRow key={v.id} title={v.title || v.domain} detail={time(v.at)}
          onClick={() => void open(v.url)} />)}
      </ListPanel>
      <ListPanel icon={Bookmark} title="最近收藏" action="搜索收藏" onClick={searchNotes}
        message={favorites.message || (!favorites.data?.length ? "暂无已收录的网页收藏" : "")}>
        {favorites.data?.slice(0, 3).map(f => <LinkRow key={f.documentId} title={f.title}
          detail={domain(f.url)} onClick={() => f.url && domain(f.url) ? void open(f.url) : searchNotes()} />)}
      </ListPanel>
    </div>
  </div>
}
