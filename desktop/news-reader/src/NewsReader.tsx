import { TrackingSearch, type Platform } from "./TrackingSearch"
import { isTracked } from "./tracking"
import { ArticleImage } from "./ArticleImage"
import { AppearanceButton, ArticleBar, useReaderAppearance } from "./ReaderAppearance"
import { SearchBox, SelectMenu } from "../../src/components/controls"
import tabkeepIcon from "../../src/assets/tabkeep-icon.png"
import { SplitPane } from "../../src/components/interaction"
import { Skeleton } from "../../src/components/data"
import { ReaderDialog } from "./ReaderDialog"
import { DailyBriefPanel } from "./DailyBriefPanel"
import { NewsBoard } from "./NewsBoard"
import { Market, SaveNews, Shelf } from "./NewsLibrary"
import { SourceManager } from "./SourceManager"
import { Store, Star, Clock3, ListFilter, Settings2 } from "lucide-react"
import { DeleteMonitorDialog, MonitorManager } from "./MonitorManager"
import { useNewsBackground } from "./NewsBackground"
import { MonitorDetail, ProjectDetail } from "./UpdateDetail"
import { describeUpdate, projectName } from "./updatePresentation"
import { useRecommendationViews } from "./useRecommendationViews"
import { ArticleTools } from "./ArticleTools"
import { ArticleBody, SourceFailures, useReadingPosition } from "./Reading"
import { useArticleReading } from "./useArticleReading"
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react"
import { FeedSearch, useFeedFilters, useFeedKeys } from "./FeedTools"
import { TrackingRules } from "./TrackingRules"
import { useFeedCache } from "./useFeedCache"
import { useItemProcessing } from "./useItemProcessing"
import {
  AlertCircle,
  ArrowUpRight,
  CalendarDays,
  LayoutDashboard,
  Keyboard,
  Check,
  ChevronDown,
  ChevronRight,
  Gamepad2,
  MessageSquare,
  Boxes,
  GitBranch,
  History as HistoryIcon,
  LoaderCircle,
  MonitorCheck,
  Newspaper,
  Plus,
  RefreshCw,
  Rss,
  Search,
  SlidersHorizontal,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  X,
} from "lucide-react"

import type { GitHubActivityEvent, NewsItem, NewsSource } from "../../src/types"
import { InterestManager } from "./InterestManager"
import { supportsRecommendations, NEWS_COLLECTION_SOURCE_TYPES, useReaderRoute, type NewsCollectionId, type FeedMode } from "./useReaderRoute"
import { ProviderDialog } from "./ProviderDialog"
import { TopicSearchPanel } from "./TopicSearchPanel"
import {
  addNewsSource,
  exchangeNewsWebSession,
  listNewsItems,
  markNewsRead,
  undoNewsRead,
  listNewsReadingHistory,
  listNewsSources,
  NewsApiError,
  refreshAllNewsSources,
  refreshTrackedAiNewsSources,
  refreshNewsSource,
  deleteNewsSource,
  listGitHubActivityEvents,
  recordArticleFeedback,
  recordOriginalOpened,
  watchReaderSession,
} from "./api"

const PAGE_SIZE = 50
const CONTENT_PREVIEW_CHARACTERS = 500

const NEWS_COLLECTION_LABELS: Record<NewsCollectionId, string> = {
  all: "全部来源",
  frontier: "动态追踪",
  forums: "论坛资讯",
  subscriptions: "论坛与博客",
  web_monitor: "网页监控",
  github: "GitHub 项目更新",
  civitai: "Civitai 模型版本",
  huggingface: "Hugging Face 动态",
  steam: "Steam 游戏动态",
  tieba: "百度贴吧",
  nga: "NGA",
  steam_forum: "Steam 社区",
  coolapk: "酷安",
  xiaoheihe: "小黑盒",
  rss: "RSS / 博客订阅",
}

const NEWS_COLLECTION_GROUPS: {
  id: "frontier" | "subscriptions" | "web_monitor"
  title: string
  description: string
  providers: { id: NewsSource["sourceType"]; title: string; description: string }[]
}[] = [
  {
    id: "frontier",
    title: "动态追踪",
    description: "项目、模型和游戏更新",
    providers: [
      { id: "github", title: "GitHub", description: "Releases · 项目动态" },
      { id: "civitai", title: "Civitai", description: "收藏模型 · 新版本" },
      { id: "huggingface", title: "Hugging Face", description: "模型 · 数据集 · 作者" },
      { id: "steam", title: "Steam", description: "游戏公告 · 国区价格" },
    ],
  },
  {
    id: "subscriptions",
    title: NEWS_COLLECTION_LABELS.subscriptions,
    description: "论坛、博客与 RSS 订阅",
    providers: [
      { id: "xiaoheihe", title: "小黑盒", description: "新闻 · 折扣 · 话题" },
      { id: "tieba", title: "百度贴吧", description: "吧内帖子" },
      { id: "nga", title: "NGA", description: "板块帖子" },
      { id: "steam_forum", title: "Steam 社区", description: "游戏讨论区" },
      { id: "coolapk", title: "酷安", description: "用户动态" },
      { id: "rss", title: "RSS / 博客", description: "RSS、Atom 与 RSSHub" },
    ],
  },
  {
    id: "web_monitor",
    title: "网页监控",
    description: "网页变化",
    providers: [{id:"web_monitor", title:"监控来源", description:"新增条目、文字与关键词"}],
  },
]

function collectionLabel(id: NewsCollectionId): string {
  return NEWS_COLLECTION_LABELS[id]
}

function previewContent(content: string): { text: string; truncated: boolean } {
  // 截取预览前只处理可能用到的字符，避免切换列表时遍历每篇长文。
  const characters = Array.from(content.slice(0, CONTENT_PREVIEW_CHARACTERS * 2 + 1))
  if (characters.length <= CONTENT_PREVIEW_CHARACTERS) {
    return { text: content, truncated: false }
  }
  return {
    text: `${characters.slice(0, CONTENT_PREVIEW_CHARACTERS).join("")}…`,
    truncated: true,
  }
}

function CachedImage({
  src,
  alt,
  className,
  fallback,
}: {
  src?: string | null
  alt: string
  className: string
  fallback: ReactNode
}) {
  const [failed, setFailed] = useState(false)

  useEffect(() => setFailed(false), [src])

  if (!src || failed) return <>{fallback}</>
  return (
    <img
      className={className}
      src={src}
      alt={alt}
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
    />
  )
}

function SourceIcon({
  src,
  label,
  sourceType,
}: {
  src?: string | null
  label: string
  sourceType?: NewsSource["sourceType"]
}) {
  return (
    <span className="reader-source-icon" title={label} aria-hidden="true">
      <CachedImage
        src={src}
        alt=""
        className="reader-source-icon-image"
        fallback={
          (sourceType === "xiaoheihe" || sourceType === "steam" || sourceType === "steam_forum")
            ? <Gamepad2 />
            : (sourceType === "github" || sourceType === "huggingface")
              ? <GitBranch />
              : sourceType === "civitai"
                ? <Sparkles />
                : <Newspaper />
        }
      />
    </span>
  )
}

function SourceSearch({ sources, selectedId, onSelect, children }: {
  sources: NewsSource[]
  selectedId: string | null
  onSelect: (source: NewsSource) => void
  children: ReactNode
}) {
  const [query, setQuery] = useState("")
  const [active, setActive] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const listId = useId()
  const keyword = query.trim().toLowerCase()
  const matches = keyword ? sources.filter(source => {
    let domain = ""
    try { domain = new URL(source.url).hostname } catch { /* 部分内置来源没有网址 */ }
    return [source.title, collectionLabel(source.sourceType), domain].some(value => value.toLowerCase().includes(keyword))
  }) : []
  const current = Math.min(active, matches.length - 1)

  function search(value: string) {
    setQuery(value)
    setActive(0)
  }

  function choose(source: NewsSource) {
    search("")
    onSelect(source)
  }

  return <>
    <div className="reader-sidebar-section-label">资讯来源</div>
    {sources.length > 0 && <div className="reader-source-search">
      <SearchBox label="搜索订阅源" placeholder="搜索订阅源" value={query} onChange={search}
        inputProps={{
          ref: input,
          role: "combobox",
          "aria-autocomplete": "list",
          "aria-expanded": !!keyword,
          "aria-controls": keyword ? listId : undefined,
          "aria-activedescendant": current >= 0 ? listId + "-" + current : undefined,
          onKeyDown: event => {
            if (event.nativeEvent.isComposing) return
            if (event.key === "Escape") {
              search("")
            } else if (current >= 0 && event.key === "Enter") {
              event.preventDefault()
              choose(matches[current])
            } else if (current >= 0 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault()
              const next = (current + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length
              setActive(next)
              document.getElementById(listId + "-" + next)?.scrollIntoView({ block: "nearest" })
            }
          },
        }} />
      {query && <button type="button" aria-label="清空订阅源搜索" onClick={() => {
        search("")
        input.current?.focus()
      }}><X size={14} aria-hidden="true" /></button>}
    </div>}
    {keyword ? <>
      <div className="reader-source-matches" role="listbox" aria-label="匹配的订阅源" id={listId}>
        {matches.map((source, index) => (
          <button type="button" key={source.id} role="option" id={listId + "-" + index}
            tabIndex={-1} aria-selected={index === current} title={source.title}
            onMouseDown={event => event.preventDefault()} onClick={() => choose(source)}>
            <SourceIcon src={source.iconUrl} label={source.title} sourceType={source.sourceType} />
            <span className="reader-source-match-copy">
              <span className="reader-source-name">{source.sourceType === "github" ? projectName(source.title) : source.title}</span>
              <small>{collectionLabel(source.sourceType)} · {source.itemCount} 条</small>
            </span>
            {selectedId === source.id && <Check size={14} aria-label="当前来源" />}
          </button>
        ))}
      </div>
      {!matches.length && <p className="reader-source-no-match" role="status">未找到匹配的订阅源</p>}
    </> : children}
  </>
}

function formatTime(value: string | null | undefined): string {
  if (!value) return "时间未知"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return "时间未知"
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date)
}

function trackedSourceEmptyCopy(source: NewsSource): { title: string; description: string } {
  if (source.sourceType === "steam") {
    return { title: "暂无游戏动态", description: "游戏公告和国区价格变化会显示在这里。" }
  }
  if (source.sourceType === "huggingface") {
    return { title: "暂无公开动态", description: "订阅模型或数据集可追踪提交，订阅作者可追踪新模型。" }
  }
  if (source.sourceType === "github") {
    return {
      title: "还没有 Release 或近期动态",
      description: "订阅时会回顾最近 3 条 Release 和近 7 天的项目动态；之后发现的新 Release、Issue/PR、评论和 Commit 会显示在这里。",
    }
  }
  return {
    title: "暂时没有公开模型版本",
    description: "订阅时会回顾最近 3 个公开版本；之后检测到的新版本会显示在这里。",
  }
}

function trackedSourceExternalUrl(source: NewsSource): string {
  return source.sourceType === "github"
    ? source.url.replace(/\/releases\.atom\/?$/, "")
    : source.url
}

