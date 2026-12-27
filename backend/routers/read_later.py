from datetime import datetime, timezone
from sqlite3 import Connection
from typing import Literal
from urllib.parse import urlsplit
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from services.auth import require_api_token
from services.tab_groups import _connection

router = APIRouter(prefix="/read-later", dependencies=[Depends(require_api_token)])
PENDING = " FROM read_later WHERE opened IS NULL"
PENDING_PAGES = "SELECT *" + PENDING + " ORDER BY pinned DESC, saved DESC"


class Page(BaseModel):
    url: str = Field(max_length=8192)
    title: str = Field(max_length=4096)
    source: Literal["manual", "idle"]


class Change(BaseModel):
    ids: list[str]
    action: Literal["pin", "unpin", "opened", "delete"]


def init_table(conn: Connection) -> None:
    conn.execute("""
        CREATE TABLE IF NOT EXISTS read_later (
            id TEXT PRIMARY KEY, url TEXT UNIQUE NOT NULL, title TEXT NOT NULL,
            source TEXT NOT NULL, saved TEXT NOT NULL, pinned INTEGER DEFAULT 0,
            opened TEXT
        )
    """)
    conn.execute("""CREATE INDEX IF NOT EXISTS read_later_pending
                    ON read_later(pinned DESC, saved DESC) WHERE opened IS NULL""")


@router.get("")
def pending_pages() -> list[dict]:
    with _connection() as conn:
        init_table(conn)
        return [dict(row) for row in conn.execute(PENDING_PAGES)]


@router.get("/preview")
def preview() -> dict[str, list[dict] | int]:
    with _connection() as conn:
        init_table(conn)
        # 用同一个读事务，避免浏览器同时打开或保存网页时计数与预览不一致。
        conn.execute("BEGIN")
        items = [dict(row) for row in conn.execute(PENDING_PAGES + " LIMIT 3")]
        total = conn.execute("SELECT count(*)" + PENDING).fetchone()[0]
        return {"items": items, "total": total}


@router.post("")
def save_pages(pages: list[Page]):
    with _connection() as conn:
        init_table(conn)
        for page in pages:
            try:
                url = urlsplit(page.url)
                valid = url.scheme in ("http", "https") and url.hostname
            except ValueError:
                valid = False
            if not valid:
                raise HTTPException(422, "仅支持普通网页")
            conn.execute("""
                INSERT INTO read_later(id,url,title,source,saved) VALUES(?,?,?,?,?)
                ON CONFLICT(url) DO UPDATE SET id=excluded.id, title=excluded.title,
                    source=excluded.source, saved=excluded.saved, opened=NULL
            """, (str(uuid4()), page.url, page.title, page.source,
                  datetime.now(timezone.utc).isoformat()))
    return {"saved": len(pages)}


def remove_pending_url(url: str) -> None:
    with _connection() as conn:
        init_table(conn)
        conn.execute("DELETE FROM read_later WHERE url=? AND opened IS NULL", (url,))


@router.post("/change")
def change_pages(change: Change):
    with _connection() as conn:
        init_table(conn)
        for page_id in change.ids:
            if change.action == "delete":
                conn.execute("DELETE FROM read_later WHERE id=?", (page_id,))
            elif change.action == "opened":
                conn.execute("UPDATE read_later SET opened=?, pinned=0 WHERE id=?",
                             (datetime.now(timezone.utc).isoformat(), page_id))
            else:
                conn.execute("UPDATE read_later SET pinned=? WHERE id=?",
                             (change.action == "pin", page_id))
    return {"ok": True}
