import { useEffect, useMemo, useState } from "react"
import { pollWhileVisible } from "../lib/visiblePolling"
import { Archive, CircleHelp, ExternalLink, Monitor, RefreshCw, RotateCcw, Trash2 } from "lucide-react"

import {
  deleteTabGroupArchive,
  getTabGroupCommandStatus,
  listTabGroupArchives,
  restoreTabGroupArchive,
  stashTabGroupArchive,
} from "../api"
import {
  Button,
  ConfirmDialog,
  Notice,
  FilterBar,
  SearchBox,
  SelectMenu,
  Skeleton,
  EmptyState,
  Disclosure,
} from "../components"
import type { TabGroupArchive, TabGroupBrowserStatus, TabGroupColor, TabGroupRestoreTarget } from "../types"

const TAB_GROUP_COMMAND_STATUS_POLL_INTERVAL_MS = 500
const TAB_GROUP_COMMAND_STATUS_TIMEOUT_MS = 20_000

const COLOR_CLASS: Record<TabGroupColor, string> = {
  grey: "bg-slate-400",
  blue: "bg-blue-500",
  red: "bg-red-500",
  yellow: "bg-yellow-400",
  green: "bg-green-500",
  pink: "bg-pink-500",
  purple: "bg-purple-500",
  cyan: "bg-cyan-500",
  orange: "bg-orange-500",
}

