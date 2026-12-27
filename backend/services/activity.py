import uuid
import hashlib
import sqlite3
import time
from datetime import datetime
from urllib.parse import urlsplit

from schemas.activity import Batch, Preferences

DB = sqlite3.Connection


def initialize(conn: DB) -> None:
    for statement in (
        """CREATE TABLE IF NOT EXISTS history_activity(
        id TEXT PRIMARY KEY, client_id TEXT, browser TEXT, page INTEGER REFERENCES history_pages(id),
        started_at INTEGER, ended_at INTEGER, activity_type TEXT)""",
        "CREATE INDEX IF NOT EXISTS activity_time ON history_activity(started_at,ended_at)",
        "CREATE INDEX IF NOT EXISTS activity_ended ON history_activity(ended_at)",
        "CREATE INDEX IF NOT EXISTS activity_page ON history_activity(page,browser,started_at)",
        "CREATE INDEX IF NOT EXISTS activity_browser ON history_activity(browser,started_at)",
        "CREATE TABLE IF NOT EXISTS history_categories(domain TEXT PRIMARY KEY,name TEXT)",
        "CREATE TABLE IF NOT EXISTS activity_options(id INTEGER PRIMARY KEY, prefs TEXT, barrier INTEGER)",
        "INSERT OR IGNORE INTO activity_options VALUES(1,'{}',0)",
        "CREATE TABLE IF NOT EXISTS activity_checks(browser TEXT, hour INTEGER, PRIMARY KEY(browser,hour))",
        "CREATE TABLE IF NOT EXISTS activity_clients(client TEXT PRIMARY KEY, browser TEXT, at INTEGER, available INTEGER)",
        """CREATE TABLE IF NOT EXISTS activity_removed(
            digest BLOB, browser TEXT, lo INTEGER, hi INTEGER, PRIMARY KEY(digest,browser,lo))""",
    ):
        conn.execute(statement)


def prefs(conn: DB) -> Preferences:
    return Preferences.model_validate_json(conn.execute("SELECT prefs FROM activity_options").fetchone()[0])


def barrier(conn: DB) -> None:
    conn.execute("UPDATE activity_options SET barrier=?", (int(time.time()*1000),))
    conn.execute("DELETE FROM activity_removed")


def digest(url: str) -> bytes:
    return hashlib.sha256(url.encode()).digest()


