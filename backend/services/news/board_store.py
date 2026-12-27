"""Local chart history and reading lists limited to items saved from News."""
import json
import time
from urllib.parse import urlsplit

from fastapi import HTTPException

from . import db, personalization


def _init(conn):
    conn.execute("""CREATE TABLE IF NOT EXISTS chart_history (
        platform TEXT, updated INTEGER, items TEXT NOT NULL, PRIMARY KEY(platform,updated))""")
    conn.execute("""CREATE TABLE IF NOT EXISTS news_shelf (
        kind TEXT, url TEXT, title TEXT, saved INTEGER, PRIMARY KEY(kind,url))""")


def record(platform, chart):
    with db.connect() as conn:
        _init(conn)
        conn.execute("INSERT OR REPLACE INTO chart_history VALUES(?,?,?)",
                     (platform, chart["updated"], json.dumps(chart["items"], ensure_ascii=False)))
        conn.execute("DELETE FROM chart_history WHERE platform=? AND updated<?",
                     (platform, chart["updated"] - 9 * 86400))


def snapshot(platform, day=None, before=None):
    with db.connect() as conn:
        _init(conn)
        row = conn.execute("""SELECT updated,items FROM chart_history
            WHERE platform=? AND updated<? AND (? IS NULL OR date(updated,'unixepoch','localtime')=?)
            ORDER BY updated DESC LIMIT 1""",
            (platform, before or int(time.time()) + 1, day, day)).fetchone()
    if row:
        return {"updated":row["updated"], "items":json.loads(row["items"]), "stale":False}


def present(platform, chart):
    if not chart:
        return {"items": [], "updated": None, "stale": False}
    previous = snapshot(platform, before=chart["updated"])
    ranks = {item["id"]: n for n, item in enumerate(previous["items"], 1)} if previous else {}
    rows = [{**item, "rank":n, "previous":ranks.get(item["id"], 0) if ranks else None}
            for n, item in enumerate(chart["items"], 1)]
    blocks = [p for p in db.interest_preferences() if p["action"] == "block"]
    visible = personalization.apply_preferences(rows, blocks)
    return {**chart, "items":visible, "hidden":len(rows)-len(visible)}


def find(platform, item_id):
    with db.connect() as conn:
        _init(conn)
        for row in conn.execute("SELECT items FROM chart_history WHERE platform=? ORDER BY updated DESC", (platform,)):
            for item in json.loads(row["items"]):
                if item["id"] == item_id:
                    return item
    raise HTTPException(404, "这条热点已过期")


def save(kind, item):
    from routers.read_later import Page, save_pages
    if not item:
        raise HTTPException(404, "资讯已不存在")
    url = str(item.get("url") or "")
    title = str(item.get("title") or "")[:4096]
    try:
        parsed = urlsplit(url)
        if len(url) > 8192 or parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username:
            raise ValueError
    except ValueError:
        raise HTTPException(422, "没有可保存的原文链接")
    if kind == "later":
        return save_pages([Page(url=url, title=title, source="manual")])
    with db.connect() as conn:
        _init(conn)
        conn.execute("INSERT OR REPLACE INTO news_shelf VALUES (?,?,?,?)", (kind,url,title,time.time_ns()))
    return {"saved":1}


def shelf(kind):
    if kind == "later":
        from routers.read_later import pending_pages
        return [{"url": r["url"], "title": r["title"] or r["url"]} for r in pending_pages()]
    with db.connect() as conn:
        _init(conn)
        rows = [dict(r) for r in conn.execute("SELECT url,title FROM news_shelf WHERE kind=? ORDER BY saved DESC", (kind,))]
    return rows


def remove(kind, url):
    if kind == "later":
        from routers.read_later import remove_pending_url
        remove_pending_url(url)
        return {"ok": True}
    with db.connect() as conn:
        _init(conn)
        conn.execute("DELETE FROM news_shelf WHERE kind=? AND url=?", (kind, url))
    return {"ok": True}


def daily_snapshots(
    platforms: list[str], first: str, last: str, focus_platform: str | None, focus_time: int | None,
) -> list[tuple[str, str, int, list[dict[str, str]]]]:
    """每个平台每天只取一次记录，点击旧榜时锁定点击时的版本。"""
    marks = ",".join("?" for _ in platforms)
    with db.connect() as conn:
        _init(conn)
        rows = conn.execute(
            f"""WITH latest AS (
                    SELECT platform, date(updated, 'unixepoch', 'localtime') AS day, MAX(updated) AS updated
                    FROM chart_history
                    WHERE platform IN ({marks})
                      AND date(updated, 'unixepoch', 'localtime') BETWEEN ? AND ?
                      AND (? IS NULL OR platform != ? OR updated <= ?)
                    GROUP BY platform, day
                )
                SELECT platform, day, updated, items FROM latest JOIN chart_history USING(platform, updated)""",
            (*platforms, first, last, focus_platform, focus_platform, focus_time),
        ).fetchall()
    return [(row["platform"], row["day"], row["updated"], json.loads(row["items"])) for row in rows]
