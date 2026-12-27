import math
import re
import sqlite3
from collections import defaultdict
from datetime import datetime, timezone
from typing import Any

from schemas.history_recall import Conditions, Search
from services.history_archive import policy
from services.history_recall import indexing, parser
from services.knowledge import db, vector_store
from services.knowledge.cjk import segment_for_fts
from services.news.db import connect


def stamp(d: datetime) -> str:
    return d.astimezone(timezone.utc).isoformat(timespec="milliseconds")


def scope(conn: sqlite3.Connection, c: Conditions, f: Search) -> tuple[str, list]:
    cutoff, blocked = policy(conn)
    terms = ["v.id<=?"]
    args: list[Any] = [f.snapshot]
    for expr, value in (("v.at>=?", cutoff), ("v.at>=?", stamp(c.start) if c.start else None),
                        ("v.at<?", stamp(c.end) if c.end else None), ("v.browser=?", f.browser),
                        ("p.domain=?", f.domainOnly)):
        if value:
            terms.append(expr)
            args.append(value)
    if blocked:
        conn.create_function("allowed", 1, lambda host: not any(host == d or host.endswith("."+d) for d in blocked))
        terms.append("allowed(p.domain)")
    host = c.domain.lower().strip().rstrip(".")
    if host:
        terms.append("(p.domain=? OR substr(p.domain,-length(?)-1)='.'||?)")
        args.extend([host]*3)
    return " AND ".join(terms), args


def body(value: str) -> str:
    # 跳过收藏模板、元数据及仅保存链接的占位内容。
    value = re.sub(r"(?ms)^---\s*\nsource: tabkeep.*?^---\s*$", "", value)
    return re.sub(r"(?m)^(?:# .*|- (?:来源|收藏时间)：.*|---|\[.*\]\(.*\)|- \[.*\]\(.*\))$", "", value).strip()


def fts(groups: list[list[str]]) -> str:
    tokens = dict.fromkeys(segment_for_fts(t).replace('"', '""') for g in groups for t in g if re.search(r"\w", t))
    return " OR ".join(f'"{t}"*' for t in list(tokens)[:96])


def matches(groups: list[list[str]], text: str) -> float:
    text = text.casefold()
    return sum(1 if g[0] in text else 0.65 if any(t in text for t in g[1:]) else 0 for g in groups)


def vector_hits(ids: list[str], vector: list[float]) -> list[dict]:
    import lancedb

    table = lancedb.connect(str(vector_store.LANCE_DIR)).open_table(vector_store.TABLE_NAME)
    rows = []
    for start in range(0, len(ids), 300):
        quoted = ",".join("'" + x.replace("'", "''") + "'" for x in ids[start:start+300])
        rows.extend(table.search(vector).where(f"document_id IN ({quoted})", prefilter=True).limit(80).to_list())
    return sorted(rows, key=lambda r: r["_distance"])


