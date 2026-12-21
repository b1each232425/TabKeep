"""用本机历史的只读快照复核自动归类，仅输出聚合数字，不读取手动命名和归类。"""
import argparse
import sqlite3
import sys
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path
from time import perf_counter
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))
from schemas.history_sessions import SessionQuery
from services import history_archive
from services.history_recall import sessions


def snapshot(db: sqlite3.Connection, source: Path) -> None:
    # 先建空的设置表，避免初始化时尝试从兴趣事件回填数据。
    db.execute("PRAGMA temp_store=MEMORY")
    db.execute("CREATE TABLE history_settings(id INTEGER PRIMARY KEY, days INTEGER, blocked TEXT)")
    db.execute("INSERT INTO history_settings VALUES(1,0,'[]')")
    history_archive.initialize(db)
    db.commit()
    db.execute("ATTACH DATABASE ? AS src", (source.resolve(strict=True).as_uri()+"?mode=ro",))
    with db:
        db.execute("INSERT OR REPLACE INTO main.history_settings SELECT id,days,blocked FROM src.history_settings")
        db.execute("INSERT INTO main.history_pages SELECT id,url,title,domain FROM src.history_pages")
        db.execute("""INSERT INTO main.history_visits(id,page,at,browser,transition,visit_key)
                      SELECT id,page,at,browser,transition,CAST(id AS TEXT) FROM src.history_visits""")
        db.execute("""INSERT INTO main.history_activity(id,browser,page,started_at,ended_at,activity_type)
                      SELECT id,browser,page,started_at,ended_at,activity_type FROM src.history_activity
                      WHERE activity_type='browse'""")
    db.execute("DETACH DATABASE src")


def verify(db: sqlite3.Connection) -> None:
    @contextmanager
    def connect() -> Iterator[sqlite3.Connection]:
        with db:
            yield db

    def groups() -> list[sqlite3.Row]:
        return db.execute("SELECT visit,episode,topic FROM session_members ORDER BY visit").fetchall()

    with patch.object(sessions, "connect", connect), patch.object(
        history_archive, "policy", return_value=history_archive.policy(db)
    ):
        start = perf_counter()
        first = sessions.search(SessionQuery(rebuild=True))
        after = perf_counter()
        again = sessions.search(SessionQuery())
        print(f"全量重建及首页 {(after-start)*1000:.0f} ms，重复查询 {(perf_counter()-after)*1000:.0f} ms")
        assert first == again, "重复查询结果不同"
        initial = groups()
        assert initial, "没有可用于测试的历史"
        sessions.search(SessionQuery(rebuild=True))
        assert initial == groups(), "重复重建分组不同"
        joined = " FROM session_members m JOIN history_visits v ON v.id=m.visit "
        episodes, topics = db.execute("SELECT count(DISTINCT episode),count(DISTINCT topic)"+joined).fetchone()
        print(f"可见访问 {len(initial)}，连续时段 {episodes}，会话 {topics}，多网页会话 {first.total}")
        assert not db.execute("SELECT episode"+joined+"GROUP BY episode HAVING count(DISTINCT browser)>1").fetchone()
        assert not db.execute("""SELECT 1 FROM (
            SELECT (julianday(v.at)-julianday(lag(v.at) OVER (PARTITION BY episode ORDER BY v.at,v.id)))*86400 gap
            FROM session_members m JOIN history_visits v ON v.id=m.visit) WHERE gap>1800.01""").fetchone()
        # 删除和重建只发生在已断开源库的内存数据库中。
        sample = initial[::max(1, len(initial)//52)][:52]
        with db:
            db.executemany("DELETE FROM main.history_visits WHERE id=?", [(r[0],) for r in sample])
        sessions.search(SessionQuery())
        incremental = groups()
        assert len(incremental) == len(initial)-len(sample)
        sessions.search(SessionQuery(rebuild=True))
        assert incremental == groups(), "增量更新与全量重建不同"
        print(f"通过：浏览器隔离、时间边界、重建一致性、删除 {len(sample)} 条副本记录后的增量更新")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, default=ROOT / "backend/data/news.sqlite3")
    args = parser.parse_args()
    with closing(sqlite3.connect(":memory:", uri=True)) as memory:
        memory.row_factory = sqlite3.Row
        snapshot(memory, args.db)
        verify(memory)
