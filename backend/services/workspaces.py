from contextlib import contextmanager
from datetime import datetime, timezone
from sqlite3 import Connection
from typing import Iterator
from uuid import uuid4

from schemas.workspaces import Snapshot
from services.tab_groups import _connection


class Conflict(Exception):
    pass


@contextmanager
def _db() -> Iterator[Connection]:
    with _connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("""CREATE TABLE IF NOT EXISTS workspace_versions (
            id TEXT, revision INTEGER, name TEXT, browser TEXT, saved TEXT,
            windows INTEGER, groups INTEGER, tabs INTEGER, data TEXT,
            PRIMARY KEY(id, revision))""")
        columns = {row[1] for row in conn.execute("PRAGMA table_info(workspace_versions)")}
        if "automatic" not in columns:
            conn.execute("ALTER TABLE workspace_versions ADD COLUMN automatic INTEGER NOT NULL DEFAULT 0")
        if "protected" not in columns:
            conn.execute("ALTER TABLE workspace_versions ADD COLUMN protected INTEGER NOT NULL DEFAULT 0")
        yield conn


def versions() -> list[dict]:
    with _db() as conn:
        return [dict(row) for row in conn.execute("""
            SELECT id, revision, name, browser, saved, windows, groups, tabs, automatic, protected
            FROM workspace_versions ORDER BY saved DESC, revision DESC""")]


def read(key: str, version: int) -> Snapshot | None:
    with _db() as conn:
        row = conn.execute("SELECT data FROM workspace_versions WHERE id=? AND revision=?",
                           (key, version)).fetchone()
        return Snapshot.model_validate_json(row[0]) if row else None


def change(snapshot: Snapshot | None, key: str = "", version: int = 0, automatic: bool = False) -> dict:
    with _db() as conn:
        if key:
            latest = conn.execute("SELECT revision, data, windows, tabs FROM workspace_versions WHERE id=? "
                                  "ORDER BY revision DESC LIMIT 1", (key,)).fetchone()
            if automatic and latest and snapshot and Snapshot.model_validate_json(latest[1]) == snapshot:
                return {"id": key, "revision": latest[0]}
            if not latest or latest[0] != version:
                raise Conflict("工作空间已更改，请刷新后重试")
        else:
            key = uuid4().hex
        if snapshot is None:
            conn.execute("DELETE FROM workspace_versions WHERE id=?", (key,))
            return {"id": key}
        if conn.execute("SELECT 1 FROM workspace_versions WHERE id<>? AND name=? COLLATE NOCASE",
                        (key, snapshot.name)).fetchone():
            raise Conflict("已有同名工作空间，请更换名称")
        count = sum(len(w.tabs) for w in snapshot.windows)
        if version and automatic:
            lost = latest["tabs"] - count
            if (len(snapshot.windows) < latest["windows"] or lost >= 10
                    or (lost >= 2 and lost * 2 >= latest["tabs"])):
                # 完整版本单独保留，继续记录实际打开的页面，不替用户重开已关闭的窗口。
                conn.execute("UPDATE workspace_versions SET protected=1 WHERE id=? AND revision=?", (key, version))
                conn.execute("""UPDATE workspace_versions SET protected=0 WHERE id=? AND revision IN (
                    SELECT revision FROM workspace_versions WHERE id=? AND protected=1
                    ORDER BY revision DESC LIMIT -1 OFFSET 3)""", (key, key))
        conn.execute("""INSERT INTO workspace_versions
            (id,revision,name,browser,saved,windows,groups,tabs,data,automatic)
            VALUES (?,?,?,?,?,?,?,?,?,?)""", (
            key, version + 1, snapshot.name, snapshot.browser, datetime.now(timezone.utc).isoformat(),
            len(snapshot.windows), sum(len(w.groups) for w in snapshot.windows),
            count, snapshot.model_dump_json(), int(automatic)))
        for kind in (0, 1):
            conn.execute("""DELETE FROM workspace_versions WHERE id=? AND revision IN (
                SELECT revision FROM workspace_versions WHERE id=? AND automatic=?
                ORDER BY revision DESC LIMIT -1 OFFSET 10) AND protected=0""", (key, key, kind))
        return {"id": key, "revision": version + 1}
