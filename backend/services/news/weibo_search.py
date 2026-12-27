"""从微博网页的搜索卡片和原帖自行加载的评论中提取公开内容。"""
from __future__ import annotations
import asyncio
import re
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from urllib.parse import parse_qs, urlsplit

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from playwright.async_api import BrowserContext, Page, Response

from services.news.browser_runtime import browser_timeout

from services.news.video_comment_jobs import VideoCommentCollectionError
from services.news.xiaoheihe import _clean_text

POST_URL = re.compile(r"https://(?:www\.)?weibo\.com/(\d{1,24}/[A-Za-z0-9]{5,24})/?")
LOGIN_HOSTS = {"passport.weibo.com", "passport.weibo.cn", "login.sina.com.cn"}
CHINA = timezone(timedelta(hours=8))


def access_state(url: str, title: str, body: str, status: int | None) -> str | None:
    parsed = urlsplit(url)
    if status in {403, 412, 429} or any(t in title for t in ("安全验证", "访问受限", "验证码")):
        return "limited"
    if any(t in body for t in ("访问过于频繁", "请完成安全验证", "请完成以下验证", "拖动滑块完成")):
        return "limited"
    if (status == 401 or parsed.hostname in LOGIN_HOSTS or parsed.path.startswith(("/login", "/signin"))
            or "扫描二维码登录" in body or "登录后查看" in body):
        return "login_required"
    if status and status >= 400:
        return "failed"
    return None


def published(value: str) -> str | None:
    value = value.split("来自")[0].strip()
    now = datetime.now(CHINA)
    relative = re.fullmatch(r"(\d+)\s*(秒|分钟|小时|天)前", value)
    try:
        if relative:
            seconds = {"秒": 1, "分钟": 60, "小时": 3600, "天": 86400}[relative[2]]
            stamp = now - timedelta(seconds=int(relative[1]) * seconds)
        elif value == "刚刚":
            stamp = now
        else:
            for label, offset in (("今天", 0), ("昨天", 1)):
                value = value.replace(label, (now - timedelta(days=offset)).strftime("%Y-%m-%d"))
            value = re.sub(r"[年月]", "-", value).replace("日", "").strip()
            short = bool(re.match(r"^\d{1,2}-\d{1,2}(?: |$)", value))
            if short:
                value = f"{now.year}-{value}"
            value = re.sub(r"-(\d)(?=[- ]|$)", r"-0\1", value)
            try:
                stamp = datetime.fromisoformat(value)
            except ValueError:
                stamp = parsedate_to_datetime(value)
            if stamp.tzinfo is None:
                stamp = stamp.replace(tzinfo=CHINA)
            if short and stamp > now + timedelta(days=1):
                stamp = stamp.replace(year=now.year - 1)
        return stamp.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    except (TypeError, ValueError, OverflowError):
        return None


def count_label(value: str) -> str | None:
    match = re.search(r"\d{1,12}(?:\.\d+)?[万亿]?\+?", value.replace(",", ""))
    return match[0] if match else None


async def search(page: Page, url: str) -> tuple[list[dict], bool, str | None]:
    response = await page.goto(url, wait_until="domcontentloaded", timeout=18000)
    cards = page.locator('.card-wrap[mid]')
    try:
        await page.locator('.card-wrap[mid], .card-no-result, .m-error, input[type=password], .login_wrap').first.wait_for(
            state="attached", timeout=3500
        )
    except browser_timeout():
        pass
    body = (await page.locator("body").inner_text(timeout=4000))[:12000]
    state = access_state(page.url, await page.title(), "" if await cards.count() else body,
                         response.status if response else None)
    if state or urlsplit(page.url).hostname != "s.weibo.com":
        return [], False, state or "failed"
    raw = await cards.evaluate_all("""cards => cards.map(card => {
      const date = card.querySelector('.from a[href]')
      const full = card.querySelector('[node-type="feed_list_content_full"]')
      const text = full || card.querySelector('[node-type="feed_list_content"], .content .txt')
      const actions = card.querySelectorAll('.card-act li')
      return {
        href: date ? date.origin + date.pathname : '',
        time: date?.title || date?.innerText || '',
        text: text?.textContent?.trim() || '',
        author: card.querySelector('.info .name')?.innerText?.trim() || '',
        likes: actions[actions.length-1]?.innerText || '',
        replies: actions[actions.length-2]?.innerText || ''
      }
    })""")
    posts = {}
    for row in raw:
        match = POST_URL.fullmatch(row["href"])
        text = re.sub(r"\s*(?:展开全文|收起全文)\s*[cCdD]?\s*$", "", row["text"]).strip()
        if not match or not text:
            continue
        key = match[1]
        title = text.splitlines()[0][:70]
        posts[key] = {
            "providerId": key, "url": "https://weibo.com/" + key, "title": title,
            "content": text[len(title):].strip()[:1800], "author": row["author"][:100] or None,
            "publishedAt": published(row["time"]), "likeLabel": count_label(row["likes"]),
            "commentLabel": count_label(row["replies"]),
        }
    if not posts and not any(s in body for s in ("未找到", "没有找到", "没有搜到", "找不到", "暂无结果")):
        return [], False, "failed"
    more = await page.locator("a.next[href], .m-page a:has-text('下一页')").count() > 0
    return list(posts.values()), more, None


