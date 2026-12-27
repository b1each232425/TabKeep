import { trackedTypes } from "./tracking"
import type {
  NewsItem,
  NewsItemListResponse,
  NewsReadingHistoryResponse,
  NewsRefreshAllResponse,
  NewsSourceListResponse,
  NewsSourceMutationResponse,
  NewsSourceDeleteResponse,
  NewsSource,
  GitHubActivityEventListResponse,
} from "../../src/types"

export class NewsApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = "NewsApiError"
  }
}

type ReaderSession = { expire: (error: NewsApiError) => void; reads: AbortController }
let readerSession: ReaderSession | undefined

// 每个阅读器窗口独立处理本机会话，旧页面迟到的错误不能影响新页面。
export function watchReaderSession(expire: ReaderSession["expire"]) {
  const session = { expire, reads: new AbortController() }
  readerSession = session
  return () => {
    session.reads.abort()
    if (readerSession === session) readerSession = undefined
  }
}

export interface XiaoheiheLogin {
  loginId: string
  state: "waiting_scan" | "scanned_waiting_confirmation" | "success" | "expired" | "failed" | "cancelled"
  message: string
  expiresAt: string
  qrImage?: string | null
  uid?: string | null
  nickname?: string | null
}

export interface XiaoheiheAccount {
  connected: boolean
  uid?: string | null
  nickname?: string | null
  loggedInAt?: string | null
}

export interface XiaoheiheTopic {
  id: string
  name: string
  group: string
  subscribed: boolean
}

export interface XiaoheiheSubscribeResult {
  sources: NewsSource[]
  newItems: number
}

export interface GitHubStarredRepository {
  fullName: string
  description: string | null
  url: string
  isPrivate: boolean
  isArchived: boolean
  isSubscribed: boolean
}

export interface GitHubStarImportResult {
  viewerLogin: string
  items: GitHubStarredRepository[]
  truncated: boolean
  credentialSaved: boolean
}

export interface GitHubCredentialStatus {
  saved: boolean
}

export interface GitHubCredentialDeleteResult {
  deleted: boolean
}

export interface GitHubStarSubscribeResult {
  syncPending?: boolean
  sources: NewsSource[]
  newItems: number
  historicalItems: number
  alreadySubscribed: number
  failedSources: number
}

export interface CivitaiFavoriteModel {
  id: number
  name: string
  type: string
  creator: string | null
  description: string | null
  url: string
  previewImage: string | null
  latestVersionId: number | null
  latestPublishedAt: string | null
  isAvailable: boolean
  isSubscribed: boolean
}

export interface CivitaiFavoriteImportResult {
  username: string
  items: CivitaiFavoriteModel[]
  truncated: boolean
  credentialSaved: boolean
}

export interface CivitaiCredentialStatus {
  saved: boolean
}

export interface CivitaiCredentialDeleteResult {
  deleted: boolean
}

export interface CivitaiFavoriteSubscribeResult {
  sources: NewsSource[]
  newItems: number
  historicalItems: number
  alreadySubscribed: number
}

export interface InterestEventsResponse {
  accepted: number
}