function githubActivityTypeLabel(value: string): string {
  if (value.startsWith("timeline_")) return "项目变更"
  const labels: Record<string, string> = {
    release: "Release",
    issue_updated: "Issue 更新",
    issue_comment: "Issue 评论",
    pull_request_updated: "PR 更新",
    pull_request_comment: "PR 评论",
    pull_request_review: "PR 评审",
    pull_request_review_comment: "行内评审",
    commit: "Commit",
  }
  return labels[value] || "项目动态"
}

function GitHubActivityDetails({
  sourceId,
  day,
  eventCount,
}: {
  sourceId: string
  day?: string | null
  eventCount: number
}) {
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<GitHubActivityEvent[]>([])
  const [total, setTotal] = useState(eventCount)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")

  const loadPage = async (offset: number) => {
    setLoading(true)
    setError("")
    try {
      const response = await listGitHubActivityEvents(sourceId, day, { limit: 100, offset })
      setItems((current) => offset === 0 ? response.items : [...current, ...response.items])
      setTotal(response.total)
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "暂时无法读取原始动态")
    } finally {
      setLoading(false)
    }
  }

  return (
    <section className="reader-github-activity-details">
      <button
        type="button"
        className="reader-content-toggle"
        aria-expanded={open}
        onClick={() => {
          const next = !open
          setOpen(next)
          if (next && items.length === 0 && !loading) void loadPage(0)
        }}
      >
        {open ? "收起原始动态" : `查看 ${eventCount} 条原始动态`}
      </button>
      {open && (
        <div className="reader-github-activity-list">
          {items.map((event) => (
            <article className="reader-github-activity-event" key={event.eventKey}>
              <div className="reader-github-activity-meta">
                <span>{githubActivityTypeLabel(event.eventType)}</span>
                {event.actor && <span>{event.actor}</span>}
                <time dateTime={event.occurredAt}>{formatTime(event.occurredAt)}</time>
              </div>
              {isSafeWebUrl(event.url) ? (
                <a href={event.url} target="_blank" rel="noreferrer">{event.title}<ArrowUpRight aria-hidden="true" /></a>
              ) : (
                <strong>{event.title}</strong>
              )}
              {event.body && <p>{event.body}</p>}
            </article>
          ))}
          {loading && <p className="reader-github-activity-message">正在读取…</p>}
          {error && <p className="reader-github-activity-message is-error">{error}</p>}
          {!loading && !error && items.length === 0 && <p className="reader-github-activity-message">没有可显示的动态。</p>}
          {!loading && items.length < total && (
            <button type="button" className="reader-content-toggle" onClick={() => void loadPage(items.length)}>
              加载更多（{items.length}/{total}）
            </button>
          )}
        </div>
      )}
    </section>
  )
}

function sourceStatus(source: NewsSource): { label: string; className: string } {
  if (!source.isActive) return { label: "已停用", className: "status-muted" }
  if (source.refreshPaused) return { label: "已暂停", className: "status-muted" }
  if (source.lastError) return { label: "采集异常", className: "status-warning" }
  if (source.lastSuccessAt) return { label: "正常", className: "status-success" }
  return { label: "等待采集", className: "status-neutral" }
}

function isSafeWebUrl(value: string | null | undefined): value is string {
  if (!value) return false
  try {
    const url = new URL(value)
    return url.protocol === "http:" || url.protocol === "https:"
  } catch {
    return false
  }
}

function isXiaoheiheHomepage(value: string): boolean {
  try {
    const url = new URL(value.trim())
    return ["xiaoheihe.cn", "www.xiaoheihe.cn"].includes(url.hostname.toLowerCase())
      && url.pathname.replace(/\/$/, "") === ""
  } catch {
    return false
  }
}

function ticketFromLocation(): string | null {
  return new URLSearchParams(window.location.hash.slice(1)).get("ticket")
}

