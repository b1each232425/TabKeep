"""只汇总已有日报，不补生成，不调用模型，不导出网页监控。"""
import hashlib
import re
import unicodedata
from datetime import date, timedelta
from urllib.parse import quote

from fastapi import HTTPException

from schemas.news import DailyBrief, DailyInsight, DailyStory
from schemas.news_review import Period, ReportEntry, ReportEvent, ReportSource, Review
from services.news import db, personalization
from services.news.url_utils import canonicalize_url


def _entry(day: str, stories: list[DailyStory], insight: DailyInsight | None) -> ReportEntry:
    primary = stories[0]
    sources = [ReportSource(id=s.id, title=s.title, source=s.source, url=canonicalize_url(s.url)) for s in stories]
    previous = insight.previous if insight else None
    if previous:
        link = canonicalize_url(previous.url)
        previous = previous.model_copy(update={"url": link}) if link else None
    return ReportEntry(
        day=day, title=(insight and insight.headline) or primary.title,
        summary=(insight and insight.text) or primary.summary, sources=sources, previous=previous,
    )


def _events(brief: DailyBrief, hidden: set[str]) -> list[ReportEvent]:
    # 保留原始编号。被屏蔽的依据不进入汇总，也不复用对应的合并摘要。
    grouped: dict[str, tuple[list[DailyStory], DailyInsight]] = {}
    for insight in brief.insights:
        refs = list(dict.fromkeys(insight.references))
        if not refs or any(i < 1 or i > len(brief.stories) for i in refs):
            continue
        sources = [brief.stories[i - 1] for i in refs]
        if any(s.id in hidden or s.id in grouped or s.section == "monitors" for s in sources):
            continue
        for source in sources:
            grouped[source.id] = sources, insight

    events = []
    seen: set[str] = set()
    for story in brief.stories:
        if story.section == "monitors" or story.id in seen or story.id in hidden:
            continue
        stories, row = grouped.get(story.id, ([story], None))
        seen.update(s.id for s in stories)
        event = _entry(brief.day, stories, row)
        section = "focus" if any(s.section == "focus" for s in stories) else "projects"
        events.append(ReportEvent(section=section, entries=[event]))
    return events


def _normalize(text: str) -> str:
    return "".join(unicodedata.normalize("NFKC", text).casefold().split())


def _weekly(events: list[ReportEvent]) -> list[ReportEvent]:
    """只有明确的此前报道链接才串联进展。重复材料合并来源，不增加进展数。"""
    links: dict[tuple[str, str], ReportEvent] = {}
    repeated: dict[tuple[str, str], tuple[ReportEvent, ReportEntry]] = {}
    result: list[ReportEvent] = []
    for event in events:
        entry = event.entries[0]
        prior = entry.previous
        chain = links.get((prior.day, prior.url)) if prior and prior.day < entry.day else None
        title = _normalize(entry.title)
        # 短标题可能每天相同（例如“早报”），必须同时匹配内容。
        key = (title, _normalize(entry.summary))
        duplicate = repeated.get(key) if len(title) >= 8 or len(key[1]) >= 16 else None
        if duplicate:
            group, old = duplicate
            known = {s.url or s.id for s in old.sources}
            old.sources.extend(s for s in entry.sources if (s.url or s.id) not in known)
        elif chain:
            group = chain
            group.section = "progress"
            group.entries.append(entry)
        else:
            group = event
            result.append(group)
        if not duplicate:
            repeated[key] = (group, entry)
        for source in entry.sources:
            if source.url:
                links[(entry.day, source.url)] = group
    order = {"progress": 0, "focus": 1, "projects": 2}
    return sorted(result, key=lambda group: (
        order[group.section], -len(group.entries), -len({s.source for e in group.entries for s in e.sources}),
        -date.fromisoformat(group.entries[-1].day).toordinal(),
    ))


