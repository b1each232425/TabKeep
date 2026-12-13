import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react"
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  Clock3,
  Gamepad2,
  GitBranch,
  History as HistoryIcon,
  ImageOff,
  LoaderCircle,
  Newspaper,
  Plus,
  RefreshCw,
  Rss,
  Search,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  X,
} from "lucide-react"

import type { GitHubActivityEvent, NewsItem, NewsItemListResponse, NewsSource } from "../../src/types"
import { ProviderDialog } from "./ProviderDialog"
import { TopicSearchPanel } from "./TopicSearchPanel"
import {
  addNewsSource,
  exchangeNewsWebSession,
  listNewsItems,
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
} from "./api"

const PAGE_SIZE = 50
const CONTENT_PREVIEW_CHARACTERS = 500

type NewsCollectionId = "all" | "frontier" | "forums" | "feeds" | NewsSource["sourceType"]

const NEWS_COLLECTION_SOURCE_TYPES: Record<NewsCollectionId, NewsSource["sourceType"][] | null> = {
  all: null,
  frontier: ["github", "civitai"],
  forums: ["tieba", "xiaoheihe"],
  feeds: ["rss"],
  github: ["github"],
  civitai: ["civitai"],
  tieba: ["tieba"],
  xiaoheihe: ["xiaoheihe"],
  rss: ["rss"],
}

const NEWS_COLLECTION_LABELS: Record<NewsCollectionId, string> = {
  all: "全部资讯",
  frontier: "前沿资讯",
  forums: "论坛资讯",
  feeds: "RSS / 博客",
  github: "GitHub Releases 与项目动态",
  civitai: "Civitai 模型版本",
  tieba: "百度贴吧",
  xiaoheihe: "小黑盒",
  rss: "RSS / 博客订阅",
}

const NEWS_COLLECTION_GROUPS: {
  id: "frontier" | "forums" | "feeds"
  title: string
  description: string
  providers: { id: NewsSource["sourceType"]; title: string; description: string }[]
}[] = [
  {
    id: "frontier",
    title: "前沿资讯",
    description: "版本发布与项目动态",
    providers: [
      { id: "github", title: "GitHub", description: "Releases · 项目动态" },
      { id: "civitai", title: "Civitai", description: "收藏模型 · 新版本" },
    ],
  },
  {
    id: "forums",
    title: "论坛资讯",
    description: "常用社区与论坛",
    providers: [
      { id: "xiaoheihe", title: "小黑盒", description: "新闻 · 折扣 · 话题" },
      { id: "tieba", title: "百度贴吧", description: "吧内帖子" },
    ],
  },
  {
    id: "feeds",
    title: "RSS / 博客",
    description: "自定义订阅与技术博客",
    providers: [
      { id: "rss", title: "RSS / Atom", description: "RSSHub 与博客源" },
    ],
  },
]

function collectionLabel(id: NewsCollectionId): string {
  return NEWS_COLLECTION_LABELS[id]
}

