import hashlib
import sqlite3
import stat
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from release.upgrade import INDEXES, STATE, VERSION, Upgrade, digest, exclusive, read_json, version


def legacy_digest(root: Path) -> str:
    # 单独按旧版的逐目录 Path 排序重算，避免用新实现自证兼容。
    total = hashlib.sha256()

    def visit(path: Path) -> None:
        if path.is_dir():
            for child in sorted(path.iterdir()):
                visit(child)
            return
        total.update(path.relative_to(root).as_posix().encode() + b"\0")
        total.update(hashlib.sha256(path.read_bytes()).digest())

    visit(root)
    return total.hexdigest()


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

    def test_backup_matches_previous_release(self) -> None:
        sub = self.live / "Z" / "嵌套"
        sub.mkdir(parents=True)
        (self.live / "empty").mkdir()
        (self.live / ".dot").touch()
        (self.live / "a").write_bytes(bytes(range(256)) * 1049)
        (self.live / "z.txt").write_bytes(b"after directory")
        for index in range(135):
            (sub / str(index)).write_bytes(bytes([index]) * index)
        expected = legacy_digest(self.live)
        key = self.up.run()["backup"]
        self.assertEqual(read_json(self.up.snapshot(key) / "backup.json")["sha256"], expected)
        self.up.run(restore=key)
        self.assertEqual(legacy_digest(self.live), expected)

    def test_nested_link_and_reparse_point_are_rejected(self) -> None:
        parent = self.live / "nested"
        parent.mkdir()
        child = parent / "entry"
        child.write_bytes(b"original")
        original_lstat = Path.lstat
        for mode, flags in ((stat.S_IFLNK, 0), (stat.S_IFREG, stat.FILE_ATTRIBUTE_REPARSE_POINT)):
            def inspect(path: Path) -> object:
                if path == child:
                    return SimpleNamespace(st_mode=mode, st_file_attributes=flags)
                return original_lstat(path)

            with self.subTest(mode=mode, flags=flags), patch.object(Path, "lstat", inspect):
                with self.assertRaises(ValueError):
                    digest(self.live)
                with self.assertRaises(ValueError):
                    self.up.run()
                self.assertFalse(self.up.pending.exists())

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
