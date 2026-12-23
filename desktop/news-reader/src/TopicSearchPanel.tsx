/// <reference types="vite/client" />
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
  getTopicSearchComments,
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
const AUTH_PROVIDERS = (["tieba", "zhihu", "weibo", "douyin", "bilibili"] as const satisfies readonly TopicSearchAuthProvider[]).filter(showTopicProvider)
type AuthProvider = typeof AUTH_PROVIDERS[number]
const MANUAL_BROWSER_PROVIDERS = new Set<AuthProvider>(["zhihu", "douyin", "bilibili"])
type TopicSearchOptions = {
  query: string
  providers: TopicSearchProviderId[]
  timeRange: "24h" | "7d"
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

function providerStateLabel(state: TopicSearchProviderState["state"]): string {
  switch (state) {
    case "success": return "已返回结果"
    case "empty": return "没有匹配结果"
    case "unsupported": return "暂不支持"
    case "login_required": return "需要登录"
    case "auth_expired_fallback": return "登录已过期，已改用匿名搜索"
    case "timeout": return "请求超时"
    case "not_selected": return "未选择"
    case "error": return "暂时不可用"
  }
}

function hasComments(provider: TopicSearchProviderId) {
  return provider !== "local"
}

function groupItems(items: TopicSearchItem[]): Map<TopicSearchProviderId, TopicSearchItem[]> {
  const groups = new Map<TopicSearchProviderId, TopicSearchItem[]>()
  for (const item of items) {
    const group = groups.get(item.provider) ?? []
    group.push(item)
    groups.set(item.provider, group)
  }
  return groups
}

export function TopicSearchPanel({ onUnauthorized }: { onUnauthorized: (message: string) => void }) {
  const [query, setQuery] = useState("")
  const [providers, setProviders] = useState<TopicSearchProviderId[]>(PROVIDERS.map(({ id }) => id))
  const [timeRange, setTimeRange] = useState<"24h" | "7d">("7d")
  const [activeSearch, setActiveSearch] = useState<TopicSearchOptions | null>(null)
  const [openGroups, setOpenGroups] = useState<TopicSearchProviderId[]>([])
  const [searchResult, setSearchResult] = useState<TopicSearchResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState("")
  const [checkingAccounts, setCheckingAccounts] = useState(false)
  const [accounts, setAccounts] = useState<Partial<Record<AuthProvider, TopicSearchAuth>>>({})
  const [commentTaskIds, setCommentTaskIds] = useState<string[]>([])
  const [commentTasks, setCommentTasks] = useState<Record<string, TopicSearchCommentTaskResponse>>({})
  const [commentTaskMessages, setCommentTaskMessages] = useState<Record<string, { state: "expired" | "error"; message: string }>>({})
  const [commentItemTaskIds, setCommentItemTaskIds] = useState<Record<string, string>>({})
  const [authBusy, setAuthBusy] = useState<AuthProvider | null>(null)
  const [cancelling, setCancelling] = useState<AuthProvider[]>([])
  const [authMessage, setAuthMessage] = useState("")
  const [authError, setAuthError] = useState("")
  const [authDialogOpen, setAuthDialogOpen] = useState(false)
  const [activeLoginProvider, setActiveLoginProvider] = useState<AuthProvider | null>(null)
  const authDialogRef = useRef<HTMLDialogElement>(null)
  const authGenerationRef = useRef(0)
  const commentPollInFlightRef = useRef(false)
  const pendingSearch = useRef<AbortController | null>(null)
  const [cursors, setCursors] = useState<Partial<Record<TopicSearchProviderId, string>>>({})
  useEffect(() => () => pendingSearch.current?.abort(), [])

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

  useEffect(() => {
    if (commentTaskIds.length === 0) return
    let cancelled = false
    let timer = 0
    const poll = async () => {
      if (cancelled) return
      if (commentPollInFlightRef.current) {
        timer = window.setTimeout(() => void poll(), 350)
        return
      }
      commentPollInFlightRef.current = true
      let shouldContinue = false
      try {
        for (const taskId of commentTaskIds) {
          if (cancelled) break
          try {
            const task = await getTopicSearchComments(taskId)
            if (cancelled) break
            setCommentTasks((current) => ({ ...current, [taskId]: task }))
            setCommentTaskMessages((current) => {
              if (!(taskId in current)) return current
              const next = { ...current }
              delete next[taskId]
              return next
            })
            if (task.state === "queued" || task.state === "running") shouldContinue = true
            else setCommentTaskIds((current) => current.filter((id) => id !== taskId))
          } catch (reason) {
            if (cancelled) break
            if (reason instanceof NewsApiError && reason.status === 401) {
              onUnauthorized(reason.message)
              setCommentTaskMessages((current) => ({
                ...current,
                [taskId]: { state: "error", message: reason.message },
              }))
              setCommentTaskIds((current) => current.filter((id) => id !== taskId))
            } else if (reason instanceof NewsApiError && (reason.status === 404 || reason.status === 410)) {
              setCommentTaskMessages((current) => ({
                ...current,
                [taskId]: {
                  state: reason.status === 410 ? "expired" : "error",
                  message: reason.message,
                },
              }))
              setCommentTaskIds((current) => current.filter((id) => id !== taskId))
            } else {
              setCommentTaskMessages((current) => ({
                ...current,
                [taskId]: {
                  state: "error",
                  message: reason instanceof Error ? reason.message : "评论加载失败。",
                },
              }))
              shouldContinue = true
            }
          }
        }
      } finally {
        commentPollInFlightRef.current = false
      }
      if (!cancelled && shouldContinue) timer = window.setTimeout(() => void poll(), 1200)
    }
    void poll()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [commentTaskIds, onUnauthorized])

  const resultGroups = useMemo(() => groupItems(searchResult?.items ?? []), [searchResult?.items])
  const groups = PROVIDERS.filter(({ id }) => resultGroups.has(id))
  const failures = searchResult?.states.filter(({ state }) => !["success", "empty", "not_selected"].includes(state)) ?? []
  const allOpen = groups.every(({ id }) => openGroups.includes(id))

  const commentResultsByKey = useMemo(() => {
    const results = new Map<string, TopicSearchCommentTaskResponse["items"][number]>()
    for (const task of Object.values(commentTasks)) {
      for (const item of task.items) results.set(item.key, item)
    }
    return results
  }, [commentTasks])
  function reportError(reason: unknown): void {
    if (reason instanceof NewsApiError && reason.status === 401) {
      onUnauthorized(reason.message)
      return
    }
    setError(reason instanceof Error ? reason.message : String(reason))
  }

  async function runSearch(event?: FormEvent<HTMLFormElement>, append = false): Promise<void> {
    event?.preventDefault()
    if (pendingSearch.current) {
      pendingSearch.current.abort()
      return
    }
    const options: TopicSearchOptions = append && activeSearch
      ? activeSearch
      : { query: query.trim(), providers, timeRange }
    if (!append && !options.query) {
      setError("请输入要搜索的话题关键词。")
      return
    }
    if (!append && options.providers.length === 0) {
      setError("至少选择一个搜索范围。")
      return
    }
    const controller = new AbortController()
    pendingSearch.current = controller
    let timedOut = false
    let opened = append
    const timer = window.setTimeout(() => {
      timedOut = true
      controller.abort()
    }, 20000)
    setError("")
    if (append) setLoadingMore(true)
    else {
      setLoading(true)
      setCursors({})
      setOpenGroups([])
      setSearchResult(null)
      setActiveSearch(options)
      setCommentTaskIds([])
      setCommentTasks({})
      setCommentTaskMessages({})
      setCommentItemTaskIds({})
    }
    async function loadProvider(provider: TopicSearchProviderId) {
      const cursor = append ? cursors[provider] : undefined
      if (append && !cursor) return
      const result = await searchNewsTopics({ ...options, providers: [provider], cursor }, controller.signal)
      if (controller.signal.aborted) return
      setCursors(current => {
        const next = {...current}
        if (result.nextCursor) next[provider] = result.nextCursor
        else delete next[provider]
        return next
      })
      const expiredProviders = result.states.filter(
        (state): state is TopicSearchProviderState & { provider: AuthProvider } =>
          isAuthProvider(state.provider) && state.state === "auth_expired_fallback",
      )
      if (expiredProviders.length > 0) {
        setAccounts((current) => {
          const next = { ...current }
          for (const state of expiredProviders) {
            const account = next[state.provider]
            if (account) {
              next[state.provider] = {
                ...account,
                connected: false,
                state: "login_required",
                message: state.message,
              }
            }
          }
          return next
        })
      }
      if (!opened && result.items.length) {
        opened = true
        setOpenGroups([provider])
      }
      setSearchResult(current => ({
        ...result,
        localTotal: result.localTotal ?? current?.localTotal,
        states: [...(current?.states ?? []).filter(s => s.provider !== provider),
          ...result.states.filter(s => s.provider === provider)],
        items: Array.from(new Map([...(current?.items ?? []), ...result.items]
          .map(item => [item.key, item])).values()),
      }))
      if (result.commentTaskId) {
        setCommentTaskIds((current) => current.includes(result.commentTaskId!) ? current : [...current, result.commentTaskId!])
        setCommentItemTaskIds((current) => {
          const next = { ...current }
          for (const item of result.items) {
            if (hasComments(item.provider)) {
              next[item.key] = result.commentTaskId!
            }
          }
          return next
        })
      }
    }
    try {
      await Promise.all(options.providers.map(provider => loadProvider(provider).catch(reason => {
        if (!controller.signal.aborted) reportError(reason)
      })))
      if (timedOut) setError("搜索超时，请稍后重试。")
    } finally {
      window.clearTimeout(timer)
      pendingSearch.current = null
      setLoading(false)
      setLoadingMore(false)
    }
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
          </select>
          <button className="reader-button reader-button-primary" type="submit" disabled={!loading && !loadingMore && providers.length === 0}>
            {loading || loadingMore ? <X aria-hidden="true" /> : <Search aria-hidden="true" />}
            <span>{loading || loadingMore ? "停止搜索" : "搜索话题"}</span>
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
        </fieldset>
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

      {!searchResult && !error && <div className="topic-intro" role="status">
        {loading ? <LoaderCircle className="reader-spin" /> : <Search />}
        <strong>{loading ? "正在搜索已选平台…" : "搜索话题，查看各平台的讨论"}</strong>
        {!loading && <span>搜索后可展开舆情分析，对比观点和争议。</span>}
      </div>}
      {searchResult && (
        <div className="topic-search-results" aria-live="polite">
          <div className="topic-search-results-summary">
            <h3>“{searchResult.query}”的搜索结果</h3>
            <div className="topic-search-result-meta">
              <span>{activeSearch?.timeRange === "24h" ? "最近 24 小时" : "最近 7 天"} · 已加载 {searchResult.items.length} 条</span>
            </div>
            {groups.length > 1 && (
              <div className="topic-search-group-actions">
                <button type="button" className="reader-link-button" disabled={allOpen}
                  onClick={() => setOpenGroups(groups.map(({ id }) => id))}>全部展开</button>
                <button type="button" className="reader-link-button" disabled={!openGroups.length}
                  onClick={() => setOpenGroups([])}>全部收起</button>
              </div>
            )}
          </div>
          <div className="topic-search-issues">
            {failures.map(state => (
              <span key={state.provider} title={state.message}>{state.title} {state.message || providerStateLabel(state.state)}
              </span>
            ))}
          </div>
          {searchResult.items.length > 0 && <details className="topic-analysis">
            <summary><ChartColumn size={18} aria-hidden/>舆情分析<ChevronDown size={16} aria-hidden/></summary>
            <TopicInsights result={searchResult} comments={commentResultsByKey}
              searching={loading || loadingMore} pending={commentTaskIds.length > 0} onUnauthorized={onUnauthorized}/>
          </details>}
          {searchResult.items.length === 0 ? loading ? null : (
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
                          setOpenGroups(current => current.includes(id) ? current.filter(key => key !== id) : [...current, id])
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
                        const taskId = commentItemTaskIds[item.key]
                        const taskMessage = taskId ? commentTaskMessages[taskId] : undefined
                        const task = taskId ? commentTasks[taskId] : undefined
                        const tracked = !task || task.items.some(entry => entry.key === item.key)
                        return (
                          <TopicResultCard
                            item={item}
                            key={item.key}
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
              <button className="reader-button reader-button-secondary" type="button" disabled={loadingMore} onClick={() => void runSearch(undefined, true)}>
                {loadingMore ? <LoaderCircle aria-hidden="true" className="reader-spin" /> : <Search aria-hidden="true" />}
                <span>{loadingMore ? "正在加载" : "加载更多结果"}</span>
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
  commentResult,
  commentState,
  commentMessage,
  waitingForComments,
  taskState,
}: {
  item: TopicSearchItem
  commentResult?: TopicSearchCommentTaskResponse["items"][number]
  commentState?: TopicSearchCommentTaskState
  commentMessage?: string
  waitingForComments: boolean
  taskState?: TopicSearchCommentTaskState
}) {
  const summary = item.provider === "bilibili" && /^平台将做相应处理[。！]?$/.test(item.content?.trim() ?? "") ? "" : item.content
  const comments = commentResult?.comments.slice(0, 10) ?? []
  const resolvedState = commentResult?.state ?? commentState ?? taskState ?? (waitingForComments ? "queued" : undefined)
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
              <details className="topic-search-comments-details">
                <summary>
                  查看 {comments.length} 条评论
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
