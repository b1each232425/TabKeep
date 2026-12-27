"""资讯订阅 API 的请求与响应模型。"""

import re
from datetime import date, datetime, timedelta, timezone
from typing import Annotated, Literal
from urllib.parse import urlsplit, urlunsplit

from pydantic import BaseModel, Field, field_validator, model_validator


class MonitorRecheckRequest(BaseModel):
    ids: list[str] = Field(min_length=1, max_length=50)


class MonitorRecheckResponse(BaseModel):
    notified: int


class NewsSourceCreateRequest(BaseModel):
    url: str = Field(min_length=8, max_length=2048)
    xiaoheiheSection: Literal["news", "discount"] = "news"
    xiaoheihePlatform: Literal["pc", "switch", "psn", "xbox"] = "pc"

    @field_validator("url")
    @classmethod
    def normalize_url(cls, value: str) -> str:
        clean = value.strip()
        if any(character.isspace() for character in clean):
            raise ValueError("订阅地址不能包含空格或换行")
        try:
            parsed = urlsplit(clean)
            hostname = parsed.hostname
            parsed.port  # 检查无效端口
        except ValueError as exc:
            raise ValueError("订阅地址格式无效") from exc
        if parsed.scheme.lower() not in {"http", "https"} or not hostname:
            raise ValueError("订阅地址必须是包含主机名的 HTTP 或 HTTPS 地址")
        if parsed.username is not None or parsed.password is not None:
            raise ValueError("订阅地址不能包含用户名或密码")
        return urlunsplit((parsed.scheme.lower(), parsed.netloc.lower(), parsed.path, parsed.query, ""))


NewsSourceType = Literal[
    "rss", "tieba", "xiaoheihe", "nga", "steam_forum", "coolapk",
    "github", "civitai", "huggingface", "steam", "web_monitor",
]


class NewsSourceBatch(BaseModel):
    sourceIds: list[str] = Field(min_length=1, max_length=500)


class NewsScheduleRequest(NewsSourceBatch):
    paused: bool | None = Field(default=None, strict=True)
    minutes: Literal[0, 30, 60, 120, 360, 720, 1440, 4320, 10080] | None = None

    @model_validator(mode="after")
    def require_update(self) -> "NewsScheduleRequest":
        if self.paused is None and self.minutes is None:
            raise ValueError("请选择刷新状态或频率。")
        return self


class NewsScheduleResponse(BaseModel):
    updated: int


class NewsSource(BaseModel):
    id: str
    url: str
    title: str
    iconUrl: str | None = None
    sourceType: NewsSourceType = "rss"
    xiaoheiheSection: Literal["news", "discount", "topic"] | None = None
    xiaoheihePlatform: Literal["pc", "switch", "psn", "xbox"] | None = None
    xiaoheiheTopicId: str | None = None
    isActive: bool
    createdAt: str
    lastCheckedAt: str | None = None
    nextRetryAt: str | None = None
    nextRefreshAt: str | None = None
    refreshPaused: bool = False
    refreshMinutes: int = 0
    lastSuccessAt: str | None = None
    lastError: str | None = None
    itemCount: int = 0
    unreadCount: int = 0


class NewsSourceListResponse(BaseModel):
    items: list[NewsSource]
    totalItemCount: int = 0
    unreadCount: int = 0


class GitHubStarredRepository(BaseModel):
    fullName: str
    description: str | None = None
    url: str
    isPrivate: bool
    isArchived: bool
    isSubscribed: bool = False


class GitHubStarImportRequest(BaseModel):
    token: str | None = None


class GitHubStarImportResponse(BaseModel):
    viewerLogin: str
    items: list[GitHubStarredRepository]
    truncated: bool = False
    credentialSaved: bool = False


class GitHubCredentialStatusResponse(BaseModel):
    saved: bool


class GitHubCredentialDeleteResponse(BaseModel):
    deleted: bool


class GitHubStarSubscribeRequest(BaseModel):
    repositories: list[str] = Field(min_length=1, max_length=100)

    @field_validator("repositories")
    @classmethod
    def normalize_repositories(cls, values: list[str]) -> list[str]:
        normalized: list[str] = []
        pattern = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,38}/[A-Za-z0-9_.-]{1,100}$")
        for value in values:
            full_name = value.strip()
            owner, separator, repository = full_name.partition("/")
            if (
                not separator
                or not pattern.fullmatch(full_name)
                or owner in {".", ".."}
                or repository in {".", ".."}
            ):
                raise ValueError("GitHub 仓库标识格式无效")
            normalized.append(full_name.lower())
        if len(set(normalized)) != len(normalized):
            raise ValueError("仓库列表中不能包含重复项目")
        return normalized


