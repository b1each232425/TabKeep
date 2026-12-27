import json
import sqlite3
import time
from datetime import datetime, timezone
from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from services.auth import require_api_token, require_owner
from services.news.db import connect
from services.history_archive import policy, expire, prune
from services import activity, history_stats
from schemas.activity import Batch, Category, Preferences

router = APIRouter(prefix="/history", dependencies=[Depends(require_api_token)])
JOIN = " FROM history_visits v JOIN history_pages p ON p.id=v.page "
PAGE_SIZE = 100
VISIT_FIELDS = "SELECT v.id,v.at,v.browser,v.transition,p.url,p.title,p.domain"
VISIT_ORDER = " ORDER BY v.at DESC,v.id DESC LIMIT ?"


class Filters(BaseModel):
    tz: str = "UTC"
    merged: bool = False
    cell: int | None = Field(default=None, ge=0, le=167)
    start: datetime | None = None
    end: datetime | None = None
    browser: str = ""
    domain: str = ""
    url: str = ""
    q: str = ""
    before: tuple[str, int] | None = None
    snapshot: int | None = None


class Settings(BaseModel):
    history: Literal["off", "now", "90days"] | None = None
    activity: Preferences | None = None
    days: Literal[0, 90, 180, 365, 1095]
    blocked: list[str]


class Removal(Filters):
    removeInterest: bool = False
    ids: list[int] = Field(default_factory=list)
    matching: bool = False


class Stats(Filters):
    videos: bool = False
    sort: Literal["duration","count"] = "count"
    merge: bool | None = None
    offset: int = Field(default=0,ge=0)
    limit: int = Field(default=10,ge=1,le=100)
    category: str = ""


@router.post("/activity")
def save_activity(batch: Batch) -> dict:
    with connect() as conn:
        return activity.ingest(conn,batch,policy(conn))


@router.delete("/activity")
def clear_activity() -> dict:
    with connect() as conn:
        activity.barrier(conn)
        conn.execute("DELETE FROM history_activity")
        conn.execute("DELETE FROM activity_checks")
        prune(conn)
    return {"ok": True}


@router.put("/categories")
def categorize(body: Category) -> dict:
    with connect() as conn:
        if body.name:
            conn.execute("INSERT OR REPLACE INTO history_categories VALUES(?,?)",(body.domain,body.name))
        else:
            conn.execute("DELETE FROM history_categories WHERE domain=?",(body.domain,))
    return {"ok": True}


@router.post("/stats/pages")
def site_pages(f: Stats) -> dict:
    with connect() as conn:
        expire(conn, policy(conn)[0])
        return history_stats.aggregate(conn, f, pages=True)


@router.post("/stats")
@router.post("/stats/sites")
def stats(f: Stats) -> dict:
    with connect() as conn:
        expire(conn,policy(conn)[0])
        return history_stats.aggregate(conn,f)


def where(f: Filters, conn: sqlite3.Connection, *, domains: bool = False,
          cutoff: str | None = None) -> tuple[str, list[object]]:
    terms = ["v.id<=?"]
    args: list[object] = [f.snapshot]
    # 快照只限制新增记录，不能让已经过期的访问在搜索、翻页或导出中重新出现。
    if cutoff:
        terms.append("v.at>=?")
        args.append(cutoff)
    for op, value in ((">=", f.start), ("<", f.end)):
        if value:
            terms.append("v.at" + op + "?")
            args.append(value.astimezone(timezone.utc).isoformat(timespec="milliseconds"))
    if f.cell is not None:
        tz = history_stats.zone(f.tz)
        def cell(at: str) -> int:
            dt = datetime.fromisoformat(at).astimezone(tz)
            return dt.weekday()*24+dt.hour
        conn.create_function("local_cell",1,cell)
        terms.append("local_cell(v.at)=?")
        args.append(f.cell)
    if f.domain and f.merged and not domains:
        conn.create_function("site_root",1,history_stats.root)
        terms.append("site_root(p.domain)=?")
        args.append(f.domain)
    for col, value in (("v.browser", f.browser), ("p.url", f.url), ("p.domain", "" if domains or f.merged else f.domain)):
        if value:
            terms.append(col + "=?")
            args.append(value)
    if f.q.strip():
        terms.append("(instr(lower(p.title),lower(?)) OR instr(lower(p.url),lower(?)))")
        args.extend([f.q.strip()] * 2)
    if f.before and not domains:
        terms.append("(v.at,v.id)<(?,?)")
        args.extend(f.before)
    return JOIN + "WHERE " + " AND ".join(terms), args


@router.post("/export")
def export_page(f: Filters):
    return read_page(f, 2000, False)


@router.post("/query")
def query(f: Filters, grouped: bool = False) -> dict:
    if grouped:
        with connect() as conn:
            if f.snapshot is None:
                f.snapshot = conn.execute("SELECT coalesce(max(id),0) FROM history_visits").fetchone()[0]
            sql, args = where(f, conn=conn, cutoff=policy(conn)[0])
            rows = conn.execute(
                "SELECT p.title,p.url,count(*) visits,max(v.at) at" + sql +
                " GROUP BY p.id ORDER BY instr(lower(p.title),lower(?))>0 DESC, at DESC LIMIT 1000",
                [*args, f.q.strip()],
            ).fetchall()
            return {"rows": [dict(row) for row in rows]}
    return read_page(f, PAGE_SIZE, True)