def _hidden(briefs: list[DailyBrief]) -> set[str]:
    prefs = db.interest_preferences()
    if not any(p["action"] == "block" for p in prefs):
        return set()
    allowed = personalization.block_filter(prefs)
    stories = [story for brief in briefs for story in brief.stories]
    if not stories:
        return set()
    with db.connect() as connection:
        rows = connection.execute(
            "SELECT id, source_id, author FROM news_items WHERE id IN (" + ",".join("?" for _ in stories) + ")",
            [story.id for story in stories],
        )
        by_id = {row["id"]: dict(row) for row in rows}
    return {s.id for s in stories if not allowed(by_id.get(s.id, {}).get("source_id"),
                                               by_id.get(s.id, {}).get("author"), s.title, s.summary)}


def _valid_day(day: str) -> bool:
    try:
        return str(date.fromisoformat(day)) == day
    except ValueError:
        return False


def read(day: date, period: Period, revision: str | None = None) -> Review:
    if not date.min < day < date.today():
        raise HTTPException(422, "请选择昨天或更早的日期。")
    weekly = period == "week"
    start = day - timedelta(days=day.weekday()) if weekly else day
    end = start + timedelta(days=6) if weekly else day
    with db.connect() as conn:
        rows = conn.execute(
            "SELECT day, saved_at, brief FROM news_daily_reports WHERE day BETWEEN ? AND ? ORDER BY day",
            (start.isoformat(), min(end, date.today() - timedelta(days=1)).isoformat()),
        ).fetchall()
    briefs: list[DailyBrief] = []
    for row in rows:
        try:
            brief = DailyBrief.model_validate_json(row["brief"])
        except ValueError:
            continue
        if brief.day == row["day"] and _valid_day(brief.day):
            briefs.append(brief)
    hidden = _hidden(briefs)
    events = [event for brief in briefs for event in _events(brief, hidden)]
    if weekly:
        events = _weekly(events)
    title = f"每周回顾 {start} 至 {end}" if weekly else f"智能日报 {day}"
    stamp = hashlib.sha256(repr(([r["saved_at"] for r in rows], sorted(hidden))).encode()).hexdigest()
    current = stamp if weekly else str(rows[0]["saved_at"]) if rows else ""
    if revision is not None and revision != current:
        raise HTTPException(409, "日报已更新，请刷新后再导出。")
    return Review(title=title, start=str(start), end=str(end), days=[b.day for b in briefs],
                  events=events, revision=current)


def _escape(text: str) -> str:
    return re.sub(r"([\\\[\]\x60*_#<>!|~])", r"\\\1", " ".join(text.split()))


def _link(label: str, url: str | None) -> str:
    label = _escape(label)
    if not url:
        return label
    return f"[{label}](" + quote(url, safe=":/?&=+%.-_") + ")"


def markdown(report: Review) -> str:
    if not report.events:
        raise HTTPException(409, "没有可导出的内容。")
    lines = [f"# {report.title}", ""]
    if report.start != report.end:
        lines.extend([f"已收录 {len(report.days)}/7 天日报 · " + "、".join(report.days), ""])
    for section, label in (("progress", "持续进展"), ("focus", "精选事件"), ("projects", "动态追踪")):
        groups = [event for event in report.events if event.section == section]
        if not groups:
            continue
        lines.extend([f"## {label}", ""])
        for group in groups:
            lines.extend(["### " + _escape(group.entries[-1].title), ""])
            for entry in group.entries:
                if report.start != report.end:
                    lines.append("**" + entry.day + "** " + (_escape(entry.title) if len(group.entries) > 1 else ""))
                if entry.summary and entry.summary != entry.title:
                    lines.append(_escape(entry.summary))
                lines.extend(["- " + _link(s.source + " · " + s.title, s.url) for s in entry.sources])
                if entry.previous and len(group.entries) == 1:
                    lines.append("- 此前报道 · " + _link(entry.previous.title, entry.previous.url))
                lines.append("")
    return "\n".join(lines)
