from contextlib import contextmanager
from datetime import datetime, timezone
from sqlite3 import Connection
from typing import Iterator
from uuid import uuid4

from pydantic import ValidationError

from schemas.workspaces import Snapshot
from services.tab_groups import _connection


class Conflict(Exception):
    pass


def _columns(conn: Connection) -> set[str]:
    return {row[1] for row in conn.execute("PRAGMA table_info(workspace_versions)")}


@contextmanager
def _db(*, write: bool = False) -> Iterator[Connection]:
    with _connection() as conn:
        # 和标签组共用数据库。普通预览只读最近提交的数据，不与自动保存争用写锁。
        if write or not {"automatic", "protected"} <= _columns(conn):
            conn.execute("BEGIN IMMEDIATE")
            # 等待写锁期间另一个连接可能已经初始化或迁移了表。
            columns = _columns(conn)
            if not columns:
                conn.execute("""CREATE TABLE workspace_versions (
                    id TEXT, revision INTEGER, name TEXT, browser TEXT, saved TEXT,
                    windows INTEGER, groups INTEGER, tabs INTEGER, data TEXT,
                    automatic INTEGER NOT NULL DEFAULT 0, protected INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY(id, revision))""")
            else:
                if "automatic" not in columns:
                    conn.execute("ALTER TABLE workspace_versions ADD COLUMN automatic INTEGER NOT NULL DEFAULT 0")
                if "protected" not in columns:
                    conn.execute("ALTER TABLE workspace_versions ADD COLUMN protected INTEGER NOT NULL DEFAULT 0")
        yield conn


def versions(limit: int | None = None) -> list[dict]:
    with _db() as conn:
        summary = """
            SELECT id, revision, name, browser, saved, windows, groups, tabs, automatic, protected
            FROM workspace_versions
        """
        if limit == 1:
            # 旧版本排序时间不晚于最新版，同时间又按版本号降序，只需比较每组的最新版。
            # 若旧库有最新版缺失时间，窗口 MIN 会忽略空值，此时沿用完整排序。
            first = conn.execute(summary + """
                JOIN (SELECT id, MAX(revision) AS revision FROM workspace_versions GROUP BY id)
                USING (id, revision)
                ORDER BY saved IS NULL DESC, saved DESC, revision DESC, id LIMIT 1""").fetchone()
            if first is None:
                return []
            if first["saved"] is not None:
                return [dict(first)]
        # 系统时钟回拨时，旧版本的排序时间不得晚于更新的版本。保留实际保存时间用于展示。
        return [dict(row) for row in conn.execute(summary + """
            ORDER BY MIN(saved) OVER (PARTITION BY id ORDER BY revision DESC) DESC, revision DESC, id
            LIMIT ?""", (-1 if limit is None else limit,))]


def read(key: str, version: int) -> Snapshot | None:
    with _db() as conn:
        row = conn.execute("SELECT data FROM workspace_versions WHERE id=? AND revision=?",
                           (key, version)).fetchone()
        return Snapshot.model_validate_json(row[0]) if row else None


def _same_auto_version(conn: Connection, key: str, snapshot: Snapshot, data: str) -> int | None:
    row = conn.execute("SELECT revision, data FROM workspace_versions WHERE id=? "
                       "ORDER BY revision DESC LIMIT 1", (key,)).fetchone()
    if row is None:
        return None
    # 同版本直接比较序列化结果。旧快照可能没有新增的可选字段，仍按模型默认值比较。
    if row["data"] == data:
        return row["revision"]
    try:
        if Snapshot.model_validate_json(row["data"]) == snapshot:
            return row["revision"]
    except ValidationError:
        # 旧数据不可解析时仍需核对版本号，允许以新版本另存当前窗口。
        pass
    return None


def change(snapshot: Snapshot | None, key: str = "", version: int = 0, automatic: bool = False) -> dict:
    data = snapshot.model_dump_json() if snapshot is not None else ""
    auto_snapshot = snapshot if automatic and key else None
    latest = None
    with _db(write=auto_snapshot is None) as conn:
        if key:
            if auto_snapshot is not None:
                # 重连、超时重试以及切换前强制保存经常没有变化，不与标签归档争抢写锁。
                same = _same_auto_version(conn, key, auto_snapshot, data)
                if same is not None:
                    return {"id": key, "revision": same}
                if not conn.in_transaction:
                    conn.execute("BEGIN IMMEDIATE")
            latest = conn.execute("SELECT revision, windows, tabs FROM workspace_versions WHERE id=? "
                                  "ORDER BY revision DESC LIMIT 1", (key,)).fetchone()
            if not latest or latest["revision"] != version:
                # 等待锁期间另一个窗口也可能已提交同一份快照。
                if latest and auto_snapshot is not None:
                    same = _same_auto_version(conn, key, auto_snapshot, data)
                    if same is not None:
                        return {"id": key, "revision": same}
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
        if latest is not None:
            lost = latest["tabs"] - count
            if (len(snapshot.windows) < latest["windows"] or lost >= 10
                    or (lost >= 2 and lost * 2 >= latest["tabs"])):
                # 手动保存可能抢在自动同步之前，同样要保护缩减前的完整版本。
                conn.execute("UPDATE workspace_versions SET protected=1 WHERE id=? AND revision=?", (key, version))
                conn.execute("""UPDATE workspace_versions SET protected=0 WHERE id=? AND revision IN (
                    SELECT revision FROM workspace_versions WHERE id=? AND protected=1
                    ORDER BY revision DESC LIMIT -1 OFFSET 3)""", (key, key))
        conn.execute("""INSERT INTO workspace_versions
            (id,revision,name,browser,saved,windows,groups,tabs,data,automatic)
            VALUES (?,?,?,?,?,?,?,?,?,?)""", (
            key, version + 1, snapshot.name, snapshot.browser, datetime.now(timezone.utc).isoformat(),
            len(snapshot.windows), sum(len(w.groups) for w in snapshot.windows),
            count, data, int(automatic)))
        for kind in (0, 1):
            conn.execute("""DELETE FROM workspace_versions WHERE id=? AND revision IN (
                SELECT revision FROM workspace_versions WHERE id=? AND automatic=?
                ORDER BY revision DESC LIMIT -1 OFFSET 10) AND protected=0""", (key, key, kind))
        return {"id": key, "revision": version + 1}
