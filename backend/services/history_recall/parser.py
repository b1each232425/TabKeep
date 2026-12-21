import re
import calendar
from datetime import datetime, timedelta

from schemas.history_recall import Conditions
from services.history_stats import zone

SITES = {
    "github": "github.com", "b站": "bilibili.com", "哔哩哔哩": "bilibili.com",
    "知乎": "zhihu.com", "掘金": "juejin.cn", "arxiv": "arxiv.org",
}
SYNONYMS = {
    "便签": ["便利贴", "sticky notes", "notepaper"], "磁贴": ["tile", "tiles"],
    "翻译": ["translator", "translation"], "面试": ["interview"],
    "定价": ["pricing"], "算法": ["algorithm"], "开源": ["open source"],
    "桌面": ["desktop"], "绘画": ["drawing"], "教程": ["tutorial"],
    "便利贴": ["便签", "sticky notes", "notepaper"], "价格": ["定价", "pricing"],
    "浏览器": ["browser"], "插件": ["扩展", "extension"], "扩展": ["插件", "extension"],
}


_PERIODS = {"凌晨": (0, 6), "早上": (6, 12), "上午": (6, 12), "中午": (11, 14),
            "下午": (12, 18), "晚上": (18, 24), "晚": (18, 24)}
_DATE = re.compile(
    r"(?<!\d)(?:(?P<year>\d{4})年)?(?P<month>\d{1,2})月(?P<day>\d{1,2})[日号]"
    r"|(?<![\d./-])(?P<iso>\d{4}-\d{2}-\d{2})(?![\d./-])"
    r"|(?P<week>上上|上|这|本)(?:周|星期)(?P<weekday>[一二三四五六日天末])"
    r"|(?P<relative>大前天|前天|昨天|今天|昨晚|前晚|今晚|今早|昨早)"
    r"|(?<!\d)(?P<ago>\d{1,4})\s*天前"
)


def _day_clue(q: str, today: datetime, c: Conditions) -> str:
    match = _DATE.search(q)
    if not match:
        return q
    day = timedelta(days=1)
    span = 1
    period = ""
    if match["week"]:
        weeks = {"上上": 2, "上": 1, "这": 0, "本": 0}[match["week"]]
        weekday = match["weekday"].replace("天", "日")
        span = 2 if weekday == "末" else 1
        index = 5 if span == 2 else "一二三四五六日".index(weekday)
        date = today + day * (index - today.weekday() - 7 * weeks)
    elif match["relative"]:
        relative = match["relative"]
        date = today - day * {"大": 3, "前": 2, "昨": 1, "今": 0}[relative[0]]
        period = {"晚": "晚上", "早": "早上"}.get(relative[-1], "")
    elif match["ago"]:
        date = today - day * int(match["ago"])
    else:
        try:
            if match["iso"]:
                date = datetime.fromisoformat(match["iso"]).replace(tzinfo=today.tzinfo)
            else:
                year = int(match["year"] or today.year)
                month, number = int(match["month"]), int(match["day"])
                # 没写年份时，选最近一次已经过去的日期。
                if not match["year"] and (month, number) > (today.month, today.day):
                    year -= 1
                date = today.replace(year=year, month=month, day=number)
            if date.year in (1, 9999):
                return q
        except ValueError:
            return q
    tail = q[match.end():]
    if span == 1 and not period:
        suffix = re.match(r"\s*(凌晨|早上|上午|中午|下午|晚上|晚)", tail)
        if suffix:
            period = suffix[1]
            tail = tail[suffix.end():]
    start, end = _PERIODS.get(period, (0, 24 * span))
    c.start, c.end = date + timedelta(hours=start), date + timedelta(hours=end)
    return q[:match.start()] + " " + tail


def parse(q: str, tz: str, now: datetime | None = None) -> Conditions:
    local = zone(tz)
    today = (now or datetime.now(local)).astimezone(local).replace(hour=0, minute=0, second=0, microsecond=0)
    day = timedelta(days=1)
    month = today.replace(day=1)
    monday = today - day * today.weekday()
    year, m = divmod(today.year * 12 + today.month - 4, 12)
    ranges = {
        "本周": (monday, today+day), "这周": (monday, today+day),
        "本月": (month, today+day), "这个月": (month, today+day),
        "上周": (monday-7*day, monday), "上星期": (monday-7*day, monday),
        "上个月": ((month-day).replace(day=1), month),
        "上月": ((month-day).replace(day=1), month),
        "前几天": (today-6*day, today+day),
        "最近三个月": (today.replace(year, m+1, min(today.day, calendar.monthrange(year, m+1)[1])), today+day),
        "最近一个月": (today-29*day, today+day),
        "最近": (today-29*day, today+day),
    }
    c = Conditions(sites="网站" in q or "站点" in q)
    if re.search("经常|最多|频繁|常去", q):
        c.intent = "frequent"
    elif re.search("最长|花时间|认真|长时间", q):
        c.intent = "engaged"
    elif re.search("上次|最近一次|最后一次", q):
        c.intent = "recent"
    q = re.sub(r"最近一次|最后一次", " ", q)
    q = _day_clue(q, today, c)
    q = re.sub(r"(?:最近|过去|近)\s*3\s*个月", "最近三个月", q)
    match = re.search(r"(?:最近|过去|近)\s*(\d{1,4}|[一二两三四五六七八九十])\s*(天|周|星期)", q)
    if not c.start and match:
        amount = match[1].replace("两", "二")
        n = int(amount) if amount.isdigit() else "一二三四五六七八九十".index(amount) + 1
        days = n * (1 if match[2] == "天" else 7)
        c.start, c.end = today - day * max(0, days-1), today+day
        q = q.replace(match[0], " ")
    elif not c.start:
        for key, pair in ranges.items():
            if key in q:
                c.start, c.end = pair
                q = q.replace(key, " ")
                break
    host = re.search(r"(?<![\w.-])(?:[a-z0-9-]+\.)+[a-z]{2,}\b", q, re.I | re.ASCII)
    if host and "/" not in q and host[0].lower() not in {"node.js", "vue.js", "next.js"}:
        c.domain = host[0].lower()
        q = q.replace(host[0], " ")
    else:
        for alias, domain in SITES.items():
            if re.search(alias, q, re.I) and "/" not in q:
                c.domain = domain
                q = re.sub(alias, " ", q, flags=re.I)
                break
    q = re.sub(r"我记得|我想找|帮我|找一下|找找|之前|以前|上次|最近|经常|频繁|最多|常去|最长|花时间|认真|长时间|"
               r"浏览(?!器)过?|访问过?|打开过?|看过?|研究过?|收藏过?|介绍|支持|哪些|什么|一下|一个|那个|那篇|那条|"
               r"几个|网站|站点|网页|项目|文章|资料|页面|的|在|上(?=的|$|看|访问|打开|浏览)|关于|过", " ", q)
    c.terms = list(dict.fromkeys(re.findall(r"[\u3400-\u9fff]+|[a-zA-Z0-9_+#][a-zA-Z0-9_+#.:-]*", q)))[:24]
    return c


def expand(terms: list[str]) -> list[list[str]]:
    groups = []
    for word in terms:
        word = word.strip().casefold()[:128]
        if not word:
            continue
        parts = [word]
        if re.fullmatch(r"[\u3400-\u9fff]{3,}", word):
            parts.extend(word[i:i+2] for i in range(len(word)-1))
        for key, aliases in SYNONYMS.items():
            if key in word:
                parts.extend(aliases)
        groups.append(list(dict.fromkeys(parts))[:16])
    return groups
