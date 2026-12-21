"""本机推荐曝光与归因。按入口、文章、本地日去重，清除兴趣数据时一起清除。"""
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone

from services.news import db

WINDOW = timedelta(hours=24)


def observations(now: datetime, days: int):
    start = (now - timedelta(days=days + 7)).astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    with db.connect() as conn:
        rows = conn.execute("""
            SELECT occurred_at, origin, event_type, news_item_id, topic_key, transition
            FROM interest_events WHERE origin IN ('recommendation','reader')
            AND occurred_at>=? AND news_item_id IS NOT NULL
            ORDER BY occurred_at, rowid
        """, (start,)).fetchall()
    latest, shown, previous, exposures = {}, {}, {}, []
    for row in rows:
        when = datetime.fromisoformat(row["occurred_at"].replace("Z", "+00:00"))
        if when > now:
            continue
        article, action = row["news_item_id"], row["event_type"]
        if row["origin"] == "recommendation":
            surface, version = row["transition"].split(":", 1)
            if action == "reader_impression":
                view = dict(time=when, article=article, topic=row["topic_key"], surface=surface,
                            version=version, actions=set(), repeat=article in previous and
                            when - previous[article] <= timedelta(days=7))
                exposures.append(view)
                previous[article] = when
                latest[article] = shown[article, surface] = view
            elif action == "recommendation_click" and (article, surface) in shown:
                view = shown[article, surface]
                if view["surface"] == surface and when - view["time"] < WINDOW:
                    view["actions"].add("click")
                    latest[article] = view
            continue
        view = latest.get(article)
        if not view or when - view["time"] >= WINDOW or action == "reader_impression":
            continue
        signals = view["actions"]
        if action in {"clear_feedback", "like", "not_interested"}:
            signals.difference_update({"like", "not_interested"})
        if action != "clear_feedback":
            signals.add(action)
    return [v for v in exposures if now - v["time"] < timedelta(days=days)]


def fatigue(now: datetime) -> set[str]:
    skipped = defaultdict(set)
    for view in observations(now, 7):
        if not view["topic"]:
            continue
        topic = view["topic"].casefold()
        if view["actions"]:
            skipped[topic].clear()
        elif now - view["time"] >= WINDOW:
            skipped[topic].add(view["article"])
    return {t for t, items in skipped.items() if len(items) >= 3}


def report(days: int, surface: str):
    now = datetime.now(timezone.utc)
    rows = observations(now, days * 2)

    def period(offset):
        end = now - timedelta(days=offset)
        counts = Counter()
        versions = set()
        for view in rows:
            if not end - timedelta(days=days) < view["time"] <= end:
                continue
            if surface != "all" and surface != view["surface"]:
                continue
            actions = view["actions"]
            versions.add(view["version"])
            counts.update(dict(views=1, clicks=int("click" in actions), deep=int("reader_deep_read" in actions),
                               negative=int("not_interested" in actions), matches=int(bool(view["topic"])),
                               repeats=int(view["repeat"]), useful=int(bool(actions & {"like","saved_note"}))))
        return {**{k: counts[k] for k in ("views","clicks","deep","negative","matches","repeats","useful")},
                "versions": sorted(versions)}
    return {"current": period(0), "previous": period(days)}