export type VideoTopicSearchProviderId = "douyin" | "bilibili" | "kuaishou"
export type TopicSearchProviderId = "local" | "tieba" | "xiaoheihe" | "zhihu" | "weibo" | VideoTopicSearchProviderId
export type TopicSearchProviderState = {
  provider: TopicSearchProviderId
  canReadExistingPage?: boolean
  title: string
  state: "success" | "empty" | "unsupported" | "login_required" | "auth_expired_fallback" | "limited" | "timeout" | "error" | "not_selected"
  message: string
  connected: boolean
  useAuthenticated: boolean
}
export type TopicSearchItem = {
  topicName?: string | null
  commentCount?: number | null
  commentLabel?: string | null
  likeLabel?: string | null
  key: string
  provider: TopicSearchProviderId
  providerTitle: string
  title: string
  author: string | null
  publishedAt: string | null
  content: string
  imageUrl: string | null
  url: string | null
}
export type TopicSearchResponse = {
  localTotal?: number | null
  requestId?: string
  query: string
  items: TopicSearchItem[]
  states: TopicSearchProviderState[]
  nextCursor: string | null
  commentTaskId: string | null
  douyinPageCommentTaskId?: string | null
}
export type TopicSearchCommentState = "queued" | "running" | "completed" | "partial" | "failed" | "login_required" | "limited"
export type TopicSearchCommentTaskState = "queued" | "running" | "completed" | "partial" | "failed" | "expired"
export type TopicSearchComment = {
  key: string
  author: string | null
  content: string
  publishedAt: string | null
  likeCount?: number | null
  url: string | null
}
export type DouyinPageComments = {
  item: TopicSearchItem | null
  source: "video" | "search" | null
  comments: TopicSearchComment[]
  state: "success" | "empty" | "limited" | "login_required" | "error"
  message: string
}
export type TopicSearchVideoComments = {
  key: string
  provider: Exclude<TopicSearchProviderId, "local">
  providerTitle: string
  title: string
  url: string | null
  state: TopicSearchCommentState
  message: string
  comments: TopicSearchComment[]
}
export type TopicSearchCommentProviderState = {
  provider: Exclude<TopicSearchProviderId, "local">
  title: string
  state: TopicSearchCommentState
  message: string
  videoCount: number
  completedVideoCount: number
  commentCount: number
}
export type TopicSearchCommentTaskResponse = {
  taskId: string
  state: TopicSearchCommentTaskState
  createdAt: string
  expiresAt: string
  providers: TopicSearchCommentProviderState[]
  items: TopicSearchVideoComments[]
}
export type TopicSearchAuthProvider = "tieba" | "zhihu" | "weibo" | VideoTopicSearchProviderId
export type TopicSearchAuth = {
  provider: TopicSearchAuthProvider
  connected: boolean
  state: "disconnected" | "connecting" | "connected" | "login_required" | "unverified" | "unavailable"
  useAuthenticated: boolean
  loginImage: string | null
  message: string
}
export type TopicSearchPreferences = {
  tieba: boolean
  zhihu: boolean
  weibo: boolean
  douyin: boolean
  bilibili: boolean
  kuaishou: boolean
}

export async function request<T>(
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
  options: { keepalive?: boolean; signal?: AbortSignal } = {},
): Promise<T> {
  const session = readerSession
  session?.reads.signal.throwIfAborted()
  // 失效时中断未完成的查询；保留独立的取消信号和用户已经发出的写操作。
  const signal = options.signal ?? (method === "GET" ? session?.reads.signal : undefined)
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    keepalive: options.keepalive,
    signal,
  })
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  signal?.throwIfAborted()
  if (!response.ok) {
    const detail =
      payload && typeof payload === "object" && "detail" in payload && typeof payload.detail === "string"
        ? payload.detail
        : `请求失败（HTTP ${response.status}）`
    const error = new NewsApiError(detail, response.status)
    if (response.status === 401 && response.headers.get("X-TabKeep-News-Session") === "expired"
        && session && session === readerSession && !session.reads.signal.aborted) {
      session.reads.abort(error)
      session.expire(error)
    }
    throw error
  }
  return payload as T
}

export function exchangeNewsWebSession(ticket: string, signal: AbortSignal): Promise<{ ok: boolean }> {
  return request("POST", "/news/browser-session/exchange", { ticket }, { signal })
}

export function listNewsSources(): Promise<NewsSourceListResponse> {
  return request("GET", "/news/sources")
}

export function addNewsSource(
  url: string,
  xiaoheiheSection: "news" | "discount" = "news",
  xiaoheihePlatform: "pc" | "switch" | "psn" | "xbox" = "pc",
): Promise<NewsSourceMutationResponse> {
  return request("POST", "/news/sources", { url, xiaoheiheSection, xiaoheihePlatform })
}

export function importGitHubStarList(token?: string): Promise<GitHubStarImportResult> {
  return request("POST", "/news/github/star-list", { token })
}

export function getGitHubCredentialStatus(): Promise<GitHubCredentialStatus> {
  return request("GET", "/news/github/credentials")
}

export function deleteGitHubCredential(): Promise<GitHubCredentialDeleteResult> {
  return request("DELETE", "/news/github/credentials")
}

export function subscribeGitHubRepositories(repositories: string[]): Promise<GitHubStarSubscribeResult> {
  return request("POST", "/news/github/star-list/subscribe?background=true", { repositories })
}

export function listGitHubActivityEvents(
  sourceId: string,
  day?: string | null,
  options: { limit?: number; offset?: number } = {},
): Promise<GitHubActivityEventListResponse> {
  const params = new URLSearchParams({
    limit: String(options.limit ?? 100),
    offset: String(options.offset ?? 0),
  })
  const path = day
    ? `/news/github/activity/${encodeURIComponent(sourceId)}/${encodeURIComponent(day)}`
    : `/news/github/activity/${encodeURIComponent(sourceId)}`
  return request("GET", `${path}?${params.toString()}`)
}

