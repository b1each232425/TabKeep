"""本机话题搜索编排、公开页面适配器与可选浏览器会话。"""
from __future__ import annotations

import asyncio
from collections.abc import Iterator
from contextlib import contextmanager
import base64
import binascii
import hashlib
import json
import re
import secrets
import shutil
import time
import threading
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import urlencode, urljoin, urlsplit

if TYPE_CHECKING:
    from playwright.async_api import Browser, BrowserContext, Page, Playwright

from services.news.browser_runtime import browser_timeout, async_playwright

from logger import logger
from services import storage
from services.news import db
from services.news.topic_search_auth import qr_auth
from services.news.url_utils import canonicalize_url
from services.news import topic_extension, video_topic_search, weibo_search, xiaoheihe_search
from services.news.video_comment_jobs import VideoCommentCollectionError, video_comment_jobs

VIDEO_PROVIDERS = {"douyin", "bilibili", "kuaishou"}
CURRENT_BROWSER_PROVIDERS = {"zhihu", *VIDEO_PROVIDERS}
LOGIN_CHECK_TTL = timedelta(hours=72)
AUTH_PROVIDERS = {"tieba", "zhihu", "weibo", *VIDEO_PROVIDERS}
PROVIDER_TITLES = {
    "local": "本地资讯",
    "tieba": "百度贴吧",
    "xiaoheihe": "小黑盒",
    "zhihu": "知乎",
    "weibo": "微博",
    "douyin": "抖音",
    "bilibili": "哔哩哔哩",
    "kuaishou": "快手",
}
SEARCH_LIMIT = 20
LOCAL_SEARCH_LIMIT = 100
# 每个去重键最多 24 字符，编码后需给分页参数留出空间。
CURSOR_KEY_LIMIT = 600
SEARCH_TIMEOUT_SECONDS = 18
AUTHENTICATED_BODY_READ_TIMEOUT_MS = 20_000
AUTHENTICATED_JSON_FETCH_TIMEOUT_MS = 20_000
PROVIDER_SEARCH_TIMEOUT_SECONDS = 15
MAX_CURSOR_PAGE = 1000
TOPIC_SEARCH_LOG_MAX_BYTES = 1_000_000
_topic_search_log_lock = threading.Lock()

_SEARCH_URLS = {
    "tieba": lambda query, page: "https://tieba.baidu.com/f/search/res?" + urlencode(
        {"ie": "utf-8", "kw": "", "qw": query, "rn": SEARCH_LIMIT, "pn": page}
    ),
    "zhihu": lambda query, page: "https://www.zhihu.com/search?" + urlencode(
        {"type": "content", "q": query, "page": page}
    ),
    "weibo": lambda query, page: "https://s.weibo.com/weibo?" + urlencode(
        {"q": query, "page": page}
    ),
}
_RESULT_PATTERNS = {
    "tieba": re.compile(r"/p/(\d+)(?:[/?#]|$)"),
    "zhihu": re.compile(r"/(?:question/\d+(?:/answer/\d+)?|p/\d+)(?:[/?#]|$)"),
    "weibo": re.compile(r"/(?:\d+/[A-Za-z0-9]+|\w+/status/\d+)(?:[/?#]|$)"),
}
_LOGIN_COOKIE_NAMES = {
    # 仅凭用户编号或登录时间等辅助字段无法确认登录。
    "tieba": {"BDUSS"},
    "zhihu": {"z_c0"},
    "weibo": {"SUB"},
    "douyin": {"sessionid", "sessionid_ss"},
    "bilibili": {"SESSDATA"},
    "kuaishou": {"kuaishou.server.web_st"},
}
_LOGIN_COOKIE_DOMAINS = {
    "tieba": ("baidu.com",),
    "zhihu": ("zhihu.com",),
    "weibo": ("weibo.com",),
    "douyin": ("douyin.com",),
    "bilibili": ("bilibili.com",),
    "kuaishou": ("kuaishou.com",),
}
_SESSION_ORIGINS = {
    "tieba": ["https://tieba.baidu.com/"],
    "weibo": ["https://s.weibo.com/"],
    "zhihu": ["https://www.zhihu.com/"],
    "douyin": ["https://www.douyin.com/"],
    "bilibili": ["https://www.bilibili.com/", "https://api.bilibili.com/"],
    "kuaishou": ["https://www.kuaishou.com/"],
}
_LOGIN_WALL_TEXT = (
    "登录后继续",
    "登录后查看",
    "登录查看更多",
    "请先登录",
    "请登录后",
    "登录后可查看",
    "登录知乎",
    "登录微博",
    "扫码登录",
)
_CHALLENGE_TEXT = ("安全验证", "访问过于频繁", "操作频繁", "验证码")
_TIEBA_ORIGIN = "https://tieba.baidu.com"
_TIEBA_PC_SIGN_SECRET = "36770b1f34c9bbf2e7d1a99d2b82fa9e"


@dataclass
class ProviderResult:
    """单个平台的搜索结果与可恢复状态。"""

    items: list[dict[str, Any]]
    state: str
    message: str = ""
    has_more: bool = False
    connected: bool = False
    use_authenticated: bool = False
    diagnostic_stage: str = "search"
    http_status: int | None = None
    error_type: str | None = None
    error_code: str | None = None
    request_mode: str = "anonymous"
    authenticated_http_status: int | None = None
    douyin_search_id: str = ""
    douyin_page_client: str = ""


@dataclass
class _SearchCursor:
    query_hash: str
    pages: dict[str, int]
    local_offset: int
    seen_keys: list[str]
    douyin_search_id: str = ""


class _ProviderRequestFailure(Exception):
    def __init__(self, stage: str, error: Exception) -> None:
        super().__init__(stage)
        self.stage = stage
        self.error_type = type(error).__name__
        self.error_code = str(getattr(error, "error_code", "") or _safe_error_code(error))[:80]
        self.state = str(getattr(error, "state", "error"))
        self.message = str(getattr(error, "message", "") or "")[:240]
        self.http_status = getattr(error, "http_status", None)


class _TiebaApiResponseError(Exception):
    def __init__(self, stage: str, error_code: str) -> None:
        super().__init__(stage)
        self.stage = stage
        self.error_code = error_code


class _LoginExpired(Exception):
    """浏览器可用，但目标平台已没有有效的登录凭据。"""


