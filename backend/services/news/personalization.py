"""资讯推荐的本地偏好、转载合并和首页编排。"""

import re
from collections import Counter
from collections.abc import Callable
from datetime import datetime, timedelta
from typing import Any

from services.news.url_utils import canonicalize_url, readable_text

Entry = dict[str, Any]
_last_page: tuple[tuple, list[Entry], str] | None = None


def page_key(profile_id: str, source_id: str | None, preferences: list[dict[str, str]],
             rows: list[Entry], model: str) -> tuple:
    """按画像、偏好、候选内容和模型区分翻页，正文仅保留进程内指纹。"""
    return (
        profile_id, source_id, model, tuple(tuple(sorted(p.items())) for p in preferences),
        tuple(hash((row["id"], row.get("source_id"), row.get("source_title"), row.get("user_feedback"),
                    row.get("published_at"), row.get("fetched_at"), row.get("url"), row.get("title"),
                    row.get("content"))) for row in rows),
    )


def remember(key: tuple, ordered: list[Entry], state: str) -> None:
    global _last_page
    # 仅缓存最近一轮的顺序和解释，翻页时重新取当前译文、摘要和交互状态。
    _last_page = (key, [{"id": item["row"]["id"], "reason": item["reason"],
                         "topic": item.get("topic"), "links": item.get("links", [])}
                        for item in ordered], state)


def recall(key: tuple, rows: list[Entry]) -> tuple[list[Entry], str] | None:
    snapshot = _last_page
    if snapshot is None or key != snapshot[0]:
        return None
    by_id = {row["id"]: row for row in rows}
    return [{**item, "row": by_id[item["id"]]} for item in snapshot[1]], snapshot[2]

# 每个位置优先找对应内容，缺项时按原排序补齐。
_SLOTS = (
    "stable", "recent", "liked", "stable", "explore",
    "recent", "source", "stable", "liked", "recent",
    "stable", "explore", "stable", "recent", "source",
    "liked", "stable", "recent", "explore", "stable",
)


def sustained(signals: list[tuple[datetime, str, float]]) -> bool:
    """同一内容只计一次强度，纯浏览、偶然点击不能形成长期兴趣。"""
    days = set()
    documents: dict[str, float] = {}
    for when, identity, weight in signals:
        if weight < 0.75 or not identity:
            continue
        days.add(when.astimezone().date())
        documents[identity] = max(weight, documents.get(identity, 0.))
    return (len(days) >= 3 and (max(days) - min(days)).days >= 7 and len(documents) >= 3
            and (max(documents.values()) >= 1.5 or len(documents) >= 5))


def term_pattern(term: str) -> re.Pattern[str]:
    pattern = re.escape(term)
    if re.match("[a-z0-9]", term):
        pattern = r"(?<![a-z0-9])" + pattern
    if re.search("[a-z0-9]$", term):
        pattern += r"(?![a-z0-9])"
    return re.compile(pattern)


def block_filter(preferences: list[dict[str, str]]) -> Callable[[object, object, object, object], bool]:
    blocked = [p for p in preferences if p["action"] == "block"]
    sources = {p["value"] for p in blocked if p.get("kind") == "source"}
    authors = {p["value"].casefold() for p in blocked if p.get("kind") == "author"}
    terms = {p["value"].casefold() for p in blocked if p.get("kind", "topic") == "topic"}
    patterns = [(term, term_pattern(term)) for term in terms]
    # 取每个词条中最长的连续文字。空白归一化可能改变间隔，但不会拼接这些片段。
    fragments = tuple({max(re.findall(r"\w+", term), key=len, default="") for term in terms})

    def allowed(source_id: object, author: object, title: object, content: object) -> bool:
        if source_id in sources or (authors and str(author or "").strip().casefold() in authors):
            return False
        if not terms:
            return True
        raw = f"{title or ''}\n{content or ''}"
        # 实体解码和 Markdown 链接可能把原本不相邻的字符连起来，仍需完整解析。
        if "&" not in raw and "](" not in raw:
            folded = raw.casefold()
            if not any(fragment in folded for fragment in fragments):
                return True
        text = f"{readable_text(title)}\n{readable_text(content)}".casefold()
        return not any(term in text and pattern.search(text) for term, pattern in patterns)

    return allowed


