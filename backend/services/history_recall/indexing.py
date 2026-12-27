import asyncio
import hashlib
import sqlite3
from urllib.parse import urlsplit

from services.knowledge import db as knowledge
from services.knowledge.cjk import segment_for_fts


def key(url: str) -> str:
    try:
        p = urlsplit(url)
        host = p.hostname or ""
        if p.port and (p.scheme, p.port) not in {("https", 443), ("http", 80)}:
            host += f":{p.port}"
        if p.username is None and host:
            parts = [v for v in p.query.split("&")
                     if not v.lower().startswith(("utm_", "fbclid=", "gclid="))]
            url = repr((p.scheme, host, p.path or "/", "&".join(parts), p.fragment))
    except ValueError:
        pass
    return hashlib.sha256(url.encode()).hexdigest()


def initialize(conn: sqlite3.Connection) -> None:
    for sql in (
        "CREATE TABLE IF NOT EXISTS history_recall_meta(name TEXT PRIMARY KEY, value TEXT)",
        "CREATE VIRTUAL TABLE IF NOT EXISTS history_pages_fts USING fts5(title,url,domain)",
        "CREATE TABLE IF NOT EXISTS recall_pending(page INTEGER PRIMARY KEY)",
        "CREATE TABLE IF NOT EXISTS recall_keys(page INTEGER PRIMARY KEY, k TEXT)",
        "CREATE INDEX IF NOT EXISTS recall_lookup ON recall_keys(k)",
        "CREATE TABLE IF NOT EXISTS history_document_links(page INTEGER, doc TEXT, PRIMARY KEY(page,doc))",
        """CREATE TRIGGER IF NOT EXISTS recall_add AFTER INSERT ON history_pages BEGIN
             INSERT OR IGNORE INTO recall_pending VALUES(new.id); END""",
        """CREATE TRIGGER IF NOT EXISTS recall_edit AFTER UPDATE OF title,url ON history_pages
             WHEN old.title<>new.title OR old.url<>new.url BEGIN
             DELETE FROM history_pages_fts WHERE rowid=old.id;
             DELETE FROM recall_keys WHERE page=old.id;
             DELETE FROM history_document_links WHERE page=old.id;
             INSERT OR IGNORE INTO recall_pending VALUES(new.id); END""",
        """CREATE TRIGGER IF NOT EXISTS recall_remove AFTER DELETE ON history_pages BEGIN
             DELETE FROM history_pages_fts WHERE rowid=old.id;
             DELETE FROM recall_keys WHERE page=old.id;
             DELETE FROM history_document_links WHERE page=old.id;
             DELETE FROM recall_pending WHERE page=old.id; END""",
    ):
        conn.execute(sql)
    if conn.execute("INSERT OR IGNORE INTO history_recall_meta VALUES('version','1')").rowcount:
        conn.execute("INSERT OR IGNORE INTO recall_pending SELECT id FROM history_pages")


def batch() -> int:
    from services.news.db import connect
    with connect() as conn:
        if not conn.execute("SELECT 1 FROM recall_pending LIMIT 1").fetchone():
            return 0
        conn.execute("BEGIN IMMEDIATE")
        rows = conn.execute("""SELECT id,title,url,domain FROM recall_pending q
            JOIN history_pages p ON p.id=q.page LIMIT 1000""").fetchall()
        conn.executemany("INSERT OR REPLACE INTO history_pages_fts(rowid,title,url,domain) VALUES(?,?,?,?)",
                         [(i, segment_for_fts(t), segment_for_fts(u), d) for i, t, u, d in rows])
        conn.executemany("INSERT OR REPLACE INTO recall_keys VALUES(?,?)", [(i, key(u)) for i, _, u, _ in rows])
        conn.executemany("DELETE FROM recall_pending WHERE page=?", [(r[0],) for r in rows])
        return len(rows)


def sync_links(conn: sqlite3.Connection) -> None:
    # 只连接来源明确的收藏。候选文档每次与当前知识库核对，避免索引重建后读到旧链接。
    pairs: set[tuple[int, str]] = set()
    if knowledge.DB_PATH.exists():
        with knowledge.connection() as kb:
            for doc, url in kb.execute("""SELECT id,url FROM documents
                    WHERE source_type='tabkeep_note' AND url<>''"""):
                pairs.update((p[0], doc) for p in conn.execute("SELECT page FROM recall_keys WHERE k=?", (key(url),)))
    previous = {tuple(r) for r in conn.execute("SELECT page,doc FROM history_document_links")}
    if pairs == previous:
        return
    conn.executemany("DELETE FROM history_document_links WHERE page=? AND doc=?", previous-pairs)
    conn.executemany("INSERT OR IGNORE INTO history_document_links SELECT id,? FROM history_pages WHERE id=?",
                     [(d, p) for p, d in pairs-previous])


def refresh() -> int:
    from services.news.db import connect
    size = batch()
    if size < 1000:
        with connect() as conn:
            sync_links(conn)
    return size


async def worker() -> None:
    await asyncio.sleep(0.5)
    while True:
        try:
            # 收藏关联在读取时核对，空闲时只检查增量索引队列。
            count = await asyncio.to_thread(batch)
        except sqlite3.Error:
            count = 0
        await asyncio.sleep(0.05 if count else 10)