def collections(conn: sqlite3.Connection, where: str, args: list, groups: list[list[str]],
                vector: list[float], notes: list[str]) -> tuple[set[int], dict[int, list], set[int]]:
    links: dict[str, set[int]] = defaultdict(set)
    evidence: dict[int, list] = defaultdict(list)
    semantic: set[int] = set()
    if not db.DB_PATH.exists():
        return set(), evidence, semantic
    indexing.sync_links(conn)
    conn.commit()
    for doc, page in conn.execute("""SELECT l.doc,l.page FROM history_document_links l
        JOIN history_pages p ON p.id=l.page WHERE EXISTS
        (SELECT 1 FROM history_visits v WHERE v.page=p.id AND """+where+")", args):
        links[doc].add(page)
    known = {p for pages in links.values() for p in pages}
    if not known or not groups:
        return known, evidence, semantic
    with db.connection() as kb:
        kb.execute("CREATE TEMP TABLE eligible(doc TEXT PRIMARY KEY)")
        kb.executemany("INSERT INTO eligible VALUES(?)", [(d,) for d in links])

        def add(doc: str, text: str, rank: float, kind: str) -> None:
            text = body(text)
            if not text:
                return
            pos = min((i for g in groups for t in g if (i := text.casefold().find(t)) >= 0), default=0)
            snippet = text[max(0, pos-60):pos+140]
            for page in links[doc]:
                if kind == "语义匹配":
                    semantic.add(page)
                values = evidence[page]
                if (len(values) < 4 or kind == "语义匹配" and len(values) == 4) and not any(
                        v[2] == snippet and v[1] == kind for v in values):
                    values.append((rank, kind, snippet))

        query = fts(groups)
        if query:
            for doc, text, rank in kb.execute("""SELECT c.document_id,c.content,bm25(chunk_fts)
                    FROM chunk_fts JOIN eligible ON eligible.doc=chunk_fts.document_id
                    JOIN chunks c ON c.id=chunk_fts.chunk_id
                    WHERE chunk_fts MATCH ? ORDER BY 3""", (query,)):
                if matches(groups, body(text)):
                    add(doc, text, rank, "收藏内容")
        ready = [r[0] for r in kb.execute("""SELECT id FROM documents JOIN eligible ON doc=id
                                             WHERE embedding_status='ready'""")]
        if len(ready) < len(links):
            notes.append("部分收藏尚无向量，仍可匹配文字。")
        if vector and ready:
            try:
                for i, row in enumerate(vector_hits(ready, vector)):
                    current = kb.execute("""SELECT content FROM chunks WHERE id=? AND document_id=?
                                             AND embedding_status='ready'""",
                                         (row["chunk_id"], row["document_id"])).fetchone()
                    if current:
                        add(row["document_id"], current[0], i, "语义匹配")
            except Exception:
                notes.append("收藏向量检索不可用，已保留文字结果。")
    return known, evidence, semantic


def durations(conn: sqlite3.Connection, c: Conditions, f: Search, pages: set[int]) -> dict[int, int]:
    if not pages:
        return {}
    lo = int(c.start.timestamp()*1000) if c.start else 0
    hi = int(c.end.timestamp()*1000) if c.end else 2**63-1
    cutoff = policy(conn)[0]
    if cutoff:
        lo = max(lo, int(datetime.fromisoformat(cutoff).timestamp()*1000))
    sql = """SELECT page,started_at,ended_at FROM history_activity
             WHERE activity_type='browse' AND started_at<? AND ended_at>?"""
    args: list[int | str] = [hi, lo]
    if f.browser:
        sql += " AND browser=?"
        args.append(f.browser)
    # 小范围命中走已有的 activity_page 索引。大范围只按时间扫描一次，
    # 避免超出旧版 SQLite 的参数上限，也避免分批查询反复排序。
    if len(pages) <= 900:
        sql += " AND page IN (" + ",".join("?" for _ in pages) + ") ORDER BY page,started_at"
        args.extend(pages)
    else:
        sql += " ORDER BY started_at"
    totals: dict[int, int] = defaultdict(int)
    ends: dict[int, int] = {}
    for page, a, b in conn.execute(sql, args):
        if page in pages:
            totals[page] += max(0, min(hi, b)-max(lo, a, ends.get(page, 0)))
            ends[page] = max(b, ends.get(page, 0))
    return totals


