import unittest
from contextlib import contextmanager
from sqlite3 import Connection
from typing import Iterator
from unittest.mock import patch
from uuid import uuid4

from tests.helpers import IsolatedBackendState
from schemas.workspaces import Snapshot
from services import workspaces


class WorkspaceProtectionTests(unittest.TestCase):
    def setUp(self) -> None:
        state = IsolatedBackendState("workspace-protection-" + uuid4().hex)
        state.setup()
        self.addCleanup(state.teardown)

    @staticmethod
    def sample(size: int, windows: int = 1, offset: int = 0) -> Snapshot:
        return Snapshot.model_validate({
            "name": "恢复测试", "browser": "edge",
            "windows": [dict(focused=w == 0, groups=[], tabs=[
                dict(url=f"https://example.test/{w}/{i+offset}", title=str(i),
                     active=i == 0, group=-1, pinned=False)
                for i in range(size)]) for w in range(windows)]})

    def test_last_visit_survives_workspace_round_trip(self) -> None:
        snapshot = self.sample(2)
        snapshot.windows[0].tabs[1].lastVisitedAt = 1700000000000
        key = workspaces.change(snapshot)["id"]
        self.assertEqual(workspaces.read(key, 1), snapshot)

    def test_latest_revision_wins_after_clock_rollback(self) -> None:
        key = workspaces.change(self.sample(2))["id"]
        workspaces.change(self.sample(3), key, 1, True)
        with workspaces._connection() as conn:
            conn.execute("UPDATE workspace_versions SET saved='2099-12-31' WHERE revision=1")
        self.assertEqual([v["revision"] for v in workspaces.versions()], [2, 1])

    def test_reading_committed_snapshots_during_tab_group_write(self) -> None:
        snapshot = self.sample(2)
        key = workspaces.change(snapshot)["id"]
        connection = workspaces._connection

        @contextmanager
        def no_wait() -> Iterator[Connection]:
            with connection() as conn:
                conn.execute("PRAGMA busy_timeout = 0")
                yield conn

        # 另一个连接正在写标签组，概览和继续工作仍应读到最后一次提交的快照。
        with connection() as writer, patch.object(workspaces, "_connection", no_wait):
            writer.execute("BEGIN IMMEDIATE")
            self.assertEqual(workspaces.versions()[0]["id"], key)
            self.assertEqual(workspaces.read(key, 1), snapshot)

    def test_old_schema_read_migrates_without_losing_snapshots(self) -> None:
        snapshot = self.sample(3)
        with workspaces._connection() as conn:
            conn.execute("""CREATE TABLE workspace_versions (
                id TEXT, revision INTEGER, name TEXT, browser TEXT, saved TEXT,
                windows INTEGER, groups INTEGER, tabs INTEGER, data TEXT, PRIMARY KEY(id, revision)
            )""")
            conn.execute("INSERT INTO workspace_versions VALUES('old',1,'旧快照','edge','2025',1,0,3,?)",
                         (snapshot.model_dump_json(),))
        self.assertEqual(workspaces.read("old", 1), snapshot)
        self.assertEqual(workspaces.versions()[0]["protected"], 0)
        self.assertEqual(workspaces.change(self.sample(2), "old", 1, True)["revision"], 2)
        self.assertEqual(workspaces.versions()[0]["automatic"], 1)

    def test_large_drop_retains_full_version_after_rotation(self) -> None:
        key = workspaces.change(self.sample(65))["id"]
        full = self.sample(66)
        workspaces.change(full, key, 1, True)
        for version in range(2, 17):
            workspaces.change(self.sample(4, offset=version), key, version, True)
        rows = workspaces.versions()
        self.assertEqual([v["revision"] for v in rows if v["protected"]], [2])
        self.assertEqual(rows[0]["tabs"], 4)
        self.assertEqual(workspaces.read(key, 2), full)
        workspaces.change(full, key, 17, True)
        self.assertEqual(workspaces.read(key, 18), full)
        workspaces.change(None, key, 18)
        self.assertFalse(workspaces.versions())

    def test_window_loss_small_change_and_limit(self) -> None:
        key = workspaces.change(self.sample(3, 2))["id"]
        workspaces.change(self.sample(6), key, 1, True)
        workspaces.change(self.sample(5), key, 2, True)
        self.assertEqual([v["revision"] for v in workspaces.versions() if v["protected"]], [1])
        for version in range(3, 11):
            workspaces.change(self.sample(2 if version % 2 else 5), key, version, True)
        self.assertEqual([v["revision"] for v in workspaces.versions() if v["protected"]], [9, 7, 5])
