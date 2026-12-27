"""只用已保存的公开榜单比较同题热点和逐日排名。"""

import re
import unicodedata
from dataclasses import dataclass, field
from datetime import date, timedelta

from fastapi import HTTPException

from schemas.news_chart_trends import ChartTrends, ChartTrendsRequest, PlatformTrend, SharedTopic
from services.news import board_store, db, hot_board, personalization

_HAN = r"[\u3400-\u9fff]"
_CJK_SPACE = re.compile(rf"(?<={_HAN})\s+|\s+(?={_HAN})")


def _topic_key(title: str, platform: str, item_id: str) -> str:
    """只合并足够具体的同题标题，不按公共关键词、子串或相似度猜测。"""
    text = unicodedata.normalize("NFKC", title).casefold().strip().rstrip("!。").strip()
    if text.startswith("#") and text.endswith("#"):
        text = text[1:-1].strip()
    text = _CJK_SPACE.sub("", " ".join(text.split()))
    # 保留数值、小数点、正负号和英文单词边界。短词只在同平台按原链接追踪。
    if len(re.findall(_HAN, text)) + sum(c.isalnum() for c in text) < 8 or not any(c.isalpha() for c in text):
        return f"id:{platform}:{item_id}"
    return "title:" + text


@dataclass
class _Entry:
    id: str
    title: str
    url: str
    rank: int


@dataclass
class _Snapshot:
    updated: int
    topics: dict[str, _Entry] = field(default_factory=dict)
    by_id: dict[str, int] = field(default_factory=dict)


def _history(snapshots: list[_Snapshot | None], key: str, item: _Entry) -> list[int | None]:
    ranks: list[int | None] = []
    for snapshot in snapshots:
        if snapshot is None:
            ranks.append(None)
        elif item.id in snapshot.by_id:
            ranks.append(snapshot.by_id[item.id])
        else:
            match = snapshot.topics.get(key)
            ranks.append(match.rank if match else 0)
    return ranks


def compare(payload: ChartTrendsRequest) -> ChartTrends:
    platforms = list(dict.fromkeys(payload.platforms))
    focus = payload.focus
    if any(platform not in hot_board.PLATFORMS for platform in platforms) or (focus and focus.platform not in platforms):
        raise HTTPException(422, "请选择看板中的平台。")
    end = date.fromtimestamp(focus.updated) if focus else payload.day or date.today()
    if end.year < 1970 or (focus and payload.day and end != payload.day):
        raise HTTPException(422, "请选择有效的热榜日期。")
    days = [end - timedelta(days=i) for i in range(6, -1, -1)]
    records = board_store.daily_snapshots(
        platforms, days[0].isoformat(), days[-1].isoformat(),
        focus.platform if focus else None, focus.updated if focus else None,
    )
    allowed = personalization.block_filter(db.interest_preferences())
    snapshots: dict[tuple[str, str], _Snapshot] = {}
    selected_key = None
    for platform, day, updated, items in records:
        snapshot = _Snapshot(updated)
        snapshots[platform, day] = snapshot
        for rank, raw in enumerate(items, 1):
            title = raw["title"].strip()
            if not title or not allowed(None, raw.get("author"), title, None):
                continue
            entry = _Entry(raw["id"], title, raw["url"], rank)
            key = _topic_key(title, platform, entry.id)
            snapshot.by_id[entry.id] = rank
            if focus and platform == focus.platform and updated == focus.updated and entry.id == focus.id:
                selected_key = key
                snapshot.topics[key] = entry
            else:
                # 同榜重复标题只计一个平台，保留原榜最好名次。
                snapshot.topics.setdefault(key, entry)
    if focus and not selected_key:
        raise HTTPException(404, "这条热点的记录已不可用，请重新查看榜单。")

    groups: dict[str, list[PlatformTrend]] = {}
    recorded = 0
    for platform in platforms:
        week = [snapshots.get((platform, day.isoformat())) for day in days]
        chart = week[-1]
        if chart:
            recorded += 1
        if selected_key:
            # 单条走势也保留前几日上榜、今天已落榜或尚无记录的平台。
            chart = next((entry for entry in reversed(week) if entry and selected_key in entry.topics), None)
        if not chart:
            continue
        for key, item in chart.topics.items():
            if selected_key and key != selected_key:
                continue
            groups.setdefault(key, []).append(PlatformTrend(
                platform=platform, title=item.title, url=item.url, updated=chart.updated,
                ranks=_history(week, key, item),
            ))

    topics = []
    for matches in groups.values():
        if not focus and len(matches) < 2:
            continue
        matches.sort(key=lambda row: (not row.ranks[-1], row.ranks[-1] or 0))
        title = next((row.title for row in matches if focus and row.platform == focus.platform), matches[0].title)
        topics.append(SharedTopic(title=title, platforms=matches))
    topics.sort(key=lambda topic: (-len(topic.platforms), topic.platforms[0].ranks[-1] or 0))
    return ChartTrends(days=days, recordedPlatforms=recorded, topics=topics)