export function TabGroupArchivesSection() {
  const [archives, setArchives] = useState<TabGroupArchive[]>([])
  const [browsers, setBrowsers] = useState<TabGroupBrowserStatus[]>([])
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [busyId, setBusyId] = useState("")
  const [deleteCandidate, setDeleteCandidate] = useState<TabGroupArchive | null>(null)
  const [status, setStatus] = useState("")
  const [error, setError] = useState("")
  const [pollError, setPollError] = useState("")
  const [refreshKey, setRefreshKey] = useState(0)

  useEffect(() => {
    // 归档操作完成后立即读新快照。旧请求即使晚返回也不能恢复已删除的分组。
    if (busyId) return
    return pollWhileVisible(3000, async current => {
      setRefreshing(true)
      try {
        const result = await listTabGroupArchives()
        if (!current()) return
        setArchives(result.items)
        setBrowsers(result.browsers ?? [])
        setPollError("")
      } catch (err) {
        if (current()) setPollError(err instanceof Error ? err.message : String(err))
      } finally {
        if (current()) {
          setLoading(false)
          setRefreshing(false)
        }
      }
    })
  }, [busyId, refreshKey])

  const restore = async (archive: TabGroupArchive, target: TabGroupRestoreTarget) => {
    setBusyId(archive.id)
    setStatus("")
    setError("")
    try {
      const { commandId } = await restoreTabGroupArchive(archive.id, target)
      const result = await waitForTabGroupCommand(commandId)
      if (result === "completed") {
        setStatus(
          target === "current"
            ? `“${archive.title}”已恢复到当前窗口。`
            : `“${archive.title}”已恢复到新窗口。`,
        )
      } else {
        setStatus(`“${archive.title}”的恢复仍在等待浏览器确认；稍后刷新可查看状态。`)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId("")
    }
  }

  const stash = async (archive: TabGroupArchive) => {
    setBusyId(archive.id)
    setStatus("")
    setError("")
    try {
      const { commandId } = await stashTabGroupArchive(archive.id)
      const result = await waitForTabGroupCommand(commandId)
      setStatus(
        result === "completed"
          ? `“${archive.title}”已收纳；归档保留，可随时恢复。`
          : `“${archive.title}”的收纳仍在等待浏览器确认；稍后刷新可查看状态。`,
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId("")
    }
  }

  const remove = async () => {
    if (!deleteCandidate) return
    const archive = deleteCandidate
    setBusyId(archive.id)
    setError("")
    try {
      const result = await deleteTabGroupArchive(archive.id)
      setDeleteCandidate(null)
      setStatus(
        result.status === "queued"
          ? !archive.browserOnline
            ? `“${archive.title}”已从归档删除；来源浏览器重新连接后会关闭原标签组。`
            : !archive.browserReady
              ? `“${archive.title}”已从归档删除；浏览器完成标签同步后会关闭原标签组。`
              : `“${archive.title}”已从归档删除，并已请求关闭浏览器中的标签组。`
          : `“${archive.title}”已删除。`,
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId("")
    }
  }
  const [query, setQuery] = useState("")
  const [source, setSource] = useState("")
  const term = query.trim().toLowerCase()
  const [selected, setSelected] = useState<Record<string, string>>({})
  const results = useMemo(() => archives.map(group => [group, ...(group.variants ?? [])].filter(
    (group) =>
      (!source || group.browser === source) &&
      (!term ||
        (group.title || "未命名标签组").toLowerCase().includes(term) ||
        group.tabs.some(
          (tab) => (tab.title || "").toLowerCase().includes(term) || tab.url.toLowerCase().includes(term),
        )),
  )).filter(group => group.length), [archives, source, term])
  return (
    <div className="space-y-3">
      <h1 className="sr-only">标签归档</h1>
      <FilterBar
        label="归档筛选"
        filters={
          <>
            <SelectMenu
              label="来源浏览器"
              value={source}
              onChange={setSource}
              options={[
                { value: "", label: "全部浏览器" },
                { value: "edge", label: "Edge" },
                { value: "chrome", label: "Chrome" },
              ]}
            />
            <Button variant="secondary" onClick={() => {
              setError("")
              setRefreshKey(key => key + 1)
            }} disabled={refreshing || Boolean(busyId)}>
              <RefreshCw className={`h-4 w-4 ${refreshing ? "animate-spin" : ""}`} />
              刷新
            </Button>
          </>
        }
      >
        <SearchBox
          label="搜索归档"
          value={query}
          onChange={setQuery}
          placeholder="搜索标签组、网页标题或网址"
        />
      </FilterBar>
      {status && <Notice tone="success">{status}</Notice>}
      {(error || pollError) && <Notice tone="warning">{error || pollError}</Notice>}

      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <h2 className="tk-panel-title">
            已保存的标签组
            {!loading && <span className="ml-2 text-xs font-normal text-slate-500">{results.length} 组</span>}
          </h2>
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer">收纳与恢复说明</summary>
            <p className="mt-2 leading-5">
              恢复整组时，普通网页默认切换到标签后才加载，可在「设置 → 标签页恢复」中调整。浏览器设置页和本地文件会直接打开。本地文件仅保存路径，恢复时需允许扩展访问文件网址。表单和滚动位置不会保存。删除归档也会关闭原标签组。
            </p>
          </details>
        </div>
        <div className="space-y-3">
          {loading ? (
            <Skeleton label="正在读取本机归档" />
          ) : (error || pollError) && !archives.length ? null : !archives.length ? (
            <EmptyState title="还没有标签归档" description={emptyArchiveMessage(browsers)} />
          ) : !results.length ? (
            <EmptyState
              title="没有匹配的标签组"
              action={
                <Button
                  variant="secondary"
                  onClick={() => {
                    setSource("")
                    setQuery("")
                  }}
                >
                  清除筛选
                </Button>
              }
            />
          ) : (
            results.map(groups => {
              const key = groups[0].browser + ":" + groups[0].title
              const archive = groups.find(g => g.id === selected[key]) ?? groups[0]
              return <div key={groups[0].id} className="space-y-2">
              {groups.length > 1 && <SelectMenu
                label="同名归档"
                value={archive.id}
                onChange={id => setSelected(prev => ({ ...prev, [key]: id }))}
                options={groups.map(g => ({
                  value: g.id,
                  label: `${g.isOpen ? "浏览器中" : "已收纳"} · ${formatArchiveTime(g.updatedAt)} · ${g.tabs.length} 页 · ${g.tabs[0]?.title || g.title} · ${g.id.slice(0, 5)}`
                }))}
              />}
              <ArchiveCard
                archive={archive}
                busy={Boolean(busyId)}
                onRestore={(target) => void restore(archive, target)}
                onStash={() => void stash(archive)}
                onDelete={() => setDeleteCandidate(archive)}
              />
              </div>
            })
          )}
        </div>
      </section>

      <ConfirmDialog
        open={deleteCandidate !== null}
        title="删除标签归档？"
        description={
          <>
            将删除<span className="font-medium">“{deleteCandidate?.title}”</span>的归档。
            {deleteCandidate?.browserOnline
              ? "如果这组标签页还开着，也会一并关闭。"
              : "浏览器重新连接后，会尝试关闭这组标签页。"}
          </>
        }
        confirmLabel="删除并关闭标签组"
        busy={Boolean(busyId && busyId === deleteCandidate?.id)}
        onConfirm={() => void remove()}
        onCancel={() => setDeleteCandidate(null)}
      />
    </div>
  )
}

async function waitForTabGroupCommand(commandId: string): Promise<"completed" | "pending"> {
  const deadline = Date.now() + TAB_GROUP_COMMAND_STATUS_TIMEOUT_MS
  while (Date.now() < deadline) {
    const result = await getTabGroupCommandStatus(commandId)
    if (result.status === "completed") return "completed"
    if (result.status === "cancelled") throw new Error("标签组操作已取消。")
    if (result.error) throw new Error(`浏览器操作失败：${result.error}`)
    await new Promise((resolve) => window.setTimeout(resolve, TAB_GROUP_COMMAND_STATUS_POLL_INTERVAL_MS))
  }
  return "pending"
}

function emptyArchiveMessage(browsers: TabGroupBrowserStatus[]): string {
  const online = browsers.filter((browser) => browser.online)
  const ready = online.filter((browser) => browser.ready)
  const labels = [...new Set(browsers.map(browserLabel))].join("、")

  if (ready.length > 0) {
    return `${[...new Set(ready.map(browserLabel))].join("、")} 已连接。包含普通网页的原生标签组会自动保存，包括 TabKeep 自动整理的分组。`
  }
  if (online.length > 0) {
    return `${[...new Set(online.map(browserLabel))].join("、")} 已连接，正在读取标签组。`
  }
  if (browsers.length > 0) {
    return `最近连接的 ${labels} 当前离线。打开对应浏览器并启动 TabKeep 扩展后会继续同步。`
  }
  return "尚未检测到浏览器连接。打开 Chrome 或 Edge 并启动 TabKeep 扩展后，包含普通网页的原生标签组（包括 TabKeep 自动整理的分组）会自动保存。"
}

function browserLabel(browser: TabGroupBrowserStatus): string {
  return browser.browser === "edge" ? "Edge" : "Chrome"
}

function ArchiveCard({
  archive,
  busy,
  onRestore,
  onStash,
  onDelete,
}: {
  archive: TabGroupArchive
  busy: boolean
  onRestore: (target: TabGroupRestoreTarget) => void
  onStash: () => void
  onDelete: () => void
}) {
  const browserLabel = archive.browser === "edge" ? "Microsoft Edge" : "Google Chrome"
  const state = !archive.browserOnline
    ? archive.isOpen
      ? "浏览器离线 · 状态未知"
      : "浏览器离线"
    : !archive.browserReady
      ? "浏览器正在同步"
      : archive.isOpen
        ? "浏览器中"
        : "已归档"
  const stateTone =
    archive.browserOnline && archive.browserReady && archive.isOpen
      ? "text-emerald-700 bg-emerald-50"
      : archive.browserOnline && archive.browserReady
        ? "text-slate-600 bg-slate-100"
        : "text-amber-800 bg-amber-50"
  const restoreBlockedReason = !archive.browserOnline
    ? "来源浏览器连接后才能恢复"
    : !archive.browserReady
      ? "来源浏览器仍在同步标签组"
      : undefined

  return (
    <article className="rounded-[10px] border border-border bg-white p-4">
      <div className="flex flex-wrap items-start gap-3">
        <span className={`mt-1 h-3 w-3 shrink-0 rounded-full ${COLOR_CLASS[archive.color]}`} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="truncate text-base font-semibold text-foreground">
              {archive.title || "未命名标签组"}
            </h3>
            <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${stateTone}`}>{state}</span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1">
              <Monitor className="h-3.5 w-3.5" />
              {browserLabel}
            </span>
            <span>{archive.tabs.length} 个网页</span>
            <span>更新于 {formatArchiveTime(archive.updatedAt)}</span>
          </div>
        </div>
      </div>

      <Disclosure title="查看网页" className="ml-6 mt-2">
        <div
          className="mt-3 max-h-64 space-y-2 overflow-y-auto overscroll-y-contain pr-2 pl-6"
          role="list"
          aria-label={`${archive.title || "未命名标签组"}中的网页`}
          tabIndex={0}
        >
          {archive.tabs.map((tab, index) => (
            <div
              key={`${tab.url}-${index}`}
              role="listitem"
              className="flex min-w-0 items-center gap-2 text-sm"
            >
              <ExternalLink className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-slate-700">
                {tab.title || displayHost(tab.url)}
              </span>
              <span className="hidden max-w-[35%] truncate text-xs text-muted-foreground sm:block">
                {displayHost(tab.url)}
              </span>
            </div>
          ))}
        </div>
      </Disclosure>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
        <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
          <CircleHelp className="h-3.5 w-3.5" />
          {archive.collapsed ? "折叠状态已保存" : "展开状态已保存"}
        </span>
        <div className="flex flex-wrap gap-2">
          {archive.isOpen && (
            <Button
              variant="secondary"
              onClick={onStash}
              disabled={busy || Boolean(restoreBlockedReason)}
              title={restoreBlockedReason}
            >
              <Archive className="h-4 w-4" />
              收纳并关闭
            </Button>
          )}
          <Button
            variant="secondary"
            onClick={() => onRestore("current")}
            disabled={busy || Boolean(restoreBlockedReason)}
            title={restoreBlockedReason ?? "优先复用已打开的同地址网页；缺失的网页会重新打开"}
          >
            <RotateCcw className="h-4 w-4" />
            恢复到当前窗口
          </Button>
          <Button
            variant="secondary"
            onClick={() => onRestore("new")}
            disabled={busy || Boolean(restoreBlockedReason)}
            title={restoreBlockedReason}
          >
            恢复到新窗口
          </Button>
          <Button
            variant="ghost"
            className="text-red-700 hover:bg-red-50 hover:text-red-800"
            onClick={onDelete}
            disabled={busy}
          >
            <Trash2 className="h-4 w-4" />
            删除
          </Button>
        </div>
      </div>
    </article>
  )
}

function displayHost(value: string): string {
  if (value.startsWith("file:")) return "本地文件"
  try {
    return new URL(value).host
  } catch {
    return value
  }
}

function formatArchiveTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return "刚刚"
  return date.toLocaleString(undefined, {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
}
