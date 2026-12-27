"""只读取小黑盒公开网页自行加载的帖子和一级评论。"""
from __future__ import annotations
import asyncio
import re
from urllib.parse import urlencode, urlsplit

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from playwright.async_api import BrowserContext, Page, Response

from services.news.browser_runtime import browser_timeout

from services.news.xiaoheihe import _clean_text, _published_at
from services.news.video_comment_jobs import VideoCommentCollectionError

ORIGIN = "https://www.xiaoheihe.cn"
SEARCH_PATH = "/bbs/app/api/general/search/v1"
THREAD_PATH = "/bbs/app/link/tree"
POST = re.compile(r"https://www\.xiaoheihe\.cn/app/bbs/link/([0-9]+)")
PAGE_SIZE = 10
MAX_PAGES = 5


class PublicPageError(Exception):
    def __init__(self, message: str, state: str = "failed"):
        super().__init__(message)
        self.state = state


def _result(data: dict) -> dict:
    status = data.get("status")
    if status in ("show_captcha", "captcha", "limit", "too_many_requests"):
        raise PublicPageError("小黑盒要求安全验证或限制访问，已暂停读取。", "limited")
    if status in ("login", "need_login", "login_required", "not_login"):
        raise PublicPageError("小黑盒要求登录，请打开原帖查看。", "login_required")
    if status != "ok" or not isinstance(data.get("result"), dict):
        raise PublicPageError("小黑盒暂未返回可用内容。")
    return data["result"]


async def _open(page: Page, url: str, path: str) -> asyncio.Queue:
    responses = asyncio.Queue()

    def capture(response: Response):
        parsed = urlsplit(response.url)
        if (parsed.scheme == "https" and parsed.hostname in {"api.xiaoheihe.cn", "www.xiaoheihe.cn"}
                and parsed.path.rstrip("/") == path and response.request.resource_type in {"xhr", "fetch"}):
            responses.put_nowait(response)

    page.on("response", capture)
    response = await page.goto(url, wait_until="domcontentloaded", timeout=12000)
    if response and response.status in (403, 412, 429):
        raise PublicPageError("小黑盒限制了本次访问，请稍后重试。", "limited")
    if not page.url.startswith(ORIGIN + "/app/"):
        raise PublicPageError("小黑盒未打开预期页面。")
    return responses


async def _read(responses: asyncio.Queue) -> dict:
    response = await asyncio.wait_for(responses.get(), 8)
    if response.status in (403, 412, 429):
        raise PublicPageError("小黑盒限制了本次访问，请稍后重试。", "limited")
    data = await response.json()
    if not isinstance(data, dict):
        raise PublicPageError("无法识别小黑盒返回的内容。")
    return _result(data)


def _author(row):
    user = row.get("user")
    if not isinstance(user, dict):
        return None
    return _clean_text(user.get("username") or user.get("nickname"))[:100] or None


def posts(data: dict) -> list[dict]:
    if not isinstance(data.get("items"), list):
        raise PublicPageError("未识别到小黑盒帖子列表。")
    rows = {}
    for entry in data["items"]:
        if not isinstance(entry, dict) or entry.get("type") != "link":
            continue
        info = entry.get("info")
        if not isinstance(info, dict):
            continue
        key = str(info.get("linkid", ""))
        if not re.fullmatch(r"[0-9]{1,24}", key):
            continue
        text = _clean_text(info.get("description"))[:1200]
        title = _clean_text(info.get("title"))[:500]
        topics = info.get("topics")
        topic = next((_clean_text(t.get("name")) for t in topics if isinstance(t, dict)), "") if isinstance(topics, list) else ""
        count = str(info.get("comment_num"))
        rows[key] = {
            "providerId": key, "title": title or text[:80] or "小黑盒帖子",
            "content": text if title else "", "author": _author(info),
            "publishedAt": _published_at(info.get("create_at") or info.get("modify_at")),
            "url": f"{ORIGIN}/app/bbs/link/{key}", "topicName": topic[:80] or None,
            "commentCount": int(count) if re.fullmatch(r"[0-9]{1,10}", count) else None,
        }
    return list(rows.values())


async def search(context: BrowserContext, query: str, number: int) -> tuple[list[dict], bool]:
    if not 1 <= number <= MAX_PAGES:
        return [], False
    page = await context.new_page()
    try:
        url = ORIGIN + "/app/search/list?" + urlencode({"q": query, "search_type": "link"})
        responses = await _open(page, url, SEARCH_PATH)
        links = page.locator('a[href*="/bbs/link/"]')
        # 网页按滚动分批加载。短期浏览器上下文不跨请求保存。
        for index in range(number):
            if index and responses.empty():
                await links.last.scroll_into_view_if_needed(timeout=3500)
                await page.mouse.wheel(0, 3000)
            data = await _read(responses)
            rows = posts(data)
            more = len(rows) >= PAGE_SIZE and not data.get("bottom_tips")
            if index + 1 < number and not more:
                return [], False
        if rows:
            try:
                await page.locator(f'a[href*="/bbs/link/{rows[0]["providerId"]}"]').first.wait_for(state="attached", timeout=1500)
            except browser_timeout():
                pass
            likes = await links.evaluate_all("""els => Object.fromEntries(els.map(e => [
                e.origin + e.pathname, e.querySelector('.bbs-new-style-bottom__like')?.innerText.trim()
            ]))""")
            for row in rows:
                label = likes.get(row["url"])
                if isinstance(label, str) and re.fullmatch(r"\d+(?:\.\d+)?[万亿千kKwW]?\+?", label):
                    row["likeLabel"] = label[:16]
        return rows, more and number < MAX_PAGES
    finally:
        await page.close()


def top_comments(data: dict) -> list[dict]:
    threads = data.get("comments")
    if not isinstance(threads, list):
        raise PublicPageError("小黑盒未提供可读取的评论列表。")
    results = {}
    for thread in threads[:100]:
        if not isinstance(thread, dict):
            continue
        root = thread.get("comment", thread)
        if isinstance(root, list):
            root = root[0] if root else None
        if not isinstance(root, dict) or str(root.get("parent_id") or root.get("parentid") or 0) != "0":
            continue
        key = str(root.get("commentid") or root.get("comment_id") or root.get("id") or "")
        text = _clean_text(root.get("text") or root.get("content"))
        if not key or not text:
            continue
        likes = str(root.get("like_count", root.get("up")))
        results[key] = {
            "key": "xiaoheihe:" + key[:80], "content": text[:2000], "author": _author(root),
            "likeCount": int(likes) if re.fullmatch(r"[0-9]{1,12}", likes) else None,
            "publishedAt": _published_at(root.get("create_at")), "url": None,
        }
    if threads and not results:
        raise PublicPageError("无法识别小黑盒一级评论。")
    return sorted(results.values(), key=lambda row: row["likeCount"] if row["likeCount"] is not None else -1, reverse=True)[:10]


async def comments(context: BrowserContext, item: dict) -> list[dict]:
    url = item.get("url") or ""
    if not POST.fullmatch(url):
        raise VideoCommentCollectionError("failed", "无法识别小黑盒原帖地址。")
    page = await context.new_page()
    try:
        responses = await _open(page, url, THREAD_PATH)
        return top_comments(await _read(responses))
    except PublicPageError as exc:
        raise VideoCommentCollectionError(exc.state, str(exc), exc.state != "failed") from exc
    except (asyncio.TimeoutError, browser_timeout()) as exc:
        raise VideoCommentCollectionError("failed", "小黑盒评论加载超时。") from exc
    finally:
        await page.close()