def retrieve(f: Search, c: Conditions, include: bool, vector: list[float], extra: list[str],
             notes: list[str]) -> list[dict]:
    original = parser.expand(c.terms)
    groups = original + parser.expand(extra)
    with connect() as conn:
        where, args = scope(conn, c, f)
        pending = conn.execute("SELECT count(*) FROM recall_pending").fetchone()[0]
        if pending:
            notes.append("正在建立索引，部分网页暂时仅匹配标题和网址。")
        known, evidence, semantic = set(), {}, set()
        if include:
            try:
                known, evidence, semantic = collections(conn, where, args, groups, vector, notes)
            except sqlite3.Error:
                conn.rollback()
                notes.append("收藏索引暂时不可用，已搜索浏览记录。")
        if groups:
            conn.execute("CREATE TEMP TABLE candidates(page INTEGER PRIMARY KEY)")
            conn.executemany("INSERT OR IGNORE INTO candidates VALUES(?)", [(p,) for p in evidence])
            query = fts(groups)
            if query:
                conn.execute("""INSERT OR IGNORE INTO candidates SELECT rowid FROM history_pages_fts
                                WHERE history_pages_fts MATCH ?""", (query,))
            conn.create_function("hit", 1, lambda t: matches(groups, t))
            conn.execute("""INSERT OR IGNORE INTO candidates SELECT p.id FROM recall_pending q
                            JOIN history_pages p ON p.id=q.page WHERE hit(p.title||' '||p.url)>0""")
            where += " AND v.page IN (SELECT page FROM candidates)"
        rows = conn.execute("""SELECT p.id AS page,p.url,p.domain,p.title,count(*) AS n,
            max(v.at||printf('%020d',v.id)) AS latest,v.id,v.browser,v.transition,v.at
            FROM history_visits v JOIN history_pages p ON p.id=v.page WHERE """ + where +
            " GROUP BY v.page", args).fetchall()
        times = durations(conn, c, f, {r["page"] for r in rows})
    items = []
    for row in rows:
        page = row["page"]
        title = matches(groups, row["title"])
        url = matches(groups, row["url"])
        parts = evidence.get(page, [])
        if groups and not (title or url or parts):
            continue
        reasons = [{"kind": k, "text": t} for _, k, t in parts
                   if k != "语义匹配" or not any(other[1] == "收藏内容" and other[2] == t for other in parts)]
        if title or url:
            reasons.append({"kind": "标题匹配" if title else "网址匹配", "text": row["title"] if title else row["url"]})
        # 同一条线索即便同时出现在标题、网址与收藏中，也只算一次。
        combined = "\n".join([row["title"], row["url"], *(part[2] for part in parts)])
        coverage = matches(original, combined) / len(original) if original else 0
        item = dict(row)
        item.update(count=row["n"], duration=times.get(page), collected=page in known, evidence=reasons,
                    snippet=parts[0][2] if parts else "", lexical=title*2+url,
                    full=next((-rank for rank, kind, _ in parts if kind == "收藏内容"), None),
                    semantic=next((-rank for rank, kind, _ in parts if kind == "语义匹配"), None),
                    coverage=coverage, rrf=0.0, pages=1)
        items.append(item)
    for field in ("lexical", "full", "semantic"):
        candidates = [r for r in items if r[field] is not None and (field != "lexical" or r[field])]
        last = None
        for rank, r in enumerate(sorted(candidates, key=lambda x: -x[field]), 1):
            if r[field] != last:
                last, position = r[field], rank
            r["rrf"] += 1/(60+position)
    # 先按原始线索覆盖度和多路召回排名确定候选，避免高频的弱匹配占满重排窗口。
    peak = max((r["rrf"] for r in items), default=0) or 1
    for item in items:
        item["relevance"] = .55 * item["rrf"] / peak + .45 * item["coverage"]
    return sorted(items, key=lambda r: (r["relevance"], r["latest"]), reverse=True)


def order(items: list[dict], f: Search, c: Conditions, reranked: bool) -> list[dict]:
    mode = c.intent if f.sort == "auto" else f.sort
    if c.sites and not f.domainOnly:
        sites: dict[str, dict] = {}
        for r in items:
            host = r["domain"]
            if host not in sites:
                sites[host] = r.copy()
                continue
            entry = sites[host]
            entry["count"] += r["count"]
            entry["pages"] += 1
            entry["duration"] = ((entry["duration"] or 0)+(r["duration"] or 0)) or None
            if entry["latest"] < r["latest"]:
                # 站点按最新访问跳转，展示的标题、收藏状态和证据也必须属于该页。
                for k in ("at", "latest", "id", "browser", "url", "transition", "page", "title",
                          "collected", "evidence", "snippet"):
                    entry[k] = r[k]
        items = list(sites.values())
    peak = max((r["relevance"] for r in items), default=0) or 1
    now = datetime.now(timezone.utc)
    for i, r in enumerate(items):
        rel = 1/(1+i/10) if reranked else r["relevance"]/peak
        age = max(0, (now-datetime.fromisoformat(r["at"])).days)
        score = .75*rel + .1/(1+age/30) + .07*min(1, math.log1p(r["count"])/5)
        if r["duration"] is None:
            score /= .92
        else:
            score += .08*min(1, math.log1p(r["duration"]/1000)/9)
        r["score"] = {"recent": r["latest"], "frequent": r["count"],
                      "engaged": r["duration"] or 0}.get(mode, score)
    return sorted(items, key=lambda x: (x["score"], x["latest"]), reverse=True)
