"""浏览历史与兴趣事件共用写入事务，独立保存和清理。"""
import json
import sqlite3
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit
from services import activity
from services.history_recall import indexing


def initialize(conn: sqlite3.Connection) -> None:
    for sql in (
        """CREATE TABLE IF NOT EXISTS history_pages(
            id INTEGER PRIMARY KEY, url TEXT UNIQUE NOT NULL, title TEXT NOT NULL, domain TEXT NOT NULL)""",
        """CREATE TABLE IF NOT EXISTS history_visits(
            id INTEGER PRIMARY KEY AUTOINCREMENT, page INTEGER REFERENCES history_pages(id),
            at TEXT NOT NULL, browser TEXT NOT NULL, transition TEXT, visit_key TEXT UNIQUE NOT NULL)""",
        "CREATE INDEX IF NOT EXISTS history_time ON history_visits(at DESC,id DESC)",
        "CREATE INDEX IF NOT EXISTS history_page ON history_visits(page,at DESC)",
        "CREATE INDEX IF NOT EXISTS history_domain ON history_pages(domain)",
        """CREATE TABLE IF NOT EXISTS history_consent(
            id INTEGER PRIMARY KEY, mode TEXT NOT NULL, since INTEGER NOT NULL)""",
        "INSERT OR IGNORE INTO history_consent VALUES(1,'off',0)",
        "CREATE TABLE IF NOT EXISTS history_settings(id INTEGER PRIMARY KEY, days INTEGER, blocked TEXT)",
        "CREATE TABLE IF NOT EXISTS history_deleted(visit_key TEXT PRIMARY KEY) WITHOUT ROWID",
    ):
        conn.execute(sql)
    activity.initialize(conn)
    indexing.initialize(conn)
    from services.history_recall import sessions
    sessions.initialize(conn)
    if conn.execute("INSERT OR IGNORE INTO history_settings VALUES(1,0,'[]')").rowcount:
        for row in conn.execute("""SELECT canonical_url,title,occurred_at,dedupe_key,transition
                FROM interest_events WHERE event_type='history_visit'
                AND origin IN ('browser_extension','browser_history') ORDER BY occurred_at"""):
            record(conn, dict(row), (None, set()))
    expire(conn, policy(conn)[0], check_orphans=True)


def policy(conn):
    days, blocked = conn.execute("SELECT days,blocked FROM history_settings WHERE id=1").fetchone()
    cutoff = None
    if days:
        cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat(timespec="milliseconds")
    return cutoff, set(json.loads(blocked))


def expire(conn: sqlite3.Connection, cutoff: str | None, *, check_orphans: bool = False) -> None:
    if cutoff:
        removed_activity = activity.trim(conn, cutoff)
        removed_visits = conn.execute("DELETE FROM history_visits WHERE at < ?", (cutoff,)).rowcount
        # 启动时仍清理旧库遗留的孤立页面。日常检查只在移除引用后扫描页面。
        if check_orphans or removed_activity or removed_visits:
            prune(conn)


def prune(conn):
    conn.execute("""DELETE FROM history_pages WHERE NOT EXISTS(SELECT 1 FROM history_visits WHERE page=history_pages.id)
        AND NOT EXISTS(SELECT 1 FROM history_activity WHERE page=history_pages.id)""")


def record(conn, event, rules):
    cutoff, blocked = rules
    url = event.get("raw_url") or event.get("canonical_url")
    key = event.get("dedupe_key")
    if not url or not key:
        return False
    try:
        parsed = urlsplit(url)
        domain = (parsed.hostname or "").rstrip(".").encode("idna").decode().lower()
        if not domain or parsed.scheme not in ("http", "https") or parsed.username is not None:
            return False
    except (ValueError, UnicodeError):
        return False
    if any(domain == d or domain.endswith("." + d) for d in blocked):
        return False
    if conn.execute("SELECT 1 FROM history_deleted WHERE visit_key=?", (key,)).fetchone():
        return False
    timestamp = event.get("raw_time") or event["occurred_at"]
    at = datetime.fromisoformat(timestamp.replace("Z", "+00:00")).astimezone(timezone.utc).isoformat(timespec="milliseconds")
    if cutoff and at < cutoff:
        return False
    if conn.execute("SELECT 1 FROM history_visits WHERE visit_key=?", (key,)).fetchone():
        return True
    conn.execute("""INSERT INTO history_pages(url,title,domain) VALUES(?,?,?)
        ON CONFLICT(url) DO UPDATE SET title=excluded.title WHERE excluded.title<>''""",
        (url, event.get("title") or "", domain))
    conn.execute("""INSERT INTO history_visits(page,at,browser,transition,visit_key)
        SELECT id,?,?,?,? FROM history_pages WHERE url=?""",
        (at, event.get("browser") or "unknown", event.get("transition"), key, url))
    return True
