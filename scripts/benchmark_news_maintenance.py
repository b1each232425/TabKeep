"""测量已有订阅的启动检查和更新任务的重复入队开销。"""

import os
import statistics
import sys
import tempfile
import time
import tracemalloc
from collections.abc import Callable
from pathlib import Path


def median_ms(action: Callable[[], object]) -> float:
    samples = []
    for _ in range(5):
        start = time.perf_counter()
        action()
        samples.append(time.perf_counter() - start)
    return statistics.median(samples) * 1000


def benchmark(root: Path) -> None:
    os.environ["TABKEEP_DATA_DIR"] = str(root)
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
    from services.news import db

    if db.get_db_path().resolve().parent != root or db.get_db_path().exists():
        raise RuntimeError("Expected a new database in the temporary directory")
    db.init_db()
    sources = [str(i) for i in range(60)]
    with db.connect() as conn:
        conn.executemany(
            """INSERT INTO news_sources(id, url, title, created_at, source_type)
               VALUES (?, ?, 'source', '2025', 'github')""",
            [(key, f"https://example.org/{key}") for key in sources],
        )
        conn.execute("""
            WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<80000)
            INSERT INTO interest_events(id, origin, event_type, occurred_at, created_at)
            SELECT 'read-'||i, 'reader', 'reader_select', datetime(i,'unixepoch'), '2025'
            FROM seq
        """)
        conn.execute("""
            WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<6000)
            INSERT INTO news_items(id, source_id, dedupe_key, title, content, published_at, fetched_at)
            SELECT 'item-'||i, i%60, 'key-'||i, 'article '||i, hex(zeroblob(600)),
                   datetime(i,'unixepoch'), datetime(i,'unixepoch') FROM seq
        """)
    db.init_db()
    print(f"60 sources, 80k events, warm init: {median_ms(db.init_db):.2f} ms")
    with db.connect() as conn:
        count = conn.execute(
            "SELECT COUNT(*) FROM interest_events WHERE event_type='subscription_added'"
        ).fetchone()[0]
        if count != len(sources):
            raise AssertionError(f"Expected one event per source, got {count}")

    if db.enqueue_news_agent_item_tasks(sources) != 6000:
        raise AssertionError("New items were not enqueued")

    def check_idle_queue() -> None:
        if db.enqueue_news_agent_item_tasks(sources):
            raise AssertionError("Duplicate task created for an unchanged article")

    print(f"6000 unchanged items, 1200 B per body: {median_ms(check_idle_queue):.2f} ms")
    tracemalloc.start()
    try:
        check_idle_queue()
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    print(f"Python peak allocations: {peak / 2**20:.3f} MiB")
    with db.connect() as conn:
        conn.execute("UPDATE news_items SET content='edited' WHERE id='item-1'")
        conn.execute("DELETE FROM news_agent_tasks WHERE target_id='item-2'")
    if db.enqueue_news_agent_item_tasks(sources) != 2:
        raise AssertionError("Changed content and a missing task must both be picked up")
    check_idle_queue()
    print("Maintenance checks passed")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        benchmark(Path(directory).resolve())
