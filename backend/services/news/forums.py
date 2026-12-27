"""论坛订阅优先读取公开页面，Steam 受限时由配对扩展返回帖子字段。"""
import asyncio
import re
import uuid
from datetime import datetime, timezone
from typing import TYPE_CHECKING
from urllib.parse import parse_qs, urlsplit

from bs4 import BeautifulSoup, Tag

if TYPE_CHECKING:
    from services.news.collector import NormalizedEntry

NGA_HOSTS = {"bbs.nga.cn", "nga.178.com", "ngabbs.com"}
COOLAPK_ROUTE = re.compile(r"(?:.*/)?coolapk/user/([1-9][0-9]{0,18})/dynamic/?")
NGA_DENIED = "NGA 不允许访客读取此板块，请改用可访问的 NGA RSSHub 订阅地址。"
STEAM_DENIED = "请在已配对的浏览器中打开讨论区，登录 Steam 或确认内容偏好后重试。"


class NgaRestricted(ValueError):
    pass


def nga_feed_url(url: str) -> str:
    params = parse_qs(urlsplit(url).query)
    board = (params.get("fid") or params.get("stid") or [""])[0]
    if not re.fullmatch(r"-?[0-9]{1,12}", board):
        raise ValueError("无效的 NGA 板块编号")
    return f"https://rsshub.rssforever.com/nga/forum/{board}"


def nga_feed_posts(entries: list["NormalizedEntry"]) -> list["NormalizedEntry"]:
    # 与直连共用帖子标识，避免切换来源后重复收录。
    posts: dict[str, NormalizedEntry] = {}
    for entry in entries:
        link = urlsplit(entry["url"] or "")
        if link.hostname not in NGA_HOSTS or link.path != "/read.php":
            continue
        tid = parse_qs(link.query).get("tid", [""])[0]
        if re.fullmatch(r"[0-9]+", tid):
            entry["dedupe_key"] = f"nga:{tid}"
            entry["url"] = f"https://bbs.nga.cn/read.php?tid={tid}"
            posts.setdefault(tid, entry)
    if not posts:
        raise ValueError("未找到 NGA 帖子")
    return list(posts.values())


class SteamRestricted(ValueError):
    def __init__(self, title: str = "") -> None:
        super().__init__(STEAM_DENIED)
        self.title = title


def game_name(title: str) -> str:
    parts = [part.strip() for part in title.split(" :: ")]
    return next((part[:180] for part in parts if part and not re.fullmatch(
        r"Steam\s*(Community|社区|社群)(?:\s*[-:：].*)?|Sign In|登录", part, re.I)), "")


def _client_order(client: dict[str, str]) -> tuple[tuple[int, ...], str]:
    # 版本号按数字排序，同版本保持固定顺序，避免随机切换连接。
    parts = client.get("version", "").split(".")
    return tuple(int(part) if part.isdecimal() else 0 for part in parts), client["id"]


async def browser_posts(url: str) -> tuple[str, list["NormalizedEntry"]]:
    from fastapi import HTTPException
    from routers.tab_groups import clients, tab_tool

    available = await clients()
    if not available:
        raise ValueError("请打开已配对的浏览器，连接 TabKeep 扩展并登录 Steam 后重试。")
    if not re.fullmatch(r"https://steamcommunity\.com/app/[0-9]+/discussions/[0-9]+/", url):
        raise ValueError("请检查 Steam 讨论区地址。")
    # 多个已配对扩展按顺序读取同一讨论区，拿到有效帖子后立即停止。
    deadline = asyncio.get_running_loop().time() + 36
    problem = "浏览器未响应，请检查扩展连接后重试。"
    for client in sorted(available, key=_client_order, reverse=True):
        remaining = deadline - asyncio.get_running_loop().time()
        if remaining <= 0:
            break
        try:
            result = await asyncio.wait_for(tab_tool(client["id"], {
                "action": "steam-forum", "url": url,
            }), min(18, remaining))
        except (HTTPException, asyncio.TimeoutError):
            continue
        try:
            return _browser_entries(url, result)
        except ValueError as exc:
            if problem != STEAM_DENIED:
                problem = str(exc)
    raise ValueError(problem)