class GitHubStarSubscribeResponse(BaseModel):
    syncPending: bool = False
    sources: list[NewsSource]
    newItems: int = 0
    historicalItems: int = 0
    alreadySubscribed: int = 0
    failedSources: int = 0


class CivitaiFavoriteModel(BaseModel):
    id: int
    name: str
    type: str
    creator: str | None = None
    description: str | None = None
    url: str
    previewImage: str | None = None
    latestVersionId: int | None = None
    latestPublishedAt: str | None = None
    isAvailable: bool = True
    isSubscribed: bool = False


class CivitaiFavoriteImportRequest(BaseModel):
    token: str | None = None


class CivitaiCredentialStatusResponse(BaseModel):
    saved: bool


class CivitaiCredentialDeleteResponse(BaseModel):
    deleted: bool


class CivitaiFavoriteImportResponse(BaseModel):
    username: str
    items: list[CivitaiFavoriteModel]
    truncated: bool = False
    credentialSaved: bool = False


class CivitaiFavoriteSubscribeRequest(BaseModel):
    modelIds: list[int] = Field(min_length=1, max_length=100)

    @field_validator("modelIds")
    @classmethod
    def validate_model_ids(cls, values: list[int]) -> list[int]:
        if any(model_id <= 0 for model_id in values):
            raise ValueError("Civitai 模型 ID 必须为正整数")
        if len(set(values)) != len(values):
            raise ValueError("模型列表中不能包含重复项目")
        return values


class CivitaiFavoriteSubscribeResponse(BaseModel):
    sources: list[NewsSource]
    newItems: int = 0
    historicalItems: int = 0
    alreadySubscribed: int = 0


class DailyRelated(BaseModel):
    day: str
    title: str
    url: str


class DailyStory(BaseModel):
    id: str
    section: Literal["focus", "projects", "monitors"]
    title: str
    source: str
    url: str | None
    summary: str
    reason: str | None = None
    otherSources: list[str] = Field(default_factory=list)
    feedback: Literal["like"] | None = None
    related: DailyRelated | None = None
    # 原始依据只在本次提炼中使用，不在日报接口返回。
    evidence: str = Field(default="", exclude=True)
    channel: str = Field(default="", exclude=True)
    platform: str = Field(default="", exclude=True)
    sourceId: str = Field(default="", exclude=True)
    rating: float | None = Field(default=None, exclude=True)
    dailyTheme: str = Field(default="", exclude=True)
    previous: DailyRelated | None = Field(default=None, exclude=True)
    changeEvidence: str = Field(default="", exclude=True)
    interestTopic: str = ""
    signals: list[str] = Field(default_factory=list, exclude=True)
    followed: bool = Field(default=False, exclude=True)
    reduced: bool = Field(default=False, exclude=True)


class DailyInsight(BaseModel):
    headline: str = ""
    text: str
    attribution: str = ""
    references: list[int]
    previous: DailyRelated | None = None


class DailyPrior(BaseModel):
    day: str
    headline: str
    text: str
    sources: list[DailyStory]


class DailyBrief(BaseModel):
    history: list[DailyPrior] = Field(default_factory=list, exclude=True)
    shortlist: list[DailyStory] = Field(default_factory=list, exclude=True)
    day: str
    revision: str
    stories: list[DailyStory]
    canSummarize: bool
    autoGenerate: bool = False
    generated: bool = False
    insights: list[DailyInsight] = Field(default_factory=list)
    diagnostics: dict[str, int] = Field(default_factory=dict)


class DailySchedule(BaseModel):
    time: str = Field(default="08:00", pattern=r"^(?:[01][0-9]|2[0-3]):[0-5][0-9]$")


class DailyEdition(DailySchedule):
    day: str
    savedAt: str | None = None
    brief: DailyBrief | None = None
    generating: bool = False
    modelFailed: bool = False
    modelAvailable: bool = False


class NewsItemProcessingRequest(BaseModel, extra="forbid"):
    ids: list[Annotated[str, Field(min_length=1, max_length=256)]] = Field(min_length=1, max_length=100)


class NewsItemEnrichment(BaseModel):
    id: str
    translatedTitle: str | None = None
    translatedContent: str | None = None
    agentSummary: str | None = None
    agentHighlights: list[str] = Field(default_factory=list)
    agentStatus: Literal[
        "pending", "waiting_model", "processing", "retry", "completed", "failed", "superseded", "skipped"
    ] | None = None