def apply_preferences(
    rows: list[Entry], preferences: list[dict[str, str]],
) -> list[Entry]:
    """显式偏好只做本地字面匹配。英文词边界避免 AI 命中 mail。"""
    has_blocks = any(p["action"] == "block" for p in preferences)
    if has_blocks:
        allowed = block_filter(preferences)
        rows = [r for r in rows if allowed(r.get("source_id"), r.get("author"), r.get("title"), r.get("content"))]
    patterns = []
    for pref in preferences:
        if pref["action"] != "follow":
            continue
        term = pref["value"]
        patterns.append((term, term_pattern(term.casefold())))
    if not patterns:
        return [{**row, "_followed": []} for row in rows] if has_blocks else rows
    visible = []
    for row in rows:
        text = f"{readable_text(row.get('title'))}\n{readable_text(row.get('content'))}".casefold()
        visible.append({**row, "_followed": [term for term, pattern in patterns if pattern.search(text)]})
    return visible


def merge_reprints(ranked: list[Entry]) -> list[Entry]:
    """仅合并跨来源的同一链接或标题与正文开头均相同的转载。"""
    by_key: dict[tuple[str, str], Entry] = {}
    result = []
    for item in ranked:
        row = item["row"]
        url = str(row.get("url") or "")
        canonical = canonicalize_url(url)
        keys = []
        if canonical and "#" not in url and not str(row.get("dedupe_key")).startswith("github-digest:"):
            keys.append(("url", canonical))
        title = " ".join(str(row.get("title") or "").lower().split())
        body = " ".join(str(row.get("content") or "")[:512].split())[:96]
        if len(title) >= 12 and len(body) >= 32:
            keys.append((title, body))
        original = next((by_key[key] for key in keys if key in by_key
                         and by_key[key]["source_id"] != item["source_id"]), None)
        if original is None:
            result.append(item)
            for key in keys:
                by_key[key] = item
        elif canonical:
            links = original.setdefault("links", [])
            link = {"title": row["source_title"], "url": url}
            if link not in links:
                links.append(link)
    return result