function clearLocationTicket(): void {
  window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}`)
}

function FeedModeTabs<T extends string>({ mode, options, label, onChange }: {
  mode: T; options: [[T, string], [T, string]]; label: string; onChange: (mode: T) => void
}) {
  return <div className="reader-mode-tabs" role="tablist" aria-label={label}>
    {options.map(([value, title], index) =>
      <button type="button" role="tab" key={value} id={"reader-tab-" + value}
        aria-controls="reader-feed-results" aria-selected={mode === value} tabIndex={mode === value ? 0 : -1}
        onClick={() => onChange(value)}
        onKeyDown={event => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return
          event.preventDefault()
          const next = options[event.key === "Home" ? 0 : event.key === "End" ? 1 : 1-index][0]
          document.getElementById("reader-tab-" + next)?.focus()
          onChange(next)
        }}>
        {title}
      </button>
    )}
  </div>
}

export function NewsReader() {
  const [ready, setReady] = useState(false)
  const [sessionError, setSessionError] = useState<string | null>(null)
  const pendingTicket = useRef<string | null>(null)

  useLayoutEffect(() => watchReaderSession(error => setSessionError(error.message)), [])

  useLayoutEffect(() => {
    const ticket = ticketFromLocation()
    if (ticket) {
      // 先清除地址栏中的一次性票据，断网和超时时也不能留在历史记录里。
      pendingTicket.current = ticket
      clearLocationTicket()
    }
    if (!pendingTicket.current) {
      setReady(true)
      return
    }
    let cancelled = false
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), 12000)
    // 等本轮挂载结束再兑换，避免严格模式重复挂载时消耗两次票据。
    queueMicrotask(async () => {
      if (cancelled || !pendingTicket.current) return
      const value = pendingTicket.current
      pendingTicket.current = null
      try {
        const result = await exchangeNewsWebSession(value, controller.signal)
        if (cancelled) return
        if (!result?.ok) throw new Error()
        setReady(true)
      } catch (error) {
        if (cancelled) return
        setSessionError(error instanceof NewsApiError ? error.message : "暂时无法验证资讯会话。")
      } finally {
        window.clearTimeout(timeout)
      }
    })
    return () => {
      cancelled = true
      window.clearTimeout(timeout)
      controller.abort()
    }
  }, [])

  // 失效后卸载整个阅读区，释放旧正文、弹窗、快捷键和轮询。
  if (sessionError !== null) {
    return (
      <main className="reader-access-state" data-session-expired>
        <div className="reader-access-icon"><AlertCircle aria-hidden="true" /></div>
        <h1>无法连接资讯库</h1>
        <p>{sessionError || "本机资讯会话已失效。"}</p>
        <p>请确认 TabKeep 正在运行，然后从桌面端点击“资讯”重新打开此页面。</p>
      </main>
    )
  }

  return <ReaderContent ready={ready} onExpired={setSessionError} />
}

function ReaderContent({ ready, onExpired }: { ready: boolean; onExpired: (message: string) => void }) {
  const addSourceDialogRef = useRef<HTMLDialogElement>(null)
  const background = useNewsBackground(ready)
  const [sources, setSources] = useState<NewsSource[]>([])
  const [allItemCount, setAllItemCount] = useState(0)
  const [allUnread, setAllUnread] = useState<number>()
  const appliedReads = useRef(new Set<string>())
  const [showKeys, setShowKeys] = useState(false)
  const [saveHint, setSaveHint] = useState("")
  const [undo, setUndo] = useState<{ token: string; message: string; seconds: number } | null>(null)
  const [shelfArticle, setShelfArticle] = useState<NewsItem | null>(null)
  const [launch, setLaunch] = useState<{ query: string; analyze: boolean; id: number }>()
  const launchId = useRef(0)
  const [marking, setMarking] = useState(false)
  const [originalTranslationIds, setOriginalTranslationIds] = useState<Set<string>>(() => new Set())
  const { route, navigate } = useReaderRoute()
  const { collection: selectedCollectionId, source: selectedSourceId } = route
  const topicSearchOpen = route.page === "search"
  const shelfOpen = route.page === "favorites" || route.page === "later" || route.page === "daily"
  useEffect(() => {
    if (!topicSearchOpen) setLaunch(undefined)
    setShelfArticle(null)
    setShowKeys(false)
  }, [route.page, topicSearchOpen])
  useEffect(() => {
    if (!undo) return
    const id = window.setTimeout(() => setUndo(null), undo.seconds * 1000)
    return () => window.clearTimeout(id)
  }, [undo])
  useEffect(() => {
    if (!saveHint) return
    const id = window.setTimeout(() => setSaveHint(""), 2600)
    return () => window.clearTimeout(id)
  }, [saveHint])
  const dailyOpen = route.page === "daily"
  const boardOpen = route.page === "board"
  const standalone = route.page !== "feed" && route.page !== "history"
  const showModes = route.page === "feed" && supportsRecommendations(selectedCollectionId)
  const monitorScope = route.page === "feed" && selectedCollectionId === "web_monitor" && !selectedSourceId
    ? route.stopped ? "stopped" : "current" : undefined
  const allSourcesSelected = route.page === "feed" && selectedCollectionId === "all" && !selectedSourceId
  const selectedView = route.page === "history" ? "history" : showModes ? route.mode : "latest"
  const [expandedCollections, setExpandedCollections] = useState<Set<string>>(() => new Set())
  const [expandedProviderType, setExpandedProviderType] = useState<NewsSource["sourceType"] | null>(null)
  const [chosenItemId, setChosenItemId] = useState<string | null>(null)
  const [dismissed, setDismissed] = useState<NewsItem | null>(null)
  const [interestContext, setInterestContext] = useState<{ item: NewsItem | null } | null>(null)
  const listVersion = useRef(0)
  const [feedUrl, setFeedUrl] = useState("")
  const [xiaoheiheSection, setXiaoheiheSection] = useState<"news" | "discount">("news")
  const [xiaoheihePlatform, setXiaoheihePlatform] = useState<"pc" | "switch" | "psn" | "xbox">("pc")
  const [pagingVersion, setPagingVersion] = useState<number | null>(null)
  const loadingMore = pagingVersion !== null
  const [submitting, setSubmitting] = useState(false)
  const [refreshingAll, setRefreshingAll] = useState(false)
  const [refreshingTrackedAi, setRefreshingTrackedAi] = useState(false)
  const [busySourceId, setBusySourceId] = useState<string | null>(null)
  const [feedbackPendingItemId, setFeedbackPendingItemId] = useState<string | null>(null)
  const [pageError, setPageError] = useState("")
  const [serviceDisconnected, setServiceDisconnected] = useState(false)
  const [notice, updateNotice] = useState({ text: "", warning: false, failedIds: [] as string[] })
  const setNotice = (text: string, warning = false, failedIds: string[] = []) => updateNotice({ text, warning, failedIds })
  const [batch, setBatch] = useState<string[]>([])
  function manageSources(failedIds: string[] = []) {
    setBatch(failedIds)
    setNotice("")
    navigate({ page: "sources", collection: "all", source: null, mode: route.mode })
    window.scrollTo({ top: 0 })
  }
  const [reloadVersion, setReloadVersion] = useState(0)
  const sourceScope = JSON.stringify([route.page, selectedCollectionId, selectedSourceId])
  const [sourceSnapshot, setSourceSnapshot] = useState<{ scope: string; version: number } | null>(null)
  const sourcesReady = sourceSnapshot?.version === reloadVersion && sourceSnapshot.scope === sourceScope
  const canFilterUnread = route.page === "feed" && selectedCollectionId !== "web_monitor"
  const search = useFeedFilters(sourceScope, canFilterUnread)
  const { filters, q } = search
  const unreadOnly = filters.read === "unread"
  const readOnly = filters.read === "read"
  const filtered = !!(q || filters.sourceId || filters.dateFrom || filters.dateTo)
  const sourceId = selectedSourceId || filters.sourceId || undefined
  const scope = {
    sourceId, sourceTypes: sourceId ? undefined : NEWS_COLLECTION_SOURCE_TYPES[selectedCollectionId] ?? undefined,
    q: q || undefined, dateFrom: filters.dateFrom || undefined, dateTo: filters.dateTo || undefined,
  }
  const feedKey = selectedView + ":" + JSON.stringify([sourceScope, monitorScope, q, filters])
    + (unreadOnly ? ":unread" : "")
  const [query, setQuery] = useState("")
  const appearance = useReaderAppearance(ready)
  const fontSize = appearance.values.size
  const [comparison, setComparison] = useState<{ id: string; text: string } | null>(null)
  const [pendingRemoval, setPendingRemoval] = useState<NewsSource | null>(null)
  useEffect(() => setQuery(""), [feedKey])
  const cache = useFeedCache(feedKey)
  const { page, updatePage } = cache
  const {
    items = [], total = 0, nextOffset = 0, selectedId: selectedItemId = null,
    historyExpanded = false, recommendationState = "not_applicable", snapshot = null,
  } = page ?? {}
  const loading = !standalone && !page && !pageError
  const listPanel = useRef<HTMLDivElement>(null)
  const sourceType = selectedSourceId ? sources.find(entry => entry.id === selectedSourceId)?.sourceType : null
  const waitForSources = !sourcesReady && (Boolean(selectedSourceId) || selectedCollectionId === "web_monitor")

  function reloadFeeds() {
    cache.invalidate()
    setReloadVersion(version => version + 1)
  }

  function handleMonitorChange(removedId?: string) {
    if (removedId && selectedSourceId === removedId) {
      navigate({ ...route, source: null }, true)
    }
    reloadFeeds()
  }

  const [providerDialogOpen, setProviderDialogOpen] = useState(false)
  const [addSourceDialogOpen, setAddSourceDialogOpen] = useState(false)
  const [addSourceError, setAddSourceError] = useState("")

  useEffect(() => {
    const dialog = addSourceDialogRef.current
    if (!dialog) return
    if (addSourceDialogOpen && !dialog.open) dialog.showModal()
    if (!addSourceDialogOpen && dialog.open) dialog.close()
  }, [addSourceDialogOpen])

  useEffect(() => {
    if (!ready) return
    let cancelled = false
    let timer: number | undefined
    // 管理页到达计划时间后只更新来源状态，不触发采集，也不清空用户的选择。
    async function loadSources() {
      const response = await listNewsSources().catch((error: unknown) => {
        if (!cancelled) handleApiError(error)
        return null
      })
      if (cancelled || !response) return
      setSources(response.items)
      setAllItemCount(response.totalItemCount)
      setAllUnread(response.unreadCount)
      appliedReads.current.clear()
      setSourceSnapshot({ scope: sourceScope, version: reloadVersion })
      setServiceDisconnected(false)
      if (route.page !== "sources") return
      let next = Infinity
      for (const row of response.items) {
        const time = Date.parse(row.nextRetryAt || row.nextRefreshAt || "")
        if (row.lastError && !row.refreshPaused && Number.isFinite(time)) next = Math.min(next, time)
      }
      if (Number.isFinite(next)) {
        const delay = next - Date.now()
        timer = window.setTimeout(checkIfVisible, delay > 0 ? delay + 1000 : 30000)
      }
    }
    function checkIfVisible() {
      if (document.hidden) {
        document.addEventListener("visibilitychange", checkIfVisible, { once: true })
      } else {
        void loadSources()
      }
    }
    void loadSources()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      document.removeEventListener("visibilitychange", checkIfVisible)
    }
  }, [reloadVersion, ready, sourceScope, route.page])

  useEffect(() => {
    setInterestContext(null)
    const collection = route.collection
    const parent = NEWS_COLLECTION_GROUPS.find(group => group.providers.some(provider => provider.id === collection))
    if (parent && (route.source || parent.id !== route.collection)) {
      setExpandedCollections(current => new Set(current).add(parent.id))
      if (route.source) setExpandedProviderType(NEWS_COLLECTION_SOURCE_TYPES[collection]?.[0] ?? null)
    }
  }, [route])

  useEffect(() => {
    let cancelled = false
    listVersion.current++
    setChosenItemId(null)
    setDismissed(null)
    setPagingVersion(null)
    setPageError("")
    if (!ready || waitForSources || standalone) return
    if (selectedSourceId) {
      if (!sourceType) {
        setNotice("该来源已不在订阅列表中，已返回所属分类。")
        navigate({ ...route, source: null }, true)
        return
      }
      if (sourceType !== selectedCollectionId) {
        navigate({ ...route, collection: sourceType }, true)
        return
      }
    }
    // 浏览记录随打开原文而变化。监控新增时也要立即看到新结果。
    const monitorCount = selectedCollectionId === "web_monitor" && monitorScope !== "stopped"
      ? sources.filter(entry => selectedSourceId ? entry.id === selectedSourceId : entry.sourceType === "web_monitor")
          .reduce((count, entry) => count + entry.itemCount, 0)
      : 0
    void cache.load(() => selectedView === "history"
      ? listNewsReadingHistory({ limit: PAGE_SIZE, offset: 0 })
      : listNewsItems({
          ...scope, monitorScope, unreadOnly, readOnly, view: selectedView, limit: PAGE_SIZE, offset: 0,
        }), selectedView === "history" || monitorCount > total)
      .catch((error: unknown) => {
        if (!cancelled) handleApiError(error)
      })
    return () => { cancelled = true }
  }, [reloadVersion, waitForSources, sourceType, route, navigate, selectedCollectionId, selectedSourceId, selectedView, standalone, ready, feedKey])

  useItemProcessing(feedKey, ready && !standalone && !loading, cache, handleApiError)

  const activeSourceCount = sources.filter((source) => source.isActive && !source.refreshPaused).length
  const trackedAiSourceCount = sources.filter(
    (source) => source.isActive && !source.refreshPaused && isTracked(source.sourceType),
  ).length
  // 最新列表还可能包含停止订阅后保留的资讯，推荐结果数量则不能当作来源总数。
  const showingLatest = !filtered && !readOnly && !unreadOnly && route.page === "feed" && selectedView === "latest" && sourcesReady && !loading && !pageError
  const itemCount = showingLatest && allSourcesSelected ? total : allItemCount
  const sourceById = new Map(sources.map(source => [source.id, source]))
  const selectedSource = selectedSourceId ? sourceById.get(selectedSourceId) : undefined
  const frontier = route.page === "feed" && (selectedCollectionId === "frontier" || isTracked(selectedCollectionId))
  // 订阅前回溯的版本单独收起。各组沿用服务端排序，翻页仍以原列表为准。
  const term = canFilterUnread ? "" : query.trim().toLowerCase()
  const matchesTerm = (item: NewsItem) =>
    [item.title, item.translatedTitle, item.sourceTitle, item.author, item.content, item.translatedContent]
      .some(value => value?.toLowerCase().includes(term))
  const matches = term ? items.filter(matchesTerm) : items
  const updates = frontier && !filtered ? matches.filter(item => !item.isHistorical) : matches
  const archive = frontier && !filtered && updates.length ? items.filter(item => item.isHistorical) : []
  const primary = updates.length ? updates : matches
  const visibleItems = historyExpanded ? [...primary, ...archive] : primary
  const detached = page?.detached
  const selectedItem = shelfOpen ? shelfArticle : visibleItems.find(item => item.id === selectedItemId)
    ?? (detached && detached.id === selectedItemId && (!term || matchesTerm(detached)) ? detached : null)
    ?? (loading ? null : visibleItems[0] ?? null)
  useEffect(() => { setComparison(null) }, [selectedItem?.id])
  function itemType(item: NewsItem) {
    const types = NEWS_COLLECTION_SOURCE_TYPES[selectedCollectionId]
    return item.sourceType ?? sourceById.get(item.sourceId)?.sourceType ?? (types?.length === 1 ? types[0] : undefined)
  }
  const canRecommend = (item: NewsItem) => {
    const type = itemType(item)
    return !frontier && !!type && supportsRecommendations(type)
  }
  useRecommendationViews(listPanel, "feed", ready && selectedView === "recommended" && !standalone && !loading,
    visibleItems.map(item => item.id).join(","))
  const readingPanel = useArticleReading(
    !loading && selectedItem && canRecommend(selectedItem) && !standalone && ready && chosenItemId === selectedItem?.id
      ? chosenItemId : null,
    (selectedItem?.content ?? "").trim().length < 80,
  )
  useLayoutEffect(() => {
    if (listPanel.current) listPanel.current.scrollTop = cache.position().list
  }, [feedKey])
  const reading = useReadingPosition(
    readingPanel, ready && allSourcesSelected, standalone && !shelfOpen ? null : selectedItem,
    cache.position(), !!selectedItem && (shelfOpen || selectedItemId === selectedItem.id),
    (item, progress) => {
      cache.recordReading(item, progress, selectedItem?.id)
      if (item.isRead !== false || appliedReads.current.has(item.id)) return
      appliedReads.current.add(item.id)
      setAllUnread(total => total == null ? total : Math.max(0, total - 1))
      setSources(previous => previous.map(source => source.id === item.sourceId && source.unreadCount
        ? { ...source, unreadCount: source.unreadCount - 1 } : source))
    }, () => setNotice("阅读进度保存失败，请检查本机服务后重试。", true),
  )
  const resume = allSourcesSelected && selectedView === "latest" && !filtered && !unreadOnly && !readOnly
    && reading.last && reading.last.id !== selectedItemId && (reading.last.readingProgress ?? 0) > 0
    && (reading.last.readingProgress ?? 0) < 1 ? reading.last : null
  const selectedCollectionSourceTypes = selectedSourceId
    ? null
    : NEWS_COLLECTION_SOURCE_TYPES[selectedCollectionId]
  const selectedCollectionTitle = selectedSource?.sourceType === "github" ? projectName(selectedSource.title)
    : selectedSource?.title ?? collectionLabel(selectedCollectionId)
  const selectedCollectionSources = selectedSourceId
    ? sources.filter((source) => source.id === selectedSourceId)
    : selectedCollectionSourceTypes
      ? sources.filter((source) => selectedCollectionSourceTypes.includes(source.sourceType))
      : sources
  function selectCollection(collectionId: NewsCollectionId): void {
    navigate({ page: "feed", collection: collectionId, source: null, mode: route.mode })
  }

  function toggleCollectionExpanded(collectionId: (typeof NEWS_COLLECTION_GROUPS)[number]["id"]): void {
    setExpandedCollections((current) => {
      const next = new Set(current)
      if (next.has(collectionId)) next.delete(collectionId)
      else next.add(collectionId)
      return next
    })
  }

  function toggleProviderExpanded(sourceType: NewsSource["sourceType"]): void {
    setExpandedProviderType((current) => current === sourceType ? null : sourceType)
  }

  function selectSource(source: NewsSource, mode: FeedMode = route.mode): void {
    navigate({ page: "feed", collection: source.sourceType, source: source.id, mode })
  }

  function handleApiError(error: unknown): void {
    if (error instanceof NewsApiError && error.status === 401) {
      onExpired(error.message)
      return
    }
    setServiceDisconnected(error instanceof TypeError)
    setPageError(error instanceof Error ? error.message : String(error))
  }

  const [trackingPlatform, setTrackingPlatform] = useState<Platform>()
  const [accountPlatform, setAccountPlatform] = useState<"github" | "civitai">()
  function startTracking(type: string) {
    setAddSourceError("")
    if (type === "github" || type === "civitai") {
      setAccountPlatform(type)
      setProviderDialogOpen(true)
    } else if (type === "steam" || type === "steam_forum" || type === "huggingface") {
      setTrackingPlatform(type)
      setAddSourceDialogOpen(true)
    }
  }

  async function handleAddSource(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    await submitSource(feedUrl.trim())
  }

  async function submitSource(cleanUrl: string): Promise<void> {
    if (!cleanUrl) {
      setAddSourceError("请先粘贴订阅链接。")
      return
    }
    setSubmitting(true)
    setAddSourceError("")
    setPageError("")
    setNotice("")
    try {
      const result = await addNewsSource(cleanUrl, xiaoheiheSection, xiaoheihePlatform)
      setFeedUrl("")
      setXiaoheiheSection("news")
      setXiaoheihePlatform("pc")
      selectSource(result.source, "latest")
      setAddSourceDialogOpen(false)
      setNotice(
        result.source.lastError
          ? `订阅已保存，但首次采集失败：${result.source.lastError}`
          : result.historicalItems
            ? `已添加“${result.source.title}”，收录 ${result.historicalItems} 条历史动态。`
            : `已添加“${result.source.title}”，新增 ${result.newItems} 条资讯。`,
        !!result.source.lastError,
      )
      reloadFeeds()
    } catch (error) {
      setAddSourceError(error instanceof Error ? error.message : String(error))
      handleApiError(error)
    } finally {
      setSubmitting(false)
    }
  }

  async function handleRefreshAll(): Promise<void> {
    setRefreshingAll(true)
    setPageError("")
    setNotice("")
    try {
      const result = await refreshAllNewsSources()
      const failedIds = result.items.filter(item => item.error).map(item => item.sourceId)
      const failed = failedIds.length
      const historicalNotice = result.historicalItems ? `，回顾 ${result.historicalItems} 条订阅前内容` : ""
      setNotice(
        failed > 0
          ? `刷新完成，新增 ${result.newItems} 条${historicalNotice}；${failed} 个订阅源采集失败。`
          : `刷新完成，新增 ${result.newItems} 条资讯${historicalNotice}。`,
        failed > 0, failedIds,
      )
      reloadFeeds()
    } catch (error) {
      handleApiError(error)
    } finally {
      setRefreshingAll(false)
    }
  }

  async function handleRefreshTrackedAi(): Promise<void> {
    setRefreshingTrackedAi(true)
    setPageError("")
    setNotice("")
    try {
      const result = await refreshTrackedAiNewsSources()
      const failedIds = result.items.filter(item => item.error).map(item => item.sourceId)
      const failed = failedIds.length
      const historicalNotice = result.historicalItems ? `，回顾 ${result.historicalItems} 条订阅前内容` : ""
      setNotice(
        failed > 0
          ? `动态追踪检查完成，新增 ${result.newItems} 条${historicalNotice}；${failed} 个订阅源采集失败。`
          : `动态追踪检查完成，新增 ${result.newItems} 条资讯${historicalNotice}。`,
        failed > 0, failedIds,
      )
      reloadFeeds()
    } catch (error) {
      handleApiError(error)
    } finally {
      setRefreshingTrackedAi(false)
    }
  }

  async function handleRefreshSource(source: NewsSource): Promise<void> {
    setBusySourceId(source.id)
    setPageError("")
    setNotice("")
    try {
      const result = await refreshNewsSource(source.id)
      const historicalNotice = result.historicalItems ? `，回顾 ${result.historicalItems} 条订阅前内容` : ""
      setNotice(
        result.source.lastError
          ? `${result.source.title} 采集失败：${result.source.lastError}`
          : `${result.source.title} 已更新，新增 ${result.newItems} 条资讯${historicalNotice}。`,
        !!result.source.lastError,
      )
      reloadFeeds()
    } catch (error) {
      handleApiError(error)
    } finally {
      setBusySourceId(null)
    }
  }

  async function handleDeleteSource(source: NewsSource): Promise<void> {
    const version = listVersion.current
    setBusySourceId(source.id)
    setPageError("")
    setNotice("")
    try {
      await deleteNewsSource(source.id)
      setNotice(`已取消订阅“${source.title}”，历史资讯仍会保留。`)
      if (selectedSourceId === source.id && version === listVersion.current) {
        navigate({ ...route, source: null }, true)
      }
      reloadFeeds()
    } catch (error) {
      handleApiError(error)
    } finally {
      setBusySourceId(null)
    }
  }

  async function handleArticleFeedback(
    item: NewsItem,
    choice: "like" | "not_interested" | "clear_feedback",
  ): Promise<void> {
    if (feedbackPendingItemId !== null || loadingMore) return
    const undo = item.id === dismissed?.id
    const feedback = !undo && item.userFeedback === choice ? "clear_feedback" : choice
    const version = listVersion.current
    setFeedbackPendingItemId(item.id)
    setPageError("")
    try {
      const result = await recordArticleFeedback(item.id, feedback)
      if (version !== listVersion.current) {
        if (result.accepted) reloadFeeds()
        return
      }
      if (!result.accepted) throw new Error("反馈未保存，请刷新后重试。")
      if (undo) {
        setDismissed(null)
        reloadFeeds()
        return
      }
      const remove = selectedView === "recommended" && feedback === "not_interested"
      const index = visibleItems.findIndex(entry => entry.id === item.id)
      const nextId = visibleItems[index + 1]?.id ?? visibleItems[index - 1]?.id ?? null
      cache.feedback(item.id, feedback === "clear_feedback" ? null : feedback, remove, nextId)
      if (remove) setDismissed(item)
    } catch (error) {
      handleApiError(error)
    } finally {
      setFeedbackPendingItemId(null)
    }
  }

  const rememberIndex = useFeedKeys({
    enabled: ready && !standalone && !loading && !search.waiting,
    list: listPanel, panel: readingPanel, selected: selectedItem?.id,
    scope: feedKey, busy: reading.saving || loadingMore,
    loadNext: !loadingMore && feedbackPendingItemId === null && nextOffset < total && !term
      ? () => void handleLoadMore() : undefined,
  })

  function readInDialog(item: NewsItem) {
    setShelfArticle(item)
    reading.open(item)
  }

  function openItem(item: NewsItem) {
    rememberIndex(item.id)
    cache.stopRefresh()
    updatePage(current => ({
      ...current, selectedId: item.id, detached: current.items.some(row => row.id === item.id) ? undefined : item,
    }))
    setChosenItemId(item.id)
    reading.open(item)
    if (window.matchMedia("(max-width: 860px)").matches) {
      window.requestAnimationFrame(() => readingPanel.current?.scrollIntoView({ block: "start" }))
    }
  }

  const markLabel = sources.find(source => source.id === sourceId)?.title ?? selectedCollectionTitle
  async function markScopeRead() {
    if (marking || search.waiting || readOnly || selectedView !== "latest" || !canFilterUnread) return
    setMarking(true)
    try {
      const result = await markNewsRead(scope)
      const message = "「" + markLabel + "」已将 " + result.markedCount + " 条资讯标为已读。"
      if (result.undoToken) {
        setUndo({ token: result.undoToken, message, seconds: result.undoSeconds })
      } else setNotice(message)
      reloadFeeds()
    } catch (error) {
      handleApiError(error)
    } finally {
      setMarking(false)
    }
  }

  async function undoMarking() {
    if (marking || !undo) return
    setMarking(true)
    try {
      const result = await undoNewsRead(undo.token)
      setUndo(null)
      setSaveHint("已恢复 " + result.restoredCount + " 条未读资讯")
      reloadFeeds()
    } catch (error) {
      if (error instanceof NewsApiError && error.status === 409) setUndo(null)
      handleApiError(error)
    } finally {
      setMarking(false)
    }
  }

  function handleLoadMore() {
    cache.stopRefresh()
    setPagingVersion(listVersion.current)
    setPageError("")
  }

  useEffect(() => {
    // 翻页时仍可打开文章。写入已读会改变未读列表的偏移和计数，等写完再按新位置续取。
    if (pagingVersion !== listVersion.current || reading.saving) return
    let cancelled = false
    const request = selectedView === "history"
      ? listNewsReadingHistory({ limit: PAGE_SIZE, offset: nextOffset })
      : listNewsItems({
        ...scope, monitorScope, unreadOnly, readOnly, snapshot,
        view: selectedView, limit: PAGE_SIZE, offset: nextOffset,
      })
    void request.then(result => {
      if (cancelled || pagingVersion !== listVersion.current) return
      cache.appendPage(result, nextOffset)
    }).catch((error: unknown) => {
      if (!cancelled && pagingVersion === listVersion.current) handleApiError(error)
    }).finally(() => {
      if (!cancelled && pagingVersion === listVersion.current) setPagingVersion(null)
    })
    return () => { cancelled = true }
  }, [pagingVersion, reading.saving, feedKey, nextOffset, snapshot])

  function renderRow(item: NewsItem) {
    const showOriginal = originalTranslationIds.has(item.id)
    const type = itemType(item)
    const update = describeUpdate(item, type, showOriginal)
    const rowSummary = previewContent(update.preview || "").text
    const itemTime = selectedView === "history" ? item.lastOpenedAt ?? item.fetchedAt : item.publishedAt ?? item.fetchedAt
    return (
      <article data-rec-id={canRecommend(item) ? item.id : undefined} data-rec-topic={item.recommendationTopic ?? undefined}
        className={"reader-item-row " + (selectedItem?.id === item.id ? "is-selected " : "") + (item.isRead && canFilterUnread ? "is-read" : "")} key={item.id}>
        <button type="button" data-reader-id={item.id} className="reader-item-row-button" aria-pressed={selectedItem?.id === item.id} onClick={() => openItem(item)}>
          <div className="reader-item-row-meta">
            {canFilterUnread && item.isRead === false && <span className="reading-dot" role="img" aria-label="未读" />}
            <SourceIcon src={item.sourceIconUrl} label={item.sourceTitle} sourceType={type} />
            <span className="reader-item-source">{update.label}</span>
            {item.isHistorical && <span className="reader-historical-badge" title="该内容发布于订阅之前">订阅前</span>}
            <time dateTime={itemTime}>{formatTime(itemTime)}</time>
          </div>
          {update.kind === "model" && item.imageUrl && <CachedImage className="reader-model-thumb" src={item.imageUrl} alt="" fallback={null} />}
          <h3>{update.title}</h3>
          {rowSummary && rowSummary !== update.title && <p className="reader-item-row-summary">{rowSummary}</p>}
          {item.agentStatus === "waiting_model" && <span className="reader-agent-status">等待配置模型</span>}
          {(item.agentStatus === "pending" || item.agentStatus === "processing" || item.agentStatus === "retry") && <span className="reader-agent-status">正在整理摘要</span>}
          {item.agentStatus === "failed" && <span className="reader-agent-status is-error">摘要生成失败</span>}
        </button>
      </article>
    )
  }

  function renderArticle(item: NewsItem) {
    const parallel = comparison?.id === item.id ? comparison.text : ""
    const showOriginal = originalTranslationIds.has(item.id)
    const type = itemType(item)
    const update = describeUpdate(item, type, showOriginal)
    const hasTranslation = update.kind !== "monitor" && Boolean(item.translatedTitle || item.translatedContent)
    const displayTitle = update.title
    const displayContent = showOriginal ? item.content : item.translatedContent || item.content
    const showFeedback = !standalone && canRecommend(item)
    const itemTime = selectedView === "history" ? item.lastOpenedAt ?? item.fetchedAt : item.publishedAt ?? item.fetchedAt
    return (
      <article key={item.id} className="reader-detail-article">
        {update.kind === "article" && displayContent && <ArticleBar appearance={appearance} />}
        <div className="reader-detail-meta">
          <SourceIcon src={item.sourceIconUrl} label={item.sourceTitle} sourceType={type} />
          <span className="reader-item-source">{update.label}</span>
          {item.isHistorical && <span className="reader-historical-badge" title="该内容发布于订阅之前">订阅前</span>}
          {item.author && item.author !== "GitHub" && <span>{item.author}</span>}
          <time dateTime={itemTime}>{formatTime(itemTime)}</time>
        </div>
        <h2>{displayTitle}</h2>
        {update.kind === "article" && displayContent &&
          <ArticleTools itemId={item.id} translated={item.translatedContent} comparing={!!parallel}
            onCompare={text => setComparison(text ? { id: item.id, text } : null)} />}
        {hasTranslation && !parallel && (
          <button type="button" className="reader-content-toggle" aria-pressed={showOriginal} onClick={() => setOriginalTranslationIds((current) => {
            const next = new Set(current)
            if (next.has(item.id)) next.delete(item.id)
            else next.add(item.id)
            return next
          })}>
            {showOriginal ? "显示中文译文" : "显示原文"}
          </button>
        )}
        {showFeedback && selectedView === "recommended" && <div className="reader-reason-line">
          {item.recommendationReason && <span>{item.recommendationReason}</span>}
          <button type="button" onClick={() => setInterestContext({ item })}>调整推荐</button>
          {item.relatedSources?.filter(s => isSafeWebUrl(s.url)).map(s =>
            <a key={s.title + s.url} href={s.url} target="_blank" rel="noopener noreferrer">另见 {s.title}</a>)}
        </div>}
        {update.kind === "article" && item.agentSummary && (
          <section className="reader-agent-summary">
            <strong>Agent 摘要</strong>
            <p>{item.agentSummary}</p>
            {item.agentHighlights && item.agentHighlights.length > 0 && (
              <ul>{item.agentHighlights.map((highlight, index) => <li key={item.id + "-highlight-" + index}>{highlight}</li>)}</ul>
            )}
          </section>
        )}
        {update.kind === "monitor" && <MonitorDetail change={update.change} />}
        {(update.kind === "github" || update.kind === "model") && (
          <ProjectDetail item={item} update={update} original={showOriginal} />
        )}
        {item.agentStatus && !["completed", "skipped", "superseded"].includes(item.agentStatus) && (
          <p className={"reader-detail-agent-status " + (item.agentStatus === "failed" ? "is-error" : "")}>
            {item.agentStatus === "waiting_model" ? "等待配置模型以生成中文摘要和译文。" : item.agentStatus === "failed" ? "摘要生成失败，可查看原文。" : "正在整理摘要和译文…"}
          </p>
        )}
        {item.imageUrl && <ArticleImage key={item.imageUrl} item={item} title={displayTitle} items={shelfOpen ? [item] : visibleItems} />}
        {update.kind === "article" && displayContent && (parallel && item.content ?
          <div className="article-comparison">
            <section aria-label="原文"><strong>原文</strong><ArticleBody text={item.content} /></section>
            <section aria-label="中文译文"><strong>中文译文</strong><ArticleBody text={parallel} /></section>
          </div> : <ArticleBody text={displayContent} />)}
        {(item.githubActivityRepositoryDigest || item.githubActivityDay) && (item.githubActivityEventCount ?? 0) > 0 && (
          <GitHubActivityDetails sourceId={item.sourceId} day={item.githubActivityDay} eventCount={item.githubActivityEventCount ?? 0} />
        )}
        <div className="reader-item-actions">
          {isSafeWebUrl(item.url) && <span key={item.id} className="news-save-actions">
            {route.page !== "later" && <SaveNews id={item.id} kind="later" onResult={standalone ? undefined : setSaveHint}/>}
            {route.page !== "favorites" && <SaveNews id={item.id} kind="favorites" onResult={standalone ? undefined : setSaveHint}/>}
          </span>}
          {showFeedback && <div className="reader-feedback-actions" aria-label="资讯反馈">
            <button type="button" className={"reader-feedback-button " + (item.userFeedback === "like" ? "is-selected" : "")} aria-label={(item.userFeedback === "like" ? "取消赞 " : "赞 ") + displayTitle} aria-pressed={item.userFeedback === "like"} disabled={loading || loadingMore || feedbackPendingItemId !== null} onClick={() => void handleArticleFeedback(item, "like")}>
              <ThumbsUp aria-hidden="true" /><span>{item.userFeedback === "like" ? "已赞" : "赞"}</span>
            </button>
            <button type="button" className={"reader-feedback-button " + (item.userFeedback === "not_interested" ? "is-selected" : "")} aria-label={(item.userFeedback === "not_interested" ? "取消点踩 " : "不感兴趣 ") + displayTitle} aria-pressed={item.userFeedback === "not_interested"} disabled={loading || loadingMore || feedbackPendingItemId !== null} onClick={() => void handleArticleFeedback(item, "not_interested")}>
              <ThumbsDown aria-hidden="true" /><span>{item.userFeedback === "not_interested" ? "已踩" : "踩"}</span>
            </button>
          </div>}
          {isSafeWebUrl(item.url) && (
            <a className="reader-item-link" href={item.url} target="_blank" rel="noopener noreferrer" onClick={() => {
              reading.open(item)
              void recordOriginalOpened(item.id).catch(() => undefined)
            }}>
              {selectedView === "history" ? "再次阅读原文" : update.action} <ArrowUpRight aria-hidden="true" />
            </a>
          )}
        </div>
      </article>
    )
  }

  if (!ready) {
    return (
      <main className="reader-access-state">
        <LoaderCircle aria-label="正在验证资讯页面" className="reader-spinner" />
        <p>正在连接 TabKeep 资讯库…</p>
      </main>
    )
  }

  function renderLatest(rows: NewsItem[]) {
    if (selectedSourceId || selectedView !== "latest") return rows.map(renderRow)
    const groups = new Map<string, NewsItem[]>()
    for (const row of rows) {
      // 仅折叠不同来源指向相同原文的条目，保留网页监控和项目更新的时间线。
      const type = itemType(row)
      const key = type && !isTracked(type) && type !== "web_monitor" && isSafeWebUrl(row.url)
        ? row.url : row.id
      const group = groups.get(key)
      if (group && !group.some(item => item.sourceId === row.sourceId)) group.push(row)
      else groups.set(group ? row.id : key, [row])
    }
    return Array.from(groups.values(), ([first,...copies]) => copies.length ? (
      <div key={first.id}>
        {renderRow(first)}
        <details className="reader-reprints" open={copies.some(copy=>copy.id===selectedItem?.id) || undefined}>
          <summary>其他来源（{copies.length}）</summary>
          {copies.map(renderRow)}
        </details>
      </div>
    ) : renderRow(first))
  }

  return (
    <div className="reader-shell">
      <header className="reader-topbar">
        <div className="reader-brand">
          <a href={window.location.pathname} aria-label="TabKeep 资讯首页">
            <img className="reader-brand-mark" src={tabkeepIcon} alt="" />
            <span className="reader-brand-name">Tab<span>Keep</span></span>
            <span className="reader-brand-section">资讯</span>
          </a>
          {!boardOpen && sourcesReady && <span className="reader-local-state">{sources.length} 个订阅源</span>}
        </div>
        <div className="reader-topbar-actions">
          <AppearanceButton appearance={appearance} />
          {!boardOpen && <>
            {background.trigger}
            <button
              className="reader-button reader-button-secondary"
              type="button"
              aria-label="全部刷新订阅源"
              title="刷新全部未暂停的订阅源"
              disabled={refreshingAll || refreshingTrackedAi || activeSourceCount === 0}
              onClick={() => void handleRefreshAll()}>
              {refreshingAll ? <LoaderCircle aria-hidden="true" className="reader-spin" /> : <RefreshCw aria-hidden="true" />}
              <span>{refreshingAll ? "刷新中" : "全部刷新"}</span>
            </button>
            <button
              className="reader-button reader-button-secondary"
              type="button"
              title="检查动态追踪中的所有订阅"
              aria-label={refreshingTrackedAi ? "正在检查订阅更新" : "检查动态追踪订阅更新"}
              disabled={refreshingAll || refreshingTrackedAi || trackedAiSourceCount === 0}
              onClick={() => void handleRefreshTrackedAi()}>
              {refreshingTrackedAi ? <LoaderCircle aria-hidden="true" className="reader-spin" /> : <Sparkles aria-hidden="true" />}
              <span>{refreshingTrackedAi ? "检查中" : "检查订阅更新"}</span>
            </button>
            <button className="reader-button reader-button-primary" type="button" title="添加来源" aria-label="添加资讯来源" onClick={() => {
              setAddSourceError("")
              setAddSourceDialogOpen(true)
            }}>
              <Plus aria-hidden="true" />
              <span>添加来源</span>
            </button>
          </>}
        </div>
      </header>

      <main className="reader-content">
        {pageError && (
          <div className="reader-notice reader-notice-error" role="alert">
            <AlertCircle aria-hidden="true" />
            <span>
              {serviceDisconnected
                ? "无法连接本机资讯服务。请确认 TabKeep 正在运行，然后重新读取；如果应用刚退出，请从桌面端重新打开资讯入口。"
                : pageError}
            </span>
            <button className="reader-retry-button" type="button" disabled={loading} onClick={reloadFeeds}>
              重新读取
            </button>
          </div>
        )}
        {notice.text && !pageError && (
          <div className={`reader-notice reader-notice-${notice.warning ? "error" : "success"}`} role={notice.warning ? "alert" : "status"}>
            {notice.warning ? <AlertCircle aria-hidden="true" /> : <Check aria-hidden="true" />}
            {notice.text}
            {notice.failedIds.length > 0 && <button type="button" className="reader-retry-button"
              onClick={() => manageSources(notice.failedIds)}>查看本次失败</button>}
          </div>
        )}

        <div className="reader-layout">
          <aside className="reader-sidebar" aria-label="资讯分类与订阅源">
            <div className="reader-sidebar-heading">
              <h2>资讯导航</h2>
              <div className="reader-sidebar-heading-actions">
                <span>{activeSourceCount} 个启用</span>
                <button type="button" className="reader-icon-button reader-sidebar-add" aria-label="添加来源" aria-haspopup="dialog" onClick={() => {
                  setAddSourceError("")
                  setAddSourceDialogOpen(true)
                }}>
                  <Plus aria-hidden="true" />
                </button>
              </div>
            </div>
            <nav className="reader-view-list" aria-label="资讯视图">
              <button type="button" className={"reader-source-row " + (boardOpen ? "is-selected" : "")}
                aria-pressed={boardOpen} onClick={() => navigate({ page: "board", collection: "all", source: null, mode: route.mode })}>
                <LayoutDashboard aria-hidden="true" /><span className="reader-source-name">资讯看板</span>
              </button>
              <button type="button" className={"reader-source-row " + (dailyOpen ? "is-selected" : "")}
                aria-pressed={dailyOpen} onClick={() => navigate({ page: "daily", collection: "all", source: null, mode: route.mode })}>
                <CalendarDays aria-hidden="true" /><span className="reader-source-name">智能日报</span>
              </button>
              <button type="button" className={"reader-source-row " + (topicSearchOpen ? "is-selected" : "")}
                aria-pressed={topicSearchOpen} onClick={() => navigate({ page: "search", collection: "all", source: null, mode: route.mode })}>
                <Search aria-hidden="true" /><span className="reader-source-name">话题搜索</span>
              </button>
              <MonitorManager changed={handleMonitorChange} background={background.monitor} onOpenSource={id => {
                const source = sources.find(row => row.id === id && row.sourceType === "web_monitor")
                if (source) selectSource(source, "latest")
              }} />
              <button type="button" className="reader-source-row" onClick={() => setInterestContext({item:null})}>
                <ListFilter aria-hidden="true"/><span className="reader-source-name">兴趣与屏蔽</span>
              </button>
              <div className="reader-sidebar-section-label">我的阅读</div>
              {([["later","稍后再看",Clock3],["favorites","我的收藏",Star],["history","浏览记录",HistoryIcon]] as const).map(([page,label,Icon]) =>
                <button key={page} type="button" className={"reader-source-row " + (route.page === page ? "is-selected" : "")}
                  aria-pressed={route.page===page} onClick={()=>navigate({page,collection:"all",source:null,mode:route.mode})}>
                  <Icon aria-hidden="true"/><span className="reader-source-name">{label}</span>
                  {page==="history" && route.page===page && <span className="reader-source-count">{total}</span>}
                </button>)}
            </nav>
            <SourceSearch sources={sources} selectedId={selectedSourceId} onSelect={selectSource}>
            <div className="reader-source-tree">
              <SourceFailures sources={sources} busy={!!busySourceId || refreshingAll || refreshingTrackedAi}
                retry={handleRefreshSource} select={selectSource} format={formatTime} />
              <button type="button" className={"reader-tree-all " + (route.page === "sources" ? "is-selected" : "")}
                aria-pressed={route.page === "sources"} onClick={() => manageSources()}>
                <span className="reader-source-icon"><Settings2 size={16} /></span><span className="reader-source-name">管理订阅源</span>
              </button>
              <button type="button" className={"reader-tree-all " + (route.page==="market"?"is-selected":"")}
                aria-pressed={route.page==="market"} onClick={()=>navigate({page:"market",collection:"all",source:null,mode:route.mode})}>
                <span className="reader-source-icon"><Store size={16}/></span><span className="reader-source-name">订阅源市场</span>
              </button>
              <button
                type="button"
                className={"reader-tree-all " + (allSourcesSelected ? "is-selected" : "")}
                aria-pressed={allSourcesSelected}
                onClick={() => selectCollection("all")}
              >
                <SourceIcon label="全部资讯" /><span className="reader-source-name">全部来源</span><span className="reader-source-count" title={"共 " + itemCount + " 条"}>{unreadOnly && allUnread != null ? allUnread + " 未读" : itemCount}</span>
              </button>

              {NEWS_COLLECTION_GROUPS.map((group) => {
                const groupSources = sources.filter((source) => group.providers.some((provider) => provider.id === source.sourceType))
                const groupExpanded = expandedCollections.has(group.id)
                const singleProvider = group.providers.length === 1
                const groupSelected = route.page === "feed" && !selectedSourceId &&
                  (selectedCollectionId === group.id || (singleProvider && selectedCollectionId === group.providers[0].id))
                const groupItemCount = showingLatest && groupSelected && monitorScope !== "stopped"
                  ? total
                  : groupSources.reduce((sum, source) => sum + source.itemCount, 0)
                return (
                  <section className="reader-collection-group" key={group.id}>
                    <div className={"reader-collection-row " + (groupSelected ? "is-selected" : "")}>
                      <button type="button" className="reader-tree-select" aria-pressed={groupSelected} onClick={() => selectCollection(group.id)}>
                        <span className="reader-tree-icon" aria-hidden="true">
                          {group.id === "frontier" ? <Sparkles /> : group.id === "web_monitor" ? <MonitorCheck /> : <Rss />}
                        </span>
                        <span className="reader-source-name">{group.title}</span><span className="reader-source-count" title={"共 " + groupItemCount + " 条"}>
                          {unreadOnly && group.id !== "web_monitor" ? groupSources.reduce((sum, source) => sum + (source.unreadCount ?? 0), 0) + " 未读" : groupItemCount}
                        </span>
                      </button>
                      <button type="button" className="reader-tree-expand" aria-label={(groupExpanded ? "收起" : "展开") + group.title} aria-expanded={groupExpanded} onClick={() => toggleCollectionExpanded(group.id)}>
                        {groupExpanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
                      </button>
                    </div>
                    {groupExpanded && (
                      <div className="reader-tree-providers">
                        {group.providers.map((provider) => {
                          const providerSources = sources.filter((source) => source.sourceType === provider.id)
                          if (provider.id === "coolapk" && !providerSources.length) return null
                          const providerSelected = route.page === "feed" && selectedCollectionId === provider.id && !selectedSourceId
                          const providerExpanded = singleProvider || expandedProviderType === provider.id
                          return (
                            <div className="reader-provider-group" key={provider.id}>
                              {!singleProvider && <div className={"reader-provider-row " + (providerSelected ? "is-selected" : "")}>
                                <button type="button" className="reader-tree-select" aria-pressed={providerSelected} onClick={() => selectCollection(provider.id)}>
                                  <SourceIcon label={provider.title} sourceType={provider.id} />
                                  <span className="reader-provider-copy">
                                    <span className="reader-source-name">{provider.title}</span>
                                    <span className="reader-provider-description">{provider.description}</span>
                                  </span>
                                  <span className="reader-source-count">{providerSources.length}</span>
                                </button>
                                {(isTracked(provider.id) || provider.id === "steam_forum") && <button type="button" className="reader-tree-expand track-add"
                                  title={"添加 " + provider.title + " 订阅"} aria-label={"添加 " + provider.title + " 订阅"}
                                  onClick={() => startTracking(provider.id)}><Plus aria-hidden="true" /></button>}
                                <button type="button" className="reader-tree-expand" aria-label={(providerExpanded ? "收起" : "展开") + provider.title + "订阅源"} aria-expanded={providerExpanded} onClick={() => toggleProviderExpanded(provider.id)}>
                                  {providerExpanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
                                </button>
                              </div>}
                              {providerExpanded && (
                                <div className="reader-provider-sources">
                                  {providerSources.length === 0 ? (
                                    <p className="reader-tree-empty">尚未添加{provider.title}订阅源</p>
                                  ) : providerSources.map((source) => {
                                    const status = sourceStatus(source)
                                    const busy = busySourceId === source.id
                                    const monitor = source.sourceType === "web_monitor"
                                    const removeLabel = monitor
                                      ? `删除监控：${source.title}，创建于 ${formatTime(source.createdAt)}`
                                      : "取消订阅 " + source.title
                                    return (
                                      <article className={"reader-tree-leaf " + (selectedSourceId === source.id ? "is-selected" : "")} key={source.id}>
                                        <button type="button" className="reader-tree-leaf-select" aria-pressed={selectedSourceId === source.id} onClick={() => selectSource(source)}>
                                          <SourceIcon src={source.iconUrl} label={source.title} sourceType={source.sourceType} />
                                          <span className="reader-source-name">{source.sourceType === "github" ? projectName(source.title) : source.title}</span>
                                          <span className="reader-source-count" title={"共 " + source.itemCount + " 条"}>
                                            {!monitor && source.unreadCount != null ? source.unreadCount + " 未读"
                                              : showingLatest && selectedSourceId === source.id ? total : source.itemCount}
                                          </span>
                                        </button>
                                        <div className="reader-tree-leaf-meta">
                                          <span className={"reader-status " + status.className}>{status.label}</span>
                                          {source.lastCheckedAt && !source.lastError && <span className="reader-tree-checked" title={"最近检查 " + formatTime(source.lastCheckedAt)}>{formatTime(source.lastCheckedAt)}</span>}
                                          <button type="button" className="reader-tree-action" title={"刷新 " + source.title} aria-label={"刷新 " + source.title} disabled={busy || refreshingAll || refreshingTrackedAi} onClick={() => void handleRefreshSource(source)}>
                                            {busy ? <LoaderCircle aria-hidden="true" className="reader-spin" /> : <RefreshCw aria-hidden="true" />}
                                          </button>
                                          <button type="button" className="reader-tree-action is-danger" title={removeLabel} aria-label={removeLabel} aria-haspopup="dialog" disabled={busy} onClick={() => setPendingRemoval(source)}>
                                            {monitor ? <Trash2 aria-hidden="true" /> : <X aria-hidden="true" />}
                                          </button>
                                        </div>
                                        {source.lastError && <p className="reader-source-error">{source.lastError}</p>}
                                      </article>
                                    )
                                  })}
                                </div>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </section>
                )
              })}
            </div>
            {sources.length === 0 && !loading && <p className="reader-sidebar-empty">还没有订阅源。使用右上角的添加按钮，或添加 RSS、贴吧和小黑盒来源。</p>}
            </SourceSearch>
          </aside>

          {route.page === "sources" ? (
            <SourceManager key={batch.join(",")} sources={sources} batch={batch}
              busy={!sourcesReady || refreshingAll || refreshingTrackedAi || !!busySourceId} changed={reloadFeeds}
              select={selectSource} format={formatTime} platform={collectionLabel} onError={handleApiError} />
          ) : route.page === "market" ? (
            <Market sources={sources} changed={reloadFeeds}/>
          ) : route.page==="favorites" || route.page==="later" ? (
            <Shelf key={route.page} kind={route.page} onRead={readInDialog} />
          ) : boardOpen ? (
            <NewsBoard key={reloadVersion} onError={handleApiError} onSearch={(query, analyze) => {
              setLaunch({ query, analyze, id: ++launchId.current })
              navigate({ page: "search", collection: "all", source: null, mode: route.mode })
              window.scrollTo({ top: 0 })
            }} />
          ) : dailyOpen ? (
            <DailyBriefPanel onRead={readInDialog} onManageInterests={() => setInterestContext({ item: null })} reloadVersion={reloadVersion}
              onFeedback={() => cache.invalidate()} onUnauthorized={handleApiError} />
          ) : topicSearchOpen ? (
            <section className="reader-search-panel" aria-label="话题搜索">
              <TopicSearchPanel launch={launch} onUnauthorized={onExpired} />
            </section>
          ) : (
            <SplitPane className="reader-workspace" label="资讯列表宽度" min={30} max={58} initial={42} first={
              <section className="reader-feed" aria-label="资讯列表">
                <header className="reader-feed-heading">
                  <div className="reader-feed-title">
                    <h2 title={selectedView === "history" ? undefined : selectedCollectionTitle}>
                      {selectedView === "history" ? "浏览记录" : selectedCollectionTitle}
                    </h2>
                    {loading || search.waiting ? <span role="status">正在读取…</span>
                      : <span aria-live="polite">{term ? matches.length + " / " + items.length : total.toLocaleString("zh-CN") + " 条"}</span>}
                    {selectedSource && <TrackingRules source={selectedSource} onSaved={reloadFeeds} />}
                    <button type="button" className="feed-keys" title="阅读快捷键" aria-label="阅读快捷键"
                      aria-haspopup="dialog" onClick={() => setShowKeys(true)}><Keyboard size={17} aria-hidden="true" /></button>
                    {selectedSource?.sourceType === "steam_forum" && selectedSource.lastError && isSafeWebUrl(selectedSource.url) && (
                      <>
                        <a className="reader-button" href={selectedSource.url} target="_blank" rel="noreferrer">
                          打开讨论区 <ArrowUpRight aria-hidden="true" />
                        </a>
                        <button className="reader-button" disabled={!!busySourceId || refreshingAll}
                          onClick={() => void handleRefreshSource(selectedSource)}>重试</button>
                      </>
                    )}
                  </div>
                  {monitorScope && <div className="reader-feed-toolbar">
                    <FeedModeTabs mode={monitorScope} label="监控来源" options={[["current","当前监控"],["stopped","已停止"]]}
                      onChange={scope => navigate({ ...route, stopped: scope === "stopped" })} />
                  </div>}
                  {canFilterUnread && <div className="reader-feed-toolbar">
                    {showModes && <FeedModeTabs<FeedMode> mode={route.mode} options={[["latest","最新"],["recommended","推荐"]]} label="阅读方式" onChange={mode => navigate({ ...route, mode })} />}
                    <div className="reading-actions">
                      <label><input type="checkbox" checked={readOnly || unreadOnly}
                        onChange={event => search.apply({ ...filters, read: event.target.checked ? "unread" : "all" })} />
                        {readOnly ? "仅看已读" : "仅看未读" + (page?.unreadCount != null ? " (" + page.unreadCount.toLocaleString("zh-CN") + ")" : "")}
                      </label>
                      {selectedView === "latest" && !readOnly && (
                        <button type="button" title={"将「" + markLabel + "」" + (filtered ? "匹配的 " : "全部 ") + (page?.unreadCount ?? 0) + " 条未读资讯标为已读，包含未加载的页面"}
                          disabled={loading || marking || search.waiting || reading.saving || loadingMore || !page?.unreadCount}
                          onClick={() => void markScopeRead()}>
                          <Check aria-hidden="true" size={14} />{marking ? "标记中…" : filtered || search.waiting ? "匹配项标为已读" : "全部标为已读"}
                        </button>
                      )}
                    </div>
                    {selectedView === "recommended" && <div className="reader-mode-actions">
                      {dismissed && <button type="button" disabled={loadingMore || feedbackPendingItemId !== null}
                        title={dismissed.title} onClick={() => void handleArticleFeedback(dismissed, dismissed.userFeedback === "like" ? "like" : "clear_feedback")}>
                        撤销点踩
                      </button>}
                      <button type="button" aria-haspopup="dialog" onClick={() => setInterestContext({ item: null })}>
                        <SlidersHorizontal aria-hidden="true" />管理兴趣
                      </button>
                    </div>}
                  </div>}
                  {resume && page && <button type="button" className="reading-resume" title={resume.title} onClick={() => openItem(resume)}>
                    继续阅读 · {resume.translatedTitle || resume.title}
                  </button>}
                  {canFilterUnread ? <FeedSearch key={sourceScope} search={search} sources={selectedCollectionSources}
                    fixedSource={selectedSource} title={selectedCollectionTitle} />
                    : <SearchBox label="搜索已加载的资讯" placeholder="搜索已加载的标题、来源或正文" value={query}
                    onChange={value => {
                      setQuery(value)
                      if (listPanel.current) listPanel.current.scrollTop = 0
                    }} />}
                </header>
                {page?.replacement && <button className="reader-new-feed" type="button" onClick={() => {
                  setPagingVersion(null)
                  cache.applyReplacement()
                  setChosenItemId(null)
                  if (listPanel.current) listPanel.current.scrollTop = 0
                  if (readingPanel.current) readingPanel.current.scrollTop = 0
                }}>列表已更新，查看新内容</button>}
                {selectedView === "recommended" && !loading && total > 0 && recommendationState === "warming_up" &&
                  <p className="reader-mode-note">暂按时间显示，关注话题或点赞后可获得个性化推荐。</p>}
                <div className="reader-feed-results" id="reader-feed-results" role={showModes || monitorScope ? "tabpanel" : undefined}
                  aria-labelledby={showModes || monitorScope ? "reader-tab-" + (monitorScope ?? route.mode) : undefined} aria-busy={loading}>

                {loading ? (
                  <Skeleton rows={5} label="正在读取资讯" />
                ) : (filtered || readOnly) && !items.length && !total ? (
                  <div className="reader-empty">
                    <h3>{readOnly && !filtered ? "暂无已读资讯" : "没有符合条件的资讯"}</h3>
                    {q && <button type="button" className="reader-button reader-button-secondary" onClick={() => search.search("")}>清空搜索</button>}
                    {(filters.sourceId || filters.dateFrom || filters.dateTo || readOnly || unreadOnly) &&
                      <button type="button" className="reader-link-button" onClick={search.reset}>清除所有条件</button>}
                  </div>
                ) : term && !matches.length ? (
                  <div className="reader-empty">
                    <h3>已加载的资讯中没有匹配项</h3>
                    <button type="button" className="reader-button reader-button-secondary" onClick={() => setQuery("")}>清空搜索</button>
                  </div>
                ) : unreadOnly && items.length === 0 ? (
                  <div className="reader-empty">
                    <h3>{total ? "本页已读完" : "暂无未读资讯"}</h3>
                    <button type="button" className="reader-button reader-button-secondary" onClick={() => search.apply({ ...filters, read: "all" })}>查看全部资讯</button>
                  </div>
                ) : items.length === 0 ? (
                  <div className="reader-empty">
                    <span><Rss aria-hidden="true" /></span>
                    <h3>
                      {selectedView === "history"
                        ? "还没有浏览记录"
                        : monitorScope === "stopped" ? "没有已停止监控的历史资讯"
                        : monitorScope === "current" ? "当前监控暂无提醒"
                        : selectedCollectionSources.length === 0
                        ? isTracked(selectedCollectionId) ? "尚未追踪任何内容" : "先添加一个订阅源"
                        : selectedView === "recommended" && recommendationState === "warming_up"
                          ? "还没有足够的兴趣信号"
                          : selectedView === "recommended"
                            ? "暂时没有匹配内容"
                            : selectedSource && isTracked(selectedSource.sourceType)
                              ? trackedSourceEmptyCopy(selectedSource).title
                              : selectedSource?.lastError ? "暂时无法获取资讯" : selectedCollectionTitle + "暂时没有资讯"}
                    </h3>
                    <p>
                      {selectedView === "history"
                        ? "点击资讯中的“阅读原文”后，文章会出现在这里。"
                        : monitorScope === "stopped" ? "这里显示停止监控时保留的资讯。"
                        : selectedCollectionId === "web_monitor"
                        ? "符合条件的变化会显示在这里。可在「管理网页监控」查看检查结果和已忽略的变化。"
                        : selectedCollectionSources.length === 0
                        ? selectedCollectionId === "steam" ? "搜索游戏，追踪公告和国区价格变化。"
                          : selectedCollectionId === "steam_forum" ? "选择已追踪的游戏，或按名称搜索并订阅玩家讨论帖。"
                          : selectedCollectionId === "huggingface" ? "搜索模型、数据集或作者，追踪提交和新模型。"
                          : "点击「添加来源」，粘贴订阅链接或从账号导入。"
                        : selectedView === "recommended" && recommendationState === "warming_up"
                          ? "选择感兴趣的文章阅读或点赞，帮助 TabKeep 了解你的偏好。"
                          : selectedView === "recommended"
                            ? "可以调整兴趣，或切换到最新查看全部内容。"
                            : selectedSource && isTracked(selectedSource.sourceType)
                              ? trackedSourceEmptyCopy(selectedSource).description
                              : selectedSource?.lastError || "新采集的内容会按时间排列，之后可以随时回来查看。"}
                    </p>
                    {((frontier && isTracked(selectedCollectionId)) || selectedCollectionId === "steam_forum") && !selectedCollectionSources.length &&
                      <button type="button" className="reader-button reader-button-primary" onClick={() => startTracking(selectedCollectionId)}>
                        <Plus aria-hidden="true" />{selectedCollectionId === "steam_forum" ? "订阅游戏讨论区" : "开始追踪"}
                      </button>}
                  </div>
                ) : (
                  <div className="reader-item-list" aria-label="已收集的资讯" ref={listPanel}
                    onScroll={event => { cache.position().list = event.currentTarget.scrollTop }}>
                    {renderLatest(primary)}
                    {archive.length > 0 && (
                      <button type="button" className="reader-archive-toggle" aria-expanded={historyExpanded}
                        onClick={() => {
                          const reset = historyExpanded && selectedItem?.isHistorical
                          if (reset) cache.position().detail = 0
                          updatePage(current => ({
                            ...current, selectedId: reset ? null : current.selectedId, historyExpanded: !historyExpanded,
                          }))
                        }}>
                        <ChevronRight aria-hidden="true" />订阅前的更新（{archive.length}）
                      </button>
                    )}
                    {historyExpanded && archive.map(renderRow)}
                  </div>
                )}

                {!loading && nextOffset < total && (
                  <div className="reader-load-more">
                    <button className="reader-button reader-button-secondary" type="button" disabled={loadingMore || reading.saving || feedbackPendingItemId !== null} onClick={() => void handleLoadMore()}>
                      {loadingMore ? <LoaderCircle aria-hidden="true" className="reader-spin" /> : <Plus aria-hidden="true" />}
                      <span>{loadingMore ? "正在加载" : "加载更多"}</span>
                    </button>
                  </div>
                )}
                </div>
              </section>
            }>
              <section ref={readingPanel} data-size={fontSize} className="reader-detail-panel" aria-label="资讯详情">
                {!selectedItem ? (
                  <div className="reader-detail-empty">
                    {loading
                      ? null
                      : term || filtered || readOnly ? <p>换个关键词或调整筛选条件</p> : unreadOnly ? <p>选择未读资讯查看详情</p> : selectedSource?.sourceType === "web_monitor"
                        ? <>
                            <span><SourceIcon src={selectedSource.iconUrl} label={selectedSource.title} sourceType={selectedSource.sourceType} /></span>
                            <h2>{selectedSource.title}</h2>
                            <p>{selectedSource.lastError
                              ? `最近检查失败：${selectedSource.lastError}`
                              : selectedSource.lastSuccessAt
                                ? `最近成功检查于 ${formatTime(selectedSource.lastSuccessAt)}。有变化时会出现在资讯列表中。`
                                : "等待首次检查。"}</p>
                            {isSafeWebUrl(selectedSource.url) && <a className="reader-empty-source-link" href={selectedSource.url} target="_blank" rel="noreferrer">打开网页 <ArrowUpRight aria-hidden="true" /></a>}
                          </>
                      : selectedSource && isTracked(selectedSource.sourceType)
                        ? <>
                            <span><SourceIcon src={selectedSource.iconUrl} label={selectedSource.title} sourceType={selectedSource.sourceType} /></span>
                            <h2>{selectedSource.title}</h2>
                            <p>{selectedSource.lastError
                              ? `最近检查失败：${selectedSource.lastError}`
                              : selectedSource.lastSuccessAt
                                ? `最近检查于 ${formatTime(selectedSource.lastSuccessAt)}。${trackedSourceEmptyCopy(selectedSource).description}`
                                : `等待首次检查。${trackedSourceEmptyCopy(selectedSource).description}`}</p>
                            {isSafeWebUrl(trackedSourceExternalUrl(selectedSource)) && (
                              <a className="reader-empty-source-link" href={trackedSourceExternalUrl(selectedSource)} target="_blank" rel="noreferrer">
                                {selectedSource.sourceType === "github" ? "打开 GitHub 仓库" : selectedSource.sourceType === "steam" ? "打开 Steam 商店" : selectedSource.sourceType === "huggingface" ? "打开 Hugging Face" : "打开 Civitai 模型"}<ArrowUpRight aria-hidden="true" />
                              </a>
                            )}
                          </>
                        : <><span><Newspaper aria-hidden="true" /></span><h2>{frontier ? "选择一条动态" : monitorScope ? "选择一条提醒" : "选择一条资讯"}</h2><p>从左侧列表选择内容，查看详情和原文。</p></>}
                  </div>
                ) : renderArticle(selectedItem)}
              </section>
            </SplitPane>
          )}
        </div>
      </main>
      {(undo || saveHint) && <div className="reader-toasts" aria-live="polite">
        {undo && <div><span>{undo.message}</span>
          <button type="button" aria-label="撤销批量已读" onClick={() => void undoMarking()} disabled={marking}>撤销</button>
        </div>}
        {saveHint && <div>{saveHint}</div>}
      </div>}
      {shelfOpen && shelfArticle && <ReaderDialog title={dailyOpen ? "智能日报" : route.page === "favorites" ? "我的收藏" : "稍后再看"}
        onClose={() => setShelfArticle(null)}>
        <section ref={readingPanel} data-size={fontSize} className="reader-detail-panel shelf-article" aria-label="资讯详情">
          {renderArticle(shelfArticle)}
        </section>
      </ReaderDialog>}
      {showKeys && <ReaderDialog compact title="阅读快捷键" onClose={() => setShowKeys(false)}>
        <dl className="reader-key-list">
          <dt><kbd>↑</kbd> <kbd>↓</kbd></dt><dd>上一篇、下一篇</dd>
          <dt><kbd>F</kbd></dt><dd>收藏当前资讯</dd>
          <dt><kbd>L</kbd></dt><dd>加入稍后再看</dd>
        </dl>
      </ReaderDialog>}
      {background.dialog}
      {pendingRemoval?.sourceType === "web_monitor" ? (
        <DeleteMonitorDialog target={pendingRemoval} onClose={() => setPendingRemoval(null)}
          onDeleted={(id, message) => {
            setPendingRemoval(null)
            setNotice(message)
            handleMonitorChange(id)
          }} />
      ) : pendingRemoval && <ReaderDialog compact title="取消订阅？" onClose={() => setPendingRemoval(null)}
        footer={<>
          <button type="button" className="reader-button reader-button-secondary" onClick={() => setPendingRemoval(null)}>保留订阅</button>
          <button type="button" className="reader-button reader-remove" onClick={() => {
            void handleDeleteSource(pendingRemoval)
            setPendingRemoval(null)
          }}>确认取消订阅</button>
        </>}>
        <p>将停止接收“{pendingRemoval.title}”的更新，已收录的资讯会保留。</p>
      </ReaderDialog>}
      <dialog
        className="reader-provider-dialog reader-add-source-dialog"
        ref={addSourceDialogRef}
        aria-labelledby="reader-add-source-title"
        onClose={() => { setAddSourceDialogOpen(false); setTrackingPlatform(undefined) }}
        onCancel={e => submitting ? e.preventDefault() : setAddSourceDialogOpen(false)}
      >
        <div className="reader-provider-dialog-panel">
          <header className="reader-provider-dialog-header">
            <div>
              <h2 id="reader-add-source-title">{trackingPlatform === "steam_forum" ? "订阅 Steam 讨论区" : trackingPlatform === "steam" ? "追踪 Steam 游戏" : trackingPlatform ? "追踪 Hugging Face" : "添加来源"}</h2>
            </div>
            <button type="button" className="reader-icon-button" disabled={submitting} aria-label="关闭" onClick={() => setAddSourceDialogOpen(false)}>
              <X aria-hidden="true" />
            </button>
          </header>
          {trackingPlatform ? <TrackingSearch platform={trackingPlatform} busy={submitting}
            games={sources.filter(source => source.isActive && source.sourceType === "steam")}
            subscribed={new Set(sources.map(source => source.url))} add={submitSource}
            error={addSourceError} clearError={() => setAddSourceError("")} /> : <>
          <form className="reader-add-source-form" onSubmit={(event) => void handleAddSource(event)}>
            <label htmlFor="reader-feed-url">订阅地址</label>
            <div className="reader-add-row">
              <div className="reader-input-wrap">
                <Rss aria-hidden="true" />
                <input
                  id="reader-feed-url"
                  type="url"
                  inputMode="url"
                  autoComplete="url"
                  autoFocus
                  value={feedUrl}
                  onChange={(event) => setFeedUrl(event.target.value)}
                  placeholder="粘贴论坛板块、订阅源或项目链接"
                  aria-describedby="reader-feed-help"
                />
              </div>
              <button className="reader-button reader-button-primary" type="submit" disabled={submitting}>
                {submitting ? <LoaderCircle aria-hidden="true" className="reader-spin" /> : <Plus aria-hidden="true" />}
                <span>{submitting ? "正在添加" : "添加并采集"}</span>
              </button>
            </div>
            {isXiaoheiheHomepage(feedUrl) && (
              <div className="reader-provider-options">
                <SelectMenu<typeof xiaoheiheSection> label="小黑盒区块" value={xiaoheiheSection} onChange={setXiaoheiheSection}
                  options={[{ value: "news", label: "游戏新闻" }, { value: "discount", label: "游戏折扣" }]} />
                {xiaoheiheSection === "discount" && (
                  <SelectMenu<typeof xiaoheihePlatform> label="游戏平台" value={xiaoheihePlatform} onChange={setXiaoheihePlatform}
                    options={[{ value: "pc", label: "PC" }, { value: "switch", label: "Switch" }, { value: "psn", label: "PSN" }, { value: "xbox", label: "Xbox" }]} />
                )}
              </div>
            )}
            <details className="source-link-help">
              <summary><ChevronRight aria-hidden="true" />支持哪些链接？</summary>
              <dl id="reader-feed-help">
                <dt>订阅源</dt><dd>RSS、Atom 或 RSSHub 链接</dd>
                <dt>论坛与社区</dt><dd>NGA 公开板块、贴吧主页、小黑盒链接</dd>
                <dt>Steam</dt><dd>商店页追踪公告与价格，讨论区链接订阅帖子</dd>
                <dt>Hugging Face</dt><dd>模型、数据集或作者主页</dd>
                <dt>微博</dt><dd>RSSHub 用户路由（/weibo/user/UID）</dd>
              </dl>
            </details>
            {addSourceError && <p className="reader-add-source-error" role="alert">{addSourceError}</p>}
          </form>
          <section className="source-search">
            <h3>按名称搜索</h3>
            <div className="tracking-options">
              <button type="button" disabled={submitting} onClick={() => startTracking("steam")}>
                <Gamepad2 aria-hidden="true" /><span>Steam 游戏<small>公告与价格</small></span>
              </button>
              <button type="button" disabled={submitting} onClick={() => startTracking("steam_forum")}>
                <MessageSquare aria-hidden="true" /><span>Steam 讨论区<small>游戏社区帖子</small></span>
              </button>
              <button type="button" disabled={submitting} onClick={() => startTracking("huggingface")}>
                <Boxes aria-hidden="true" /><span>Hugging Face<small>模型与数据集</small></span>
              </button>
            </div>
          </section>
          <div className="reader-add-source-footer">
            <div>
              <strong>从账号导入订阅</strong>
              <p>连接小黑盒，或导入 GitHub Star 和 Civitai 收藏。</p>
            </div>
            <button type="button" className="reader-button reader-button-secondary" onClick={() => {
              setAddSourceDialogOpen(false)
              setProviderDialogOpen(true)
            }}>
              选择账号来源 <ChevronRight aria-hidden="true" />
            </button>
          </div>
          </>}
        </div>
      </dialog>
      {interestContext && <InterestManager item={interestContext.item} sources={sources} onClose={changed => {
        setInterestContext(null)
        if (changed) reloadFeeds()
      }} />}
      <ProviderDialog
        initialPlatform={accountPlatform}
        open={providerDialogOpen}
        onClose={() => { setProviderDialogOpen(false); setAccountPlatform(undefined) }}
        onSubscribed={(addedSources, _newItems, notice) => {
          const lastAdded = addedSources[addedSources.length - 1]
          if (lastAdded) {
            selectSource(lastAdded, "latest")
          }
          setNotice(notice)
          reloadFeeds()
        }}
      />
    </div>
  )
}
