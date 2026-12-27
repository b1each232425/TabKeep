import asyncio
import hashlib
import secrets
import time
from collections import OrderedDict
from dataclasses import dataclass
from datetime import datetime, timedelta

from fastapi import HTTPException

from schemas.history_recall import Conditions, Context, Results, Search
from services import storage
from services.knowledge import db as knowledge
from services.history_recall import indexing, models, parser, retrieval
from services.news.db import connect

VISITS = """SELECT v.id,v.at,v.browser,v.transition,p.url,p.title,p.domain
            FROM history_visits v JOIN history_pages p ON p.id=v.page WHERE """


def snapshot() -> int:
    with connect() as conn:
        return conn.execute("SELECT coalesce(max(id),0) FROM history_visits").fetchone()[0]


def status() -> dict:
    with connect() as conn:
        indexing.sync_links(conn)
        conn.commit()
        pending = conn.execute("SELECT count(*) FROM recall_pending").fetchone()[0]
        where, args = retrieval.scope(conn, Conditions(), Search(q="", snapshot=snapshot()))
        counts = conn.execute("""SELECT count(*),count(DISTINCT l.page)
            FROM history_pages p LEFT JOIN (SELECT DISTINCT page FROM history_document_links) l ON l.page=p.id
            WHERE EXISTS(SELECT 1 FROM history_visits v WHERE v.page=p.id AND """ + where + ")", args).fetchone()
    return dict(pending=pending, pages=counts[0], linked=counts[1], enabled=storage.get_knowledge_config().enabled)


def collection(f: Context) -> list[str]:
    if not models.settings()["grants"]["collections"] or not storage.get_knowledge_config().enabled:
        raise HTTPException(403, "未启用收藏检索")
    with connect() as conn:
        indexing.sync_links(conn)
        where, args = retrieval.scope(conn, Conditions(), Search(q="", snapshot=snapshot()))
        links = conn.execute("""SELECT l.doc FROM history_visits v JOIN history_pages p ON p.id=v.page
            JOIN history_document_links l ON l.page=p.id WHERE v.id=? AND """ + where, [f.visit, *args]).fetchall()
    if not links:
        raise HTTPException(404, "未找到对应收藏")
    with knowledge.connection() as kb:
        return [r[0] for doc, in links for r in kb.execute(
            "SELECT content FROM chunks WHERE document_id=? ORDER BY chunk_index", (doc,))]


def context(f: Context) -> dict:
    with connect() as conn:
        where, args = retrieval.scope(conn, Conditions(), Search(q="", snapshot=snapshot()))
        anchor = conn.execute(VISITS+where+" AND v.id=?", [*args, f.visit]).fetchone()
        if not anchor:
            raise HTTPException(404, "这次访问已不可用")
        at = datetime.fromisoformat(anchor["at"])
        around = []
        more = False
        for op, direction in (("<", "DESC"), (">", "ASC")):
            rows = conn.execute(VISITS+where+f""" AND v.browser=? AND v.at BETWEEN ? AND ?
                AND (v.at,v.id){op}(?,?) ORDER BY v.at {direction},v.id {direction} LIMIT ?""",
                [*args, anchor["browser"], retrieval.stamp(at-timedelta(minutes=30)),
                 retrieval.stamp(at+timedelta(minutes=30)), anchor["at"], f.visit, f.limit+1]).fetchall()
            more |= len(rows) > f.limit
            around.extend(rows[:f.limit])
        around.append(anchor)
        around.sort(key=lambda row: (row["at"], row["id"]))
        where, args = retrieval.scope(conn, Conditions(start=f.start, end=f.end),
                                       Search(q="", browser=f.browser, snapshot=snapshot()))
        visits = conn.execute(VISITS+where+" AND p.url=? ORDER BY v.at DESC,v.id DESC", [*args, anchor["url"]])
        return dict(anchor=f.visit, rows=[dict(r) for r in around], more=more,
                    visits=[dict(r) for r in visits])


@dataclass
class PageOrder:
    expires: float
    signature: bytes
    positions: dict[int, int]
    extra: list[str]
    vector: list[float]
    used: list[str]


# 仅短暂保留顺序和召回参数，翻页重新校验历史与收藏，不缓存网址和内容。
_orders: OrderedDict[str, PageOrder] = OrderedDict()


async def search(f: Search) -> Results:
    c = f.conditions or parser.parse(f.q, f.tz)
    if c.start and c.end and c.start >= c.end:
        raise HTTPException(400, "结束时间应晚于开始时间")
    if f.snapshot is None:
        f.snapshot = await asyncio.to_thread(snapshot)
    notes: list[str] = []
    used: list[str] = []
    grants = models.settings()["grants"]
    include = grants["collections"] and storage.get_knowledge_config().enabled
    if not include:
        notes.append("仅搜索浏览记录标题和网址。")
    # 删除的关键词不能通过原始输入再次参与查询。
    q = " ".join(c.terms) if f.conditions else f.q
    extra, vector = [], []
    signature = hashlib.sha256((f.model_dump_json(exclude={"cursor", "offset", "enhanced"})
                                + str(grants) + str(storage.DATA_DIR)).encode()).digest()
    now = time.monotonic()
    while _orders and next(iter(_orders.values())).expires <= now:
        _orders.popitem(last=False)
    prior = _orders.get(f.cursor)
    if f.cursor and (not prior or signature != prior.signature):
        raise HTTPException(409, "搜索结果已过期，请重新搜索")
    if prior:
        extra, vector, used = prior.extra, prior.vector, prior.used
    elif f.enhanced and c.terms and q.strip():
        if grants["rewrite"]:
            try:
                extra = await models.rewrite(q, grants["rewrite"])
                used.append("rewrite")
            except Exception:
                notes.append("查询理解不可用，已使用原关键词。")
        if include and grants["vector"]:
            try:
                result = await models.request("vector", {"input": [q]}, grants["vector"])
                vector = result["data"][0]["embedding"]
                used.append("vector")
            except Exception:
                notes.append("语义搜索不可用，已使用文字匹配。")
    items = await asyncio.to_thread(retrieval.retrieve, f, c, include, vector, extra, notes)
    if not prior and f.enhanced and grants["rerank"] and len(items) > 1 and c.terms:
        try:
            items = await models.rerank(q, items, grants["rerank"])
            used.append("rerank")
        except Exception:
            notes.append("重排序不可用，已保留本地排序。")
    rows = await asyncio.to_thread(retrieval.order, items, f, c, "rerank" in used)
    cursor = f.cursor
    if prior:
        if len(rows) != len(prior.positions) or any(r["id"] not in prior.positions for r in rows):
            raise HTTPException(409, "记录发生了变化，请重新搜索")
        rows.sort(key=lambda r: prior.positions[r["id"]])
    elif len(rows) > 20:
        cursor = secrets.token_hex(16)
        _orders[cursor] = PageOrder(time.monotonic()+300, signature,
                                    {r["id"]: i for i, r in enumerate(rows)}, extra, vector, used)
        while len(_orders) > 5:
            _orders.popitem(last=False)
    return Results(conditions=c, snapshot=f.snapshot, total=len(rows), cursor=cursor,
                   rows=rows[f.offset:f.offset+20], notices=notes, used=used)