class NewsItemProcessingUpdate(NewsItemEnrichment):
    content: str | None = None
    fetchedAt: str | None = None


class NewsItem(NewsItemEnrichment):
    isRead: bool = False
    readingProgress: float = 0
    sourceType: str | None = None
    sourceId: str
    sourceTitle: str
    title: str
    url: str | None = None
    content: str = ""
    imageUrl: str | None = None
    sourceIconUrl: str | None = None
    author: str | None = None
    publishedAt: str | None = None
    fetchedAt: str
    isHistorical: bool = False
    recommendationReason: str | None = None
    recommendationTopic: str | None = None
    relatedSources: list[dict[str, str]] = Field(default_factory=list)
    userFeedback: Literal["like", "not_interested"] | None = None
    githubActivityDay: str | None = None
    githubActivityRepositoryDigest: bool = False
    githubActivityEventCount: int = 0


class GitHubActivityEvent(BaseModel):
    eventKey: str
    eventType: str
    title: str
    body: str = ""
    url: str | None = None
    actor: str | None = None
    occurredAt: str


class GitHubActivityEventListResponse(BaseModel):
    sourceId: str
    day: str | None = None
    items: list[GitHubActivityEvent]
    total: int
    limit: int
    offset: int


class NewsItemListResponse(BaseModel):
    unreadCount: int = 0
    snapshot: str | None = None
    items: list[NewsItem]
    total: int
    limit: int
    offset: int
    view: Literal["latest", "recommended"] = "latest"
    recommendationState: Literal["not_applicable", "ready", "warming_up", "no_matches", "keyword_fallback"] = "not_applicable"


class NewsItemListQuery(BaseModel, populate_by_name=True):
    source_id: str | None = Field(default=None, alias="sourceId")
    source_types: list[NewsSourceType] | None = Field(default=None, alias="sourceType")
    view: Literal["latest", "recommended"] = "latest"
    snapshot: str | None = Field(default=None, max_length=64)
    limit: int = Field(default=50, ge=1, le=100)
    offset: int = Field(default=0, ge=0)
    monitor_scope: Literal["current", "stopped"] | None = Field(default=None, alias="monitorScope")
    unread_only: bool = Field(default=False, alias="unreadOnly")
    read_only: bool = Field(default=False, alias="readOnly")
    date_from: date | None = Field(default=None, alias="dateFrom")
    date_to: date | None = Field(default=None, alias="dateTo")


class NewsItemSearchRequest(BaseModel, extra="forbid"):
    q: str = Field(default="", max_length=200, pattern=r"^[^\x00]*$")


class NewsMarkReadRequest(NewsItemSearchRequest):
    sourceId: str | None = Field(default=None, min_length=1, max_length=128)
    sourceTypes: list[NewsSourceType] | None = Field(default=None, min_length=1, max_length=32)
    monitorScope: Literal["current", "stopped"] | None = None
    dateFrom: date | None = None
    dateTo: date | None = None


class NewsMarkReadResponse(BaseModel):
    markedCount: int
    undoToken: str | None
    undoSeconds: int


class NewsMarkReadUndoRequest(BaseModel, extra="forbid"):
    undoToken: str = Field(min_length=1, max_length=64)


class NewsMarkReadUndoResponse(BaseModel):
    restoredCount: int


class NewsShelfEntry(BaseModel):
    url: str
    title: str
    hasContent: bool


class NewsShelfArticleRequest(BaseModel, extra="forbid"):
    kind: Literal["later", "favorites"]
    url: str = Field(min_length=1, max_length=8192)


class NewsReaderPreferences(BaseModel, extra="forbid"):
    theme: Literal["system", "light", "dark"] = "system"
    size: Literal["normal", "large", "larger"] = "normal"
    family: Literal["sans", "serif"] = "sans"
    spacing: Literal["compact", "normal", "loose"] = "normal"
    width: Literal["narrow", "normal", "wide"] = "normal"


class NewsReadingProgressRequest(BaseModel, extra="forbid"):
    progress: float = Field(ge=0, le=1, allow_inf_nan=False)
    markRead: bool = False


class NewsReadingProgressResponse(BaseModel):
    isRead: bool
    readingProgress: float


class NewsResumeResponse(BaseModel):
    item: NewsItem | None


