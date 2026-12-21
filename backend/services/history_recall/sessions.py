"""本地会话。只保存访问编号间的关系，标题和网址始终从当前可见历史读取。"""
import re
import sqlite3
from collections import Counter
from datetime import datetime
from urllib.parse import parse_qs, unquote, urlsplit

from fastapi import HTTPException

from schemas.history_recall import Conditions, Search
from schemas.history_sessions import (
    SessionDetail, SessionEdit, SessionGrouping, SessionPage, SessionQuery, SessionSelection, SessionVisit, Summary,
)
from services.history_recall.retrieval import scope, stamp
from services.news.db import connect

DB = sqlite3.Connection
Row = sqlite3.Row
VERSION = 3


def page_key(url: str) -> str:
    """仅用于会话内判重，打开和归档仍使用访问时的网址。"""
    if "?" not in url and "bilibili.com/video/" not in url:
        return url
    u = urlsplit(url)
    if u.netloc.lower() in {"www.bilibili.com", "bilibili.com", "m.bilibili.com"}:
        video = re.fullmatch(r"/video/(BV[A-Za-z0-9]{10}|av[0-9]+)/?", u.path)
        if video:
            parts = parse_qs(u.query, keep_blank_values=True).get("p", ["1"])
            if len(parts) == 1 and re.fullmatch(r"[1-9][0-9]*", parts[0]):
                return f"bilibili:{video[1]}:{parts[0]}"
    # 保留搜索条件、分页、路由片段及其原始编码。
    query = "&".join(item for item in u.query.split("&")
                     if item.partition("=")[0].lower() not in {"fbclid", "gclid", "mc_eid", "mc_cid"}
                     and not item.lower().startswith("utm_"))
    return u._replace(query=query).geturl() if query != u.query else url


def initialize(conn: DB) -> None:
    for sql in (
        "CREATE TABLE IF NOT EXISTS session_members(visit INTEGER PRIMARY KEY,episode INTEGER,topic INTEGER)",
        "CREATE INDEX IF NOT EXISTS session_topic ON session_members(topic)",
        "CREATE INDEX IF NOT EXISTS session_episode ON session_members(episode)",
        "CREATE TABLE IF NOT EXISTS session_names(visit INTEGER PRIMARY KEY,name TEXT)",
        "CREATE TABLE IF NOT EXISTS session_pins(visit INTEGER PRIMARY KEY,group_key TEXT NOT NULL)",
        "CREATE TABLE IF NOT EXISTS session_dirty(browser TEXT PRIMARY KEY,at TEXT)",
        "CREATE TABLE IF NOT EXISTS session_index(version INTEGER,cutoff TEXT)",
        """CREATE TRIGGER IF NOT EXISTS session_add AFTER INSERT ON history_visits BEGIN
            INSERT INTO session_dirty VALUES(new.browser,new.at)
            ON CONFLICT(browser) DO UPDATE SET at=min(at,excluded.at); END""",
        """CREATE TRIGGER IF NOT EXISTS session_remove AFTER DELETE ON history_visits BEGIN
            DELETE FROM session_names WHERE visit=old.id;
            DELETE FROM session_pins WHERE visit=old.id;
            DELETE FROM session_members WHERE visit=old.id;
            INSERT INTO session_dirty VALUES(old.browser,old.at)
            ON CONFLICT(browser) DO UPDATE SET at=min(at,excluded.at); END""",
        """CREATE TRIGGER IF NOT EXISTS session_title AFTER UPDATE OF title ON history_pages
            WHEN old.title<>new.title BEGIN
            INSERT INTO session_dirty SELECT browser,min(at) FROM history_visits WHERE page=new.id GROUP BY browser
            ON CONFLICT(browser) DO UPDATE SET at=min(at,excluded.at); END""",
        """CREATE TRIGGER IF NOT EXISTS session_policy AFTER UPDATE OF blocked,days ON history_settings BEGIN
            DELETE FROM session_index; DELETE FROM session_members; END""",
    ):
        conn.execute(sql)


