"""使用十万条合成资讯比较索引效果，并校验前后读取的内容完全一致。"""

import os
import statistics
import sys
import tempfile
import time
from pathlib import Path
from types import ModuleType
from collections.abc import Callable


def timed(name: str, query: Callable[[], object], repeats: int = 4) -> object:
    samples = []
    result: object = None
    for _ in range(repeats):
        start = time.perf_counter()
        result = query()
        samples.append(time.perf_counter() - start)
    print(f"{name}: {statistics.median(samples) * 1000:.2f} ms", flush=True)
    return result


def measure(db: ModuleType) -> dict[str, object]:
    results = {}
    print(f"Database: {db.get_db_path().stat().st_size / 2**20:.2f} MiB")
    for name, query in [
        ("first page", lambda: db.list_item_page(None, 40, 0)),
        ("offset 50000", lambda: db.list_item_page(None, 40, 50000)),
        ("single source", lambda: db.list_item_page("1", 40, 0)),
        ("source counts", db.list_sources),
        ("unread counts", db.unread_counts),
    ]:
        results[name] = timed(name, query)

    samples = []
    for _ in range(7):
        with db.connect() as conn:
            conn.execute("BEGIN")
            start = time.perf_counter()
            conn.execute("""
                INSERT INTO news_items(id,source_id,dedupe_key,title,content,published_at,fetched_at)
                SELECT 'x'||id,source_id,'x'||dedupe_key,title,content,published_at,fetched_at
                FROM news_items ORDER BY rowid LIMIT 1000
            """)
            samples.append(time.perf_counter() - start)
            conn.rollback()
    print(f"1000 inserts excluding commit: {statistics.median(samples) * 1000:.2f} ms")
    return results


def source_queries(db: ModuleType) -> None:
    def separate() -> tuple[list[dict[str, object]], int, int]:
        counts, unread = db.unread_counts()
        rows = [{**row, "unread_count": counts.get(row["id"], 0)} for row in db.list_sources()]
        return rows, db.count_items(), unread

    before = timed("separate source queries", separate)
    after = timed("combined source overview", db.source_overview)
    if before != after:
        raise AssertionError("Source counts changed")


def task_queries(db: ModuleType) -> None:
    # 同一份数据先用旧索引，再用当前初始化逻辑做一次原地升级。
    with db.connect() as conn:
        conn.execute("DROP INDEX IF EXISTS idx_news_agent_target_recent")
        conn.execute("""CREATE INDEX IF NOT EXISTS idx_news_agent_tasks_target
            ON news_agent_tasks(task_type, target_id, created_at DESC)""")
        conn.execute("""
            INSERT INTO news_agent_tasks(id,task_key,task_type,target_id,source_id,content_hash,
                payload_json,status,result_json,created_at,updated_at,completed_at)
            SELECT id,id,'item',id,source_id,id,'{}','completed','{"summary":"done"}',
                   fetched_at,fetched_at,fetched_at FROM news_items ORDER BY rowid DESC LIMIT 10000
        """)
    def first_page() -> object:
        return db.list_item_page(None, 40, 0)

    before = timed("first page, 10k tasks, previous index", first_page)
    db.init_db()
    after = timed("first page, 10k tasks, current index", first_page)
    if before != after:
        raise AssertionError("Task results changed")


def filtered_queries(db: ModuleType) -> None:
    """屏蔽作者和话题时既要统计侧栏，也要分页读取列表。"""
    for kind, term in (("author", "example"), ("topic", "测试")):
        db.set_interest_preference(kind, term, "block")
        try:
            overview = timed(f"{kind} block, source overview", db.source_overview, 3)
            page = timed(f"{kind} block, first page", lambda: db.list_item_page(None, 40, 0), 3)
            if overview[1:] != page[1:] or page[1] != 98000:
                raise AssertionError("Filtered page counts disagree with sidebar")
        finally:
            db.set_interest_preference(kind, term, "reset")


def benchmark(root: Path) -> None:
    os.environ["TABKEEP_DATA_DIR"] = str(root)
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
    from services.news import db

    if db.get_db_path().resolve().parent != root or db.get_db_path().exists():
        raise RuntimeError("Expected a new database in the temporary directory")
    db.init_db()
    with db.connect() as conn:
        conn.execute("DROP INDEX idx_news_feed")
        conn.execute("DROP INDEX idx_news_counts")
        conn.execute("DROP INDEX idx_news_source_feed")
        conn.execute("""CREATE INDEX idx_news_items_source
                        ON news_items(source_id, published_at DESC, fetched_at DESC)""")
        conn.executemany(
            "INSERT INTO news_sources(id,url,title,created_at,source_type) VALUES (?,?,?,'2025',?)",
            [(str(i), f"https://example.org/{i}", "source", "rss" if i else "web_monitor")
             for i in range(50)],
        )
        conn.execute("""
            WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<100000)
            INSERT INTO news_items(id,source_id,dedupe_key,title,content,published_at,fetched_at,is_read)
            SELECT printf('%032d',i), i%50, printf('%032d',i), 'article '||i, hex(zeroblob(256)),
                   CASE WHEN i%3 THEN datetime(i,'unixepoch') END, datetime(i,'unixepoch'), i%7=0
            FROM seq
        """)
    print("Previous per-source index, without feed/count indexes")
    baseline = measure(db)
    db.init_db()
    print("With new per-source, feed and count indexes")
    if measure(db) != baseline:
        raise AssertionError("Query results changed after indexing")
    source_queries(db)
    filtered_queries(db)
    task_queries(db)
    print("Query results match")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        benchmark(Path(directory).resolve())