TopicCommentProvider = Literal["douyin", "bilibili", "kuaishou", "xiaoheihe", "weibo", "tieba", "zhihu"]
TopicSearchProvider = Literal[
    "local", "tieba", "xiaoheihe", "zhihu", "weibo", "douyin", "bilibili", "kuaishou"
]


class TopicSearchQuery(BaseModel):
    query: str = Field(min_length=1, max_length=160)

    @field_validator("query")
    @classmethod
    def normalize_query(cls, value: str) -> str:
        clean = " ".join(value.split())
        if not clean:
            raise ValueError("请输入话题关键词")
        return clean


class DouyinPageCommentsRequest(TopicSearchQuery, extra="forbid"):
    """只接受当前话题，不允许指定待操作的标签、地址或视频编号。"""


class TopicSearchRequest(TopicSearchQuery):
    providers: list[TopicSearchProvider] = Field(
        default_factory=lambda: ["local", "tieba", "xiaoheihe", "zhihu", "weibo", "douyin", "bilibili", "kuaishou"],
        min_length=1,
        max_length=8,
    )
    timeRange: Literal["all", "24h", "7d", "30d"] = "all"
    cursor: str | None = Field(default=None, max_length=24000)
    douyinExistingPage: bool = False

    @field_validator("providers")
    @classmethod
    def unique_providers(cls, value: list[str]) -> list[str]:
        if len(set(value)) != len(value):
            raise ValueError("平台不能重复选择")
        return value


class TopicSearchItem(BaseModel):
    topicName: str | None = None
    commentCount: int | None = None
    commentLabel: str | None = None
    likeLabel: str | None = None
    key: str
    provider: TopicSearchProvider
    providerTitle: str
    title: str
    author: str | None = None
    publishedAt: str | None = None
    content: str = ""
    imageUrl: str | None = None
    url: str | None = None


class TopicSearchProviderState(BaseModel):
    provider: TopicSearchProvider
    title: str
    state: Literal[
        "success",
        "empty",
        "unsupported",
        "login_required",
        "auth_expired_fallback",
        "limited",
        "timeout",
        "error",
        "not_selected",
    ]
    message: str = ""
    connected: bool = False
    useAuthenticated: bool = False
    canReadExistingPage: bool = False


class TopicSearchResponse(BaseModel):
    localTotal: int | None = None
    requestId: str
    query: str
    items: list[TopicSearchItem]
    states: list[TopicSearchProviderState]
    nextCursor: str | None = None
    commentTaskId: str | None = None
    douyinPageCommentTaskId: str | None = None


class TopicSearchCommentRetryRequest(BaseModel):
    keys: list[str] | None = Field(default=None, min_length=1, max_length=20)


class TopicSearchComment(BaseModel):
    key: str
    author: str | None = Field(default=None, max_length=160)
    content: str = Field(default="", max_length=4000)
    publishedAt: str | None = Field(default=None, max_length=100)
    likeCount: int | None = Field(default=None, ge=0)
    url: str | None = Field(default=None, max_length=2048)


class DouyinPageCommentsResponse(BaseModel):
    state: Literal["success", "empty", "error", "limited", "login_required"]
    message: str
    source: Literal["search", "video"] | None = None
    item: TopicSearchItem | None = None
    comments: list[TopicSearchComment] = Field(default_factory=list, max_length=20)


TopicSearchCommentState = Literal[
    "queued", "running", "completed", "partial", "failed", "login_required", "limited"
]
TopicSearchCommentTaskState = Literal[
    "queued", "running", "completed", "partial", "failed", "expired"
]


class TopicSearchVideoComments(BaseModel):
    key: str
    provider: TopicCommentProvider
    providerTitle: str
    title: str
    url: str | None = None
    state: TopicSearchCommentState
    message: str = ""
    comments: list[TopicSearchComment] = Field(default_factory=list, max_length=10)


class TopicSearchCommentProviderState(BaseModel):
    provider: TopicCommentProvider
    title: str
    state: TopicSearchCommentState
    message: str = ""
    videoCount: int = 0
    completedVideoCount: int = 0
    commentCount: int = 0


class TopicSearchCommentTaskResponse(BaseModel):
    taskId: str
    state: TopicSearchCommentTaskState
    createdAt: str
    expiresAt: str
    providers: list[TopicSearchCommentProviderState] = Field(default_factory=list)
    items: list[TopicSearchVideoComments] = Field(default_factory=list)


