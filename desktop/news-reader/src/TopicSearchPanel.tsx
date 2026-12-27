/// <reference types="vite/client" />
import { TopicSearchProgress } from "./TopicSearchProgress"
import { useTopicComments } from "./useTopicComments"
import { useDouyinPageComments } from "./useDouyinPageComments"
import { TopicInsights } from "./TopicInsights"
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react"
import {
  ArrowLeft,
  AlertCircle,
  ChartColumn,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  LoaderCircle,
  LockKeyhole,
  Search,
  Unplug,
  X,
} from "lucide-react"

import {
  cancelTopicSearchAuth,
  checkTopicSearchAuth,
  completeTopicSearchAuth,
  disconnectTopicSearchAuth,
  getTopicSearchAuth,
  NewsApiError,
  saveTopicSearchPreference,
  searchNewsTopics,
  startTopicSearchAuth,
  type TopicSearchAuth,
  type TopicSearchAuthProvider,
  type TopicSearchCommentTaskResponse,
  type TopicSearchCommentTaskState,
  type TopicSearchItem,
  type TopicSearchProviderId,
  type TopicSearchProviderState,
  type TopicSearchResponse,
} from "./api"

const showTopicProvider = (id: TopicSearchProviderId) => import.meta.env.DEV || id !== "douyin"

const ALL_PROVIDERS: { id: TopicSearchProviderId; title: string }[] = [
  { id: "local", title: "本地资讯" },
  { id: "tieba", title: "百度贴吧" },
  { id: "xiaoheihe", title: "小黑盒" },
  { id: "zhihu", title: "知乎" },
  { id: "weibo", title: "微博" },
  { id: "douyin", title: "抖音" },
  { id: "bilibili", title: "哔哩哔哩" },
]

const PROVIDERS = ALL_PROVIDERS.filter(({ id }) => showTopicProvider(id))
// 同一链接优先归到能提供评论的原平台。平台之间按固定次序去重，与网络返回顺序无关。
const RESULT_ORDER = PROVIDERS.map(({ id }) => id).sort((a, b) => Number(a === "local") - Number(b === "local"))
const AUTH_PROVIDERS = (["tieba", "zhihu", "weibo", "douyin", "bilibili"] as const satisfies readonly TopicSearchAuthProvider[]).filter(showTopicProvider)
type AuthProvider = typeof AUTH_PROVIDERS[number]
const MANUAL_BROWSER_PROVIDERS = new Set<AuthProvider>(["zhihu", "douyin", "bilibili"])
type TopicSearchOptions = {
  query: string
  providers: TopicSearchProviderId[]
  timeRange: "24h" | "7d" | "all"
}

const ACCOUNT_STATUS: Record<TopicSearchAuth["state"], string> = {
  connected: "已检测到登录",
  connecting: "等待登录确认",
  disconnected: "未连接",
  login_required: "需要重新登录",
  unverified: "待检测",
  unavailable: "暂时无法连接",
}

function isAuthProvider(provider: TopicSearchProviderId): provider is AuthProvider {
  return (AUTH_PROVIDERS as readonly string[]).includes(provider)
}

function authProviderTitle(provider: AuthProvider): string {
  const titles: Record<AuthProvider, string> = {
    tieba: "百度贴吧",
    zhihu: "知乎",
    weibo: "微博",
    douyin: "抖音",
    bilibili: "哔哩哔哩",
  }
  return titles[provider]
}