_STOP = set("https http www com org net html index github google bing search baidu video youtube bilibili "
            "watch item detail user list post blog docs page read login sign account new official online "
            "在线 免费 查询 百科 搜索 工具 管理 平台 发布 技术 最新 图片 模型 系统 模板 应用 软件 编辑 文件 "
            "home page the and for with from 文档 首页 主页 搜索 结果 百度 哔哩 哩哔 知乎 视频 分享 官方 网站 "
            "教程 介绍 个人 中心 登录 详情 社区 博客 专栏 开发 文章 资源 下载 "
            "app bbs link links forum forums community threads articles view issues issue pull request "
            "release releases repository project code source extension browser chrome edge "
            "guide documentation introduction tutorial pricing api client server default "
            "小黑 黑盒 哔哩 哩哔 资讯 推荐 讨论 新闻 内容 相关 热门 问题".split())
_FORGES = {"github.com", "gitlab.com", "gitee.com"}
_SEARCH = {"google.com", "bing.com", "cn.bing.com", "baidu.com", "duckduckgo.com",
           "github.com", "youtube.com", "zhihu.com", "search.bilibili.com"}


def features(row: Row) -> tuple[set[str], str, str]:
    url = urlsplit(row["url"])
    host = row["domain"].removeprefix("www.")
    query = ""
    if host in _SEARCH:
        params = parse_qs(url.query)
        query = next((params[k][0] for k in ("q", "wd", "keyword", "search_query") if k in params), "")
    # 路由模板和文章编号不参与分词。只有明确的仓库路径能独立识别项目。
    parts = unquote(url.path).strip("/").casefold().split("/")
    project = ""
    if host in _FORGES and len(parts) >= 2 and parts[0] not in {
        "search", "topics", "users", "orgs", "marketplace", "features", "settings", "notifications",
        "collections", "sponsors", "login", "explore", "organizations", "trending",
    }:
        project = "/".join(parts[:2])
    title = row["title"][:600].casefold()
    # 页面末尾的站点署名不是内容。保留正文中的同名关键词供跨站检索。
    main, sep, suffix = title.rpartition(" - ")
    if sep and (suffix.endswith((" forum", " community")) or suffix.strip() in host.split(".")):
        title = main
    if project:
        # 仓库所有者和共享的 Issues 等导航词会混淆同一组织下的其他项目。
        title = title.replace(project, " "+parts[1]+" ")
    title = re.sub(r"(?:[_|· -]+)(?:小黑盒|哔哩哔哩|bilibili|知乎|github|掘金|百度搜索)+\s*$", "", title)
    tokens = set()
    for word in re.findall(r"[a-z][a-z0-9+#]{2,}|[\u3400-\u9fff]{2,}", (query.casefold()+" "+title)[:600]):
        if word[0].isascii():
            tokens.add(word)
        else:
            tokens.update(word[i:i+2] for i in range(len(word)-1))
    return tokens - _STOP, project, query.strip()


def partition(rows: list[Row]) -> list[tuple[int, int, int]]:
    # 行为连续性与主题归属分开判断。每次只与一张有共同线索的历史网页比较，
    # 避免从多个不相干的页面各凑一个弱线索，最终将两个主题串到一起。
    result = []
    recent: dict[str, tuple[float, int, str, set[str]]] = {}
    projects: dict[int, tuple[str, str]] = {}
    episode = 0
    previous_time = 0.0
    for row in rows:
        now = datetime.fromisoformat(row["at"]).timestamp()
        tokens, project, _ = features(row)
        host = row["domain"].removeprefix("www.")
        key = page_key(row["url"])
        recent = {p: entry for p, entry in recent.items() if now-entry[0] <= 1800}
        best, best_score = 0, (0, 0.0)
        same_site = False
        for page, (at, topic, site, terms) in recent.items():
            same_site |= site == host
            if page == key:
                best = topic
                break
            if project and topic in projects:
                if projects[topic] == (host, project):
                    best = topic
                    break
                continue
            overlap = tokens & terms
            if not overlap:
                continue
            # 单个中文双字词不足以归类。英文专名可跨站，短词需要同站补强。
            evidence = sum(3 if word.isascii() and len(word) >= 5 else 2 if word.isascii() else 1
                           for word in overlap)
            score = (evidence + int(site == host), at)
            if score[0] >= 3 and score > best_score:
                best, best_score = topic, score
        gap = now-previous_time
        if not episode or gap > 1800 or (gap > 300 and not best and not same_site):
            recent.clear()
            projects.clear()
            episode = row["id"]
            best = 0
        topic = best or row["id"]
        if project:
            projects[topic] = (host, project)
        recent[key] = (now, topic, host, tokens)
        result.append((row["id"], episode, topic))
        previous_time = now
    return result


