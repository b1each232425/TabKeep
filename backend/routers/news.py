"""资讯订阅和本地条目 API。"""

import asyncio
import uuid
from datetime import date, datetime, timedelta, timezone
from typing import Annotated, Literal
from urllib.parse import urlsplit

import httpx
from fastapi import APIRouter, BackgroundTasks, Body, Depends, HTTPException, Query, Request, Response, status
from fastapi.responses import FileResponse

from routers import news_article_tools, news_chart_trends, news_review, news_tracking_rules
from schemas.connections import BackgroundPolicy, NewsBackgroundStatus
from schemas.news import (
    DailyBrief,
    DailyEdition,
    DailySchedule,
    DouyinPageCommentsRequest,
    DouyinPageCommentsResponse,
    MonitorRecheckRequest,
    MonitorRecheckResponse,
    NewsItem,
    NewsItemListQuery,
    NewsItemListResponse,
    NewsItemProcessingRequest,
    NewsItemProcessingUpdate,
    NewsItemSearchRequest,
    NewsMarkReadRequest,
    NewsMarkReadResponse,
    NewsMarkReadUndoRequest,
    NewsMarkReadUndoResponse,
    NewsReaderPreferences,
    NewsReadingProgressRequest,
    NewsReadingProgressResponse,
    NewsResumeResponse,
    NewsShelfArticleRequest,
    NewsShelfEntry,
    NewsScheduleRequest,
    NewsScheduleResponse,
    NewsSourceBatch,
    NewsSourceType,
    NewsReadingHistoryItem,
    NewsReadingHistoryResponse,
    NewsBrowserSessionExchangeRequest,
    NewsBrowserSessionExchangeResponse,
    NewsBrowserSessionTicketResponse,
    NewsRefreshAllResponse,
    NewsSource,
    NewsSourceCreateRequest,
    NewsSourceListResponse,
    NewsSourceMutationResponse,
    NewsSourceRefreshResult,
    NewsSourceDeleteResponse,
    GitHubStarImportRequest,
    GitHubStarImportResponse,
    GitHubStarSubscribeRequest,
    GitHubStarSubscribeResponse,
    GitHubStarredRepository,
    GitHubActivityEvent,
    GitHubActivityEventListResponse,
    GitHubCredentialStatusResponse,
    GitHubCredentialDeleteResponse,
    CivitaiFavoriteImportRequest,
    CivitaiFavoriteImportResponse,
    CivitaiFavoriteModel,
    CivitaiFavoriteSubscribeRequest,
    CivitaiFavoriteSubscribeResponse,
    CivitaiCredentialStatusResponse,
    CivitaiCredentialDeleteResponse,
    BrowserHistoryImportRequest,
    BrowserHistoryImportResponse,
    BrowserHistoryProfilesResponse,
    BrowserHistoryVisitsRequest,
    InterestDataClearResponse,
    InterestEventsRequest,
    InterestEventsResponse,
    InterestProfile,
    InterestPreference,
    InterestPreferencesResponse,
    InterestProfileRebuildResponse,
    InterestProfileResponse,
    InterestSuggestionDecisionRequest,
    InterestSuggestionDecisionResponse,
    InterestSuggestionGenerateRequest,
    InterestSuggestionGenerateResponse,
    XiaoheiheAccountResponse,
    XiaoheiheLoginResponse,
    XiaoheiheLogoutResponse,
    XiaoheiheTopic,
    XiaoheiheTopicListResponse,
    XiaoheiheTopicSubscribeRequest,
    XiaoheiheTopicSubscribeResponse,
    TopicSearchAuthResponse,
    TopicSearchPreferenceRequest,
    TopicSearchPreferenceResponse,
    TopicSearchPreferencesResponse,
    TopicSearchRequest,
    TopicSearchResponse,
    TopicSearchCommentRetryRequest,
    TopicSearchCommentTaskResponse,
)
from services import storage
from services.auth import is_auth_disabled, require_api_token
from services.news import forums, tracking, browser_history, civitai as civitai_watch, collector, db, github as github_star, images, interest, provider_credentials, topic_search, xiaoheihe, xiaoheihe_auth
from services.news.tieba import parse_forum_name
from services.news.web_auth import NEWS_SESSION_COOKIE, is_valid_session_exchange_origin, require_news_access
from services.news import automation, clusters, daily, daily_archive, monitors, web_sessions, hot_board
from services.news import board_store, topic_insights

router = APIRouter(prefix="/news", tags=["资讯"])
router.include_router(news_article_tools.router)
router.include_router(news_chart_trends.router)
router.include_router(news_review.router)
router.include_router(news_tracking_rules.router)


@router.post("/topic-analysis", dependencies=[Depends(require_news_access)])
async def analyze_topic(body: topic_insights.TopicRequest) -> topic_insights.Report:
    return await topic_insights.analyze(body)


def _edition_day(day: date | None) -> date:
    yesterday = date.today() - timedelta(days=1)
    if day and day > yesterday:
        raise HTTPException(status_code=422, detail="请选择昨天或更早的日期")
    return day or yesterday


@router.get("/daily/edition", dependencies=[Depends(require_news_access)])
def read_edition(day: date | None = None) -> DailyEdition:
    return daily_archive.read(_edition_day(day))


@router.post("/daily/schedule", dependencies=[Depends(require_news_access)])
def schedule_edition(settings: DailySchedule) -> DailySchedule:
    return daily_archive.set_schedule(settings)


@router.post("/daily/edition", dependencies=[Depends(require_news_access)])
async def generate_edition(day: date) -> DailyEdition:
    target = _edition_day(day)
    try:
        await daily_archive.publish(target, automatic=False)
    except Exception as exc:
        raise HTTPException(status_code=502, detail="日报生成失败，请稍后重试。已有日报已保留。") from exc
    return await asyncio.to_thread(daily_archive.read, target)


@router.get("/daily", response_model=DailyBrief, dependencies=[Depends(require_news_access)])
def daily_brief(day: date | None = None) -> DailyBrief:
    if day and day > date.today():
        raise HTTPException(status_code=422, detail="请选择今天或更早的日期")
    return daily.build(day or date.today())


@router.post("/daily/insights", response_model=DailyBrief, dependencies=[Depends(require_news_access)])
async def daily_insights(day: date, revision: str, automatic: bool = False) -> DailyBrief:
    brief = await asyncio.to_thread(daily_brief, day)
    if revision != brief.revision:
        raise HTTPException(status_code=409, detail="资讯有更新，请刷新日报后再生成简报")
    if not brief.canSummarize:
        raise HTTPException(status_code=409, detail="没有可提炼的资讯或尚未配置模型")
    try:
        return await daily.generate(brief, automatic)
    except Exception as exc:
        raise HTTPException(status_code=502, detail="暂时无法生成简报，可以稍后重试") from exc


def _timestamp() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _source_model(row: dict[str, object]) -> NewsSource:
    source_type = str(row.get("source_type") or "rss")
    next_retry, next_refresh = collector.next_failed_check(row)
    xiaoheihe_section = None
    xiaoheihe_platform = None
    xiaoheihe_topic_id = None
    source_url = str(row["feed_url"] if source_type == "web_monitor" else row["url"])
    if source_type == "xiaoheihe":
        source_url = xiaoheihe.HOMEPAGE_URL
        try:
            xiaoheihe_section, xiaoheihe_platform = xiaoheihe.source_config(str(row["url"]))
            if xiaoheihe_section == "topic":
                xiaoheihe_topic_id = xiaoheihe.topic_id_from_source_url(str(row["url"]))
        except ValueError:
            # 保留错误配置来源的可见性，采集刷新时会给出具体错误。
            xiaoheihe_section, xiaoheihe_platform = "news", "pc"
    return NewsSource(
        id=str(row["id"]),
        url=source_url,
        title=str(row["title"]),
        iconUrl=images.asset_url(str(row["icon_asset"])) if row.get("icon_asset") else None,
        sourceType=source_type,
        xiaoheiheSection=xiaoheihe_section,
        xiaoheihePlatform=xiaoheihe_platform,
        xiaoheiheTopicId=xiaoheihe_topic_id,
        isActive=bool(row["is_active"]),
        refreshPaused=bool(row.get("refresh_paused")),
        refreshMinutes=int(row.get("refresh_minutes") or 0),
        createdAt=str(row["created_at"]),
        lastCheckedAt=str(row["last_checked_at"]) if row.get("last_checked_at") else None,
        nextRetryAt=next_retry,
        nextRefreshAt=next_refresh,
        lastSuccessAt=str(row["last_success_at"]) if row.get("last_success_at") else None,
        lastError=str(row["last_error"]) if row.get("last_error") else None,
        itemCount=int(row.get("item_count") or 0),
        unreadCount=int(row.get("unread_count") or 0),
    )


def _refresh_model(result: collector.RefreshResult) -> NewsSourceRefreshResult:
    return NewsSourceRefreshResult(**result)


