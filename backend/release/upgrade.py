"""Run before starting any service. Only the staged copy is ever migrated."""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import sqlite3
import stat
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Iterator
from uuid import UUID, uuid4

VERSION = 3
STATE = "data-version.json"
GROUPS = (
    ("knowledge.db", "knowledge.lance"),
    ("news.sqlite3", "news_assets"),
    ("tab_groups.sqlite3",),
    ("siyuan-collection.sqlite3",),
    ("config.json",), ("models",), ("notes",),
)
INDEXES = {
    "knowledge.db": "documents(updated_at)",
    "news.sqlite3": "interest_events(origin, occurred_at)",
    "tab_groups.sqlite3": "workspace_versions(saved)",
    "siyuan-collection.sqlite3": "saves(fingerprint)",
}
TABLES = {"documents", "chunks", "news_sources", "news_items", "interest_events",
          "workspace_versions", "tab_group_archives", "history_visits", "saves", "read_later",
          "interest_profile_runs", "news_daily_reports", "history_pages", "paragraphs",
          "interest_topics", "interest_preferences"}


def check_path(path: Path) -> None:
    for part in (path, *path.parents):
        if part.is_symlink() or (part.exists() and getattr(part.lstat(), "st_file_attributes", 0)
                                 & stat.FILE_ATTRIBUTE_REPARSE_POINT):
            raise ValueError(f"不支持链接目录或文件 {part.name}")


def _file_entries(root: Path, nested: bool = False) -> Iterator[tuple[Path, int]]:
    if not nested:
        check_path(root)
    # 每个子项只查一次属性。排序后再检查链接，避免沿用遍历目录时的旧状态。
    info = root.lstat()
    if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise ValueError("目录含链接，已停止复制")
    if stat.S_ISREG(info.st_mode):
        yield root, info.st_size
    else:
        for child in sorted(root.iterdir()):
            yield from _file_entries(child, True)


def digest(root: Path) -> str:
    result = hashlib.sha256()
    # 按旧备份的路径顺序逐文件校验，复用缓冲区，避免小文件反复分配。
    buffer = memoryview(bytearray(256 * 1024))
    for path, _ in _file_entries(root):
        result.update(path.relative_to(root).as_posix().encode() + b"\0")
        file_hash = hashlib.sha256()
        with path.open("rb", buffering=0) as stream:
            while size := stream.readinto(buffer):
                file_hash.update(buffer[:size])
        result.update(file_hash.digest())
    return result.hexdigest()