def ranked_comments(payload: dict) -> list[dict]:
    if not isinstance(payload, dict):
        raise VideoCommentCollectionError("failed", "微博未返回评论列表。")
    if payload.get("ok") in (0, "0", False):
        raise VideoCommentCollectionError("limited", "微博暂未允许读取评论，请打开原帖查看。", True)
    if not isinstance(payload.get("data"), list):
        raise VideoCommentCollectionError("failed", "微博未返回可识别的评论列表。")
    rows = {}
    for entry in payload["data"][:100]:
        if not isinstance(entry, dict):
            continue
        key = str(entry.get("idstr") or entry.get("id") or "")
        root = str(entry.get("rootidstr") or entry.get("rootid") or "0")
        if not key.isdecimal() or root not in ("0", key) or entry.get("reply_comment"):
            continue
        text = entry.get("text_raw") or _clean_text(entry.get("text"))
        if not isinstance(text, str) or not text.strip():
            continue
        user = entry.get("user")
        likes = str(entry.get("like_counts", entry.get("like_count")))
        rows[key] = {
            "key": "weibo:" + key[:32], "content": text.strip()[:2000],
            "author": str(user.get("screen_name") or "")[:100] or None if isinstance(user, dict) else None,
            "likeCount": int(likes) if re.fullmatch(r"[0-9]{1,12}", likes) else None,
            "publishedAt": published(str(entry.get("created_at") or "")), "url": None,
        }
    if payload["data"] and not rows:
        raise VideoCommentCollectionError("failed", "无法识别微博一级评论。")
    return sorted(rows.values(), key=lambda r: r["likeCount"] if r["likeCount"] is not None else -1, reverse=True)[:10]


async def comments(context: BrowserContext, item: dict) -> list[dict]:
    url = item.get("url") or ""
    if not POST_URL.fullmatch(url):
        raise VideoCommentCollectionError("failed", "无法识别微博原帖地址。")
    page = await context.new_page()
    responses = asyncio.Queue()

    def capture(response: Response):
        parsed = urlsplit(response.url)
        if (parsed.scheme == "https" and parsed.hostname in {"weibo.com", "www.weibo.com"}
                and parsed.path == "/ajax/statuses/buildComments"
                and parse_qs(parsed.query).get("fetch_level", ["0"])[0] == "0"):
            responses.put_nowait(response)

    page.on("response", capture)
    try:
        nav = await page.goto(url, wait_until="domcontentloaded", timeout=12000)
        if POST_URL.fullmatch(page.url.split("?")[0]) and responses.empty():
            await page.mouse.wheel(0, 650)
            try:
                response = await asyncio.wait_for(responses.get(), 6)
            except asyncio.TimeoutError:
                response = None
        else:
            response = responses.get_nowait() if not responses.empty() else None
        status = response.status if response else nav.status if nav else None
        body = "" if response else (await page.locator("body").inner_text(timeout=3000))[:2500]
        state = access_state(page.url, await page.title(), body, status)
        if state == "login_required":
            raise VideoCommentCollectionError(state, "请先在「管理平台账号」中授权微博。", True)
        if state == "limited":
            raise VideoCommentCollectionError(state, "微博要求安全验证，已暂停读取评论。", True)
        post = POST_URL.fullmatch(page.url.split("?")[0])
        if not post or post[1] != POST_URL.fullmatch(url)[1]:
            raise VideoCommentCollectionError("failed", "未能打开对应的微博原帖。")
        if state or not response:
            if not state and "暂无评论" in body:
                return []
            raise VideoCommentCollectionError("failed", "微博暂未显示评论，请打开原帖查看。")
        return ranked_comments(await response.json())
    except browser_timeout() as exc:
        raise VideoCommentCollectionError("failed", "微博评论加载超时。") from exc
    finally:
        await page.close()