class TopicSearchBrowser:
    """管理匿名搜索会话和供资讯弹窗显示的站点登录页。"""

    def __init__(self) -> None:
        self._playwright: Playwright | None = None
        self._browser: Browser | None = None
        self._authenticated_contexts: dict[str, BrowserContext] = {}
        self._pending_tabs: dict[str, tuple[str, int, float]] = {}
        self.bilibili_comments_resume_at = 0.0
        self._login_images: dict[str, str] = {}
        self._session_states: dict[str, str] = {}
        self._session_errors: dict[str, str] = {}
        self._lock = asyncio.Lock()

        self._anonymous_users = 0
        self._idle_task: asyncio.Task[None] | None = None

    @contextmanager
    def anonymous_use(self) -> Iterator[None]:
        # 从启动到关闭上下文都占用浏览器，取消、超时和并发请求走同一释放路径。
        if self._idle_task is not None:
            self._idle_task.cancel()
            self._idle_task = None
        self._anonymous_users += 1
        try:
            yield
        finally:
            self._anonymous_users -= 1
            if not self._anonymous_users and self._playwright is not None:
                self._idle_task = asyncio.create_task(self._release_idle())

    async def _release_idle(self, delay: float = 180) -> None:
        await asyncio.sleep(delay)
        async with self._lock:
            if self._anonymous_users:
                return
            # 从此处开始由锁保护关闭操作，新请求等待关闭完成后再启动。
            self._idle_task = None
            try:
                if self._browser is not None:
                    await self._browser.close()
                    self._browser = None
                if not self._authenticated_contexts and self._playwright is not None:
                    await self._playwright.stop()
                    self._playwright = None
            except Exception as exc:
                logger.warning("匿名搜索浏览器回收失败 {}", type(exc).__name__)

    async def _ensure_browser(self) -> Browser:
        async with self._lock:
            if self._browser is not None and self._browser.is_connected():
                return self._browser
            if self._playwright is None:
                self._playwright = await async_playwright().start()
            self._browser = await self._playwright.chromium.launch(channel="msedge", headless=True)
            return self._browser

    def _profile_dir(self, provider: str) -> Path:
        if provider not in AUTH_PROVIDERS:
            raise ValueError("该平台不支持独立登录配置")
        root = (storage.DATA_DIR / "topic-search-profiles").resolve()
        profile = (root / provider).resolve()
        if profile.parent != root:
            raise ValueError("登录配置目录无效")
        return profile

    def _extension_client(self, provider: str) -> str:
        try:
            data = json.loads(self._marker_path(provider).read_text(encoding="utf-8"))
            return str(data.get("extensionId") or "") if data.get("provider") == provider else ""
        except (OSError, ValueError, AttributeError):
            return ""

    async def _extension_login(self, provider: str, browser: str | None = None) -> dict[str, Any]:
        if browser is not None:
            client = await topic_extension.select_client(browser, self._extension_client(provider))
            reply = await topic_extension.request(client, provider, "start")
            if provider == "douyin" and reply.get("failure") in topic_extension.DOUYIN_ACCESS_ERRORS:
                raise RuntimeError(topic_extension.DOUYIN_ACCESS_ERRORS[reply["failure"]])
            if reply["state"] != "pending" or not isinstance(reply.get("tabId"), int):
                raise RuntimeError(topic_extension.OFFLINE)
            self._pending_tabs[provider] = (client, reply["tabId"], time.monotonic())
        pending = self._pending_tabs.get(provider)
        if not pending:
            return self.status(provider)
        client, tab_id, started = pending
        message = "请在扩展打开的标签页中登录，完成后返回这里。"
        if browser is None:
            try:
                reply = await topic_extension.request(client, provider, "poll", tabId=tab_id)
            except RuntimeError:
                reply = {"state": "offline"}
            if pending != self._pending_tabs.get(provider):
                return self.status(provider)
            if provider == "douyin" and reply.get("failure") in topic_extension.DOUYIN_ACCESS_ERRORS:
                self._pending_tabs.pop(provider, None)
                return {**self.status(provider), "state": "unavailable", "connected": False,
                        "message": topic_extension.DOUYIN_ACCESS_ERRORS[reply["failure"]]}
            if reply["state"] == "connected":
                self._pending_tabs.pop(provider, None)
                return self._save_login(provider, client)
            if reply["state"] in {"closed", "offline"} or time.monotonic() - started > (300 if provider == "douyin" else 180):
                self._pending_tabs.pop(provider, None)
                reason = topic_extension.OFFLINE if reply["state"] == "offline" else "登录页已关闭或检测超时，请重新连接。"
                return {**self.status(provider), "state": "unavailable", "connected": False, "message": reason}
            if reply["state"] == "verify":
                message = "请先在平台页面完成安全验证。"
            elif provider == "douyin":
                if reply["state"] == "signedOut":
                    message = "请在抖音页面完成登录，并保持页面打开。"
                elif reply.get("loginProbeVersion") != 2 and time.monotonic() - started > 8:
                    message = "当前扩展未识别抖音登录。请重新加载新版 TabKeep 扩展，再打开登录页。"
                else:
                    message = "已登录的话，请在抖音点击「我的」，保持个人主页打开，等待自动确认。"
        return {**self.status(provider), "connected": False, "state": "connecting", "message": message}

    def _marker_path(self, provider: str) -> Path:
        return self._profile_dir(provider) / "tabkeep-session.json"

    def _has_saved_login(self, provider: str) -> bool:
        marker = self._marker_path(provider)
        if self._session_states.get(provider) == "login_required" or not marker.is_file():
            return False
        try:
            data = json.loads(marker.read_text(encoding="utf-8"))
            return isinstance(data, dict) and data.get("provider") == provider and bool(data.get("connectedAt"))
        except (OSError, ValueError):
            return False

    def _remember_verified(self, provider: str) -> None:
        if not self._has_saved_login(provider):
            return
        path = self._marker_path(provider)
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            data["verifiedAt"] = _now_iso()
            temp = path.with_suffix(".tmp")
            temp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
            temp.replace(path)
        except (OSError, ValueError):
            logger.warning("topic_search_login provider={} stage=save_verification", provider)
        self._session_states[provider] = "connected"
        self._session_errors.pop(provider, None)

    def _is_connected(self, provider: str) -> bool:
        if self._session_states.get(provider) == "unavailable" or not self._has_saved_login(provider):
            return False
        try:
            data = json.loads(self._marker_path(provider).read_text(encoding="utf-8"))
            stamp = datetime.fromisoformat(data.get("verifiedAt", data["connectedAt"]).replace("Z", "+00:00"))
            age = datetime.now(timezone.utc) - stamp
        except (OSError, ValueError, TypeError, AttributeError, KeyError):
            return False
        return timedelta(0) <= age < LOGIN_CHECK_TTL and (
            provider not in CURRENT_BROWSER_PROVIDERS or bool(data.get("extensionId"))
        )

    async def _platform_cookies(self, provider: str, context: BrowserContext) -> list[Any]:
        cookies = await context.cookies(_SESSION_ORIGINS[provider])
        now = time.time()
        return [
            cookie for cookie in cookies
            if cookie.get("value")
            and (cookie.get("expires", -1) == -1 or cookie["expires"] > now)
            and any(
                cookie["domain"].lstrip(".").casefold() == domain
                or cookie["domain"].lstrip(".").casefold().endswith("." + domain)
                for domain in _LOGIN_COOKIE_DOMAINS[provider]
            )
        ]

    async def _checked_cookies(self, provider: str, context: BrowserContext) -> list[Any]:
        cookies = await self._platform_cookies(provider, context)
        if not any(cookie["name"] in _LOGIN_COOKIE_NAMES[provider] for cookie in cookies):
            raise _LoginExpired
        self._remember_verified(provider)
        return cookies

    async def check_login(self, provider: str, *, reconnect: bool = False) -> dict[str, Any]:
        """普通查询只复核当前会话，主动检测才尝试重新连接浏览器。"""
        if not self._has_saved_login(provider) or provider in self._login_images:
            return self.status(provider)
        if provider in CURRENT_BROWSER_PROVIDERS:
            if not reconnect:
                if self._is_connected(provider) and not await topic_extension.online(self._extension_client(provider)):
                    self._session_states[provider] = "unavailable"
                    self._session_errors[provider] = topic_extension.OFFLINE
                return self.status(provider)
            try:
                result = await topic_extension.request(self._extension_client(provider), provider, "check")
                if provider == "douyin" and result.get("failure") in topic_extension.DOUYIN_ACCESS_ERRORS:
                    raise RuntimeError(topic_extension.DOUYIN_ACCESS_ERRORS[result["failure"]])
                if result["state"] == "connected":
                    self._remember_verified(provider)
                elif result["state"] == "signedOut":
                    await self.expire(provider)
                else:
                    raise RuntimeError("未能确认登录，请在浏览器中完成登录或验证后重试。")
            except RuntimeError as exc:
                await self.mark_unavailable(provider, exc)
                self._session_errors[provider] = str(exc)
            return self.status(provider)
        context = self._authenticated_contexts.get(provider)
        try:
            if not reconnect and self._is_connected(provider):
                return self.status(provider)
            if reconnect:
                context, _ = await self._profile_page(provider)
            if context is not None:
                await self._checked_cookies(provider, context)
        except _LoginExpired:
            await self.expire(provider)
        except Exception as exc:
            await self.mark_unavailable(provider, exc)
        return self.status(provider)

    async def mark_unavailable(self, provider: str, error: Exception) -> None:
        self._session_states[provider] = "unavailable"
        code = _safe_error_code(error)
        if code in {"BROWSER_SUBPROCESS_UNAVAILABLE", "PLAYWRIGHT_EXECUTABLE_MISSING"}:
            message = _request_error_message(code)
        elif provider in CURRENT_BROWSER_PROVIDERS:
            message = "暂时无法连接浏览器，请重新检测。"
        else:
            message = "无法打开登录会话，请重启 TabKeep 后重新检测。"
        self._session_errors[provider] = message
        logger.warning("topic_search_login provider={} stage=session_open error_code={}", provider, code)
        await self._close_provider_contexts(provider)

    def status(self, provider: str) -> dict[str, Any]:
        connected = self._is_connected(provider)
        preferences = storage.get_news_search_preferences()
        state = self._session_states.get(provider)
        if connected:
            state = "connected"
        elif self._has_saved_login(provider):
            state = "unavailable" if state == "unavailable" else "unverified"
        else:
            state = "login_required" if state == "login_required" or preferences.get(provider) else "disconnected"
        messages = {
            "connected": "已检测到登录状态。" if preferences.get(provider) else "已登录，搜索仍使用匿名模式。",
            "unverified": "已保存登录记录，请检测当前登录状态。",
            "unavailable": self._session_errors.get(provider, "登录会话暂不可用，请重新检测。"),
            "login_required": "登录已失效，请重新登录。",
            "disconnected": "未连接账号。",
        }
        return {
            "provider": provider,
            "connected": connected,
            "state": state,
            "useAuthenticated": bool(preferences.get(provider, False)),
            "message": messages[state],
        }

    def _save_login(self, provider: str, client: str = "") -> dict[str, Any]:
        marker = self._marker_path(provider)
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.write_text(
            json.dumps({"provider": provider, "connectedAt": _now_iso(), "extensionId": client}, ensure_ascii=False),
            encoding="utf-8",
        )
        self._login_images.pop(provider, None)
        self._session_states[provider] = "connected"
        return self.status(provider)

    async def start_login(self, provider: str, browser: str = "") -> dict[str, Any]:
        if provider not in AUTH_PROVIDERS:
            raise ValueError("该平台不支持独立登录配置")
        try:
            if provider in CURRENT_BROWSER_PROVIDERS:
                return await self._extension_login(provider, browser)
            else:
                # 先确认本机能接收扫码结果，避免手机已确认后才发现登录环境不可用。
                try:
                    await self._profile_page(provider)
                except Exception as exc:
                    await self.mark_unavailable(provider, exc)
                    raise RuntimeError(self._session_errors[provider]) from None
                result = await qr_auth.start(provider)
        except NotImplementedError as exc:
            await self.mark_unavailable(provider, exc)
            raise RuntimeError(self._session_errors[provider]) from None
        except RuntimeError:
            raise
        except Exception as exc:
            raise RuntimeError(f"无法获取{PROVIDER_TITLES[provider]}登录二维码，请稍后重试。") from exc
        self._login_images[provider] = str(result.get("loginImage") or "")
        return {**result, "useAuthenticated": storage.get_news_search_preferences().get(provider, False)}

    async def complete_login(self, provider: str) -> dict[str, Any]:
        if provider not in AUTH_PROVIDERS:
            raise ValueError("该平台不支持独立登录配置")
        if provider in CURRENT_BROWSER_PROVIDERS:
            return await self._extension_login(provider)
        try:
            result = await qr_auth.poll(provider)
        except RuntimeError as exc:
            await qr_auth.cancel(provider)
            self._login_images.pop(provider, None)
            return {
                "provider": provider,
                "connected": False,
                "state": "login_required",
                "useAuthenticated": storage.get_news_search_preferences().get(provider, False),
                "loginImage": None,
                "message": str(exc),
            }
        state = str(result.get("state") or "missing")
        if state == "missing":
            return self.status(provider)
        if state == "connecting":
            return {
                "provider": provider,
                "connected": False,
                "state": "connecting",
                "useAuthenticated": storage.get_news_search_preferences().get(provider, False),
                "loginImage": self._login_images.get(provider),
                "message": str(result.get("message") or "等待扫码确认中。"),
            }
        if state == "connected":
            cookies = result.get("cookies")
            if not isinstance(cookies, list) or not cookies:
                self._login_images.pop(provider, None)
                return {
                    "provider": provider,
                    "connected": False,
                    "state": "login_required",
                    "useAuthenticated": storage.get_news_search_preferences().get(provider, False),
                    "loginImage": None,
                    "message": "平台确认了扫码，但没有返回可用的登录凭据；请重新扫码。",
                }
            try:
                context, _page = await self._profile_page(provider)
                await context.add_cookies(cookies)
                await self._checked_cookies(provider, context)
                return self._save_login(provider)
            except Exception:
                await self._close_provider_contexts(provider)
                self._login_images.pop(provider, None)
                return {
                    "provider": provider,
                    "connected": False,
                    "state": "login_required",
                    "useAuthenticated": storage.get_news_search_preferences().get(provider, False),
                    "loginImage": None,
                    "message": f"{PROVIDER_TITLES[provider]}已确认扫码，但登录凭据未能保存到本机；请重新扫码。",
                }
        self._login_images.pop(provider, None)
        return {
            "provider": provider,
            "connected": self._is_connected(provider),
            "state": "login_required",
            "useAuthenticated": storage.get_news_search_preferences().get(provider, False),
            "loginImage": None,
            "message": str(result.get("message") or "没有待确认的二维码，请重新生成。"),
        }

    async def cancel_login(self, provider: str) -> dict[str, Any]:
        if provider not in AUTH_PROVIDERS:
            raise ValueError("该平台不支持独立登录配置")
        async with self._lock:
            if provider not in CURRENT_BROWSER_PROVIDERS:
                await qr_auth.cancel(provider)
            self._login_images.pop(provider, None)
            self._pending_tabs.pop(provider, None)
        return self.status(provider)

    async def disconnect(self, provider: str) -> dict[str, Any]:
        if provider not in AUTH_PROVIDERS:
            raise ValueError("该平台不支持独立登录配置")
        async with self._lock:
            if provider not in CURRENT_BROWSER_PROVIDERS:
                await qr_auth.cancel(provider)
            self._login_images.pop(provider, None)
            await self._close_provider_contexts(provider)
            profile_dir = self._profile_dir(provider)
            root = (storage.DATA_DIR / "topic-search-profiles").resolve()
            if profile_dir.exists() and profile_dir.parent == root:
                shutil.rmtree(profile_dir)
            self._session_states.pop(provider, None)
            self._session_errors.pop(provider, None)
            storage.set_news_search_preference(provider, False)
        return self.status(provider)

    async def authenticated_page(self, provider: str) -> tuple[BrowserContext, Page]:
        context, page = await self._profile_page(provider)
        await self._checked_cookies(provider, context)
        return context, page

    async def _profile_page(self, provider: str) -> tuple[BrowserContext, Page]:
        if provider not in AUTH_PROVIDERS:
            raise ValueError("该平台不支持独立登录配置")
        if provider in CURRENT_BROWSER_PROVIDERS:
            raise ValueError("请通过扩展连接")
        async with self._lock:
            context = self._authenticated_contexts.get(provider)
            if context is None:
                if self._playwright is None:
                    self._playwright = await async_playwright().start()
                profile_dir = self._profile_dir(provider)
                profile_dir.mkdir(parents=True, exist_ok=True)
                context = await self._playwright.chromium.launch_persistent_context(
                    str(profile_dir), channel="msedge", headless=True,
                )
                self._authenticated_contexts[provider] = context
        page = context.pages[0] if context.pages else await context.new_page()
        return context, page

    async def expire(self, provider: str) -> None:
        self._session_states[provider] = "login_required"
        marker = self._marker_path(provider)
        try:
            marker.unlink(missing_ok=True)
        except OSError:
            pass
        await self._close_provider_contexts(provider)

    async def _close_provider_contexts(self, provider: str) -> None:
        self._pending_tabs.pop(provider, None)
        context = self._authenticated_contexts.pop(provider, None)
        if context is not None:
            try:
                await context.close()
            except Exception:
                pass

    async def close(self) -> None:
        if self._idle_task is not None:
            self._idle_task.cancel()
            self._idle_task = None
        await qr_auth.close()
        self._login_images.clear()
        for provider in AUTH_PROVIDERS:
            await self._close_provider_contexts(provider)
        async with self._lock:
            if self._browser is not None:
                await self._browser.close()
                self._browser = None
            if self._playwright is not None:
                await self._playwright.stop()
                self._playwright = None


