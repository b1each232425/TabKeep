"""监控通知独立于检查调度，保留每次变化，按批次领取与确认。"""
import sqlite3
import time
import uuid
from datetime import datetime

from schemas.watch_notifications import NoticeReceipt, NoticeSettings
from services.news import db

LEASE_SECONDS = 90
HISTORY_SECONDS = 7 * 86400


def init(c: sqlite3.Connection) -> None:
    c.executescript("""
        CREATE TABLE IF NOT EXISTS watch_notice_settings(
            id INTEGER PRIMARY KEY CHECK(id=1), settings TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS watch_notices(
            id INTEGER PRIMARY KEY, source TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
            message TEXT NOT NULL, created REAL NOT NULL, item_id TEXT, batch TEXT,
            owner TEXT, token TEXT, expires REAL NOT NULL DEFAULT 0, delivered REAL,
            failure INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS idx_watch_notices_batch ON watch_notices(batch);
        CREATE INDEX IF NOT EXISTS idx_watch_notices_source ON watch_notices(source, delivered);
        CREATE INDEX IF NOT EXISTS idx_watch_notices_delivered ON watch_notices(delivered);
    """)
    # 旧提醒没有类型记录，不根据文案或文章是否存在猜测它是否为故障。
    if not any(row[1] == "failure" for row in c.execute("PRAGMA table_info(watch_notices)")):
        c.execute("ALTER TABLE watch_notices ADD COLUMN failure INTEGER NOT NULL DEFAULT 0")
    # 升级前尚未发出的旧提醒也应送达。
    c.execute("""
        INSERT INTO watch_notices(source,message,created)
        SELECT w.id,w.notice,? FROM watches w WHERE w.notice IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM watch_notices n WHERE n.source=w.id AND n.delivered IS NULL)
    """, (time.time(),))


def enqueue(c: sqlite3.Connection, source: str, message: str, item_id: str | None = None,
            *, failure: bool = False) -> None:
    c.execute("INSERT INTO watch_notices(source,message,created,item_id,failure) VALUES (?,?,?,?,?)",
              (source, message, time.time(), item_id, int(failure)))
    c.execute("UPDATE watches SET notice=? WHERE id=?", (message, source))


def clear_unclaimed_failures(c: sqlite3.Connection, source: str) -> None:
    """与检查成功共用事务。已领取的批次可能已经展示，保留原批次用于回执和重试。"""
    removed = c.execute("""
        DELETE FROM watch_notices WHERE source=? AND failure=1 AND batch IS NULL AND delivered IS NULL
    """, (source,))
    if removed.rowcount:
        # 同步旧版单条通知字段，防止重启时把已撤回的故障再次入队。
        c.execute("""
            UPDATE watches SET notice=(SELECT message FROM watch_notices
                WHERE source=? AND delivered IS NULL ORDER BY id DESC LIMIT 1) WHERE id=?
        """, (source, source))


def settings(c: sqlite3.Connection) -> NoticeSettings:
    row = c.execute("SELECT settings FROM watch_notice_settings WHERE id=1").fetchone()
    return NoticeSettings.model_validate_json(row[0]) if row else NoticeSettings()


def save_settings(cfg: NoticeSettings) -> NoticeSettings:
    with db.connect() as c:
        c.execute("INSERT OR REPLACE INTO watch_notice_settings VALUES (1,?)", (cfg.model_dump_json(),))
    return cfg


def quiet(cfg: NoticeSettings, stamp: float) -> bool:
    if not cfg.quiet:
        return False
    current = datetime.fromtimestamp(stamp).strftime("%H:%M")
    if cfg.start < cfg.end:
        return cfg.start <= current < cfg.end
    return current >= cfg.start or current < cfg.end


