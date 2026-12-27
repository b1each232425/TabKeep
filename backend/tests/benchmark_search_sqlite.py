"""在 backend 目录运行 python -m tests.benchmark_search_sqlite，仅使用合成的内存库。"""

import sqlite3
from collections.abc import Callable
from contextlib import closing, nullcontext
from statistics import median
from time import perf_counter
from unittest.mock import patch

from schemas.history_recall import Conditions, Search
from services import activity
from services.history_recall import retrieval
from services.knowledge import db


def measure(label: str, action: Callable[[], object], repeats: int = 5) -> None:
    expected = action()
    elapsed = []
    for _ in range(repeats):
        start = perf_counter()
        result = action()
        elapsed.append((perf_counter() - start) * 1000)
        assert result == expected
    print(f"{label:36} {median(elapsed):9.3f} ms", flush=True)


def history() -> None:
    with closing(sqlite3.connect(":memory:")) as conn:
        conn.row_factory = sqlite3.Row
        activity.initialize(conn)
        conn.executescript("""
            CREATE TABLE history_settings(id INTEGER PRIMARY KEY, days INTEGER, blocked TEXT);
            INSERT INTO history_settings VALUES(1,0,'[]');
            WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100000)
            INSERT INTO history_activity
            SELECT i,'client',CASE WHEN i%3=0 THEN 'chrome' ELSE 'edge' END,
                   1+i%5000,i*1000,i*1000+800,'browse' FROM n;
        """)
        condition = Conditions()
        for size, browser in [(0, ""), (1, ""), (50, ""), (50, "edge"), (5000, "")]:
            query = Search(q="sqlite", browser=browser)
            pages = set(range(1, size+1))
            measure(f"history: 100000 rows, {size} pages {browser}",
                    lambda: retrieval.durations(conn, condition, query, pages))


def knowledge() -> None:
    with closing(sqlite3.connect(":memory:")) as conn, patch.object(db.storage, "DATA_DIR"), \
            patch.object(db, "connection", lambda: nullcontext(conn)):
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        db.init_db()
        conn.execute("""INSERT INTO documents(id,source_type,title,content_hash,updated_at,indexed_at)
            VALUES('doc','tabkeep_note','Example','hash','now','now')""")
        for start, end in [(1, 2000), (2001, 20000)]:
            conn.executemany("INSERT INTO paragraphs VALUES(?,?,?,?,?,?)",
                             ((f"p{i}", "doc", i, "Heading", "Example " * 80, 640)
                              for i in range(start, end+1)))
            conn.execute("""INSERT INTO chunks(id,document_id,paragraph_id,chunk_index,content,char_len)
                SELECT 'c'||id,document_id,id,paragraph_index,'sqlite '||content,647
                FROM paragraphs WHERE paragraph_index>=?""", (start,))
            conn.execute("""INSERT INTO chunk_fts(chunk_id,document_id,title,content)
                SELECT id,document_id,'Heading',content FROM chunks WHERE chunk_index>=?""", (start,))
            if end == 2000:
                measure("health: 2000 chunks", db.inspect_index_health, 3)
                measure("repair: 2000 chunks", db.repair_fts_index, 3)
        measure("FTS: top 10 of 20000 chunks", lambda: db.search_fts_hits("sqlite", 10))


if __name__ == "__main__":
    print("SQLite", sqlite3.sqlite_version)
    history()
    knowledge()