def _apply_pins(conn: DB, members: list[tuple[int, int, int]]) -> list[tuple[int, int, int]]:
    # 手动调整限于同一段连续浏览，不跨浏览器、删除断点或新的时间边界。
    pins = dict(conn.execute("SELECT visit,group_key FROM session_pins"))
    if not pins:
        return members
    roots: dict[tuple[int, str | int], int] = {}
    return [(visit, episode, roots.setdefault((episode, pins.get(visit, topic)), visit))
            for visit, episode, topic in members]


def _refresh(conn: DB, rebuild: bool = False) -> None:
    from services.history_archive import policy

    conn.execute("BEGIN IMMEDIATE")
    cutoff = policy(conn)[0] or ""
    state = conn.execute("SELECT version,cutoff FROM session_index").fetchone()
    if rebuild or not state or state[0] != VERSION:
        conn.execute("DELETE FROM session_members")
        conn.execute("DELETE FROM session_dirty")
        conn.execute("INSERT INTO session_dirty SELECT DISTINCT browser,'' FROM history_visits")
        conn.execute("DELETE FROM session_index")
        conn.execute("INSERT INTO session_index VALUES(?,?)", (VERSION, cutoff))
    elif cutoff and cutoff != state[1]:
        conn.execute("""INSERT INTO session_dirty SELECT browser,min(at) FROM history_visits
            WHERE at>=? AND at<? GROUP BY browser
            ON CONFLICT(browser) DO UPDATE SET at=min(at,excluded.at)""", sorted([cutoff, state[1]]))
        conn.execute("UPDATE session_index SET cutoff=?", (cutoff,))
    for browser, changed in conn.execute("SELECT browser,at FROM session_dirty").fetchall():
        # 从改动前的连续段开始重新计算，支持补录、删除和乱序到达。
        prior = conn.execute("""SELECT m.episode FROM session_members m JOIN history_visits v ON v.id=m.visit
            WHERE v.browser=? AND v.at<? ORDER BY v.at DESC,v.id DESC LIMIT 1""", (browser, changed)).fetchone()
        start = changed
        if prior:
            first = conn.execute("""SELECT min(v.at) FROM session_members m JOIN history_visits v ON v.id=m.visit
                WHERE m.episode=?""", (prior[0],)).fetchone()[0]
            start = first or changed
        conn.execute("""DELETE FROM session_members WHERE visit IN
            (SELECT id FROM history_visits WHERE browser=? AND at>=?)""", (browser, start))
        where, args = scope(conn, Conditions(), Search(q="", browser=browser, snapshot=2**63-1))
        rows = conn.execute("""SELECT v.id,v.page,v.at,p.title,p.domain,p.url FROM history_visits v
            JOIN history_pages p ON v.page=p.id WHERE v.browser=? AND v.at>=? AND """+where+
            " ORDER BY v.at,v.id", [browser, start, *args]).fetchall()
        conn.executemany("INSERT INTO session_members VALUES(?,?,?)", _apply_pins(conn, partition(rows)))
    conn.execute("DELETE FROM session_dirty")


_JOIN = """ FROM session_members m JOIN history_visits v ON v.id=m.visit
           JOIN history_pages p ON p.id=v.page """


def _lookup(conn: DB, anchor: int) -> Row:
    item = conn.execute("SELECT topic,episode FROM session_members WHERE visit=?", (anchor,)).fetchone()
    if not item:
        raise HTTPException(404, "这条记录已删除或不在可见范围内，请刷新。")
    return item