class TopicSearchAuthResponse(BaseModel):
    provider: Literal["tieba", "zhihu", "weibo", "douyin", "bilibili", "kuaishou"]
    connected: bool
    state: Literal["disconnected", "connecting", "connected", "login_required", "unverified", "unavailable"]
    useAuthenticated: bool = False
    loginImage: str | None = None
    message: str = ""


class TopicSearchPreferenceRequest(BaseModel):
    provider: Literal["tieba", "zhihu", "weibo", "douyin", "bilibili", "kuaishou"]
    useAuthenticated: bool


class TopicSearchPreferencesResponse(BaseModel):
    tieba: bool = False
    zhihu: bool = False
    weibo: bool = False
    douyin: bool = False
    bilibili: bool = False
    kuaishou: bool = False


class TopicSearchPreferenceResponse(BaseModel):
    preferences: TopicSearchPreferencesResponse


class NewsReadingHistoryItem(NewsItem):
    lastOpenedAt: str
    openCount: int


class NewsReadingHistoryResponse(BaseModel):
    items: list[NewsReadingHistoryItem]
    total: int
    limit: int
    offset: int


class NewsSourceRefreshResult(BaseModel):
    sourceId: str
    sourceTitle: str
    newItems: int = 0
    historicalItems: int = 0
    notModified: bool = False
    error: str | None = None


class NewsSourceMutationResponse(BaseModel):
    source: NewsSource
    newItems: int = 0
    historicalItems: int = 0
    notModified: bool = False


class NewsRefreshAllResponse(BaseModel):
    items: list[NewsSourceRefreshResult]
    newItems: int = 0
    historicalItems: int = 0


class NewsSourceDeleteResponse(BaseModel):
    ok: bool


class XiaoheiheLoginResponse(BaseModel):
    loginId: str
    state: Literal[
        "waiting_scan",
        "scanned_waiting_confirmation",
        "success",
        "expired",
        "failed",
        "cancelled",
    ]
    message: str
    expiresAt: str
    qrImage: str | None = None
    uid: str | None = None
    nickname: str | None = None


class XiaoheiheAccountResponse(BaseModel):
    connected: bool
    uid: str | None = None
    nickname: str | None = None
    loggedInAt: str | None = None


class XiaoheiheTopic(BaseModel):
    id: str
    name: str
    group: str = ""
    subscribed: bool = False


class XiaoheiheTopicListResponse(BaseModel):
    items: list[XiaoheiheTopic]


class XiaoheiheTopicSubscribeRequest(BaseModel):
    topicIds: list[str] = Field(min_length=1, max_length=20)

    @field_validator("topicIds")
    @classmethod
    def validate_topic_ids(cls, values: list[str]) -> list[str]:
        normalized = [value.strip() for value in values]
        if any(not value.isdigit() or len(value) > 32 for value in normalized):
            raise ValueError("小黑盒话题 ID 必须是 1 到 32 位数字")
        if len(set(normalized)) != len(normalized):
            raise ValueError("话题列表中不能包含重复 ID")
        return normalized


class XiaoheiheTopicSubscribeResponse(BaseModel):
    sources: list[NewsSource]
    newItems: int = 0


class XiaoheiheLogoutResponse(BaseModel):
    ok: bool


class NewsBrowserSessionTicketResponse(BaseModel):
    ticket: str


class NewsBrowserSessionExchangeRequest(BaseModel):
    ticket: str = Field(min_length=20, max_length=256)


class NewsBrowserSessionExchangeResponse(BaseModel):
    ok: bool


class InterestEventInput(BaseModel):
    eventKey: str = Field(min_length=8, max_length=128)
    surface: Literal["daily", "feed"] | None = None
    topic: str | None = Field(default=None, max_length=120)
    eventType: Literal[
        "reader_impression", "recommendation_click", "reader_select", "reader_read", "reader_deep_read",
        "open_original", "like", "not_interested", "clear_feedback", "less_like_this",
    ]
    itemId: str = Field(min_length=1, max_length=128)


class InterestEventsRequest(BaseModel):
    events: list[InterestEventInput] = Field(min_length=1, max_length=100)


class InterestEventsResponse(BaseModel):
    accepted: int