def trim(conn: DB, cutoff: str) -> int:
    ms = int(datetime.fromisoformat(cutoff).timestamp()*1000)
    removed = conn.execute("DELETE FROM history_activity WHERE ended_at<=?", (ms,)).rowcount
    conn.execute("UPDATE history_activity SET started_at=? WHERE started_at<?", (ms, ms))
    conn.execute("DELETE FROM activity_checks WHERE hour<?", (ms//3600000,))
    return removed


def ingest(conn: DB, batch: Batch, rules: tuple[str | None, set[str]]) -> dict:
    now = int(time.time()*1000)
    options = prefs(conn)
    cutoff, blocked = rules
    if not options.enabled:
        return dict(options=options, blocked=list(blocked))
    conn.execute("INSERT OR REPLACE INTO activity_clients VALUES(?,?,?,?)",
                 (batch.client, batch.browser, now, batch.available))
    floor = conn.execute("SELECT barrier FROM activity_options").fetchone()[0]
    if cutoff:
        floor = max(floor, int(datetime.fromisoformat(cutoff).timestamp()*1000))
    for at in batch.checks:
        if floor <= at <= now + 5000:
            conn.execute("INSERT OR IGNORE INTO activity_checks VALUES(?,?)", (batch.browser, at//3600000))
    for seg in batch.segments:
        if seg.start < floor or seg.end > now+5000 or not 0 < seg.end-seg.start <= 120000:
            continue
        try:
            url = urlsplit(seg.url)
            host = (url.hostname or "").rstrip(".").encode("idna").decode().lower()
        except (UnicodeError, ValueError):
            continue
        if not host or url.scheme not in ("http", "https") or url.username is not None:
            continue
        if any(host == d or host.endswith("." + d) for d in blocked):
            continue
        if conn.execute("""SELECT 1 FROM activity_removed WHERE digest=? AND browser=?
                AND lo<? AND hi>? LIMIT 1""",(digest(seg.url),batch.browser,seg.end,seg.start)).fetchone():
            continue
        conn.execute("INSERT OR IGNORE INTO history_pages(url,title,domain) VALUES(?,'',?)", (seg.url, host))
        page = conn.execute("SELECT id FROM history_pages WHERE url=?", (seg.url,)).fetchone()[0]
        kind = "media" if seg.media else "browse"
        # 同一页面的连续检查点合并，重发的区间不重复写入。
        last = conn.execute("""SELECT id,started_at,ended_at FROM history_activity
            WHERE page=? AND browser=? AND client_id=? AND activity_type=?
            AND started_at<=? AND ended_at>=? ORDER BY started_at DESC LIMIT 1""",
            (page,batch.browser,batch.client,kind,seg.start,seg.start)).fetchone()
        if last:
            if seg.end > last[2]:
                conn.execute("UPDATE history_activity SET ended_at=? WHERE id=?", (seg.end,last[0]))
        else:
            conn.execute("INSERT OR IGNORE INTO history_activity VALUES(?,?,?,?,?,?,?)",
                         (seg.id,batch.client,batch.browser,page,seg.start,seg.end,kind))
    return dict(options=options, blocked=list(blocked))


def status(conn: DB) -> dict:
    first = conn.execute("SELECT min(hour) FROM activity_checks").fetchone()[0]
    missing = [r[0] for r in conn.execute(
        "SELECT DISTINCT browser FROM activity_clients WHERE available=0 AND at>?", (int(time.time()*1000)-180000,))]
    return dict(activity=prefs(conn), firstActivity=first*3600000 if first is not None else None, missing=missing)


def remove_matching(conn: DB, selected: bool, start: datetime | None, end: datetime | None) -> None:
    """按同页下一次访问划分记录，保留筛选范围以外的片段。"""
    low = int(start.timestamp()*1000) if start else 0
    high = int(end.timestamp()*1000) if end else 2**62
    conn.execute("CREATE INDEX IF NOT EXISTS visits_page_browser ON history_visits(page,browser,at)")
    rows = conn.execute("""SELECT r.page,r.browser,r.at,
        (SELECT min(v.at) FROM history_visits v WHERE v.page=r.page
         AND v.browser=r.browser AND v.at>r.at)
        FROM removed_visits r ORDER BY r.page,r.browser,r.at""")
    windows: dict[tuple[int,str],list[tuple[int,int]]] = {}
    for page,browser,at,nxt in rows:
        spans = windows.setdefault((page,browser),[])
        a = max(low,int(datetime.fromisoformat(at).timestamp()*1000)) if selected else low
        b = min(high,int(datetime.fromisoformat(nxt).timestamp()*1000)) if selected and nxt else high
        if spans and spans[-1][1]>=a:
            spans[-1] = (spans[-1][0],max(b,spans[-1][1]))
        else:
            spans.append((a,b))
    for (page,browser),spans in windows.items():
        url = conn.execute("SELECT url FROM history_pages WHERE id=?", (page,)).fetchone()[0]
        for a,b in spans:
            conn.execute("""INSERT INTO activity_removed VALUES(?,?,?,?)
                ON CONFLICT(digest,browser,lo) DO UPDATE SET hi=max(hi,excluded.hi)""",
                (digest(url),browser,a,min(b,int(time.time()*1000))))
            parts = conn.execute("""SELECT id,client_id,started_at,ended_at,activity_type FROM history_activity
                WHERE page=? AND browser=? AND ended_at>? AND started_at<?""",(page,browser,a,b)).fetchall()
            for key,client,left,right,kind in parts:
                conn.execute("DELETE FROM history_activity WHERE id=?",(key,))
                for x,y in ((left,a),(b,right)):
                    if x<y:
                        conn.execute("INSERT INTO history_activity VALUES(?,?,?,?,?,?,?)",
                                     (uuid.uuid4().hex,client,browser,page,x,y,kind))