def _shared_label(rows: list[Row], common: set[str]) -> str:
    # 按原题的顺序和大小写提取共同词，将相邻中文双字词拼回短语。
    labels = []
    for word in re.findall(r"[a-zA-Z][a-zA-Z0-9+#]{2,}|[\u3400-\u9fff]{2,}", rows[0]["title"][:600]):
        if word.isascii():
            if word.casefold() in common:
                labels.append(word)
            continue
        start = 0
        for i in range(len(word)):
            if word[i:i+2] not in common:
                if i-start >= 2:
                    labels.append(word[start:i+1])
                start = i+1
    return " ".join(list(dict.fromkeys(labels))[:3])[:70]


def _name(rows: list[Row]) -> str:
    for row in rows:
        if row["name"]:
            return row["name"]
    projects, queries = Counter(), []
    unique = list({page_key(r["url"]): r for r in rows}.values())
    shared = None
    for row in unique:
        terms, project, query = features(row)
        shared = terms if shared is None else shared & terms
        if project:
            projects[project] += 1
        if query:
            queries.append(query)
    if queries:
        return queries[0][:70]
    if projects:
        return projects.most_common(1)[0][0][:70]
    if len(unique) > 1:
        label = _shared_label(unique, shared or set())
        if label:
            return label
        if len({r["domain"] for r in unique}) == 1:
            return rows[0]["domain"] + " 浏览记录"
        return "跨站浏览 · " + str(len(unique)) + " 个网页"
    return rows[0]["title"].strip()[:70] or rows[0]["domain"]


def _summary(conn: DB, rows: list[Row]) -> Summary:
    first, last = rows[0], rows[-1]
    # 活跃时段按浏览器及网页归属，区间取并集；不将两个访问时间之差当作阅读时长。
    active = None
    end = 0
    intervals = []
    for page in {r["page"] for r in rows}:
        visits = [r for r in rows if r["page"] == page]
        lo = int(datetime.fromisoformat(visits[0]["at"]).timestamp()*1000)
        hi = int(datetime.fromisoformat(visits[-1]["at"]).timestamp()*1000)+1800000
        following = conn.execute("""SELECT at FROM history_visits WHERE page=? AND browser=? AND at>?
            ORDER BY at LIMIT 1""", (page, first["browser"], visits[-1]["at"])).fetchone()
        if following:
            hi = min(hi, int(datetime.fromisoformat(following[0]).timestamp()*1000))
        intervals.extend(conn.execute("""SELECT max(started_at,?),min(ended_at,?) FROM history_activity
            WHERE page=? AND browser=? AND activity_type='browse' AND started_at<? AND ended_at>?""",
            (lo, hi, page, first["browser"], hi, lo)))
    for a, b in sorted(intervals, key=lambda pair: pair[0]):
        active = (active or 0) + max(0, b-max(a, end))
        end = max(end, b)
    return Summary(id=first["topic"], title=_name(rows), browser=first["browser"], start=first["at"],
                   end=last["at"], count=len(rows), pages=len({page_key(r["url"]) for r in rows}),
                   domains=len({r["domain"] for r in rows}), activeMs=active)


_FIELDS = "SELECT m.topic,v.id,v.page,v.at,v.browser,v.transition,p.title,p.url,p.domain,n.name"
_NAMES = " LEFT JOIN session_names n ON n.visit=m.visit "