class BrowserHistoryVisitInput(BaseModel):
    browser: str = Field(default="unknown", pattern="^(chrome|edge|unknown)$")
    clientId: str = Field(pattern=r"^[a-f0-9]{32}$")
    visitId: str = Field(min_length=1, max_length=128)
    url: str = Field(min_length=8, max_length=4096)
    title: str = Field(default="", max_length=500)
    visitedAt: datetime
    transition: str = Field(min_length=1, max_length=64)

    @field_validator("visitedAt")
    @classmethod
    def require_timezone(cls, value: datetime) -> datetime:
        if value.tzinfo is None:
            raise ValueError("访问时间必须包含时区")
        return value.astimezone(timezone.utc)

    @field_validator("url")
    @classmethod
    def validate_url(cls, value: str) -> str:
        clean = value.strip()
        try:
            parsed = urlsplit(clean)
            hostname = parsed.hostname
            parsed.port
        except ValueError as exc:
            raise ValueError("浏览记录地址格式无效") from exc
        if parsed.scheme.lower() not in {"http", "https"} or not hostname:
            raise ValueError("只允许导入 HTTP 或 HTTPS 浏览记录")
        if parsed.username is not None or parsed.password is not None:
            raise ValueError("浏览记录地址不能包含用户名或密码")
        return clean


class BrowserHistoryVisitsRequest(BaseModel):
    visits: list[BrowserHistoryVisitInput] = Field(min_length=1, max_length=100)


class BrowserHistoryProfile(BaseModel):
    id: str
    browser: Literal["edge", "chrome"]
    name: str


class BrowserHistoryProfilesResponse(BaseModel):
    items: list[BrowserHistoryProfile]


class BrowserHistoryImportRequest(BaseModel):
    profileId: str = Field(min_length=16, max_length=64)
    rangeStart: datetime
    rangeEnd: datetime

    @field_validator("rangeStart", "rangeEnd")
    @classmethod
    def require_timezone(cls, value: datetime) -> datetime:
        if value.tzinfo is None:
            raise ValueError("时间范围必须包含时区")
        return value.astimezone(timezone.utc)

    @model_validator(mode="after")
    def validate_range(self) -> "BrowserHistoryImportRequest":
        if self.rangeEnd <= self.rangeStart:
            raise ValueError("结束时间必须晚于开始时间")
        if self.rangeEnd - self.rangeStart > timedelta(days=366):
            raise ValueError("单次最多导入 366 天的浏览历史")
        return self


class BrowserHistoryImportResponse(BaseModel):
    batchId: str
    browser: Literal["edge", "chrome"]
    visitsRead: int
    eventsAdded: int
    status: Literal["running", "completed", "cancelled", "failed"]
    error: str | None = None


class InterestTopic(BaseModel):
    key: str
    label: str
    score: float
    recentScore: float = 0
    established: bool = False
    evidenceCount: int
    lastSeenAt: str | None = None
    keywords: list[str] = Field(default_factory=list)


class InterestPreference(BaseModel):
    kind: Literal["topic", "source", "author"]
    value: str = Field(min_length=1, max_length=128)
    action: Literal["follow", "ignore", "block", "reduce", "reset"]


class ClusterTopic(InterestTopic):
    kind: str = ""
    examples: list[str]
    subtopics: list[str] = Field(default_factory=list)


class InterestPreferencesResponse(BaseModel):
    clusters: list[ClusterTopic] = Field(default_factory=list)
    analysisEnabled: bool = False
    canAnalyze: bool = False
    topics: list[InterestTopic]
    preferences: list[InterestPreference]


class InterestProfile(BaseModel):
    id: str
    algorithmVersion: str
    windowStart: str
    windowEnd: str
    generatedAt: str
    eventCount: int
    topics: list[InterestTopic]


class InterestProfileResponse(BaseModel):
    profile: InterestProfile | None = None
    eventCount: int = 0


class InterestProfileRebuildResponse(BaseModel):
    profile: InterestProfile


class InterestSuggestionGenerateRequest(BaseModel):
    useModel: bool = False


class InterestSuggestion(BaseModel):
    id: str
    provider: str
    platformTopicId: str
    title: str
    group: str = ""
    score: float
    reason: str = ""
    status: Literal["pending", "accepted", "dismissed"]
    sourceId: str | None = None


class InterestSuggestionGenerateResponse(BaseModel):
    profile: InterestProfile
    algorithm: str
    suggestions: list[InterestSuggestion]


class InterestSuggestionDecisionRequest(BaseModel):
    action: Literal["accept", "dismiss"]


class InterestSuggestionDecisionResponse(BaseModel):
    ok: bool
    source: NewsSource | None = None
    newItems: int = 0


class InterestDataClearResponse(BaseModel):
    ok: bool
    events: int
    batches: int
    profiles: int
    suggestions: int