function previewContent(content: string): { text: string; truncated: boolean } {
  const characters = Array.from(content)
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
          sourceType === "xiaoheihe"
            ? <Gamepad2 />
            : sourceType === "github"
              ? <GitBranch />
              : sourceType === "civitai"
                ? <Sparkles />
                : <Newspaper />
        }
      />
    </span>
  )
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
  window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`)
}

export function NewsReader() {
  const addSourceDialogRef = useRef<HTMLDialogElement>(null)
  const [sessionState, setSessionState] = useState<"checking" | "ready" | "expired">("checking")
  const [sessionError, setSessionError] = useState("")
  const [sources, setSources] = useState<NewsSource[]>([])
  const [allItemCount, setAllItemCount] = useState(0)
  const [items, setItems] = useState<NewsItem[]>([])
  const [expandedContentIds, setExpandedContentIds] = useState<Set<string>>(() => new Set())
  const [originalTranslationIds, setOriginalTranslationIds] = useState<Set<string>>(() => new Set())
  const [total, setTotal] = useState(0)
  const [selectedView, setSelectedView] = useState<"latest" | "recommended" | "history">("latest")
  const [topicSearchOpen, setTopicSearchOpen] = useState(false)
  const [recommendationState, setRecommendationState] = useState<"not_applicable" | "ready" | "warming_up" | "no_matches" | "keyword_fallback">("not_applicable")
  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(null)
  const [selectedCollectionId, setSelectedCollectionId] = useState<NewsCollectionId>("all")
  const [expandedCollections, setExpandedCollections] = useState<Set<string>>(() => new Set())
  const [expandedProviderType, setExpandedProviderType] = useState<NewsSource["sourceType"] | null>(null)
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null)
  const [feedUrl, setFeedUrl] = useState("")
  const [xiaoheiheSection, setXiaoheiheSection] = useState<"news" | "discount">("news")
  const [xiaoheihePlatform, setXiaoheihePlatform] = useState<"pc" | "switch" | "psn" | "xbox">("pc")
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [refreshingAll, setRefreshingAll] = useState(false)
  const [refreshingTrackedAi, setRefreshingTrackedAi] = useState(false)
  const [busySourceId, setBusySourceId] = useState<string | null>(null)
  const [feedbackPendingItemId, setFeedbackPendingItemId] = useState<string | null>(null)
  const [pageError, setPageError] = useState("")
  const [serviceDisconnected, setServiceDisconnected] = useState(false)
  const [notice, setNotice] = useState("")
  const [reloadVersion, setReloadVersion] = useState(0)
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
    let cancelled = false
    const ticket = ticketFromLocation()
    if (!ticket) {
      setSessionState("ready")
      return () => {
        cancelled = true
      }
    }

    void exchangeNewsWebSession(ticket)
      .then(() => {
        if (cancelled) return
        clearLocationTicket()
        setSessionState("ready")
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setSessionError(error instanceof Error ? error.message : String(error))
        setSessionState("expired")
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (sessionState !== "ready") return
    let cancelled = false
    setLoading(true)
    setPageError("")
    Promise.all([
      listNewsSources(),
      selectedView === "history"
        ? listNewsReadingHistory({ limit: PAGE_SIZE, offset: 0 })
        : listNewsItems({
          sourceId: selectedSourceId,
          sourceTypes: selectedSourceId ? undefined : NEWS_COLLECTION_SOURCE_TYPES[selectedCollectionId] ?? undefined,
          view: selectedView,
          limit: PAGE_SIZE,
          offset: 0,
        }),
    ])
      .then(([sourceResponse, itemResponse]) => {
        if (cancelled) return
        setServiceDisconnected(false)
        setSources(sourceResponse.items)
        setAllItemCount(sourceResponse.totalItemCount)
        setItems(itemResponse.items)
        setSelectedItemId(itemResponse.items[0]?.id ?? null)
        setTotal(itemResponse.total)
        setRecommendationState(selectedView === "history"
          ? "not_applicable"
          : (itemResponse as NewsItemListResponse).recommendationState)
      })
      .catch((error: unknown) => {
        if (cancelled) return
        if (error instanceof NewsApiError && error.status === 401) {
          setSessionState("expired")
          setSessionError(error.message)
          return
        }
        setServiceDisconnected(error instanceof TypeError)
        setPageError(error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [reloadVersion, selectedCollectionId, selectedSourceId, selectedView, sessionState])

  useEffect(() => {
    if (
      sessionState !== "ready"
      || selectedView === "history"
      || !items.some((item) =>
        item.agentStatus === "pending" || item.agentStatus === "waiting_model"
        || item.agentStatus === "processing" || item.agentStatus === "retry",
      )
    ) return
    const pollInterval = items.some((item) => item.agentStatus === "waiting_model") ? 30000 : 8000
    const timer = window.setInterval(() => {
      void listNewsItems({
        sourceId: selectedSourceId,
        sourceTypes: selectedSourceId ? undefined : NEWS_COLLECTION_SOURCE_TYPES[selectedCollectionId] ?? undefined,
        view: selectedView,
        limit: PAGE_SIZE,
        offset: 0,
      })
        .then((response) => setItems(response.items))
        .catch(() => undefined)
    }, pollInterval)
    return () => window.clearInterval(timer)
  }, [items, selectedCollectionId, selectedSourceId, selectedView, sessionState])

  const activeSourceCount = sources.filter((source) => source.isActive).length
  const trackedAiSourceCount = sources.filter(
    (source) => source.isActive && (source.sourceType === "github" || source.sourceType === "civitai"),
  ).length
  const itemCount = allItemCount
  const selectedSource = sources.find((source) => source.id === selectedSourceId)
  const selectedItem = items.find((item) => item.id === selectedItemId) ?? (loading ? null : items[0] ?? null)
  const selectedCollectionSourceTypes = selectedSourceId
    ? null
    : NEWS_COLLECTION_SOURCE_TYPES[selectedCollectionId]
  const selectedCollectionTitle = selectedSource?.title ?? collectionLabel(selectedCollectionId)
  const selectedCollectionSources = selectedSourceId
    ? sources.filter((source) => source.id === selectedSourceId)
    : selectedCollectionSourceTypes
      ? sources.filter((source) => selectedCollectionSourceTypes.includes(source.sourceType))
      : sources
  const selectedCollectionItemCount = selectedCollectionSources.reduce((sum, source) => sum + source.itemCount, 0)

  function selectCollection(collectionId: NewsCollectionId): void {
    setTopicSearchOpen(false)
    setSelectedView("latest")
    setSelectedSourceId(null)
    setSelectedCollectionId(collectionId)
    setSelectedItemId(null)
  }

  function toggleCollectionExpanded(collectionId: "frontier" | "forums" | "feeds"): void {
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

  function expandSourceInTree(sourceType: NewsSource["sourceType"]): void {
    const parentCollection = NEWS_COLLECTION_GROUPS.find((group) =>
      group.providers.some((provider) => provider.id === sourceType),
    )
    if (parentCollection) {
      setExpandedCollections((current) => new Set(current).add(parentCollection.id))
    }
    setExpandedProviderType(sourceType)
  }

  function handleApiError(error: unknown): void {
    if (error instanceof NewsApiError && error.status === 401) {
      setSessionError(error.message)
      setSessionState("expired")
      return
    }
    setServiceDisconnected(error instanceof TypeError)
    setPageError(error instanceof Error ? error.message : String(error))
  }

  async function handleAddSource(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    const cleanUrl = feedUrl.trim()
    if (!cleanUrl) {
      setAddSourceError("请先输入小黑盒主页、贴吧主页、RSSHub 路由或 RSS/Atom 地址。")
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
      setSelectedSourceId(result.source.id)
      setSelectedCollectionId(result.source.sourceType)
      expandSourceInTree(result.source.sourceType)
      setAddSourceDialogOpen(false)
      setNotice(
        result.source.lastError
          ? `订阅已保存，但首次采集失败：${result.source.lastError}`
          : `已添加“${result.source.title}”，新增 ${result.newItems} 条资讯。`,
      )
      setReloadVersion((version) => version + 1)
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
      const failed = result.items.filter((item) => item.error).length
      const historicalNotice = result.historicalItems ? `，回顾 ${result.historicalItems} 条订阅前内容` : ""
      setNotice(
        failed > 0
          ? `刷新完成，新增 ${result.newItems} 条${historicalNotice}；${failed} 个订阅源采集失败。`
          : `刷新完成，新增 ${result.newItems} 条资讯${historicalNotice}。`,
      )
      setReloadVersion((version) => version + 1)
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
      const failed = result.items.filter((item) => item.error).length
      const historicalNotice = result.historicalItems ? `，回顾 ${result.historicalItems} 条订阅前内容` : ""
      setNotice(
        failed > 0
          ? `GitHub/Civitai 检查完成，新增 ${result.newItems} 条${historicalNotice}；${failed} 个订阅源采集失败。`
          : `GitHub/Civitai 检查完成，新增 ${result.newItems} 条资讯${historicalNotice}。`,
      )
      setReloadVersion((version) => version + 1)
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
          ? `${source.title} 采集失败：${result.source.lastError}`
          : `${source.title} 已更新，新增 ${result.newItems} 条资讯${historicalNotice}。`,
      )
      setReloadVersion((version) => version + 1)
    } catch (error) {
      handleApiError(error)
    } finally {
      setBusySourceId(null)
    }
  }

  async function handleDeleteSource(source: NewsSource): Promise<void> {
    setBusySourceId(source.id)
    setPageError("")
    setNotice("")
    try {
      await deleteNewsSource(source.id)
      setNotice(`已取消订阅“${source.title}”，历史资讯仍会保留。`)
      setSelectedSourceId((current) => current === source.id ? null : current)
      setReloadVersion((version) => version + 1)
    } catch (error) {
      handleApiError(error)
    } finally {
      setBusySourceId(null)
    }
  }

  async function handleArticleFeedback(
    item: NewsItem,
    feedback: "like" | "not_interested",
  ): Promise<void> {
    if (item.userFeedback === feedback || feedbackPendingItemId !== null) return
    setFeedbackPendingItemId(item.id)
    setPageError("")
    try {
      await recordArticleFeedback(item.id, feedback)
      setItems((current) => current.map((currentItem) =>
        currentItem.id === item.id ? { ...currentItem, userFeedback: feedback } : currentItem,
      ))
    } catch (error) {
      handleApiError(error)
    } finally {
      setFeedbackPendingItemId(null)
    }
  }

  async function handleLoadMore(): Promise<void> {
    setLoadingMore(true)
    setPageError("")
    try {
      const result = selectedView === "history"
        ? await listNewsReadingHistory({ limit: PAGE_SIZE, offset: items.length })
        : await listNewsItems({
          sourceId: selectedSourceId,
          sourceTypes: selectedSourceId ? undefined : NEWS_COLLECTION_SOURCE_TYPES[selectedCollectionId] ?? undefined,
          view: selectedView,
          limit: PAGE_SIZE,
          offset: items.length,
        })
      setItems((current) => [...current, ...result.items])
      setTotal(result.total)
      setRecommendationState(selectedView === "history"
        ? "not_applicable"
        : (result as NewsItemListResponse).recommendationState)
    } catch (error) {
      handleApiError(error)
    } finally {
      setLoadingMore(false)
    }
  }

  if (sessionState === "checking") {
    return (
      <main className="reader-access-state">
        <LoaderCircle aria-label="正在验证资讯页面" className="reader-spinner" />
        <p>正在连接 TabKeep 资讯库…</p>
      </main>
    )
  }

  if (sessionState === "expired") {
    return (
      <main className="reader-access-state">
        <div className="reader-access-icon"><AlertCircle aria-hidden="true" /></div>
        <h1>无法连接资讯库</h1>
        <p>{sessionError || "本机资讯会话已失效。"}</p>
        <p>请确认 TabKeep 正在运行，然后从桌面端点击“资讯”重新打开此页面。</p>
      </main>
    )
  }

  return (
    <div className="reader-shell">
      <header className="reader-topbar">
        <a className="reader-brand" href={window.location.pathname} aria-label="TabKeep 资讯首页">
          <span className="reader-brand-mark"><Newspaper aria-hidden="true" /></span>
          <span>Tab<span>Keep</span></span>
          <span className="reader-brand-divider" />
          <span className="reader-brand-section">资讯工作台</span>
        </a>
        <div className="reader-topbar-actions">
          <span className="reader-local-state"><span />本地资讯库</span>
          <button
            className="reader-button reader-button-secondary"
            type="button"
            aria-label="全部刷新订阅源"
            disabled={refreshingAll || refreshingTrackedAi || activeSourceCount === 0}
            onClick={() => void handleRefreshAll()}>
            {refreshingAll ? <LoaderCircle aria-hidden="true" className="reader-spin" /> : <RefreshCw aria-hidden="true" />}
            <span>{refreshingAll ? "刷新中" : "全部刷新"}</span>
          </button>
          <button
            className="reader-button reader-button-secondary"
            type="button"
            title="立即检查所有 GitHub 和 Civitai 订阅源"
            aria-label="立即检查 GitHub 和 Civitai 订阅源"
            disabled={refreshingAll || refreshingTrackedAi || trackedAiSourceCount === 0}
            onClick={() => void handleRefreshTrackedAi()}>
            {refreshingTrackedAi ? <LoaderCircle aria-hidden="true" className="reader-spin" /> : <Sparkles aria-hidden="true" />}
            <span>{refreshingTrackedAi ? "检查中" : "立即检查"}</span>
          </button>
          <button className="reader-button reader-button-primary" type="button" aria-label="添加资讯来源" onClick={() => {
            setAddSourceError("")
            setAddSourceDialogOpen(true)
          }}>
            <Plus aria-hidden="true" />
            <span>添加来源</span>
          </button>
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
            {serviceDisconnected && (
              <button
                className="reader-retry-button"
                type="button"
                disabled={loading}
                onClick={() => setReloadVersion((version) => version + 1)}>
                重新读取
              </button>
            )}
          </div>
        )}
        {notice && !pageError && <div className="reader-notice reader-notice-success" role="status"><Check aria-hidden="true" />{notice}</div>}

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
              <button type="button" className={"reader-source-row " + (selectedView === "latest" && !topicSearchOpen ? "is-selected" : "")} aria-pressed={selectedView === "latest" && !topicSearchOpen} onClick={() => { setTopicSearchOpen(false); setSelectedView("latest") }}>
                <Clock3 aria-hidden="true" /><span className="reader-source-name">最新</span>
              </button>
              <button type="button" className={"reader-source-row " + (selectedView === "recommended" && !topicSearchOpen ? "is-selected" : "")} aria-pressed={selectedView === "recommended" && !topicSearchOpen} onClick={() => { setTopicSearchOpen(false); setSelectedView("recommended") }}>
                <Sparkles aria-hidden="true" /><span className="reader-source-name">推荐</span>
              </button>
              <button type="button" className={"reader-source-row " + (selectedView === "history" && !topicSearchOpen ? "is-selected" : "")} aria-pressed={selectedView === "history" && !topicSearchOpen} onClick={() => {
                setTopicSearchOpen(false)
                setSelectedSourceId(null)
                setSelectedCollectionId("all")
                setSelectedItemId(null)
                setSelectedView("history")
              }}>
                <HistoryIcon aria-hidden="true" /><span className="reader-source-name">浏览记录</span>
                <span className="reader-source-count">{selectedView === "history" ? total : ""}</span>
              </button>
              <button type="button" className={"reader-source-row " + (topicSearchOpen ? "is-selected" : "")} aria-pressed={topicSearchOpen} onClick={() => {
                setSelectedSourceId(null)
                setSelectedCollectionId("all")
                setSelectedItemId(null)
                setTopicSearchOpen(true)
              }}>
                <Search aria-hidden="true" /><span className="reader-source-name">话题搜索</span>
              </button>
            </nav>

            <div className="reader-sidebar-section-label">资讯分类</div>
            <div className="reader-source-tree">
              <button
                type="button"
                className={"reader-tree-all " + (selectedCollectionId === "all" && !selectedSourceId && selectedView !== "history" && !topicSearchOpen ? "is-selected" : "")}
                aria-pressed={selectedCollectionId === "all" && !selectedSourceId && selectedView !== "history" && !topicSearchOpen}
                onClick={() => selectCollection("all")}
              >
                <SourceIcon label="全部资讯" /><span className="reader-source-name">全部来源</span><span className="reader-source-count">{itemCount}</span>
              </button>

              {NEWS_COLLECTION_GROUPS.map((group) => {
                const groupSources = sources.filter((source) => group.providers.some((provider) => provider.id === source.sourceType))
                const groupItemCount = groupSources.reduce((sum, source) => sum + source.itemCount, 0)
                const groupExpanded = expandedCollections.has(group.id)
                const groupSelected = selectedCollectionId === group.id && !selectedSourceId && selectedView !== "history" && !topicSearchOpen
                return (
                  <section className="reader-collection-group" key={group.id}>
                    <div className={"reader-collection-row " + (groupSelected ? "is-selected" : "")}>
                      <button type="button" className="reader-tree-select" aria-pressed={groupSelected} onClick={() => selectCollection(group.id)}>
                        <span className="reader-tree-icon" aria-hidden="true">
                          {group.id === "frontier" ? <Sparkles /> : group.id === "forums" ? <Gamepad2 /> : <Rss />}
                        </span>
                        <span className="reader-source-name">{group.title}</span><span className="reader-source-count">{groupItemCount}</span>
                      </button>
                      <button type="button" className="reader-tree-expand" aria-label={(groupExpanded ? "收起" : "展开") + group.title} aria-expanded={groupExpanded} onClick={() => toggleCollectionExpanded(group.id)}>
                        {groupExpanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
                      </button>
                    </div>
                    {groupExpanded && (
                      <div className="reader-provider-list">
                        {group.providers.map((provider) => {
                          const providerSources = sources.filter((source) => source.sourceType === provider.id)
                          const providerSelected = selectedCollectionId === provider.id && !selectedSourceId && selectedView !== "history" && !topicSearchOpen
                          const providerExpanded = expandedProviderType === provider.id
                          return (
                            <div className="reader-provider-group" key={provider.id}>
                              <div className={"reader-provider-row " + (providerSelected ? "is-selected" : "")}>
                                <button type="button" className="reader-tree-select" aria-pressed={providerSelected} onClick={() => selectCollection(provider.id)}>
                                  <SourceIcon label={provider.title} sourceType={provider.id} />
                                  <span className="reader-provider-copy">
                                    <span className="reader-source-name">{provider.title}</span>
                                    <span className="reader-provider-description">{provider.description}</span>
                                  </span>
                                  <span className="reader-source-count">{providerSources.length}</span>
                                </button>
                                <button type="button" className="reader-tree-expand" aria-label={(providerExpanded ? "收起" : "展开") + provider.title + "订阅源"} aria-expanded={providerExpanded} onClick={() => toggleProviderExpanded(provider.id)}>
                                  {providerExpanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
                                </button>
                              </div>
                              {providerExpanded && (
                                <div className="reader-provider-sources">
                                  {providerSources.length === 0 ? (
                                    <p className="reader-tree-empty">尚未添加{provider.title}订阅源</p>
                                  ) : providerSources.map((source) => {
                                    const status = sourceStatus(source)
                                    const busy = busySourceId === source.id
                                    return (
                                      <article className={"reader-tree-leaf " + (selectedSourceId === source.id ? "is-selected" : "")} key={source.id}>
                                        <button type="button" className="reader-tree-leaf-select" aria-pressed={selectedSourceId === source.id} onClick={() => {
                                          setTopicSearchOpen(false)
                                          setSelectedView("latest")
                                          setSelectedCollectionId(source.sourceType)
                                          setSelectedSourceId(source.id)
                                          setSelectedItemId(null)
                                        }}>
                                          <SourceIcon src={source.iconUrl} label={source.title} sourceType={source.sourceType} />
                                          <span className="reader-source-name">{source.title}</span><span className="reader-source-count">{source.itemCount}</span>
                                        </button>
                                        <div className="reader-tree-leaf-meta">
                                          <span className={"reader-status " + status.className}>{status.label}</span>
                                          {source.lastCheckedAt && !source.lastError && <span className="reader-tree-checked" title={"最近检查 " + formatTime(source.lastCheckedAt)}>{formatTime(source.lastCheckedAt)}</span>}
                                          <button type="button" className="reader-tree-action" title={"刷新 " + source.title} aria-label={"刷新 " + source.title} disabled={busy || refreshingAll || refreshingTrackedAi} onClick={() => void handleRefreshSource(source)}>
                                            {busy ? <LoaderCircle aria-hidden="true" className="reader-spin" /> : <RefreshCw aria-hidden="true" />}
                                          </button>
                                          <button type="button" className="reader-tree-action is-danger" title={"取消订阅 " + source.title} aria-label={"取消订阅 " + source.title} disabled={busy} onClick={() => void handleDeleteSource(source)}>
                                            <X aria-hidden="true" />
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
          </aside>

          {topicSearchOpen ? (
            <section className="reader-search-panel" aria-label="话题搜索">
              <TopicSearchPanel onUnauthorized={(message) => {
                setSessionError(message)
                setSessionState("expired")
              }} />
            </section>
          ) : (
            <div className="reader-workspace">
              <section className="reader-feed" aria-label="资讯列表">
                <div className="reader-feed-heading">
                  <div>
                    <h2>
                      {selectedView === "history"
                        ? "浏览记录"
                        : selectedView === "recommended"
                          ? selectedCollectionId === "all" ? "推荐资讯" : selectedCollectionTitle + " · 推荐"
                          : selectedSource?.title ?? (selectedCollectionId === "all" ? "最新资讯" : selectedCollectionTitle)}
                    </h2>
                    <p>
                      {selectedView === "history"
                        ? "共 " + total + " 篇曾打开的文章"
                        : selectedView === "recommended" && recommendationState === "warming_up"
                        ? "兴趣信号较少，暂按最新顺序展示（" + total + " 条）"
                        : selectedView === "recommended" && recommendationState === "keyword_fallback"
                        ? "语义排序不可用，暂按关键词推荐（" + total + " 条）"
                        : selectedView === "recommended" && recommendationState === "no_matches"
                          ? "当前兴趣关键词没有匹配到已采集内容"
                          : "共 " + total + " 条" + (selectedView === "recommended" ? "匹配内容" : "已保存")}
                    </p>
                  </div>
                  {loading && <LoaderCircle aria-label="正在加载资讯" className="reader-spinner reader-spinner-small" />}
                </div>

                {!loading && items.length === 0 ? (
                  <div className="reader-empty">
                    <span><Rss aria-hidden="true" /></span>
                    <h3>
                      {selectedView === "history"
                        ? "还没有浏览记录"
                        : selectedCollectionSources.length === 0
                        ? "先添加一个订阅源"
                        : selectedView === "recommended" && recommendationState === "warming_up"
                          ? "还没有足够的兴趣信号"
                          : selectedView === "recommended" && recommendationState === "keyword_fallback"
                            ? "语义排序暂不可用"
                            : selectedView === "recommended" && recommendationState === "no_matches"
                              ? "暂时没有匹配内容"
                              : selectedSource && (selectedSource.sourceType === "github" || selectedSource.sourceType === "civitai")
                                ? trackedSourceEmptyCopy(selectedSource).title
                              : selectedCollectionTitle + "暂时没有资讯"}
                    </h3>
                    <p>
                      {selectedView === "history"
                        ? "点击资讯中的“阅读原文”后，文章会出现在这里。"
                        : selectedCollectionSources.length === 0
                        ? "添加 RSS、贴吧或小黑盒订阅源后，资讯会出现在这里。"
                        : selectedView === "recommended" && recommendationState === "warming_up"
                          ? "阅读原文或导入浏览历史后，推荐列表会根据本地兴趣记录生成。"
                          : selectedView === "recommended" && recommendationState === "keyword_fallback"
                            ? "当前按关键词排序展示已采集内容。配置并启用 embedding 后，推荐会使用 RRF 融合关键词与正文语义排序。"
                            : selectedView === "recommended" && recommendationState === "no_matches"
                              ? "当前已采集文章中没有匹配兴趣关键词的内容。"
                              : selectedSource && (selectedSource.sourceType === "github" || selectedSource.sourceType === "civitai")
                                ? trackedSourceEmptyCopy(selectedSource).description
                              : "新采集的内容会按时间排列，之后可以随时回来查看。"}
                    </p>
                  </div>
                ) : (
                  <div className="reader-item-list" aria-label="已收集的资讯">
                    {items.map((item) => {
                      const showOriginal = originalTranslationIds.has(item.id)
                      const displayTitle = showOriginal ? item.title : item.translatedTitle || item.title
                      const rowSummary = item.agentSummary || previewContent((showOriginal ? item.content : item.translatedContent || item.content) || "").text
                      const itemTime = selectedView === "history" ? item.lastOpenedAt ?? item.fetchedAt : item.publishedAt ?? item.fetchedAt
                      return (
                        <article className={"reader-item-row " + (selectedItem?.id === item.id ? "is-selected" : "")} key={item.id}>
                          <button type="button" className="reader-item-row-button" aria-pressed={selectedItem?.id === item.id} onClick={() => setSelectedItemId(item.id)}>
                            <div className="reader-item-row-meta">
                              <SourceIcon src={item.sourceIconUrl} label={item.sourceTitle} />
                              <span className="reader-item-source">{item.sourceTitle}</span>
                              {item.isHistorical && <span className="reader-historical-badge" title="该内容发布于订阅之前">订阅前</span>}
                              <time dateTime={itemTime}>{formatTime(itemTime)}</time>
                            </div>
                            <h3>{displayTitle}</h3>
                            <p className="reader-item-row-summary">{rowSummary}</p>
                            {item.agentStatus === "waiting_model" && <span className="reader-agent-status">等待配置模型</span>}
                            {(item.agentStatus === "pending" || item.agentStatus === "processing" || item.agentStatus === "retry") && <span className="reader-agent-status">Agent 处理中</span>}
                            {item.agentStatus === "failed" && <span className="reader-agent-status is-error">Agent 处理失败</span>}
                          </button>
                        </article>
                      )
                    })}
                  </div>
                )}

                {items.length > 0 && items.length < total && (
                  <div className="reader-load-more">
                    <button className="reader-button reader-button-secondary" type="button" disabled={loadingMore} onClick={() => void handleLoadMore()}>
                      {loadingMore ? <LoaderCircle aria-hidden="true" className="reader-spin" /> : <Plus aria-hidden="true" />}
                      <span>{loadingMore ? "正在加载" : "加载更多"}</span>
                    </button>
                  </div>
                )}
              </section>

              <section className="reader-detail-panel" aria-label="资讯详情">
                {!selectedItem ? (
                  <div className="reader-detail-empty">
                    {loading
                      ? <LoaderCircle aria-label="正在加载资讯详情" className="reader-spinner" />
                      : selectedSource && (selectedSource.sourceType === "github" || selectedSource.sourceType === "civitai")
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
                                {selectedSource.sourceType === "github" ? "打开 GitHub 仓库" : "打开 Civitai 模型"}<ArrowUpRight aria-hidden="true" />
                              </a>
                            )}
                          </>
                        : <><span><Newspaper aria-hidden="true" /></span><h2>选择一条资讯</h2><p>翻译、Agent 摘要和原文入口会在这里展示。</p></>}
                  </div>
                ) : (() => {
                  const item = selectedItem
                  const showOriginal = originalTranslationIds.has(item.id)
                  const hasTranslation = Boolean(item.translatedTitle || item.translatedContent)
                  const displayTitle = showOriginal ? item.title : item.translatedTitle || item.title
                  const displayContent = showOriginal ? item.content : item.translatedContent || item.content
                  const preview = previewContent(displayContent || "")
                  const expanded = expandedContentIds.has(item.id)
                  const itemTime = selectedView === "history" ? item.lastOpenedAt ?? item.fetchedAt : item.publishedAt ?? item.fetchedAt
                  return (
                    <article className="reader-detail-article">
                      <div className="reader-detail-meta">
                        <SourceIcon src={item.sourceIconUrl} label={item.sourceTitle} />
                        <span className="reader-item-source">{item.sourceTitle}</span>
                        {item.isHistorical && <span className="reader-historical-badge" title="该内容发布于订阅之前">订阅前</span>}
                        {item.author && <span>{item.author}</span>}
                        <time dateTime={itemTime}>{formatTime(itemTime)}</time>
                      </div>
                      <h2>{displayTitle}</h2>
                      {hasTranslation && (
                        <button type="button" className="reader-content-toggle" aria-pressed={showOriginal} onClick={() => setOriginalTranslationIds((current) => {
                          const next = new Set(current)
                          if (next.has(item.id)) next.delete(item.id)
                          else next.add(item.id)
                          return next
                        })}>
                          {showOriginal ? "显示中文译文" : "显示原文"}
                        </button>
                      )}
                      {item.recommendationReason && <p className="reader-recommendation-reason">{item.recommendationReason}</p>}
                      {!item.githubActivityDay && item.agentSummary && (
                        <section className="reader-agent-summary">
                          <strong>Agent 摘要</strong>
                          <p>{item.agentSummary}</p>
                          {item.agentHighlights && item.agentHighlights.length > 0 && (
                            <ul>{item.agentHighlights.map((highlight, index) => <li key={item.id + "-highlight-" + index}>{highlight}</li>)}</ul>
                          )}
                        </section>
                      )}
                      {item.githubActivityDay && item.agentHighlights && item.agentHighlights.length > 0 && (
                        <ul className="reader-agent-highlights">{item.agentHighlights.map((highlight, index) => <li key={item.id + "-highlight-" + index}>{highlight}</li>)}</ul>
                      )}
                      {item.agentStatus && item.agentStatus !== "completed" && item.agentStatus !== "skipped" && (
                        <p className={"reader-detail-agent-status " + (item.agentStatus === "failed" ? "is-error" : "")}>
                          {item.agentStatus === "waiting_model" ? "等待配置模型以生成中文摘要和译文。" : item.agentStatus === "failed" ? "Agent 处理失败，可查看原文。" : "Agent 正在整理这条资讯…"}
                        </p>
                      )}
                      {item.imageUrl && (
                        <div className="reader-detail-image">
                          <CachedImage
                            src={item.imageUrl}
                            alt={displayTitle + " 的配图"}
                            className="reader-detail-image-content"
                            fallback={<span className="reader-item-thumbnail-fallback" aria-label="图片无法显示"><ImageOff aria-hidden="true" /></span>}
                          />
                        </div>
                      )}
                      {displayContent && !(item.githubActivityRepositoryDigest && item.agentSummary) && (
                        <>
                          <p className="reader-item-content">{expanded ? displayContent : preview.text}</p>
                          {preview.truncated && (
                            <button type="button" className="reader-content-toggle" aria-expanded={expanded} onClick={() => setExpandedContentIds((current) => {
                              const next = new Set(current)
                              if (next.has(item.id)) next.delete(item.id)
                              else next.add(item.id)
                              return next
                            })}>{expanded ? "收起" : "展开全部"}</button>
                          )}
                        </>
                      )}
                      {(item.githubActivityRepositoryDigest || item.githubActivityDay) && (item.githubActivityEventCount ?? 0) > 0 && (
                        <GitHubActivityDetails sourceId={item.sourceId} day={item.githubActivityDay} eventCount={item.githubActivityEventCount ?? 0} />
                      )}
                      <div className="reader-item-actions">
                        <div className="reader-feedback-actions" aria-label="资讯反馈">
                          <button type="button" className={"reader-feedback-button " + (item.userFeedback === "like" ? "is-selected" : "")} aria-label={"赞：" + displayTitle} aria-pressed={item.userFeedback === "like"} disabled={feedbackPendingItemId !== null} onClick={() => void handleArticleFeedback(item, "like")}>
                            <ThumbsUp aria-hidden="true" /><span>{item.userFeedback === "like" ? "已赞" : "赞"}</span>
                          </button>
                          <button type="button" className={"reader-feedback-button " + (item.userFeedback === "not_interested" ? "is-selected" : "")} aria-label={"踩：" + displayTitle} aria-pressed={item.userFeedback === "not_interested"} disabled={feedbackPendingItemId !== null} onClick={() => void handleArticleFeedback(item, "not_interested")}>
                            <ThumbsDown aria-hidden="true" /><span>{item.userFeedback === "not_interested" ? "已踩" : "踩"}</span>
                          </button>
                        </div>
                        {isSafeWebUrl(item.url) && (
                          <a className="reader-item-link" href={item.url} target="_blank" rel="noopener noreferrer" onClick={() => void recordOriginalOpened(item.id).catch(() => undefined)}>
                            {selectedView === "history" ? "再次阅读原文" : "阅读原文"} <ArrowUpRight aria-hidden="true" />
                          </a>
                        )}
                      </div>
                    </article>
                  )
                })()}
              </section>
            </div>
          )}
        </div>
      </main>
      <footer className="reader-footer"><span>内容保存在本机</span><span>TabKeep 资讯</span></footer>
      <dialog
        className="reader-provider-dialog reader-add-source-dialog"
        ref={addSourceDialogRef}
        aria-labelledby="reader-add-source-title"
        onClose={() => setAddSourceDialogOpen(false)}
        onCancel={() => setAddSourceDialogOpen(false)}
      >
        <div className="reader-provider-dialog-panel">
          <header className="reader-provider-dialog-header">
            <div>
              <p className="reader-eyebrow">ADD SOURCE</p>
              <h2 id="reader-add-source-title">添加来源</h2>
            </div>
            <button type="button" className="reader-icon-button" aria-label="关闭" onClick={() => setAddSourceDialogOpen(false)}>
              <X aria-hidden="true" />
            </button>
          </header>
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
                  placeholder="小黑盒主页、贴吧主页、RSSHub 路由或 RSS/Atom 地址"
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
                <label>
                  <span>小黑盒区块</span>
                  <select value={xiaoheiheSection} onChange={(event) => setXiaoheiheSection(event.target.value as "news" | "discount")}>
                    <option value="news">游戏新闻</option>
                    <option value="discount">游戏折扣</option>
                  </select>
                </label>
                {xiaoheiheSection === "discount" && (
                  <label>
                    <span>游戏平台</span>
                    <select value={xiaoheihePlatform} onChange={(event) => setXiaoheihePlatform(event.target.value as typeof xiaoheihePlatform)}>
                      <option value="pc">PC</option>
                      <option value="switch">Switch</option>
                      <option value="psn">PSN</option>
                      <option value="xbox">Xbox</option>
                    </select>
                  </label>
                )}
              </div>
            )}
            <p id="reader-feed-help">
              支持小黑盒游戏新闻与折扣、贴吧主页 URL、RSSHub 和 RSS/Atom。微博请填写 RSSHub 用户路由（/weibo/user/UID）。
            </p>
            {addSourceError && <p className="reader-add-source-error" role="alert">{addSourceError}</p>}
          </form>
          <div className="reader-add-source-footer">
            <div>
              <strong>从账号导入订阅</strong>
              <p>连接小黑盒，或导入 GitHub Watch 和 Civitai 收藏。</p>
            </div>
            <button type="button" className="reader-button reader-button-secondary" onClick={() => {
              setAddSourceDialogOpen(false)
              setProviderDialogOpen(true)
            }}>
              选择账号来源 <ChevronRight aria-hidden="true" />
            </button>
          </div>
        </div>
      </dialog>
      <ProviderDialog
        open={providerDialogOpen}
        onClose={() => setProviderDialogOpen(false)}
        onSubscribed={(addedSources, _newItems, notice) => {
          const lastAdded = addedSources.at(-1)
          if (lastAdded) {
            setSelectedSourceId(lastAdded.id)
            setSelectedCollectionId(lastAdded.sourceType)
            setTopicSearchOpen(false)
            setSelectedView("latest")
            setSelectedItemId(null)
            expandSourceInTree(lastAdded.sourceType)
          }
          setNotice(notice)
          setReloadVersion((version) => version + 1)
        }}
      />
    </div>
  )
}