def _no_store(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"


def _auth_http_error(error: Exception) -> HTTPException:
    if isinstance(error, xiaoheihe_auth.XiaoheiheCredentialsExpiredError):
        return HTTPException(status_code=401, detail="小黑盒登录已失效，请重新扫码")
    if isinstance(error, xiaoheihe_auth.XiaoheiheNotLoggedInError):
        return HTTPException(status_code=401, detail="请先扫码登录小黑盒")
    if isinstance(error, xiaoheihe_auth.XiaoheiheAuthError):
        return HTTPException(status_code=502, detail=str(error))
    if isinstance(error, httpx.HTTPStatusError):
        return HTTPException(status_code=502, detail=f"小黑盒接口返回 HTTP {error.response.status_code}")
    if isinstance(error, httpx.HTTPError):
        return HTTPException(status_code=502, detail="暂时无法连接小黑盒，请稍后重试")
    if isinstance(error, RuntimeError):
        return HTTPException(status_code=503, detail=str(error))
    return HTTPException(status_code=502, detail="小黑盒接口暂时不可用，请稍后重试")


@router.post(
    "/xiaoheihe/login/qr",
    response_model=XiaoheiheLoginResponse,
    dependencies=[Depends(require_news_access)],
    summary="申请小黑盒扫码登录二维码",
)
async def create_xiaoheihe_login_qr(response: Response) -> XiaoheiheLoginResponse:
    _no_store(response)
    try:
        return XiaoheiheLoginResponse(**await xiaoheihe_auth.auth_service.create_qr())
    except Exception as error:
        raise _auth_http_error(error) from error


@router.get(
    "/xiaoheihe/login/{login_id}",
    response_model=XiaoheiheLoginResponse,
    dependencies=[Depends(require_news_access)],
    summary="查询小黑盒扫码状态",
)
async def get_xiaoheihe_login_status(login_id: str, response: Response) -> XiaoheiheLoginResponse:
    _no_store(response)
    return XiaoheiheLoginResponse(**await xiaoheihe_auth.auth_service.check_qr(login_id))


@router.delete(
    "/xiaoheihe/login/{login_id}",
    response_model=XiaoheiheLogoutResponse,
    dependencies=[Depends(require_news_access)],
    summary="取消小黑盒扫码登录",
)
async def cancel_xiaoheihe_login(login_id: str, response: Response) -> XiaoheiheLogoutResponse:
    _no_store(response)
    await xiaoheihe_auth.auth_service.cancel_qr(login_id)
    return XiaoheiheLogoutResponse(ok=True)


@router.get(
    "/xiaoheihe/account",
    response_model=XiaoheiheAccountResponse,
    dependencies=[Depends(require_news_access)],
    summary="查询本地小黑盒账号授权状态",
)
def get_xiaoheihe_account(response: Response) -> XiaoheiheAccountResponse:
    _no_store(response)
    try:
        return XiaoheiheAccountResponse(**xiaoheihe_auth.auth_service.account_status())
    except Exception as error:
        raise _auth_http_error(error) from error


@router.delete(
    "/xiaoheihe/account",
    response_model=XiaoheiheLogoutResponse,
    dependencies=[Depends(require_news_access)],
    summary="清除本地小黑盒登录凭据",
)
def logout_xiaoheihe(response: Response) -> XiaoheiheLogoutResponse:
    _no_store(response)
    try:
        xiaoheihe_auth.auth_service.logout()
    except Exception as error:
        raise _auth_http_error(error) from error
    return XiaoheiheLogoutResponse(ok=True)


@router.get(
    "/xiaoheihe/topics",
    response_model=XiaoheiheTopicListResponse,
    dependencies=[Depends(require_news_access)],
    summary="读取小黑盒话题目录",
)
async def list_xiaoheihe_topics(response: Response) -> XiaoheiheTopicListResponse:
    _no_store(response)
    try:
        topics = await xiaoheihe_auth.auth_service.list_topics()
    except Exception as error:
        raise _auth_http_error(error) from error
    subscribed_ids: set[str] = set()
    for source in await asyncio.to_thread(db.list_sources):
        if str(source.get("source_type")) != "xiaoheihe":
            continue
        try:
            section, _ = xiaoheihe.source_config(str(source["url"]))
            if section == "topic":
                subscribed_ids.add(xiaoheihe.topic_id_from_source_url(str(source["url"])))
        except ValueError:
            continue
    return XiaoheiheTopicListResponse(
        items=[XiaoheiheTopic(**topic, subscribed=topic["id"] in subscribed_ids) for topic in topics]
    )


@router.post(
    "/xiaoheihe/subscriptions",
    response_model=XiaoheiheTopicSubscribeResponse,
    dependencies=[Depends(require_news_access)],
    summary="订阅小黑盒话题",
)
async def subscribe_xiaoheihe_topics(
    payload: XiaoheiheTopicSubscribeRequest,
    response: Response,
) -> XiaoheiheTopicSubscribeResponse:
    _no_store(response)
    try:
        topics = await xiaoheihe_auth.auth_service.list_topics()
    except Exception as error:
        raise _auth_http_error(error) from error
    topic_map = {topic["id"]: topic for topic in topics}
    unknown_ids = [topic_id for topic_id in payload.topicIds if topic_id not in topic_map]
    if unknown_ids:
        raise HTTPException(status_code=422, detail="话题目录已更新，请刷新后重新选择")

    sources: list[NewsSource] = []
    new_items = 0
    for topic_id in payload.topicIds:
        topic = topic_map[topic_id]
        source_url = xiaoheihe.build_topic_source_url(topic_id)
        existing = await asyncio.to_thread(db.get_source_by_url, source_url)
        needs_refresh = True
        added_subscription = False
        if existing and bool(existing["is_active"]) and not bool(existing.get("is_deleted")):
            source_id = str(existing["id"])
            needs_refresh = False
        elif existing:
            source_id = str(existing["id"])
            added_subscription = True
            await asyncio.to_thread(db.restore_source_subscription, source_id)
        else:
            source_id = uuid.uuid4().hex
            added_subscription = True
            title = " · ".join(part for part in (topic.get("group", ""), topic["name"]) if part)
            await asyncio.to_thread(
                db.create_source,
                source_id,
                source_url,
                f"小黑盒 · {title}",
                _timestamp(),
                "xiaoheihe",
            )
        if added_subscription:
            await asyncio.to_thread(interest.record_subscription_added, source_id)
        if needs_refresh:
            result = await collector.refresh_source(source_id)
            new_items += int(result["newItems"])
        row = await asyncio.to_thread(db.get_source, source_id)
        if row is not None:
            sources.append(_source_model(row))
    return XiaoheiheTopicSubscribeResponse(sources=sources, newItems=new_items)


@router.post(
    "/browser-session",
    response_model=NewsBrowserSessionTicketResponse,
    dependencies=[Depends(require_api_token)],
    summary="创建资讯网页的一次性授权票据",
)
def create_browser_session_ticket(request: Request, response: Response) -> NewsBrowserSessionTicketResponse:
    """签发给桌面端使用的一次性短时授权票据。"""
    token = request.headers.get("x-tabkeep-token")
    ticket = web_sessions.create_ticket(can_manage_background=bool(token and token == storage.get_api_token()))
    response.headers["Cache-Control"] = "no-store"
    return NewsBrowserSessionTicketResponse(ticket=ticket)


@router.post(
    "/browser-session/exchange",
    response_model=NewsBrowserSessionExchangeResponse,
    summary="兑换资讯网页会话",
)
def exchange_browser_session_ticket(
    request: Request,
    response: Response,
    payload: NewsBrowserSessionExchangeRequest,
) -> NewsBrowserSessionExchangeResponse:
    """验证本机来源并把一次性票据兑换为资讯网页 Cookie。"""
    if not is_valid_session_exchange_origin(request):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="资讯网页会话只能从本机页面兑换",
        )
    session = web_sessions.exchange_ticket(payload.ticket)
    if not session:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="授权票据已失效，请从桌面端重新打开资讯入口",
        )
    # 点击扩展通知打开资讯时，不覆盖同一浏览器里仍有效的桌面端授权。
    if web_sessions.can_manage_background(request.cookies.get(NEWS_SESSION_COOKIE)) and not web_sessions.can_manage_background(session):
        _no_store(response)
        return NewsBrowserSessionExchangeResponse(ok=True)
    response.set_cookie(
        key=NEWS_SESSION_COOKIE,
        value=session,
        max_age=web_sessions.SESSION_TTL_SECONDS,
        httponly=True,
        samesite="strict",
        path="/news",
    )
    response.headers["Cache-Control"] = "no-store"
    return NewsBrowserSessionExchangeResponse(ok=True)


@router.get("/background", dependencies=[Depends(require_news_access)])
def news_background_status(request: Request, response: Response) -> NewsBackgroundStatus:
    """资讯页和扩展共用后台处理状态。"""
    _no_store(response)
    allowed = is_auth_disabled() or web_sessions.can_manage_background(request.cookies.get(NEWS_SESSION_COOKIE))
    return NewsBackgroundStatus(**db.background_status(), canManage=allowed)