export function importCivitaiFavorites(token?: string): Promise<CivitaiFavoriteImportResult> {
  return request("POST", "/news/civitai/favorites", { token })
}

export function getCivitaiCredentialStatus(): Promise<CivitaiCredentialStatus> {
  return request("GET", "/news/civitai/credentials")
}

export function deleteCivitaiCredential(): Promise<CivitaiCredentialDeleteResult> {
  return request("DELETE", "/news/civitai/credentials")
}

export function subscribeCivitaiModels(modelIds: number[]): Promise<CivitaiFavoriteSubscribeResult> {
  return request("POST", "/news/civitai/favorites/subscribe", { modelIds })
}

export function deleteNewsSource(sourceId: string): Promise<NewsSourceDeleteResponse> {
  return request("DELETE", `/news/sources/${encodeURIComponent(sourceId)}`)
}

export function refreshNewsSource(sourceId: string): Promise<NewsSourceMutationResponse> {
  return request("POST", `/news/sources/${encodeURIComponent(sourceId)}/refresh`)
}

export function refreshAllNewsSources(): Promise<NewsRefreshAllResponse> {
  return request("POST", "/news/refresh")
}

export function refreshTrackedAiNewsSources(): Promise<NewsRefreshAllResponse> {
  const params = new URLSearchParams()
  for (const type of trackedTypes) params.append("sourceType", type)
  return request("POST", `/news/refresh?${params.toString()}`)
}

type NewsScope = {
  sourceId?: string | null
  sourceTypes?: NewsSource["sourceType"][]
  q?: string
  dateFrom?: string
  dateTo?: string
}

export function markNewsRead(scope: NewsScope) {
  return request<{ markedCount: number; undoToken: string | null; undoSeconds: number }>("POST", "/news/mark-read", scope)
}

export function undoNewsRead(undoToken: string) {
  return request<{ restoredCount: number }>("POST", "/news/mark-read/undo", { undoToken })
}

export function lastNewsReading() {
  return request<{ item: NewsItem | null }>("GET", "/news/reading-progress")
}

export function saveNewsReading(id: string, progress: number) {
  return request<{ isRead: boolean; readingProgress: number }>(
    "PUT", "/news/reading-progress/" + encodeURIComponent(id), { progress, markRead: true }, { keepalive: true },
  )
}

export type ProcessingUpdate = Pick<NewsItem, "id" | "agentStatus" | "agentSummary" | "agentHighlights"
  | "translatedTitle" | "translatedContent"> & { content?: string | null; fetchedAt?: string | null }

export function listProcessingUpdates(ids: string[], signal: AbortSignal) {
  return request<ProcessingUpdate[]>("POST", "/news/items/processing", { ids }, { signal })
}

export function listNewsItems(options: NewsScope & {
  unreadOnly?: boolean
  readOnly?: boolean
  monitorScope?: "current" | "stopped"
  snapshot?: string | null
  view?: "latest" | "recommended"
  limit?: number
  offset?: number
} = {}): Promise<NewsItemListResponse> {
  const params = new URLSearchParams({
    limit: String(options.limit ?? 50),
    offset: String(options.offset ?? 0),
    view: options.view ?? "latest",
  })
  if (options.unreadOnly) params.set("unreadOnly", "true")
  if (options.readOnly) params.set("readOnly", "true")
  if (options.dateFrom) params.set("dateFrom", options.dateFrom)
  if (options.dateTo) params.set("dateTo", options.dateTo)
  if (options.view === "recommended" && options.snapshot) params.set("snapshot", options.snapshot)
  if (options.sourceId) {
    params.set("sourceId", options.sourceId)
  } else {
    if (options.monitorScope) params.set("monitorScope", options.monitorScope)
    for (const sourceType of options.sourceTypes ?? []) {
      params.append("sourceType", sourceType)
    }
  }
  // 关键字不写入 URL 和访问日志。
  if (options.q) return request("POST", "/news/items/search?" + params, { q: options.q })
  return request("GET", "/news/items?" + params)
}

export function listNewsReadingHistory(options: { limit?: number; offset?: number } = {}): Promise<NewsReadingHistoryResponse> {
  const params = new URLSearchParams({
    limit: String(options.limit ?? 50),
    offset: String(options.offset ?? 0),
  })
  return request("GET", `/news/reading-history?${params.toString()}`)
}

