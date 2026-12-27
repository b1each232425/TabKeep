"""公开动态订阅。只从固定平台接口采集，不直接访问用户提交的链接。"""
import asyncio
import json
import re
import uuid
from urllib.parse import urlsplit

import feedparser
import httpx

from services.news.feed_retry import retry_read

HF = "https://huggingface.co"
STEAM = "https://store.steampowered.com"
NAME = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}")
RESERVED = {"api", "models", "datasets", "spaces", "settings", "login", "docs", "collections", "organizations", "blog", "papers", "join", "search"}


def subscription(url: str) -> tuple[str, str, str] | None:
    parsed = urlsplit(url)
    path = parsed.path.strip("/")
    if parsed.hostname == "store.steampowered.com":
        if path.startswith("feeds/"):
            return None
        match = re.fullmatch(r"(?:news/)?app/([1-9][0-9]{0,9})(?:/.*)?", path)
        if not match:
            raise ValueError("请粘贴 Steam 游戏商店页链接。")
        app = match[1]
        return "steam", f"{STEAM}/app/{app}", f"Steam · {app}"
    if parsed.hostname not in {"huggingface.co", "www.huggingface.co", "hf.co"}:
        return None
    parts = path.split("/")
    dataset = parts[0] == "datasets"
    if dataset:
        parts = parts[1:]
    if (not parts or parts[0].lower() in RESERVED or (dataset and len(parts) < 2)
            or not all(NAME.fullmatch(part) and ".." not in part for part in parts[:2])
            or (len(parts) > 2 and parts[2] not in {"tree", "blob", "commit", "commits", "discussions"})):
        raise ValueError("请粘贴 Hugging Face 模型、数据集或作者主页链接。")
    name = "/".join(parts[:2])
    return "huggingface", f"{HF}/{'datasets/' if dataset else ''}{name}", name


async def _get(client, url, read, **params):
    async with client.stream("GET", url, params=params) as response:
        response.raise_for_status()
        return await read(response)


def _entry(key, title, link, content, date, author=None):
    return dict(id=uuid.uuid4().hex, dedupe_key=key, title=title, url=link,
                content=content, published_at=date, author=author)


async def _hub(client, read, url, name):
    author = "/" not in name
    kind = "datasets" if url.startswith(HF + "/datasets/") else "models"
    if author:
        body = await retry_read(lambda: _get(client, HF + "/api/models", read, author=name,
                                             sort="createdAt", direction=-1, limit=30))
    else:
        body = await retry_read(lambda: _get(client, f"{HF}/api/{kind}/{name}/commits/main", read))
    rows = json.loads(body)
    if not isinstance(rows, list):
        raise ValueError("Hugging Face 未返回有效动态。")
    entries = []
    for row in rows[:50]:
        key = row["id"]
        if author:
            if row.get("private") or not key.lower().startswith(name.lower() + "/"):
                continue
            entries.append(_entry("model:" + key, "发布模型 · " + key, HF + "/" + key,
                                  row.get("pipeline_tag") or "", row.get("createdAt"), name))
        elif re.fullmatch("[0-9a-f]{40,64}", key):
            users = ", ".join(a["user"] for a in row.get("authors", []) if a.get("user"))
            entries.append(_entry("commit:" + key, row["title"], url + "/commit/" + key,
                                  (row.get("message") or "").strip(), row.get("date"), users or None))
    return name, entries, None


def price_update(price, previous, now, url, title):
    # 仅在国区价格发生变化时生成新事件。相同折扣再次出现也需要通知。
    if not price or price.get("currency") != "CNY" or not isinstance(price.get("final"), int):
        return previous, None
    amount = price["final"]
    state = f"CNY:{amount}"
    if state == previous:
        return state, None
    old = previous.split(":")[1] if previous and previous.startswith("CNY:") else None
    label = "国区售价" if not old else ("降价" if amount < int(old) else "价格上调")
    value = f"¥{amount / 100:.2f}"
    change = f"¥{int(old) / 100:.2f} → {value}" if old else value
    discount = price.get("discount_percent")
    if discount:
        change += f"（优惠 {discount}%）"
    return state, _entry("price:" + uuid.uuid4().hex, f"{title} · {label} {value}", url, change, now)


async def fetch(source, now, read, normalize):
    target = subscription(str(source["url"]))
    if not target or target[0] != source["source_type"]:
        raise ValueError("订阅地址与平台不匹配。")
    kind, url, name = target
    async with httpx.AsyncClient(timeout=15, follow_redirects=False) as client:
        if kind == "huggingface":
            return await _hub(client, read, url, name)
        app = url.rsplit("/", 1)[1]
        news, details = await asyncio.gather(
            _get(client, f"{STEAM}/feeds/news/app/{app}/", read, l="schinese"),
            _get(client, STEAM + "/api/appdetails", read, appids=app, cc="cn",
                 l="schinese", filters="basic,price_overview"),
        )
        info = json.loads(details).get(app)
        if not info or not info.get("success"):
            raise ValueError("未找到可用的 Steam 游戏，请检查商店链接和地区。")
        data = info["data"]
        feed = await asyncio.to_thread(feedparser.parse, news)
        if not feed.feed.get("title") and not feed.entries:
            raise ValueError("Steam 未返回有效公告。")
        entries = normalize(feed.entries, url)
        state, event = price_update(data.get("price_overview"), source.get("etag"), now, url, data["name"])
        if event:
            entries.insert(0, event)
        return data["name"], entries, state


async def search(platform: str, query: str, read):
    results = []
    async with httpx.AsyncClient(timeout=12, follow_redirects=False) as client:
        if platform == "steam":
            payload = json.loads(await _get(client, STEAM + "/api/storesearch/", read,
                                            term=query, cc="cn", l="schinese"))
            for item in payload["items"][:20]:
                if item.get("type") != "app" or not isinstance(item.get("id"), int):
                    continue
                price = item.get("price") or {}
                label = "暂无国区报价"
                if price.get("currency") == "CNY" and isinstance(price.get("final"), int):
                    label = f"国区 ¥{price['final']/100:.2f}"
                image = item.get("tiny_image") or ""
                if not image.startswith(("https://shared.akamai.steamstatic.com/", "https://shared.fastly.steamstatic.com/")):
                    image = ""
                results.append(dict(title=item["name"], url=f"{STEAM}/app/{item['id']}",
                                    label=label, image=image))
        else:
            payload = json.loads(await _get(client, HF + "/api/quicksearch", read, q=query))
            for group, field, label in (("orgs", "name", "组织"), ("users", "user", "作者"),
                                        ("models", "id", "模型"), ("datasets", "id", "数据集")):
                for item in payload.get(group, [])[:10]:
                    name = item.get(field, "")
                    if item.get("private") or name.count("/") != int(field == "id"):
                        continue
                    url = HF + ("/datasets/" if group == "datasets" else "/") + name
                    try:
                        target = subscription(url)
                    except ValueError:
                        continue
                    if target and target[1] == url:
                        results.append(dict(title=name, url=url, label=label))
    return results