browser_sessions = TopicSearchBrowser()


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _query_hash(query: str, providers: list[str], time_range: str) -> str:
    raw = json.dumps([query.casefold(), sorted(providers), time_range], ensure_ascii=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]


def _encode_cursor(cursor: _SearchCursor) -> str:
    raw = json.dumps(
        {
            "q": cursor.query_hash,
            **({"dy": cursor.douyin_search_id} if cursor.douyin_search_id else {}),
            "p": cursor.pages,
            "o": cursor.local_offset,
            "s": cursor.seen_keys[-CURSOR_KEY_LIMIT:],
        },
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _douyin_search_id(value: object) -> str:
    return value if isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,96}", value) else ""


def _decode_cursor(value: str | None, query_hash: str) -> _SearchCursor:
    if not value:
        return _SearchCursor(query_hash=query_hash, pages={}, local_offset=0, seen_keys=[])
    try:
        padded = value + "=" * (-len(value) % 4)
        payload = json.loads(base64.urlsafe_b64decode(padded).decode("utf-8"))
        if payload.get("q") != query_hash:
            raise ValueError("分页游标和当前搜索条件不匹配，请重新搜索")
        if not isinstance(payload, dict):
            raise ValueError("分页游标无效，请重新搜索")
        raw_pages = payload.get("p", {})
        raw_seen = payload.get("s", [])
        if not isinstance(raw_pages, dict) or not isinstance(raw_seen, list):
            raise ValueError("分页游标无效，请重新搜索")
        pages = {
            str(key): min(MAX_CURSOR_PAGE, max(0, int(page)))
            for key, page in raw_pages.items()
            if key in PROVIDER_TITLES
        }
        return _SearchCursor(
            query_hash=query_hash,
            pages=pages,
            douyin_search_id=_douyin_search_id(payload.get("dy")),
            local_offset=min(20_000, max(0, int(payload.get("o", 0)))),
            seen_keys=[str(key) for key in raw_seen if isinstance(key, str)][-CURSOR_KEY_LIMIT:],
        )
    except ValueError:
        raise
    except (TypeError, KeyError, AttributeError, binascii.Error, json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise ValueError("分页游标无效，请重新搜索") from exc


def _range_start(time_range: str) -> str | None:
    durations = {"24h": timedelta(hours=24), "7d": timedelta(days=7), "30d": timedelta(days=30)}
    duration = durations.get(time_range)
    if duration is None:
        return None
    return (datetime.now(timezone.utc) - duration).isoformat(timespec="seconds").replace("+00:00", "Z")


def _published_datetime(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        # Public Chinese search pages commonly expose local wall-clock time
        # without an explicit offset. Interpret those values as China time.
        parsed = parsed.replace(tzinfo=timezone(timedelta(hours=8)))
    return parsed.astimezone(timezone.utc)


def _normalize_page_time(value: str | None) -> str | None:
    """Normalize common absolute and relative time labels from public result cards."""
    if not value:
        return None
    parsed = _published_datetime(value)
    if parsed is not None:
        return parsed.isoformat(timespec="seconds").replace("+00:00", "Z")

    now_utc = datetime.now(timezone.utc)
    relative_match = re.search(r"(\d+)\s*(秒|分钟|小时|天)前", value)
    if relative_match:
        amount = int(relative_match.group(1))
        unit = relative_match.group(2)
        duration = timedelta(seconds=amount * {"秒": 1, "分钟": 60, "小时": 3600, "天": 86400}[unit])
        return (now_utc - duration).isoformat(timespec="seconds").replace("+00:00", "Z")
    if "刚刚" in value:
        return now_utc.isoformat(timespec="seconds").replace("+00:00", "Z")

    china_tz = timezone(timedelta(hours=8))
    china_now = now_utc.astimezone(china_tz)
    value = value.lstrip("· ").strip()
    if re.fullmatch(r"(?:\d{4}[./])?\d{1,2}[./]\d{1,2}", value):
        value = value.replace("/", "-").replace(".", "-")
    short_date = re.fullmatch(r"(\d{1,2})月(\d{1,2})日", value) or re.fullmatch(r"(\d{1,2})-(\d{1,2})", value)
    if short_date:
        month, day = map(int, short_date.groups())
        year = china_now.year - int((month, day) > (china_now.month, china_now.day))
        value = f"{year}-{month:02d}-{day:02d}"
    value = re.sub(r"^(\d{4})年(\d{1,2})月(\d{1,2})日$", r"\1-\2-\3", value)
    local_value = value.replace("今天", china_now.strftime("%Y-%m-%d"))
    local_value = local_value.replace("昨天", (china_now - timedelta(days=1)).strftime("%Y-%m-%d"))
    local_value = local_value.replace("前天", (china_now - timedelta(days=2)).strftime("%Y-%m-%d"))
    candidates = ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d", "%m-%d %H:%M")
    for pattern in candidates:
        try:
            local_time = datetime.strptime(local_value, pattern)
            if pattern.startswith("%m-"):
                local_time = local_time.replace(year=china_now.year)
            return local_time.replace(tzinfo=china_tz).astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
        except ValueError:
            continue
    return None


def _within_range(value: str | None, published_after: str | None) -> bool:
    if published_after is None:
        return True
    item_time = _published_datetime(value)
    start_time = _published_datetime(published_after)
    return item_time is None or start_time is None or item_time >= start_time


def _sort_timestamp(value: str | None) -> int:
    """Return a platform-independent sortable timestamp in microseconds."""
    parsed = _published_datetime(value)
    if parsed is None:
        return 0
    return (
        parsed.toordinal() * 86_400_000_000
        + parsed.hour * 3_600_000_000
        + parsed.minute * 60_000_000
        + parsed.second * 1_000_000
        + parsed.microsecond
    )


def _result_key(provider: str, url: str | None, provider_id: str) -> str:
    canonical_url = canonicalize_url(url)
    if canonical_url:
        return "url:" + hashlib.sha256(canonical_url.encode("utf-8")).hexdigest()[:20]
    identity = f"{provider}:{provider_id}"
    return "id:" + hashlib.sha256(identity.encode("utf-8")).hexdigest()[:20]


def _login_wall(page_url: str, body: str) -> bool:
    lowered = body.casefold()
    path = urlsplit(page_url).path.casefold()
    return any(fragment.casefold() in lowered for fragment in _LOGIN_WALL_TEXT) or any(
        part in path for part in ("/signin", "/login")
    )


def _is_challenge(body: str) -> bool:
    return any(fragment in body for fragment in _CHALLENGE_TEXT)


def _log_provider_outcome(
    request_id: str,
    provider: str,
    result: ProviderResult,
    duration_ms: int,
) -> None:
    """Log operational diagnostics without search terms, page data, or credentials."""
    line = (
        f"topic_search request_id={request_id} provider={provider} mode={result.request_mode} "
        f"stage={result.diagnostic_stage} state={result.state} "
        f"http_status={result.http_status if result.http_status is not None else '-'} "
        f"authenticated_http_status={result.authenticated_http_status if result.authenticated_http_status is not None else '-'} "
        f"result_count={len(result.items)} duration_ms={max(0, duration_ms)} "
        f"error_type={result.error_type or '-'} error_code={result.error_code or '-'}"
    )
    logger.info(line)
    try:
        log_dir = storage.DATA_DIR / "logs"
        log_dir.mkdir(parents=True, exist_ok=True)
        log_path = log_dir / "topic-search.log"
        with _topic_search_log_lock:
            if log_path.exists() and log_path.stat().st_size >= TOPIC_SEARCH_LOG_MAX_BYTES:
                backup = log_dir / "topic-search.log.1"
                backup.unlink(missing_ok=True)
                log_path.replace(backup)
            with log_path.open("a", encoding="utf-8", newline="\n") as handle:
                handle.write(line + "\n")
    except OSError as exc:
        logger.warning("topic_search diagnostic_file_write_failed error_type={}", type(exc).__name__)


async def _extract_page_items(page: Any, provider: str) -> list[dict[str, Any]]:
    pattern = _RESULT_PATTERNS[provider]
    raw_items = await page.locator("a[href]").evaluate_all(
        """anchors => anchors.map(anchor => {
          const root = anchor.closest('article, li, .card-wrap, .s_post, .threadlist_li_right, .SearchResult-Card, .ContentItem, [class*=result]')
            || anchor.parentElement?.parentElement || anchor.parentElement;
          if (!root) return null;
          const heading = root.querySelector('h1, h2, h3, [class*=title]');
          const time = root.querySelector('time[datetime], time');
          const author = root.querySelector('[class*=author], [class*=name], [class*=user]');
          const image = Array.from(root.querySelectorAll('img')).find(img => (img.naturalWidth || img.width || 0) >= 80 && !/avatar|head/i.test(img.alt || ''));
          return {
            href: anchor.href,
            anchorText: (anchor.innerText || anchor.getAttribute('title') || '').trim(),
            heading: heading ? heading.innerText.trim() : '',
            text: (root.innerText || '').trim().slice(0, 5000),
            time: time ? (time.getAttribute('datetime') || time.innerText.trim()) : '',
            author: author ? author.innerText.trim().slice(0, 100) : '',
            image: image ? (image.currentSrc || image.src || image.getAttribute('data-src') || '') : ''
          };
        }).filter(Boolean)"""
    )
    normalized: list[dict[str, Any]] = []
    seen: set[str] = set()
    for entry in raw_items:
        href = str(entry.get("href") or "")
        parsed = urlsplit(href)
        host = (parsed.hostname or "").lower()
        allowed = {
            "tieba": {"tieba.baidu.com", "www.tieba.baidu.com"},
            "zhihu": {"zhihu.com", "www.zhihu.com"},
            "weibo": {"weibo.com", "www.weibo.com", "s.weibo.com"},
        }[provider]
        match = pattern.search(parsed.path)
        if host not in allowed or match is None:
            continue
        provider_id = match.group(1) if match.lastindex else match.group(0).strip("/")
        canonical = canonicalize_url(href)
        if canonical is None or canonical in seen:
            continue
        seen.add(canonical)
        body = " ".join(str(entry.get("text") or "").split())
        title = " ".join(str(entry.get("heading") or entry.get("anchorText") or "").split())
        if not title:
            title = next((line.strip() for line in body.split(" ") if line.strip()), "")
        if not title or len(title) > 500:
            continue
        content = body.replace(title, "", 1).strip(" ·-—|\n")[:2500]
        image_url = urljoin(href, str(entry.get("image") or "")) if entry.get("image") else None
        if image_url and urlsplit(image_url).scheme not in {"http", "https"}:
            image_url = None
        published = _normalize_page_time(str(entry.get("time") or "").strip())
        normalized.append({
            "providerId": provider_id,
            "title": title[:500],
            "author": str(entry.get("author") or "").strip()[:100] or None,
            "publishedAt": published,
            "content": content,
            "imageUrl": image_url,
            "url": canonical,
        })
    normalized.sort(
        key=lambda item: _published_datetime(item.get("publishedAt")) or datetime.min.replace(tzinfo=timezone.utc),
        reverse=True,
    )
    return normalized[:SEARCH_LIMIT]


def _safe_error_code(error: Exception) -> str:
    """Extract a bounded diagnostic category; never persist raw exception text."""
    if isinstance(error, NotImplementedError):
        return "BROWSER_SUBPROCESS_UNAVAILABLE"
    message = str(error)
    network_match = re.search(r"net::(ERR_[A-Z0-9_]+)", message)
    if network_match:
        return network_match.group(1)
    lowered = message.casefold()
    if "executable doesn't exist" in lowered or "executable does not exist" in lowered:
        return "PLAYWRIGHT_EXECUTABLE_MISSING"
    if "target page, context or browser has been closed" in lowered or "browser has been closed" in lowered:
        return "PLAYWRIGHT_BROWSER_CLOSED"
    return "PLAYWRIGHT_ERROR"


def _request_error_message(error_code: str) -> str:
    messages = {
        "BROWSER_SUBPROCESS_UNAVAILABLE": "当前服务无法启动浏览器。请重启 TabKeep 后端，再重新检测。",
        "ERR_NETWORK_ACCESS_DENIED": "系统或网络策略阻止自动化浏览器连接平台；TabKeep 未收到平台响应。",
        "ERR_NAME_NOT_RESOLVED": "平台域名无法解析；请检查 DNS 或网络连接。",
        "ERR_CONNECTION_TIMED_OUT": "连接平台超时；请检查网络后重试。",
        "ERR_CONNECTION_RESET": "与平台的网络连接被重置；请检查网络后重试。",
        "ERR_CONNECTION_REFUSED": "平台拒绝了网络连接；请稍后重试。",
        "ERR_INTERNET_DISCONNECTED": "当前网络不可用，无法连接平台。",
        "PLAYWRIGHT_EXECUTABLE_MISSING": "找不到 Microsoft Edge，无法启动公开搜索。",
        "PLAYWRIGHT_BROWSER_CLOSED": "自动化浏览器意外关闭；可以重试搜索。",
    }
    if error_code.startswith("ERR_CERT_"):
        return "平台 HTTPS 证书验证失败；请检查系统证书或网络代理。"
    return messages.get(error_code, "无法连接平台公开搜索页；可稍后重试。")


def _tieba_pc_sign(params: dict[str, str | int]) -> str:
    """按贴吧 PC 搜索接口要求生成参数签名。"""
    sign_source = "".join(
        f"{key}={params[key]}"
        for key in sorted(params)
        if key not in {"sign", "sig"} and params[key] is not None
    )
    return hashlib.md5(
        (sign_source + _TIEBA_PC_SIGN_SECRET).encode("utf-8"),
        usedforsecurity=False,
    ).hexdigest()


def _tieba_api_time(value: Any) -> str | None:
    try:
        timestamp = float(value)
        if timestamp > 100_000_000_000:
            timestamp /= 1000
        if timestamp <= 0:
            return None
        parsed = datetime.fromtimestamp(timestamp, timezone.utc)
    except (OverflowError, OSError, TypeError, ValueError):
        return None
    return parsed.isoformat(timespec="seconds").replace("+00:00", "Z")


def _extract_tieba_api_items(payload: Any) -> list[dict[str, Any]]:
    if not isinstance(payload, dict):
        raise _TiebaApiResponseError("api_schema", "TIEBA_API_SCHEMA")
    error_code = payload.get("error_code", payload.get("no"))
    if error_code not in (None, 0, "0", "None"):
        raise _TiebaApiResponseError("api_platform_error", "TIEBA_API_ERROR")
    data = payload.get("data")
    cards = data.get("card_list") if isinstance(data, dict) else None
    if not isinstance(cards, list):
        raise _TiebaApiResponseError("api_schema", "TIEBA_API_SCHEMA")

    items: list[dict[str, Any]] = []
    seen: set[str] = set()
    thread_card_count = 0
    for card in cards:
        if not isinstance(card, dict):
            continue
        if card.get("cardInfo") != "thread" and card.get("cardStyle") != "thread":
            continue
        thread_card_count += 1
        note = card.get("data")
        if not isinstance(note, dict):
            continue
        provider_id = str(note.get("tid") or "").strip()
        if not provider_id or provider_id in seen:
            continue
        seen.add(provider_id)

        title = " ".join(str(note.get("title") or "").split())[:500]
        content = " ".join(str(note.get("content") or "").split())[:2500]
        if not title:
            title = content[:120].strip()
        if not title:
            continue
        user = note.get("user")
        author = None
        if isinstance(user, dict):
            author = str(user.get("show_nickname") or user.get("user_name") or "").strip()[:100] or None
        url = canonicalize_url(f"{_TIEBA_ORIGIN}/p/{provider_id}")
        if not url:
            continue
        items.append({
            "providerId": provider_id,
            "title": title,
            "author": author,
            "publishedAt": _tieba_api_time(note.get("time") or note.get("create_time")),
            "content": content,
            "imageUrl": None,
            "url": url,
        })

    if cards and thread_card_count == 0:
        raise _TiebaApiResponseError("api_schema", "TIEBA_API_SCHEMA")
    items.sort(
        key=lambda item: _published_datetime(item.get("publishedAt")) or datetime.min.replace(tzinfo=timezone.utc),
        reverse=True,
    )
    return items[:SEARCH_LIMIT]


async def _fetch_tieba_search_response(page: Any, query: str, page_number: int) -> tuple[int, str]:
    page_host = (urlsplit(page.url).hostname or "").lower()
    if page_host != "tieba.baidu.com":
        response = await page.goto(
            _TIEBA_ORIGIN,
            wait_until="domcontentloaded",
            timeout=SEARCH_TIMEOUT_SECONDS * 1000,
        )
        status = response.status if response else None
        if status in {401, 403, 429}:
            return status, ""

    params: dict[str, str | int] = {
        "rn": max(SEARCH_LIMIT, 20),
        "st": "1",
        "word": query,
        "needbrand": 1,
        "sug_type": 2,
        "pn": page_number,
        "come_from": "search",
        "subapp_type": "pc",
        "_client_type": "20",
    }
    params["sign"] = _tieba_pc_sign(params)
    search_url = f"{_TIEBA_ORIGIN}/mo/q/search/multsearch?{urlencode(params)}"
    response = await asyncio.wait_for(
        page.evaluate(
            """async ({ url, timeoutMs }) => {
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), timeoutMs);
                try {
                    const response = await fetch(url, {
                        method: "GET",
                        credentials: "include",
                        headers: { "Accept": "application/json, text/plain, */*" },
                        signal: controller.signal
                    });
                    return { status: response.status, text: await response.text() };
                } catch (error) {
                    return { status: null, text: "", error: error?.name === "AbortError" ? "timeout" : "network" };
                } finally {
                    clearTimeout(timer);
                }
            }""",
            {"url": search_url, "timeoutMs": AUTHENTICATED_JSON_FETCH_TIMEOUT_MS},
        ),
        timeout=AUTHENTICATED_JSON_FETCH_TIMEOUT_MS / 1000 + 2,
    )
    if not isinstance(response, dict):
        raise _TiebaApiResponseError("api_transport", "TIEBA_API_TRANSPORT")
    if response.get("error") == "timeout":
        raise _TiebaApiResponseError("api_timeout", "TIEBA_API_TIMEOUT")
    if response.get("error"):
        raise _TiebaApiResponseError("api_transport", "TIEBA_API_TRANSPORT")
    status = response.get("status")
    if not isinstance(status, int):
        raise _TiebaApiResponseError("api_transport", "TIEBA_API_TRANSPORT")
    return status, str(response.get("text") or "")


async def _search_page(
    provider: str,
    query: str,
    page_number: int,
    context: BrowserContext,
    request_id: str | None = None,
) -> tuple[list[dict[str, Any]], str, str, int | None]:
    if provider in VIDEO_PROVIDERS:
        try:
            items, body, final_url, response_status = await video_topic_search.search_video_page(
                provider,
                query,
                page_number,
                context,
                request_id,
            )
            for item in items:
                item["publishedAt"] = _normalize_page_time(str(item.get("publishedAt") or ""))
            return items, body, final_url, response_status
        except video_topic_search.VideoTopicSearchError as exc:
            if "timeout" in exc.error_code.casefold():
                timeout_error = browser_timeout()
                raise timeout_error(exc.message) from exc
            raise _ProviderRequestFailure("video_search_api", exc) from exc
    try:
        page = await context.new_page()
    except Exception as exc:
        raise _ProviderRequestFailure("page_create", exc) from exc
    response_status: int | None = None
    try:
        try:
            response = await page.goto(
                _SEARCH_URLS[provider](query, page_number),
                wait_until="domcontentloaded",
                timeout=SEARCH_TIMEOUT_SECONDS * 1000,
            )
        except Exception as exc:
            raise _ProviderRequestFailure("navigation", exc) from exc
        response_status = response.status if response else None
        if response_status in {401, 403, 412, 429}:
            return [], "", page.url, response_status
        try:
            await page.wait_for_timeout(1000)
            body = " ".join((await page.locator("body").inner_text(timeout=4000)).split())[:12000]
        except Exception as exc:
            raise _ProviderRequestFailure("response_read", exc) from exc
        try:
            items = await _extract_page_items(page, provider)
        except Exception as exc:
            raise _ProviderRequestFailure("result_parse", exc) from exc
        return items, body, page.url, response_status
    finally:
        try:
            await page.close()
        except Exception:
            pass


async def _search_weibo(
    context: BrowserContext, query: str, page_number: int, authenticated: bool = False,
) -> ProviderResult:
    page = await context.new_page()
    try:
        items, more, issue = await weibo_search.search(page, _SEARCH_URLS["weibo"](query, page_number))
    finally:
        await page.close()
    messages = {
        "login_required": "请在「管理平台账号」中扫码登录微博，并勾选「使用账号搜索」。",
        "limited": "微博要求安全验证，已暂停本次搜索。",
        "failed": "未能读取微博帖子，请稍后重试。",
    }
    state = "success" if items else "empty"
    if issue:
        state = "login_required" if issue == "login_required" else "error"
    return ProviderResult(
        items, state, messages.get(issue, ""), more,
        connected=authenticated, use_authenticated=authenticated,
        diagnostic_stage=issue or "weibo_search",
        request_mode="authenticated" if authenticated else "anonymous",
    )


async def _anonymous_search(
    provider: str,
    query: str,
    page_number: int,
    request_id: str | None = None,
) -> ProviderResult:
    stage = "browser_launch"
    try:
        with browser_sessions.anonymous_use():
            browser = await video_topic_search.timed_search_step(provider, request_id, stage, browser_sessions._ensure_browser())
            stage = "context_create"
            context = await video_topic_search.timed_search_step(provider, request_id, stage, browser.new_context())
            try:
                if provider == "weibo":
                    stage = "weibo_search"
                    return await _search_weibo(context, query, page_number)
                if provider == "xiaoheihe":
                    stage = "public_post_search"
                    try:
                        rows, more = await xiaoheihe_search.search(context, query, page_number)
                    except xiaoheihe_search.PublicPageError as exc:
                        outcome = exc.state if exc.state in {"limited", "login_required"} else "error"
                        return ProviderResult([], outcome, str(exc), diagnostic_stage=stage)
                    except asyncio.TimeoutError:
                        return ProviderResult([], "timeout", "小黑盒搜索加载超时。", diagnostic_stage=stage)
                    message = "公开帖子" if rows else "没有找到相关帖子。"
                    if page_number == xiaoheihe_search.MAX_PAGES and rows:
                        message = "已达到本次搜索的 5 页上限。"
                    return ProviderResult(rows, "success" if rows else "empty", message, more, diagnostic_stage=stage)
                stage = "search_page"
                items, body, final_url, response_status = await _search_page(
                    provider, query, page_number, context, request_id
                )
            finally:
                await video_topic_search.timed_search_step(provider, request_id, "context_close", context.close())
    except _ProviderRequestFailure as exc:
        state = exc.state if exc.state in {"error", "login_required"} else "error"
        message = exc.message or ("平台页面响应超时。" if exc.error_type == "TimeoutError" else _request_error_message(exc.error_code))
        return ProviderResult(
            [], state, message,
            diagnostic_stage=exc.stage,
            error_type=exc.error_type,
            error_code=exc.error_code,
            http_status=exc.http_status if isinstance(exc.http_status, int) else None,
        )
    except browser_timeout() as exc:
        return ProviderResult(
            [], "timeout", "平台页面响应超时。",
            diagnostic_stage=stage, error_type=type(exc).__name__, error_code=_safe_error_code(exc),
        )
    except Exception as exc:
        error_code = _safe_error_code(exc)
        return ProviderResult(
            [], "error", _request_error_message(error_code),
            diagnostic_stage=stage, error_type=type(exc).__name__, error_code=error_code,
        )
    if _is_challenge(body):
        return ProviderResult(
            [], "error", "平台要求安全验证；TabKeep 不会绕过验证。",
            diagnostic_stage="challenge_detection", http_status=response_status,
        )
    if response_status == 401:
        return ProviderResult(
            [], "login_required", "平台公开搜索要求登录。",
            diagnostic_stage="http_response", http_status=response_status,
        )
    if response_status in {403, 412, 429}:
        return ProviderResult(
            [], "error", f"平台公开搜索受限（HTTP {response_status}）；TabKeep 不会绕过访问限制。",
            diagnostic_stage="http_response", http_status=response_status,
        )
    if _login_wall(final_url, "" if items else body):
        return ProviderResult(
            [], "login_required", "平台要求登录后才能查看搜索结果。",
            diagnostic_stage="login_wall", http_status=response_status,
        )
    return ProviderResult(
        items,
        "success" if items else "empty",
        "" if items else "公开搜索没有匹配结果。",
        len(items) >= SEARCH_LIMIT and provider not in {"douyin", "kuaishou"},
        diagnostic_stage="result_parse",
        http_status=response_status,
    )


async def _search_provider(
    provider: str,
    query: str,
    page_number: int,
    use_authenticated: bool,
    request_id: str | None = None,
    *, time_range: str = "all", search_id: str = "",
) -> ProviderResult:
    connected = browser_sessions._is_connected(provider) if provider in AUTH_PROVIDERS else False
    if provider == "douyin" and not (use_authenticated and browser_sessions._has_saved_login(provider)):
        return ProviderResult([], "login_required", "请在「管理平台账号」中连接抖音并启用「使用账号搜索」。",
                              diagnostic_stage="douyin_account_required")
    if use_authenticated and provider in AUTH_PROVIDERS and (connected or browser_sessions._has_saved_login(provider)):
        async def expired_search(status: int | None) -> ProviderResult:
            await browser_sessions.expire(provider)
            fallback = await _anonymous_search(provider, query, page_number, request_id)
            fallback.state = "auth_expired_fallback"
            fallback.message = "登录已失效，请重新登录。" + fallback.message
            fallback.connected = False
            fallback.use_authenticated = False
            fallback.diagnostic_stage = "authenticated_expired_fallback"
            fallback.authenticated_http_status = status
            fallback.request_mode = "anonymous_fallback"
            return fallback

        auth_stage = "context_start"
        response_status: int | None = None
        api_fallback_reason: str | None = None
        try:
            if provider in CURRENT_BROWSER_PROVIDERS:
                response = await video_topic_search.timed_search_step(provider, request_id, "extension_lookup", topic_extension.request(
                    browser_sessions._extension_client(provider), provider,
                    "searchBackground" if provider == "douyin" else "searchExisting", query=query, page=page_number,
                    **({"timeRange": time_range} if provider == "douyin" and time_range in {"24h", "7d"} else {}),
                    **({"searchId": search_id} if provider == "douyin" and page_number > 1 and search_id else {}),
                ))
                if provider == "douyin" and response["state"] != "connected":
                    reason = {"closed": "outdated", "signedOut": "login", "verify": "restricted"}.get(
                        response["state"], response.get("failure"))
                    if response["state"] == "verify":
                        if response.get("httpStatus") == 429:
                            reason = "rate_limit"
                        elif response.get("failure") in ("risk", "verification", "rate_limit"):
                            reason = response["failure"]
                    messages = {
                        "outdated": "请更新并重新加载 TabKeep 扩展后再搜索。",
                        "login": "请在「管理平台账号」中重新连接抖音。",
                        "restricted": "平台限制了后台搜索，请稍后重试。",
                        "check_login": "请在「管理平台账号」中检查抖音登录状态。",
                        "risk": "本次后台搜索被抖音风控拦截，请稍后重试。",
                        "verification": "抖音要求安全验证，请先在抖音完成验证。",
                        "rate_limit": "请求过于频繁，请稍后重试。",
                        "platform": "抖音暂时无法完成搜索，请稍后重试。",
                        "timeout": "抖音响应超时，请稍后重试。",
                        "extension_timeout": "扩展响应超时，请检查浏览器连接。",
                        "offline": "请连接浏览器扩展后再搜索。",
                        "network": "扩展未收到抖音响应，请检查浏览器网络或代理设置后重试。",
                        **topic_extension.DOUYIN_ACCESS_ERRORS,
                        "redirect": "抖音要求跳转，请在已连接的浏览器中检查抖音登录或验证提示后重试。",
                        "body_read": "抖音已响应，但读取结果时连接中断，请稍后重试。",
                        "empty_body": "平台返回了空响应，请稍后重试。",
                        "http": "暂时无法访问抖音，请稍后重试。",
                        "format": "暂时无法识别抖音返回的搜索结果。",
                    }
                    if not isinstance(reason, str) or reason not in messages:
                        reason = "format"
                    state = "login_required" if reason == "login" else (
                        "timeout" if reason in {"timeout", "extension_timeout"} else "error")
                    if reason == "login":
                        await browser_sessions.expire(provider)
                    elif reason in topic_extension.DOUYIN_ACCESS_ERRORS or reason == "offline":
                        browser_sessions._session_states[provider] = "unavailable"
                        browser_sessions._session_errors[provider] = messages[reason]
                        connected = False
                    code = response.get("code")
                    diagnostic = reason.upper()
                    if type(code) is int and 0 <= code <= 999999:
                        diagnostic += f"_{code}"
                    return ProviderResult([], state, messages[reason], connected=connected and reason != "login",
                                          use_authenticated=reason != "login", request_mode="authenticated",
                                          diagnostic_stage="douyin_background", error_code=diagnostic,
                                          http_status=response.get("httpStatus"))
                if response["state"] in {"closed", "unknown", "error"}:
                    if provider == "zhihu":
                        status = response.get("httpStatus")
                        failure = response.get("failure")
                        reason = "unknown"
                        if response["state"] == "closed":
                            reason = "extension_outdated"
                            message = "请重新加载或更新 TabKeep 扩展后再搜索。"
                        elif failure == "timeout":
                            reason = "timeout"
                            message = "搜索超时，请稍后重试。"
                        elif failure == "format":
                            reason = "format"
                            message = "未能识别搜索结果，请在知乎确认登录状态。"
                        elif failure == "network":
                            reason = "network"
                            message = "无法连接搜索服务，请检查网络和扩展的网站访问权限。"
                        elif status in (403, 429):
                            reason = "restricted"
                            message = f"账号搜索暂时受限（HTTP {status}），请稍后重试。"
                        else:
                            message = "知乎账号搜索暂时不可用，请检查浏览器连接后重试。"
                        return ProviderResult([], "error", message, connected=connected,
                                              use_authenticated=True, request_mode="authenticated",
                                              diagnostic_stage="zhihu_background", http_status=status, error_code=reason)
                    fallback = await _anonymous_search(provider, query, page_number, request_id)
                    fallback.connected = connected
                    fallback.use_authenticated = False
                    fallback.request_mode = "anonymous_fallback"
                    if fallback.state in {"success", "empty"}:
                        fallback.diagnostic_stage = "no_existing_search_tab"
                    return fallback
                if response["state"] == "signedOut":
                    return await expired_search(None)
                if response["state"] != "connected":
                    browser_sessions._session_states[provider] = "unavailable"
                    return ProviderResult([], "error", "请在平台页面确认登录或完成验证，再重新检测。",
                                          diagnostic_stage="extension_check", request_mode="authenticated")
                browser_sessions._remember_verified(provider)
                if provider == "bilibili" and not response.get("videoCardsVersion"):
                    # 旧版会把导航区的视频当作搜索结果，且没有一级评论接口。
                    fallback = await _anonymous_search(provider, query, page_number, request_id)
                    fallback.request_mode = "anonymous_fallback"
                    fallback.diagnostic_stage = "legacy_extension_public_search"
                    fallback.connected = True
                    fallback.message = (
                        "扩展尚未更新，暂用公开搜索，评论可能不完整。请先保存工作空间，再更新扩展。"
                        + fallback.message
                    )
                    return fallback
                items = topic_extension.items(provider, response)
                for item in items:
                    item["publishedAt"] = _normalize_page_time(str(item["publishedAt"] or ""))
                has_more = len(items) >= SEARCH_LIMIT and provider not in {"douyin", "kuaishou"}
                if provider in {"zhihu", "douyin"} and isinstance(response.get("hasMore"), bool):
                    has_more = response["hasMore"]
                return ProviderResult(items, "success" if items else "empty",
                                      "" if items else "未找到匹配结果。",
                                      has_more,
                                      douyin_search_id=_douyin_search_id(response.get("searchId")) if provider == "douyin" else "",
                                      connected=True, use_authenticated=True, request_mode="authenticated")
            _context, page = await browser_sessions.authenticated_page(provider)
            if provider == "weibo":
                auth_stage = "weibo_search"
                result = await _search_weibo(_context, query, page_number, True)
                if result.state == "login_required":
                    await browser_sessions.expire(provider)
                    result.connected = result.use_authenticated = False
                return result
            if provider == "tieba":
                auth_stage = "api_request"
                try:
                    if page is None:
                        raise RuntimeError("贴吧登录页未建立")
                    response_status, response_text = await _fetch_tieba_search_response(page, query, page_number)
                    if response_status in {403, 429}:
                        return ProviderResult(
                            [], "error", f"平台搜索受限（HTTP {response_status}）；TabKeep 不会绕过访问限制。",
                            connected=True,
                            use_authenticated=True,
                            diagnostic_stage="authenticated_api_http_response",
                            http_status=response_status,
                            request_mode="authenticated",
                        )
                    if response_status == 401:
                        raise _LoginExpired
                    if response_status == 200:
                        try:
                            payload = json.loads(response_text)
                            items = _extract_tieba_api_items(payload)
                        except json.JSONDecodeError:
                            api_fallback_reason = "api_json_parse"
                        except _TiebaApiResponseError as exc:
                            if exc.stage == "api_platform_error":
                                return ProviderResult(
                                    [], "error", "贴吧搜索接口返回错误；请稍后重试。",
                                    connected=True,
                                    use_authenticated=True,
                                    diagnostic_stage="authenticated_api_platform_error",
                                    http_status=response_status,
                                    error_code=exc.error_code,
                                    request_mode="authenticated",
                                )
                            api_fallback_reason = exc.stage
                        else:
                            return ProviderResult(
                                items,
                                "success" if items else "empty",
                                "" if items else "登录搜索没有匹配结果。",
                                len(items) >= SEARCH_LIMIT,
                                connected=True,
                                use_authenticated=True,
                                diagnostic_stage="api_result_parse",
                                http_status=response_status,
                                request_mode="authenticated_api",
                            )
                    else:
                        api_fallback_reason = "api_http_fallback"
                except _LoginExpired:
                    raise
                except _TiebaApiResponseError as exc:
                    api_fallback_reason = exc.stage
                except (asyncio.TimeoutError, browser_timeout()):
                    api_fallback_reason = "api_timeout"
                except Exception:
                    api_fallback_reason = "api_request_error"

            auth_stage = "navigation"
            page_url = _SEARCH_URLS[provider](query, page_number)
            response = await page.goto(
                page_url,
                wait_until="domcontentloaded",
                timeout=SEARCH_TIMEOUT_SECONDS * 1000,
            )
            response_status = response.status if response else None
            body = ""
            if response_status not in {401, 403, 412, 429}:
                auth_stage = "post_navigation_wait"
                await page.wait_for_timeout(800)
                auth_stage = "body_read"
                body = " ".join(
                    (await page.locator("body").inner_text(timeout=AUTHENTICATED_BODY_READ_TIMEOUT_MS)).split()
                )[:12000]
            if response_status in {403, 412, 429}:
                return ProviderResult(
                    [], "error", f"平台搜索受限（HTTP {response_status}）；TabKeep 不会绕过访问限制。",
                    connected=True,
                    use_authenticated=True,
                    diagnostic_stage="http_response",
                    http_status=response_status,
                    request_mode="authenticated",
                )
            if response_status == 401:
                return await expired_search(response_status)
            if _is_challenge(body):
                return ProviderResult(
                    [], "error", "平台要求安全验证或限制了访问；TabKeep 不会绕过验证。",
                    connected=True,
                    use_authenticated=True,
                    diagnostic_stage="authenticated_challenge",
                    http_status=response_status,
                    request_mode="authenticated",
                )
            auth_stage = "result_parse"
            items = await _extract_page_items(page, provider)
            if _login_wall(page.url, "" if items else body):
                return await expired_search(response_status)
            return ProviderResult(
                items,
                "success" if items else "empty",
                "" if items else "登录搜索没有匹配结果。",
                len(items) >= SEARCH_LIMIT and provider not in {"douyin", "kuaishou"},
                connected=True,
                use_authenticated=True,
                diagnostic_stage=f"authenticated_{api_fallback_reason}_dom_fallback" if api_fallback_reason else "result_parse",
                http_status=response_status,
                request_mode="authenticated_dom_fallback" if api_fallback_reason else "authenticated",
            )
        except _LoginExpired:
            return await expired_search(response_status)
        except _ProviderRequestFailure as exc:
            if exc.state == "login_required" or exc.http_status == 401:
                return await expired_search(exc.http_status)
            return ProviderResult(
                [],
                "error",
                exc.message or "授权搜索暂不可用。",
                connected=True,
                use_authenticated=True,
                diagnostic_stage=exc.stage,
                http_status=exc.http_status if isinstance(exc.http_status, int) else None,
                error_type=exc.error_type,
                error_code=exc.error_code,
                request_mode="authenticated_api",
            )
        except Exception as exc:
            if provider == "douyin":
                return ProviderResult([], "error", "浏览器搜索未完成，请检查扩展连接后重试。",
                                      diagnostic_stage="douyin_browser_error", request_mode="browser",
                                      error_type=type(exc).__name__)
            timed_out = isinstance(exc, browser_timeout())
            if auth_stage == "context_start":
                await browser_sessions.mark_unavailable(provider, exc)
            fallback = await _anonymous_search(provider, query, page_number, request_id)
            if timed_out and fallback.http_status in {403, 412, 429}:
                fallback.state = "timeout"
                fallback.message = f"授权搜索超时，匿名回退同时收到 HTTP {fallback.http_status}，平台限制了访问。"
            else:
                reason = "授权搜索超时" if timed_out else "暂时无法使用账号"
                fallback.message = f"{reason}，已改用匿名搜索。" + fallback.message
            fallback.connected = browser_sessions._is_connected(provider)
            fallback.use_authenticated = False
            api_prefix = f"{api_fallback_reason}_dom_" if provider == "tieba" and api_fallback_reason else ""
            kind = "timeout" if timed_out else "error"
            fallback.diagnostic_stage = f"authenticated_{api_prefix}{auth_stage}_{kind}_fallback"
            fallback.authenticated_http_status = response_status
            fallback.error_type = type(exc).__name__
            fallback.error_code = _safe_error_code(exc)
            fallback.request_mode = "anonymous_fallback"
            return fallback
    result = await _anonymous_search(provider, query, page_number, request_id)
    result.connected = connected
    result.use_authenticated = False
    if use_authenticated and not connected:
        result.message = ("未连接账号，已按匿名方式搜索。" + (" " + result.message if result.message else "")).strip()
    return result


def _local_items(rows: list[dict[str, object]]) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for row in rows:
        published = str(row.get("published_at") or row.get("fetched_at") or "") or None
        items.append({
            "providerId": str(row.get("id") or ""),
            "title": str(row.get("title") or ""),
            "author": str(row.get("author") or "") or None,
            "publishedAt": published,
            "content": str(row.get("content") or "")[:2500],
            "imageUrl": str(row.get("image_url") or "") or None,
            "url": str(row.get("url") or "") or None,
            "sourceTitle": str(row.get("source_title") or "本地资讯"),
        })
    return items


def _search_outcome(result: ProviderResult) -> str:
    """按平台给出的状态和诊断字段区分限制、超时与其他异常。"""
    if result.state != "error":
        return result.state
    code = (result.error_code or "").upper()
    if result.http_status == 401:
        return "login_required"
    if (result.http_status in (403, 412, 429)
            or result.diagnostic_stage in {"challenge_detection", "authenticated_challenge", "limited", "extension_check"}
            or code.startswith(("RESTRICTED", "RISK", "VERIFICATION", "RATE_LIMIT"))):
        return "limited"
    if result.error_type == "TimeoutError" or "TIMEOUT" in code or result.http_status in (408, 504):
        return "timeout"
    return result.state


def _douyin_page_card(row: object) -> dict[str, Any] | None:
    if not isinstance(row, dict) or not isinstance(row.get("title"), str):
        return None
    title = row["title"].strip()[:500]
    if not title:
        return None
    author = str(row.get("author") or "").strip()[:100]
    url = row.get("url")
    if isinstance(url, str) and re.fullmatch(r"https://www\.douyin\.com/(?:video|note)/[0-9]{1,24}/?", url):
        url = url.rstrip("/")
        provider_id = url.removeprefix("https://www.douyin.com/")
    elif url in (None, "") and row.get("visibleCard") is True:
        # 页面只有文字时保留可见卡片，不拼接虚构的原文链接。
        url = None
        identity = json.dumps([title, author], ensure_ascii=False).encode("utf-8")
        provider_id = "card-" + hashlib.sha256(identity).hexdigest()[:24]
    else:
        return None
    try:
        published = _normalize_page_time(str(row.get("time") or "")[:80])
    except (OverflowError, ValueError):
        published = None
    return {"providerId": provider_id, "title": title, "author": author or None, "url": url,
            "content": str(row.get("content") or "")[:1200], "publishedAt": published}


async def _read_douyin_page(query: str, published_after: str | None) -> ProviderResult:
    """只读取已绑定浏览器里匹配的搜索页，不更新认证信息或调用搜索接口。"""
    client = browser_sessions._extension_client("douyin")
    if not client or not browser_sessions._has_saved_login("douyin") or not storage.get_news_search_preferences().get("douyin"):
        return ProviderResult([], "login_required", "请先连接抖音并启用「使用账号搜索」。",
                              diagnostic_stage="douyin_account_required")

    result = ProviderResult([], "error", "请在已配对的浏览器中手动打开同一关键词的抖音搜索结果页，等视频加载后重试。",
                            diagnostic_stage="douyin_existing_page", request_mode="existing_page",
                            error_code="PAGE_UNAVAILABLE")
    try:
        response = await asyncio.wait_for(
            topic_extension.request(client, "douyin", "searchExisting", query=query, page=1),
            timeout=PROVIDER_SEARCH_TIMEOUT_SECONDS,
        )
    except (RuntimeError, asyncio.TimeoutError):
        result.message = "请确认已配对的浏览器扩展在线，并手动打开同一关键词的抖音搜索结果页后重试。"
        return result
    state = response.get("state")
    failure = response.get("failure")
    if state == "verify":
        result.state, result.error_code = "limited", "VERIFICATION"
        result.message = "请在已配对的浏览器中检查抖音验证提示，确认页面可用后重试。"
        return result
    if state == "signedOut":
        result.state, result.error_code = "login_required", "LOGIN"
        result.message = "请在已配对的浏览器中登录抖音，再打开同一关键词的搜索结果页。"
        return result
    if failure:
        result.error_code = "PAGE_ERROR"
        if isinstance(failure, str) and failure in topic_extension.DOUYIN_ACCESS_ERRORS:
            result.message = topic_extension.DOUYIN_ACCESS_ERRORS[failure]
            result.error_code = failure.upper()
        return result
    # 旧扩展在页面上没识别出头像时也可能返回已经显示的公开视频卡片。
    rows = response.get("items")
    if state not in ("connected", "unknown") or not isinstance(rows, list):
        return result
    cards = [card for row in rows[:20] if (card := _douyin_page_card(row))]
    if not cards:
        return result
    seen: set[str] = set()
    for item in cards:
        published = item["publishedAt"]
        if published_after and (not published or not _within_range(published, published_after)):
            continue
        if item["providerId"] not in seen:
            seen.add(item["providerId"])
            result.items.append(item)
    result.error_code = None
    result.state = "success" if seen else "empty"
    result.douyin_page_client = client
    result.message = (f"已从打开的抖音搜索页读取 {len(seen)} 条公开内容。" if seen else
                      "当前抖音搜索页没有可确认符合时间范围的内容，请选择「不限时间」后重试。")
    return result


async def search_topics(
    query: str,
    providers: list[str],
    time_range: str,
    cursor_value: str | None,
    *,
    douyin_existing_page: bool = False,
) -> dict[str, Any]:
    """并行检索本地文章和已登记的公开站点适配器。"""
    if douyin_existing_page and (providers != ["douyin"] or cursor_value):
        raise ValueError("读取已打开的页面仅支持单独选择抖音，且不能翻页。")
    request_id = secrets.token_hex(4)
    clean_query = " ".join(query.split())
    selected = list(dict.fromkeys(providers))
    query_hash = _query_hash(clean_query, selected, time_range)
    cursor = _decode_cursor(cursor_value, query_hash)
    published_after = _range_start(time_range)
    preferences = storage.get_news_search_preferences()
    states: list[dict[str, Any]] = []
    output_items: list[dict[str, Any]] = []
    next_pages = dict(cursor.pages)
    next_douyin_id = cursor.douyin_search_id
    next_local_offset = cursor.local_offset
    total: int | None = None
    has_more = False

    if "local" in selected and cursor.pages.get("local", 1) != 0:
        local_started = time.perf_counter()
        rows, total = await asyncio.to_thread(
            db.search_items,
            clean_query,
            published_after,
            LOCAL_SEARCH_LIMIT,
            cursor.local_offset,
        )
        local_items = _local_items(rows)
        _log_provider_outcome(
            request_id,
            "local",
            ProviderResult(
                local_items,
                "success" if local_items else "empty",
                diagnostic_stage="sqlite_search",
                request_mode="local",
            ),
            round((time.perf_counter() - local_started) * 1000),
        )
        for item in local_items:
            item_key = _result_key("local", item.get("url"), str(item.get("providerId") or ""))
            output_items.append({
                **item,
                "key": item_key,
                "provider": "local",
                "providerTitle": item.get("sourceTitle") or PROVIDER_TITLES["local"],
            })
        next_local_offset += len(local_items)
        local_more = next_local_offset < total and next_local_offset < 20_000
        next_pages["local"] = 1 if local_more else 0
        has_more = has_more or local_more
        states.append({
            "provider": "local",
            "title": PROVIDER_TITLES["local"],
            "state": "success" if local_items else "empty",
            "message": f"本地共找到 {total} 条匹配资讯。" if total else "本地资讯中没有匹配结果。",
            "connected": False,
            "useAuthenticated": False,
        })
    elif "local" in selected:
        states.append({
            "provider": "local",
            "title": PROVIDER_TITLES["local"],
            "state": "empty",
            "message": "本地匹配结果已全部加载。",
            "connected": False,
            "useAuthenticated": False,
        })

    remote_providers = [
        provider
        for provider in selected
        if provider in {"tieba", "xiaoheihe", "zhihu", "weibo", *VIDEO_PROVIDERS}
    ]
    async def run_provider(provider: str) -> tuple[str, ProviderResult]:
        started = time.perf_counter()
        try:
            if douyin_existing_page:
                result = await _read_douyin_page(clean_query, published_after)
            elif cursor.pages.get(provider, 1) == 0:
                result = ProviderResult([], "empty", "该平台结果已全部加载。", diagnostic_stage="pagination_complete")
            else:
                preference = bool(preferences.get(provider, False))
                result = await asyncio.wait_for(
                    _search_provider(
                        provider,
                        clean_query,
                        cursor.pages.get(provider, 1),
                        preference,
                        request_id,
                        **({"time_range": time_range, "search_id": cursor.douyin_search_id} if provider == "douyin" else {}),
                    ),
                    timeout=PROVIDER_SEARCH_TIMEOUT_SECONDS,
                )
        except (asyncio.TimeoutError, browser_timeout()) as exc:
            result = ProviderResult(
                [], "timeout", "平台搜索超过时限，其他来源结果仍可继续使用。",
                diagnostic_stage="provider_timeout",
                error_type=type(exc).__name__,
                error_code=_safe_error_code(exc),
            )
        except Exception as exc:
            result = ProviderResult(
                [], "error", "平台搜索暂时失败，其他来源结果仍可继续使用。",
                diagnostic_stage="provider_dispatch",
                error_type=type(exc).__name__,
                error_code=_safe_error_code(exc),
            )
        result.state = _search_outcome(result)
        duration_ms = round((time.perf_counter() - started) * 1000)
        _log_provider_outcome(request_id, provider, result, duration_ms)
        return provider, result

    results = await asyncio.gather(*(run_provider(provider) for provider in remote_providers))
    for provider, provider_result in results:
        states.append({
            "provider": provider,
            "title": PROVIDER_TITLES[provider],
            "state": provider_result.state,
            "message": provider_result.message,
            "connected": provider in AUTH_PROVIDERS and browser_sessions._is_connected(provider),
            "useAuthenticated": provider_result.use_authenticated,
            "canReadExistingPage": bool(
                provider == "douyin" and preferences.get("douyin")
                and provider_result.http_status not in (401, 429)
                and re.fullmatch(r"(?:RESTRICTED|NETWORK|EMPTY_BODY|PAGE_UNAVAILABLE)(?:_\d+)?",
                                 provider_result.error_code or "")
                and browser_sessions._has_saved_login("douyin") and browser_sessions._extension_client("douyin")
            ),
        })
        current_page = cursor.pages.get(provider, 1)
        if provider == "douyin" and provider_result.state in {"success", "empty"}:
            next_douyin_id = provider_result.douyin_search_id if provider_result.has_more else ""
        if provider_result.state in {"error", "limited", "timeout", "login_required", "auth_expired_fallback"}:
            next_pages[provider] = current_page
        elif provider_result.has_more and current_page < MAX_CURSOR_PAGE:
            next_pages[provider] = current_page + 1
        else:
            next_pages[provider] = 0
        provider_more = provider_result.has_more and current_page < MAX_CURSOR_PAGE
        has_more = has_more or provider_more
        for item in provider_result.items:
            if not _within_range(item.get("publishedAt"), published_after):
                continue
            item_key = _result_key(provider, item.get("url"), str(item.get("providerId") or ""))
            output_items.append({
                **item,
                "key": item_key,
                "provider": provider,
                "providerTitle": PROVIDER_TITLES[provider],
            })

    for provider in ("tieba", "xiaoheihe", "zhihu", "weibo", "douyin", "bilibili", "kuaishou"):
        if provider not in selected:
            states.append({
                "provider": provider,
                "title": PROVIDER_TITLES[provider],
                "state": "not_selected",
                "message": "未选择该平台。",
                "connected": provider in AUTH_PROVIDERS and browser_sessions._is_connected(provider),
                "useAuthenticated": False,
            })

    seen = set(cursor.seen_keys)
    deduplicated: list[dict[str, Any]] = []
    current_keys: list[str] = []
    for item in output_items:
        item_key = str(item["key"])
        if item_key in seen:
            continue
        seen.add(item_key)
        current_keys.append(item_key)
        deduplicated.append(item)
    # 同一平台内新内容排前；平台分组次序由前端按状态栏平台顺序呈现。
    deduplicated.sort(
        key=lambda item: (
            ["local", "tieba", "xiaoheihe", "zhihu", "weibo", "douyin", "bilibili", "kuaishou"].index(
                str(item.get("provider"))
            ),
            -_sort_timestamp(item.get("publishedAt")),
        )
    )
    next_cursor = None
    if has_more:
        next_cursor = _encode_cursor(_SearchCursor(
            query_hash=query_hash,
            pages=next_pages,
            douyin_search_id=next_douyin_id,
            local_offset=next_local_offset,
            seen_keys=[*cursor.seen_keys, *current_keys][-CURSOR_KEY_LIMIT:],
        ))

    authenticated = {source for source, result in results if result.use_authenticated}

    async def collect_video_comments(provider: str, video_item: dict[str, Any]) -> list[dict[str, Any]]:
        return await collect_topic_comments(provider, video_item, authenticated)

    comment_task_id = page_task_id = None
    if douyin_existing_page:
        # 仅保留已筛选结果，前端必须单独提交本次读取中的视频键才会启动评论采集。
        client = next((result.douyin_page_client for source, result in results if source == "douyin"), "")
        if client and client == _douyin_comment_client():
            page_task_id = await video_comment_jobs.reserve_douyin_page(deduplicated, client, request_id)
    else:
        comment_task_id = await video_comment_jobs.create(
            deduplicated, collect_video_comments, request_id=request_id,
        )
    return {
        "requestId": request_id,
        "query": clean_query,
        "items": deduplicated,
        "states": states,
        "nextCursor": next_cursor,
        "localTotal": total,
        "commentTaskId": comment_task_id,
        "douyinPageCommentTaskId": page_task_id,
    }


def _douyin_comment_client() -> str:
    if storage.get_news_search_preferences().get("douyin") and browser_sessions._is_connected("douyin"):
        return browser_sessions._extension_client("douyin")
    return ""


def _douyin_visible_text(value: object, limit: int) -> str:
    return " ".join(value.split())[:limit] if isinstance(value, str) else ""


def _douyin_visible_comments(video_id: str, url: str, rows: list[Any]) -> list[dict[str, Any]]:
    comments: dict[str, dict[str, Any]] = {}
    for row in rows[:60]:
        if not isinstance(row, dict):
            continue
        content = _douyin_visible_text(row.get("content"), 2000)
        if not content:
            continue
        author = _douyin_visible_text(row.get("author"), 100)
        # 页面文字不一定包含评论编号。排除会变化的时间和点赞数，重复读取时保留同一个键。
        identity = json.dumps([author, content]).encode("utf-8")
        key = f"douyin:page:{video_id}:" + hashlib.sha256(identity).hexdigest()[:24]
        if key in comments:
            continue
        try:
            published = _normalize_page_time(_douyin_visible_text(row.get("time"), 80))
        except (ValueError, OverflowError):
            published = None
        likes = row.get("likeCount")
        comments[key] = {
            "key": key, "author": author or None, "content": content, "publishedAt": published,
            "likeCount": likes if type(likes) is int and 0 <= likes <= 2**53 - 1 else None,
            "url": url,
        }
        if len(comments) == 20:
            break
    return list(comments.values())


async def read_douyin_page_comments(query: str) -> dict[str, Any]:
    """只读取已配对浏览器里的可见评论，不请求平台接口或创建评论任务。"""
    client = _douyin_comment_client()
    if not client:
        return {"state": "login_required", "message": "请先连接抖音并启用「使用账号搜索」。"}
    try:
        response = await topic_extension.request(client, "douyin", "commentsExisting", query=query)
    except (RuntimeError, asyncio.TimeoutError):
        return {"state": "error", "message": topic_extension.OFFLINE}
    if client != _douyin_comment_client():
        return {"state": "login_required", "message": "抖音账号连接已变化，请确认后重新读取。"}
    state = response.get("state")
    if state == "signedOut":
        return {"state": "login_required", "message": "请在已配对的浏览器中登录抖音后重新读取。"}
    if state == "verify":
        return {"state": "limited", "message": "请先在抖音页面完成验证，再读取评论。"}
    failure = response.get("failure")
    empty = {"state": "empty", "message": "请手动展开视频评论区，确保评论文字可见后重新读取。"}
    if state == "unknown" and failure == "no_comments":
        return empty
    video_id, source, rows = response.get("videoId"), response.get("source"), response.get("comments")
    if (state != "connected" or failure or source not in ("video", "search")
            or not isinstance(video_id, str) or not re.fullmatch(r"[0-9]{1,24}", video_id)
            or not isinstance(rows, list)):
        messages = {
            "no_video": "请在已配对的浏览器中打开一个抖音视频，并展开评论区。",
            "multiple_videos": "请选择要读取的抖音视频标签页，或只保留一个视频页面。",
            "different_query": "抖音搜索页的关键词与当前话题不一致，请在对应搜索页打开视频。",
            "page_changed": "抖音页面已变化，请确认当前视频后重新读取。",
            "loading": "抖音视频尚在加载，请等评论显示后重新读取。",
            "ambiguous": "无法确认评论所属的视频，请只展开当前视频的评论区后重试。",
            "read_failed": "无法读取抖音视频页面，请确认视频和评论区仍然打开后重试。",
            **topic_extension.DOUYIN_ACCESS_ERRORS,
        }
        message = messages.get(failure) if isinstance(failure, str) else None
        return {"state": "error", "message": message or "当前扩展未返回可识别的视频信息，请更新并重新加载 TabKeep 扩展。"}
    url = f"https://www.douyin.com/video/{video_id}"
    comments = _douyin_visible_comments(video_id, url, rows)
    if not comments:
        return empty
    item = {
        "key": _result_key("douyin", url, video_id), "url": url,
        "provider": "douyin", "providerTitle": PROVIDER_TITLES["douyin"],
        "title": _douyin_visible_text(response.get("title"), 500) or "抖音视频",
        "author": _douyin_visible_text(response.get("author"), 100) or None,
    }
    label = "当前视频" if source == "video" else "搜索页中的视频"
    return {"state": "success", "source": source, "item": item, "comments": comments,
            "message": f"已从{label}读取 {len(comments)} 条可见评论。"}


async def retry_topic_comments(task_id: str, provider: str, keys: list[str] | None) -> None:
    if provider == "douyin":
        await video_comment_jobs.retry(
            task_id, provider, collect_topic_comments, keys=keys, client=_douyin_comment_client(),
        )
    elif keys is not None:
        raise ValueError("仅支持选择已读取的抖音视频。")
    else:
        await video_comment_jobs.retry(task_id, provider, collect_topic_comments)


async def collect_topic_comments(
    provider: str, video_item: dict[str, Any], authenticated: set[str] | None = None,
) -> list[dict[str, Any]]:
    """初次采集沿用搜索授权，手动补采重新核验当前平台偏好和连接。"""
    if provider == "bilibili" and time.monotonic() < browser_sessions.bilibili_comments_resume_at:
        raise VideoCommentCollectionError("limited", "B 站暂时限制了评论读取。", True, "BILIBILI_COOLDOWN")
    try:
        return await _read_video_comments(provider, video_item, authenticated)
    except VideoCommentCollectionError as exc:
        if provider == "bilibili" and exc.state == "limited":
            browser_sessions.bilibili_comments_resume_at = time.monotonic() + 300
        raise


async def _read_video_comments(
    provider: str, video_item: dict[str, Any], authenticated: set[str] | None,
) -> list[dict[str, Any]]:
    if provider == "tieba":
        from services.news.tieba import thread_comments
        return await thread_comments(video_item.get("url") or "")
    if provider == "douyin":
        client = _douyin_comment_client()
        if (authenticated is not None and provider not in authenticated) or not client:
            raise VideoCommentCollectionError("login_required", "请连接抖音并启用账号搜索。", True)
        if video_item.get("boundClient", client) != client:
            raise VideoCommentCollectionError("login_required", "请连接读取该页面时的抖音账号。", True)
        return await topic_extension.comments(client, provider, video_item)
    use_authenticated = (
        (authenticated is None or provider in authenticated)
        and storage.get_news_search_preferences().get(provider, False)
        and browser_sessions._is_connected(provider)
    )
    if provider == "zhihu":
        if not use_authenticated:
            raise VideoCommentCollectionError("login_required", "请连接知乎并启用账号搜索。", True)
        return await topic_extension.zhihu_comments(browser_sessions._extension_client(provider), video_item)
    if use_authenticated:
        if provider == "weibo":
            try:
                context, _ = await browser_sessions.authenticated_page(provider)
            except _LoginExpired as exc:
                raise VideoCommentCollectionError(
                    "login_required", "微博登录已失效，请重新扫码登录。", True,
                ) from exc
            return await weibo_search.comments(context, video_item)
        if provider == "bilibili":
            return await topic_extension.comments(browser_sessions._extension_client(provider), provider, video_item)
    with browser_sessions.anonymous_use():
        browser = await browser_sessions._ensure_browser()
        context = await browser.new_context()
        try:
            if provider == "weibo":
                return await weibo_search.comments(context, video_item)
            if provider == "xiaoheihe":
                return await xiaoheihe_search.comments(context, video_item)
            return await video_topic_search.collect_video_comments(provider, video_item, context)
        finally:
            await context.close()


async def close() -> None:
    """关闭浏览器资源；持久登录配置保留在本机，供下次显式启用时使用。"""
    await video_comment_jobs.close()
    await browser_sessions.close()