def _delivered(c: sqlite3.Connection, batch: str, stamp: float) -> None:
    c.execute("UPDATE watch_notices SET delivered=? WHERE batch=? AND delivered IS NULL", (stamp, batch))
    # 同一来源可能在扩展创建通知期间又发生了变化，不清除新一轮的待发消息。
    c.execute("""
        UPDATE watches SET notice=NULL WHERE id IN (SELECT source FROM watch_notices WHERE batch=?)
        AND NOT EXISTS (SELECT 1 FROM watch_notices n WHERE n.source=watches.id AND n.delivered IS NULL)
    """, (batch,))


def acknowledge(receipt: NoticeReceipt) -> bool:
    with db.connect() as c:
        c.execute("BEGIN IMMEDIATE")
        row = c.execute("""
            SELECT delivered FROM watch_notices WHERE batch=? AND token=? AND owner=? LIMIT 1
        """, (receipt.batch, receipt.token, receipt.client)).fetchone()
        if not row:
            return False
        if row["delivered"] is None:
            _delivered(c, receipt.batch, time.time())
        return True


def claim(client: str, reliable: bool) -> dict[str, object]:
    """同一批次重试沿用通知 ID、轮换回执，过期回执不能确认已重领的批次。"""
    with db.connect() as c:
        c.execute("BEGIN IMMEDIATE")
        stamp = time.time()
        c.execute("DELETE FROM watch_notices WHERE delivered < ?", (stamp - HISTORY_SECONDS,))
        cfg = settings(c)
        if quiet(cfg, stamp):
            return {"notices": []}
        if cfg.interval and c.execute("""
            SELECT 1 FROM watch_notices WHERE delivered > ? OR (delivered IS NULL AND expires > ?) LIMIT 1
        """, (stamp - cfg.interval * 60, stamp)).fetchone():
            return {"notices": []}

        # 浏览器专属任务只能发给绑定的客户端，公开网页只由先领取的一端通知。
        rows = c.execute("""
            SELECT n.id,n.batch,n.created FROM watch_notices n
            JOIN watches w ON w.id=n.source JOIN news_sources s ON s.id=w.id
            WHERE n.delivered IS NULL AND w.client IN ('',?) AND s.is_deleted=0
            AND n.expires<=? AND (n.batch IS NULL OR n.owner=? OR NOT EXISTS (
                SELECT 1 FROM watch_notices other JOIN watches ow ON other.source=ow.id
                WHERE other.batch=n.batch AND ow.client<>''
            )) ORDER BY n.created,n.id
        """, (client, stamp, client)).fetchall()
        if not rows or rows[0]["created"] + cfg.digest * 60 > stamp:
            return {"notices": []}

        previous = rows[0]["batch"]
        batch = previous or uuid.uuid4().hex
        token = uuid.uuid4().hex
        c.executemany("""
            UPDATE watch_notices SET batch=?,owner=?,token=?,expires=? WHERE id=?
        """, [(batch, client, token, stamp + LEASE_SECONDS, row["id"])
              for row in rows if row["batch"] == previous])
        notices = [dict(row) for row in c.execute("""
            SELECT n.source AS id,s.title,n.message AS notice FROM watch_notices n
            JOIN news_sources s ON s.id=n.source WHERE n.batch=? AND n.token=? ORDER BY n.id
        """, (batch, token))]
        if not reliable:
            # 旧版扩展没有回执能力，维持一次轮询消费一次的约定。
            _delivered(c, batch, stamp)
            return {"notices": notices}
        return {"notices": notices, "receipt": {"client": client, "batch": batch, "token": token}}


def summary(batch: str) -> list[dict[str, object]]:
    """只回读对应批次，展示当时的提醒与资讯标题，不混入后续变化。"""
    with db.connect() as c:
        return [dict(row) for row in c.execute("""
            SELECT n.source AS id,s.title,n.message AS notice,n.created,i.title AS article
            FROM watch_notices n JOIN news_sources s ON s.id=n.source
            LEFT JOIN news_items i ON i.id=n.item_id AND i.source_id=n.source
            WHERE n.batch=? AND s.is_deleted=0 AND (n.delivered IS NULL OR n.delivered>=?)
            ORDER BY n.created DESC,n.id DESC
        """, (batch, time.time() - HISTORY_SECONDS))]
