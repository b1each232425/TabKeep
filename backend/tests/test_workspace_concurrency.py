"""独立 SQLite 文件模拟浏览器并发保存，不连接运行中的后端。"""
import sqlite3
import unittest
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import Barrier
from unittest.mock import patch

from schemas.workspaces import Snapshot
from services import workspaces


class WorkspaceConcurrencyTests(unittest.TestCase):
    def setUp(self) -> None:
        with NamedTemporaryFile(prefix="tabkeep-workspace-", delete=False) as tmp:
            self.path = Path(tmp.name)
        self.addCleanup(self.path.unlink, missing_ok=True)
        self.barrier: Barrier | None = None
        self.timeout = 5
        replacement = patch.object(workspaces, "_connection", self.connection)
        replacement.start()
        self.addCleanup(replacement.stop)

    @contextmanager
    def connection(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.path, timeout=self.timeout)
        conn.row_factory = sqlite3.Row
        try:
            if self.barrier is not None:
                # 两个请求都走到申请写锁这一步后才放行，覆盖先读后写期间的竞争。
                barrier = self.barrier
                conn.set_trace_callback(lambda sql: barrier.wait(3) if sql == "BEGIN IMMEDIATE" else None)
            with conn:
                yield conn
        finally:
            conn.close()

    @staticmethod
    def sample(count: int, offset: int = 0) -> Snapshot:
        return Snapshot.model_validate({
            "name": "工作进度", "browser": "edge",
            "windows": [{"focused": True, "groups": [], "tabs": [
                {"url": f"https://example.test/{i+offset}", "title": str(i),
                 "active": i == 0, "pinned": False, "group": -1}
                for i in range(count)
            ]}],
        })

    def test_manual_shrink_protects_previous_auto_version_after_rotation(self) -> None:
        key = workspaces.change(self.sample(41))["id"]
        full = self.sample(42)
        workspaces.change(full, key, 1, True)
        workspaces.change(self.sample(3), key, 2)
        for revision in range(3, 15):
            workspaces.change(self.sample(3, revision), key, revision, True)
        rows = workspaces.versions()
        self.assertEqual([v["revision"] for v in rows if v["protected"]], [2])
        self.assertEqual(workspaces.read(key, 2), full)
        self.assertEqual([v["revision"] for v in rows if not v["automatic"]], [3, 1])

    def test_auto_retry_reads_committed_head_while_other_writer_holds_lock(self) -> None:
        key = workspaces.change(self.sample(2))["id"]
        current = self.sample(4)
        committed = workspaces.change(current, key, 1, True)
        self.timeout = 0
        with self.connection() as writer:
            writer.execute("BEGIN IMMEDIATE")
            for version in (1, 2):
                self.assertEqual(workspaces.change(current, key, version, True), committed)
        self.assertEqual(len(workspaces.versions()), 2)

    def test_old_optional_fields_do_not_create_a_duplicate_auto_snapshot(self) -> None:
        current = self.sample(2)
        saved = workspaces.change(current)
        with self.connection() as conn:
            conn.execute("UPDATE workspace_versions SET data=?", (current.model_dump_json(exclude_none=True),))
        self.assertEqual(workspaces.change(current, saved["id"], 1, True), saved)
        self.assertEqual(len(workspaces.versions()), 1)

    def test_invalid_snapshot_never_skips_conflict_check_or_blocks_a_valid_new_version(self) -> None:
        original = self.sample(3)
        key = workspaces.change(original)["id"]
        workspaces.change(self.sample(4), key, 1, True)
        with self.connection() as conn:
            conn.execute("UPDATE workspace_versions SET data='{' WHERE revision=2")
        incoming = self.sample(5)
        with self.assertRaises(workspaces.Conflict):
            workspaces.change(incoming, key, 1, True)
        self.assertEqual(workspaces.change(incoming, key, 2, True)["revision"], 3)
        self.assertEqual(workspaces.read(key, 1), original)
        self.assertEqual(workspaces.read(key, 3), incoming)

    def race(self, key: str, other: Snapshot | None) -> list[int | None]:
        def save(snapshot: Snapshot | None) -> int | None:
            try:
                if snapshot is None:
                    workspaces.change(None, key, 1)
                    return 0
                return workspaces.change(snapshot, key, 1, True)["revision"]
            except workspaces.Conflict:
                return None

        self.barrier = Barrier(2)
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(save, (self.sample(4), other)))
        self.assertFalse(self.barrier.broken)
        self.barrier = None
        self.assertEqual([v["revision"] for v in workspaces.versions()], [] if 0 in results else [2, 1])
        return results

    def test_simultaneous_identical_auto_updates_create_one_revision(self) -> None:
        key = workspaces.change(self.sample(2))["id"]
        self.assertEqual(self.race(key, self.sample(4)), [2, 2])
        self.assertEqual(workspaces.read(key, 2), self.sample(4))

    def test_competing_updates_do_not_overwrite_the_winner(self) -> None:
        key = workspaces.change(self.sample(2))["id"]
        updates = [self.sample(4), self.sample(4, 2)]
        results = self.race(key, updates[1])
        self.assertCountEqual(results, [2, None])
        self.assertEqual(workspaces.read(key, 2), updates[results.index(2)])
        with self.assertRaises(workspaces.Conflict):
            workspaces.change(None, key, 1)
        self.assertEqual(workspaces.read(key, 1), self.sample(2))

    def test_delete_and_auto_save_cannot_both_win(self) -> None:
        key = workspaces.change(self.sample(2))["id"]
        results = self.race(key, None)
        self.assertIn(results, ([None, 0], [2, None]))
        if results[0] is None:
            with self.assertRaises(workspaces.Conflict):
                workspaces.change(self.sample(4), key, 1, True)
            self.assertEqual(workspaces.versions(), [])
        else:
            self.assertEqual(workspaces.read(key, 2), self.sample(4))
