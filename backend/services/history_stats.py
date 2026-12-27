import re
from urllib.parse import parse_qs, urlsplit
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from sqlite3 import Connection
from typing import TYPE_CHECKING
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import HTTPException

from services import activity, storage

if TYPE_CHECKING:
    from tldextract import TLDExtract
    from routers.history import Stats


@lru_cache(maxsize=1)
def _extractor() -> "TLDExtract":
    import tldextract
    return tldextract.TLDExtract(cache_dir=None, suffix_list_urls=(), include_psl_private_domains=True)


RULES = {
    "编程开发": "github.com gitlab.com stackoverflow.com leetcode.cn leetcode.com npmjs.com csdn.net",
    "学习教育": "coursera.org edx.org icourse163.org wikipedia.org",
    "AI 工具": "openai.com chatgpt.com claude.ai deepseek.com huggingface.co",
    "视频娱乐": "bilibili.com youtube.com netflix.com douyin.com iqiyi.com",
    "社交社区": "zhihu.com reddit.com weibo.com x.com v2ex.com pixiv.net",
    "新闻资讯": "news.cn thepaper.cn bbc.com cnn.com 36kr.com",
    "购物消费": "jd.com taobao.com tmall.com amazon.com pinduoduo.com",
}
DEFAULTS = {d: name for name, domains in RULES.items() for d in domains.split()}


@lru_cache(maxsize=20000)
def root(host: str) -> str:
    return _extractor()(host).top_domain_under_public_suffix or host


def zone(name: str) -> ZoneInfo:
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        raise HTTPException(400, "无法识别当前时区")


def stamp(ms: int) -> str:
    return datetime.fromtimestamp(ms/1000, timezone.utc).isoformat(timespec="milliseconds")


def ms(dt: datetime) -> int:
    return int(dt.timestamp()*1000)