def compose(
    ranked: list[Entry], candidates: list[Entry], topics: list[Entry],
    preferences: list[dict[str, str]], liked: dict[str, set[str]],
    source_scores: dict[str, float], read: set[str], now: datetime,
    source_id: str | None, warming: bool,
    exploration_ids: set[str],
) -> list[Entry]:
    """按实际证据选择推荐理由，首页只在有限候选内调整，后续沿用原榜。"""
    reduced = {p["value"] for p in preferences if p["kind"] == "source"} if not source_id else set()
    stable = {t["label"] for t in topics if t["score"] > 0 and t.get("established")}
    recent = {t["label"]: t["recentScore"] for t in topics
              if t["score"] > 0 and t.get("recentScore", 0) >= 0.08}
    cutoff = (now - timedelta(days=7)).isoformat()
    existing = {entry["row"]["id"] for entry in ranked}
    # 相关条目充足时，才从未互动来源选择少量近期长文。单来源与手动减少的话题不参与。
    exploratory_sources: set[str] = set()
    ignored = [term_pattern(p["value"].casefold()) for p in preferences if p["action"] == "ignore"]
    for row in candidates:
        if row["id"] in existing:
            continue
        if warming or row.get("_followed"):
            ranked.append({"row": row, "source_id": row["source_id"], "matched": [],
                           "timestamp": row.get("published_at") or row.get("fetched_at") or ""})
        elif (len(existing) >= 17 and not source_id and row["id"] in exploration_ids
              and len(exploratory_sources) < 3 and row["source_id"] not in exploratory_sources
              and row["source_id"] not in reduced and not source_scores.get(row["source_id"])
              and not row.get("is_historical") and not row.get("user_feedback")
              and (row.get("published_at") or row.get("fetched_at") or "") >= cutoff):
            text = f"{readable_text(row.get('title'))} {readable_text(row.get('content'))}".casefold()
            if any(pattern.search(text) for pattern in ignored):
                continue
            exploratory_sources.add(row["source_id"])
            ranked.insert(16, {"row": row, "source_id": row["source_id"], "matched": [],
                               "explore": True, "timestamp": row.get("published_at") or row.get("fetched_at")})
    inferred = {t["label"] for t in topics if t.get("examples")}
    follows = {p["value"] for p in preferences if p["action"] == "follow"}
    for index, item in enumerate(ranked):
        row = item["row"]
        # 编排槽位决定文章位置，不改写文章主旨。关注、点赞等理由只能描述最强的匹配。
        labels = item["matched"] = item.get("matched", [])[:1]
        followed = row.get("_followed", []) + [
            label for label in labels if label in inferred and label.casefold() in follows
        ]
        source = item["source_id"]
        evidence = {}
        if followed:
            evidence["stable"] = (f"你关注了「{followed[0]}」", followed[0])
        elif labels:
            label = labels[0]
            if label in stable:
                evidence.setdefault("stable", (f"匹配长期兴趣「{label}」", label))
            if label in recent:
                evidence.setdefault("recent", (f"匹配近期兴趣「{label}」", label))
            if liked.get(label, set()) - {row["id"]}:
                evidence.setdefault("liked", (f"与你点赞的文章主题相近 · {label}", label))
        if item.get("reading_delta", 0.) >= .08:
            evidence.setdefault("similar", ("与你近期阅读或认可的文章相似", None))
        affinity = source_scores.get(source, 0)
        if affinity >= 0.025 and source not in reduced and not followed and not labels:
            evidence["source"] = ("来自你近期互动较多的来源", None)
        if item.get("explore"):
            evidence["explore"] = ("探索新话题 · 来自你订阅的「" + row["source_title"] + "」", None)
        elif (not warming and row["id"] not in read and item["timestamp"] >= cutoff
                and affinity == 0 and source not in reduced and not followed and labels):
            evidence["explore"] = (f"发现新内容 · 匹配「{labels[0]}」", labels[0])
        item["evidence"] = evidence
        fallback = (f"匹配兴趣「{labels[0]}」", labels[0]) if labels else (None, None)
        item["reason"], item["topic"] = next(iter(evidence.values()), fallback)
        item["priority"] = (
            source in reduced, not followed, index + (5 if followed and row["id"] in read else 0)
        )
    ranked.sort(key=lambda item: item["priority"])
    if warming:
        return ranked
    ranked = merge_reprints(ranked)
    pool, tail = ranked[:200], ranked[200:]
    counts: Counter[str] = Counter()
    topic_counts: Counter[str] = Counter()
    front: list[Entry] = []
    # 首屏沿用兴趣槽位，后续仅打散重复主题，最多调整前 100 条。
    for position in range(min(len(ranked), 100)):
        slot = _SLOTS[position] if position < len(_SLOTS) else None
        if not pool:
            break

        def cost(index: int) -> tuple[bool, float]:
            item = pool[index]
            source = item["source_id"]
            penalty = 0
            if not source_id:
                penalty = 4 * counts[source] + (8 if front and front[-1]["source_id"] == source else 0)
            topic = item["topic"]
            if topic and item["priority"][1]:
                penalty += 6 * topic_counts[topic] + (6 if front and front[-1]["topic"] == topic else 0)
            if item["priority"][1]:
                penalty += 36 if item.get("skipped") else 0
                delta = item.get("reading_delta", 0.)
                if delta < 0 or delta >= .08:
                    penalty -= 60 * delta
            bonus = 0.0
            if slot == "recent":
                bonus = min(6.0, max((recent.get(key, 0) for key in item["matched"]), default=0))
            if item["row"]["id"] in read:
                bonus = 0
            if slot == "explore" and item.get("explore"):
                bonus += 18
            return item["priority"][0], index + penalty - bonus - (18 if slot in item["evidence"] else 0)

        chosen = pool.pop(min(range(min(len(pool), 100)), key=cost))
        if slot in chosen["evidence"]:
            chosen["reason"], chosen["topic"] = chosen["evidence"][slot]
        counts[chosen["source_id"]] += 1
        if chosen["topic"]:
            topic_counts[chosen["topic"]] += 1
        front.append(chosen)
    return front + pool + tail