@router.post("/background", dependencies=[Depends(require_news_access)])
def update_news_background(
    request: Request, response: Response, payload: BackgroundPolicy
) -> NewsBackgroundStatus:
    """只允许桌面端打开的资讯页确认后台处理范围。"""
    if not is_valid_session_exchange_origin(request) or not (
        is_auth_disabled() or web_sessions.can_manage_background(request.cookies.get(NEWS_SESSION_COOKIE))
    ):
        raise HTTPException(403, "请从 TabKeep 桌面端重新打开资讯工作台后修改。")
    db.set_background_policy(payload.mode)
    return news_background_status(request, response)


@router.get(
    "/sources",
    response_model=NewsSourceListResponse,
    dependencies=[Depends(require_news_access)],
    summary="列出资讯订阅源",
)
def list_sources() -> NewsSourceListResponse:
    sources, total, total_unread = db.source_overview()
    return NewsSourceListResponse(
        items=[_source_model(row) for row in sources],
        totalItemCount=total,
        unreadCount=total_unread,
    )


@router.post(
    "/github/star-list",
    response_model=GitHubStarImportResponse,
    dependencies=[Depends(require_news_access)],
    summary="读取当前 GitHub 账号的 Star 仓库",
)
async def import_github_star_list(
    request: GitHubStarImportRequest,
    response: Response,
) -> GitHubStarImportResponse:
    _no_store(response)
    token = (request.token or "").strip()
    if not token:
        try:
            token = provider_credentials.get_provider_secret("github") or ""
        except (OSError, RuntimeError, ValueError) as error:
            raise HTTPException(status_code=503, detail="无法读取本机安全凭据存储") from error
    if not token:
        raise HTTPException(status_code=422, detail="请粘贴 GitHub Token；验证成功后会保存在本机安全凭据库")

    try:
        viewer_login, repositories, truncated = await github_star.list_starred_repositories(token)
    except github_star.GitHubStarError as error:
        raise HTTPException(status_code=error.status_code, detail=str(error)) from error

    credential_saved = request.token is None or not request.token.strip()
    if request.token and request.token.strip():
        try:
            provider_credentials.save_provider_secret("github", token)
            credential_saved = True
        except (OSError, RuntimeError, ValueError):
            credential_saved = False

    active_source_urls = {
        str(source["url"]).casefold()
        for source in await asyncio.to_thread(db.list_sources)
        if bool(source.get("is_active"))
    }
    items = [
        GitHubStarredRepository(
            **repository,
            isSubscribed=f"https://github.com/{repository['fullName']}/releases.atom".casefold() in active_source_urls,
        )
        for repository in repositories
    ]
    return GitHubStarImportResponse(
        viewerLogin=viewer_login,
        items=items,
        truncated=truncated,
        credentialSaved=credential_saved,
    )


@router.get(
    "/github/credentials",
    response_model=GitHubCredentialStatusResponse,
    dependencies=[Depends(require_news_access)],
    summary="读取 GitHub Token 的本机保存状态",
)
def get_github_credential_status(response: Response) -> GitHubCredentialStatusResponse:
    _no_store(response)
    try:
        saved = provider_credentials.provider_secret_is_saved("github")
    except (OSError, RuntimeError, ValueError) as error:
        raise HTTPException(status_code=503, detail="无法读取本机安全凭据存储") from error
    return GitHubCredentialStatusResponse(saved=saved)


@router.delete(
    "/github/credentials",
    response_model=GitHubCredentialDeleteResponse,
    dependencies=[Depends(require_news_access)],
    summary="移除本机保存的 GitHub Token",
)
def delete_github_credential(response: Response) -> GitHubCredentialDeleteResponse:
    _no_store(response)
    try:
        deleted = provider_credentials.delete_provider_secret("github")
    except (OSError, RuntimeError, ValueError) as error:
        raise HTTPException(status_code=503, detail="无法清除本机安全凭据") from error
    return GitHubCredentialDeleteResponse(deleted=deleted)


@router.post(
    "/github/star-list/subscribe",
    response_model=GitHubStarSubscribeResponse,
    dependencies=[Depends(require_news_access)],
    summary="订阅所选 GitHub 仓库的 Releases",
)
async def subscribe_github_starred_repositories(
    request: GitHubStarSubscribeRequest,
    response: Response,
    background_tasks: BackgroundTasks,
    background: bool = False,
) -> GitHubStarSubscribeResponse:
    _no_store(response)
    selected_source_ids: list[str] = []
    already_subscribed = 0

    for full_name in request.repositories:
        source_url = f"https://github.com/{full_name}/releases.atom"
        existing = await asyncio.to_thread(db.get_source_by_url, source_url)
        if existing:
            source_id = str(existing["id"])
            await asyncio.to_thread(db.set_source_type, source_id, "github")
            if bool(existing.get("is_active")) and not bool(existing.get("is_deleted")):
                already_subscribed += 1
                continue
            await asyncio.to_thread(db.restore_source_subscription, source_id)
        else:
            source_id = uuid.uuid4().hex
            await asyncio.to_thread(
                db.create_source,
                source_id,
                source_url,
                full_name,
                _timestamp(),
                "github",
            )
        await asyncio.to_thread(interest.record_subscription_added, source_id)
        selected_source_ids.append(source_id)

    if not selected_source_ids:
        return GitHubStarSubscribeResponse(sources=[], alreadySubscribed=already_subscribed)
    if background:
        sources = []
        for source_id in selected_source_ids:
            row = await asyncio.to_thread(db.get_source, source_id)
            if row is not None:
                sources.append(_source_model(row))
        background_tasks.add_task(collector.refresh_sources, selected_source_ids)
        return GitHubStarSubscribeResponse(
            sources=sources, alreadySubscribed=already_subscribed, syncPending=True,
        )

    refresh_results = await collector.refresh_sources(selected_source_ids)
    sources: list[NewsSource] = []
    new_items = 0
    historical_items = 0
    failed_sources = 0
    for result in refresh_results:
        new_items += int(result.get("newItems", 0))
        historical_items += int(result.get("historicalItems", 0))
        if result.get("error"):
            failed_sources += 1
        source = await asyncio.to_thread(db.get_source, str(result["sourceId"]))
        if source is not None:
            sources.append(_source_model(source))

    return GitHubStarSubscribeResponse(
        sources=sources,
        newItems=new_items,
        historicalItems=historical_items,
        alreadySubscribed=already_subscribed,
        failedSources=failed_sources,
    )