@router.get("/recent")
def recent() -> list[dict]:
    # 与概览原先从第一页去重的范围一致，不扫描其余记录或汇总域名。
    with connect() as conn:
        expire(conn, policy(conn)[0])
        seen: set[str] = set()
        rows = []
        for row in conn.execute(VISIT_FIELDS + JOIN + VISIT_ORDER, (PAGE_SIZE,)):
            if row["url"] in seen:
                continue
            seen.add(row["url"])
            rows.append(dict(row))
            if len(rows) == 3:
                break
        return rows


def read_page(f: Filters, limit: int, facets_enabled: bool) -> dict:
    with connect() as conn:
        cutoff = policy(conn)[0]
        if f.snapshot is None:
            expire(conn, cutoff)
            f.snapshot = conn.execute("SELECT coalesce(max(id),0) FROM history_visits").fetchone()[0]
        sql, args = where(f, conn=conn, cutoff=cutoff)
        rows = [dict(r) for r in conn.execute(VISIT_FIELDS + sql + VISIT_ORDER, [*args, limit + 1])]
        result = {"rows": rows[:limit], "more": len(rows)>limit, "snapshot": f.snapshot}
        if facets_enabled and not f.before:
            facets, values = where(f, conn, domains=True, cutoff=cutoff)
            result["domains"] = [dict(r) for r in conn.execute(
                "SELECT p.domain,count(*) AS n" + facets + " GROUP BY p.domain ORDER BY n DESC,p.domain LIMIT 12", values)]
            result["total"] = conn.execute("SELECT count(*)" + sql, args).fetchone()[0]
        return result


@router.post("/delete")
def remove(f: Removal):
    if f.snapshot is None or f.before or not (f.ids or f.matching):
        raise HTTPException(400, "请重新选择记录")
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        sql, args = where(f,conn=conn)
        if f.ids:
            conn.execute("CREATE TEMP TABLE chosen(id INTEGER PRIMARY KEY)")
            conn.executemany("INSERT OR IGNORE INTO chosen VALUES(?)", [(i,) for i in f.ids])
            sql += " AND v.id IN (SELECT id FROM chosen)"
        conn.execute("INSERT OR IGNORE INTO history_deleted SELECT v.visit_key" + sql, args)
        conn.execute("CREATE TEMP TABLE removed_visits AS SELECT v.page,v.browser,v.at" + sql,args)
        if f.removeInterest:
            removed = conn.execute("""DELETE FROM interest_events WHERE event_type='history_visit'
                AND dedupe_key IN (SELECT v.visit_key""" + sql + ")", args)
            if removed.rowcount:
                # 保留显式兴趣偏好和其他事件，下次由剩余事件重建派生画像。
                conn.execute("DELETE FROM interest_profile_runs")
        activity.remove_matching(conn, bool(f.ids) or f.cell is not None, f.start, f.end)
        count = conn.execute("DELETE FROM history_visits WHERE id IN (SELECT v.id" + sql + ")", args).rowcount
        prune(conn)
        return {"removed": count}


@router.get("/collection")
def collection() -> dict:
    with connect() as conn:
        mode, since = conn.execute("SELECT mode,since FROM history_consent").fetchone()
        barrier = conn.execute("SELECT barrier FROM activity_options").fetchone()[0]
        return dict(history=mode, since=since, options=activity.prefs(conn),
                    barrier=barrier, blocked=sorted(policy(conn)[1]))


@router.get("/settings")
def settings():
    with connect() as conn:
        expire(conn, policy(conn)[0])
        days, blocked = conn.execute("SELECT days,blocked FROM history_settings").fetchone()
        n, first, size = conn.execute("""SELECT count(*),min(at),
            total(length(visit_key)+length(at)+length(browser)+coalesce(length(transition),0)+16)
            FROM history_visits""").fetchone()
        size += conn.execute("SELECT total(length(cast(url||title||domain AS blob))) FROM history_pages").fetchone()[0]
        mode = conn.execute("SELECT mode FROM history_consent").fetchone()[0]
        return dict(history=mode, days=days, blocked=json.loads(blocked), count=n, first=first, size=size, **activity.status(conn))


@router.post("/settings", dependencies=[Depends(require_owner)])
def configure(body: Settings):
    domains = set()
    for text in body.blocked:
        try:
            host = text.strip().lower().rstrip(".")
            if not host or urlsplit("//" + host).hostname != host or any(c.isspace() for c in host):
                raise ValueError
            domains.add(host.encode("idna").decode())
        except (ValueError, UnicodeError):
            raise HTTPException(400, "请输入域名，例如 example.com")
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        if body.history is not None:
            current = conn.execute("SELECT mode FROM history_consent").fetchone()[0]
            if body.history != current:
                since = int(time.time()*1000) - (90*86400000 if body.history == "90days" else 0)
                conn.execute("UPDATE history_consent SET mode=?, since=?", (body.history, since))
        if body.activity is not None:
            if body.activity.enabled != activity.prefs(conn).enabled:
                activity.barrier(conn)
            conn.execute("UPDATE activity_options SET prefs=?",(body.activity.model_dump_json(),))
        for host in domains:
            conn.execute("""DELETE FROM history_activity WHERE page IN
                (SELECT id FROM history_pages WHERE domain=? OR substr(domain,-length(?)-1)='.'||?)""",
                (host,host,host))
        prune(conn)
        conn.execute("UPDATE history_settings SET days=?,blocked=?", (body.days, json.dumps(sorted(domains))))
        expire(conn, policy(conn)[0])
    return settings()