def search(f: SessionQuery) -> SessionPage:
    if f.start and f.end and f.start >= f.end:
        raise HTTPException(400, "结束时间应晚于开始时间")
    with connect() as conn:
        conn.create_function("session_page_key", 1, page_key, deterministic=True)
        _refresh(conn, f.rebuild)
        tests, args = [], []
        if f.anchor:
            tests.append("m.episode=?")
            args.append(_lookup(conn, f.anchor)["episode"])
        if f.browser:
            tests.append("v.browser=?")
            args.append(f.browser)
        if f.start:
            tests.append("v.at>=?")
            args.append(stamp(f.start))
        if f.end:
            tests.append("v.at<?")
            args.append(stamp(f.end))
        if f.q.strip():
            conn.create_function("fold", 1, str.casefold)
            tests.append("instr(fold(p.title||' '||p.url||' '||coalesce(n.name,'')),?)>0")
            args.append(f.q.strip().casefold())
        predicate = " WHERE "+" AND ".join(tests) if tests else ""
        sql = "SELECT m.topic,max(v.at) AS latest"+_JOIN
        if tests:
            sql += " WHERE m.topic IN (SELECT m.topic"+_JOIN+_NAMES+predicate+")"
        sql += " GROUP BY m.topic"
        if not f.singles and not f.anchor and not f.q.strip():
            sql += " HAVING count(DISTINCT session_page_key(p.url))>1"
        ids = conn.execute(sql+" ORDER BY latest DESC,m.topic DESC", args).fetchall()
        topics = [r[0] for r in ids]
        if f.anchor:
            target = _lookup(conn, f.anchor)["topic"]
            if target in topics:
                topics.remove(target)
                topics.insert(0, target)
        items = []
        for topic in topics[f.offset:f.offset+40]:
            rows = conn.execute(_FIELDS+_JOIN+_NAMES+" WHERE m.topic=? ORDER BY v.at,v.id", (topic,)).fetchall()
            items.append(_summary(conn, rows))
        return SessionPage(items=items, total=len(topics))


def detail(anchor: int) -> SessionDetail:
    with connect() as conn:
        _refresh(conn)
        topic, episode = _lookup(conn, anchor)
        rows = conn.execute(_FIELDS+_JOIN+_NAMES+" WHERE m.episode=? ORDER BY v.at,v.id", (episode,)).fetchall()
        manual = conn.execute("""SELECT 1 FROM session_pins JOIN session_members USING(visit)
                                 WHERE episode=? LIMIT 1""", (episode,)).fetchone()
        keys: dict[str, int] = {}
        return SessionDetail(summary=_summary(conn, [r for r in rows if r["topic"] == topic]),
                             manual=bool(manual), visits=[
                                 SessionVisit(**dict(r), related=r["topic"] == topic,
                                              pageKey=keys.setdefault(page_key(r["url"]), r["id"]))
                                 for r in rows])


def rename(f: SessionEdit) -> dict[str, bool]:
    with connect() as conn:
        _refresh(conn)
        topic = _lookup(conn, f.anchor)["topic"]
        conn.execute("DELETE FROM session_names WHERE visit IN (SELECT visit FROM session_members WHERE topic=?)", (topic,))
        if f.title.strip():
            conn.execute("INSERT INTO session_names VALUES(?,?)", (topic, f.title.strip()))
        return {"ok": True}


def regroup(f: SessionGrouping) -> dict[str, int]:
    import uuid

    with connect() as conn:
        _refresh(conn)
        episode = _lookup(conn, f.anchor)["episode"]
        rows = conn.execute("SELECT m.visit,m.episode,m.topic,p.url,v.at,v.browser"+_JOIN+
                            " WHERE m.episode=? ORDER BY v.at,v.id", (episode,)).fetchall()
        ids = set(f.visits)
        pages = {page_key(r["url"]) for r in rows if r["visit"] in ids}
        if not ids.issubset({r["visit"] for r in rows}):
            raise HTTPException(409, "记录已变化，请刷新后重新选择。")
        if f.reset:
            conn.execute("DELETE FROM session_pins WHERE visit IN (SELECT visit FROM session_members WHERE episode=?)",
                         (episode,))
        else:
            key = uuid.uuid4().hex
            conn.executemany("INSERT OR REPLACE INTO session_pins VALUES(?,?)",
                             [(r["visit"], key) for r in rows if page_key(r["url"]) in pages])
        conn.execute("INSERT OR REPLACE INTO session_dirty VALUES(?,?)", (rows[0]["browser"], rows[0]["at"]))
        return {"anchor": f.anchor if f.reset else next(r["visit"] for r in rows if page_key(r["url"]) in pages)}


def selected(f: SessionSelection) -> list[SessionVisit]:
    data = detail(f.anchor)
    ids = set(f.visits)
    rows = [r for r in data.visits if r.id in ids]
    if len(rows) != len(ids):
        raise HTTPException(409, "记录已变化，请刷新后重新选择。")
    return list({r.pageKey: r for r in rows}.values())
