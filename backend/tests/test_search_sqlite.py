import sqlite3
import unittest
from contextlib import nullcontext
from datetime import datetime, timezone
from unittest.mock import patch

from schemas.history_recall import Conditions, Search
from services import activity
from services.history_recall import retrieval
from services.knowledge import db


class HistoryDurationTests(unittest.TestCase):
    def setUp(self) -> None:
        conn = self.conn = sqlite3.connect(":memory:")
        self.addCleanup(conn.close)
        activity.initialize(conn)
        conn.executescript("""
            CREATE TABLE history_settings(id INTEGER PRIMARY KEY, days INTEGER, blocked TEXT);
            INSERT INTO history_settings VALUES(1,0,'[]');
            INSERT INTO history_activity VALUES
                ('a','client','edge',1,1000,4000,'browse'),
                ('b','client','edge',1,2000,3000,'browse'),
                ('c','client','chrome',1,3500,6000,'browse'),
                ('d','client','edge',1,7000,9000,'browse'),
                ('e','client','edge',1,1000,9000,'media'),
                ('f','client','edge',2,2000,6000,'browse'),
                ('g','client','edge',3,8000,9000,'browse');
        """)

    def test_honors_retention_time_browser_and_union_for_small_and_large_sets(self) -> None:
        c = Conditions(start=datetime.fromtimestamp(1, timezone.utc), end=datetime.fromtimestamp(8, timezone.utc))
        with patch.object(retrieval, "policy", return_value=("1970-01-01T00:00:02+00:00", set())):
            for pages in ({1, 2, 3}, set(range(1, 1500))):
                self.assertEqual(retrieval.durations(self.conn, c, Search(q=""), pages), {1: 5000, 2: 4000})
                self.assertEqual(retrieval.durations(self.conn, c, Search(q="", browser="edge"), pages),
                                 {1: 3000, 2: 4000})

    def test_sparse_hits_do_not_walk_unrelated_history(self) -> None:
        self.conn.executemany("INSERT INTO history_activity VALUES(?,'client','edge',2,2500,3500,'browse')",
                              ((str(i),) for i in range(5000)))
        # 如扫描全部 5000 条无关活动，SQLite 会在达到指令上限时中断查询。
        self.conn.set_progress_handler(lambda: 1, 10000)
        for pages, expected in [(set(), {}), ({1}, {1: 7000})]:
            self.assertEqual(retrieval.durations(self.conn, Conditions(), Search(q=""), pages), expected)

    def test_site_result_keeps_latest_visit_and_its_own_evidence_together(self) -> None:
        old = dict(domain="example.org", latest="1", at="2026-01-01T00:00:00+00:00", id=1, page=1,
                   browser="edge", title="First", url="https://example.org/a", transition=None,
                   collected=True, evidence=[{"kind": "收藏内容", "text": "first"}], snippet="first",
                   count=2, duration=300, pages=1, relevance=1)
        new = dict(old, latest="2", at="2026-01-02T00:00:00+00:00", id=2, page=2, title="Last",
                   url="https://example.org/b", collected=False, evidence=[], snippet="", relevance=0.2)
        result, = retrieval.order([old, new], Search(q=""), Conditions(sites=True), False)
        self.assertEqual((result["count"], result["duration"], result["pages"]), (4, 600, 2))
        for field in ("id", "page", "url", "title", "collected", "evidence", "snippet"):
            self.assertEqual(result[field], new[field])


class KnowledgeFtsTests(unittest.TestCase):
    def setUp(self) -> None:
        conn = self.conn = sqlite3.connect(":memory:")
        self.addCleanup(conn.close)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        for stub in (patch.object(db.storage, "DATA_DIR"), patch.object(db, "connection", lambda: nullcontext(conn))):
            stub.start()
            self.addCleanup(stub.stop)
        db.init_db()
        conn.executescript("""
            INSERT INTO documents(id,source_type,title,content_hash,updated_at,indexed_at)
            VALUES('doc','tabkeep_note','Test','hash','now','now');
            WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<500)
            INSERT INTO chunks(id,document_id,chunk_index,content,char_len)
            SELECT 'c'||i,'doc',i,'example '||i,10 FROM n;
            INSERT INTO chunk_fts(chunk_id,document_id,title,content)
            SELECT id,document_id,'Test',content FROM chunks;
        """)

    def test_diagnostics_and_repair_do_not_scan_whole_index_per_chunk(self) -> None:
        # 原先 500×500 次的逐片段扫描会超过这个预算，单次遍历则有充分余量。
        self.conn.set_progress_handler(lambda: 1, 150000)
        self.assertEqual(db.inspect_index_health()["missingFtsRows"], 0)
        self.assertEqual(db.repair_fts_index(), {"orphanFtsRowsDeleted": 0, "missingFtsRowsInserted": 0})

    def test_missing_and_orphan_rows_including_null_ids_are_repaired_once(self) -> None:
        self.conn.executescript("""
            DELETE FROM chunk_fts WHERE chunk_id='c42';
            INSERT INTO chunk_fts VALUES('orphan','doc','Test','gone'),(NULL,'doc','Test','gone');
        """)
        broken = db.inspect_index_health()
        self.assertEqual((broken["orphanFtsRows"], broken["missingFtsRows"]), (2, 1))
        self.assertEqual(db.repair_fts_index(), {"orphanFtsRowsDeleted": 2, "missingFtsRowsInserted": 1})
        self.assertEqual(db.repair_fts_index(), {"orphanFtsRowsDeleted": 0, "missingFtsRowsInserted": 0})
        self.assertEqual(db.search_fts("42", 1)[0].chunkId, "c42")
        self.assertEqual(db.inspect_index_health()["ftsRows"], 500)

    def test_rank_limited_after_filtering_orphans(self) -> None:
        self.conn.executescript("""
            UPDATE chunk_fts SET content='example example' WHERE chunk_id='c12';
            INSERT INTO chunk_fts VALUES('orphan','doc','Test','example example example');
        """)
        expected = self.conn.execute("""SELECT c.id,bm25(chunk_fts) FROM chunk_fts
            JOIN chunks c ON c.id=chunk_fts.chunk_id WHERE chunk_fts MATCH '"example"' ORDER BY 2 LIMIT 5""")
        self.assertEqual([(h.citation.chunkId, h.raw_rank) for h in db.search_fts_hits("example", 5)],
                         [tuple(r) for r in expected])
