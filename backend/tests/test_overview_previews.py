"""仅用内存数据库和合成记录核对概览与完整列表。"""
import os
import sqlite3
import unittest
from contextlib import ExitStack
from datetime import datetime, timezone
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import history, read_later, workspaces
from services import storage, workspaces as workspace_store
from services.auth import token_digest
from services.news import db


class OverviewPreviewTests(unittest.TestCase):
    def setUp(self) -> None:
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.conn = sqlite3.connect(":memory:", check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        stack.callback(self.conn.close)
        stack.enter_context(patch.dict(os.environ, TABKEEP_DISABLE_AUTH="0"))
        stack.enter_context(patch.dict(storage._state, apiToken="owner",
                                       pairedBrowsers={token_digest("paired"): {}}))
        for module, attr in ((db, "connect"), (history, "connect"),
                             (read_later, "_connection"), (workspace_store, "_connection")):
            stack.enter_context(patch.object(module, attr, lambda: self.conn))
        db.init_db()
        read_later.init_table(self.conn)
        workspace_store.versions()
        app = FastAPI()
        for module in (history, read_later, workspaces):
            app.include_router(module.router)
        self.client = stack.enter_context(TestClient(app))
        self.client.headers["X-TabKeep-Token"] = "owner"

    def test_preview_auth_and_empty_lists(self) -> None:
        for path, result in (("/history/recent", []), ("/read-later/preview", {"items": [], "total": 0}),
                             ("/workspaces?limit=1", [])):
            with self.subTest(path=path):
                for key in ("", "invalid", "paired", "owner"):
                    response = self.client.get(path, headers={"X-TabKeep-Token": key})
                    if key in ("paired", "owner"):
                        self.assertEqual(response.status_code, 200)
                        self.assertEqual(response.json(), result)
                    else:
                        self.assertEqual(response.status_code, 401)

    def visits(self, pages: list[int]) -> None:
        with self.conn as conn:
            conn.executemany("INSERT OR IGNORE INTO history_pages VALUES (?,?,?,'example.test')",
                             ((n, f"https://example.test/{n}", str(n)) for n in set(pages)))
            at = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
            conn.executemany("""INSERT INTO history_visits(page,at,browser,visit_key)
                              VALUES(?,?,'edge',?)""",
                             ((n, at, str(i)) for i, n in enumerate(pages)))

    def test_recent_matches_first_page_without_facets_and_expires_old_visits(self) -> None:
        self.visits([5, 4, 3, 2, 1, 1])
        with self.conn as conn:
            conn.execute("UPDATE history_settings SET days=90")
            conn.execute("UPDATE history_visits SET at='2000-01-01' WHERE page=5")
        statements: list[str] = []
        self.conn.set_trace_callback(statements.append)
        rows = self.client.get("/history/recent").json()
        self.conn.set_trace_callback(None)
        self.assertFalse(any("GROUP BY" in sql.upper() or "COUNT(" in sql.upper() for sql in statements))
        self.assertEqual(self.conn.execute("SELECT count(*) FROM history_visits").fetchone()[0], 5)
        self.assertIsNone(self.conn.execute("SELECT 1 FROM history_pages WHERE id=5").fetchone())
        full = self.client.post("/history/query", json={}).json()["rows"]
        self.assertEqual(rows, [full[0], full[2], full[3]])

    def test_recent_deduplicates_only_the_first_hundred_visits(self) -> None:
        self.visits([3, 2] + [1] * 99)
        rows = self.client.get("/history/recent").json()
        self.assertEqual([row["id"] for row in rows], [101, 2])

    def test_later_preview_matches_pinned_order_and_excludes_opened(self) -> None:
        with self.conn as conn:
            conn.executemany("INSERT INTO read_later VALUES(?,?,?,'manual',?,?,?)", [
                (str(n), f"https://later.test/{n}", str(n), str(n // 2), int(n in (0, 1, 8)),
                 "opened" if n in (7, 8) else None) for n in range(9)])
        full = self.client.get("/read-later").json()
        self.assertEqual(len(full), 7)
        self.assertEqual([item["id"] for item in full[:3]], ["0", "1", "6"])
        self.assertEqual(self.client.get("/read-later/preview").json(), {"items": full[:3], "total": 7})

    def test_workspace_limit_preserves_revision_order_when_clock_rolls_back(self) -> None:
        with self.conn as conn:
            conn.executemany("""INSERT INTO workspace_versions
                              (id,revision,name,browser,saved,windows,groups,tabs,data)
                              VALUES(?,?,'工作空间','edge',?,1,0,2,'{}')""",
                             [("a", 1, "2099"), ("a", 2, "2025"), ("b", 1, "2026"), ("c", 1, "2026")])
        full = self.client.get("/workspaces").json()
        self.assertEqual([row["id"] for row in full], ["b", "c", "a", "a"])
        for limit in (1, 2, 5):
            self.assertEqual(self.client.get(f"/workspaces?limit={limit}").json(), full[:limit])
        for invalid in ("0", "-1", "x", "9" * 30):
            self.assertEqual(self.client.get(f"/workspaces?limit={invalid}").status_code, 422)

    def test_latest_workspace_matches_full_order_without_sorting_all_versions(self) -> None:
        with self.conn as conn:
            conn.executemany("""INSERT INTO workspace_versions
                              (id,revision,name,browser,saved,windows,groups,tabs,data)
                              VALUES(?,?,'工作空间','edge',?,1,0,2,'{}')""",
                             ((str(i), revision, str(2000 + (i + revision * 7) % 25))
                              for i in range(100) for revision in range(1, 21)))
        queries: list[str] = []
        self.conn.set_trace_callback(queries.append)
        latest = workspace_store.versions(limit=1)
        self.conn.set_trace_callback(None)
        self.assertEqual(latest, workspace_store.versions()[:1])
        self.assertFalse(any(" OVER " in sql.upper() for sql in queries))
        # 旧库的保存时间允许为空，此时窗口 MIN 会忽略空值。
        with self.conn as conn:
            conn.execute("UPDATE workspace_versions SET saved='2099' WHERE id='1' AND revision=19")
            conn.execute("UPDATE workspace_versions SET saved=NULL WHERE id='1' AND revision=20")
        self.assertEqual(workspace_store.versions(limit=1), workspace_store.versions()[:1])

    def test_large_lists_return_only_the_preview(self) -> None:
        self.visits([i % 500 for i in range(10000)])
        with self.conn as conn:
            conn.executemany("INSERT INTO read_later VALUES(?,?,?,'manual',?,0,NULL)",
                             ((str(i), f"https://later.test/{i}", str(i), f"{i:04}") for i in range(1000)))
            conn.executemany("""INSERT INTO workspace_versions
                              (id,revision,name,browser,saved,windows,groups,tabs,data)
                              VALUES(?,?,'工作空间','edge',?,1,0,2,'{}')""",
                             ((str(i // 10), i % 10 + 1, f"{i:04}") for i in range(1000)))
        for path, full in (("/history/recent", self.client.post("/history/query", json={})),
                           ("/read-later/preview", self.client.get("/read-later")),
                           ("/workspaces?limit=1", self.client.get("/workspaces"))):
            with self.subTest(path=path):
                preview = self.client.get(path)
                self.assertEqual((full.status_code, preview.status_code), (200, 200))
                self.assertLess(len(preview.content), len(full.content) // 10)
                rows = full.json()
                if path == "/history/recent":
                    expected = rows["rows"][:3]
                elif path == "/read-later/preview":
                    expected = {"items": rows[:3], "total": len(rows)}
                else:
                    expected = rows[:1]
                self.assertEqual(preview.json(), expected)
