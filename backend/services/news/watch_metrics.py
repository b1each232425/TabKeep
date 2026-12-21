"""只接管能完整解析的单指标意图。复合条件留给智能判断。"""
from dataclasses import dataclass
from decimal import Decimal
import json
import operator
import re
import sqlite3
from typing import Any

from services.news import watch_lists, watch_rules

_NUMBER = r"(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?"
_UNITS = {"": 1, "k": 1000, "m": 1000000, "万": 10000, "亿": 100000000}
_OPS = {
    "低于": operator.lt, "小于": operator.lt, "跌破": operator.lt, "<": operator.lt,
    "超过": operator.gt, "高于": operator.gt, "大于": operator.gt, ">": operator.gt,
    "达到": operator.ge, "至少": operator.ge, "不少于": operator.ge, ">=": operator.ge, "≥": operator.ge,
    "不超过": operator.le, "至多": operator.le, "降至": operator.le, "<=": operator.le, "≤": operator.le,
}
_INTENT = re.compile(
    r"(?:请)?(?:只)?(?:关注|监控|提醒|当)?"
    r"(?:(?:任一|任意|所有|任何|每个|每件|每篇)(?:一个|一件|一篇)?(?:作品|条目|商品|文章|视频|项目|帖子|产品)?"
    r"|[「《“](?P<title>[^」》”]+)[」》”]|(?P<code>\d[\d/-]+))?的?"
    r"(?P<label>浏览量|阅读量|收藏量|收藏数|点赞数|评论数|回复数|下载量|下载数|下载次数|播放量|价格|售价|评分|余票|库存)"
    r"(?:(?:有|发生|产生|出现)?(?:改变|变动|变化|变更|更新)"
    r"|(?P<op>" + "|".join(map(re.escape, _OPS)) + r")(?P<limit>" + _NUMBER + r"[万亿kKmM]?)(?P<unit>元|次|个|分|张)?)"
    r"(?:时|后)?[，,]?(?:就|再|则)?(?:立即|马上|及时)?(?:提醒|通知)?我?[！!。]?"
)


def metric_key(label: str) -> str:
    label = label.removeprefix("field:")
    if kind := watch_rules.counter_name(label):
        return watch_lists.column_key(kind)
    if label.casefold() in ("下载次数", "下载量", "下载数", "downloads", "download count"):
        return "field:下载量"
    if label.casefold() in ("release date", "publish date", "published date"):
        return "published"
    if label.casefold() == "rating":
        return "field:评分"
    if label == "折后价":
        return "price"
    return watch_lists.column_key(label)


def _number(raw: str) -> tuple[Decimal, str] | None:
    match = re.fullmatch(r"([¥￥$€£]?)\s*(" + _NUMBER + r")([kKmM万亿]?)\s*(元|次|个|分|张)?", raw.strip())
    if not match:
        return None
    unit = match[1].replace("￥", "¥") or (match[4] or "").replace("元", "¥")
    return Decimal(match[2].replace(",", "")) * _UNITS[match[3].lower()], unit


@dataclass(frozen=True)
class Rule:
    key: str
    title: str
    op: str
    limit: Decimal
    unit: str

    def judge(self, kind: str, content: str) -> dict[str, str] | None:
        # 标题从原始记录恢复，避免把模型曾经改写的标题当作对象标识。
        title, _, body = content.partition("\n")
        def result(decision: str, reason: str, summary: str = "") -> dict[str, str]:
            return {"title": title[:200], "decision": decision, "reason": reason, "summary": summary}

        if self.title and self.title != re.sub(r"\s+", "", title):
            return result("ignore", "其他条目的变化")
        if kind != "item_changed":
            return result("ignore", "没有可对比的前后数值")
        lines = [line for line in body.splitlines() if metric_key(line.partition("：")[0]) == self.key]
        if not lines:
            return result("ignore", "关注的指标没有变化")
        if len(lines) != 1:
            return None
        before, sep, after = lines[0].partition("：")[2].partition(" → ")
        old, new = _number(before), _number(after)
        if not sep or not old or not new or old[1] != new[1] or (self.unit and new[1] and new[1] != self.unit):
            return None
        if old[0] == new[0]:
            return result("ignore", "只有显示格式变化")
        if self.op:
            compare = _OPS[self.op]
            if compare(old[0], self.limit) or not compare(new[0], self.limit):
                return result("ignore", "未跨过设置的阈值", lines[0])
            return result("notify", "已达到设置的提醒条件", lines[0])
        return result("notify", "关注的数值发生变化", lines[0])


def parse(intent: str) -> Rule | None:
    match = _INTENT.fullmatch(re.sub(r"\s+", "", intent))
    if not match:
        return None
    threshold = _number((match["limit"] or "0") + (match["unit"] or ""))
    if not threshold:
        return None
    return Rule(metric_key(match["label"]), match["title"] or match["code"] or "", match["op"] or "", *threshold)


def binding_warning(c: sqlite3.Connection, sid: str, cfg: dict[str, Any]) -> str:
    """同一浏览器、页面和选区用不同的列识别同一指标时，不按数值大小猜测正确列。"""
    metrics = (cfg.get("list_rule") or {}).get("metrics", {})
    if not cfg.get("intelligent") or not metrics:
        return ""
    rule = parse(cfg.get("intent", ""))
    conflicts: set[str] = set()
    peers = c.execute("""SELECT w.config FROM watches w JOIN news_sources s ON s.id=w.id
                         WHERE s.feed_url=? AND w.client=? AND w.id<>? AND s.is_deleted=0 AND w.paused=0""",
                      (cfg["url"], cfg.get("client", ""), sid))
    for row in peers:
        peer = json.loads(row[0])
        if not peer.get("intelligent") or peer.get("selector") != cfg.get("selector"):
            continue
        columns = (peer.get("list_rule") or {}).get("metrics", {})
        for key in metrics.keys() & columns.keys():
            if rule and rule.key != metric_key(key):
                continue
            if any(columns[key].get(attr) != metrics[key].get(attr) for attr in ("path", "adjacent")):
                conflicts.add(watch_lists.field_name(key))
    if not conflicts:
        return ""
    return "同一网页的其他监控从不同位置读取" + "、".join(sorted(conflicts)) + "。请在「检查记录」核对数值。"