def _browser_entries(url: str, result: object) -> tuple[str, list["NormalizedEntry"]]:
    if not isinstance(result, dict) or "state" not in result:
        raise ValueError("请更新并重新加载 TabKeep 扩展后重试。")
    if result["state"] == "verify":
        raise ValueError(STEAM_DENIED)
    if result["state"] != "ok" or not isinstance(result.get("items"), list):
        raise ValueError("扩展未能读取 Steam 帖子，请打开讨论区检查访问状态后重试。")
    entries: list[NormalizedEntry] = []
    seen: set[str] = set()
    for item in result["items"][:60]:
        if not isinstance(item, dict):
            continue
        link = str(item.get("url") or "")
        match = re.fullmatch(re.escape(url) + r"([0-9]{1,24})/?", link)
        name = str(item.get("title") or "").strip()
        if not match or not name or match[1] in seen:
            continue
        seen.add(match[1])
        entries.append(_entry("steam_forum", match[1], name, link, str(item.get("author") or ""),
                              str(item.get("replies") or "")[:32], "", _timestamp(str(item.get("updated"))),
                              str(item.get("excerpt") or "")))
    if not entries:
        raise ValueError("无法识别 Steam 讨论区帖子，请检查板块地址。")
    return game_name(str(result.get("title") or "")), entries


def subscription(url: str) -> tuple[str, str, str] | None:
    parsed = urlsplit(url)
    path = parsed.path.strip("/")
    if parsed.hostname in {"coolapk.com", "www.coolapk.com", "m.coolapk.com"}:
        profile = re.fullmatch(r"u/([1-9][0-9]{0,18})", path)
        if not profile:
            raise ValueError("请粘贴酷安用户主页链接，例如 https://www.coolapk.com/u/3177668")
        return "coolapk", f"https://rsshub.app/coolapk/user/{profile[1]}/dynamic", f"酷安 · {profile[1]}"
    coolapk = COOLAPK_ROUTE.fullmatch(parsed.path)
    if coolapk:
        return "coolapk", url, f"酷安 · {coolapk[1]}"
    if parsed.hostname == "steamcommunity.com" and re.match(r"app/\d+/discussions(?:/|$)", path):
        match = re.fullmatch(r"app/([1-9][0-9]{0,9})/discussions(?:/([0-9]{1,20}))?", path)
        if not match:
            raise ValueError("请粘贴 Steam 游戏讨论区或子版块链接，不要使用单个帖子链接。")
        app, board = match[1], match[2] or "0"
        return "steam_forum", f"https://steamcommunity.com/app/{app}/discussions/{board}/", f"Steam 社区 · {app} / {board}"
    if parsed.hostname in NGA_HOSTS and path in {"thread.php", "read.php"}:
        params = parse_qs(parsed.query)
        key = "fid" if "fid" in params else "stid"
        value = params.get(key, [""])[0]
        if path != "thread.php" or not re.fullmatch(r"-?[0-9]{1,12}", value):
            raise ValueError("请粘贴含 fid 或 stid 的 NGA 板块主页链接。")
        return "nga", f"https://bbs.nga.cn/thread.php?{key}={value}", f"NGA · {value}"
    route = re.fullmatch(r"nga/forum/(-?[0-9]{1,12})(?:/[^/]+)?", path)
    if route:
        return "nga", url, f"NGA · {route[1]}"
    return None


def native(kind: str, url: str) -> bool:
    return kind == "steam_forum" or (kind == "nga" and urlsplit(url).hostname in NGA_HOSTS
                                     and urlsplit(url).path == "/thread.php")


def _text(node: Tag, selector: str) -> str:
    found = node.select_one(selector)
    return found.get_text(" ", strip=True) if found else ""


