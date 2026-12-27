import sqlite3
import unittest
from contextlib import ExitStack
from datetime import datetime
from unittest.mock import patch

from routers import history
from services import history_archive


class HistoryRetentionTests(unittest.TestCase):
    cutoff = "2026-02-01T00:00:00.000+00:00"
    old = "2026-01-31T23:59:59.999+00:00"

    def setUp(self) -> None:
        self.conn = sqlite3.connect(":memory:")
        self.addCleanup(self.conn.close)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA foreign_keys=ON")
        self.conn.execute("""CREATE TABLE interest_events(
            canonical_url,title,occurred_at,dedupe_key,transition,event_type,origin)""")
        history_archive.initialize(self.conn)
        for key, domain, at in (
            ("old", "expired.test", self.old),
            ("first", "shared.test", self.old),
            ("second", "shared.test", self.cutoff),
            ("new", "new.test", "2026-02-02T00:00:00.000+00:00"),
        ):
            history_archive.record(self.conn, dict(
                raw_url="https://" + domain, raw_time=at, dedupe_key=key,
            ), (None, set()))
        self.conn.commit()
        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.object(history, "connect", return_value=self.conn))
        stack.enter_context(patch.object(history, "policy", return_value=(self.cutoff, set())))

    def test_grouped_search_excludes_expired_visits_and_respects_snapshot(self) -> None:
        rows = history.query(history.Filters(), grouped=True)["rows"]
        self.assertEqual([(row["url"], row["visits"]) for row in rows],
                         [("https://new.test", 1), ("https://shared.test", 1)])
        limited = history.query(history.Filters(snapshot=2), grouped=True)
        self.assertEqual(limited["rows"], [])
        self.assertEqual(self.conn.execute("SELECT count(*) FROM history_visits").fetchone()[0], 4)

    def test_unlimited_retention_and_narrower_start_date(self) -> None:
        with patch.object(history, "policy", return_value=(None, set())):
            self.assertEqual(history.query(history.Filters(snapshot=4))["total"], 4)
            self.assertEqual(len(history.query(history.Filters(), grouped=True)["rows"]), 3)
        filters = history.Filters(snapshot=4, start=datetime.fromisoformat("2026-02-02T08:00:00+08:00"))
        self.assertEqual([r["id"] for r in history.export_page(filters)["rows"]], [4])

    def test_snapshot_rows_totals_facets_and_export_apply_current_retention(self) -> None:
        filters = history.Filters(snapshot=3)
        result = history.query(filters)
        self.assertEqual([row["id"] for row in result["rows"]], [3])
        self.assertEqual((result["snapshot"], result["total"]), (3, 1))
        self.assertEqual(result["domains"], [{"domain": "shared.test", "n": 1}])
        exported = history.export_page(history.Filters(snapshot=3, before=(self.cutoff, 3)))
        self.assertEqual(exported["rows"], [])
        # 分组、翻页和导出不应为过滤旧记录另起清理事务。
        self.assertEqual(self.conn.execute("SELECT count(*) FROM history_visits").fetchone()[0], 4)

    def test_recent_cleans_orphans_and_skips_repeated_full_prune(self) -> None:
        with patch.object(history_archive, "prune", wraps=history_archive.prune) as prune:
            self.assertEqual([row["id"] for row in history.recent()], [4, 3])
            self.assertEqual(history.query(history.Filters())["total"], 2)
            prune.assert_called_once_with(self.conn)
        pages = self.conn.execute("SELECT domain FROM history_pages ORDER BY domain")
        self.assertEqual([row[0] for row in pages], ["new.test", "shared.test"])

    def test_repeated_check_does_not_scan_all_active_segments(self) -> None:
        history.recent()
        ms = int(datetime.fromisoformat(self.cutoff).timestamp() * 1000)
        self.conn.executemany("INSERT INTO history_activity VALUES(?,'client','edge',2,?,?,'browse')",
                              ((str(i), ms + i, ms + i + 1) for i in range(4000)))
        self.conn.commit()
        # 无过期记录时应按时间索引定位，禁止为每批事件遍历全部活动。
        self.conn.set_progress_handler(lambda: 1, 3000)
        try:
            history_archive.expire(self.conn, self.cutoff)
        finally:
            self.conn.set_progress_handler(None, 0)

    def test_activity_expiry_alone_prunes_orphans_and_trims_intersections(self) -> None:
        history.recent()
        ms = int(datetime.fromisoformat(self.cutoff).timestamp() * 1000)
        self.conn.execute("INSERT INTO history_pages VALUES (9,'https://only.test','','only.test')")
        self.conn.executemany("INSERT INTO history_activity VALUES(?,'client','edge',?,?,?,'browse')", [
            ("expired", 9, ms - 20, ms),
            ("legacy", 9, ms + 20, ms - 20),
            ("crosses", 2, ms - 20, ms + 20),
        ])
        self.conn.executemany("INSERT INTO activity_checks VALUES('edge',?)",
                              [(ms // 3600000 - 1,), (ms // 3600000,)])
        history.recent()
        self.assertIsNone(self.conn.execute("SELECT 1 FROM history_pages WHERE id=9").fetchone())
        segments = self.conn.execute("SELECT id,started_at,ended_at FROM history_activity")
        self.assertEqual([tuple(row) for row in segments], [("crosses", ms, ms + 20)])
        checks = self.conn.execute("SELECT hour FROM activity_checks")
        self.assertEqual([row[0] for row in checks], [ms // 3600000])

    def test_live_activity_keeps_page_after_its_last_visit_expires(self) -> None:
        ms = int(datetime.fromisoformat(self.cutoff).timestamp() * 1000)
        self.conn.execute("INSERT INTO history_activity VALUES('a','client','edge',1,?,?,'browse')",
                          (ms, ms + 20))
        history.recent()
        self.assertIsNone(self.conn.execute("SELECT 1 FROM history_visits WHERE page=1").fetchone())
        self.assertIsNotNone(self.conn.execute("SELECT 1 FROM history_pages WHERE id=1").fetchone())

    def test_startup_repairs_existing_orphans_even_if_nothing_expired(self) -> None:
        history.recent()
        self.conn.execute("INSERT INTO history_pages VALUES (9,'https://only.test','','only.test')")
        with patch.object(history_archive, "policy", return_value=(self.cutoff, set())):
            history_archive.initialize(self.conn)
        self.assertIsNone(self.conn.execute("SELECT 1 FROM history_pages WHERE id=9").fetchone())