@router.get(
    "/github/activity/{source_id}",
    response_model=GitHubActivityEventListResponse,
    dependencies=[Depends(require_news_access)],
    summary="分页读取仓库累计摘要对应的原始动态",
)
async def list_github_repository_activity_events(
    source_id: str,
    limit: int = Query(default=100, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> GitHubActivityEventListResponse:
    source = await asyncio.to_thread(db.get_source, source_id)
    if source is None or source.get("source_type") != "github":
        raise HTTPException(status_code=404, detail="GitHub 订阅源不存在")
    rows, total = await asyncio.to_thread(
        db.list_github_repository_activity_events,
        source_id,
        limit,
        offset,
    )
    return GitHubActivityEventListResponse(
        sourceId=source_id,
        items=[
            GitHubActivityEvent(
                eventKey=str(row["event_key"]),
                eventType=str(row["event_type"]),
                title=str(row["title"]),
                body=str(row.get("body") or ""),
                url=str(row["url"]) if row.get("url") else None,
                actor=str(row["actor"]) if row.get("actor") else None,
                occurredAt=str(row["occurred_at"]),
            )
            for row in rows
        ],
        total=total,
        limit=limit,
        offset=offset,
    )


@router.get(
    "/github/activity/{source_id}/{local_day}",
    response_model=GitHubActivityEventListResponse,
    dependencies=[Depends(require_news_access)],
    summary="读取 GitHub 每日摘要对应的原始动态",
)
async def list_github_activity_events(
    source_id: str,
    local_day: str,
    limit: int = Query(default=100, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> GitHubActivityEventListResponse:
    try:
        parsed_day = datetime.strptime(local_day, "%Y-%m-%d")
    except ValueError as error:
        raise HTTPException(status_code=400, detail="日期格式应为 YYYY-MM-DD") from error
    if parsed_day.strftime("%Y-%m-%d") != local_day:
        raise HTTPException(status_code=400, detail="日期格式应为 YYYY-MM-DD")

    source = await asyncio.to_thread(db.get_source, source_id)
    if source is None or source.get("source_type") != "github":
        raise HTTPException(status_code=404, detail="GitHub 订阅源不存在")
    fingerprint = await asyncio.to_thread(db.get_github_activity_digest_fingerprint, source_id, local_day)
    if fingerprint is None:
        raise HTTPException(status_code=404, detail="该日期的 GitHub 动态摘要不存在")

    rows, total = await asyncio.to_thread(
        db.list_github_activity_events,
        source_id,
        local_day,
        limit,
        offset,
    )
    return GitHubActivityEventListResponse(
        sourceId=source_id,
        day=local_day,
        items=[
            GitHubActivityEvent(
                eventKey=str(row["event_key"]),
                eventType=str(row["event_type"]),
                title=str(row["title"]),
                body=str(row.get("body") or ""),
                url=str(row["url"]) if row.get("url") else None,
                actor=str(row["actor"]) if row.get("actor") else None,
                occurredAt=str(row["occurred_at"]),
            )
            for row in rows
        ],
        total=total,
        limit=limit,
        offset=offset,
    )


@router.post(
    "/civitai/favorites",
    response_model=CivitaiFavoriteImportResponse,
    dependencies=[Depends(require_news_access)],
    summary="读取当前 Civitai 账号收藏的模型",
)
async def import_civitai_favorites(
    request: CivitaiFavoriteImportRequest,
    response: Response,
) -> CivitaiFavoriteImportResponse:
    _no_store(response)
    token = (request.token or "").strip()
    if not token:
        try:
            token = provider_credentials.get_provider_secret("civitai") or ""
        except (OSError, RuntimeError, ValueError) as error:
            raise HTTPException(status_code=503, detail="无法读取本机安全凭据存储") from error
    if not token:
        raise HTTPException(status_code=422, detail="请粘贴 Civitai API Key；验证成功后会保存在本机安全凭据库")

    try:
        username, models, truncated = await civitai_watch.list_favorite_models(token)
    except civitai_watch.CivitaiError as error:
        raise HTTPException(status_code=error.status_code, detail=str(error)) from error

    credential_saved = request.token is None or not request.token.strip()
    if request.token and request.token.strip():
        try:
            provider_credentials.save_provider_secret("civitai", token)
            credential_saved = True
        except (OSError, RuntimeError, ValueError):
            credential_saved = False

    active_urls = {
        str(source["url"]).casefold()
        for source in await asyncio.to_thread(db.list_sources)
        if str(source.get("source_type") or "") == "civitai" and bool(source.get("is_active"))
    }
    items = [
        CivitaiFavoriteModel(
            **model,
            isSubscribed=model["url"].casefold() in active_urls,
        )
        for model in models
    ]
    return CivitaiFavoriteImportResponse(
        username=username,
        items=items,
        truncated=truncated,
        credentialSaved=credential_saved,
    )


@router.get(
    "/civitai/credentials",
    response_model=CivitaiCredentialStatusResponse,
    dependencies=[Depends(require_news_access)],
    summary="读取 Civitai API Key 的本机保存状态",
)
def get_civitai_credential_status(response: Response) -> CivitaiCredentialStatusResponse:
    _no_store(response)
    try:
        saved = provider_credentials.provider_secret_is_saved("civitai")
    except (OSError, RuntimeError, ValueError) as error:
        raise HTTPException(status_code=503, detail="无法读取本机安全凭据存储") from error
    return CivitaiCredentialStatusResponse(saved=saved)


@router.delete(
    "/civitai/credentials",
    response_model=CivitaiCredentialDeleteResponse,
    dependencies=[Depends(require_news_access)],
    summary="移除本机保存的 Civitai API Key",
)
def delete_civitai_credential(response: Response) -> CivitaiCredentialDeleteResponse:
    _no_store(response)
    try:
        deleted = provider_credentials.delete_provider_secret("civitai")
    except (OSError, RuntimeError, ValueError) as error:
        raise HTTPException(status_code=503, detail="无法清除本机安全凭据") from error
    return CivitaiCredentialDeleteResponse(deleted=deleted)


@router.post(
    "/civitai/favorites/subscribe",
    response_model=CivitaiFavoriteSubscribeResponse,
    dependencies=[Depends(require_news_access)],
    summary="订阅所选 Civitai 模型的新版本",
)
async def subscribe_civitai_favorite_models(
    request: CivitaiFavoriteSubscribeRequest,
    response: Response,
) -> CivitaiFavoriteSubscribeResponse:
    _no_store(response)
    try:
        models = await civitai_watch.get_models_by_ids(request.modelIds)
    except civitai_watch.CivitaiError as error:
        raise HTTPException(status_code=error.status_code, detail=str(error)) from error

    model_by_id = {model["id"]: model for model in models}
    if any(model_id not in model_by_id for model_id in request.modelIds):
        raise HTTPException(status_code=422, detail="部分 Civitai 模型已不可访问，请重新导入收藏列表")
    selected_models = [model_by_id[model_id] for model_id in request.modelIds]
    if any(not model["isAvailable"] for model in selected_models):
        raise HTTPException(status_code=422, detail="部分 Civitai 模型已归档或下架，请取消选择后重试")

    sources_by_id: dict[str, NewsSource] = {}
    already_subscribed = 0
    models_to_seed: list[tuple[str, civitai_watch.Model]] = []
    for model in selected_models:
        source_url = model["url"]
        existing = await asyncio.to_thread(db.get_source_by_url, source_url)
        if (
            existing
            and str(existing.get("source_type") or "") == "civitai"
            and bool(existing.get("is_active"))
            and not bool(existing.get("is_deleted"))
        ):
            already_subscribed += 1
            source_id = str(existing["id"])
            subscription = await asyncio.to_thread(db.get_civitai_subscription, source_id)
            if subscription is None:
                subscribed_at = str(existing.get("created_at") or _timestamp())
                latest_published_at, latest_version_id = civitai_watch.latest_version_mark(model)
                await asyncio.to_thread(
                    db.save_civitai_subscription,
                    source_id,
                    model["id"],
                    subscribed_at,
                    latest_published_at or subscribed_at,
                    latest_version_id,
                )
                await asyncio.to_thread(
                    db.complete_fetch,
                    source_id,
                    model["name"],
                    None,
                    None,
                    _timestamp(),
                    [],
                    (latest_published_at or subscribed_at, latest_version_id),
                )
                models_to_seed.append((source_id, model))
            elif not bool(subscription.get("history_loaded")):
                models_to_seed.append((source_id, model))
            row = await asyncio.to_thread(db.get_source, source_id)
            if row is not None:
                sources_by_id[source_id] = _source_model(row)
            continue

        source_id = str(existing["id"]) if existing else uuid.uuid4().hex
        subscribed_at = _timestamp()
        latest_published_at, latest_version_id = civitai_watch.latest_version_mark(model)
        watermark = latest_published_at or subscribed_at
        if existing:
            await asyncio.to_thread(db.set_source_type, source_id, "civitai")
            if bool(existing.get("is_deleted")) or not bool(existing.get("is_active")):
                await asyncio.to_thread(db.restore_source_subscription, source_id)
        else:
            await asyncio.to_thread(
                db.create_source,
                source_id,
                source_url,
                model["name"],
                subscribed_at,
                "civitai",
            )
        await asyncio.to_thread(
            db.save_civitai_subscription,
            source_id,
            model["id"],
            subscribed_at,
            watermark,
            latest_version_id,
        )
        await asyncio.to_thread(
            db.complete_fetch,
            source_id,
            model["name"],
            None,
            None,
            subscribed_at,
            [],
            (watermark, latest_version_id),
        )
        await asyncio.to_thread(interest.record_subscription_added, source_id)
        models_to_seed.append((source_id, model))
        row = await asyncio.to_thread(db.get_source, source_id)
        if row is not None:
            sources_by_id[source_id] = _source_model(row)

    seed_semaphore = asyncio.Semaphore(4)

    async def seed_history(source_id: str, model: civitai_watch.Model) -> collector.RefreshResult:
        async with seed_semaphore:
            return await collector.seed_civitai_history(source_id, model)

    seed_results = await asyncio.gather(
        *(seed_history(source_id, model) for source_id, model in models_to_seed)
    )
    historical_items = sum(int(result.get("historicalItems", 0)) for result in seed_results)
    new_items = sum(int(result.get("newItems", 0)) for result in seed_results)
    for source_id, _ in models_to_seed:
        row = await asyncio.to_thread(db.get_source, source_id)
        if row is not None:
            sources_by_id[source_id] = _source_model(row)

    return CivitaiFavoriteSubscribeResponse(
        sources=list(sources_by_id.values()),
        newItems=new_items,
        alreadySubscribed=already_subscribed,
        historicalItems=historical_items,
    )


@router.get("/interests/outcomes", dependencies=[Depends(require_news_access)])
def recommendation_outcomes(response: Response, days: int = Query(7, ge=1, le=90),
                            surface: Literal["daily", "feed", "all"] = "all"):
    from services.news.outcomes import report
    _no_store(response)
    return report(days, surface)


@router.post(
    "/interests/events",
    response_model=InterestEventsResponse,
    dependencies=[Depends(require_news_access)],
    summary="记录资讯阅读和反馈行为",
)
def record_interest_events(payload: InterestEventsRequest) -> InterestEventsResponse:
    accepted = interest.record_reader_events(
        [
            {
                "event_key": event.eventKey,
                "event_type": event.eventType,
                "item_id": event.itemId,
                "surface": event.surface,
                "topic_key": event.topic if event.surface else None,
            }
            for event in payload.events
        ]
    )
    return InterestEventsResponse(accepted=accepted)


@router.post(
    "/interests/history-visits",
    response_model=InterestEventsResponse,
    dependencies=[Depends(require_news_access)],
    summary="记录扩展同步的浏览器访问事件",
)
def record_browser_history_visits(
    payload: BrowserHistoryVisitsRequest,
    response: Response,
) -> InterestEventsResponse:
    _no_store(response)
    accepted = interest.record_extension_history_visits(
        [
            {
                "client_id": visit.clientId,
                "browser": visit.browser,
                "visit_id": visit.visitId,
                "url": visit.url,
                "title": visit.title,
                "visited_at": visit.visitedAt.isoformat(),
                "transition": visit.transition,
            }
            for visit in payload.visits
        ]
    )
    return InterestEventsResponse(accepted=accepted)


@router.get(
    "/interests/browser-profiles",
    response_model=BrowserHistoryProfilesResponse,
    dependencies=[Depends(require_news_access)],
    summary="列出可导入的本机浏览器配置文件",
)
def list_browser_history_profiles(response: Response) -> BrowserHistoryProfilesResponse:
    _no_store(response)
    return BrowserHistoryProfilesResponse(items=browser_history.list_profiles())


@router.post(
    "/interests/browser-import",
    response_model=BrowserHistoryImportResponse,
    dependencies=[Depends(require_news_access)],
    summary="导入用户选择的浏览器历史范围",
)
def import_browser_history(
    payload: BrowserHistoryImportRequest,
    response: Response,
    background_tasks: BackgroundTasks,
) -> BrowserHistoryImportResponse:
    _no_store(response)
    try:
        result = interest.start_browser_history_import(
            payload.profileId,
            payload.rangeStart,
            payload.rangeEnd,
        )
    except FileNotFoundError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    except RuntimeError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    background_tasks.add_task(
        interest.run_browser_history_import,
        str(result["batchId"]),
        payload.profileId,
        payload.rangeStart,
        payload.rangeEnd,
    )
    return BrowserHistoryImportResponse(**result)


@router.get(
    "/interests/browser-import/{batch_id}",
    response_model=BrowserHistoryImportResponse,
    dependencies=[Depends(require_news_access)],
    summary="读取浏览器历史导入进度",
)
def get_browser_history_import_status(batch_id: str, response: Response) -> BrowserHistoryImportResponse:
    _no_store(response)
    result = interest.get_browser_history_import(batch_id)
    if result is None:
        raise HTTPException(status_code=404, detail="浏览器历史导入批次不存在")
    return BrowserHistoryImportResponse(**result)


@router.delete(
    "/interests/browser-import/{batch_id}",
    response_model=BrowserHistoryImportResponse,
    dependencies=[Depends(require_news_access)],
    summary="取消浏览器历史导入",
)
def cancel_browser_history_import(batch_id: str, response: Response) -> BrowserHistoryImportResponse:
    _no_store(response)
    result = interest.cancel_browser_history_import(batch_id)
    if result is None:
        raise HTTPException(status_code=404, detail="浏览器历史导入批次不存在")
    return BrowserHistoryImportResponse(**result)


@router.get("/interests/preferences", dependencies=[Depends(require_news_access)])
def get_interest_preferences(request: Request, response: Response) -> InterestPreferencesResponse:
    _no_store(response)
    topics = interest.current_profile()["topics"]
    return InterestPreferencesResponse(
        topics=[t for t in topics if not t.get("examples")], preferences=db.interest_preferences(),
        clusters=[t for t in topics if t.get("examples")],
        analysisEnabled=automation.models_ready() and db.background_policy() != "off",
        canAnalyze=is_auth_disabled() or web_sessions.can_manage_background(request.cookies.get(NEWS_SESSION_COOKIE)),
    )


@router.post("/interests/preferences", dependencies=[Depends(require_news_access)])
def update_interest_preferences(payload: InterestPreference, request: Request, response: Response) -> InterestPreferencesResponse:
    _no_store(response)
    value = payload.value.strip()
    if payload.kind == "topic":
        value = value.casefold()
        if payload.action == "reduce" or len(value) > 64 or not any(c.isalnum() for c in value):
            raise HTTPException(status_code=422, detail="请填写有效话题，最多 64 个字符")
    elif payload.kind == "author":
        if payload.action not in {"block", "reset"} or not value:
            raise HTTPException(422, "请填写作者名")
    elif payload.action not in {"reduce", "block", "reset"} or not value:
        raise HTTPException(status_code=422, detail="无效的来源偏好")
    elif payload.action != "reset" and not db.get_source(value):
        raise HTTPException(status_code=404, detail="来源已移除")
    db.set_interest_preference(payload.kind, value, payload.action)
    return get_interest_preferences(request, response)


@router.post("/interests/analyze", dependencies=[Depends(require_news_access)])
async def analyze_interests(request: Request, response: Response) -> InterestPreferencesResponse:
    if not is_valid_session_exchange_origin(request) or not (
        is_auth_disabled() or web_sessions.can_manage_background(request.cookies.get(NEWS_SESSION_COOKIE))
    ):
        raise HTTPException(403, "请从桌面端打开资讯工作台后分析。")
    if not automation.models_ready() or db.background_policy() == "off":
        raise HTTPException(409, "请启用主模型并恢复资讯后台处理。")
    try:
        await asyncio.wait_for(clusters.refresh(manual=True), timeout=120)
    except Exception as exc:
        raise HTTPException(502, "暂时无法分析兴趣，已保留原有推荐。") from exc
    return await asyncio.to_thread(get_interest_preferences, request, response)


@router.get(
    "/interests/profile",
    response_model=InterestProfileResponse,
    dependencies=[Depends(require_news_access)],
    summary="读取本地兴趣画像",
)
def get_interest_profile(response: Response) -> InterestProfileResponse:
    _no_store(response)
    profile = interest.latest_profile()
    return InterestProfileResponse(
        profile=InterestProfile(**interest.with_clusters(profile)) if profile else None,
        eventCount=db.count_interest_events(),
    )


@router.post(
    "/interests/profile/rebuild",
    response_model=InterestProfileRebuildResponse,
    dependencies=[Depends(require_news_access)],
    summary="重新计算本地兴趣画像",
)
async def rebuild_interest_profile(response: Response) -> InterestProfileRebuildResponse:
    _no_store(response)
    profile = await asyncio.to_thread(interest.rebuild_profile)
    return InterestProfileRebuildResponse(profile=InterestProfile(**interest.with_clusters(profile)))


@router.post(
    "/interests/suggestions",
    response_model=InterestSuggestionGenerateResponse,
    dependencies=[Depends(require_news_access)],
    summary="根据本地兴趣生成小黑盒话题建议",
)
async def generate_interest_suggestions(
    payload: InterestSuggestionGenerateRequest,
    response: Response,
) -> InterestSuggestionGenerateResponse:
    _no_store(response)
    model_config = storage.get_model_config() if payload.useModel else None
    if payload.useModel and model_config is None:
        raise HTTPException(status_code=409, detail="请先在 TabKeep 设置中配置模型")
    try:
        topic_rows = await xiaoheihe_auth.auth_service.list_topics()
    except Exception as error:
        raise _auth_http_error(error) from error
    subscribed_topic_ids: set[str] = set()
    for source in await asyncio.to_thread(db.list_sources):
        if str(source.get("source_type")) != "xiaoheihe" or not bool(source.get("is_active")):
            continue
        try:
            section, _platform = xiaoheihe.source_config(str(source["url"]))
            if section == "topic":
                subscribed_topic_ids.add(xiaoheihe.topic_id_from_source_url(str(source["url"])))
        except ValueError:
            continue
    candidates = [
        {"id": str(topic["id"]), "name": str(topic["name"]), "group": str(topic.get("group", ""))}
        for topic in topic_rows
        if str(topic["id"]) not in subscribed_topic_ids
    ]
    try:
        result = await interest.generate_topic_suggestions(candidates, payload.useModel, model_config)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    except Exception as error:
        raise HTTPException(status_code=502, detail="生成话题建议失败，请稍后重试") from error
    return InterestSuggestionGenerateResponse(
        profile=InterestProfile(**result["profile"]),
        algorithm=str(result["algorithm"]),
        suggestions=result["suggestions"],
    )


@router.post(
    "/interests/suggestions/{suggestion_id}/decision",
    response_model=InterestSuggestionDecisionResponse,
    dependencies=[Depends(require_news_access)],
    summary="接受或忽略话题建议",
)
async def decide_interest_suggestion(
    suggestion_id: str,
    payload: InterestSuggestionDecisionRequest,
    response: Response,
) -> InterestSuggestionDecisionResponse:
    _no_store(response)
    suggestion = db.get_topic_suggestion(suggestion_id)
    if suggestion is None:
        raise HTTPException(status_code=404, detail="话题建议不存在")
    if str(suggestion["status"]) != "pending":
        raise HTTPException(status_code=409, detail="这个话题建议已经处理")
    if payload.action == "dismiss":
        if not db.decide_topic_suggestion(suggestion_id, "dismissed", _timestamp()):
            raise HTTPException(status_code=409, detail="这个话题建议已经处理")
        interest.record_suggestion_event("suggestion_dismissed", suggestion)
        return InterestSuggestionDecisionResponse(ok=True)

    try:
        topics = await xiaoheihe_auth.auth_service.list_topics()
    except Exception as error:
        raise _auth_http_error(error) from error
    topic_id = str(suggestion["platform_topic_id"])
    topic = next((item for item in topics if str(item["id"]) == topic_id), None)
    if topic is None:
        raise HTTPException(status_code=409, detail="话题目录已更新，请重新生成建议")
    source_url = xiaoheihe.build_topic_source_url(topic_id)
    existing = await asyncio.to_thread(db.get_source_by_url, source_url)
    added_subscription = False
    if existing and bool(existing["is_active"]) and not bool(existing.get("is_deleted")):
        source_id = str(existing["id"])
        new_items = 0
    elif existing:
        source_id = str(existing["id"])
        added_subscription = True
        await asyncio.to_thread(db.restore_source_subscription, source_id)
        result = await collector.refresh_source(source_id)
        new_items = int(result["newItems"])
    else:
        source_id = uuid.uuid4().hex
        title = " · ".join(part for part in (str(topic.get("group", "")), str(topic["name"])) if part)
        added_subscription = True
        await asyncio.to_thread(
            db.create_source,
            source_id,
            source_url,
            f"小黑盒 · {title}",
            _timestamp(),
            "xiaoheihe",
        )
        result = await collector.refresh_source(source_id)
        new_items = int(result["newItems"])
    if added_subscription:
        interest.record_subscription_added(source_id)
    if not db.decide_topic_suggestion(suggestion_id, "accepted", _timestamp(), source_id):
        raise HTTPException(status_code=409, detail="这个话题建议已经处理")
    interest.record_suggestion_event("suggestion_accepted", suggestion, source_id)
    source_row = await asyncio.to_thread(db.get_source, source_id)
    return InterestSuggestionDecisionResponse(
        ok=True,
        source=_source_model(source_row) if source_row else None,
        newItems=new_items,
    )


@router.delete(
    "/interests/data",
    response_model=InterestDataClearResponse,
    dependencies=[Depends(require_news_access)],
    summary="清除本地兴趣事件和画像",
)
def clear_interest_data(response: Response) -> InterestDataClearResponse:
    _no_store(response)
    counts = db.clear_interest_data()
    return InterestDataClearResponse(ok=True, **counts)


@router.get(
    "/assets/{file_name}",
    dependencies=[Depends(require_news_access)],
    summary="读取本地缓存的资讯图片",
)
async def get_asset(file_name: str) -> FileResponse:
    """只提供资讯缓存目录中的受限图片资源。"""
    path = await asyncio.to_thread(images.accessed_asset, file_name)
    if path is None:
        path = await images.restore_asset(file_name)
    if path is None:
        raise HTTPException(status_code=404, detail="资讯图片不存在")
    return FileResponse(
        path,
        headers={
            "Cache-Control": "private, max-age=31536000, immutable",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("/tracking/search", dependencies=[Depends(require_news_access)])
async def search_tracking(platform: Literal["steam", "huggingface"],
                          q: str = Query(min_length=1, max_length=100)):
    if not q.strip():
        raise HTTPException(422, "请输入搜索词。")
    try:
        return await tracking.search(platform, q.strip(), collector._read_response_content)
    except Exception as exc:
        raise HTTPException(502, "平台搜索暂时不可用，请稍后重试或直接粘贴链接。") from exc


@router.post(
    "/sources",
    response_model=NewsSourceMutationResponse,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(require_news_access)],
    summary="添加资讯订阅源并立即采集",
)
async def create_source(request: NewsSourceCreateRequest) -> NewsSourceMutationResponse:
    try:
        tracked = tracking.subscription(request.url) or forums.subscription(request.url)
        forum_name = parse_forum_name(request.url)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    if forum_name:
        source_type = "tieba"
    elif xiaoheihe.is_xiaoheihe_url(request.url):
        source_type = "xiaoheihe"
    else:
        source_type = "rss"
    if source_type == "xiaoheihe":
        try:
            source_url = xiaoheihe.build_source_url(
                request.xiaoheiheSection,
                request.xiaoheihePlatform,
            )
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
    else:
        source_url = request.url
    if tracked:
        source_type, source_url, _ = tracked
    existing = await asyncio.to_thread(db.get_source_by_url, source_url)
    if existing and bool(existing["is_active"]) and not bool(existing.get("is_deleted")):
        raise HTTPException(status_code=409, detail="这个订阅地址已经添加")
    added_subscription = False
    if existing:
        source_id = str(existing["id"])
        added_subscription = True
        await asyncio.to_thread(db.restore_source_subscription, source_id)
        if tracked and existing["source_type"] != source_type:
            await asyncio.to_thread(db.set_source_type, source_id, source_type)
    else:
        source_id = uuid.uuid4().hex
        added_subscription = True
        source_title = (
            (tracked[2] if tracked else None)
            or forum_name
            or (
                xiaoheihe.source_title(request.xiaoheiheSection, request.xiaoheihePlatform)
                if source_type == "xiaoheihe"
                else None
            )
            or urlsplit(source_url).hostname
            or source_url
        )
        await asyncio.to_thread(
            db.create_source,
            source_id,
            source_url,
            source_title,
            _timestamp(),
            source_type,
        )
    if added_subscription:
        await asyncio.to_thread(interest.record_subscription_added, source_id)
    result = await collector.refresh_source(source_id)
    source = await asyncio.to_thread(db.get_source, source_id)
    if source is None:
        raise HTTPException(status_code=500, detail="订阅源保存失败")
    return NewsSourceMutationResponse(
        source=_source_model(source),
        newItems=result["newItems"],
        historicalItems=int(result.get("historicalItems", 0)),
        notModified=result["notModified"],
    )


@router.delete(
    "/sources/{source_id}",
    response_model=NewsSourceDeleteResponse,
    dependencies=[Depends(require_news_access)],
    summary="取消资讯订阅",
)
def delete_source(source_id: str) -> NewsSourceDeleteResponse:
    source = db.get_source(source_id)
    if source is None:
        raise HTTPException(status_code=404, detail="订阅源不存在")
    db.delete_source_subscription(source_id)
    return NewsSourceDeleteResponse(ok=True)


@router.post(
    "/sources/{source_id}/refresh",
    response_model=NewsSourceMutationResponse,
    dependencies=[Depends(require_news_access)],
    summary="立即刷新一个订阅源",
)
async def refresh_source(source_id: str) -> NewsSourceMutationResponse:
    source = await asyncio.to_thread(db.get_source, source_id)
    if source is None or bool(source.get("is_deleted")):
        raise HTTPException(status_code=404, detail="订阅源不存在")
    if not bool(source["is_active"]):
        raise HTTPException(status_code=409, detail="该订阅源已停用")
    result = await collector.refresh_source(source_id)
    updated_source = await asyncio.to_thread(db.get_source, source_id)
    if updated_source is None:
        raise HTTPException(status_code=404, detail="订阅源不存在")
    return NewsSourceMutationResponse(
        source=_source_model(updated_source),
        newItems=result["newItems"],
        historicalItems=int(result.get("historicalItems", 0)),
        notModified=result["notModified"],
    )


@router.post(
    "/refresh",
    response_model=NewsRefreshAllResponse,
    dependencies=[Depends(require_news_access)],
    summary="立即刷新所有启用的订阅源",
)
async def refresh_all_sources(
    source_types: list[Literal["github", "civitai", "huggingface", "steam"]] | None = Query(default=None, alias="sourceType"),
) -> NewsRefreshAllResponse:
    return await _refresh_subscriptions(set(source_types) if source_types is not None else None)


@router.post("/sources/schedule", dependencies=[Depends(require_news_access)])
def schedule_sources(body: NewsScheduleRequest) -> NewsScheduleResponse:
    try:
        return NewsScheduleResponse(updated=db.update_source_schedule(body.sourceIds, body.paused, body.minutes))
    except ValueError as error:
        raise HTTPException(409, detail=str(error)) from error


@router.post("/sources/retry", dependencies=[Depends(require_news_access)])
async def retry_sources(body: NewsSourceBatch) -> NewsRefreshAllResponse:
    return await _refresh_subscriptions(failed_ids=set(body.sourceIds))


async def _refresh_subscriptions(
    selected_types: set[str] | None = None, failed_ids: set[str] | None = None,
) -> NewsRefreshAllResponse:
    sources = await asyncio.to_thread(db.list_sources)
    source_ids = [
        str(row["id"])
        for row in sources
        if bool(row["is_active"]) and not row.get("refresh_paused")
        and (failed_ids is None or (
            str(row["id"]) in failed_ids and row.get("last_error") and row["source_type"] != "web_monitor"
        ))
        and (selected_types is None or str(row.get("source_type") or "rss") in selected_types)
    ]
    results = await collector.refresh_sources(source_ids)
    return NewsRefreshAllResponse(
        items=[_refresh_model(result) for result in results],
        newItems=sum(result["newItems"] for result in results),
        historicalItems=sum(int(result.get("historicalItems", 0)) for result in results),
    )


@router.post("/monitors/{sid}/recheck", dependencies=[Depends(require_news_access)])
def recheck_monitor(sid: str, request: MonitorRecheckRequest) -> MonitorRecheckResponse:
    return MonitorRecheckResponse(**monitors.recheck(sid, request.ids))


@router.post("/local-search", dependencies=[Depends(require_api_token)])
def local_search(q: str = Body(embed=True, max_length=120)):
    if not q.strip():
        return []
    rows, _ = db.search_items(q, None, 20, 0)
    return [{"title": row["title"], "url": row["url"], "source": row["source_title"]}
            for row in rows if row.get("url")]


@router.get("/charts", dependencies=[Depends(require_news_access)])
def list_charts():
    return [{"id": key, "title": config[0]} for key, config in hot_board.PLATFORMS.items()]


@router.get("/charts/{platform}", dependencies=[Depends(require_news_access)])
async def get_chart(platform: str, refresh: bool = False, day: date | None = None):
    if platform not in hot_board.PLATFORMS:
        raise HTTPException(404, "没有此榜单")
    chart = (await asyncio.to_thread(board_store.snapshot, platform, day.isoformat())
             if day else await hot_board.chart(platform, refresh))
    return await asyncio.to_thread(board_store.present, platform, chart)


@router.post("/charts/{platform}/{item_id}/read-later", dependencies=[Depends(require_news_access)])
def save_chart_item(platform: str, item_id: str):
    return board_store.save("later", hot_board.lookup(platform, item_id))


@router.get("/shelf/{kind}", dependencies=[Depends(require_news_access)])
def news_shelf(kind: Literal["later", "favorites"], response: Response) -> list[NewsShelfEntry]:
    _no_store(response)
    rows = board_store.shelf(kind)
    urls = db.shelf_content_urls([row["url"] for row in rows])
    return [NewsShelfEntry(**row, hasContent=row["url"] in urls) for row in rows]


@router.post("/shelf/article", dependencies=[Depends(require_news_access)])
def shelf_article(body: NewsShelfArticleRequest, response: Response) -> NewsResumeResponse:
    """仅回读已加入相应清单的本地正文，不请求外部地址。"""
    _no_store(response)
    if not any(row["url"] == body.url for row in board_store.shelf(body.kind)):
        return NewsResumeResponse(item=None)
    rows, _, _ = db.list_item_page(None, 1, 0, shelf_url=body.url)
    return NewsResumeResponse(item=_item_model(rows[0]) if rows else None)


@router.post("/shelf/{kind}", dependencies=[Depends(require_news_access)])
def save_to_news_shelf(kind: Literal["later", "favorites"], item_id: str = Body(embed=True),
                       platform: str | None = Body(None, embed=True)):
    return board_store.save(kind, hot_board.lookup(platform, item_id) if platform else db.get_item(item_id))


@router.delete("/shelf/{kind}", dependencies=[Depends(require_news_access)])
def remove_from_news_shelf(kind: Literal["later", "favorites"], url: str = Body(embed=True)):
    return board_store.remove(kind, url)


@router.get("/daily/item/{item_id}", dependencies=[Depends(require_news_access)])
def daily_article(item_id: str, response: Response) -> NewsResumeResponse:
    _no_store(response)
    rows, _, _ = db.list_item_page(None, 1, 0, item_id=item_id)
    return NewsResumeResponse(item=_item_model(rows[0]) if rows else None)


def _enrichment_fields(row: dict[str, object], *, polling: bool = False) -> dict[str, object]:
    status = row.get("agent_status")
    if status not in {"pending", "waiting_model", "processing", "retry", "completed", "failed", "superseded", "skipped"}:
        status = None
    fields = {"id": str(row["id"]), "agentStatus": status}
    if polling and status != "completed":
        return fields
    highlights = row.get("agent_highlights")
    return {
        **fields,
        "translatedTitle": row.get("translated_title") or None,
        "translatedContent": row.get("translated_content"),
        "agentSummary": row.get("agent_summary") or None,
        "agentHighlights": [str(value) for value in highlights] if isinstance(highlights, list) else [],
    }


def _item_model(row: dict[str, object]) -> NewsItem:
    return NewsItem(
        **_enrichment_fields(row),
        isRead=bool(row.get("is_read")),
        readingProgress=float(row.get("reading_progress") or 0),
        sourceId=str(row["source_id"]),
        sourceType=row.get("source_type"),
        sourceTitle=str(row["source_title"]),
        title=str(row["title"]),
        url=str(row["url"]) if row.get("url") else None,
        content=str(row["content"]),
        imageUrl=images.asset_url(str(row["image_asset"])) if row.get("image_asset") else None,
        sourceIconUrl=(
            images.asset_url(str(row["source_icon_asset"]))
            if row.get("source_icon_asset")
            else None
        ),
        author=str(row["author"]) if row.get("author") else None,
        publishedAt=str(row["published_at"]) if row.get("published_at") else None,
        fetchedAt=str(row["fetched_at"]),
        isHistorical=bool(row.get("is_historical")),
        recommendationReason=(
            str(row["recommendation_reason"])
            if row.get("recommendation_reason")
            else None
        ),
        recommendationTopic=row.get("recommendation_topic"),
        relatedSources=row.get("related_sources", []),
        githubActivityDay=(
            str(row["github_activity_day"]) if row.get("github_activity_day") else None
        ),
        githubActivityRepositoryDigest=bool(row.get("github_activity_repository_digest")),
        githubActivityEventCount=int(row.get("github_activity_event_count") or 0),
        userFeedback=(
            str(row["user_feedback"])
            if row.get("user_feedback") in {"like", "not_interested"}
            else None
        ),
    )


def _item_filter(query: str, date_from: date | None, date_to: date | None) -> db.ItemFilter:
    if date_from and date_to and date_from > date_to:
        raise HTTPException(422, "开始日期不能晚于结束日期")
    return db.ItemFilter(query.strip(), date_from, date_to)


@router.post("/mark-read", dependencies=[Depends(require_news_access)])
def mark_read(body: NewsMarkReadRequest, response: Response) -> NewsMarkReadResponse:
    _no_store(response)
    filters = _item_filter(body.q, body.dateFrom, body.dateTo)
    marked, token = db.mark_items_read(body.sourceId, body.sourceTypes, body.monitorScope, filters)
    return NewsMarkReadResponse(
        markedCount=marked, undoToken=token, undoSeconds=db.MARK_READ_UNDO_SECONDS if token else 0,
    )


@router.post("/mark-read/undo", dependencies=[Depends(require_news_access)])
def undo_mark_read(body: NewsMarkReadUndoRequest, response: Response) -> NewsMarkReadUndoResponse:
    _no_store(response)
    count = db.undo_mark_read(body.undoToken)
    if count is None:
        raise HTTPException(409, "该操作已撤销或已超过撤销时间")
    return NewsMarkReadUndoResponse(restoredCount=count)


@router.get("/reader-preferences", dependencies=[Depends(require_news_access)])
def reader_preferences(response: Response) -> NewsReaderPreferences:
    _no_store(response)
    return NewsReaderPreferences(**storage.get_news_reader_preferences())


@router.put("/reader-preferences", dependencies=[Depends(require_news_access)])
def save_reader_preferences(body: NewsReaderPreferences, response: Response) -> NewsReaderPreferences:
    _no_store(response)
    storage.save_news_reader_preferences(body.model_dump())
    return body


@router.put("/reading-progress/{item_id}", dependencies=[Depends(require_news_access)])
def save_reading_progress(
    item_id: str, body: NewsReadingProgressRequest, response: Response,
) -> NewsReadingProgressResponse:
    _no_store(response)
    is_read = db.save_reading_progress(item_id, body.progress, body.markRead)
    if is_read is None:
        raise HTTPException(status_code=404, detail="资讯不存在或已删除")
    return NewsReadingProgressResponse(isRead=is_read, readingProgress=body.progress)


@router.get("/reading-progress", dependencies=[Depends(require_news_access)])
def resume_reading(response: Response) -> NewsResumeResponse:
    _no_store(response)
    rows, _, _ = db.list_item_page(None, 1, 0, resume=True)
    return NewsResumeResponse(item=_item_model(rows[0]) if rows else None)


@router.get(
    "/items",
    response_model=NewsItemListResponse,
    dependencies=[Depends(require_news_access)],
    summary="读取已采集的资讯条目",
)
async def read_items(options: Annotated[NewsItemListQuery, Query()], response: Response) -> NewsItemListResponse:
    _no_store(response)
    return await list_items(**options.model_dump())


@router.post("/items/processing", dependencies=[Depends(require_news_access)], response_model_exclude_unset=True)
def item_processing(body: NewsItemProcessingRequest, response: Response) -> list[NewsItemProcessingUpdate]:
    """按条目返回摘要状态和刚完成的内容，不改变列表顺序或阅读状态。"""
    _no_store(response)
    updates = []
    for row in db.item_processing_updates(body.ids):
        fields = _enrichment_fields(row, polling=True)
        if row.get("fetched_at") is not None:
            fields.update(content=row["content"], fetchedAt=row["fetched_at"])
        updates.append(NewsItemProcessingUpdate(**fields))
    return updates


@router.post("/items/search", dependencies=[Depends(require_news_access)])
async def search_reader_items(
    options: Annotated[NewsItemListQuery, Query()], body: NewsItemSearchRequest, response: Response,
) -> NewsItemListResponse:
    """将检索词放在请求体中，避免把用户输入写入服务访问日志。"""
    _no_store(response)
    return await list_items(**options.model_dump(), query=body.q)


async def list_items(
    source_id: str | None = None,
    source_types: list[NewsSourceType] | None = None,
    view: Literal["latest", "recommended"] = "latest",
    snapshot: str | None = None,
    limit: int = 50,
    offset: int = 0,
    monitor_scope: Literal["current", "stopped"] | None = None,
    unread_only: bool = False,
    read_only: bool = False,
    date_from: date | None = None,
    date_to: date | None = None,
    query: str = "",
) -> NewsItemListResponse:
    if read_only and unread_only:
        raise HTTPException(422, "不能同时只看已读和只看未读")
    filters = _item_filter(query, date_from, date_to)
    selected_source_types = list(dict.fromkeys(source_types or [])) or None
    if view == "recommended":
        result = await interest.recommended_items(
            source_id, limit, offset, selected_source_types, snapshot,
            unread_only=unread_only, read_only=read_only, filters=filters,
        )
        rows = result["items"]
        total = int(result["total"])
        unread_count = int(result["unread_count"])
        recommendation_state = str(result["recommendation_state"])
    else:
        rows, total, unread_count = await asyncio.to_thread(
            db.list_item_page, source_id, limit, offset, source_types=selected_source_types,
            unread_only=unread_only, read_only=read_only, filters=filters, monitor_scope=monitor_scope,
        )
        recommendation_state = "not_applicable"
    return NewsItemListResponse(
        items=[_item_model(row) for row in rows],
        unreadCount=unread_count,
        total=total,
        limit=limit,
        offset=offset,
        view=view,
        recommendationState=recommendation_state,
        snapshot=result.get("snapshot") if view == "recommended" else None,
    )


@router.get(
    "/reading-history",
    response_model=NewsReadingHistoryResponse,
    dependencies=[Depends(require_news_access)],
    summary="读取点击过原文的资讯记录",
)
def list_reading_history(
    response: Response,
    limit: int = Query(default=50, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
) -> NewsReadingHistoryResponse:
    _no_store(response)
    rows, total = db.list_reading_history(limit, offset)
    items = [
        NewsReadingHistoryItem(
            **_item_model(row).model_dump(),
            lastOpenedAt=str(row["last_opened_at"]),
            openCount=int(row["open_count"]),
        )
        for row in rows
    ]
    return NewsReadingHistoryResponse(items=items, total=total, limit=limit, offset=offset)


@router.post(
    "/topic-search",
    response_model=TopicSearchResponse,
    dependencies=[Depends(require_news_access)],
    summary="并行搜索本地资讯和公开平台",
)
async def search_topic(request: TopicSearchRequest, response: Response) -> TopicSearchResponse:
    _no_store(response)
    try:
        result = await topic_search.search_topics(
            query=request.query,
            providers=request.providers,
            time_range=request.timeRange,
            cursor_value=request.cursor,
            **({"douyin_existing_page": True} if request.douyinExistingPage else {}),
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return TopicSearchResponse(**result)


@router.post(
    "/topic-search/douyin-page-comments",
    response_model=DouyinPageCommentsResponse,
    dependencies=[Depends(require_news_access)],
    summary="读取已打开的抖音视频页面中可见的评论",
)
async def read_douyin_page_comments(
    request: DouyinPageCommentsRequest, response: Response,
) -> DouyinPageCommentsResponse:
    _no_store(response)
    return DouyinPageCommentsResponse(**await topic_search.read_douyin_page_comments(request.query))


@router.get(
    "/topic-search/comments/{task_id}",
    response_model=TopicSearchCommentTaskResponse,
    dependencies=[Depends(require_news_access)],
    summary="读取本次话题搜索的视频评论任务",
)
async def get_topic_search_comments(task_id: str, response: Response) -> TopicSearchCommentTaskResponse:
    _no_store(response)
    snapshot = topic_search.video_comment_jobs.get(task_id)
    if snapshot is None:
        if topic_search.video_comment_jobs.is_expired(task_id):
            raise HTTPException(status_code=410, detail="评论采集任务已过期")
        raise HTTPException(status_code=404, detail="评论采集任务不存在")
    if snapshot.get("state") == "expired":
        raise HTTPException(status_code=410, detail="评论采集任务已过期")
    return TopicSearchCommentTaskResponse(**snapshot)


@router.post(
    "/topic-search/comments/{task_id}/retry",
    response_model=TopicSearchCommentTaskResponse,
    dependencies=[Depends(require_news_access)],
    summary="采集已选抖音视频的评论或补采指定平台未完成的评论",
)
async def retry_topic_comments(
    task_id: str, provider: str, response: Response, request: TopicSearchCommentRetryRequest | None = None,
) -> TopicSearchCommentTaskResponse:
    try:
        await topic_search.retry_topic_comments(task_id, provider, request.keys if request else None)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return await get_topic_search_comments(task_id, response)


@router.get(
    "/topic-search/preferences",
    response_model=TopicSearchPreferencesResponse,
    dependencies=[Depends(require_news_access)],
    summary="读取话题搜索的授权搜索偏好",
)
def get_topic_search_preferences(response: Response) -> TopicSearchPreferencesResponse:
    _no_store(response)
    return TopicSearchPreferencesResponse(**storage.get_news_search_preferences())


@router.post(
    "/topic-search/preferences",
    response_model=TopicSearchPreferenceResponse,
    dependencies=[Depends(require_news_access)],
    summary="保存话题搜索的授权搜索偏好",
)
def save_topic_search_preference(
    request: TopicSearchPreferenceRequest,
    response: Response,
) -> TopicSearchPreferenceResponse:
    _no_store(response)
    preferences = storage.set_news_search_preference(request.provider, request.useAuthenticated)
    return TopicSearchPreferenceResponse(preferences=TopicSearchPreferencesResponse(**preferences))


@router.post(
    "/topic-search/auth/{provider}/start",
    response_model=TopicSearchAuthResponse,
    dependencies=[Depends(require_news_access)],
    summary="在资讯弹窗中载入平台登录二维码",
)
async def start_topic_search_login(
    request: Request,
    provider: Literal["tieba", "zhihu", "weibo", "douyin", "bilibili", "kuaishou"],
    response: Response,
) -> TopicSearchAuthResponse:
    _no_store(response)
    try:
        return TopicSearchAuthResponse(**await topic_search.browser_sessions.start_login(
            provider, "edge" if "Edg/" in request.headers.get("user-agent", "") else "chrome",
        ))
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post(
    "/topic-search/auth/{provider}/complete",
    response_model=TopicSearchAuthResponse,
    dependencies=[Depends(require_news_access)],
    summary="检查弹窗内的平台登录状态",
)
async def complete_topic_search_login(
    provider: Literal["tieba", "zhihu", "weibo", "douyin", "bilibili", "kuaishou"],
    response: Response,
) -> TopicSearchAuthResponse:
    _no_store(response)
    try:
        return TopicSearchAuthResponse(**await topic_search.browser_sessions.complete_login(provider))
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post(
    "/topic-search/auth/{provider}/cancel",
    response_model=TopicSearchAuthResponse,
    dependencies=[Depends(require_news_access)],
    summary="取消平台二维码登录",
)
async def cancel_topic_search_login(
    provider: Literal["tieba", "zhihu", "weibo", "douyin", "bilibili", "kuaishou"],
    response: Response,
) -> TopicSearchAuthResponse:
    _no_store(response)
    try:
        return TopicSearchAuthResponse(**await topic_search.browser_sessions.cancel_login(provider))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get(
    "/topic-search/auth/{provider}",
    response_model=TopicSearchAuthResponse,
    dependencies=[Depends(require_news_access)],
    summary="读取平台独立登录连接状态",
)
async def get_topic_search_login_status(
    provider: Literal["tieba", "zhihu", "weibo", "douyin", "bilibili", "kuaishou"],
    response: Response,
) -> TopicSearchAuthResponse:
    _no_store(response)
    return TopicSearchAuthResponse(**await topic_search.browser_sessions.check_login(provider))


@router.post(
    "/topic-search/auth/{provider}/check",
    response_model=TopicSearchAuthResponse,
    dependencies=[Depends(require_news_access)],
    summary="重新检测已保存的平台登录状态",
)
async def check_topic_search_login(
    provider: Literal["tieba", "zhihu", "weibo", "douyin", "bilibili", "kuaishou"],
    response: Response,
) -> TopicSearchAuthResponse:
    _no_store(response)
    return TopicSearchAuthResponse(**await topic_search.browser_sessions.check_login(provider, reconnect=True))


@router.delete(
    "/topic-search/auth/{provider}",
    response_model=TopicSearchAuthResponse,
    dependencies=[Depends(require_news_access)],
    summary="清除平台独立登录配置",
)
async def disconnect_topic_search_login(
    provider: Literal["tieba", "zhihu", "weibo", "douyin", "bilibili", "kuaishou"],
    response: Response,
) -> TopicSearchAuthResponse:
    _no_store(response)
    try:
        return TopicSearchAuthResponse(**await topic_search.browser_sessions.disconnect(provider))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