def _timestamp(value: str) -> str | None:
    if not re.fullmatch(r"[0-9]{9,10}", value):
        return None
    return datetime.fromtimestamp(int(value), timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse(kind: str, url: str, raw: bytes) -> tuple[str, list["NormalizedEntry"]]:
    steam = kind == "steam_forum"
    try:
        html = raw.decode("utf-8")
    except UnicodeDecodeError:
        html = raw.decode("gb18030" if not steam else "utf-8", "replace")
    soup = BeautifulSoup(html, "html.parser")
    title = _text(soup, "title")
    if steam:
        title = game_name(_text(soup, ".apphub_AppName, .apphub_AppNameText") or title)
    else:
        title = title.split(" :: ")[0].strip()
    rows = soup.select(".forum_topic" if steam else "tr.topicrow, tr[id^='topicrow']")
    if not rows:
        if steam and re.search(r"agecheck|agegate|adult_content|contentcheck|login_form|CONTENT YOU HAVE ASKED NOT TO SEE|您要求不予显示", html, re.I):
            raise SteamRestricted(title)
        if not steam and re.search(r"访客不能直接访问|未登录|需要登录|权限不足", html):
            raise NgaRestricted(NGA_DENIED)
        raise ValueError("没有找到公开帖子，请检查板块地址和访问权限。")
    entries: list[NormalizedEntry] = []
    seen: set[str] = set()
    candidates = 0
    for row in rows:
        if "sticky" in row.get("class", []) or row.select_one(".sticky, .topicsticky, [title='置顶']"):
            continue
        candidates += 1
        if steam:
            anchor = row.select_one("a.forum_topic_overlay[href]")
            link = str(anchor.get("href")) if anchor else ""
            if not re.fullmatch(re.escape(url) + r"[0-9]+/?", link):
                continue
            tid = link.rstrip("/").split("/")[-1]
            name = _text(row, ".forum_topic_name")
            author = _text(row, ".forum_topic_op")
            replies = _text(row, ".forum_topic_reply_count")
            last = row.select_one(".forum_topic_lastpost")
            updated = _timestamp(str(last.get("data-timestamp"))) if last else None
            hover = BeautifulSoup(str(row.get("data-tooltip-forum", "")), "html.parser")
            excerpt = _text(hover, ".topic_hover_text")
            posted = _text(hover, ".topic_hover_row span:last-child")
        else:
            anchor = row.select_one("a.topic[href], a[href*='read.php?tid=']")
            if not anchor:
                continue
            tid = parse_qs(urlsplit(str(anchor.get("href"))).query).get("tid", [""])[0]
            if not re.fullmatch(r"[0-9]+", tid):
                continue
            link = f"https://bbs.nga.cn/read.php?tid={tid}"
            name = anchor.get_text(" ", strip=True)
            author = _text(row, ".author")
            replies = _text(row, ".replies")
            posted = _text(row, ".postdate")
            updated = _timestamp(_text(row, ".lastpost")) or _timestamp(posted)
            excerpt = ""
        if not name or tid in seen:
            continue
        seen.add(tid)
        entries.append(_entry(kind, tid, name, link, author, replies, posted, updated, excerpt))
    if not entries and candidates:
        raise ValueError("无法识别论坛帖子，请检查板块地址。")
    return title[:180], entries


def _entry(kind: str, tid: str, name: str, link: str, author: str, replies: str,
           posted: str, updated: str | None, excerpt: str) -> "NormalizedEntry":
    meta = [f"{replies} 条回复"] if replies else []
    if posted and not posted.isdigit():
        meta.append(f"发布于 {posted}")
    if updated:
        meta.append("最后活动 " + datetime.fromisoformat(updated.replace("Z", "+00:00")).astimezone().strftime("%Y-%m-%d %H:%M"))
    return dict(id=uuid.uuid4().hex, dedupe_key=f"{kind}:{tid}", title=name[:500],
                url=link, author=author[:160] or None, published_at=updated,
                content="\n".join(filter(None, [" · ".join(meta), excerpt[:1500]])),
                image_asset=None, image_url=None)