def write_json(path: Path, value: dict) -> None:
    temp = path.with_name(path.name + "." + uuid4().hex)
    with temp.open("x", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.flush()
        os.fsync(stream.fileno())
    temp.replace(path)


def read_json(path: Path) -> dict:
    result = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(result, dict):
        raise ValueError(f"{path.name} 内容无效")
    return result


@contextmanager
def exclusive(parent: Path) -> Iterator[None]:
    check_path(parent)
    parent.mkdir(parents=True, exist_ok=True)
    with (parent / "upgrade.lock").open("a+b") as handle:
        if os.name == "nt":
            import msvcrt
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def readonly(path: Path) -> sqlite3.Connection:
    return sqlite3.connect(path.absolute().as_uri() + "?mode=ro", uri=True)


def version(path: Path) -> int:
    with path.open("rb") as stream:
        header = stream.read(16)
    if header != b"SQLite format 3\0":
        raise ValueError(f"{path.name} 数据库文件无效")
    with closing(readonly(path)) as db:
        return db.execute("PRAGMA user_version").fetchone()[0]


def inventory(root: Path, verify: bool = False) -> dict:
    counts = {}
    for name in INDEXES:
        if (root / name).exists():
            with closing(readonly(root / name)) as db:
                if verify and db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                    raise ValueError(f"{name} 完整性校验失败")
                for table, in db.execute("SELECT name FROM sqlite_master WHERE type='table'"):
                    if table in TABLES:
                        counts[table] = db.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()[0]
    return counts


def copy_entry(src: Path, dest: Path) -> None:
    check_path(src)
    if src.name in INDEXES:
        version(src)
        with closing(readonly(src)) as original, closing(sqlite3.connect(dest)) as clone:
            original.backup(clone)
    elif src.is_dir():
        shutil.copytree(src, dest)
    else:
        shutil.copy2(src, dest)


def initialize(root: Path, name: str) -> None:
    from services import storage, tab_groups, workspaces
    from services.knowledge import db as knowledge
    from services.news import db as news
    from services.note.siyuan_collection import _records

    previous = storage.DATA_DIR, knowledge.DB_PATH
    try:
        storage.DATA_DIR, knowledge.DB_PATH = root, root / "knowledge.db"
        if name == "knowledge.db":
            knowledge.init_db()
        elif name == "news.sqlite3":
            news.init_db()
        elif name == "tab_groups.sqlite3":
            tab_groups.init_db()
            with workspaces._db():
                pass
        elif name == "siyuan-collection.sqlite3":
            _records().close()
    finally:
        storage.DATA_DIR, knowledge.DB_PATH = previous


def migrate(root: Path, app_version: str, checkpoint: Callable[[str], None]) -> None:
    before = inventory(root, True)
    if (root / "config.json").exists():
        read_json(root / "config.json")
    for name, index in INDEXES.items():
        path = root / name
        current = version(path) if path.exists() else 0
        if current > VERSION:
            raise ValueError("数据来自更高版本，请使用新版或恢复旧备份")
        for step in range(current + 1, VERSION + 1):
            if step == 1 or (step == 3 and name == "knowledge.db"):
                initialize(root, name)
            with closing(sqlite3.connect(path)) as db, db:
                db.execute("BEGIN IMMEDIATE")
                if step == 2:
                    table = index.split("(")[0]
                    db.execute(f"CREATE INDEX IF NOT EXISTS idx_upgrade_{table} ON {index}")
                db.execute(f"PRAGMA user_version={step}")
            checkpoint(f"{name}:{step}")
    after = inventory(root, True)
    if any(after.get(key, -1) < count for key, count in before.items()):
        raise ValueError("升级后数据数量减少，已停止切换")
    write_json(root / STATE, {"schema": VERSION, "app": app_version})


class Upgrade:
    def __init__(self, target: Path, app_version: str,
                 checkpoint: Callable[[str], None] = lambda _: None):
        self.target = target.absolute()
        self.app = app_version
        self.checkpoint = checkpoint
        self.store = self.target.parent / "upgrades"
        self.pending = self.store / "pending.json"
        check_path(self.target)
        check_path(self.store)

    def snapshot(self, key: str) -> Path:
        if UUID(key).hex != key:
            raise ValueError("无效的备份编号")
        path = self.store / key
        check_path(path)
        return path

    def check_version(self, state: dict) -> None:
        if state.get("schema", 0) > VERSION:
            raise ValueError("数据来自更高版本")
        installed = state.get("app", "")
        if installed and all(x.isdecimal() for v in (installed, self.app) for x in v.split(".")):
            if tuple(map(int, installed.split("."))) > tuple(map(int, self.app.split("."))):
                raise ValueError("应用版本早于当前数据，请先恢复匹配版本的备份")

    def recover(self) -> None:
        if not self.pending.exists():
            return
        record = read_json(self.pending)
        job = self.snapshot(record["id"])
        old = job / "data"
        if old.exists():
            if self.target.exists():
                self.target.rename(job / "rejected")
            old.rename(self.target)
        elif not record["existing"] and self.target.exists():
            self.target.rename(job / "rejected")
        elif record["existing"] and not self.target.exists():
            raise RuntimeError("缺少原始数据，请从备份恢复")
        # The job directory is private to this operation. Never delete live data.
        for name in ("next", "rejected"):
            if (job / name).is_dir():
                shutil.rmtree(job / name)
        self.pending.unlink()

    def plan(self, source: Path, prefer_source: bool = False) -> dict:
        check_path(source)
        if not source.is_dir() or source.resolve().is_relative_to(self.target.parent.resolve()) or (
                self.target.resolve().is_relative_to(source.resolve())):
            raise ValueError("旧数据目录不可用或与目标重叠")
        selected, conflicts = [], []
        for group in GROUPS:
            if not (source / group[0]).exists():
                continue
            if any((self.target / entry).exists() for entry in group):
                conflicts.append(group[0])
                if not prefer_source:
                    continue
            selected.extend(entry for entry in group if (source / entry).exists())
        for name in INDEXES:
            check_path(source / name)
            check_path(self.target / name)
        return {"selected": selected, "conflicts": conflicts,
                "current": inventory(self.target), "legacy": inventory(source)}

    def run(self, source: Path | None = None, *, prefer_source: bool = False,
            restore: str | None = None) -> dict:
        self.recover()
        live = self.target
        existing = live.exists()
        entries = {p.name: p for p in live.iterdir()} if existing else {}
        selected = []
        if restore:
            job = self.snapshot(restore)
            saved = job / "data"
            if digest(saved) != read_json(job / "backup.json")["sha256"]:
                raise ValueError("备份校验失败，保留当前数据")
            entries = {p.name: p for p in saved.iterdir()}
        else:
            state = read_json(live / STATE) if STATE in entries else {}
            self.check_version(state)
            if state.get("schema") == VERSION and not INDEXES.keys() <= entries.keys():
                raise ValueError("已升级的数据目录缺少数据库，请检查备份")
            for name in INDEXES:
                if name in entries and version(entries[name]) > VERSION:
                    raise ValueError(f"{name} 来自更高版本")
            if source:
                if (source / STATE).exists():
                    self.check_version(read_json(source / STATE))
                selected = self.plan(source, prefer_source)["selected"]
                for group in GROUPS:
                    if group[0] in selected:
                        for item in group:
                            entries.pop(item, None)
                entries.update({name: source / name for name in selected})
            if not selected and state == {"schema": VERSION, "app": self.app}:
                if all(name in entries and version(entries[name]) == VERSION for name in INDEXES):
                    return {"status": "current"}
        size = sum(length for path in entries.values() for _, length in _file_entries(path))
        if shutil.disk_usage(live.parent).free < size + 64 * 1024**2:
            raise OSError("磁盘空间不足，已保留原数据")
        key = uuid4().hex
        job = self.snapshot(key)
        job.mkdir(parents=True)
        stage = job / "next"
        write_json(self.pending, {"id": key, "existing": existing})
        try:
            stage.mkdir()
            for name, path in entries.items():
                if restore:
                    if path.is_dir():
                        shutil.copytree(path, stage / name)
                    else:
                        shutil.copy2(path, stage / name)
                    continue
                if any(name == db + tail for db in INDEXES for tail in ("-wal", "-shm", "-journal")):
                    continue
                copy_entry(path, stage / name)
            if restore:
                if digest(stage) != read_json(self.snapshot(restore) / "backup.json")["sha256"]:
                    raise ValueError("恢复副本校验失败")
                inventory(stage, True)
            else:
                if selected:
                    write_json(stage / "migration-receipt.json", {
                        "migrationVersion": VERSION, "source": str(source),
                        "copiedEntries": selected, "migratedAt": datetime.now(timezone.utc).isoformat()})
                migrate(stage, self.app, self.checkpoint)
            self.checkpoint("staged")
            if existing:
                live.rename(job / "data")
                write_json(job / "backup.json", {"sha256": digest(job / "data"),
                           "created": datetime.now(timezone.utc).isoformat()})
            self.checkpoint("archived")
            stage.rename(live)
            self.checkpoint("published")
            self.pending.unlink()
            return {"status": "restored" if restore else "upgraded",
                    "backup": key if existing else None, "imported": selected}
        except Exception:
            self.recover()
            raise