function commentStateLabel(state: TopicSearchCommentTaskState | TopicSearchCommentTaskResponse["items"][number]["state"]): string {
  switch (state) {
    case "queued": return "等待采集"
    case "running": return "正在采集"
    case "completed": return "采集完成"
    case "partial": return "部分可用"
    case "login_required": return "需要登录"
    case "limited": return "平台限制"
    case "expired": return "评论已过期"
    case "failed": return "采集失败"
  }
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

function formatTime(value: string | null): string {
  if (!value) return "时间未知"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" }).format(date)
}

function hasComments(provider: TopicSearchProviderId) {
  return provider !== "local"
}

function groupResults(result: TopicSearchResponse | null) {
  const groups = new Map<TopicSearchProviderId, TopicSearchItem[]>()
  const merged = new Map<TopicSearchProviderId, number>()
  for (const item of result?.items ?? []) {
    const group = groups.get(item.provider) ?? []
    group.push(item)
    groups.set(item.provider, group)
  }
  // 仅在展示和分析时合并，原平台重试后不再命中时，本地副本仍能恢复。
  const seen = new Set<string>()
  for (const id of RESULT_ORDER) {
    const posts = groups.get(id)
    if (!posts) continue
    const visible = posts.filter(post => {
      if (seen.has(post.key)) return false
      seen.add(post.key)
      return true
    })
    if (posts.length !== visible.length) merged.set(id, posts.length - visible.length)
    if (visible.length) groups.set(id, visible)
    else groups.delete(id)
  }
  const searchResult = result && { ...result, items: [...groups.values()].flat() }
  return { searchResult, resultGroups: groups, merged }
}

function mergePageResults(previous: TopicSearchItem[], incoming: TopicSearchItem[]) {
  // 同一张卡片补齐链接后会换 key。仅在作者和标题能唯一对应一个链接时合并。
  const items = new Map(previous.map(item => [item.key, item]))
  for (const item of incoming) if (!items.has(item.key)) items.set(item.key, item)
  const identity = (item: TopicSearchItem) => JSON.stringify([item.title, item.author])
  const linked = new Map<string, number>()
  for (const item of items.values()) {
    if (item.provider !== "douyin" || !item.url || !item.author) continue
    const name = identity(item)
    linked.set(name, (linked.get(name) ?? 0) + 1)
  }
  return [...items.values()].filter(item =>
    item.provider !== "douyin" || item.url || !item.author || linked.get(identity(item)) !== 1)
}

type TopicLaunch = { query: string; analyze: boolean; id: number }

export function TopicSearchPanel({ onUnauthorized, launch }: {
  onUnauthorized: (message: string) => void
  launch?: TopicLaunch
}) {
  const [query, setQuery] = useState("")
  const [providers, setProviders] = useState<TopicSearchProviderId[]>(PROVIDERS.map(({ id }) => id))
  const [timeRange, setTimeRange] = useState<TopicSearchOptions["timeRange"]>("7d")
  const [activeSearch, setActiveSearch] = useState<TopicSearchOptions | null>(null)
  const [requestedGroups, setOpenGroups] = useState<TopicSearchProviderId[]>([])
  const [allResults, setAllResults] = useState<TopicSearchResponse | null>(null)
  const { searchResult, resultGroups, merged } = useMemo(() => groupResults(allResults), [allResults])
  const [douyinPageRead, setDouyinPageRead] = useState(false)
  const [pageTasks, setPageTasks] = useState<Record<string, string | null>>({})
  const [searching, setSearching] = useState<TopicSearchProviderId[]>([])
  const loading = searching.length > 0
  const [analysisOpen, setAnalysisOpen] = useState(false)
  const [searchNumber, setSearchNumber] = useState(0)
  const [error, setError] = useState("")
  const [checkingAccounts, setCheckingAccounts] = useState(false)
  const [accounts, setAccounts] = useState<Partial<Record<AuthProvider, TopicSearchAuth>>>({})
  const comments = useTopicComments(onUnauthorized, searchResult?.items)
  const { commentTaskIds, commentTasks, commentTaskMessages, commentItemTaskIds } = comments
  const [authBusy, setAuthBusy] = useState<AuthProvider | null>(null)
  const [cancelling, setCancelling] = useState<AuthProvider[]>([])
  const [authMessage, setAuthMessage] = useState("")
  const [authError, setAuthError] = useState("")
  const [authDialogOpen, setAuthDialogOpen] = useState(false)
  const [activeLoginProvider, setActiveLoginProvider] = useState<AuthProvider | null>(null)
  const authDialogRef = useRef<HTMLDialogElement>(null)
  const authGenerationRef = useRef(0)
  const pendingSearch = useRef(new Map<TopicSearchProviderId, AbortController>())
  const failedPages = useRef(new Map<TopicSearchProviderId, string>())
  const [cursors, setCursors] = useState<Partial<Record<TopicSearchProviderId, string>>>({})
  useEffect(() => () => {
    pendingSearch.current.forEach(controller => controller.abort())
    pendingSearch.current.clear()
  }, [])

  useEffect(() => {
    const dialog = authDialogRef.current
    if (!dialog) return
    if (authDialogOpen && !dialog.open) dialog.showModal()
    if (!authDialogOpen && dialog.open) dialog.close()
  }, [authDialogOpen])

  useEffect(() => {
    if (!authDialogOpen) return
    let cancelled = false
    setCheckingAccounts(true)
    setAccounts({})
    setAuthError("")
    setAuthMessage("")
    void Promise.allSettled(AUTH_PROVIDERS.map(getTopicSearchAuth)).then((results) => {
      if (cancelled) return
      const next: Partial<Record<AuthProvider, TopicSearchAuth>> = {}
      results.forEach((result, index) => {
        if (result.status === "fulfilled") next[AUTH_PROVIDERS[index]] = result.value
      })
      setAccounts(next)
      setCheckingAccounts(false)
    })
    return () => {
      cancelled = true
      authGenerationRef.current += 1
    }
  }, [authDialogOpen])

  useEffect(() => {
    if (!authDialogOpen || !activeLoginProvider || authBusy) return
    let cancelled = false
    let timer = 0
    const pollLogin = async () => {
      try {
        const result = await completeTopicSearchAuth(activeLoginProvider)
        if (cancelled) return
        setAuthError("")
        setAccounts((current) => ({ ...current, [activeLoginProvider]: result }))
        setAuthMessage(result.message)
        if (result.state !== "connecting") {
          setActiveLoginProvider(null)
          return
        }
      } catch (reason) {
        if (!cancelled) {
          if (reason instanceof NewsApiError && reason.status === 401) onUnauthorized(reason.message)
          else setAuthError(reason instanceof Error ? reason.message : String(reason))
        }
      }
      if (!cancelled) timer = window.setTimeout(() => void pollLogin(), 2000)
    }
    timer = window.setTimeout(() => void pollLogin(), 500)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [activeLoginProvider, authBusy, authDialogOpen, onUnauthorized])

  const groups = PROVIDERS.filter(({ id }) => resultGroups.has(id))
  // 已展开的分组被合并或重试后消失时，继续展示一组结果。用户主动收起时保持收起。
  const openGroups = requestedGroups.filter(id => resultGroups.has(id))
  if (requestedGroups.length && !openGroups.length && groups.length) openGroups.push(groups[0].id)
  const douyinState = import.meta.env.DEV && activeSearch?.providers.includes("douyin")
    ? searchResult?.states.find(s => s.provider === "douyin") : undefined
  const douyinItems = resultGroups.get("douyin") ?? []
  const videoPage = useDouyinPageComments(query.trim(), douyinItems, comments.commentResultsByKey, onUnauthorized)
  const commentResultsByKey = videoPage.results
  const extraSamples = videoPage.standalone.filter(video => video.included).map(video => video.item)
  const showVideoRead = import.meta.env.DEV && providers.includes("douyin") &&
    (providers.length === 1 || (activeSearch?.providers.includes("douyin") && activeSearch.query === query.trim()))
  const pageItems = douyinItems.filter(item => Object.prototype.hasOwnProperty.call(pageTasks, item.key))
  const canReadDouyinPage = douyinState?.canReadExistingPage ||
    ((douyinPageRead || pageItems.length > 0) && (douyinState?.state === "empty" || douyinState?.state === "success"))
  const showPageShortcut = import.meta.env.DEV && providers.length === 1 && providers[0] === "douyin" &&
    (!activeSearch?.providers.includes("douyin") || activeSearch.query !== query.trim() || activeSearch.timeRange !== timeRange) &&
    (!douyinState || canReadDouyinPage || douyinState.state === "success" || douyinState.state === "empty")
  const showPageRetry = canReadDouyinPage && !showPageShortcut
  const videos = pageItems.filter(item => /^https:\/\/www\.douyin\.com\/video\/[0-9]{1,24}$/.test(item.url ?? ""))
  const pendingVideos = videos.filter(({ key }) => {
    const task = commentItemTaskIds[key]
    return !videoPage.matched.has(key) && pageTasks[key] && (!task || (task !== pageTasks[key] && commentTaskMessages[task]?.state === "expired"))
  })
  // 每次只启动一个批次，重叠视频沿用先前任务和评论。
  const batch = pendingVideos.length ? pageTasks[pendingVideos[0].key] : null
  const batchKeys = pendingVideos.filter(item => pageTasks[item.key] === batch).map(item => item.key)
  const collecting = douyinItems.some(item => commentTaskIds.includes(commentItemTaskIds[item.key]))
  const unavailable = videos.some(({ key }) => !videoPage.matched.has(key) && !pageTasks[key] && !commentItemTaskIds[key])
  const failures = searchResult?.states.filter(({ state }) => !["success", "empty", "not_selected"].includes(state)) ?? []
  const allOpen = groups.every(({ id }) => openGroups.includes(id))

  useEffect(() => {
    if (!launch) return
    // 仅消费一次看板指令，后续输入或翻页不会改写关键词或重新触发搜索。
    const timer = window.setTimeout(() => {
      const keyword = launch.query.trim().slice(0, 160)
      setQuery(keyword)
      void runSearch(undefined, false, undefined, { ...launch, query: keyword })
    }, 0)
    return () => window.clearTimeout(timer)
  }, [launch?.id])

  function beginTopic(options: TopicSearchOptions, analyze = false) {
    setDouyinPageRead(false)
    setPageTasks({})
    setSearchNumber(n => n + 1)
    setOpenGroups([])
    setCursors({})
    failedPages.current.clear()
    setAnalysisOpen(analyze)
    setAllResults({ query: options.query, items: [], states: [], nextCursor: null, commentTaskId: null })
    setActiveSearch(options)
    comments.resetComments()
  }

  async function readVideoComments() {
    if (!showVideoRead || loading || !query.trim()) return
    setError("")
    const sameTopic = activeSearch?.query === query.trim()
    if (!await videoPage.read(sameTopic)) return
    if (!sameTopic) beginTopic({ query: query.trim(), timeRange, providers: [] })
    else setOpenGroups(current => current.includes("douyin") ? current : [...current, "douyin"])
  }

  async function runSearch(event?: FormEvent<HTMLFormElement>, append = false,
    action?: TopicSearchProviderId | "douyinExistingPage" | "douyinPageOnly", start?: TopicLaunch): Promise<void> {
    event?.preventDefault()
    const direct = action === "douyinPageOnly"
    const readPage = direct || action === "douyinExistingPage"
    // 首次读取使用表单里的关键词和时间，重读只合并已提交的同一查询。
    if (direct && (!showPageShortcut || pendingSearch.current.size)) return
    if (action === "douyinExistingPage" && !canReadDouyinPage) return
    const retry = direct ? undefined : action === "douyinExistingPage" ? "douyin" : action
    const pending = pendingSearch.current
    if (pending.size && !retry) {
      pending.forEach(controller => controller.abort())
      if (!start) return
      pending.clear()
    }
    const options: TopicSearchOptions = (append || retry) && activeSearch
      ? activeSearch
      : { query: start?.query ?? query.trim(), providers, timeRange }
    if (!options.query || !options.providers.length) {
      setError(options.query ? "至少选择一个搜索范围。" : "请输入要搜索的话题关键词。")
      return
    }
    const fresh = !append && !retry
    let opened = !fresh && !!searchResult?.items.length
    setError("")
    if (fresh) {
      videoPage.cancel()
      if (activeSearch?.query !== options.query || !options.providers.includes("douyin")) videoPage.clear()
      beginTopic(options, !!start?.analyze)
    }
    async function loadProvider(provider: TopicSearchProviderId) {
      if (pending.has(provider)) return
      const cursor = append ? cursors[provider] : retry && !readPage ? failedPages.current.get(provider) : undefined
      if (append && !cursor) return
      if (provider === "douyin") setDouyinPageRead(readPage)
      const controller = new AbortController()
      pending.set(provider, controller)
      setSearching([...pending.keys()])
      let timedOut = false
      const timer = window.setTimeout(() => {
        timedOut = true
        controller.abort()
      }, 20000)
      try {
        const result = await searchNewsTopics({
          ...options, providers: [provider], ...(readPage ? { douyinExistingPage: true } : { cursor }),
        }, controller.signal)
        if (pending.get(provider) !== controller) return
        if (controller.signal.aborted) throw new Error("已停止")
        const outcome = result.states.find(s => s.provider === provider)
        // 读取已打开的页面不消耗后台翻页进度。未读到帖子时保留旧结果和评论。
        const succeeded = readPage ? outcome?.state === "success" && result.items.length > 0
          : !outcome || outcome.state === "success" || outcome.state === "empty"
            || (!cursor && outcome.state === "auth_expired_fallback" && result.items.length > 0)
        if (!succeeded && cursor) failedPages.current.set(provider, cursor)
        else if (!readPage) failedPages.current.delete(provider)
        if (!readPage && (succeeded || result.nextCursor)) setCursors(current => {
          const next = { ...current }
          if (result.nextCursor) next[provider] = result.nextCursor
          else delete next[provider]
          return next
        })
        if (outcome?.state === "auth_expired_fallback" && isAuthProvider(provider)) {
          setAccounts(current => {
            const account = current[provider]
            return account ? { ...current, [provider]: {
              ...account, connected: false, state: "login_required", message: outcome.message,
            } } : current
          })
        }
        if (!opened && result.items.length) {
          opened = true
          setOpenGroups(current => current.length ? current : [provider])
        }
        const replaceProvider = !readPage && !!retry && !cursor && succeeded
        if (readPage && succeeded) setPageTasks(current => {
          const next = { ...current }
          for (const item of result.items) next[item.key] = result.douyinPageCommentTaskId ?? null
          return next
        })
        if (replaceProvider && provider === "douyin") setPageTasks({})
        setAllResults(current => {
          const previous = current?.items ?? []
          const others = previous.filter(item => item.provider !== provider)
          const keep = replaceProvider ? [] : previous.filter(item => item.provider === provider)
          const posts = readPage ? mergePageResults(keep, result.items)
            : Array.from(new Map([...keep, ...result.items].map(item => [item.key, item])).values())
          return {
            ...result,
            localTotal: result.localTotal ?? current?.localTotal,
            states: [...(current?.states ?? []).filter(s => s.provider !== provider), ...(outcome ? [outcome] : [])],
            items: [...others, ...posts],
          }
        })
        comments.registerComments(provider, readPage ? null : result.commentTaskId, result.items, replaceProvider)
      } catch (reason) {
        if (pending.get(provider) !== controller) return
        if (cursor) failedPages.current.set(provider, cursor)
        const status = reason instanceof NewsApiError ? reason.status : 0
        if (status === 401 && reason instanceof Error) onUnauthorized(reason.message)
        const timeout = timedOut || status === 408 || status === 504
        const state: TopicSearchProviderState = {
          provider, title: PROVIDERS.find(p => p.id === provider)?.title ?? provider,
          state: timeout ? "timeout" : status === 429 ? "limited" : "error",
          message: timeout ? "网络响应超时，请稍后重试。" : controller.signal.aborted ? "已停止"
            : status === 429 ? "请求过于频繁，请稍后重试。" : "暂时无法完成搜索，请检查连接后重试。",
          connected: false, useAuthenticated: false,
          canReadExistingPage: readPage && (status === 0 || timeout || status >= 500),
        }
        setAllResults(current => current && {
          ...current, states: [...current.states.filter(s => s.provider !== provider), state],
        })
      } finally {
        window.clearTimeout(timer)
        if (pending.get(provider) === controller) {
          pending.delete(provider)
          setSearching([...pending.keys()])
        }
      }
    }
    await Promise.all((retry ? [retry] : options.providers).map(loadProvider))
  }

  async function leaveLogin(provider: AuthProvider) {
    const generation = ++authGenerationRef.current
    setActiveLoginProvider(null)
    setAuthMessage("")
    setAuthError("")
    setCancelling(current => [...current, provider])
    try {
      const account = await cancelTopicSearchAuth(provider)
      if (generation === authGenerationRef.current) {
        setAccounts(current => ({ ...current, [provider]: account }))
      }
    } catch {
      if (generation === authGenerationRef.current) setAuthError(authProviderTitle(provider) + "取消登录未确认，请重新连接。")
    } finally {
      setCancelling(current => current.filter(id => id !== provider))
    }
  }

  async function handleAuthAction(provider: AuthProvider, action: "start" | "disconnect" | "check" | "confirm"): Promise<void> {
    const generation = authGenerationRef.current
    setAuthBusy(provider)
    setAuthError("")
    setAuthMessage("")
    try {
      const actions = {
        start: startTopicSearchAuth,
        confirm: completeTopicSearchAuth,
        disconnect: disconnectTopicSearchAuth,
        check: checkTopicSearchAuth,
      }
      const result = await actions[action](provider)
      if (generation !== authGenerationRef.current) {
        if (action === "start" && result.state === "connecting") await cancelTopicSearchAuth(provider)
        return
      }
      setAccounts((current) => ({ ...current, [provider]: result }))
      const notice = authProviderTitle(provider) + " · " + result.message
      if (result.state === "unavailable" || result.state === "login_required") setAuthError(notice)
      else setAuthMessage(notice)
      setActiveLoginProvider(result.state === "connecting" ? provider : null)
    } catch (reason) {
      if (generation !== authGenerationRef.current) return
      if (reason instanceof NewsApiError && reason.status === 401) onUnauthorized(reason.message)
      else setAuthError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setAuthBusy(null)
    }
  }

  async function handlePreferenceChange(provider: AuthProvider, enabled: boolean): Promise<void> {
    setAuthBusy(provider)
    setAuthError("")
    try {
      const result = await saveTopicSearchPreference(provider, enabled)
      setAuthMessage(authProviderTitle(provider) + (enabled ? " 将使用账号搜索。" : " 将匿名搜索。"))
      setAccounts((current) => {
        const account = current[provider]
        return account ? { ...current, [provider]: { ...account, useAuthenticated: result.preferences[provider] } } : current
      })
    } catch (reason) {
      if (reason instanceof NewsApiError && reason.status === 401) onUnauthorized(reason.message)
      else setAuthError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setAuthBusy(null)
    }
  }

  function closeAuthDialog(): void {
    authGenerationRef.current += 1
    const provider = activeLoginProvider
    setActiveLoginProvider(null)
    setAuthDialogOpen(false)
    if (provider && !authBusy) void leaveLogin(provider)
  }

  return (
    <section className="reader-feed topic-search-panel" aria-label="跨平台话题搜索">
      <div className="reader-feed-heading topic-search-heading">
        <h2>话题搜索</h2>
        <button type="button" className="reader-link-button" disabled={authBusy !== null} onClick={() => setAuthDialogOpen(true)}>
          管理平台账号
        </button>
      </div>

      <form className="topic-search-form" onSubmit={(event) => void runSearch(event)}>
        <label className="reader-visually-hidden" htmlFor="topic-search-query">搜索话题</label>
        <div className="topic-search-query-row">
          <div className="reader-input-wrap">
            <Search aria-hidden="true" />
            <input
              id="topic-search-query"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索话题、产品或事件"
              maxLength={160}
              autoComplete="off"
            />
          </div>
          <label className="topic-search-range-label" htmlFor="topic-search-range">时间范围</label>
          <select id="topic-search-range" value={timeRange} onChange={(event) => setTimeRange(event.target.value as typeof timeRange)}>
            <option value="24h">最近 24 小时</option>
            <option value="7d">最近 7 天</option>
            <option value="all">不限时间</option>
          </select>
          <button className="reader-button reader-button-primary" type="submit" disabled={!loading && providers.length === 0}>
            {loading ? <X aria-hidden="true" /> : <Search aria-hidden="true" />}
            <span>{loading ? "停止搜索" : "搜索话题"}</span>
          </button>
        </div>
        <fieldset className="topic-search-provider-list">
          <legend className="reader-visually-hidden">搜索范围</legend>
          <button className="reader-link-button" type="button" onClick={()=>setProviders(providers.length === PROVIDERS.length ? [] : PROVIDERS.map(p=>p.id))}>
            {providers.length === PROVIDERS.length ? "清空选择" : "全选平台"}
          </button>
          {PROVIDERS.map((provider) => (
            <label key={provider.id} className="topic-search-provider-option">
              <input
                type="checkbox"
                checked={providers.includes(provider.id)}
                onChange={(event) => setProviders((current) => event.target.checked
                  ? [...current, provider.id]
                  : current.filter((selected) => selected !== provider.id))}
              />
              <span>{provider.title}</span>
            </label>
          ))}
          {showPageShortcut && <button type="button" className="reader-link-button"
            disabled={loading || !query.trim()} onClick={() => void runSearch(undefined, false, "douyinPageOnly")}>
            读取已打开的抖音页
          </button>}
          {showVideoRead && <button type="button" className="reader-link-button"
            disabled={loading || videoPage.reading || !query.trim()} onClick={() => void readVideoComments()}>
            {videoPage.reading ? "正在读取视频评论…" : "读取已打开视频的评论"}
          </button>}
        </fieldset>
        {showVideoRead && <div className="topic-video-hint" role="status">
          {!query.trim() ? "请填写话题关键词。" : videoPage.message ||
            "请在抖音打开视频并展开评论区。每次最多读取 20 条当前可见的一级评论，手动滚动后可再次读取。"}
        </div>}
      </form>

      {error && <div className="reader-notice reader-notice-error topic-search-notice" role="alert"><AlertCircle aria-hidden="true" /><span>{error}</span></div>}

      <dialog
        ref={authDialogRef}
        className="reader-provider-dialog topic-search-auth-dialog"
        aria-labelledby="topic-search-auth-title"
        onCancel={(event) => { event.preventDefault(); closeAuthDialog() }}
        onClick={(event) => { if (event.target === event.currentTarget) closeAuthDialog() }}
      >
        <div className="reader-provider-dialog-panel">
          <header className="reader-provider-dialog-header">
            <div>
              <h2 id="topic-search-auth-title">平台账号授权</h2>
            </div>
            <button className="reader-icon-button" type="button" aria-label="关闭弹窗" onClick={closeAuthDialog}>
              <X aria-hidden="true" />
            </button>
          </header>
          <div className="topic-search-auth-dialog-body">
          <p className="topic-search-auth-help">贴吧和微博支持扫码。其他平台请在浏览器中登录。</p>
            {activeLoginProvider ? (
              <div className="topic-search-login-view">
                <div className="topic-search-login-heading">
                  <button type="button" className="reader-link-button" disabled={authBusy === activeLoginProvider} onClick={() => void leaveLogin(activeLoginProvider)}>
                    <ArrowLeft aria-hidden="true" />返回平台列表
                  </button>
                  <strong>{authProviderTitle(activeLoginProvider)}{MANUAL_BROWSER_PROVIDERS.has(activeLoginProvider) ? "登录" : "扫码登录"}</strong>
                </div>
                {accounts[activeLoginProvider]?.loginImage ? (
                  <img className="topic-search-login-image" src={accounts[activeLoginProvider].loginImage!} alt={`${authProviderTitle(activeLoginProvider)}登录二维码`} />
                ) : (
                  <div className="topic-search-login-image-empty" role="status">
                    <LoaderCircle aria-hidden="true" className="reader-spin" />
                    <span>
                      {MANUAL_BROWSER_PROVIDERS.has(activeLoginProvider)
                        ? `正在等待${authProviderTitle(activeLoginProvider)}登录确认…`
                        : "正在生成登录二维码…"}
                    </span>
                  </div>
                )}
                <p className="topic-search-login-status" role="status">
                  {authBusy === activeLoginProvider
                    ? MANUAL_BROWSER_PROVIDERS.has(activeLoginProvider) ? "正在检查登录状态…" : "正在生成登录二维码…"
                    : accounts[activeLoginProvider]?.message ?? "请使用平台 App 扫码登录。"}
                </p>
                {!accounts[activeLoginProvider]?.loginImage && !authBusy && (
                  <p className="topic-search-login-hint">
                    {MANUAL_BROWSER_PROVIDERS.has(activeLoginProvider)
                      ? "断开连接不会退出浏览器中的账号。"
                      : "二维码暂不可用。可重新生成，或稍后再试；TabKeep 不会打开外部浏览器，也不会绕过平台验证。"}
                  </p>
                )}
                <div className="topic-search-login-actions">
                  {activeLoginProvider === "douyin" && (
                    <button type="button" className="reader-button reader-button-primary" disabled={authBusy !== null}
                      onClick={() => void handleAuthAction("douyin", "confirm")}>我已登录，立即检测</button>
                  )}
                  <button type="button" className="reader-button reader-button-secondary" disabled={authBusy === activeLoginProvider} onClick={() => void handleAuthAction(activeLoginProvider, "start")}>
                    {authBusy === activeLoginProvider ? <LoaderCircle aria-hidden="true" className="reader-spin" /> : <Search aria-hidden="true" />}
                    <span>{MANUAL_BROWSER_PROVIDERS.has(activeLoginProvider) ? "重新打开登录页" : "重新生成二维码"}</span>
                  </button>
                  <button type="button" className="reader-button reader-button-secondary" disabled={authBusy === activeLoginProvider} onClick={() => void leaveLogin(activeLoginProvider)}>
                    <X aria-hidden="true" /><span>取消登录</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="topic-search-auth-list">
              {AUTH_PROVIDERS.map((provider) => {
                const account = accounts[provider]
                const connected = account?.connected ?? false
                const busy = authBusy !== null || checkingAccounts || cancelling.includes(provider)
                const saved = connected || account?.state === "unverified" || account?.state === "unavailable"
                return (
                  <article className="topic-search-auth-card" key={provider}>
                    <div className="topic-search-auth-title">
                      <span className={`reader-account-dot ${connected ? "is-connected" : ""}`} />
                      <strong>{authProviderTitle(provider)}</strong>
                      <small>{cancelling.includes(provider) ? "正在取消…" : authBusy === provider ? "处理中…" : checkingAccounts ? "正在检查…" : account ? ACCOUNT_STATUS[account.state] : "状态读取失败"}</small>
                    </div>
                    <div className="topic-search-auth-controls">
                      {(!account || saved) && !(provider === "douyin" && !connected) && (
                        <button type="button" className="reader-link-button" disabled={busy} onClick={() => void handleAuthAction(provider, "check")}>
                          重新检测
                        </button>
                      )}
                      {(account || provider === "douyin") && !connected && (
                        <button type="button" className="reader-button reader-button-secondary" disabled={busy} onClick={() => void handleAuthAction(provider, "start")}>
                          <LockKeyhole aria-hidden="true" />
                          <span>{provider === "douyin" ? "打开抖音登录" : account?.state === "disconnected" ? "连接账号" : account?.state === "login_required" ? "重新登录" : "重新连接"}</span>
                        </button>
                      )}
                      {account && (saved || account.useAuthenticated) && (
                        <label className="topic-search-auth-toggle">
                          <input
                            type="checkbox"
                            checked={account.useAuthenticated}
                            disabled={busy}
                            onChange={(event) => void handlePreferenceChange(provider, event.target.checked)}
                          />
                          <span>使用账号搜索</span>
                        </label>
                      )}
                      {(saved || account?.state === "login_required") && (
                        <button type="button" className="reader-link-button" disabled={busy} onClick={() => void handleAuthAction(provider, "disconnect")}>
                          <Unplug aria-hidden="true" />断开
                        </button>
                      )}
                    </div>
                  </article>
                )
              })}
              </div>
            )}
            {!activeLoginProvider && authMessage && <p className="topic-search-auth-message" role="status">{authMessage}</p>}
            {authError && <p className="topic-search-auth-error" role="alert">{authError}</p>}
          </div>
        </div>
      </dialog>

      {!searchResult && !error && !videoPage.message && !videoPage.reading && <div className="topic-intro" role="status">
        {loading ? <LoaderCircle className="reader-spin" /> : <Search />}
        <strong>{loading ? "正在搜索已选平台…" : "搜索话题，查看各平台的讨论"}</strong>
        {!loading && <span>搜索后可展开舆情分析，对比观点和争议。</span>}
      </div>}
      {searchResult && (
        <div className="topic-search-results" aria-live="polite">
          {!!activeSearch?.providers.length && <div className="topic-search-results-summary">
            <h3>“{searchResult.query}”的搜索结果</h3>
            <div className="topic-search-result-meta">
              <span>{activeSearch?.timeRange === "24h" ? "最近 24 小时" : activeSearch?.timeRange === "all" ? "不限时间" : "最近 7 天"} · 已加载 {searchResult.items.length} 条</span>
            </div>
            {groups.length > 1 && (
              <div className="topic-search-group-actions">
                <button type="button" className="reader-link-button" disabled={allOpen}
                  onClick={() => setOpenGroups(groups.map(({ id }) => id))}>全部展开</button>
                <button type="button" className="reader-link-button" disabled={!openGroups.length}
                  onClick={() => setOpenGroups([])}>全部收起</button>
              </div>
            )}
          </div>}
          <div className="topic-progress-list">
            {PROVIDERS.filter(p => activeSearch?.providers.includes(p.id)).map(({ id, title }) =>
              <TopicSearchProgress key={id} id={id} title={title} posts={resultGroups.get(id) ?? []}
                merged={merged.get(id)}
                state={searchResult.states.find(state => state.provider === id)}
                comments={{ ...comments, commentResultsByKey }} pageKeys={videoPage.matched} searching={searching.includes(id)}
                onRetry={() => void runSearch(undefined, false, id)}
                onLogin={isAuthProvider(id) ? () => setAuthDialogOpen(true) : undefined} />)}
          </div>
          {douyinState && (showPageRetry || douyinPageRead || pageItems.length > 0) && (
            <div className="topic-page-read" role="status">
              <div>
                {douyinPageRead && !searching.includes("douyin") && <strong>{douyinState.message}</strong>}
                {showPageRetry && !pageItems.length && <span>请在已连接的浏览器中打开抖音，搜索「{searchResult.query}」并保留搜索页。仅读取页面可见结果，不自动采集评论。</span>}
                {pageItems.length > 0 && <span>
                  已读抖音页面结果 {pageItems.length} 条，其中 {videos.length} 条有视频链接。
                  {videos.length < pageItems.length && "图文和缺少视频链接的内容无法采集评论。"}
                  {unavailable && "部分视频暂时无法采集评论，请检查抖音账号连接后再次读取。"}
                  {!!batch && `本次可采集 ${batchKeys.length} 个视频的评论，每个最多 10 条。`}
                </span>}
              </div>
              {showPageRetry && <button type="button" className="reader-button reader-button-secondary"
                disabled={searching.includes("douyin")} onClick={() => void runSearch(undefined, false, "douyinExistingPage")}>
                {douyinPageRead && searching.includes("douyin") ? "正在读取…" : pageItems.length ? "再次读取搜索页" : "读取已打开的搜索页"}
              </button>}
              {batch && <button type="button" className="reader-button reader-button-primary"
                disabled={collecting || videoPage.reading || searching.includes("douyin")}
                onClick={() => comments.startPageComments(batch, batchKeys)}>采集评论</button>}
            </div>
          )}
          {videoPage.standalone.length > 0 && <section className="topic-video-samples" aria-label="手动读取的抖音视频">
            <h3>手动读取的抖音视频</h3>
            <p>这些视频不受搜索时间筛选。仅勾选的视频和评论会参与「{searchResult.query}」的舆情分析。</p>
            {videoPage.standalone.map(({ item, source, included }) => <div key={item.key}>
              <label><input type="checkbox" checked={included} onChange={e => videoPage.include(item.key, e.target.checked)} />
                {source === "search" ? "搜索页视频" : "独立视频页"} · 纳入本话题分析
              </label>
              <TopicResultCard item={item} commentResult={commentResultsByKey.get(item.key)}
                waitingForComments={false} pageComments />
            </div>)}
          </section>}
          {(searchResult.items.length > 0 || extraSamples.length > 0) && <details key={searchNumber} className="topic-analysis"
            open={analysisOpen} onToggle={event => setAnalysisOpen(event.currentTarget.open)}>
            <summary><ChartColumn size={18} aria-hidden/>舆情分析<ChevronDown size={16} aria-hidden/></summary>
            <TopicInsights result={extraSamples.length ? { ...searchResult, items: [...searchResult.items, ...extraSamples] } : searchResult} comments={commentResultsByKey}
              providers={PROVIDERS.filter(p => activeSearch?.providers.includes(p.id) || (p.id === "douyin" && extraSamples.length > 0))
                .map(p => ({ ...p, merged: merged.get(p.id) }))}
              taskStatus={key => {
                if (videoPage.matched.has(key)) return
                const id = commentItemTaskIds[key]
                return commentTaskMessages[id]?.state ??
                  (commentTaskIds.includes(id) && !commentResultsByKey.has(key) ? "queued" : undefined)
              }}
              searching={loading} pending={commentTaskIds.length > 0} onUnauthorized={onUnauthorized}/>
          </details>}
          {searchResult.items.length === 0 ? loading || videoPage.standalone.length > 0 ? null : (
            <div className="reader-empty topic-search-empty">
              <span><Search aria-hidden="true" /></span>
              <h3>{failures.length ? "搜索未完成" : "没有可显示的结果"}</h3>
              <p>{failures.length ? "请查看上方的平台提示后重试，或选择其他平台。" : "试试其他关键词，或扩大时间范围。"}</p>
            </div>
          ) : (
            <div className="topic-search-result-groups">
              {groups.map(({ id, title }) => {
                const expanded = openGroups.includes(id)
                const Chevron = expanded ? ChevronDown : ChevronRight
                return (
                  <section className="topic-search-result-group" key={id} aria-label={`${title}搜索结果`}>
                    <h3>
                      <button type="button" id={`topic-toggle-${id}`} className="topic-search-toggle"
                        aria-expanded={expanded} aria-controls={`topic-list-${id}`}
                        onClick={event => {
                          const section = event.currentTarget.closest("section")
                          if (expanded && section && section.getBoundingClientRect().top < 0) {
                            section.scrollIntoView({ block: "start" })
                          }
                          setOpenGroups(expanded ? openGroups.filter(key => key !== id) : [...openGroups, id])
                        }}>
                        <Chevron size={16} aria-hidden="true" />
                        {title}<span>{resultGroups.get(id)?.length} 条</span>
                        {id === "local" && searchResult.localTotal != null && <em>本地匹配 {searchResult.localTotal} 条</em>}
                        <small>{expanded ? "收起" : "展开"}</small>
                      </button>
                    </h3>
                    <div id={`topic-list-${id}`} hidden={!expanded}>
                      {expanded && resultGroups.get(id)?.some(item => commentResultsByKey.get(item.key)?.state === "limited") && (
                        <p className="topic-comment-notice" role="status">{id === "bilibili" ? "B 站暂时限制了评论读取，可在视频页查看评论。" : id === "xiaoheihe" ? "小黑盒要求验证或限制了访问，已暂停读取评论。可打开原帖查看。" : "部分评论暂时无法加载，可打开原文查看。"}</p>
                      )}
                      {expanded && resultGroups.get(id)?.map((item) => {
                        const fromPage = videoPage.matched.has(item.key)
                        const taskId = fromPage ? undefined : commentItemTaskIds[item.key]
                        const taskMessage = taskId ? commentTaskMessages[taskId] : undefined
                        const task = taskId ? commentTasks[taskId] : undefined
                        const tracked = !task || task.items.some(entry => entry.key === item.key)
                        return (
                          <TopicResultCard
                            item={item}
                            key={item.key}
                            pageComments={fromPage}
                            commentResult={commentResultsByKey.get(item.key)}
                            commentState={taskMessage ? taskMessage.state === "expired" ? "expired" : "failed" : undefined}
                            commentMessage={taskMessage?.message}
                            waitingForComments={Boolean(tracked && taskId && commentTaskIds.includes(taskId))}
                            taskState={tracked ? task?.state : undefined}
                          />
                        )
                      })}
                    </div>
                  </section>
                )
              })}
            </div>
          )}
          {!loading && Object.keys(cursors).length > 0 && (
            <div className="reader-load-more">
              <button className="reader-button reader-button-secondary" type="button" onClick={() => void runSearch(undefined, true)}>
                <Search aria-hidden="true" />
                <span>加载更多结果</span>
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  )
}

function TopicResultCard({
  item,
  pageComments,
  commentResult,
  commentState,
  commentMessage,
  waitingForComments,
  taskState,
}: {
  item: TopicSearchItem
  pageComments?: boolean
  commentResult?: TopicSearchCommentTaskResponse["items"][number]
  commentState?: TopicSearchCommentTaskState
  commentMessage?: string
  waitingForComments: boolean
  taskState?: TopicSearchCommentTaskState
}) {
  const summary = item.provider === "bilibili" && /^平台将做相应处理[。！]?$/.test(item.content?.trim() ?? "") ? "" : item.content
  const comments = commentResult?.comments ?? []
  const resolvedState = commentState ?? commentResult?.state ?? taskState ?? (waitingForComments ? "queued" : undefined)
  return (
    <article className="topic-search-result">
      <div className="topic-search-result-copy">
        <div className="reader-item-meta">
          {item.author && <span>{item.author}</span>}
          {item.topicName && <span>{item.topicName}</span>}
          {item.likeLabel && <span>{item.likeLabel} 赞</span>}
          {(item.commentCount ?? item.commentLabel) != null && <span>{item.commentCount ?? item.commentLabel} 条评论</span>}
          <time dateTime={item.publishedAt ?? undefined}>{formatTime(item.publishedAt)}</time>
        </div>
        <h4>{item.title}</h4>
        {summary && <p>{summary}</p>}
        {hasComments(item.provider) && resolvedState && (comments.length > 0 || !["limited", "completed"].includes(resolvedState)) && (
          <div className="topic-search-comments">
            {!comments.length && (
              <p className="topic-search-comments-status" role="status">
                {commentMessage || commentResult?.message || `评论：${commentStateLabel(resolvedState)}`}
              </p>
            )}
            {comments.length > 0 && (
              <details className="topic-search-comments-details" open={pageComments || undefined}>
                <summary>
                  {pageComments ? `共 ${comments.length} 条评论，含手动读取的页面评论` : `查看 ${comments.length} 条评论`}
                </summary>
                <ul>
                  {comments.map((comment) => (
                    <li key={comment.key}>
                      <div className="topic-search-comment-meta">
                        {comment.author && <strong>{comment.author}</strong>}
                        {comment.publishedAt && <time>{formatTime(comment.publishedAt)}</time>}
                        {typeof comment.likeCount === "number" && (
                          <span>{comment.likeCount.toLocaleString("zh-CN")} 赞</span>
                        )}
                      </div>
                      <p>{comment.content}</p>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        )}
        {isSafeWebUrl(item.url) && (
          <a className="reader-item-link" href={item.url} target="_blank" rel="noopener noreferrer">
            {item.provider === "bilibili" && resolvedState === "limited" ? "在 B 站查看评论" : "打开原文"} <ArrowUpRight aria-hidden="true" />
          </a>
        )}
      </div>
      {isSafeWebUrl(item.imageUrl) && (
        <a className="topic-search-result-image" href={isSafeWebUrl(item.url) ? item.url : item.imageUrl} target="_blank" rel="noopener noreferrer" tabIndex={-1} aria-hidden="true">
          <img src={item.imageUrl} alt="" loading="lazy" referrerPolicy="no-referrer" />
        </a>
      )}
    </article>
  )
}