def aggregate(conn: Connection, f: "Stats", *, pages=False) -> dict:
    tz = zone(f.tz)
    now = datetime.now(tz)
    earliest = conn.execute("SELECT min(at) FROM history_visits").fetchone()[0]
    start = f.start or (datetime.fromisoformat(earliest) if earliest else now)
    first = conn.execute("SELECT min(started_at) FROM history_activity").fetchone()[0]
    if not f.start and first:
        start = min(start, datetime.fromtimestamp(first/1000, tz))
    start = start.astimezone(tz)
    if not f.start:
        start = start.replace(hour=0,minute=0,second=0,microsecond=0)
    end = (f.end or now).astimezone(tz)
    if end <= start and not f.start:
        start = end - timedelta(days=1)
    if end <= start or end.year-start.year > 100:
        raise HTTPException(400, "请选择有效的日期范围")
    lo, hi = ms(start), ms(end)
    until = min(hi, ms(now))
    days = (end.date()-start.date()).days + int(end.time() != datetime.min.time())
    unit = "hour" if days <= 1 else "day" if days <= 31 else "week" if days <= 180 else "month"
    prev = (lo - max(0,until-lo))//60000*60000 if f.start and until > lo else lo
    points = []
    cursor = start
    while ms(cursor) < hi:
        if unit == "month":
            nxt = (cursor.replace(day=1)+timedelta(days=32)).replace(day=1)
        elif unit == "hour":
            nxt = datetime.fromtimestamp(cursor.timestamp()+3600,tz)
        else:
            nxt = cursor + timedelta(days=7 if unit == "week" else 1)
        points.append(dict(start=ms(cursor),end=min(ms(nxt),hi),count=0,duration=0,hosts=set(),covered=False))
        cursor = nxt
    from bisect import bisect_right
    starts = [p["start"] for p in points]
    heat = [dict(count=0,duration=0,covered=False) for _ in range(168)]

    @lru_cache(maxsize=50000)
    def bucket(hour: int) -> tuple[dict, dict]:
        dt = datetime.fromtimestamp(hour/1000,tz)
        return points[max(0,bisect_right(starts,hour)-1)],heat[dt.weekday()*24+dt.hour]

    def hour_of(at: int) -> int:
        d = datetime.fromtimestamp(at/1000,tz)
        return at - (d.minute*60+d.second)*1000 - at%1000

    opts = activity.prefs(conn)
    merge = opts.merge if f.merge is None else f.merge
    mapping = dict(conn.execute("SELECT domain,name FROM history_categories"))
    labels = list(dict.fromkeys([*RULES, *(c.name for c in storage.get_tab_categories()), *mapping.values(), "其他"]))
    sites = {}
    def site(host: str) -> dict:
        key = root(host) if merge else host
        if key not in sites:
            name = mapping.get(key) or mapping.get(root(key)) or DEFAULTS.get(root(key),"其他")
            if key.endswith(".edu.cn") or key.endswith(".edu"):
                name = mapping.get(key, "学习教育")
            sites[key] = dict(domain=key,category=name,count=0,duration=0,children={})
        return sites[key]

    def add(host: str, at: int, metric: str, amount: int) -> None:
        p,h = bucket(at)
        d = site(host)
        child = d["children"].setdefault(host,dict(domain=host,count=0,duration=0))
        for target in (p,h,d,child):
            target[metric] += amount
        if metric == "count":
            p["hosts"].add(host)
        else:
            p["covered"] = h["covered"] = True

    conditions, args = [], []
    if f.browser:
        conditions.append("v.browser=?")
        args.append(f.browser)
    if f.q.strip():
        conditions.append("(instr(lower(p.title),lower(?)) OR instr(lower(p.url),lower(?)))")
        args.extend([f.q.strip()]*2)
    extra = "".join(" AND "+v for v in conditions)
    if pages:
        return site_pages(conn, f, lo, hi, until, extra, args)
    firsts = dict(conn.execute("""SELECT p.domain,min(v.at) FROM history_visits v
        JOIN history_pages p ON v.page=p.id GROUP BY p.domain"""))
    periods = [dict(count=0,duration=0,hosts=set()),dict(count=0,duration=0,hosts=set())]
    sql = """SELECT p.domain,substr(v.at,1,16),count(*) FROM history_visits v
        JOIN history_pages p ON p.id=v.page WHERE v.at>=? AND v.at<?""" + extra
    # 分钟聚合保留非整点时区的本地小时边界。
    sql += " GROUP BY p.domain,substr(v.at,1,16)"
    for host, minute, n in conn.execute(sql,[stamp(prev),stamp(hi),*args]):
        at = ms(datetime.fromisoformat(minute+"+00:00"))
        period = periods[int(at < lo)]
        period["count"] += n
        period["hosts"].add(host)
        if at >= lo:
            add(host,hour_of(at),"count",n)

    sql = """SELECT p.domain,v.started_at,v.ended_at FROM history_activity v
        JOIN history_pages p ON p.id=v.page WHERE v.ended_at>? AND v.started_at<?""" + extra
    last = prev
    for host,a,b in conn.execute(sql+" ORDER BY v.started_at,v.id",[prev,until,*args]):
        a,b = max(a,last),min(b,until)
        if a >= b:
            continue
        last = b
        periods[1]["duration"] += max(0,min(lo,b)-a)
        a = max(a,lo)
        while a < b:
            hour = hour_of(a)
            stop = min(b,hour+3600000)
            periods[0]["duration"] += stop-a
            add(host,hour,"duration",stop-a)
            a = stop

    checks = set()
    for browser,hour in conn.execute("SELECT browser,hour FROM activity_checks WHERE hour BETWEEN ? AND ?",
                                     (prev//3600000,hi//3600000)):
        if f.browser and browser != f.browser:
            continue
        checks.add(hour)
        t = max(hour*3600000,lo)
        if t < until and t < (hour+1)*3600000:
            p,h = bucket(t)
            p["covered"] = h["covered"] = True
    for data,a,b in zip(periods,(lo,prev),(until,lo)):
        hosts = data.pop("hosts")
        data["websites"] = len(hosts)
        left,right = stamp(a),stamp(b)
        data["fresh"] = sum(left <= firsts[d] < right for d in hosts)
        hours = range(a//3600000,(b+3599999)//3600000)
        data["complete"] = bool(hours) and all(hour in checks for hour in hours)
        data["covered"] = bool(data["duration"]) or any(hour in checks for hour in hours)
    for point in points:
        point["websites"] = len(point.pop("hosts"))
    categories = defaultdict(lambda: dict(count=0,duration=0))
    for d in sites.values():
        d["children"] = sorted(d["children"].values(),key=lambda c:-c[f.sort])
        for metric in ("count","duration"):
            categories[d["category"]][metric] += d[metric]
    ordered = sorted((d for d in sites.values() if not f.category or d["category"]==f.category),
                     key=lambda d:(-d[f.sort],d["domain"]))
    return dict(current=periods[0], previous=periods[1] if prev<lo and earliest and earliest<=stamp(prev) else None,
                points=points,heat=heat,unit=unit,labels=labels,categories=categories,merge=merge,
                sites=ordered[f.offset:f.offset+f.limit],total=len(ordered),**activity.status(conn))


def page_identity(url: str, title: str) -> tuple[str, str, str]:
    """只合并能从网址明确识别的作品，其他页面保留原地址。"""
    parsed = urlsplit(url)
    host = parsed.hostname or ""
    path = parsed.path
    params = parse_qs(parsed.query)
    key = url
    kind = "网页"
    fallback = url
    if host in {"www.bilibili.com", "m.bilibili.com", "bilibili.com"}:
        video = re.fullmatch(r"/video/(BV[a-zA-Z0-9]+|av\d+)/?", path)
        if video:
            part = params.get("p", ["1"])[0]
            part = part if re.fullmatch(r"[1-9]\d{0,5}", part) else "1"
            key = "bili:" + video[1] + ":" + part
            kind = "视频" if part == "1" else "视频 · P" + part
            fallback = video[1]
            title = re.sub(r"[_-]哔哩哔哩(?:_bilibili)?$", "", title, flags=re.I)
        elif re.fullmatch(r"/bangumi/play/ep\d+/?", path):
            key, kind = path.rstrip("/"), "剧集"
    elif host == "search.bilibili.com":
        kind = "搜索"
        fallback = params.get("keyword", [url])[0]
    elif host in {"www.youtube.com", "youtube.com", "m.youtube.com"}:
        video_id = params.get("v", [""])[0] if path == "/watch" else path.removeprefix("/shorts/") if path.startswith("/shorts/") else ""
        if re.fullmatch(r"[\w-]{11}", video_id):
            key, kind, fallback = "youtube:" + video_id, "视频", video_id
            title = title.removesuffix(" - YouTube")
    elif host in {"www.pixiv.net", "pixiv.net"}:
        artwork = re.fullmatch(r"/(?:[a-z]{2}/)?artworks/(\d+)/?", path)
        if artwork:
            key, kind, fallback = "pixiv:" + artwork[1], "作品", "作品 " + artwork[1]
            title = title.removesuffix(" - pixiv")
    return key, kind, title.strip() or fallback


def site_pages(conn, f, lo, hi, until, extra, args):
    pages = {}

    def add(host, url, title, at, count, duration):
        if (root(host) if f.merged else host) != f.domain:
            return
        key, kind, label = page_identity(url, title)
        if f.videos and kind != "剧集" and not kind.startswith("视频"):
            return
        row = pages.setdefault(key, dict(kind=kind, title=label, url=url, at=at, count=0, duration=0, named=False))
        row["count"] += count
        row["duration"] += duration
        if at >= row["at"]:
            row.update(url=url, at=at)
        if title.strip() and (not row["named"] or at >= row["named"]):
            row.update(title=label, named=at)

    host_filter = " AND (p.domain=? OR p.domain LIKE ?)" if f.merged else " AND p.domain=?"
    host_args = [f.domain, "%." + f.domain] if f.merged else [f.domain]
    sql = """SELECT p.domain,p.url,p.title,max(v.at),count(*) FROM history_visits v
        JOIN history_pages p ON p.id=v.page WHERE v.at>=? AND v.at<?""" + extra
    for host, url, title, at, n in conn.execute(sql + host_filter + " GROUP BY p.id", [stamp(lo), stamp(hi), *args, *host_args]):
        add(host, url, title, ms(datetime.fromisoformat(at)), n, 0)
    # 和排行榜保持同样的跨浏览器重叠扣除顺序，先裁剪再按站点筛选。
    sql = """SELECT p.domain,p.url,p.title,v.started_at,v.ended_at FROM history_activity v
        JOIN history_pages p ON p.id=v.page WHERE v.ended_at>? AND v.started_at<?""" + extra
    last = lo
    for host, url, title, a, b in conn.execute(sql + " ORDER BY v.started_at,v.id", [lo, until, *args]):
        a, b = max(a, last), min(b, until)
        if b > a:
            last = b
            add(host, url, title, b, 0, b-a)
    for row in pages.values():
        del row["named"]
    ordered = sorted(pages.values(), key=lambda row: (-row[f.sort], -row["at"]))
    return dict(total=len(ordered), rows=ordered[f.offset:f.offset+f.limit])
