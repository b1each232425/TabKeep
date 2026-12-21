"""通过配对扩展查询当前浏览器。只接受固定平台的结构化结果。"""
import asyncio
import re
from typing import Any

from fastapi import HTTPException

from services.news.video_comment_jobs import VideoCommentCollectionError

OFFLINE = "请打开已配对的浏览器，确认 TabKeep 扩展已连接并更新后重试。"
PATTERNS = {
    "zhihu": r"https://(?:www\.zhihu\.com/question/\d+(?:/answer/\d+)?|zhuanlan\.zhihu\.com/p/\d+)/?",
    "bilibili": r"https://www\.bilibili\.com/video/BV\w+/?",
    "douyin": r"https://www\.douyin\.com/video/\d+/?",
    "kuaishou": r"https://www\.kuaishou\.com/short-video/[\w-]+/?",
}


async def online(client: str) -> bool:
    from routers.tab_groups import clients

    return any(row["id"] == client for row in await clients())


async def select_client(browser: str) -> str:
    from routers.tab_groups import clients

    available = await clients()
    matches = [row for row in available if row["browser"] == browser] or available
    if not matches:
        raise RuntimeError(OFFLINE)
    if len(matches) != 1:
        raise RuntimeError("检测到多个浏览器连接，请只保留要使用的浏览器配置后重试。")
    return str(matches[0]["id"])


async def request(client: str, provider: str, mode: str, **args: Any) -> dict[str, Any]:
    from routers.tab_groups import tab_tool

    if not client or provider not in PATTERNS:
        raise RuntimeError("请通过 TabKeep 扩展重新连接该平台。")
    try:
        result = await asyncio.wait_for(tab_tool(client, {
            "action": "topic", "provider": provider, "mode": mode, **args,
        }), 20 if mode in {"check", "search", "comments"} else 8)
    except (HTTPException, asyncio.TimeoutError) as exc:
        raise RuntimeError(OFFLINE) from exc
    # 旧扩展不认识只读搜索指令，禁止重试会新建标签的旧指令。
    if mode == "searchExisting" and isinstance(result, dict) and result.get("state") == "error":
        return {"state": "closed"}
    if not isinstance(result, dict) or result.get("state") not in {
        "pending", "connected", "verify", "unknown", "signedOut", "closed",
    }:
        raise RuntimeError(OFFLINE)
    return result


def items(provider: str, response: dict[str, Any]) -> list[dict[str, Any]]:
    rows = []
    for item in response.get("items", [])[:20]:
        url = str(item.get("url", ""))
        title = str(item.get("title") or "").strip()
        if title and re.fullmatch(PATTERNS[provider], url):
            rows.append({
                "providerId": url.rstrip("/").split("/")[-1], "title": title[:500], "url": url,
                "content": str(item.get("content") or "")[:1200],
                "author": str(item.get("author") or "")[:100] or None,
                "publishedAt": item.get("time"),
            })
    return rows


async def comments(client: str, provider: str, video: dict[str, Any]) -> list[dict[str, Any]]:
    try:
        result = await request(client, provider, "comments", videoId=video["url"].rstrip("/").split("/")[-1])
    except RuntimeError as exc:
        raise VideoCommentCollectionError("failed", OFFLINE, True, "EXTENSION_UNAVAILABLE") from exc
    if provider == "bilibili":
        from services.news.video_topic_search import _api_like_count, _api_timestamp, _top_liked_comments

        if result["state"] != "connected" or not isinstance(result.get("comments"), list):
            endpoint = result.get("endpoint")
            status = result.get("httpStatus")
            code = result.get("code")
            details = {
                "channel": "extension",
                "endpoint": endpoint if endpoint in ("view", "reply") else "legacy",
                "http_status": status if type(status) is int and 100 <= status <= 599 else None,
                "platform_code": code if type(code) is int and abs(code) <= 999999 else None,
            }
            if result["state"] == "verify":
                raise VideoCommentCollectionError("limited", "B 站要求验证或限制访问，请稍后重试。", True,
                                                 "BILIBILI_RATE_LIMIT" if status == 429 else "BILIBILI_RESTRICTED", details)
            if result["state"] == "signedOut":
                raise VideoCommentCollectionError("login_required", "请重新登录 B 站。", True, "BILIBILI_LOGIN", details)
            reason = result.get("failure")
            category = reason.upper() if reason in ("timeout", "network", "json", "http") else "RESPONSE"
            raise VideoCommentCollectionError("failed", "B 站未返回可用的评论列表。",
                                              error_code=f"BILIBILI_{category}", diagnostics=details)
        rows = []
        seen = set()
        for row in result["comments"][:100]:
            if not isinstance(row, dict):
                continue
            content = str(row.get("content") or "").strip()[:2000]
            key = str(row.get("id") or "").strip()
            if not content or not key.isdecimal() or key in seen:
                continue
            seen.add(key)
            rows.append({
                "key": f"bilibili:{key}", "content": content,
                "author": str(row.get("author") or "")[:100] or None,
                "publishedAt": _api_timestamp(row.get("time")),
                "likeCount": _api_like_count(row.get("likeCount")), "url": None,
            })
        if result["comments"] and not rows:
            raise VideoCommentCollectionError("failed", "无法识别 B 站评论，请更新 TabKeep 扩展。", True)
        return _top_liked_comments(rows)
    if result["state"] != "connected":
        raise VideoCommentCollectionError("failed", "无法读取评论，请检查平台登录或验证提示。", True)
    return [{"key": f"{provider}:{i}", "content": str(row["content"])[:2000],
             "author": str(row.get("author") or "")[:100] or None, "publishedAt": None, "url": None}
            for i, row in enumerate(result.get("comments", [])[:20]) if row.get("content")]