export function recordOriginalOpened(itemId: string): Promise<InterestEventsResponse> {
  return request(
    "POST",
    "/news/interests/events",
    {
      events: [{
        eventKey: crypto.randomUUID(),
        eventType: "open_original",
        itemId,
      }],
    },
    { keepalive: true },
  )
}

export function recordArticleFeedback(
  itemId: string,
  feedback: "like" | "not_interested" | "clear_feedback" | "reader_select" | "reader_read" | "reader_deep_read",
): Promise<InterestEventsResponse> {
  return request(
    "POST",
    "/news/interests/events",
    {
      events: [{
        eventKey: crypto.randomUUID(),
        eventType: feedback,
        itemId,
      }],
    },
    { keepalive: true },
  )
}

export function createXiaoheiheLoginQr(): Promise<XiaoheiheLogin> {
  return request("POST", "/news/xiaoheihe/login/qr", {})
}

export function getXiaoheiheLoginStatus(loginId: string, signal: AbortSignal): Promise<XiaoheiheLogin> {
  return request("GET", `/news/xiaoheihe/login/${encodeURIComponent(loginId)}`, undefined, { signal })
}

export function cancelXiaoheiheLogin(loginId: string): Promise<{ ok: boolean }> {
  return request("DELETE", `/news/xiaoheihe/login/${encodeURIComponent(loginId)}`)
}

export function getXiaoheiheAccount(): Promise<XiaoheiheAccount> {
  return request("GET", "/news/xiaoheihe/account")
}

export function logoutXiaoheihe(): Promise<{ ok: boolean }> {
  return request("DELETE", "/news/xiaoheihe/account")
}

export function listXiaoheiheTopics(): Promise<{ items: XiaoheiheTopic[] }> {
  return request("GET", "/news/xiaoheihe/topics")
}

export function subscribeXiaoheiheTopics(topicIds: string[]): Promise<XiaoheiheSubscribeResult> {
  return request("POST", "/news/xiaoheihe/subscriptions", { topicIds })
}

export function searchNewsTopics(options: {
  query: string
  providers: TopicSearchProviderId[]
  timeRange: "all" | "24h" | "7d" | "30d"
  cursor?: string | null
  douyinExistingPage?: boolean
}, signal?: AbortSignal): Promise<TopicSearchResponse> {
  return request("POST", "/news/topic-search", options, { signal })
}

export function getTopicSearchComments(taskId: string): Promise<TopicSearchCommentTaskResponse> {
  return request("GET", `/news/topic-search/comments/${encodeURIComponent(taskId)}`)
}

export function readDouyinPageComments(query: string, signal: AbortSignal): Promise<DouyinPageComments> {
  return request("POST", "/news/topic-search/douyin-page-comments", { query }, { signal })
}

export function getTopicSearchPreferences(): Promise<TopicSearchPreferences> {
  return request("GET", "/news/topic-search/preferences")
}

export function saveTopicSearchPreference(
  provider: TopicSearchAuthProvider,
  useAuthenticated: boolean,
): Promise<{ preferences: TopicSearchPreferences }> {
  return request("POST", "/news/topic-search/preferences", { provider, useAuthenticated })
}

export function getTopicSearchAuth(provider: TopicSearchAuthProvider): Promise<TopicSearchAuth> {
  return request("GET", `/news/topic-search/auth/${provider}`)
}

export function checkTopicSearchAuth(provider: TopicSearchAuthProvider): Promise<TopicSearchAuth> {
  return request("POST", `/news/topic-search/auth/${provider}/check`, {})
}

export function startTopicSearchAuth(provider: TopicSearchAuthProvider): Promise<TopicSearchAuth> {
  return request("POST", `/news/topic-search/auth/${provider}/start`, {})
}

export function completeTopicSearchAuth(provider: TopicSearchAuthProvider): Promise<TopicSearchAuth> {
  return request("POST", `/news/topic-search/auth/${provider}/complete`, {})
}

export function cancelTopicSearchAuth(provider: TopicSearchAuthProvider): Promise<TopicSearchAuth> {
  return request("POST", `/news/topic-search/auth/${provider}/cancel`, {}, { signal: AbortSignal.timeout(5000) })
}

export function disconnectTopicSearchAuth(provider: TopicSearchAuthProvider): Promise<TopicSearchAuth> {
  return request("DELETE", `/news/topic-search/auth/${provider}`)
}
