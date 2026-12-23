"""Public platform charts. Keep only the most recent successful snapshot in memory."""
import asyncio
import hashlib
import time
from html import unescape
from urllib.parse import quote, urljoin, urlsplit

import httpx
from bs4 import BeautifulSoup
from fastapi import HTTPException
from . import board_store

PLATFORMS = {
    "weibo": ("微博热搜", "https://api.weibo.cn/2/guest/search/hot/word"),
    "zhihu": ("知乎热榜", "https://api.zhihu.com/topstory/hot-list?limit=20"),
    "baidu": ("百度热搜", "https://top.baidu.com/api/board?platform=wise&tab=realtime"),
    "bilibili": ("哔哩哔哩排行榜", "https://api.bilibili.com/x/web-interface/ranking/v2?rid=0&type=all"),
    "toutiao": ("今日头条热榜", "https://www.toutiao.com/hot-event/hot-board/?origin=toutiao_pc"),
    "tieba": ("贴吧热议榜", "https://tieba.baidu.com/hottopic/browse/topicList"),
    "v2ex": ("V2EX 热门", "https://www.v2ex.com/api/topics/hot.json"),
    "hn": ("Hacker News", "https://news.ycombinator.com/"),
    "douban": ("豆瓣讨论精选", "https://www.douban.com/group/explore"),
    "hupu": ("虎扑步行街热帖", "https://bbs.hupu.com/all-gambia"),
    "ithome": ("IT之家日榜", "https://www.ithome.com/"),
    "sspai": ("少数派热门文章", "https://sspai.com/api/v1/article/tag/page/get?limit=20&offset=0&tag=热门文章"),
    "github": ("GitHub Trending", "https://github.com/trending"),
    "juejin": ("掘金热榜", "https://api.juejin.cn/content_api/v1/content/article_rank?category_id=1&type=hot"),
    "36kr": ("36氪 24小时热榜", "https://tophub.today/n/Q1Vd5Ko85R"),
    "thepaper": ("澎湃新闻热榜", "https://cache.thepaper.cn/contentapi/wwwIndex/rightSidebar"),
    "cls": ("财联社热门文章", "https://www.cls.cn/"),
}
_selectors = {
    "hn": ".titleline > a[href]",
    "douban": ".channel-item h3 a[href*='/group/topic/']",
    "hupu": ".t-info a[href]",
    "ithome": "#rank #d-1 a[href]",
    "github": "article.Box-row h2 a[href]",
    "36kr": "table tr a[href*='36kr.com/p/']",
    "cls": "a[href^='/detail/']",
}
_slots = asyncio.Semaphore(4)
CHART_TTL_SECONDS = 2 * 60 * 60
_locks = {key: asyncio.Lock() for key in PLATFORMS}
_snapshots = {}
_attempts = {}


def _entries(key, response):
    if key in _selectors:
        soup = BeautifulSoup(response.text, "html.parser")
        if key == "cls":
            heading = soup.find(string="热门文章排行榜")
            if not heading:
                return
            soup = heading.parent.parent
        for link in soup.select(_selectors[key]):
            url = urljoin(PLATFORMS[key][1], link["href"])
            if key == "36kr" and urlsplit(url).hostname not in ("36kr.com", "www.36kr.com"):
                continue
            title = link.get_text(strip=True)
            if key == "github":
                title = urlsplit(url).path.strip("/")
            yield title, url
        return
    payload = response.json()
    if key == "v2ex":
        for row in payload:
            yield row["title"], f"https://www.v2ex.com/t/{row['id']}", row.get("replies"), "回复", (row.get("member") or {}).get("username")
        return
    data = payload["data"]
    if key == "sspai":
        for row in data:
            yield row["title"], f"https://sspai.com/post/{row['id']}"
    elif key == "juejin":
        for row in data:
            article = row["content"]
            yield article["title"], f"https://juejin.cn/post/{article['content_id']}", article.get("view_count"), "阅读"
    elif key == "thepaper":
        for row in data["hotNews"]:
            yield row["name"], f"https://www.thepaper.cn/newsDetail_forward_{row['contId']}", row.get("praiseTimes"), "点赞"
    elif key == "weibo":
        for row in data:
            yield row["word"], "https://s.weibo.com/weibo?q=" + quote(row["word"]), row.get("num"), "热度"
    elif key == "baidu":
        for row in data["cards"][0]["content"][0]["content"]:
            if not row.get("isTop"):
                yield row["word"], "https://www.baidu.com/s?wd=" + quote(row["word"])
    elif key == "bilibili":
        for row in data["list"]:
            yield row["title"], "https://www.bilibili.com/video/" + row["bvid"], (row.get("stat") or {}).get("view"), "播放", (row.get("owner") or {}).get("name")
    elif key == "tieba":
        for row in data["bang_topic"]["topic_list"]:
            yield row["topic_name"], unescape(row["topic_url"]), row.get("discuss_num"), "讨论"
    elif key == "zhihu":
        for row in data:
            target = row.get("target", {})
            if target.get("type") == "question":
                yield target["title"], f"https://www.zhihu.com/question/{target['id']}", target.get("answer_count"), "回答"
    elif key == "toutiao":
        for row in data:
            yield row["Title"], row["Url"], row.get("HotValue"), "热度"


async def _fetch(key):
    async with httpx.AsyncClient(timeout=7, follow_redirects=True, headers={
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    }) as client:
        response = await client.get(PLATFORMS[key][1])
        response.raise_for_status()
    return await asyncio.to_thread(_parse, key, response)


def _parse(key, response):
    items = []
    seen = set()
    for title, url, *details in _entries(key, response):
        if not title or not url or url in seen or len(url) > 8192:
            continue
        parsed = urlsplit(url)
        if parsed.scheme not in ("https", "http") or not parsed.hostname:
            continue
        seen.add(url)
        items.append({"id": hashlib.sha256(url.encode()).hexdigest()[:24],
                      "title": unescape(title).strip()[:4096], "url": url})
        if details and str(details[0]).isascii() and str(details[0]).isdigit():
            items[-1].update(heat=int(details[0]), unit=details[1])
        if len(details) > 2 and details[2]:
            items[-1]["author"] = str(details[2])[:128]
        if len(items) == 30:
            break
    if not items:
        raise ValueError("empty chart")
    return items


async def chart(key: str, refresh: bool):
    if key not in PLATFORMS:
        raise HTTPException(404, "没有此榜单")
    async with _locks[key]:
        previous = _snapshots.get(key) or await asyncio.to_thread(board_store.snapshot, key)
        now = time.monotonic()
        if now - _attempts.get(key, -1000) >= 15 and (
            refresh or not previous or previous["stale"] or time.time() - previous["updated"] >= CHART_TTL_SECONDS
        ):
            try:
                async with _slots:
                    items = await asyncio.wait_for(_fetch(key), timeout=10)
                previous = {"items": items, "updated": int(time.time()), "stale": False}
                await asyncio.to_thread(board_store.record, key, previous)
                _snapshots[key] = previous
            except (httpx.HTTPError, asyncio.TimeoutError, KeyError, ValueError, TypeError, IndexError, AttributeError):
                if previous:
                    previous = {**previous, "stale": True}
                    _snapshots[key] = previous
            _attempts[key] = time.monotonic()
        if not previous:
            raise HTTPException(503, "暂时无法获取榜单")
        return previous


def lookup(key, item_id):
    for item in _snapshots.get(key, {}).get("items", []):
        if item["id"] == item_id:
            return item
    return board_store.find(key, item_id)
