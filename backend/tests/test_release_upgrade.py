import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from release.upgrade import INDEXES, STATE, VERSION, Upgrade, digest, exclusive, read_json, version


class UpgradeTest(unittest.TestCase):
    def setUp(self) -> None:
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.live = self.root / "backend/data"
        self.live.mkdir(parents=True)
        self.old = self.root / "legacy"
        self.old.mkdir()
        self.up = Upgrade(self.live, "1.0.0")

    def test_import_and_rollback(self) -> None:
        (self.old / "config.json").write_text('{"legacy":true}')
        (self.live / "extra").write_text("keep")
        (self.live / "config.json").write_text("{}")
        baseline = digest(self.live)
        self.assertEqual(self.up.plan(self.old)["conflicts"], ["config.json"])
        self.assertEqual(digest(self.live), baseline)
        self.up.run(self.old)
        self.assertEqual(read_json(self.live / "config.json"), {})
        backup = self.up.run(self.old, prefer_source=True)["backup"]
        self.assertTrue(read_json(self.live / "config.json")["legacy"])
        self.assertEqual((self.live / "extra").read_text(), "keep")
        self.assertEqual(self.up.run()["status"], "current")
        self.up.run(restore=backup)
        self.assertEqual(read_json(self.live / "config.json"), {})

    def test_steps_and_future(self) -> None:
        self.up.run()
        for name in INDEXES:
            self.assertEqual(version(self.live / name), VERSION)
        path = self.live / "news.sqlite3"
        with closing(sqlite3.connect(path)) as db:
            db.execute("PRAGMA user_version=1")
        events = []
        Upgrade(self.live, "1.0.1", events.append).run()
        self.assertEqual(events[:2], ["news.sqlite3:2", "news.sqlite3:3"])
        with self.assertRaises(ValueError):
            self.up.run()
        with closing(sqlite3.connect(path)) as db:
            db.execute("PRAGMA user_version=999")
        with self.assertRaises(ValueError):
            Upgrade(self.live, "1.0.1").run()
        self.assertEqual(version(path), 999)

    def test_refuse_corrupt_and_space(self) -> None:
        with patch("release.upgrade.shutil.disk_usage") as usage:
            usage.return_value.free = 0
            with self.assertRaises(OSError):
                self.up.run()
        (self.live / "knowledge.db").write_bytes(b"bad")
        with self.assertRaises(ValueError):
            self.up.run()
        self.assertFalse((self.live / STATE).exists())

    def test_abort_and_bad_backup(self) -> None:
        def fail(at: str) -> None:
            if at == "published":
                raise RuntimeError("injected")
        (self.live / "config.json").write_text("{}")
        before = digest(self.live)
        with self.assertRaises(RuntimeError):
            Upgrade(self.live, "2", fail).run()
        self.assertEqual(digest(self.live), before)
        key = self.up.run()["backup"]
        (self.up.snapshot(key) / "data/config.json").write_text('{"changed":true}')
        current = digest(self.live)
        with self.assertRaises(ValueError):
            self.up.run(restore=key)
        self.assertEqual(digest(self.live), current)

    def test_wal_snapshot(self) -> None:
        with closing(sqlite3.connect(self.old / "tab_groups.sqlite3")) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("CREATE TABLE sample(value INTEGER)")
            db.execute("INSERT INTO sample VALUES(42)")
            db.commit()
            self.up.run(self.old)
            with closing(sqlite3.connect(self.live / "tab_groups.sqlite3")) as copied:
                self.assertEqual(copied.execute("SELECT value FROM sample").fetchone(), (42,))

    def test_lock_and_overlap(self) -> None:
        with exclusive(self.live.parent), self.assertRaises(OSError), exclusive(self.live.parent):
            self.fail("second writer")
        with self.assertRaises(ValueError):
            self.up.plan(self.root)
        with self.assertRaises(ValueError):
            self.up.run(restore="../data")
